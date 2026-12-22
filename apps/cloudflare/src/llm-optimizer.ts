import type { Env } from './providers.js';
import { newId, nowIso } from './db.js';

/**
 * llmOptimizer (owner spec 2026-12-15) — the single place that
 * knows what CORE's model calls cost, how much free pool is left,
 * and when an agent run must stop. It is a layer OVER the existing
 * machinery, not a second router:
 *  - the egress gateway still owns every network call, key and
 *    audit entry;
 *  - the chat router (src/core-models.ts) and the mission model
 *    plane (src/models.ts) still own their failover chains;
 *  - this module owns the POOL CONFIG (free/paid, list prices,
 *    daily limits, safety margin, cooldown), the TELEMETRY
 *    (llm_usage_events + llm_usage_daily, migration 0020), the
 *    RUN GUARD (llm_runs: max steps / max cost per runId) and the
 *    ADMIN AGGREGATOR behind GET /v1/admin/llm-optimizer.
 * Callers record through recordUsage() exactly once per call —
 * the routers call it from their existing per-attempt ledger, so
 * no call site duplicates this logic.
 */

// ------------------------------------------------------------ pool config
export type LlmBillingType = 'free' | 'paid';

export interface LlmModelEntry {
  provider: string;
  model: string;
  billingType: LlmBillingType;
  /** USD per 1M tokens. For `paid` entries this is the real price
   * the owner pays; for `free` entries it is the provider's list
   * price, used ONLY to value the free usage (est_value_usd) —
   * a free call always costs 0. Null = no published price. */
  priceInPer1M: number | null;
  priceOutPer1M: number | null;
  /** Free-pool daily caps (operator-tunable defaults from the
   * providers' published free tiers, December 2026). Null = the
   * pool is metered but has no configured cap. */
  dailyRequests: number | null;
  dailyTokens: number | null;
  /** The model the CORE chat chain tries first for this provider
   * — pool pressure is judged on the primary model's entry. */
  chatPrimary?: boolean;
  /** Paid-fallback candidate: reachable only when the owner
   * enables paid fallback (LLM_PAID_FALLBACK_ENABLED=1) and the
   * paid budget has room. */
  paidFallback?: boolean;
}

export const POOL_MARGIN = 0.9; // free pools are treated as spent at 90%
export const COOLDOWN_MS = 5 * 60_000; // circuit breaker: after a streak of >=2 infrastructure errors, a model rests 5 minutes (a lone 429 is rate-limit weather, not an outage)
/** NAPRAWA 0.38.0 (pomiar 0.37.0-ekonomia): okno stanu
 * billingowego. Potwierdzony HTTP 402 (konto bez środków —
 * dostawca NIE serwuje) nie jest pogodą limitową ani awarią
 * infrastruktury: to STAN KONTA, który sam się nie zmieni.
 * Dostawca, którego NAJNOWSZE zdarzenie w telemetrii (okno
 * 24 h) to błąd 402, jest POMIJANY w drabinie czatu z nazwaną
 * degradacją 'billing_unavailable' — bez cichych prób
 * kończących się 402. Po oknie drabina robi JEDNĄ próbę
 * kontrolną: sukces (najnowsze zdarzenie ok/fallback) zdejmuje
 * stan, kolejny 402 go odnawia. Trasa NIE jest usuwana z
 * rejestru — zmienia się tylko jej udział w drabinie. */
export const BILLING_UNAVAILABLE_LOOKBACK_MS = 24 * 60 * 60_000;

/** Providers whose account is in a confirmed billing-unavailable
 * state: the provider's LATEST REAL CALL OUTCOME inside the
 * lookback window is an HTTP 402 error. Any later success clears
 * the state (the latest outcome wins — the account demonstrably
 * served again). Only real attempts count as outcomes:
 * 'blocked_limit' rows are the OPTIMIZER's own refusals (pool
 * margin / cooldown / billing skips), not provider answers —
 * the first live check of this function (2026-12-18, D1 org
 * org-axel) proved they otherwise MASK the state: Mistral's
 * newest event was a cooldown blocked_limit written seconds
 * after its last real 402. Derived purely from
 * llm_usage_events, so the state is evidence, not
 * configuration. */
export async function billingUnavailableProviders(db: D1Database, organizationId: string): Promise<string[]> {
  const since = new Date(Date.now() - BILLING_UNAVAILABLE_LOOKBACK_MS).toISOString();
  const { results } = await db
    .prepare(
      `SELECT provider, status, http_status, ts FROM llm_usage_events
        WHERE organization_id = ? AND ts >= ? AND status IN ('ok', 'fallback', 'error', 'rate_limited') ORDER BY ts ASC`,
    )
    .bind(organizationId, since)
    .all<{ provider: string; status: string; http_status: number | null; ts: string }>()
    .catch(() => ({ results: [] as { provider: string; status: string; http_status: number | null; ts: string }[] }));
  const latest = new Map<string, { status: string; http_status: number | null }>();
  for (const ev of results) latest.set(ev.provider, { status: ev.status, http_status: ev.http_status });
  const out: string[] = [];
  for (const [provider, ev] of latest) {
    if (ev.status === 'error' && ev.http_status === 402) out.push(provider);
  }
  return out.sort();
}
export const CHAT_MAX_STEPS_PER_RUN = 12; // provider attempts per CORE turn
export const MISSION_MAX_STEPS_PER_RUN = 60; // model steps per mission

export const LLM_POOL: readonly LlmModelEntry[] = [
  // ---- free first line (the CORE chat chain, in chain order)
  // llama-3.3-70b-versatile REMOVED 2026-12-16 (przyrost piramidy):
  // the id left Groq's catalog (404); the Groq chat primary is
  // openai/gpt-oss-120b, first in the pool as it is first in the
  // chat chain.
  // KOREKTA KAP GROQ 2026-12-18 (dokument AI-WYCZERPANIE §2.1):
  // Groq ściął plan darmowy od 14.12.2026 do 100 zapytań/dobę
  // i 200 000 tokenów/dobę NA MODEL (wcześniej 1 000 zap./dobę;
  // Qwen3.8-27B miał w tej puli zawyżone 500k tokenów). Kapy
  // poniżej mówią prawdę po korekcie, żeby router planował na
  // rzeczywistych limitach, a nie odkrywał je przez 429.
  { provider: 'groq', model: 'openai/gpt-oss-120b', billingType: 'free', priceInPer1M: 0.15, priceOutPer1M: 0.6, dailyRequests: 100, dailyTokens: 200_000, chatPrimary: true },
  // llama-3.1-8b-instant REMOVED 2026-12-16 (przyrost potwora):
  // probe of the owner's Groq account returned 404
  // model_not_found; the live catalog (11 models) carries no
  // Llama chat id at all.
  { provider: 'mistral', model: 'mistral-small-latest', billingType: 'free', priceInPer1M: 0.1, priceOutPer1M: 0.3, dailyRequests: 2000, dailyTokens: 1_000_000, chatPrimary: true },
  { provider: 'mistral', model: 'mistral-large-latest', billingType: 'free', priceInPer1M: 2.0, priceOutPer1M: 6.0, dailyRequests: 2000, dailyTokens: 1_000_000 },
  { provider: 'gemini', model: 'gemini-4-hydrogen', billingType: 'free', priceInPer1M: 1.5, priceOutPer1M: 7.5, dailyRequests: 20, dailyTokens: null },
  { provider: 'gemini', model: 'gemini-3.8-flash', billingType: 'free', priceInPer1M: 1.5, priceOutPer1M: 7.5, dailyRequests: 500, dailyTokens: null, chatPrimary: true },
  { provider: 'gemini', model: 'gemini-3.6-flash', billingType: 'free', priceInPer1M: 1.5, priceOutPer1M: 7.5, dailyRequests: 500, dailyTokens: null },
  // CF-26: the Workers AI chat primary is the collective's
  // foundation (Qwen3.8-27B since the 2026-12-16 pyramid
  // increment replaced the withdrawn Qwen3-30B-A3B id); the rest
  // of the platform ladder (QwQ reasoning, gpt-oss
  // reserve/coordinator) is metered too.
  { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: 10_000, dailyTokens: null, chatPrimary: true },
  { provider: 'workers-ai', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: 10_000, dailyTokens: null },
  { provider: 'workers-ai', model: '@cf/openai/gpt-oss-120b', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: 10_000, dailyTokens: null },
  { provider: 'workers-ai', model: '@cf/meta/llama-3.1-8b-instruct-fp8-fast', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: 10_000, dailyTokens: null },
  // CF-26: the reserve family and the Qwen quality rung on Groq
  // (the gpt-oss-120b entry itself sits at the top of the pool —
  // it is the chat chain's Groq primary since 2026-12-16).
  { provider: 'groq', model: 'openai/gpt-oss-20b', billingType: 'free', priceInPer1M: 0.05, priceOutPer1M: 0.2, dailyRequests: 100, dailyTokens: 200_000 },
  { provider: 'groq', model: 'qwen/qwen3.8-27b', billingType: 'free', priceInPer1M: 0.29, priceOutPer1M: 0.59, dailyRequests: 100, dailyTokens: 200_000 },
  { provider: 'nvidia', model: 'nvidia/nemotron-3-ultra-550b-a55b', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: 10_000, dailyTokens: null, chatPrimary: true },
  // 'meta/muse-glimmer-30b' REMOVED 2026-12-16 (przyrost
  // potwora): absent from the live NVIDIA catalog (33 endpoints
  // fetched with the owner's key the same day).
  { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: 10_000, dailyTokens: null },
  // 0.40.0 (przyrost porządkowy): głównym modelem OpenRouter jest
  // GLM-5.3 :free (muse-ember-1.1:free wyszedł z katalogu — 404 w
  // teście dymnym 2026-12-18); kap 50 zap./dobę to pula :free
  // KONTA, wspólna dla wszystkich tras :free tego dostawcy.
  { provider: 'openrouter', model: 'z-ai/glm-5.3:free', billingType: 'free', priceInPer1M: 0, priceOutPer1M: 0, dailyRequests: 50, dailyTokens: null, chatPrimary: true },
  { provider: 'openrouter', model: 'google/gemma-4-31b-it:free', billingType: 'free', priceInPer1M: 0, priceOutPer1M: 0, dailyRequests: 50, dailyTokens: null },
  // Wiersze puli Qwen REMOVED 2026-12-22 (0.47.0): kapy
  // 11 000 tokenów/dobę dla qwen3.8-max/flash z przyrostu
  // 2026-12-21 zakładały zweryfikowany grant free 1M tokenów —
  // zweryfikowany odczyt Free Quota z 2026-12-22 grantu dla
  // modeli czatu NIE potwierdził (brak wiersza, „No data found"),
  // więc trasy są zdemotowane i pula ich nie mierzy. Zweryfi-
  // kowane wpisy Alibaby z 0.47.0 (embedding, Wan, audio) są
  // rezerwą wykonawczą bez trasy — z zasady bez kapów puli,
  // bo kapa bez wywołań udawałaby zużycie, którego nie ma.
  // ---- voice pools (metered, no configured daily cap)
  { provider: 'groq', model: 'whisper-large-v3-turbo', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: null, dailyTokens: null },
  { provider: 'google', model: 'google-cloud-speech-recognize', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: null, dailyTokens: null },
  { provider: 'google', model: 'google-cloud-tts', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: null, dailyTokens: null },
  { provider: 'nvidia', model: 'parakeet-tdt-0.6b', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: null, dailyTokens: null },
  { provider: 'nvidia', model: 'magpie-tts-multilingual', billingType: 'free', priceInPer1M: null, priceOutPer1M: null, dailyRequests: null, dailyTokens: null },
  // ---- paid fallbacks (owner spec §6: ~$10/month to start,
  // Gemini Flash-Lite first, Meta Muse as the alternative). The
  // gateway's registries bound what is actually reachable: the
  // OpenRouter gateway refuses non-:free ids by design, so the
  // Muse paid entry activates only through a future paid route;
  // it is config-honest here (priced, budgeted, never called
  // while unreachable).
  { provider: 'gemini', model: 'gemini-3.6-flash', billingType: 'paid', priceInPer1M: 1.5, priceOutPer1M: 7.5, dailyRequests: null, dailyTokens: null, paidFallback: true },
  { provider: 'openrouter', model: 'meta/muse-ember-1.1', billingType: 'paid', priceInPer1M: 0.07, priceOutPer1M: 0.35, dailyRequests: null, dailyTokens: null, paidFallback: true },
];

export function poolEntry(provider: string, model: string, billingType?: LlmBillingType): LlmModelEntry | null {
  return (
    LLM_POOL.find((e) => e.provider === provider && e.model === model && (billingType === undefined || e.billingType === billingType)) ?? null
  );
}

export function estimateUsd(entry: LlmModelEntry | null, inputTokens: number, outputTokens: number): number {
  if (!entry || entry.priceInPer1M === null || entry.priceOutPer1M === null) return 0;
  return (inputTokens * entry.priceInPer1M + outputTokens * entry.priceOutPer1M) / 1_000_000;
}

export function paidBudget(env: Env): { dailyUsd: number; monthlyUsd: number; enabled: boolean } {
  const vars = env as unknown as Record<string, string | undefined>;
  const daily = Number(vars['LLM_PAID_BUDGET_DAILY_USD']);
  const monthly = Number(vars['LLM_PAID_BUDGET_MONTHLY_USD']);
  return {
    dailyUsd: Number.isFinite(daily) && daily > 0 ? daily : 1,
    monthlyUsd: Number.isFinite(monthly) && monthly > 0 ? monthly : 10,
    enabled: vars['LLM_PAID_FALLBACK_ENABLED'] === '1',
  };
}

// ------------------------------------------------------------ sanitization
/** Error text for telemetry: provider messages are useful, secrets
 * are not. Strip credential-shaped substrings and cap the length —
 * llm_usage_events must never become a secret store. */
export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:nvapi-|AIza|sk-|ghp_|xox[bpas]-)[A-Za-z0-9._\-+/=]+/g, '[redacted-key]')
    .replace(/\b(api[_-]?key|apikey|secret|token|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .slice(0, 300);
}

// ------------------------------------------------------------ recording
export type LlmUsageStatus = 'ok' | 'rate_limited' | 'fallback' | 'blocked_limit' | 'error';

export interface LlmUsageInput {
  organizationId: string;
  provider: string;
  model: string;
  billingType?: LlmBillingType;
  agentName: string;
  runId?: string | null;
  userId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  status: LlmUsageStatus;
  httpStatus?: number | null;
  latencyMs?: number | null;
  errorMessage?: string | null;
}

export async function recordUsage(db: D1Database, input: LlmUsageInput): Promise<void> {
  const entry = poolEntry(input.provider, input.model, input.billingType);
  const billingType = input.billingType ?? entry?.billingType ?? 'free';
  const inputTokens = Math.max(0, Math.floor(input.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens ?? 0));
  const valued = estimateUsd(entry, inputTokens, outputTokens);
  const estCostUsd = billingType === 'paid' ? valued : 0;
  const estValueUsd = billingType === 'free' ? valued : 0;
  const ts = nowIso();
  const day = ts.slice(0, 10);
  // CF-24 (operational optimization): the event row and its
  // daily aggregate are ONE telemetry fact — they are written as
  // a single D1 batch instead of two round trips on the hot path
  // of every model call in the system. Atomicity is the honest
  // semantics here: an event without its aggregate (or the
  // reverse) would corrupt the pool counters either way.
  const eventStmt = db
    .prepare(
      `INSERT INTO llm_usage_events (id, organization_id, ts, provider, model, billing_type, agent_name, run_id, user_id,
         input_tokens, output_tokens, est_cost_usd, est_value_usd, status, http_status, latency_ms, error_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId(),
      input.organizationId,
      ts,
      input.provider,
      input.model,
      billingType,
      input.agentName,
      input.runId ?? null,
      input.userId ?? null,
      inputTokens,
      outputTokens,
      estCostUsd,
      estValueUsd,
      input.status,
      input.httpStatus ?? null,
      input.latencyMs ?? null,
      input.errorMessage ? sanitizeErrorMessage(input.errorMessage) : null,
    );
  const dailyStmt = db
    .prepare(
      `INSERT INTO llm_usage_daily (organization_id, day, provider, model, billing_type, calls, ok_calls, error_calls, input_tokens, output_tokens, est_cost_usd, est_value_usd)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, day, provider, model, billing_type) DO UPDATE SET
         calls = calls + 1,
         ok_calls = ok_calls + excluded.ok_calls,
         error_calls = error_calls + excluded.error_calls,
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         est_cost_usd = est_cost_usd + excluded.est_cost_usd,
         est_value_usd = est_value_usd + excluded.est_value_usd`,
    )
    .bind(
      input.organizationId,
      day,
      input.provider,
      input.model,
      billingType,
      input.status === 'ok' || input.status === 'fallback' ? 1 : 0,
      input.status === 'error' || input.status === 'rate_limited' ? 1 : 0,
      inputTokens,
      outputTokens,
      estCostUsd,
      estValueUsd,
    );
  await db.batch([eventStmt, dailyStmt]).catch(() => undefined);
}

// ------------------------------------------------------------ run guard
export interface RunGuardVerdict {
  allowed: boolean;
  reason: string;
  steps: number;
}

/** Begin (or resume) a run row. Idempotent per (org, runId). */
export async function beginRun(
  db: D1Database,
  input: { organizationId: string; runId: string; agentName: string; userId?: string | null },
): Promise<void> {
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO llm_runs (organization_id, run_id, agent_name, user_id, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, run_id) DO NOTHING`,
    )
    .bind(input.organizationId, input.runId, input.agentName, input.userId ?? null, ts, ts)
    .run()
    .catch(() => undefined);
}

/** The anti-loop gate, checked BEFORE every model call of a run:
 * a run that already spent its steps or its cost budget is stopped
 * here — readably, with the stop persisted — instead of looping. */
export async function guardRunStep(
  db: D1Database,
  input: { organizationId: string; runId: string; maxSteps: number; maxCostUsd?: number | null },
): Promise<RunGuardVerdict> {
  const row = await db
    .prepare('SELECT steps, est_cost_usd, status FROM llm_runs WHERE organization_id = ? AND run_id = ?')
    .bind(input.organizationId, input.runId)
    .first<{ steps: number; est_cost_usd: number; status: string }>()
    .catch(() => null);
  if (!row) return { allowed: true, reason: 'run_not_registered', steps: 0 };
  if (row.status === 'stopped_limit') return { allowed: false, reason: 'run_already_stopped', steps: row.steps };
  if (row.steps >= input.maxSteps) {
    await stopRun(db, input.organizationId, input.runId, `max_steps_per_run (${input.maxSteps}) reached`);
    return { allowed: false, reason: 'max_steps_per_run', steps: row.steps };
  }
  if (input.maxCostUsd !== null && input.maxCostUsd !== undefined && row.est_cost_usd >= input.maxCostUsd) {
    await stopRun(db, input.organizationId, input.runId, `run cost budget $${input.maxCostUsd} reached`);
    return { allowed: false, reason: 'run_cost_budget', steps: row.steps };
  }
  return { allowed: true, reason: 'within_limits', steps: row.steps };
}

export async function settleRunStep(
  db: D1Database,
  input: { organizationId: string; runId: string; inputTokens?: number; outputTokens?: number; estCostUsd?: number },
): Promise<void> {
  await db
    .prepare(
      `UPDATE llm_runs SET steps = steps + 1, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
         est_cost_usd = est_cost_usd + ?, updated_at = ? WHERE organization_id = ? AND run_id = ?`,
    )
    .bind(
      Math.max(0, Math.floor(input.inputTokens ?? 0)),
      Math.max(0, Math.floor(input.outputTokens ?? 0)),
      input.estCostUsd ?? 0,
      nowIso(),
      input.organizationId,
      input.runId,
    )
    .run()
    .catch(() => undefined);
}

async function stopRun(db: D1Database, organizationId: string, runId: string, reason: string): Promise<void> {
  await db
    .prepare("UPDATE llm_runs SET status = 'stopped_limit', stop_reason = ?, updated_at = ? WHERE organization_id = ? AND run_id = ? AND status = 'active'")
    .bind(reason, nowIso(), organizationId, runId)
    .run()
    .catch(() => undefined);
}

export async function endRun(db: D1Database, organizationId: string, runId: string, status: 'completed' | 'failed'): Promise<void> {
  await db
    .prepare("UPDATE llm_runs SET status = ?, updated_at = ? WHERE organization_id = ? AND run_id = ? AND status = 'active'")
    .bind(status, nowIso(), organizationId, runId)
    .run()
    .catch(() => undefined);
}

// ------------------------------------------------------------ pool snapshot + routing plan
export interface PoolUsage {
  entry: LlmModelEntry;
  callsToday: number;
  tokensToday: number;
  pctUsed: number | null; // of the tighter of the request/token caps
  cooldownUntil: string | null;
  status: 'ok' | 'warning' | 'critical' | 'exhausted' | 'cooldown';
}

interface DailyRow {
  provider: string;
  model: string;
  billing_type: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  est_cost_usd: number;
  est_value_usd: number;
}

export async function getPoolSnapshot(db: D1Database, organizationId: string): Promise<PoolUsage[]> {
  const day = nowIso().slice(0, 10);
  const { results } = await db
    .prepare('SELECT * FROM llm_usage_daily WHERE organization_id = ? AND day = ?')
    .bind(organizationId, day)
    .all<DailyRow>()
    .catch(() => ({ results: [] as DailyRow[] }));
  const byKey = new Map(results.map((r) => [`${r.provider}|${r.model}|${r.billing_type}`, r]));
  const since = new Date(Date.now() - COOLDOWN_MS).toISOString();
  const { results: recent } = await db
    .prepare(
      `SELECT provider, model, status, ts FROM llm_usage_events
        WHERE organization_id = ? AND ts >= ? ORDER BY ts ASC`,
    )
    .bind(organizationId, since)
    .all<{ provider: string; model: string; status: string; ts: string }>()
    .catch(() => ({ results: [] as { provider: string; model: string; status: string; ts: string }[] }));
  const cooldowns = new Map<string, string>();
  // Cooldown is a circuit breaker for a provider that is DOWN,
  // not for rate-limit weather: a 429 already fails over inside
  // the turn and the daily counters guard the quota, so only a
  // streak of >= 2 infrastructure errors (5xx / timeout class,
  // recorded as 'error') with no success since opens the breaker.
  const errorStreaks = new Map<string, { count: number; lastTs: string }>();
  for (const ev of recent) {
    const key = `${ev.provider}|${ev.model}`;
    if (ev.status === 'error') {
      const streak = errorStreaks.get(key) ?? { count: 0, lastTs: ev.ts };
      streak.count += 1;
      streak.lastTs = ev.ts;
      errorStreaks.set(key, streak);
    } else if (ev.status === 'ok' || ev.status === 'fallback') {
      errorStreaks.delete(key);
    }
  }
  for (const [key, streak] of errorStreaks) {
    if (streak.count >= 2) {
      cooldowns.set(key, new Date(new Date(streak.lastTs).getTime() + COOLDOWN_MS).toISOString());
    }
  }
  return LLM_POOL.map((entry) => {
    const row = byKey.get(`${entry.provider}|${entry.model}|${entry.billingType}`);
    const callsToday = row?.calls ?? 0;
    const tokensToday = (row?.input_tokens ?? 0) + (row?.output_tokens ?? 0);
    let pct: number | null = null;
    if (entry.dailyRequests !== null) pct = callsToday / entry.dailyRequests;
    if (entry.dailyTokens !== null) {
      const tokenPct = tokensToday / entry.dailyTokens;
      pct = pct === null ? tokenPct : Math.max(pct, tokenPct);
    }
    const cooldownUntil = cooldowns.get(`${entry.provider}|${entry.model}`) ?? null;
    const inCooldown = cooldownUntil !== null && cooldownUntil > nowIso();
    let status: PoolUsage['status'] = 'ok';
    if (inCooldown) status = 'cooldown';
    else if (pct !== null && pct >= 1) status = 'exhausted';
    else if (pct !== null && pct >= 0.9) status = 'critical';
    else if (pct !== null && pct >= 0.7) status = 'warning';
    return { entry, callsToday, tokensToday, pctUsed: pct, cooldownUntil: inCooldown ? cooldownUntil : null, status };
  });
}

export interface ChatRoutePlan {
  /** provider -> reason ('pool_margin' | 'cooldown'): the chat
   * router skips these providers before spending an attempt. */
  skip: Map<string, string>;
  /** The paid fallback to try when the whole free chain failed —
   * null unless the owner enabled paid fallback AND the daily and
   * monthly paid budgets both have room. */
  paid: LlmModelEntry | null;
  paidSpendTodayUsd: number;
  paidSpendMonthUsd: number;
}

export async function planChatRoute(db: D1Database, organizationId: string, env: Env): Promise<ChatRoutePlan> {
  const snapshot = await getPoolSnapshot(db, organizationId);
  const skip = new Map<string, string>();
  for (const pool of snapshot) {
    if (!pool.entry.chatPrimary || pool.entry.billingType !== 'free') continue;
    if (pool.status === 'cooldown') skip.set(pool.entry.provider, 'cooldown');
    else if (pool.pctUsed !== null && pool.pctUsed >= POOL_MARGIN) skip.set(pool.entry.provider, 'pool_margin');
  }
  // NAPRAWA 0.38.0: potwierdzony stan billingowy (ostatnie
  // zdarzenie = HTTP 402) POMIJA trasę w drabinie z nazwaną
  // degradacją 'billing_unavailable' — powód billingowy
  // NADPISUJE cooldown/margines, bo jest bardziej konkretny:
  // konto nie serwuje, dopóki jego stan się nie zmieni (patrz
  // billingUnavailableProviders wyżej). Dotyczy każdego
  // dostawcy drabiny, nie tylko Mistrala — 402 jest faktem
  // o koncie, nie o nazwie firmy.
  for (const provider of await billingUnavailableProviders(db, organizationId).catch(() => [] as string[])) {
    skip.set(provider, 'billing_unavailable');
  }
  const month = nowIso().slice(0, 7);
  const day = nowIso().slice(0, 10);
  const spend = async (period: string, column: 'day' | 'month'): Promise<number> => {
    const row = await db
      .prepare(
        column === 'day'
          ? "SELECT COALESCE(SUM(est_cost_usd), 0) AS total FROM llm_usage_daily WHERE organization_id = ? AND day = ? AND billing_type = 'paid'"
          : "SELECT COALESCE(SUM(est_cost_usd), 0) AS total FROM llm_usage_daily WHERE organization_id = ? AND substr(day, 1, 7) = ? AND billing_type = 'paid'",
      )
      .bind(organizationId, period)
      .first<{ total: number }>()
      .catch(() => null);
    return row?.total ?? 0;
  };
  const [paidSpendTodayUsd, paidSpendMonthUsd] = await Promise.all([spend(day, 'day'), spend(month, 'month')]);
  const budget = paidBudget(env);
  let paid: LlmModelEntry | null = null;
  if (budget.enabled && paidSpendTodayUsd < budget.dailyUsd && paidSpendMonthUsd < budget.monthlyUsd) {
    // Reachability is the gateway's business: gemini's registry
    // carries the Flash-Lite model, so it is the live candidate.
    // (The OpenRouter paid entry stays unreachable while that
    // gateway is free-only — by design, not by accident.)
    paid = LLM_POOL.find((e) => e.paidFallback && e.provider === 'gemini') ?? null;
  }
  return { skip, paid, paidSpendTodayUsd, paidSpendMonthUsd };
}

// ------------------------------------------------------------ admin aggregator
export async function optimizerAdminView(db: D1Database, organizationId: string, env: Env): Promise<Record<string, unknown>> {
  const snapshot = await getPoolSnapshot(db, organizationId);
  const day = nowIso().slice(0, 10);
  const month = day.slice(0, 7);
  const budget = paidBudget(env);

  const totals = async (where: string, bind: string): Promise<DailyRow[]> => {
    const { results } = await db
      .prepare(`SELECT provider, model, billing_type, SUM(calls) AS calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(est_cost_usd) AS est_cost_usd, SUM(est_value_usd) AS est_value_usd FROM llm_usage_daily WHERE organization_id = ? AND ${where} GROUP BY provider, model, billing_type`)
      .bind(organizationId, bind)
      .all<DailyRow>()
      .catch(() => ({ results: [] as DailyRow[] }));
    return results;
  };
  const [todayRows, monthRows] = await Promise.all([totals('day = ?', day), totals('substr(day, 1, 7) = ?', month)]);
  const summarize = (rows: DailyRow[]) => {
    const byProvider = new Map<string, { calls: number; tokens: number; costUsd: number; valueUsd: number }>();
    let free = { calls: 0, tokens: 0, valueUsd: 0 };
    let paid = { calls: 0, tokens: 0, costUsd: 0 };
    for (const r of rows) {
      const tokens = r.input_tokens + r.output_tokens;
      const agg = byProvider.get(r.provider) ?? { calls: 0, tokens: 0, costUsd: 0, valueUsd: 0 };
      agg.calls += r.calls;
      agg.tokens += tokens;
      agg.costUsd += r.est_cost_usd;
      agg.valueUsd += r.est_value_usd;
      byProvider.set(r.provider, agg);
      if (r.billing_type === 'free') {
        free.calls += r.calls;
        free.tokens += tokens;
        free.valueUsd += r.est_value_usd;
      } else {
        paid.calls += r.calls;
        paid.tokens += tokens;
        paid.costUsd += r.est_cost_usd;
      }
    }
    return {
      free,
      paid,
      byProvider: [...byProvider.entries()].map(([provider, v]) => ({ provider, ...v })),
    };
  };

  const { results: agentRows } = await db
    .prepare(
      `SELECT agent_name, COUNT(*) AS calls, SUM(input_tokens + output_tokens) AS tokens, SUM(est_cost_usd) AS cost_usd
         FROM llm_usage_events WHERE organization_id = ? AND ts >= ? GROUP BY agent_name ORDER BY calls DESC`,
    )
    .bind(organizationId, `${month}-01`)
    .all<{ agent_name: string; calls: number; tokens: number; cost_usd: number }>()
    .catch(() => ({ results: [] as { agent_name: string; calls: number; tokens: number; cost_usd: number }[] }));
  const { results: stoppedRuns } = await db
    .prepare(
      `SELECT run_id, agent_name, steps, stop_reason, updated_at FROM llm_runs
        WHERE organization_id = ? AND status = 'stopped_limit' ORDER BY updated_at DESC LIMIT 20`,
    )
    .bind(organizationId)
    .all<{ run_id: string; agent_name: string; steps: number; stop_reason: string | null; updated_at: string }>()
    .catch(() => ({ results: [] as { run_id: string; agent_name: string; steps: number; stop_reason: string | null; updated_at: string }[] }));
  const { results: errorRows } = await db
    .prepare(
      `SELECT ts, provider, model, agent_name, status, http_status, error_message FROM llm_usage_events
        WHERE organization_id = ? AND status IN ('error', 'rate_limited') AND error_message IS NOT NULL
        ORDER BY ts DESC LIMIT 20`,
    )
    .bind(organizationId)
    .all<{ ts: string; provider: string; model: string; agent_name: string; status: string; http_status: number | null; error_message: string | null }>()
    .catch(() => ({ results: [] as { ts: string; provider: string; model: string; agent_name: string; status: string; http_status: number | null; error_message: string | null }[] }));

  const paidMonth = monthRows.filter((r) => r.billing_type === 'paid').reduce((s, r) => s + r.est_cost_usd, 0);
  const paidToday = todayRows.filter((r) => r.billing_type === 'paid').reduce((s, r) => s + r.est_cost_usd, 0);
  return {
    generated_at: nowIso(),
    pools: snapshot.map((p) => ({
      provider: p.entry.provider,
      model: p.entry.model,
      billing_type: p.entry.billingType,
      calls_today: p.callsToday,
      tokens_today: p.tokensToday,
      daily_requests_limit: p.entry.dailyRequests,
      daily_tokens_limit: p.entry.dailyTokens,
      pct_used: p.pctUsed === null ? null : Math.round(p.pctUsed * 1000) / 10,
      remaining_requests: p.entry.dailyRequests === null ? null : Math.max(0, p.entry.dailyRequests - p.callsToday),
      status: p.status,
      cooldown_until: p.cooldownUntil,
    })),
    costs: {
      today: summarize(todayRows),
      month: summarize(monthRows),
      paid_budget: {
        enabled: budget.enabled,
        daily_limit_usd: budget.dailyUsd,
        monthly_limit_usd: budget.monthlyUsd,
        spent_today_usd: paidToday,
        spent_month_usd: paidMonth,
        remaining_month_usd: Math.max(0, budget.monthlyUsd - paidMonth),
      },
    },
    agents: {
      activity: agentRows,
      stopped_runs: stoppedRuns,
    },
    recent_errors: errorRows,
  };
}
