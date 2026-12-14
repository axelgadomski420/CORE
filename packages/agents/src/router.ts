/**
 * NEXUS MODEL ARENA — model router (MODEL_ROUTING.md).
 *
 * - Provider adapters behind one interface: OpenRouter and any
 *   OpenAI-compatible endpoint (BYOK-ready). No model ID is hardcoded:
 *   the catalog comes from the provider's GET /models and is cached with
 *   a TTL; a model that disappears from the catalog stops being selected.
 * - Strategy: FREE-FIRST -> VALIDATION -> CRITIC -> PREMIUM ESCALATION.
 * - Budgets are enforced by a caller-supplied guard BEFORE any paid call;
 *   the router never raises a budget and never calls a model when the
 *   guard rejects the estimate.
 * - Reliability: per-call timeout, bounded retry with backoff for
 *   transient errors only, circuit breaker per provider.
 * - The ledger callback receives metadata only (provider, model, tokens,
 *   cost, latency, stage) — never prompt content (MODEL_ROUTING §6/§9).
 * - Without an API key an adapter is `unconfigured`: chat() throws
 *   ProviderNotConfiguredError and missions run in no-AI mode.
 */

export type DataClass = 'public' | 'user' | 'confidential';
export type StrategyStage = 'free' | 'validation' | 'critic' | 'premium';

/**
 * Cost modes (Autonomy master prompt §7, RADAR_AUTONOMY_AUDIT §6b/§7.5):
 * - ZERO_COST (default): only models confirmed free in the provider
 *   catalog; the paid fallback is disabled entirely.
 * - EMERGENCY: free first, a configured paid adapter may rescue a failed
 *   mission — but only inside the owner-approved paid budget.
 * - AUTONOMOUS_BUDGET: free as the base, paid models inside the approved
 *   paid budget limit.
 * In EVERY mode a paid call with paidBudgetUsd <= 0 is blocked in the
 * backend (ledger: blocked_budget / paid_budget_zero). The paid budget is
 * set by the owner (organization_settings.paid_budget_usd), never by an
 * agent and never from the UI alone.
 */
export type RouterMode = 'ZERO_COST' | 'EMERGENCY' | 'AUTONOMOUS_BUDGET';
export const ROUTER_MODES: readonly RouterMode[] = ['ZERO_COST', 'EMERGENCY', 'AUTONOMOUS_BUDGET'];

export interface ModelInfo {
  id: string;
  provider: string;
  name?: string;
  contextWindow?: number;
  /** USD per token, as published by the provider catalog (strings parsed). */
  promptPricePerToken: number;
  completionPricePerToken: number;
  free: boolean;
  capabilities: { toolCalling: boolean; jsonSchema: boolean; multimodal: boolean };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  purpose: string;
  dataClass?: DataClass;
  maxTokens?: number;
  requiresJson?: boolean;
  requiresTools?: boolean;
  /** Deterministic output validation (VALIDATION stage gate). */
  validate?: (text: string) => boolean;
}

export interface ChatResult {
  text: string;
  provider: string;
  model: string;
  stage: StrategyStage;
  tokensIn: number;
  tokensOut: number;
  costAmount: number;
  latencyMs: number;
  selectionReason: string;
}

export interface LedgerEntry {
  provider: string;
  model: string | null;
  purpose: string;
  stage: StrategyStage;
  /** Router cost mode in effect for this entry (Core Engine). */
  mode?: RouterMode;
  status: 'succeeded' | 'failed' | 'blocked_budget' | 'not_configured';
  tokensIn: number;
  tokensOut: number;
  costAmount: number;
  latencyMs: number;
  errorCode?: string;
  selectionReason?: string;
}

export class ProviderNotConfiguredError extends Error {
  readonly code = 'provider_not_configured';
  constructor(public readonly provider: string) {
    super(`Model provider '${provider}' is not configured (no API key). Missions run in no-AI mode.`);
    this.name = 'ProviderNotConfiguredError';
  }
}

export class BudgetExceededError extends Error {
  readonly code = 'budget_exceeded';
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

export class ProviderUnavailableError extends Error {
  readonly code = 'provider_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

export class DataPolicyError extends Error {
  readonly code = 'data_policy';
  constructor(message: string) {
    super(message);
    this.name = 'DataPolicyError';
  }
}

export interface AdapterHttpResponse {
  status: number;
  json: () => Promise<unknown>;
}

export type FetchFn = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<AdapterHttpResponse>;

const defaultFetch: FetchFn = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, json: () => res.json() };
};

export interface ModelProviderAdapter {
  readonly id: string;
  readonly configured: boolean;
  listModels(): Promise<ModelInfo[]>;
  chat(modelId: string, req: ChatRequest, timeoutMs: number): Promise<Omit<ChatResult, 'stage' | 'selectionReason'>>;
}

interface RawModel {
  id?: string;
  name?: string;
  context_length?: number;
  pricing?: { prompt?: string; completion?: string };
  architecture?: { modality?: string };
  supported_parameters?: string[];
}

function toModelInfo(provider: string, raw: RawModel): ModelInfo | null {
  if (!raw.id) return null;
  const prompt = Number.parseFloat(raw.pricing?.prompt ?? 'NaN');
  const completion = Number.parseFloat(raw.pricing?.completion ?? 'NaN');
  const promptPrice = Number.isFinite(prompt) ? prompt : 0;
  const completionPrice = Number.isFinite(completion) ? completion : 0;
  const params = raw.supported_parameters ?? [];
  return {
    id: raw.id,
    provider,
    ...(raw.name ? { name: raw.name } : {}),
    ...(raw.context_length ? { contextWindow: raw.context_length } : {}),
    promptPricePerToken: promptPrice,
    completionPricePerToken: completionPrice,
    free: raw.id.endsWith(':free') || (promptPrice === 0 && completionPrice === 0 && raw.pricing !== undefined),
    capabilities: {
      toolCalling: params.includes('tools') || params.includes('tool_choice'),
      jsonSchema: params.includes('response_format') || params.includes('structured_outputs'),
      multimodal: (raw.architecture?.modality ?? '').includes('image'),
    },
  };
}

/** Shared OpenAI-compatible chat/completions adapter. */
export class OpenAiCompatibleAdapter implements ModelProviderAdapter {
  constructor(
    public readonly id: string,
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly fetchFn: FetchFn = defaultFetch,
  ) {}

  get configured(): boolean {
    return typeof this.apiKey === 'string' && this.apiKey.length > 0;
  }

  async listModels(): Promise<ModelInfo[]> {
    const headers: Record<string, string> = {};
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const res = await this.fetchFn(`${this.baseUrl}/models`, { headers });
    if (res.status !== 200) throw new ProviderUnavailableError(`${this.id} /models returned HTTP ${res.status}`);
    const body = (await res.json()) as { data?: RawModel[] };
    return (body.data ?? []).map((m) => toModelInfo(this.id, m)).filter((m): m is ModelInfo => m !== null);
  }

  async chat(modelId: string, req: ChatRequest, timeoutMs: number): Promise<Omit<ChatResult, 'stage' | 'selectionReason'>> {
    if (!this.configured) throw new ProviderNotConfiguredError(this.id);
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelId,
          messages: req.messages,
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
          ...(req.requiresJson ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: controller.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        throw new ProviderUnavailableError(`${this.id} chat returned HTTP ${res.status}`);
      }
      if (res.status !== 200) {
        throw new Error(`${this.id} chat returned HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        model?: string;
      };
      const text = body.choices?.[0]?.message?.content ?? '';
      const tokensIn = body.usage?.prompt_tokens ?? estimateTokens(req.messages.map((m) => m.content).join(' '));
      const tokensOut = body.usage?.completion_tokens ?? estimateTokens(text);
      return {
        text,
        provider: this.id,
        model: body.model ?? modelId,
        tokensIn,
        tokensOut,
        costAmount: 0, // priced by the router from the catalog (single source)
        latencyMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createOpenRouterAdapter(opts: { apiKey?: string; baseUrl?: string; fetchFn?: FetchFn }): OpenAiCompatibleAdapter {
  return new OpenAiCompatibleAdapter('openrouter', opts.baseUrl ?? 'https://openrouter.ai/api/v1', opts.apiKey, opts.fetchFn);
}

export function createOpenAiAdapter(opts: { apiKey?: string; baseUrl?: string; fetchFn?: FetchFn }): OpenAiCompatibleAdapter {
  return new OpenAiCompatibleAdapter('openai-compatible', opts.baseUrl ?? 'https://api.openai.com/v1', opts.apiKey, opts.fetchFn);
}

/**
 * Meta Muse Model API — PAID FALLBACK SLOT (Autonomy prompt §7).
 *
 * UNVERIFIED / UNCONFIGURED: this environment has no verified public API
 * documentation, API key or pricing for a Meta Muse model API, so no
 * endpoint, model name or price is invented here. The slot exists so the
 * router's mode/budget machinery has a designated paid adapter; it is
 * never `configured`, its catalog is never queried, and every chat attempt
 * ends with provider_not_configured. Enabling it requires a verified
 * provider integration and a separate owner decision (paid budget > 0).
 */
export const META_MUSE_VERIFICATION_STATUS = 'unverified' as const;

export function createMetaMuseAdapter(): ModelProviderAdapter {
  return {
    id: 'meta-muse',
    configured: false,
    async listModels(): Promise<ModelInfo[]> {
      throw new ProviderUnavailableError(
        'meta-muse adapter is unverified: no verified public API documentation, key or pricing in this environment',
      );
    },
    async chat(): Promise<never> {
      throw new ProviderNotConfiguredError('meta-muse');
    },
  };
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateCost(model: ModelInfo, tokensIn: number, maxTokensOut: number): number {
  return tokensIn * model.promptPricePerToken + maxTokensOut * model.completionPricePerToken;
}

/** Circuit breaker per provider: closed -> open after N consecutive
 * failures -> half-open after cooldown (one probe decides). */
export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;

  constructor(
    private readonly threshold = 3,
    private readonly cooldownMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  get state(): 'closed' | 'open' | 'half_open' {
    if (this.openedAt === null) return 'closed';
    return this.now() - this.openedAt >= this.cooldownMs ? 'half_open' : 'open';
  }

  canPass(): boolean {
    return this.state !== 'open';
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.state === 'half_open' || this.failures >= this.threshold) {
      this.openedAt = this.now();
    }
  }
}

export interface RouterOptions {
  adapters: ModelProviderAdapter[];
  /** Cost mode (default ZERO_COST). See RouterMode docs. */
  mode?: RouterMode;
  /** Owner-approved paid budget in USD for this router's lifetime scope
   * (default 0 = paid calls blocked in every mode). The API layer passes
   * the organization's remaining paid budget; the router additionally
   * tracks its own cumulative paid spend and never exceeds the cap. */
  paidBudgetUsd?: number;
  catalogTtlMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  breakerThreshold?: number;
  breakerCooldownMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called BEFORE any potentially paid call with the cost estimate.
   * Throw BudgetExceededError to block. The router never bypasses it. */
  budgetGuard?: (estimate: { provider: string; model: string; costAmount: number; stage: StrategyStage }) => Promise<void> | void;
  /** Metadata-only ledger (no prompt content). */
  ledger?: (entry: LedgerEntry) => Promise<void> | void;
}

interface CatalogCache {
  fetchedAt: number;
  models: ModelInfo[];
}

const STAGE_ORDER: StrategyStage[] = ['free', 'validation', 'critic', 'premium'];

export class ModelRouter {
  private readonly catalogCache = new Map<string, CatalogCache>();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly catalogTtlMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  readonly mode: RouterMode;
  private readonly paidBudgetUsd: number;
  private paidSpentUsd = 0;

  constructor(private readonly opts: RouterOptions) {
    this.mode = opts.mode ?? 'ZERO_COST';
    this.paidBudgetUsd = opts.paidBudgetUsd ?? 0;
    this.catalogTtlMs = opts.catalogTtlMs ?? 300_000;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 2;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    for (const adapter of opts.adapters) {
      this.breakers.set(adapter.id, new CircuitBreaker(opts.breakerThreshold ?? 3, opts.breakerCooldownMs ?? 30_000, this.now));
    }
  }

  get configured(): boolean {
    return this.opts.adapters.some((a) => a.configured);
  }

  /** Paid-budget state for the arena/metrics: mode, cap and this router's
   * cumulative paid spend. Paid spend is also in the model_calls ledger. */
  paidBudgetState(): { mode: RouterMode; paid_budget_usd: number; paid_spent_usd: number } {
    return { mode: this.mode, paid_budget_usd: this.paidBudgetUsd, paid_spent_usd: this.paidSpentUsd };
  }

  providerStatus(): { provider: string; configured: boolean; breaker: string }[] {
    return this.opts.adapters.map((a) => ({
      provider: a.id,
      configured: a.configured,
      breaker: this.breakers.get(a.id)?.state ?? 'closed',
    }));
  }

  async catalog(providerId?: string): Promise<ModelInfo[]> {
    const adapters = providerId ? this.opts.adapters.filter((a) => a.id === providerId) : this.opts.adapters;
    const all: ModelInfo[] = [];
    let failures = 0;
    let attempted = 0;
    for (const adapter of adapters) {
      // An unconfigured adapter (no API key) is never queried — it must not
      // make network calls or break the catalog of configured providers.
      if (!adapter.configured) continue;
      const cached = this.catalogCache.get(adapter.id);
      if (cached && this.now() - cached.fetchedAt < this.catalogTtlMs) {
        all.push(...cached.models);
        continue;
      }
      attempted += 1;
      try {
        const models = await adapter.listModels();
        this.catalogCache.set(adapter.id, { fetchedAt: this.now(), models });
        all.push(...models);
      } catch {
        failures += 1;
      }
    }
    if (attempted > 0 && failures === attempted && all.length === 0) {
      throw new ProviderUnavailableError('model catalog unavailable from all configured providers');
    }
    return all;
  }

  invalidateCatalog(providerId?: string): void {
    if (providerId) this.catalogCache.delete(providerId);
    else this.catalogCache.clear();
  }

  /** Candidate models for a stage, cheapest first, capability-filtered. */
  private candidates(models: ModelInfo[], req: ChatRequest, stage: StrategyStage): ModelInfo[] {
    const dataClass = req.dataClass ?? 'public';
    const fitting = models.filter((m) => {
      if (req.requiresTools && !m.capabilities.toolCalling) return false;
      if (req.requiresJson && !m.capabilities.jsonSchema) return false;
      // MODEL_ROUTING §2: confidential data never goes to free models
      // (no verified DPA for the free tier) — paid/BYOK or refusal.
      if (dataClass === 'confidential' && m.free) return false;
      return true;
    });
    const byCost = (a: ModelInfo, b: ModelInfo) => a.promptPricePerToken + a.completionPricePerToken - (b.promptPricePerToken + b.completionPricePerToken);
    // ZERO_COST: the paid fallback is disabled — every stage draws only
    // from the confirmed-free pool (validation/critic then re-run on free
    // models instead of silently spending money).
    if (this.mode === 'ZERO_COST') {
      return fitting.filter((m) => m.free).sort(byCost);
    }
    switch (stage) {
      case 'free':
        return fitting.filter((m) => m.free).sort(byCost);
      case 'validation':
        // Retry the task on the cheapest model that is not free (stricter
        // tier) — or, when no paid model exists, the free pool again with
        // the validation requirement already enforced by the caller.
        return fitting.filter((m) => !m.free).sort(byCost);
      case 'critic':
        return fitting.filter((m) => !m.free).sort(byCost);
      case 'premium':
        // Most capable = largest context window among non-free models.
        return fitting.filter((m) => !m.free).sort((a, b) => (b.contextWindow ?? 0) - (a.contextWindow ?? 0));
    }
  }

  private async callWithRetry(adapter: ModelProviderAdapter, model: ModelInfo, req: ChatRequest): Promise<Omit<ChatResult, 'stage' | 'selectionReason'>> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const result = await adapter.chat(model.id, req, this.timeoutMs);
        const priced: Omit<ChatResult, 'stage' | 'selectionReason'> = {
          ...result,
          costAmount:
            result.tokensIn * model.promptPricePerToken + result.tokensOut * model.completionPricePerToken,
        };
        return priced;
      } catch (e) {
        lastError = e;
        if (e instanceof ProviderNotConfiguredError) throw e;
        const transient = e instanceof ProviderUnavailableError || (e instanceof Error && e.name === 'AbortError');
        if (!transient || attempt === this.maxRetries) throw e;
        await this.sleep(100 * 2 ** attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new Error('model call failed');
  }

  /**
   * Route one chat request through the strategy stages. Throws
   * ProviderNotConfiguredError when no adapter is configured,
   * BudgetExceededError when the guard blocks, DataPolicyError when the
   * data class cannot be served by any allowed model.
   */
  async chat(req: ChatRequest): Promise<ChatResult> {
    const ledger = async (entry: LedgerEntry): Promise<void> => {
      await this.opts.ledger?.({ ...entry, mode: this.mode });
    };
    if (!this.configured) {
      await ledger({
        provider: 'none',
        model: null,
        purpose: req.purpose,
        stage: 'free',
        status: 'not_configured',
        tokensIn: 0,
        tokensOut: 0,
        costAmount: 0,
        latencyMs: 0,
        errorCode: 'provider_not_configured',
      });
      throw new ProviderNotConfiguredError(this.opts.adapters.map((a) => a.id).join(',') || 'none');
    }
    const models = await this.catalog();
    const tokensInEstimate = estimateTokens(req.messages.map((m) => m.content).join(' '));
    const maxTokensOut = req.maxTokens ?? 1024;
    let lastValidationFailure: string | null = null;
    let attemptedAny = false;

    for (const stage of STAGE_ORDER) {
      const pool = this.candidates(models, req, stage);
      if (pool.length === 0) continue;
      // Escalation stages run after a validation failure — or when no
      // earlier stage could attempt any model at all (e.g. no free model
      // exists, so the paid tier is the entry tier). FREE-FIRST success
      // ends the strategy (MODEL_ROUTING §2).
      if (stage !== 'free' && lastValidationFailure === null && attemptedAny) break;
      for (const model of pool.slice(0, 3)) {
        const adapter = this.opts.adapters.find((a) => a.id === model.provider);
        if (!adapter || !adapter.configured) continue;
        const breaker = this.breakers.get(adapter.id)!;
        if (!breaker.canPass()) continue;
        const estimate = estimateCost(model, tokensInEstimate, maxTokensOut);
        // Paid gate (backend-enforced, every mode): a paid model is never
        // called when the owner-approved paid budget is 0, and never past
        // the cap. ZERO_COST already filters paid models out of the pool;
        // this is the second, independent barrier.
        if (!model.free) {
          const paidBlock =
            this.mode === 'ZERO_COST'
              ? 'paid models are disabled in ZERO_COST mode'
              : this.paidBudgetUsd <= 0
                ? 'paid budget is 0 USD: paid models are blocked until the owner sets a paid budget'
                : this.paidSpentUsd + estimate > this.paidBudgetUsd
                  ? `paid budget would be exceeded: spent ${this.paidSpentUsd.toFixed(6)} + estimate ${estimate.toFixed(6)} > cap ${this.paidBudgetUsd}`
                  : null;
          if (paidBlock) {
            await ledger({
              provider: adapter.id,
              model: model.id,
              purpose: req.purpose,
              stage,
              status: 'blocked_budget',
              tokensIn: 0,
              tokensOut: 0,
              costAmount: 0,
              latencyMs: 0,
              errorCode: this.paidBudgetUsd <= 0 && this.mode !== 'ZERO_COST' ? 'paid_budget_zero' : 'paid_budget_exceeded',
            });
            throw new BudgetExceededError(paidBlock);
          }
        }
        try {
          await this.opts.budgetGuard?.({ provider: adapter.id, model: model.id, costAmount: estimate, stage });
        } catch (e) {
          await ledger({
            provider: adapter.id,
            model: model.id,
            purpose: req.purpose,
            stage,
            status: 'blocked_budget',
            tokensIn: 0,
            tokensOut: 0,
            costAmount: 0,
            latencyMs: 0,
            errorCode: 'budget_exceeded',
          });
          throw e instanceof BudgetExceededError ? e : new BudgetExceededError(e instanceof Error ? e.message : 'budget exceeded');
        }
        const reason = `stage=${stage}; cheapest fitting model for purpose=${req.purpose} (data_class=${req.dataClass ?? 'public'})`;
        attemptedAny = true;
        try {
          const result = await this.callWithRetry(adapter, model, req);
          breaker.recordSuccess();
          if (req.validate && !req.validate(result.text)) {
            lastValidationFailure = `output failed validation at stage ${stage}`;
            await ledger({
              provider: adapter.id,
              model: model.id,
              purpose: req.purpose,
              stage,
              status: 'failed',
              tokensIn: result.tokensIn,
              tokensOut: result.tokensOut,
              costAmount: result.costAmount,
              latencyMs: result.latencyMs,
              errorCode: 'validation_failed',
              selectionReason: reason,
            });
            continue; // escalate to the next stage/model
          }
          await ledger({
            provider: adapter.id,
            model: model.id,
            purpose: req.purpose,
            stage,
            status: 'succeeded',
            tokensIn: result.tokensIn,
            tokensOut: result.tokensOut,
            costAmount: result.costAmount,
            latencyMs: result.latencyMs,
            selectionReason: reason,
          });
          if (!model.free) this.paidSpentUsd += result.costAmount;
          return { ...result, stage, selectionReason: reason };
        } catch (e) {
          if (e instanceof ProviderNotConfiguredError) throw e;
          breaker.recordFailure();
          await ledger({
            provider: adapter.id,
            model: model.id,
            purpose: req.purpose,
            stage,
            status: 'failed',
            tokensIn: 0,
            tokensOut: 0,
            costAmount: 0,
            latencyMs: 0,
            errorCode: e instanceof ProviderUnavailableError ? 'provider_unavailable' : 'provider_error',
          });
          lastValidationFailure = e instanceof Error ? e.message : 'provider error';
        }
      }
    }

    if ((req.dataClass ?? 'public') === 'confidential' && models.every((m) => m.free)) {
      throw new DataPolicyError('Confidential data cannot be sent to free models (no verified DPA); configure a paid/BYOK provider or a local model.');
    }
    throw new ProviderUnavailableError(
      lastValidationFailure ? `No model produced a valid result: ${lastValidationFailure}` : 'No model available for this request',
    );
  }
}
