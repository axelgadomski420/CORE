import { appendAudit, newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';
import {
  buildModelTaskPayload,
  callChatCompletion,
  callModel,
  callWorkersAiBinding,
  createModelPolicyDecision,
  ChatProviderError,
  type ModelTaskPayload,
} from './egress.js';
import type { Env } from './providers.js';
import { escalateTier, getContract, type PyramidTier } from './agents.js';
import { checkGuardians } from './error-once.js';
import { checkModelAntiRepeat, recordModelFailure, type ModelErrorClass } from './learning.js';
import { MODEL_COLLECTIVE, entryConfigured, planModelRoute, type ModelRoutePlan, type ModelTaskType } from './model-collective.js';
import { beginRun, guardRunStep, recordUsage, settleRunStep, MISSION_MAX_STEPS_PER_RUN } from './llm-optimizer.js';
import { budgetForServingModel, classifyTaskWeight, detectOutputShape, outputBudgetFor, type OutputShape, type TaskWeightClass } from './token-economy.js';
import { breakerFailure, breakerGate, breakerSuccess, failsafeEnabled } from './failsafe.js';

/**
 * CF-7 model plane (design §4.4/§4.7).
 *
 * Tracks:
 *  - `workers-ai` — the free platform track: Cloudflare Workers AI on
 *    the AI binding. CF-26 (docs/MODEL_COLLECTIVE.md) re-based the
 *    tier ladder on the model collective: worker = Qwen3-30B-A3B
 *    (the family foundation — always available, no external key),
 *    supervisor = QwQ-32B (the Qwen reasoning line), coordinator =
 *    gpt-oss-120b (the reserve family, so the top of the pyramid
 *    verifies the foundation's work with different weights). The
 *    binding cannot exist in Miniflare, so this adapter is
 *    UNVERIFIED LIVE by construction: the production binding code is
 *    complete and `CF_TEST_MODE` substitutes a deterministic fake
 *    implementing the SAME interface in tests. Nothing in this module
 *    ever pretends a fake response is a live one.
 *  - `meta-muse` — the paid track (decision 2026-12-14: key later,
 *    budget 0). Mirrors the monolith: unconfigured without a key,
 *    Contributor models blocked globally (they train on content),
 *    confidential data forbidden, and a 0 USD budget blocks every
 *    call with `blocked_policy`.
 *
 * Gates around every call, in order (design §4.4):
 *  1. adapter/model configured (else blocked/no_provider or
 *     unconfigured — honest, never faked);
 *  2. Failure Memory anti-repeat for this (provider, model) pair;
 *  3. model policy: unregistered = denied; `confidential` requires an
 *     approved model with a DPA, and free models are never approved
 *     for it;
 *  4. neuron budget for the tier — reserved BEFORE the call with the
 *     contract's per-call cap, settled after with the real usage;
 *     the reserve layer (5% of the daily pool) serves only the
 *     coordinator and only for verification/escalation;
 *  5. the call itself — and its failures go into Failure Memory with
 *     the model fingerprint, so a model that keeps failing is
 *     blocked by the same anti-repeat as everything else.
 *
 * The ledger (model_calls) records counts and hashes only — never
 * prompt content (monolith Stage 6 rule, kept).
 */

export type DataClass = 'public' | 'confidential';

export interface ModelRequest {
  prompt: string;
  maxOutputTokens?: number;
}

export interface ModelResponse {
  text: string;
  usage: { inputTokens: number; outputTokens: number; neurons: number };
}

export interface ModelCallContext {
  payload: ModelTaskPayload;
  policyDecisionId: string;
  organizationId: string;
  missionId: string;
  stepId: string;
  /** EKONOMIA TOKENÓW (2026-12-18): the route plan's hard
   * output budget for this call (src/token-economy.ts). Adapters
   * forward it to the gateway; absent = the gateway default. */
  maxOutputTokens?: number;
}

export interface ModelAdapter {
  readonly provider: string;
  readonly configured: boolean;
  readonly unverifiedLive: boolean;
  /** CF-8a: adapters no longer fetch anything themselves — the real
   * adapters delegate to the ONE egress gateway (src/egress.ts),
   * which re-validates the policy decision and audits before
   * connecting. The fake adapter is the deterministic test double
   * for the platform binding itself and performs no network exit. */
  complete(env: Env, call: ModelCallContext): Promise<ModelResponse>;
}

function egressCtx(call: ModelCallContext) {
  return {
    organizationId: call.organizationId,
    actorType: 'workflow' as const,
    actorId: call.missionId,
    missionId: call.missionId,
    stepId: call.stepId,
    purpose: 'mission_model_step',
  };
}

/** Neuron pricing (neurons per 1M tokens). The Llama-era figures
 * were verified against the Cloudflare Workers AI pricing page on
 * 2026-12-15 (design §4.7). The CF-26 ladder figures are ESTIMATES
 * converted from the published USD list prices at the same rate
 * (neurons ≈ USD × 100,000 per 1M tokens), marked as estimates
 * until the first live pool settles real usage — the ledger always
 * records the usage the platform returns when it returns any, and
 * the reservation cap (the contract's per-call maximum) is what
 * actually bounds spend, not this estimate. */
export const WORKERS_AI_MODELS: Record<PyramidTier, { id: string; inNeuronsPerM: number; outNeuronsPerM: number }> = {
  worker: { id: '@cf/qwen/qwen3.8-27b', inNeuronsPerM: 5100, outNeuronsPerM: 33500 },
  // Supervisor WAS '@cf/qwen/qwq-32b' — REMOVED 2026-12-16
  // (przyrost potwora): the live Workers AI catalog search no
  // longer lists qwq-32b (the Qwen3-30B fate). The supervisor is
  // now the strongest verified-live generalist on the platform,
  // Llama 3.3 70B fp8-fast — a DIFFERENT family than the Qwen
  // worker, which also strengthens cross-verification. Neuron
  // figures are estimates at the header's conversion rate until
  // the first live pool settles real usage.
  supervisor: { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', inNeuronsPerM: 29000, outNeuronsPerM: 29000 },
  coordinator: { id: '@cf/openai/gpt-oss-120b', inNeuronsPerM: 35000, outNeuronsPerM: 75000 },
};

export function neuronsFor(modelId: string, inputTokens: number, outputTokens: number): number {
  const entry = Object.values(WORKERS_AI_MODELS).find((m) => m.id === modelId);
  if (!entry) return Math.ceil((inputTokens + outputTokens) * 10);
  return Math.ceil((inputTokens * entry.inNeuronsPerM + outputTokens * entry.outNeuronsPerM) / 1_000_000);
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

// ------------------------------------------------------------ adapters
interface AiBindingLike {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/** Text extraction from a Workers AI binding result. The binding's
 * response envelope is NOT one shape across the catalog: classic
 * text-generation models return { response: string }, OpenAI-style
 * chat models return { choices: [{ message: { content } }] } (or
 * content as an array of parts), and a few wrap the payload under
 * result/. The 0.34 calibration drill proved the cost of assuming
 * the first shape: every live step "completed" with an empty text
 * because `response` was not a string for the served models, and
 * the adapter silently mapped that to ''. This extractor walks the
 * documented shapes; an unrecognized envelope still yields '' —
 * but now that is a deliberate, testable contract, and the drill
 * treats an empty completion as a platform outcome (null), never
 * as a wrong answer by the model. */
export function extractWorkersAiText(out: unknown): string {
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') return '';
  const o = out as Record<string, unknown>;
  if (typeof o['response'] === 'string') return o['response'];
  if (o['response'] && typeof o['response'] === 'object') {
    const nested = extractWorkersAiText(o['response']);
    if (nested) return nested;
  }
  if (typeof o['text'] === 'string') return o['text'];
  const choices = o['choices'];
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as Record<string, unknown> | null;
    if (first) {
      const message = first['message'] as Record<string, unknown> | null | undefined;
      const content = message?.['content'];
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        const parts = content
          .map((p) => {
            if (typeof p === 'string') return p;
            if (p && typeof p === 'object' && typeof (p as Record<string, unknown>)['text'] === 'string') {
              return (p as Record<string, unknown>)['text'] as string;
            }
            return '';
          })
          .filter(Boolean);
        if (parts.length > 0) return parts.join('');
      }
      if (typeof first['text'] === 'string') return first['text'];
    }
  }
  if (o['result'] && typeof o['result'] === 'object') return extractWorkersAiText(o['result']);
  return '';
}

/** Production adapter over the Workers AI binding. unverifiedLive is
 * TRUE until a real post-deploy call is recorded (design §4.4): the
 * code path is complete, but no live call has ever been observed from
 * this edition, and this module never claims otherwise. */
export class WorkersAiAdapter implements ModelAdapter {
  readonly provider = 'workers-ai';
  readonly unverifiedLive = true;
  constructor(
    private readonly ai: AiBindingLike | undefined,
    private readonly modelId: string,
  ) {}
  get configured(): boolean {
    return Boolean(this.ai);
  }
  async complete(env: Env, call: ModelCallContext): Promise<ModelResponse> {
    if (!this.ai) throw new Error('Workers AI binding (AI) is not bound in this environment');
    const out = (await callWorkersAiBinding(env, egressCtx(call), {
      modelId: this.modelId,
      payload: call.payload,
      policyDecisionId: call.policyDecisionId,
      ...(call.maxOutputTokens ? { maxOutputTokens: call.maxOutputTokens } : {}),
    })) as { response?: unknown; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const prompt = call.payload.userTask;
    const text = extractWorkersAiText(out);
    const inputTokens = out?.usage?.prompt_tokens ?? estimateTokens(prompt);
    const outputTokens = out?.usage?.completion_tokens ?? estimateTokens(text);
    return { text, usage: { inputTokens, outputTokens, neurons: neuronsFor(this.modelId, inputTokens, outputTokens) } };
  }
}

/**
 * Deterministic fake implementing the SAME adapter interface, used
 * only under CF_TEST_MODE (tests) — Miniflare has no Workers AI.
 * Behaviour is driven by prompt markers so tests can script outcomes
 * honestly (the marker is test scaffolding, not product behaviour):
 *  - prompt containing `FAIL:provider` -> throws (provider failure);
 *  - a verification prompt (starts with `VERIFY_CLAIM:`) answers
 *    `VERDICT:PASS`, or `VERDICT:FAIL` when the prompt also contains
 *    the `FORCE_FAIL` marker (the engine embeds the step input in the
 *    verification prompt, so a test forces rejection through input);
 *  - otherwise the text is `fake:<model>:<prompt-hash-prefix>` — a
 *    reproducible, clearly-fake completion.
 */
export class FakeModelAdapter implements ModelAdapter {
  readonly provider: string;
  readonly unverifiedLive = false;
  readonly configured = true;
  constructor(
    provider: string,
    private readonly modelId: string,
  ) {
    this.provider = provider;
  }
  async complete(_env: Env, call: ModelCallContext): Promise<ModelResponse> {
    const prompt = call.payload.userTask;
    if (prompt.includes(`RATELIMIT:${this.modelId}`)) {
      throw new Error('HTTP 429 Too Many Requests: rate limit exceeded (test marker)');
    }
    if (prompt.includes(`FAILMODEL:${this.modelId}`)) {
      // Per-model failure marker (test scaffolding, EKONOMIA
      // TOKENÓW 2026-12-18): unlike FAIL:provider, which fails
      // every model, this one fails ONLY the named model.
      throw new Error(`fake provider failure for model ${this.modelId} (test marker)`);
    }
    if (prompt.includes(`EMPTYMODEL:${this.modelId}`)) {
      // Per-model empty-answer marker (test scaffolding): the
      // named model completes with NO text — the small model's
      // silent low-quality outcome the in-step economy
      // escalation exists to rescue.
      return { text: '', usage: { inputTokens: 10, outputTokens: 0, neurons: 1 } };
    }
    if (prompt.includes('FAIL:provider')) {
      throw new Error('fake provider failure (test marker)');
    }
    const hash = await sha256Hex(prompt);
    const text = prompt.startsWith('VERIFY_CLAIM:')
      ? prompt.includes('FORCE_FAIL')
        ? 'VERDICT:FAIL'
        : 'VERDICT:PASS'
      : `fake:${this.modelId}:${hash.slice(0, 12)}`;
    const inputTokens = estimateTokens(prompt);
    const outputTokens = estimateTokens(text);
    return {
      text,
      usage: { inputTokens, outputTokens, neurons: neuronsFor(this.modelId, inputTokens, outputTokens) },
    };
  }
}

/** Meta Model API slot — mirrors the monolith's meta-muse adapter:
 * the same endpoint shape, Contributor models blocked globally, and
 * an honest unconfigured state without a key. */
export const META_MUSE_MODELS: Record<PyramidTier, string> = {
  worker: 'muse-ember-1.1',
  supervisor: 'muse-spark-1.3',
  coordinator: 'muse-wonder-1.0',
};
const CONTRIBUTOR_BLOCKED = /contributor/i;

export class MetaMuseAdapter implements ModelAdapter {
  readonly provider = 'meta-muse';
  readonly unverifiedLive = true;
  constructor(
    private readonly apiKey: string | undefined,
    private readonly modelId: string,
  ) {}
  get configured(): boolean {
    return Boolean(this.apiKey) && !CONTRIBUTOR_BLOCKED.test(this.modelId);
  }
  async complete(env: Env, call: ModelCallContext): Promise<ModelResponse> {
    if (CONTRIBUTOR_BLOCKED.test(this.modelId)) {
      throw new Error(`Contributor model '${this.modelId}' is blocked globally: it trains on content`);
    }
    if (!this.apiKey) throw new Error('Meta Model API key is not configured (owner decision 2026-12-14: key later)');
    // CF-8a: the HTTP exit belongs to the egress gateway — it injects
    // the key after the exact-host check and audits before connecting.
    const result = await callModel(env, egressCtx(call), {
      providerId: 'meta-muse',
      modelId: this.modelId,
      payload: call.payload,
      policyDecisionId: call.policyDecisionId,
      ...(call.maxOutputTokens ? { maxOutputTokens: call.maxOutputTokens } : {}),
    });
    const json = result.json as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = json.choices?.[0]?.message?.content ?? '';
    const inputTokens = json.usage?.prompt_tokens ?? estimateTokens(call.payload.userTask);
    const outputTokens = json.usage?.completion_tokens ?? estimateTokens(text);
    // Paid track: neurons do not apply; the USD budget gate is what
    // stops calls (budget 0 by owner decision). usage.neurons is 0.
    return { text, usage: { inputTokens, outputTokens, neurons: 0 } };
  }
}

/** ADAPTER EGRESS KROKÓW MISJI (etap 4 przyrostu workflow,
 * audyt 2026-12-22 pkt 2): do tego przyrostu płaszczyzna misji
 * wykonywała wyłącznie tor Workers AI — planModelRoute
 * z plane:'mission' filtrował kandydatów do wpisów workers-ai,
 * więc głowa kolektywu (Nemotron 3 Ultra na NVIDIA) istniała
 * w tabelach ról verify/forecast/mission tylko jako zapis:
 * żaden krok misji nie mógł jej realnie wykonać. Ten adapter
 * wykonuje wpis kolektywu dostawcy HTTP przez tę samą fortecę
 * egress, którą jeździ płaszczyzna czatu (callChatCompletion:
 * allowlista modeli, bramka Free Quota, audyt egress, dokładny
 * host z env albo katalogu) — krok misji staje się jedną
 * wiadomością użytkownika z treścią zadania (ModelTaskPayload
 * nie ma innego kształtu dla tekstu zadania; decyzja polityki
 * kroku jest przekazywana fortecy tak samo jak na torze
 * platformy). Obsługiwani są wyłącznie dostawcy z kanałem
 * czatowym fortecy; wpis spoza tej listy raportuje
 * configured=false i wybór trasy pomija go uczciwie, zamiast
 * udawać wywołanie. Neurony nie dotyczą tras HTTP (usage 0) —
 * ich dyscypliną jest Free Quota fortecy i telemetria
 * llm_usage z prawdziwymi tokenami, zapisywana przez
 * runModelStep dla prób nieplatformowych. unverifiedLive jak
 * u pozostałych adapterów: ścieżka jest kompletna, żywy dowód
 * należy do pomiaru po wdrożeniu klucza NVIDIA. */
export const COLLECTIVE_HTTP_PROVIDERS: ReadonlySet<string> = new Set(['groq', 'nvidia', 'openrouter', 'gemini']);

export class CollectiveHttpAdapter implements ModelAdapter {
  readonly provider: string;
  readonly unverifiedLive = true;
  constructor(
    provider: string,
    private readonly modelId: string,
    private readonly configuredFlag: boolean,
  ) {
    this.provider = provider;
  }
  get configured(): boolean {
    return this.configuredFlag && COLLECTIVE_HTTP_PROVIDERS.has(this.provider);
  }
  async complete(env: Env, call: ModelCallContext): Promise<ModelResponse> {
    if (!this.configured) throw new Error(`collective HTTP route ${this.provider}/${this.modelId} is not configured`);
    try {
      const result = await callChatCompletion(env, egressCtx(call), {
        providerId: this.provider,
        modelId: this.modelId,
        messages: [{ role: 'user', content: call.payload.userTask }],
        policyDecisionId: call.policyDecisionId,
        ...(call.maxOutputTokens ? { maxOutputTokens: call.maxOutputTokens } : {}),
      });
      return {
        text: result.text,
        usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, neurons: 0 },
      };
    } catch (e) {
      // Normalize fortress errors to the plain-Error shape the
      // step's error classifier reads (its classes key on
      // 'HTTP 429' / 'timed out' / 'HTTP 5xx' markers, which the
      // fortress messages already carry).
      if (e instanceof ChatProviderError) throw new Error(e.message);
      throw e;
    }
  }
}

/** The collective registry entry behind a (provider, model)
 * pair, or null when the pair is not a collective entry (tier
 * models of the platform track resolve this way to null and
 * keep their historical handling). */
export function collectiveEntryFor(provider: string, model: string) {
  return MODEL_COLLECTIVE.find((e) => e.provider === provider && e.model === model) ?? null;
}

// ------------------------------------------------------------ environment + policies
export interface ModelEnv {
  AI?: AiBindingLike;
  CF_TEST_MODE?: string;
  META_MODEL_API_KEY?: string;
  META_MUSE_BUDGET_USD?: string;
  WORKERS_AI_NEURONS_DAILY_LIMIT?: string;
  GROQ_API_KEY?: string;
  NVIDIA_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  GEMINI_API_KEY?: string;
  DASHSCOPE_API_KEY?: string;
  HF_TOKEN?: string;
}

export const DEFAULT_NEURONS_DAILY = 10_000;
/** Tier shares of the daily neuron pool (design §4.4): 50/30/15/5. */
export const TIER_SHARES: Record<string, number> = { worker: 0.5, supervisor: 0.3, coordinator: 0.15, reserve: 0.05 };

export function neuronPool(env: ModelEnv): number {
  const n = Number(env.WORKERS_AI_NEURONS_DAILY_LIMIT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_NEURONS_DAILY;
}

export function tierBudget(env: ModelEnv, tier: string): number {
  return Math.floor(neuronPool(env) * (TIER_SHARES[tier] ?? 0));
}

interface PolicyRow {
  org_id: string;
  provider: string;
  model: string;
  data_class: string;
  decision: string;
  dpa_ref: string | null;
}

/** Seed the platform-default policies for an organization (design
 * §4.4: the seed approves NOTHING for confidential data). Policies
 * are per-organization rows in D1; the defaults are inserted once
 * (INSERT OR IGNORE), and an operator may tighten them per org —
 * loosening confidential access requires an approved row WITH a DPA
 * reference, which only an operator can write.
 *  - workers-ai (free platform track): public approved (the prompt
 *    is the caller's own text; the platform processes no stored user
 *    data), confidential DENIED — free models are never approved for
 *    confidential data (RADAR monolith rule);
 *  - meta-muse (paid track): denied for both classes until the
 *    operator approves it (and the key/budget gates pass). */
export async function ensureModelPolicies(db: D1Database, orgId: string): Promise<void> {
  if (policySeedMemo.get(db)?.has(orgId)) return;
  const rows: [string, string, string, string][] = [];
  for (const m of Object.values(WORKERS_AI_MODELS)) {
    rows.push(['workers-ai', m.id, 'public', 'approved']);
    rows.push(['workers-ai', m.id, 'confidential', 'denied']);
  }
  for (const m of Object.values(META_MUSE_MODELS)) {
    rows.push(['meta-muse', m, 'public', 'denied']);
    rows.push(['meta-muse', m, 'confidential', 'denied']);
  }
  // ETAP 4 (adapter egress kroków misji): wpisy kolektywu —
  // te same reguły co tor platformy. Darmowy wpis:
  // public = approved, confidential = denied (seed nie
  // zatwierdza NIC dla danych poufnych — jak wyżej). Wpis
  // płatny: denied w obu klasach (i tak nigdy nie jest
  // 'configured' — zasada FREE_ONLY w entryConfigured).
  // Bez tych wierszy bramka polityk (Gate 3 w runModelStep)
  // odrzucałaby każdy model kolektywu jako
  // model_not_registered i głowa nie miałaby czego wykonać;
  // rejestracja pozostaje aktem platformy (ten seed), a
  // operator może zaostrzyć polityki per organizacja.
  for (const e of MODEL_COLLECTIVE) {
    rows.push([e.provider, e.model, 'public', e.access === 'free' ? 'approved' : 'denied']);
    rows.push([e.provider, e.model, 'confidential', 'denied']);
  }
  // Wydajność seeda (etap 4): rejestr kolektywu to ~200 wierszy
  // polityk — zapis idzie wielowierszowymi INSERT-ami (porcje
  // po 15 wierszy = 75 parametrów, pod limitem zmiennych
  // lokalnego D1), a nie porcją pojedynczych zapytań na każde
  // wywołanie bramki.
  // Memo per instancja bazy (WeakMap): seed jest idempotentny
  // (INSERT OR IGNORE), więc w obrębie izolatu ponowne
  // zasiewanie tej samej organizacji jest pomijane; świeża
  // baza (nowy obiekt) zawsze dostaje pełny seed.
  const CHUNK = 15;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, NULL)').join(', ');
    await db
      .prepare(`INSERT OR IGNORE INTO model_policies (org_id, provider, model, data_class, decision, dpa_ref) VALUES ${placeholders}`)
      .bind(...chunk.flatMap(([provider, model, dataClass, decision]) => [orgId, provider, model, dataClass, decision]))
      .run();
  }
  let seeded = policySeedMemo.get(db);
  if (!seeded) {
    seeded = new Set<string>();
    policySeedMemo.set(db, seeded);
  }
  seeded.add(orgId);
}

const policySeedMemo = new WeakMap<D1Database, Set<string>>();

async function loadPolicy(
  db: D1Database,
  orgId: string,
  provider: string,
  model: string,
  dataClass: DataClass,
): Promise<PolicyRow | null> {
  return db
    .prepare('SELECT * FROM model_policies WHERE org_id = ? AND provider = ? AND model = ? AND data_class = ?')
    .bind(orgId, provider, model, dataClass)
    .first<PolicyRow>();
}

/** Policy gate (design §4.4): unregistered = denied. `confidential`
 * requires an approved decision AND a DPA reference on the row. */
export function policyVerdict(policy: PolicyRow | null, dataClass: DataClass): { allowed: boolean; reason: string } {
  if (!policy) return { allowed: false, reason: 'model_not_registered: no policy row for this model and data class — registration is the operator\u2019s explicit act' };
  if (policy.decision !== 'approved') return { allowed: false, reason: `policy decision for this model and ${dataClass} data is 'denied'` };
  if (dataClass === 'confidential' && !policy.dpa_ref) {
    return { allowed: false, reason: 'confidential data requires a DPA reference on the policy row; none is recorded' };
  }
  return { allowed: true, reason: 'approved by policy' };
}

// ------------------------------------------------------------ neuron budget
export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

async function reserveNeurons(
  db: D1Database,
  env: ModelEnv,
  tier: PyramidTier,
  amount: number,
): Promise<{ ok: boolean; sourceTier: string | null }> {
  const day = utcDay();
  const now = nowIso();
  const tryTier = async (t: string, budget: number): Promise<boolean> => {
    await db
      .prepare(
        `INSERT INTO ai_budget_days (day, tier, reserved_neurons, used_neurons, updated_at)
         VALUES (?, ?, 0, 0, ?) ON CONFLICT (day, tier) DO NOTHING`,
      )
      .bind(day, t, now)
      .run();
    const res = await db
      .prepare(
        'UPDATE ai_budget_days SET reserved_neurons = reserved_neurons + ?, updated_at = ? WHERE day = ? AND tier = ? AND reserved_neurons + used_neurons + ? <= ?',
      )
      .bind(amount, now, day, t, amount, budget)
      .run();
    return (res.meta.changes ?? 0) > 0;
  };
  if (await tryTier(tier, tierBudget(env, tier))) return { ok: true, sourceTier: tier };
  // The reserve layer serves ONLY the coordinator and ONLY for
  // verification/escalation (design §4.4).
  if (tier === 'coordinator' && (await tryTier('reserve', tierBudget(env, 'reserve')))) {
    return { ok: true, sourceTier: 'reserve' };
  }
  return { ok: false, sourceTier: null };
}

/** The pyramid tier a Workers AI model id belongs to, or null
 * when the id is not a tier model. The neuron budget follows the
 * MODEL actually called (its neurons are priced per model), not
 * the step's nominal tier: when Router v2 — or the quota cascade
 * — serves a step on another tier's model, the reservation and
 * the settlement land on that model's tier budget. */
export function tierForModelId(modelId: string): PyramidTier | null {
  for (const [tier, m] of Object.entries(WORKERS_AI_MODELS)) {
    if (m.id === modelId) return tier as PyramidTier;
  }
  return null;
}

/** Read-only headroom probe mirroring reserveNeurons exactly
 * (own tier, plus the reserve tier for the coordinator): could a
 * reservation of `amount` neurons land on this tier right now?
 * The quota cascade consults it BEFORE attempting a candidate —
 * a candidate whose tier cannot hold the reservation is skipped
 * without a call and without a ledger row, so a fully exhausted
 * pool still produces exactly one honest blocked_budget row. */
async function tierBudgetHeadroom(db: D1Database, env: ModelEnv, modelTier: string, amount: number): Promise<boolean> {
  const day = utcDay();
  const { results } = await db
    .prepare('SELECT tier, reserved_neurons, used_neurons FROM ai_budget_days WHERE day = ?')
    .bind(day)
    .all<{ tier: string; reserved_neurons: number; used_neurons: number }>()
    .catch(() => ({ results: [] as { tier: string; reserved_neurons: number; used_neurons: number }[] }));
  const remaining = (t: string): number => {
    const row = results.find((r) => r.tier === t);
    return tierBudget(env, t) - ((row?.reserved_neurons ?? 0) + (row?.used_neurons ?? 0));
  };
  if (remaining(modelTier) >= amount) return true;
  if (modelTier === 'coordinator' && remaining('reserve') >= amount) return true;
  return false;
}

async function settleNeurons(
  db: D1Database,
  sourceTier: string,
  reserved: number,
  used: number,
): Promise<void> {
  const day = utcDay();
  await db
    .prepare(
      'UPDATE ai_budget_days SET reserved_neurons = MAX(0, reserved_neurons - ?), used_neurons = used_neurons + ?, updated_at = ? WHERE day = ? AND tier = ?',
    )
    .bind(reserved, used, nowIso(), day, sourceTier)
    .run();
}

export interface AiUsageRow {
  tier: string;
  budget_neurons: number;
  reserved_neurons: number;
  used_neurons: number;
}

export async function aiUsage(db: D1Database, env: ModelEnv): Promise<{ day: string; pool: number; tiers: AiUsageRow[] }> {
  const day = utcDay();
  const { results } = await db
    .prepare('SELECT tier, reserved_neurons, used_neurons FROM ai_budget_days WHERE day = ?')
    .bind(day)
    .all<{ tier: string; reserved_neurons: number; used_neurons: number }>();
  const byTier = new Map(results.map((r) => [r.tier, r]));
  const tiers = ['worker', 'supervisor', 'coordinator', 'reserve'].map((tier) => ({
    tier,
    budget_neurons: tierBudget(env, tier),
    reserved_neurons: byTier.get(tier)?.reserved_neurons ?? 0,
    used_neurons: byTier.get(tier)?.used_neurons ?? 0,
  }));
  return { day, pool: neuronPool(env), tiers };
}

// ------------------------------------------------------------ the gated model step
export interface ModelStepResult {
  status: 'completed' | 'blocked' | 'failed';
  provider?: string;
  model?: string;
  tier?: PyramidTier;
  text?: string;
  output?: Record<string, unknown>;
  error?: string;
  failureId?: string;
  escalatedTo?: PyramidTier | null;
  /** CF-26: the Router v2 trace, present when the step carried a
   * task type — which candidates were tried, which key served,
   * and whether the route was degraded (and why). */
  route?: {
    task_type: string;
    primary_key: string | null;
    serving_key: string | null;
    degraded: boolean;
    degradation_reasons: string[];
    candidates_tried: string[];
  };
  /** EKONOMIA TOKENÓW (2026-12-18): the step's weight class,
   * the output budget the plan set for it, and the model the
   * light-class demotion moved it away from (null = no
   * demotion). Present on every step that carried a task type
   * or an explicit budget/shape input. */
  economy?: {
    weight_class: TaskWeightClass;
    output_budget: number;
    demoted_from: string | null;
  };
}

function classifyModelError(err: unknown): ModelErrorClass {
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout|timed out|deadline/i.test(msg)) return 'timeout';
  // Quota weather is its own class (owner 2026-12-18): a 429 /
  // rate-limit / quota refusal is NOT a provider failure — the
  // in-step quota cascade (runModelStep) keys on this class to
  // move the step to the next configured route instead of
  // recording an ordinary failure and escalating blindly.
  if (/HTTP 429|too many requests|rate.?limit|quota/i.test(msg)) return 'rate_limited';
  if (/unavailable|network|fetch failed|HTTP 5\d\d/i.test(msg)) return 'provider_unavailable';
  return 'provider_error';
}

export async function runModelStep(
  db: D1Database,
  env: ModelEnv,
  input: {
    organizationId: string;
    missionId: string;
    stepId: string;
    agentId: string;
    tier: PyramidTier;
    prompt: string;
    dataClass: DataClass;
    track?: 'workers-ai' | 'meta-muse';
    /** Verification call: the result must be checked by the NEXT
     * tier up (producer != verifier, design §4.7). */
    forVerification?: boolean;
    /** CF-8: the task is linked to a person record (Brain
     * person_links). External HTTP models are then refused outright
     * — a profile never becomes prompt material (design §1.6/§2.5). */
    personLinked?: boolean;
    /** CF-26: the Router v2 task type (docs/MODEL_COLLECTIVE.md
     * §5). When present on the workers-ai track, the collective's
     * plan for the task SELECTS the step's model (demotion in
     * this domain and cross-verification can move the choice off
     * the tier model), failures are recorded in Failure Memory
     * WITH this domain, and the result carries the route trace.
     * Absent = the CF-7 behaviour, unchanged. */
    taskType?: ModelTaskType;
    /** CF-26: the model that produced the content under
     * verification (cross-verification input for the router). */
    producerModel?: { provider: string; model: string };
    /** EKONOMIA TOKENÓW (2026-12-18): explicit output budget
     * override (max tokens). Absent = the route plan's budget
     * from src/token-economy.ts (shape + weight class). */
    maxOutputTokens?: number;
    /** EKONOMIA TOKENÓW: the caller's output-shape hint (e.g.
     * 'long_form' for report steps) — wins over the detector. */
    outputShape?: OutputShape;
    /** EKONOMIA TOKENÓW: this call IS a quality escalation (the
     * missions layer re-running a step at a higher tier, or
     * re-running a producer whose output a verifier rejected).
     * Escalation calls are never demoted — demoting them would
     * silently undo the escalation the caller just paid for. */
    economyEscalation?: boolean;
  },
): Promise<ModelStepResult> {
  const track = input.track ?? 'workers-ai';
  const tier = input.tier;
  const tierModelId =
    track === 'workers-ai' ? WORKERS_AI_MODELS[tier].id : META_MUSE_MODELS[tier];
  const testMode = env.CF_TEST_MODE === '1';

  const contract = getContract(input.agentId);
  const promptHash = await sha256Hex(input.prompt);

  // CF-26 Router v2: the plan SELECTS this step's model. Without
  // a task type the selection is exactly the tier model (CF-7).
  // With one, the collective's plan for the task decides: the
  // step's tier model serves unless Failure Memory demoted it in
  // this domain (then the plan's first configured, non-demoted
  // candidate serves), and a verification step follows the plan's
  // cross-family order outright. Provider-failure fallback stays
  // where CF-7 put it — the caller's tier-escalation walks the
  // same platform ladder between steps; the router's job is the
  // choice, the escalation's job is the retry. QUOTA weather is
  // the one exception (owner 2026-12-18): a budget refusal or a
  // 429 on the selected model walks the plan's remaining
  // candidates inside this step (the quota cascade at the end of
  // this function), because deferring the whole mission while a
  // configured route still has quota is exactly the shutdown the
  // owner ordered removed. The route trace names the choice, the
  // cascade and any degradation behind them.
  let routePlan: ModelRoutePlan | null = null;
  let selectedModelId = tierModelId;
  let planOrdered: ModelRoutePlan['candidates'] = [];
  if (track === 'workers-ai' && input.taskType) {
    routePlan = await planModelRoute(db, env as unknown as Env, {
      organizationId: input.organizationId,
      taskType: input.taskType,
      ...(input.producerModel ? { producerModel: input.producerModel } : {}),
      // ETAP 4 (audyt workflow pkt 2): plan NIE jest już
      // filtrowany do płaszczyzny misji (plane:'mission'
      // zostawiał wyłącznie wpisy workers-ai). Adapter egress
      // (CollectiveHttpAdapter) wykonuje wpisy HTTP kolektywu
      // przez fortecę, więc plan obejmuje całą tabelę ról —
      // z głową Nemotronem na czele verify/forecast/mission —
      // a wybór poniżej i kaskada rozstrzygają, który kandydat
      // jest WYKONALNY na tej płaszczyźnie (platforma albo
      // kanał czatowy fortecy) i skonfigurowany.
      // The plan's firewall flags must describe THIS step's data
      // class, not the 'public' default — the quota cascade below
      // filters its candidates by them.
      dataClass: input.dataClass,
    }).catch(() => null);
    if (routePlan) {
      const planOrder = routePlan.candidates;
      const ordered =
        input.forVerification && input.producerModel
          ? planOrder
          : [
              ...planOrder.filter((c) => c.model === tierModelId),
              ...planOrder.filter((c) => c.model !== tierModelId),
            ];
      planOrdered = ordered;
      // A candidate can SERVE a mission step only when an
      // adapter on this plane can execute it: the platform
      // binding (workers-ai) or a fortress chat channel
      // (CollectiveHttpAdapter's provider set). A person-linked
      // step narrows that to the platform alone — external HTTP
      // models never receive person-linked tasks (CF-8), so
      // they are not selectable here at all, not merely gated
      // per attempt (Gate 1b below stays as defense in depth).
      const executable = (c: ModelRoutePlan['candidates'][number]): boolean =>
        c.provider === 'workers-ai' || (COLLECTIVE_HTTP_PROVIDERS.has(c.provider) && !input.personLinked);
      // The selection is POLICY-AWARE (etap 4): a candidate
      // whose policy row denies this step's data class (or who
      // has no row at all — registration is the operator's act)
      // is not selectable, so a step never burns attempts
      // walking routes that Gate 3 would only refuse. When NO
      // candidate passes, the selection stays on the tier model
      // and Gate 3 delivers the single honest blocked_policy
      // refusal, exactly as before this increment (the
      // confidential-data contract of CF-7).
      await ensureModelPolicies(db, input.organizationId);
      const policyOk = new Map<string, boolean>();
      for (const c of ordered) {
        const policy = await loadPolicy(db, input.organizationId, c.provider, c.model, input.dataClass);
        policyOk.set(c.key, policyVerdict(policy, input.dataClass).allowed);
      }
      const serving =
        ordered.find((c) => c.configured && !c.demoted_in_domain && executable(c) && policyOk.get(c.key) === true) ??
        ordered.find((c) => c.configured && executable(c) && policyOk.get(c.key) === true);
      if (serving) selectedModelId = serving.model;
    }
  }
  // EKONOMIA TOKENÓW (polecenie właściciela 2026-12-18 04:31):
  // the step's weight is scored BEFORE any call — deterministically,
  // from the estimated input size and the task type — and the
  // route plan carries a hard output budget per output shape.
  // A LIGHT step never rides a large/judge-class tier model: the
  // selection below is capped at the worker tier model (the
  // demotion is an economy default, never a quality verdict —
  // failures escalate through the caller's tier ladder and an
  // empty answer retries the assigned model in-step, below).
  // Verification steps are exempt: producer != verifier is a
  // correctness rule, and the verdict's saving is its 24-token
  // output budget, not a smaller judge. Steps WITHOUT a task
  // type (the calibration drill above all — it exists to measure
  // a named tier model) are never demoted either.
  const weightClass = classifyTaskWeight({
    inputTokens: estimateTokens(input.prompt),
    ...(input.taskType ? { taskType: input.taskType } : {}),
  });
  const outputShape =
    input.outputShape ??
    detectOutputShape({
      ...(input.taskType ? { taskType: input.taskType } : {}),
      prompt: input.prompt,
      ...(input.forVerification ? { forVerification: true } : {}),
    });
  const effectiveMaxOutput = input.maxOutputTokens ?? outputBudgetFor({ shape: outputShape, weightClass });

  // EKONOMIA TOKENÓW: the light-class cap. The selected model —
  // whether the tier model or the plan's serving candidate — is
  // replaced by the worker tier model when this step classified
  // light (see the classification block above for the exemptions).
  // The demoted-from model stays in the plan's candidate list, so
  // the quota cascade can still reach it. Quality escalation on
  // FAILURE stays with the caller (the missions layer escalates
  // tier by tier — starting from the small model is strictly
  // cheaper than the old ladder, and retrying the assigned model
  // here as well would double every failure row and neuron,
  // the opposite of the goal); the one in-step rescue is the
  // EMPTY completion below. Caller-flagged escalation calls
  // (economyEscalation) skip the demotion entirely.
  let economyDemotedFrom: string | null = null;
  if (
    track === 'workers-ai' &&
    input.taskType &&
    input.taskType !== 'verify' &&
    !input.forVerification &&
    !input.economyEscalation &&
    weightClass === 'light' &&
    tierForModelId(selectedModelId) !== null &&
    tierForModelId(selectedModelId) !== 'worker'
  ) {
    economyDemotedFrom = selectedModelId;
    selectedModelId = WORKERS_AI_MODELS.worker.id;
  }
  const routeTrace = (
    served: StepCandidate | null,
    triedModels: string[] = served ? [served.model] : [],
    extraReasons: string[] = [],
  ): ModelStepResult['route'] => {
    if (!routePlan) return undefined;
    // ETAP 4: dopasowanie po parze (dostawca, model) — ten sam
    // identyfikator modelu na dwóch trasach to dwaj różni
    // kandydaci planu i dwa różne klucze w śladzie.
    const servedKey = served ? (routePlan.candidates.find((c) => c.provider === served.provider && c.model === served.model)?.key ?? null) : null;
    const servedCandidate = served ? routePlan.candidates.find((c) => c.provider === served.provider && c.model === served.model) : undefined;
    // Klucz NOMINALNY kroku (korekta etapu 4 po pełnej suicie):
    // degradacja znaczy „obsłużył ktoś inny niż przydzielony",
    // a nie „inny niż pierwszy kandydat planu". Dla kroku
    // weryfikacji przydziałem jest primary planu (weryfikator
    // z innej rodziny); dla pozostałych kroków — model tieru
    // kroku. Przed przyrostem serving_key planu == przydział
    // kroku (plan filtrowany do platformy), więc porównanie do
    // serving_key było tym samym; po otwarciu planu na kolektyw
    // głowa planu (Nemotron) zrobiłaby z każdej zwykłej obsługi
    // tierowej fałszywą „degradację".
    const nominalKey =
      input.forVerification && input.producerModel
        ? routePlan.primary_key
        : (routePlan.candidates.find((c) => c.model === tierModelId)?.key ?? routePlan.primary_key);
    return {
      task_type: routePlan.task_type,
      primary_key: routePlan.primary_key,
      serving_key: servedKey ?? routePlan.serving_key,
      degraded:
        routePlan.degraded ||
        extraReasons.length > 0 ||
        (servedKey !== null && servedKey !== nominalKey) ||
        Boolean(servedCandidate?.demoted_in_domain),
      degradation_reasons: [...routePlan.degradation_reasons, ...extraReasons],
      candidates_tried: triedModels,
    };
  };

  // Ledger statuses are the migration's closed set: ok / error /
  // blocked_policy / blocked_budget / blocked_anti_repeat /
  // blocked_no_model.
  const ledgerStatus = (s: string): string =>
    s === 'completed' ? 'ok' : s === 'failed' ? 'error' : s === 'blocked_no_provider' ? 'blocked_no_model' : s;
  const writeLedger = async (
    provider: string,
    model: string,
    row: {
      status: string;
      neuronsReserved?: number;
      neuronsUsed?: number;
      errorClass?: string | null;
    },
  ): Promise<void> => {
    await db
      .prepare(
        `INSERT INTO model_calls (id, org_id, mission_id, step_id, agent_id, tier, track, provider, model, data_class,
           est_neurons, actual_neurons, est_cost_usd, status, error_class, prompt_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        input.organizationId,
        input.missionId,
        input.stepId,
        input.agentId,
        tier,
        track,
        provider,
        model,
        input.dataClass,
        row.neuronsReserved ?? 0,
        row.neuronsUsed ?? null,
        ledgerStatus(row.status),
        row.errorClass ?? null,
        promptHash,
        nowIso(),
      )
      .run();
  };

  // llmOptimizer (CF-17) run guard: one run per mission; a mission
  // that already spent its model-step budget stops here, readably,
  // instead of escalating forever. CF-26 checks it ONCE, ahead of
  // the candidate ladder — the guard judges the run, not a
  // candidate; telemetry for each real call is recorded at its
  // outcome inside the attempt (the mission plane meters Neurons,
  // not tokens — token fields stay 0 rather than invented).
  await beginRun(db, { organizationId: input.organizationId, runId: input.missionId, agentName: input.agentId });
  const runGuard = await guardRunStep(db, { organizationId: input.organizationId, runId: input.missionId, maxSteps: MISSION_MAX_STEPS_PER_RUN });
  if (!runGuard.allowed) {
    await writeLedger(track, tierModelId, { status: 'blocked_budget' });
    return {
      status: 'blocked',
      provider: track,
      model: tierModelId,
      tier,
      error: `llm_optimizer_run_limit: ${runGuard.reason} after ${runGuard.steps} model steps in this mission`,
      route: routeTrace(null),
    };
  }

  // The per-call neuron reservation cap (the agent contract's
  // maximum) — computed once: the quota cascade's headroom probe
  // outside attemptCandidate reasons about the same amount.
  const reserveCap = contract?.limits.maxNeuronsPerCall ?? 1000;

  // ETAP 4: an attempt is addressed to a CANDIDATE
  // (provider + model), not a bare model id — the same model id
  // can exist on several routes, and the route decides both the
  // adapter and which gates apply (platform gates for
  // workers-ai, fortress gates for collective HTTP routes).
  interface StepCandidate {
    provider: string;
    model: string;
  }
  const candidateForModel = (modelId: string): StepCandidate => {
    const fromPlan = planOrdered.find((c) => c.model === modelId);
    return fromPlan ? { provider: fromPlan.provider, model: fromPlan.model } : { provider: track, model: modelId };
  };
  const selectedCandidate: StepCandidate = candidateForModel(selectedModelId);
  const adapterFor = (c: StepCandidate): ModelAdapter => {
    if (testMode) return new FakeModelAdapter(c.provider, c.model);
    if (c.provider === 'workers-ai') return new WorkersAiAdapter(env.AI, c.model);
    if (c.provider === 'meta-muse') return new MetaMuseAdapter(env.META_MODEL_API_KEY, c.model);
    const entry = collectiveEntryFor(c.provider, c.model);
    return new CollectiveHttpAdapter(c.provider, c.model, entry ? entryConfigured(env as unknown as Env, entry) : false);
  };

  // The selected model, through every CF-7 gate. The gates are
  // per (provider, model): a policy denial or an anti-repeat
  // block names THIS model in the ledger and the result, exactly
  // as CF-7 recorded it.
  // NAPRAWA 0.38.0: budżet faktycznie użyty w ostatniej próbie
  // (po podłodze rozumowania / podniesieniu po pustce) — wynik
  // kroku raportuje tę liczbę, nie surowy budżet planu.
  let lastAttemptBudget = effectiveMaxOutput;
  const attemptCandidate = async (candidate: StepCandidate, maxOutputTokensOverride?: number): Promise<ModelStepResult> => {
    const modelId = candidate.model;
    // Podłoga modelu rozumującego liczona per MODEL PRÓBY:
    // model rozumujący (Qwen3/gpt-oss/QwQ/R1) zjada budżet
    // rozumowaniem — przy budżecie klasy lekkiej (256) zwracał
    // pusty tekst (pomiar 0.37.0). Patrz budgetForServingModel.
    const attemptBudget = maxOutputTokensOverride ?? budgetForServingModel(effectiveMaxOutput, modelId, outputShape);
    lastAttemptBudget = attemptBudget;
    const adapter: ModelAdapter = adapterFor(candidate);
    const ledger = (row: {
      status: string;
      neuronsReserved?: number;
      neuronsUsed?: number;
      errorClass?: string | null;
    }): Promise<void> => writeLedger(adapter.provider, modelId, row);

  // Gate 1 — configured.
  if (!adapter.configured) {
    await ledger({ status: 'blocked_no_provider' });
    return {
      status: 'blocked',
      provider: adapter.provider,
      model: modelId,
      tier,
      error:
        adapter.provider === 'meta-muse'
          ? 'unconfigured: Meta Model API key is not set (owner decision 2026-12-14: key later); nothing was called'
          : adapter.provider === 'workers-ai'
            ? 'blocked/no_provider: the Workers AI binding is not available in this environment'
            : `unconfigured: collective route ${adapter.provider}/${modelId} is not configured (missing secret or no fortress chat channel for this provider); nothing was called`,
    };
  }

  // Gate 1b (CF-8) — person-linked tasks never call external HTTP
  // models. The block is recorded like every other gate refusal.
  // ETAP 4: the gate keys on the ATTEMPTED route, not the track —
  // with collective HTTP routes on the mission plane, EVERY
  // non-platform adapter is an external HTTP model for this rule
  // (selection already excludes them for person-linked steps;
  // this gate is the per-attempt defense in depth).
  if (input.personLinked && adapter.provider !== 'workers-ai') {
    await ledger({ status: 'blocked_policy' });
    return {
      status: 'blocked',
      provider: adapter.provider,
      model: modelId,
      tier,
      error:
        'blocked_person_context_external_model: this task is linked to a person record; external HTTP models never receive person-linked tasks (design §1.6)',
    };
  }

  // Gate 1c (CF-27) — the foundation circuit breaker. The Workers
  // AI platform is the mission plane's foundation: after a streak
  // of infrastructure failures its circuit opens and steps are
  // refused BEFORE the call (the mission records a named block
  // instead of burning its step budget on a dead platform); the
  // first call after the window is the recovery probe. Test mode's
  // deterministic fake is not a provider and bypasses the fuse.
  if (adapter.provider === 'workers-ai' && failsafeEnabled(env as { CF_TEST_MODE?: string })) {
    const gate = await breakerGate(db, 'model:workers-ai');
    if (!gate.allowed) {
      await ledger({ status: 'blocked_policy' });
      return {
        status: 'blocked',
        provider: adapter.provider,
        model: modelId,
        tier,
        error: 'circuit_open: the Workers AI foundation circuit is open after repeated failures; the step was not attempted (CF-27 failsafe)',
      };
    }
  }

  // Gate 2 — Failure Memory anti-repeat for this (provider, model).
  const anti = await checkModelAntiRepeat(db, {
    organizationId: input.organizationId,
    agentId: input.agentId,
    provider: adapter.provider,
    model: modelId,
  });
  if (anti.blocked) {
    await ledger({ status: 'blocked_anti_repeat' });
    return { status: 'blocked', provider: adapter.provider, model: modelId, tier, error: anti.reason, failureId: anti.failureId };
  }

  // Gate 2b — „błąd raz" guardian (przyrost PIRAMIDA 2026-12-16,
  // src/error-once.ts): an ACTIVE guardian minted from this
  // model's repeated failures closes the route until a human
  // admin retires it; a retry justification does not lift it.
  const guardian = await checkGuardians(db, {
    organizationId: input.organizationId,
    subjectRef: `${adapter.provider}/${modelId}`,
    domain: input.taskType ?? null,
  }).catch(() => ({ blocked: false }) as { blocked: boolean; reason?: string });
  if (guardian.blocked) {
    await ledger({ status: 'blocked_anti_repeat' });
    return { status: 'blocked', provider: adapter.provider, model: modelId, tier, error: guardian.reason };
  }

  // Gate 3 — model policy (seeded platform defaults per org; the
  // seed approves nothing for confidential data).
  await ensureModelPolicies(db, input.organizationId);
  const policy = await loadPolicy(db, input.organizationId, adapter.provider, modelId, input.dataClass);
  const verdict = policyVerdict(policy, input.dataClass);
  if (!verdict.allowed) {
    await ledger({ status: 'blocked_policy' });
    return { status: 'blocked', provider: adapter.provider, model: modelId, tier, error: `blocked_policy: ${verdict.reason}` };
  }

  // Paid track: the USD budget gate (0 by owner decision = no calls).
  if (adapter.provider === 'meta-muse') {
    const budgetUsd = Number(env.META_MUSE_BUDGET_USD ?? '0');
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
      await ledger({ status: 'blocked_policy' });
      return {
        status: 'blocked',
        provider: adapter.provider,
        model: modelId,
        tier,
        error: 'blocked_policy: the Meta Muse paid budget is 0 USD (owner decision 2026-12-14); paid calls are disabled',
      };
    }
  }

  // Gate 4 — neuron budget reservation (platform track only).
  // The budget follows the MODEL being attempted (tierForModelId),
  // not the step's nominal tier — that is what lets the quota
  // cascade cure one tier's exhaustion on another tier's model.
  const modelTier = tierForModelId(modelId) ?? tier;
  let sourceTier: string | null = null;
  if (adapter.provider === 'workers-ai') {
    const reservation = await reserveNeurons(db, env, modelTier, reserveCap);
    if (!reservation.ok) {
      await ledger({ status: 'blocked_budget' });
      return {
        status: 'blocked',
        provider: adapter.provider,
        model: modelId,
        tier,
        error: `blocked_budget: the ${modelTier} tier neuron budget for today is exhausted; no call was made`,
      };
    }
    sourceTier = reservation.sourceTier;
  }

  // Gate 5 — the call. CF-8a: the prompt becomes a ModelTaskPayload
  // (the only shape the egress gateway accepts — it has no field for
  // a profile, facts, memory or secrets) and the policy verdict
  // becomes a fresh, single-purpose decision the gateway
  // re-validates before connecting.
  let payload: ModelTaskPayload;
  let policyDecisionId: string;
  try {
    payload = buildModelTaskPayload({
      taskCode: input.agentId,
      instructionTemplateId: 'pyramid-step-v1',
      userTask: input.prompt,
      sourceEvidence: [],
      outputSchemaId: 'text-v1',
      dataClass: input.dataClass === 'confidential' ? 'task_internal' : 'public',
    });
    policyDecisionId = await createModelPolicyDecision(db, {
      organizationId: input.organizationId,
      provider: adapter.provider,
      model: modelId,
      dataClass: input.dataClass,
      decision: 'approved',
      reason: verdict.reason,
    });
  } catch (e) {
    await ledger({ status: 'blocked_policy' });
    return {
      status: 'blocked',
      provider: adapter.provider,
      model: modelId,
      tier,
      error: `blocked_policy: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  try {
    const response = await adapter.complete({ ...(env as ModelEnv), DB: db } as Env, {
      payload,
      policyDecisionId,
      organizationId: input.organizationId,
      missionId: input.missionId,
      stepId: input.stepId,
      maxOutputTokens: attemptBudget,
    });
    if (sourceTier) await settleNeurons(db, sourceTier, reserveCap, response.usage.neurons);
    await ledger({
      status: 'completed',
      neuronsReserved: reserveCap,
      neuronsUsed: response.usage.neurons,
    });
    await recordUsage(db, {
      organizationId: input.organizationId,
      provider: adapter.provider,
      model: modelId,
      agentName: input.agentId,
      runId: input.missionId,
      status: 'ok',
      // ETAP 4: próby HTTP kolektywu raportują PRAWDZIWE tokeny
      // do telemetrii pul (llm_usage_daily) — zużycie darmowej
      // puli dostawcy przez kroki misji ma być widoczne dla
      // snapshotu pul i prognoz wyczerpania tak samo jak ruch
      // czatu. Tor platformy zostaje przy metryce neuronów
      // (jego wiersze historycznie niosą 0 tokenów — bez zmian).
      ...(adapter.provider !== 'workers-ai'
        ? { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens }
        : {}),
    });
    await settleRunStep(db, { organizationId: input.organizationId, runId: input.missionId });
    // CF-27: a completed call closes the foundation circuit.
    if (adapter.provider === 'workers-ai' && failsafeEnabled(env as { CF_TEST_MODE?: string })) {
      await breakerSuccess(db, 'model:workers-ai');
    }
    await appendAudit(db, {
      organizationId: input.organizationId,
      actorType: 'system',
      action: 'model.call_completed',
      entityType: 'mission_step',
      entityId: input.stepId,
      metadata: {
        provider: adapter.provider,
        model: modelId,
        tier,
        neurons: response.usage.neurons,
        unverified_live: adapter.unverifiedLive && !testMode,
      },
    }).catch(() => undefined);
    return {
      status: 'completed',
      provider: adapter.provider,
      model: modelId,
      tier,
      text: response.text,
      output: {
        model: modelId,
        provider: adapter.provider,
        tier,
        neurons_used: response.usage.neurons,
        unverified_live: adapter.unverifiedLive && !testMode,
        text: response.text,
      },
    };
  } catch (err) {
    if (sourceTier) await settleNeurons(db, sourceTier, reserveCap, 0);
    const errorClass = classifyModelError(err);
    const message = err instanceof Error ? err.message : String(err);
    const escalatedTo = escalateTier(tier);
    const recorded = await recordModelFailure(db, {
      organizationId: input.organizationId,
      agentId: input.agentId,
      provider: adapter.provider,
      model: modelId,
      tier,
      errorClass,
      errorMessage: message,
      missionId: input.missionId,
      escalatedFromTier: tier,
      escalatedToTier: escalatedTo,
      // CF-26: the failure is recorded WITH its domain, so Router
      // v2 can demote this model in the domain it failed in.
      ...(input.taskType ? { domain: input.taskType } : {}),
    });
    await ledger({ status: 'failed', neuronsReserved: reserveCap, errorClass });
    await recordUsage(db, {
      organizationId: input.organizationId,
      provider: adapter.provider,
      model: modelId,
      agentName: input.agentId,
      runId: input.missionId,
      status: 'error',
      errorMessage: `${errorClass}: ${message}`,
    });
    // CF-27: a failed call feeds the foundation circuit breaker.
    if (adapter.provider === 'workers-ai' && failsafeEnabled(env as { CF_TEST_MODE?: string })) {
      await breakerFailure(db, 'model:workers-ai', `${errorClass}: ${message}`);
    }
    await settleRunStep(db, { organizationId: input.organizationId, runId: input.missionId });
    return {
      status: 'failed',
      provider: adapter.provider,
      model: modelId,
      tier,
      error: `${errorClass}: ${message}`,
      failureId: recorded.failureId,
      escalatedTo,
    };
  }
  };

  // KASKADA KWOTOWA (polecenie właściciela 2026-12-18 02:47:
  // „ustawić tak, żeby wyczerpanie limitu nie wyłączało
  // aplikacji"): quota exhaustion on ONE route must not stop the
  // step while another configured route can still serve it. When
  // the selected model's attempt ends in quota weather — the
  // floor's neuron-budget refusal (blocked_budget) or a provider
  // 429 (error class rate_limited) — the step walks the route
  // plan's remaining configured, firewall-clear candidates IN
  // THE SAME mission step, in plan order. Only when every
  // candidate is quota-blocked does the step return the block —
  // and only then does the caller's deferral (missions.ts,
  // QuotaDeferralError) park the mission until the window reset.
  // Other blocks and failures (policy, anti-repeat, guardian,
  // circuit, provider_error) do NOT cascade here: they name this
  // model or this platform, and the caller's tier escalation and
  // Failure Memory already own them. The cascade never leaves
  // the plan, so it can never reach a paid entry or a route the
  // data firewall bars for this step's data class.
  // ETAP 4: kandydaci kaskady to pary (dostawca, model) —
  // plan obejmuje dziś także trasy HTTP kolektywu, a ten sam
  // identyfikator modelu może istnieć na kilku trasach.
  // Wykonalność jak przy wyborze: platforma albo kanał czatowy
  // fortecy; krok powiązany z osobą nie schodzi nigdy na HTTP.
  const cascadeCandidates: StepCandidate[] = [selectedCandidate];
  if (routePlan && track === 'workers-ai') {
    const eligible = planOrdered.filter(
      (c) =>
        c.configured &&
        !c.firewall_blocked &&
        (c.provider === 'workers-ai' || COLLECTIVE_HTTP_PROVIDERS.has(c.provider)) &&
        !(input.personLinked && c.provider !== 'workers-ai') &&
        !cascadeCandidates.some((x) => x.provider === c.provider && x.model === c.model),
    );
    // Kolejność kaskady (etap 4): krok WERYFIKACJI chodzi w
    // kolejności planu (porządek międzyrodzinny jest jego
    // sensem); każdy inny krok chodzi najpierw po kandydatach
    // PLATFORMY w kolejności planu, a dopiero potem po trasach
    // HTTP — eskalacja tierów platformy (worker → supervisor →
    // coordinator) zostaje więc dokładnie taka, jak przed
    // przyrostem, a kolektyw jest zapleczem, nie zamiennikiem.
    const verificationOrder = Boolean(input.forVerification && input.producerModel);
    const ordered = verificationOrder
      ? eligible
      : [...eligible.filter((c) => c.provider === 'workers-ai'), ...eligible.filter((c) => c.provider !== 'workers-ai')];
    for (const c of ordered) cascadeCandidates.push({ provider: c.provider, model: c.model });
  }
  const quotaTrigger = (r: ModelStepResult): 'budget' | 'rate_limit' | null => {
    if (r.status === 'blocked' && typeof r.error === 'string' && r.error.startsWith('blocked_budget')) return 'budget';
    if (r.status === 'failed' && typeof r.error === 'string' && r.error.startsWith('rate_limited:')) return 'rate_limit';
    return null;
  };
  // ETAP 4 (korekta po pełnej suicie): odmowa polityki NIE
  // kaskaduje. Wybór kandydata powyżej jest świadomy polityk
  // (kandydat z odmową dla klasy danych kroku nie jest w ogóle
  // wybieralny), więc blocked_policy z próby znaczy, że każda
  // wybieralna trasa została już odmówiona — krok zwraca JEDNĄ
  // uczciwą odmowę, jak w kontrakcie CF-7 sprzed przyrostu.
  const triedModels: string[] = [];
  const cascadeReasons: string[] = [];
  let result = await attemptCandidate(cascadeCandidates[0]!);
  let lastAttempted = cascadeCandidates[0]!;
  triedModels.push(lastAttempted.model);
  let trigger = quotaTrigger(result);
  for (let i = 1; trigger !== null && i < cascadeCandidates.length; i++) {
    const candidate = cascadeCandidates[i]!;
    if (trigger === 'budget' && candidate.provider !== 'workers-ai') {
      // Dyscyplina budżetowa (etap 4): odmowa budżetowa
      // (blocked_budget) rządzi WYŁĄCZNIE pulą platformy —
      // budżet neuronów nie dotyczy tras HTTP kolektywu, więc
      // kaskada budżetowa ich nie próbuje i nie nazywa; krok
      // przy pustej puli zwraca odmowę, a wywołujący odracza
      // misję jak przed przyrostem (workflow 2026-12-16).
      // Limit 429 to pogoda dostawcy — chodzi po wszystkich
      // wykonalnych kandydatach.
      continue;
    }
    if (trigger === 'budget' && candidate.provider === 'workers-ai') {
      // A budget cascade attempt is made only when the
      // candidate's tier can actually hold the reservation —
      // otherwise the attempt would be a guaranteed refusal, and
      // skipping it (named in the trace, no call, no ledger row)
      // keeps a fully exhausted pool at exactly one honest
      // blocked_budget row, as before. (HTTP candidates reserve
      // no neurons — the probe does not apply to them.)
      const candidateTier = tierForModelId(candidate.model) ?? tier;
      const headroom = await tierBudgetHeadroom(db, env, candidateTier, reserveCap).catch(() => false);
      if (!headroom) {
        cascadeReasons.push(
          `quota_cascade_skip: ${candidate.model} — budżet tieru ${candidateTier} też nie udźwignie rezerwacji; kandydat pominięty bez wywołania`,
        );
        continue;
      }
    }
    cascadeReasons.push(
      `quota_cascade: ${trigger === 'budget' ? 'budżet neuronów wyczerpany' : 'limit 429'} na ${triedModels[triedModels.length - 1]} — krok przechodzi na ${candidate.model} w tej samej misji`,
    );
    result = await attemptCandidate(candidate);
    lastAttempted = candidate;
    triedModels.push(candidate.model);
    trigger = quotaTrigger(result);
  }

  // EKONOMIA TOKENÓW — eskalacja jakościowa: a light step the
  // small model completed with an EMPTY answer (its silent
  // low-quality outcome — no error, nothing to verify) is
  // retried ONCE on the model the step was actually assigned,
  // inside this step. A FAILED small-model attempt does NOT
  // retry here: the caller's tier escalation owns failures
  // (CF-7 pins one failure row per tier attempt in Failure
  // Memory), and it now starts from the small model — cheaper
  // ladder, same quality ceiling. A quota block does not
  // escalate here either (the cascade above already walked
  // every configured candidate).
  if (economyDemotedFrom) {
    cascadeReasons.unshift(
      `token_economy: klasa lekka (wejście ~${estimateTokens(input.prompt)} tok.) — krok obsługuje model tieru worker zamiast ${economyDemotedFrom}; budżet wyjścia ${effectiveMaxOutput} tok.`,
    );
    if (result.status === 'completed' && !(result.text ?? '').trim()) {
      cascadeReasons.push(
        `token_economy_escalation: mały model odpowiedział pustą treścią — krok ponowiony na przydzielonym modelu ${economyDemotedFrom} w tej samej misji`,
      );
      result = await attemptCandidate(candidateForModel(economyDemotedFrom));
      triedModels.push(economyDemotedFrom);
    }
  }

  // NAPRAWA 0.38.0 — ratunek po PUSTCE na modelu docelowym:
  // krok misji (z typem zadania; wiertło kalibracyjne jest z
  // tego wyłączone jak z democji — mierzy nazwany model, a
  // puste ukończenie jest dla niego wynikiem platformowym),
  // który zakończył się pustym/whitespace-only tekstem, jest
  // ponawiany JEDEN raz w tym samym kroku z PODNIESIONYM
  // budżetem wyjścia (×4, sufit 2048, nie mniej niż podłoga
  // modelu rozumującego). Pustka nie jest błędem dostawcy —
  // nie tworzy wiersza Failure Memory; to budżet zjadł
  // odpowiedź. Gdy także ponowienie wraca puste, krok zwraca
  // pustkę UCZCIWIE (weryfikator w missions.ts odrzuca ją
  // werdyktem fail i eskaluje producenta — pustka nigdy nie
  // dostaje „pass").
  if (input.taskType && result.status === 'completed' && !(result.text ?? '').trim()) {
    const servedModel = result.model ?? selectedModelId;
    const raisedBudget = Math.min(2048, Math.max(lastAttemptBudget * 4, budgetForServingModel(effectiveMaxOutput, servedModel, outputShape)));
    cascadeReasons.push(
      `empty_output_retry: model ${servedModel} ukończył krok PUSTYM tekstem przy budżecie ${lastAttemptBudget} tok. — ponowienie w tym samym kroku z budżetem ${raisedBudget} tok.`,
    );
    result = await attemptCandidate({ provider: result.provider ?? track, model: servedModel }, raisedBudget);
    triedModels.push(servedModel);
  }

  // The route trace rides the result (and the step output, on
  // completion) so the audit shows which models the step actually
  // tried, which one served, and whether the route was degraded
  // (and why) — the cascade included.
  const route = routeTrace(
    result.status === 'completed' ? { provider: result.provider ?? track, model: result.model ?? selectedModelId } : null,
    triedModels,
    cascadeReasons,
  );
  if (route) {
    result.route = route;
    if (result.status === 'completed' && result.output) result.output = { ...result.output, route };
  }
  if (input.taskType || input.maxOutputTokens !== undefined || input.outputShape !== undefined) {
    result.economy = { weight_class: weightClass, output_budget: lastAttemptBudget, demoted_from: economyDemotedFrom };
    if (result.status === 'completed' && result.output) result.output = { ...result.output, economy: result.economy };
  }
  return result;
}
