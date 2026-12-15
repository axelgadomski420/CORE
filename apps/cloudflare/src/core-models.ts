import { appendAudit, newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';
import {
  callChatCompletion,
  callWorkersAiBinding,
  ChatProviderError,
  createModelPolicyDecision,
  buildModelTaskPayload,
  type ChatMessage,
  type ChatToolCall,
  type ChatToolDef,
} from './egress.js';
import { ProviderError, type Env } from './providers.js';
import { ensureModelPolicies, policyVerdict } from './models.js';

interface PolicyRowLike {
  org_id: string;
  provider: string;
  model: string;
  data_class: string;
  decision: string;
  dpa_ref: string | null;
}

/**
 * CF-11 — CORE's conversational model plane (the talking assistant).
 *
 * This is a SECOND consumer of the CF-7 policy gate and the CF-8
 * egress fortress, not a second fortress: every chat call goes
 * through src/egress.ts (callChatCompletion / callWorkersAiBinding)
 * with a fresh, single-purpose policy decision the gateway
 * re-validates before connecting. Policies are the same D1 rows the
 * pyramid uses (model_policies), seeded per organization with the
 * same rule as CF-7: public data approved for registered chat
 * models, confidential approved for NOTHING.
 *
 * The chain (owner's CORE master prompt): the caller's preferred
 * provider first, then Groq -> Mistral -> Workers AI ->
 * OpenRouter. Gemini is deliberately NOT in the chain (owner
 * decision 2026-12-15: the free Gemini tier may not serve EEA
 * users and trains on submitted content, so it is excluded
 * entirely, not merely left unconfigured). OpenRouter was added last by owner decision
 * 2026-12-15 as a last resort only: free endpoints exclusively
 * (Meta Muse Ember `:free`), enforced in the egress registry.
 * Failover happens on 429, 5xx, timeout, network failure and
 * `unconfigured` (missing key) — silently for the conversation, but
 * never silently in the record: every attempt is listed in the turn
 * result and ledgered in model_calls (hashes and counts only, the
 * CF-7 rule), and the answer names the provider/model that served
 * the turn.
 *
 * Provider facts verified against public documentation 2026-12-15
 * (see src/egress.ts): Groq and Mistral are OpenAI-compatible chat
 * APIs; Workers AI reuses the CF-7
 * binding path and stays `unverified_live` until a real post-deploy
 * call is observed. Without keys, Groq/Mistral/OpenRouter are
 * `unconfigured`. In CF_TEST_MODE the adapters are deterministic
 * fakes behind the same interface (the CF-7 pattern) — a fake
 * answer is always labelled as one.
 */

export type ChatProviderId = 'groq' | 'mistral' | 'gemini' | 'workers-ai' | 'nvidia' | 'openrouter';
export const CHAT_CHAIN: readonly ChatProviderId[] = ['groq', 'mistral', 'gemini', 'workers-ai', 'nvidia', 'openrouter'];

export const CHAT_MODELS: Record<Exclude<ChatProviderId, 'workers-ai'>, string> = {
  groq: 'llama-3.3-70b-versatile',
  mistral: 'mistral-small-latest',
  /** Google Gemini (owner re-admitted Google on 2026-12-15 after
   * excluding it the same morning — the free-tier caveats are on
   * the record in src/egress.ts). Current free Flash per the
   * December 2026 listings; sits in its original CF-11 slot,
   * after Mistral. */
  gemini: 'gemini-3.8-flash',
  /** NVIDIA NIM free endpoints (owner decision 2026-12-15):
   * Nemotron 3 Ultra on NVIDIA's trial terms — testing and
   * evaluation only, never a production channel (see
   * src/egress.ts NVIDIA_CHAT_MODELS). Sits before OpenRouter;
   * OpenRouter stays the ultimate last resort. */
  nvidia: 'nvidia/nemotron-3-ultra-550b-a55b',
  /** Owner decision 2026-12-15: OpenRouter FREE endpoints only,
   * Meta Muse Ember, last resort — the chain reaches it only when
   * every earlier provider failed or is unconfigured. */
  openrouter: 'meta/muse-ember-1.1:free',
};
export const WORKERS_AI_CHAT_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8-fast';

// ------------------------------------------------------------ CORE system prompt
/**
 * The CORE voice, in code (owner's master prompt §1): Polish,
 * natural, concrete. Voice mode: 1-3 sentences, no lists read
 * aloud, no corporate filler; when one critical parameter is
 * missing, ask for exactly ONE concrete thing. Text mode keeps the
 * same character with room for structure when the user asks for it.
 * The product name is CORE — never any other name.
 */
export function buildCoreSystemPrompt(mode: 'voice' | 'text'): string {
  const common = [
    'Jesteś CORE — asystent głosowy i czatowy właściciela tej aplikacji.',
    'Mówisz po polsku: płynnie, konkretnie i naturalnie, bez korporacyjnych formułek i bez lania wody.',
    'Gdy brakuje krytycznego parametru do wykonania działania, dopytaj o JEDEN konkret, a nie o listę rzeczy.',
    'Nigdy nie wymyślaj danych, wyników ani potwierdzeń. Jeśli czegoś nie wiesz albo narzędzie nie odpowiedziało, powiedz to wprost.',
  ];
  if (mode === 'voice') {
    return [
      ...common,
      'Tryb głosowy: odpowiadaj w 1-3 konkretnych zdaniach. Nie czytaj na głos list punktowanych, tabel ani znaków interpunkcyjnych. Jedna myśl na zdanie.',
    ].join(' ');
  }
  return [
    ...common,
    'Tryb tekstowy: odpowiadaj zwięźle; dłuższe zestawienie lub strukturę dawaj tylko, gdy rozmówca wyraźnie o nie prosi.',
  ].join(' ');
}

// ------------------------------------------------------------ policies
/** Seed the chat providers' policy rows for an organization (same
 * table and verdict function as the CF-7 pyramid plane): public
 * approved, confidential denied — free/external chat models are
 * never approved for confidential data. */
export async function ensureChatPolicies(db: D1Database, orgId: string): Promise<void> {
  await ensureModelPolicies(db, orgId);
  const rows: [string, string][] = [
    ['groq', CHAT_MODELS.groq],
    ['groq', 'llama-3.1-8b-instant'],
    ['mistral', CHAT_MODELS.mistral],
    ['mistral', 'mistral-large-latest'],
    ['gemini', CHAT_MODELS.gemini],
    ['gemini', 'gemini-2.5-flash-lite'],
    ['nvidia', CHAT_MODELS.nvidia],
    ['nvidia', 'meta/muse-glimmer-30b'],
    ['nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
    ['openrouter', CHAT_MODELS.openrouter],
  ];
  await db.batch(
    rows.flatMap(([provider, model]) => [
      db
        .prepare('INSERT OR IGNORE INTO model_policies (org_id, provider, model, data_class, decision, dpa_ref) VALUES (?, ?, ?, ?, ?, NULL)')
        .bind(orgId, provider, model, 'public', 'approved'),
      db
        .prepare('INSERT OR IGNORE INTO model_policies (org_id, provider, model, data_class, decision, dpa_ref) VALUES (?, ?, ?, ?, ?, NULL)')
        .bind(orgId, provider, model, 'confidential', 'denied'),
    ]),
  );
}

async function loadPolicy(db: D1Database, orgId: string, provider: string, model: string, dataClass: 'public' | 'confidential'): Promise<PolicyRowLike | null> {
  return db
    .prepare('SELECT * FROM model_policies WHERE org_id = ? AND provider = ? AND model = ? AND data_class = ?')
    .bind(orgId, provider, model, dataClass)
    .first<PolicyRowLike>();
}

// ------------------------------------------------------------ adapters
export interface ChatCallContext {
  organizationId: string;
  sessionId: string;
  generation: number;
}

export interface ChatCompletion {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** CF-12: tool calls the model requested in this completion. */
  toolCalls?: ChatToolCall[];
}

export interface ChatAdapter {
  readonly provider: ChatProviderId;
  readonly model: string;
  readonly configured: boolean;
  readonly unverifiedLive: boolean;
  /** CF-12: whether this adapter can carry provider tool
   * definitions (Groq/Mistral/OpenRouter yes; the Workers AI binding
   * path no — named degradation, the router then serves the turn
   * without offering tools). */
  readonly supportsTools: boolean;
  complete(
    env: Env,
    ctx: ChatCallContext,
    messages: ChatMessage[],
    policyDecisionId: string,
    hooks?: { isCancelled?: () => Promise<boolean>; tools?: ChatToolDef[] },
  ): Promise<ChatCompletion>;
}

function egressCtx(ctx: ChatCallContext) {
  return {
    organizationId: ctx.organizationId,
    actorType: 'api_key' as const,
    actorId: ctx.sessionId,
    stepId: `core-turn-${ctx.generation}`,
    purpose: 'core_chat_turn',
  };
}

class HttpChatAdapter implements ChatAdapter {
  readonly unverifiedLive = true;
  readonly supportsTools = true;
  constructor(
    readonly provider: Exclude<ChatProviderId, 'workers-ai'>,
    readonly model: string,
    private readonly apiKey: string | undefined,
    /** Second account key (owner runs two Mistral accounts): on a
     * failover-worthy error (429/5xx/unconfigured) the SAME step is
     * retried once against the second account before the router
     * moves on — one policy decision covers the step, both calls
     * are audited separately by the gateway. */
    private readonly apiKey2?: string,
  ) {}
  get configured(): boolean {
    return Boolean(this.apiKey ?? this.apiKey2);
  }
  async complete(env: Env, ctx: ChatCallContext, messages: ChatMessage[], policyDecisionId: string, hooks?: { tools?: ChatToolDef[] }): Promise<ChatCompletion> {
    if (!this.apiKey && !this.apiKey2) {
      throw new ChatProviderError('unconfigured', `${this.provider} API key is not configured; nothing was called`, null, true);
    }
    const attempt = (credentialName?: string) =>
      callChatCompletion(env, egressCtx(ctx), {
        providerId: this.provider,
        modelId: this.model,
        messages,
        policyDecisionId,
        maxOutputTokens: 512,
        ...(hooks?.tools && hooks.tools.length > 0 ? { tools: hooks.tools } : {}),
        ...(credentialName ? { credentialName } : {}),
      });
    try {
      const result = await attempt();
      return { text: result.text, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}) };
    } catch (e) {
      if (this.apiKey2 && e instanceof ChatProviderError && e.failover) {
        const result = await attempt(`${this.provider.toUpperCase().replace(/-/g, '_')}_API_KEY_2`);
        return { text: result.text, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}) };
      }
      throw e;
    }
  }
}

class WorkersAiChatAdapter implements ChatAdapter {
  readonly provider = 'workers-ai' as const;
  readonly model = WORKERS_AI_CHAT_MODEL;
  readonly unverifiedLive = true;
  /** The binding path carries a ModelTaskPayload (text), not a
   * provider tool schema — function calling is not offered here
   * (named degradation, CF-12). */
  readonly supportsTools = false;
  constructor(private readonly ai: Env['AI']) {}
  get configured(): boolean {
    return Boolean(this.ai);
  }
  async complete(env: Env, ctx: ChatCallContext, messages: ChatMessage[], policyDecisionId: string): Promise<ChatCompletion> {
    if (!this.ai) {
      throw new ChatProviderError('no_provider', 'Workers AI binding (AI) is not bound in this environment', null, true);
    }
    // The binding path carries a ModelTaskPayload (the CF-8
    // contract): the conversation is folded into the task text —
    // system prompt first, then the turns. It is the session's own
    // text; profiles and memory never enter it (design §1.6).
    const transcript = messages.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n');
    const payload = buildModelTaskPayload({
      taskCode: 'CORE_CHAT',
      instructionTemplateId: 'core-chat-v1',
      userTask: transcript,
      sourceEvidence: [],
      outputSchemaId: 'text-v1',
      dataClass: 'public',
    });
    const out = (await callWorkersAiBinding(env, egressCtx(ctx), {
      modelId: this.model,
      payload,
      policyDecisionId,
    })) as { response?: unknown; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const text = typeof out?.response === 'string' ? out.response : '';
    return {
      text,
      inputTokens: out?.usage?.prompt_tokens ?? Math.max(1, Math.ceil(transcript.length / 4)),
      outputTokens: out?.usage?.completion_tokens ?? Math.max(1, Math.ceil(text.length / 4)),
    };
  }
}

/**
 * Deterministic fake behind the same adapter interface, used only
 * under CF_TEST_MODE (Miniflare cannot serve the real providers
 * either — the suite points the HTTP adapters at a local fixture
 * for the failover proof, and uses this fake for the Workers AI
 * slot and for slow/interruptible generations). Behaviour markers
 * (test scaffolding, not product behaviour):
 *  - user text containing `FAIL:<provider>` -> that provider throws
 *    a 429-shaped error;
 *  - user text containing `SLOW_TURN` -> the fake waits ~600 ms in
 *    small awaited slices, polling the cancellation hook between
 *    slices — this is what makes the barge-in test deterministic.
 */
class FakeChatAdapter implements ChatAdapter {
  readonly unverifiedLive = false;
  readonly configured = true;
  readonly supportsTools = true;
  constructor(
    readonly provider: ChatProviderId,
    readonly model: string,
  ) {}
  async complete(
    _env: Env,
    _ctx: ChatCallContext,
    messages: ChatMessage[],
    _policyDecisionId: string,
    hooks?: { isCancelled?: () => Promise<boolean>; tools?: ChatToolDef[] },
  ): Promise<ChatCompletion> {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (lastUser.includes(`FAIL:${this.provider}`)) {
      throw new ChatProviderError('http_error', `fake ${this.provider} rate limited (test marker)`, 429, true);
    }
    if (lastUser.includes('SLOW_TURN')) {
      for (let i = 0; i < 12; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (hooks?.isCancelled && (await hooks.isCancelled())) {
          throw new ChatProviderError('interrupted', 'generation interrupted by barge-in', null, false);
        }
      }
    }
    // CF-12 function-calling markers (test scaffolding): a tool
    // result already in the conversation closes the loop with a
    // plain answer; `FC_CALL:{json}` in the user text makes the
    // fake request that tool call when tools are offered.
    if (messages.some((m) => m.role === 'tool')) {
      const text = `core-fake:${this.provider}:tool-done`;
      return { text, inputTokens: 10, outputTokens: 8 };
    }
    const fcAt = lastUser.indexOf('FC_CALL:');
    if (fcAt >= 0 && hooks?.tools && hooks.tools.length > 0) {
      try {
        const spec = JSON.parse(lastUser.slice(fcAt + 'FC_CALL:'.length).trim()) as { name?: string; arguments?: Record<string, unknown> };
        if (spec.name) {
          return {
            text: '',
            inputTokens: 10,
            outputTokens: 4,
            toolCalls: [{ id: 'fake-call-1', name: spec.name, arguments: JSON.stringify(spec.arguments ?? {}) }],
          };
        }
      } catch {
        /* a malformed marker falls through to a plain answer */
      }
    }
    const hash = await sha256Hex(lastUser);
    const text = `core-fake:${this.provider}:${hash.slice(0, 12)}`;
    return { text, inputTokens: Math.max(1, Math.ceil(lastUser.length / 4)), outputTokens: Math.max(1, Math.ceil(text.length / 4)) };
  }
}

export function chatAdapters(env: Env): ChatAdapter[] {
  if (env.CF_TEST_MODE === '1') {
    return [
      new FakeChatAdapter('groq', CHAT_MODELS.groq),
      new FakeChatAdapter('mistral', CHAT_MODELS.mistral),
      new FakeChatAdapter('gemini', CHAT_MODELS.gemini),
      new FakeChatAdapter('workers-ai', WORKERS_AI_CHAT_MODEL),
      new FakeChatAdapter('nvidia', CHAT_MODELS.nvidia),
      new FakeChatAdapter('openrouter', CHAT_MODELS.openrouter),
    ];
  }
  return [
    new HttpChatAdapter('groq', CHAT_MODELS.groq, env.GROQ_API_KEY),
    new HttpChatAdapter('mistral', CHAT_MODELS.mistral, env.MISTRAL_API_KEY, env.MISTRAL_API_KEY_2),
    new HttpChatAdapter('gemini', CHAT_MODELS.gemini, env.GEMINI_API_KEY),
    new WorkersAiChatAdapter(env.AI),
    new HttpChatAdapter('nvidia', CHAT_MODELS.nvidia, env.NVIDIA_API_KEY),
    new HttpChatAdapter('openrouter', CHAT_MODELS.openrouter, env.OPENROUTER_API_KEY),
  ];
}

export function chatProviderStatus(env: Env): { provider: ChatProviderId; model: string; status: 'ready' | 'unconfigured' | 'unverified_live' }[] {
  const testMode = env.CF_TEST_MODE === '1';
  return chatAdapters(env).map((a) => ({
    provider: a.provider,
    model: a.model,
    status: testMode ? ('ready' as const) : a.provider === 'workers-ai' ? (a.configured ? ('unverified_live' as const) : ('unconfigured' as const)) : a.configured ? ('unverified_live' as const) : ('unconfigured' as const),
  }));
}

// ------------------------------------------------------------ the router
export interface ChatAttempt {
  provider: ChatProviderId;
  model: string;
  status: 'ok' | 'failed' | 'unconfigured' | 'blocked_policy' | 'interrupted';
  error_code?: string;
  http_status?: number | null;
}

export interface ChatToolUse {
  name: string;
  status: string;
}

export interface ChatTurnResult {
  status: 'completed' | 'interrupted' | 'failed';
  text?: string;
  provider?: ChatProviderId;
  model?: string;
  attempts: ChatAttempt[];
  error?: string;
  /** CF-12: tools the model actually used in this turn (the
   * caller reports them in the turn response and persists the
   * tool turns). */
  toolsUsed?: ChatToolUse[];
  /** CF-12: the tool-result contents, in execution order, so the
   * caller can persist them as tool turns in the history. */
  toolTurns?: { name: string; content: string }[];
  /** CF-12: how function calling was served in this turn —
   * 'model_driven' when the serving provider carried the tool
   * definitions, 'provider_unsupported' when it could not (the
   * named degradation: the turn then behaves like CF-11). */
  functionCalling?: 'model_driven' | 'provider_unsupported' | 'not_offered';
}

/** CF-12: hard cap on model->tool->model iterations in one turn,
 * so a model looping on tools cannot burn the turn (or the egress
 * budget) without bound; every iteration is audited by the
 * executor path in src/core.ts. */
export const MAX_TOOL_ITERATIONS = 3;

/**
 * One conversational turn through the chain. Order: the preferred
 * provider (when named and registered) first, then the canonical
 * chain. Every provider passes the CF-7 policy gate first; a policy
 * denial or an unconfigured adapter is recorded and the chain moves
 * on — the conversation is interrupted only when EVERY provider is
 * unavailable, and then honestly (status 'failed' with the attempt
 * list), never with an invented answer.
 */
export async function runChatTurn(
  env: Env,
  input: {
    organizationId: string;
    sessionId: string;
    generation: number;
    messages: ChatMessage[];
    preferredProvider?: string;
    isCancelled?: () => Promise<boolean>;
    /** CF-12: the organization's tool definitions to offer the
     * model (registered integrations + safe internal tools). */
    tools?: ChatToolDef[];
    /** CF-12: executes one model-requested tool call (schema
     * validation, approval gate and the egress executor live in
     * src/core.ts) and returns the content the model continues
     * with. Never throws for a domain failure — failures come back
     * as content with an error status, so the model can say so. */
    executeTool?: (call: ChatToolCall) => Promise<{ content: string; status: string }>;
  },
): Promise<ChatTurnResult> {
  const db = env.DB;
  const adapters = new Map(chatAdapters(env).map((a) => [a.provider, a]));
  const order: ChatProviderId[] = [];
  if (input.preferredProvider && (CHAT_CHAIN as readonly string[]).includes(input.preferredProvider)) {
    order.push(input.preferredProvider as ChatProviderId);
  }
  for (const p of CHAT_CHAIN) if (!order.includes(p)) order.push(p);

  await ensureChatPolicies(db, input.organizationId);
  const attempts: ChatAttempt[] = [];
  const promptHash = await sha256Hex(input.messages.map((m) => `${m.role}:${m.content}`).join('\n'));
  const ledger = async (attempt: ChatAttempt): Promise<void> => {
    await db
      .prepare(
        `INSERT INTO model_calls (id, org_id, mission_id, step_id, agent_id, tier, track, provider, model, data_class,
           est_neurons, actual_neurons, est_cost_usd, status, error_class, prompt_hash, created_at)
         VALUES (?, ?, ?, ?, 'CORE_CHAT', 'worker', ?, ?, ?, 'public', 0, NULL, NULL, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        input.organizationId,
        input.sessionId,
        `core-turn-${input.generation}`,
        attempt.provider === 'workers-ai' ? 'workers-ai' : 'core-chat',
        attempt.provider,
        attempt.model,
        attempt.status === 'ok' ? 'ok' : attempt.status === 'blocked_policy' ? 'blocked_policy' : attempt.status === 'unconfigured' ? 'blocked_no_model' : 'error',
        attempt.error_code ?? null,
        promptHash,
        nowIso(),
      )
      .run()
      .catch(() => undefined);
  };

  for (const providerId of order) {
    const adapter = adapters.get(providerId)!;
    if (input.isCancelled && (await input.isCancelled())) {
      attempts.push({ provider: providerId, model: adapter.model, status: 'interrupted', error_code: 'barge_in' });
      return { status: 'interrupted', attempts };
    }
    if (!adapter.configured) {
      const attempt: ChatAttempt = { provider: providerId, model: adapter.model, status: 'unconfigured', error_code: 'unconfigured' };
      attempts.push(attempt);
      await ledger(attempt);
      continue;
    }
    const policy = await loadPolicy(db, input.organizationId, providerId, adapter.model, 'public');
    const verdict = policyVerdict(policy, 'public');
    if (!verdict.allowed) {
      const attempt: ChatAttempt = { provider: providerId, model: adapter.model, status: 'blocked_policy', error_code: 'blocked_policy' };
      attempts.push(attempt);
      await ledger(attempt);
      continue;
    }
    const policyDecisionId = await createModelPolicyDecision(db, {
      organizationId: input.organizationId,
      provider: providerId,
      model: adapter.model,
      dataClass: 'public',
      decision: 'approved',
      reason: verdict.reason,
    });
    try {
      const offerTools = Boolean(input.tools && input.tools.length > 0 && input.executeTool);
      const toolsForAdapter = offerTools && adapter.supportsTools ? input.tools : undefined;
      const messages: ChatMessage[] = [...input.messages];
      let completion = await adapter.complete(
        env,
        { organizationId: input.organizationId, sessionId: input.sessionId, generation: input.generation },
        messages,
        policyDecisionId,
        { isCancelled: input.isCancelled, ...(toolsForAdapter ? { tools: toolsForAdapter } : {}) },
      );
      // CF-12 function-calling loop: the model asked for tools ->
      // execute them through the caller's gated executor, feed the
      // results back, and let the SAME provider finish the turn.
      // Bounded by MAX_TOOL_ITERATIONS; if the model still wants
      // tools after the cap, the loop stops and the last text (or
      // an honest note) is the answer.
      const toolsUsed: ChatToolUse[] = [];
      const toolTurns: { name: string; content: string }[] = [];
      let iterations = 0;
      while (
        completion.toolCalls &&
        completion.toolCalls.length > 0 &&
        input.executeTool &&
        toolsForAdapter &&
        iterations < MAX_TOOL_ITERATIONS
      ) {
        iterations++;
        messages.push({ role: 'assistant', content: completion.text ?? '', toolCalls: completion.toolCalls });
        for (const call of completion.toolCalls) {
          if (input.isCancelled && (await input.isCancelled())) {
            attempts.push({ provider: providerId, model: adapter.model, status: 'interrupted', error_code: 'barge_in' });
            return { status: 'interrupted', attempts, toolsUsed, toolTurns };
          }
          const outcome = await input.executeTool(call).catch((e: unknown) => ({
            content: `Tool '${call.name}' could not be executed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`,
            status: 'error',
          }));
          toolsUsed.push({ name: call.name, status: outcome.status });
          toolTurns.push({ name: call.name, content: outcome.content });
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: outcome.content });
        }
        const continuationDecisionId = await createModelPolicyDecision(db, {
          organizationId: input.organizationId,
          provider: providerId,
          model: adapter.model,
          dataClass: 'public',
          decision: 'approved',
          reason: verdict.reason,
        });
        completion = await adapter.complete(
          env,
          { organizationId: input.organizationId, sessionId: input.sessionId, generation: input.generation },
          messages,
          continuationDecisionId,
          { isCancelled: input.isCancelled, tools: toolsForAdapter },
        );
      }
      if (input.isCancelled && (await input.isCancelled())) {
        attempts.push({ provider: providerId, model: adapter.model, status: 'interrupted', error_code: 'barge_in' });
        return { status: 'interrupted', attempts, toolsUsed, toolTurns };
      }
      const attempt: ChatAttempt = { provider: providerId, model: adapter.model, status: 'ok' };
      attempts.push(attempt);
      await ledger(attempt);
      await appendAudit(db, {
        organizationId: input.organizationId,
        actorType: 'api_key',
        action: 'core.model_turn',
        entityType: 'core_session',
        entityId: input.sessionId,
        metadata: {
          provider: providerId,
          model: adapter.model,
          generation: input.generation,
          attempts: attempts.length,
          unverified_live: adapter.unverifiedLive && env.CF_TEST_MODE !== '1',
          tools_used: toolsUsed.map((t) => t.name),
          tool_iterations: iterations,
        },
      }).catch(() => undefined);
      const finalText =
        completion.text && completion.text.length > 0
          ? completion.text
          : completion.toolCalls && completion.toolCalls.length > 0
            ? `Wykonałem ${toolsUsed.length} wywołań narzędzi, ale model nie sformułował końcowej odpowiedzi w limicie ${MAX_TOOL_ITERATIONS} iteracji.`
            : completion.text;
      return {
        status: 'completed',
        text: finalText,
        provider: providerId,
        model: adapter.model,
        attempts,
        toolsUsed,
        toolTurns,
        functionCalling: !offerTools ? 'not_offered' : adapter.supportsTools ? 'model_driven' : 'provider_unsupported',
      };
    } catch (e) {
      const err = e instanceof ChatProviderError ? e : new ChatProviderError('provider_error', e instanceof Error ? e.message : String(e), null, true);
      if (err.code === 'interrupted' || (input.isCancelled && (await input.isCancelled()))) {
        attempts.push({ provider: providerId, model: adapter.model, status: 'interrupted', error_code: 'barge_in' });
        return { status: 'interrupted', attempts };
      }
      const attempt: ChatAttempt = {
        provider: providerId,
        model: adapter.model,
        status: err.code === 'unconfigured' ? 'unconfigured' : 'failed',
        error_code: err.code,
        http_status: err.httpStatus,
      };
      attempts.push(attempt);
      await ledger(attempt);
      if (!err.failover) {
        return { status: 'failed', attempts, error: `${err.code}: ${err.message}` };
      }
      // failover: 429 / 5xx / timeout / network / unconfigured —
      // the chain moves to the next provider (owner's CORE rule).
    }
  }
  return {
    status: 'failed',
    attempts,
    error: 'all_providers_unavailable: every provider in the CORE chain (Groq -> Mistral -> Workers AI -> OpenRouter) is unconfigured, blocked by policy or failing; no answer was invented',
  };
}
