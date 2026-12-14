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

import type { PyramidTier } from './contracts.js';
import { escalateTier, isVerificationCandidate, pyramidTierForModel, tierEscalationNote, type ProducerRef } from './pyramid.js';

export type { ProducerRef };

/** 'user' is the historical name of the internal data class (Stage 6
 * policies normalize both to 'internal'; see policies.ts). */
export type DataClass = 'public' | 'internal' | 'user' | 'confidential';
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
  /** USD per cached-input token when the provider publishes one
   * (Meta Model API does); informational — cost is priced from
   * prompt/completion prices, never from invented numbers. */
  cachedPromptPricePerToken?: number;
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
  /** Agent owning this call (ledger + Failure Memory attribution). */
  agentId?: string;
  /** Muse pyramid tier for this call (pyramid.ts): restricts the pool to
   * the tier's model; on failure/low confidence the next attempt
   * escalates one tier up, inside all the usual gates. */
  pyramidTier?: PyramidTier;
  /** Set for VERIFY/CRITIC calls: the model that produced the output
   * being verified. Producer != verifier is enforced in candidate
   * selection (the verifier must be a different model above the
   * producer's tier). */
  producer?: ProducerRef;
  verification?: boolean;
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
  status: 'succeeded' | 'failed' | 'blocked_budget' | 'blocked_policy' | 'not_configured';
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

/**
 * Contributor-mode models (e.g. `muse-spark-1.3-contributor`) train on
 * the content of prompts and responses. They are BLOCKED in RADAR —
 * never selectable, never in any catalog the router returns — for every
 * data class, not only confidential (PIRAMIDA-MUSE.md).
 */
export function isContributorModelId(modelId: string): boolean {
  return modelId.toLowerCase().includes('contributor');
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
    return (body.data ?? [])
      .map((m) => toModelInfo(this.id, m))
      .filter((m): m is ModelInfo => m !== null && !isContributorModelId(m.id));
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
 * Meta Muse Model API — FULL CONNECTOR (PIRAMIDA-MUSE.md).
 *
 * VERIFIED CONTRACT (dev.meta.ai, checked 2026-12-14): base URL
 * https://api.meta.ai/v1, Bearer API key (env MODEL_API_KEY; the API
 * layer also accepts META_MODEL_API_KEY), OpenAI-compatible Chat
 * Completions endpoint, and exactly three Standard models forming the
 * agent pyramid, with published pay-as-you-go pricing:
 * - muse-ember-1.1  (worker tier)      $0.07 in / $0.002 cached / $0.35 out per 1M
 * - muse-spark-1.3  (supervisor tier)  $1.25 in / $0.15  cached / $4.25 out per 1M
 * - muse-wonder-1.0 (coordinator tier) $4.00 in / $0.20  cached / $20.00 out per 1M
 * These three IDs/prices are the verified provider contract itself — not
 * a hardcoded foreign catalog; other providers' catalogs stay dynamic.
 *
 * All three models are PAID: the paid gate applies unchanged (blocked at
 * paid budget 0, unavailable in ZERO_COST mode). Without a key the
 * adapter is honestly `unconfigured`: the router never queries it and
 * chat ends with provider_not_configured. Contributor variants are
 * blocked in code (they train on content) — see isContributorModelId.
 */
export const META_MUSE_VERIFICATION_STATUS = 'verified_docs' as const;
export const META_MUSE_API_BASE_URL = 'https://api.meta.ai/v1';

const PER_MILLION = 1_000_000;

export const META_MUSE_MODELS: ModelInfo[] = [
  {
    id: 'muse-ember-1.1',
    provider: 'meta-muse',
    name: 'Muse Ember 1.1',
    promptPricePerToken: 0.07 / PER_MILLION,
    cachedPromptPricePerToken: 0.002 / PER_MILLION,
    completionPricePerToken: 0.35 / PER_MILLION,
    free: false,
    capabilities: { toolCalling: true, jsonSchema: true, multimodal: false },
  },
  {
    id: 'muse-spark-1.3',
    provider: 'meta-muse',
    name: 'Muse Spark 1.3 (Standard)',
    promptPricePerToken: 1.25 / PER_MILLION,
    cachedPromptPricePerToken: 0.15 / PER_MILLION,
    completionPricePerToken: 4.25 / PER_MILLION,
    free: false,
    capabilities: { toolCalling: true, jsonSchema: true, multimodal: false },
  },
  {
    id: 'muse-wonder-1.0',
    provider: 'meta-muse',
    name: 'Muse Wonder 1.0',
    contextWindow: 1_048_576,
    promptPricePerToken: 4.0 / PER_MILLION,
    cachedPromptPricePerToken: 0.2 / PER_MILLION,
    completionPricePerToken: 20.0 / PER_MILLION,
    free: false,
    capabilities: { toolCalling: true, jsonSchema: true, multimodal: true },
  },
];

export class MetaMuseAdapter implements ModelProviderAdapter {
  readonly id = 'meta-muse';
  private readonly inner: OpenAiCompatibleAdapter;

  constructor(opts: { apiKey?: string; baseUrl?: string; fetchFn?: FetchFn } = {}) {
    this.inner = new OpenAiCompatibleAdapter('meta-muse', opts.baseUrl ?? META_MUSE_API_BASE_URL, opts.apiKey, opts.fetchFn);
  }

  get configured(): boolean {
    return this.inner.configured;
  }

  /** The verified static contract: exactly the three Standard pyramid
   * models. Contributor variants are filtered out even if this list is
   * ever extended from a live catalog. */
  async listModels(): Promise<ModelInfo[]> {
    return META_MUSE_MODELS.filter((m) => !isContributorModelId(m.id)).map((m) => ({ ...m, capabilities: { ...m.capabilities } }));
  }

  async chat(modelId: string, req: ChatRequest, timeoutMs: number): Promise<Omit<ChatResult, 'stage' | 'selectionReason'>> {
    if (isContributorModelId(modelId)) {
      throw new DataPolicyError(
        `Contributor model '${modelId}' is blocked: contributor mode trains on prompt/response content and is never used in RADAR`,
      );
    }
    if (!META_MUSE_MODELS.some((m) => m.id === modelId)) {
      throw new ProviderUnavailableError(`meta-muse model '${modelId}' is not part of the verified Meta Model API contract`);
    }
    // Delegates to the shared Chat Completions adapter: without a key it
    // throws ProviderNotConfiguredError before any network call.
    return this.inner.chat(modelId, req, timeoutMs);
  }
}

export function createMetaMuseAdapter(opts: { apiKey?: string; baseUrl?: string; fetchFn?: FetchFn } = {}): MetaMuseAdapter {
  return new MetaMuseAdapter(opts);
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

/** A failed model call, reported to the Failure Memory hook (metadata
 * only — never prompt content). errorClass is stable for fingerprinting:
 * provider errors, timeouts and verification rejections are distinct
 * failure classes in Failure Memory. */
export interface ModelFailureInfo {
  provider: string;
  model: string;
  /** Pyramid tier of the failed model (null for non-pyramid models). */
  tier: PyramidTier | null;
  stage: StrategyStage;
  errorClass: 'provider_unavailable' | 'provider_error' | 'timeout' | 'validation_rejected';
  errorMessage: string;
  purpose: string;
  agentId?: string;
  latencyMs: number;
  /** Tier-escalation attempt recorded with this failure, when the router
   * escalated (or will escalate) the retry one tier up. */
  escalatedFromTier?: PyramidTier | null;
  escalatedToTier?: PyramidTier | null;
}

export interface RouterOptions {
  adapters: ModelProviderAdapter[];
  /** Failure Memory hook (Learning Engine): called for every failed
   * model call (provider error, timeout, validation rejection). The API
   * layer wires it to recordModelFailure; a throwing hook never breaks
   * the call path. */
  failureHook?: (info: ModelFailureInfo) => Promise<void> | void;
  /** Failure Memory anti-repeat check, consulted BEFORE a model call:
   * return blocked when this model already failed repeatedly in
   * comparable conditions without a retry justification. A blocked model
   * is skipped (ledger: blocked_policy / anti_repeat); the check never
   * bypasses the paid gate or data policies — it only adds a block. */
  antiRepeatCheck?: (
    model: ModelInfo,
    req: ChatRequest,
  ) => Promise<{ blocked: boolean; reason?: string } | boolean> | { blocked: boolean; reason?: string } | boolean;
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
  /** Per-model data-policy check (Stage 6), called BEFORE any call.
   * Return { allowed: false, reason } to block the model for this data
   * class/stage; the block is written to the ledger as blocked_policy. */
  policyCheck?: (
    model: ModelInfo,
    dataClass: DataClass,
    stage: StrategyStage,
  ) => Promise<{ allowed: boolean; reason?: string } | boolean> | { allowed: boolean; reason?: string } | boolean;
  /** Ledger-derived model scores (Stage 6, scoring.ts). When present,
   * models with a sufficient score rank ahead of unscored models inside
   * the pool a strategy stage already allows — FREE-FIRST stays primary:
   * scoring never promotes a paid model into the free stage. */
  modelScores?: Map<string, { score: number | null; sufficient: boolean }>;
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
        // Contributor models are blocked globally (they train on
        // content): even a custom adapter cannot surface one.
        const models = (await adapter.listModels()).filter((m) => !isContributorModelId(m.id));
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

  /** Apply ledger-score ordering inside an already stage-filtered pool:
   * sufficiently scored models first (best score first), the stage's own
   * ordering preserved otherwise (stable). */
  private applyScores(pool: ModelInfo[]): ModelInfo[] {
    const scores = this.opts.modelScores;
    if (!scores || scores.size === 0) return pool;
    return pool
      .map((m, i) => ({ m, i, s: scores.get(`${m.provider}/${m.id}`) }))
      .sort((a, b) => {
        const aOk = a.s?.sufficient && a.s.score !== null;
        const bOk = b.s?.sufficient && b.s.score !== null;
        if (aOk && bOk) return (b.s!.score as number) - (a.s!.score as number) || a.i - b.i;
        if (aOk) return -1;
        if (bOk) return 1;
        return a.i - b.i;
      })
      .map((x) => x.m);
  }

  /** Candidate models for a stage, cheapest first, capability-filtered.
   * `pyramidTier` (the request's current tier, possibly escalated) further
   * restricts the pool to that tier's pyramid model. */
  private candidates(models: ModelInfo[], req: ChatRequest, stage: StrategyStage, pyramidTier?: PyramidTier): ModelInfo[] {
    const dataClass = req.dataClass ?? 'public';
    const fitting = models.filter((m) => {
      if (isContributorModelId(m.id)) return false; // blocked globally, every data class
      if (req.requiresTools && !m.capabilities.toolCalling) return false;
      if (req.requiresJson && !m.capabilities.jsonSchema) return false;
      // MODEL_ROUTING §2: confidential data never goes to free models
      // (no verified DPA for the free tier) — paid/BYOK or refusal.
      if (dataClass === 'confidential' && m.free) return false;
      // Muse pyramid: the call is served by its tier's model only.
      if (pyramidTier && pyramidTierForModel(m) !== pyramidTier) return false;
      // Producer != verifier: a verification call never uses the model
      // that produced the output, nor any model at/below its tier.
      if (req.verification && req.producer && !isVerificationCandidate(m, req.producer)) return false;
      return true;
    });
    const byCost = (a: ModelInfo, b: ModelInfo) => a.promptPricePerToken + a.completionPricePerToken - (b.promptPricePerToken + b.completionPricePerToken);
    // ZERO_COST: the paid fallback is disabled — every stage draws only
    // from the confirmed-free pool (validation/critic then re-run on free
    // models instead of silently spending money).
    if (this.mode === 'ZERO_COST') {
      return this.applyScores(fitting.filter((m) => m.free).sort(byCost));
    }
    switch (stage) {
      case 'free':
        return this.applyScores(fitting.filter((m) => m.free).sort(byCost));
      case 'validation':
        // Retry the task on the cheapest model that is not free (stricter
        // tier) — or, when no paid model exists, the free pool again with
        // the validation requirement already enforced by the caller.
        return this.applyScores(fitting.filter((m) => !m.free).sort(byCost));
      case 'critic':
        return this.applyScores(fitting.filter((m) => !m.free).sort(byCost));
      case 'premium':
        // Most capable = largest context window among non-free models.
        return this.applyScores(fitting.filter((m) => !m.free).sort((a, b) => (b.contextWindow ?? 0) - (a.contextWindow ?? 0)));
    }
  }

  /** The paid gate shared by chat() and benchmarkCall(): returns a block
   * reason or null. A paid model is never called in ZERO_COST mode, never
   * with a paid budget of 0, and never past the owner-approved cap. */
  private paidBlockReason(model: ModelInfo, estimate: number): string | null {
    if (model.free) return null;
    if (this.mode === 'ZERO_COST') return 'paid models are disabled in ZERO_COST mode';
    if (this.paidBudgetUsd <= 0) return 'paid budget is 0 USD: paid models are blocked until the owner sets a paid budget';
    if (this.paidSpentUsd + estimate > this.paidBudgetUsd) {
      return `paid budget would be exceeded: spent ${this.paidSpentUsd.toFixed(6)} + estimate ${estimate.toFixed(6)} > cap ${this.paidBudgetUsd}`;
    }
    return null;
  }

  /** Per-model data-policy gate shared by chat() and benchmarkCall().
   * Ledgers a blocked_policy entry and returns the denial reason, or
   * null when the model may receive this data class at this stage. */
  private async policyBlockReason(
    model: ModelInfo,
    req: ChatRequest,
    stage: StrategyStage,
    ledger: (entry: LedgerEntry) => Promise<void>,
  ): Promise<string | null> {
    if (!this.opts.policyCheck) return null;
    const verdict = await this.opts.policyCheck(model, req.dataClass ?? 'public', stage);
    const allowed = typeof verdict === 'boolean' ? verdict : verdict.allowed;
    if (allowed) return null;
    const reason = (typeof verdict === 'object' && verdict.reason) || 'model policy denies this data class';
    const adapter = this.opts.adapters.find((a) => a.id === model.provider);
    await ledger({
      provider: adapter?.id ?? model.provider,
      model: model.id,
      purpose: req.purpose,
      stage,
      status: 'blocked_policy',
      tokensIn: 0,
      tokensOut: 0,
      costAmount: 0,
      latencyMs: 0,
      errorCode: 'data_policy',
      selectionReason: reason,
    });
    return reason;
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
    let policyDeniedReason: string | null = null;
    let antiRepeatReason: string | null = null;
    // Muse pyramid: the effective tier starts at the requested tier and
    // escalates one level up after a failure / validation rejection. The
    // escalation is recorded with the failure (Failure Memory attempt)
    // and the escalated call passes ALL gates again — escalation never
    // bypasses the paid gate, budgets or data policies.
    let effectiveTier: PyramidTier | undefined = req.pyramidTier;
    let escalatedFromTier: PyramidTier | null = null;
    const noteFailure = async (
      model: ModelInfo,
      stage: StrategyStage,
      errorClass: ModelFailureInfo['errorClass'],
      errorMessage: string,
      latencyMs: number,
    ): Promise<void> => {
      if (!this.opts.failureHook) return;
      const tier = pyramidTierForModel(model);
      const escalatedToTier = effectiveTier ? escalateTier(effectiveTier) : null;
      try {
        await this.opts.failureHook({
          provider: model.provider,
          model: model.id,
          tier,
          stage,
          errorClass,
          errorMessage,
          purpose: req.purpose,
          ...(req.agentId ? { agentId: req.agentId } : {}),
          latencyMs,
          ...(escalatedToTier
            ? { escalatedFromTier: effectiveTier ?? null, escalatedToTier }
            : {}),
        });
      } catch {
        /* Failure Memory must never break a model call */
      }
      if (escalatedToTier && effectiveTier) {
        escalatedFromTier = effectiveTier;
        effectiveTier = escalatedToTier;
      }
    };

    for (const stage of STAGE_ORDER) {
      const pool = this.candidates(models, req, stage, effectiveTier);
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
        // Per-model data-policy gate (Stage 6): a denied model is skipped
        // (ledger: blocked_policy); another candidate may still serve.
        const policyReason = await this.policyBlockReason(model, req, stage, ledger);
        if (policyReason) {
          policyDeniedReason = policyReason;
          continue;
        }
        // Failure Memory anti-repeat (Learning Engine): a model that
        // already failed repeatedly in comparable conditions is skipped
        // BEFORE any call, until a user records a retry justification.
        if (this.opts.antiRepeatCheck) {
          let antiRepeatBlocked = false;
          let antiRepeatWhy: string | undefined;
          try {
            const verdict = await this.opts.antiRepeatCheck(model, req);
            antiRepeatBlocked = typeof verdict === 'boolean' ? verdict : verdict.blocked;
            antiRepeatWhy = typeof verdict === 'object' ? verdict.reason : undefined;
          } catch {
            antiRepeatBlocked = false; // a broken check must not fabricate a block
          }
          if (antiRepeatBlocked) {
            antiRepeatReason = antiRepeatWhy ?? 'anti_repeat: model blocked by Failure Memory';
            await ledger({
              provider: adapter.id,
              model: model.id,
              purpose: req.purpose,
              stage,
              status: 'blocked_policy',
              tokensIn: 0,
              tokensOut: 0,
              costAmount: 0,
              latencyMs: 0,
              errorCode: 'anti_repeat',
              selectionReason: antiRepeatReason,
            });
            continue;
          }
        }
        const estimate = estimateCost(model, tokensInEstimate, maxTokensOut);
        // Paid gate (backend-enforced, every mode): a paid model is never
        // called when the owner-approved paid budget is 0, and never past
        // the cap. ZERO_COST already filters paid models out of the pool;
        // this is the second, independent barrier.
        if (!model.free) {
          const paidBlock = this.paidBlockReason(model, estimate);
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
        const scoreInfo = this.opts.modelScores?.get(`${model.provider}/${model.id}`);
        const reason =
          `stage=${stage}; cheapest fitting model for purpose=${req.purpose} (data_class=${req.dataClass ?? 'public'})` +
          (pyramidTierForModel(model) ? `; pyramid_tier=${pyramidTierForModel(model)}` : '') +
          (escalatedFromTier && effectiveTier ? `; ${tierEscalationNote(escalatedFromTier, effectiveTier)}` : '') +
          (scoreInfo?.sufficient && scoreInfo.score !== null ? `; ledger_score=${scoreInfo.score.toFixed(3)}` : '; ledger_score=insufficient_data');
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
            // A validation rejection is a model failure: it goes to
            // Failure Memory and escalates the pyramid tier.
            await noteFailure(model, stage, 'validation_rejected', lastValidationFailure, result.latencyMs);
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
          // Provider errors and timeouts are model failures too: they go
          // to Failure Memory (fingerprinted per provider/model/tier).
          await noteFailure(
            model,
            stage,
            e instanceof Error && e.name === 'AbortError'
              ? 'timeout'
              : e instanceof ProviderUnavailableError
                ? 'provider_unavailable'
                : 'provider_error',
            lastValidationFailure,
            0,
          );
        }
      }
    }

    if (!attemptedAny && policyDeniedReason) {
      throw new DataPolicyError(policyDeniedReason);
    }
    if (!attemptedAny && antiRepeatReason) {
      throw new ProviderUnavailableError(antiRepeatReason);
    }
    if ((req.dataClass ?? 'public') === 'confidential' && models.every((m) => m.free)) {
      throw new DataPolicyError('Confidential data cannot be sent to free models (no verified DPA); configure a paid/BYOK provider or a local model.');
    }
    throw new ProviderUnavailableError(
      lastValidationFailure ? `No model produced a valid result: ${lastValidationFailure}` : 'No model available for this request',
    );
  }

  /** Circuit-breaker state of one provider (health surface for the arena). */
  breakerState(providerId: string): 'closed' | 'open' | 'half_open' {
    return this.breakers.get(providerId)?.state ?? 'closed';
  }

  /**
   * Benchmark a SPECIFIC model (Stage 6): a single attempt under exactly
   * the same gates as chat() — adapter configured, circuit breaker,
   * per-model data policy, the paid gate and the caller's budget guard.
   * A benchmark never bypasses any of them: a blocked model throws before
   * the adapter is called. The result is priced from the catalog and
   * written to the ledger with the request's purpose.
   */
  async benchmarkCall(model: ModelInfo, req: ChatRequest): Promise<Omit<ChatResult, 'selectionReason'> & { stage: StrategyStage }> {
    if (isContributorModelId(model.id)) {
      throw new DataPolicyError(
        `Contributor model '${model.id}' is blocked: contributor mode trains on prompt/response content and is never used in RADAR`,
      );
    }
    const ledger = async (entry: LedgerEntry): Promise<void> => {
      await this.opts.ledger?.({ ...entry, mode: this.mode });
    };
    const stage: StrategyStage = model.free ? 'free' : 'premium';
    const adapter = this.opts.adapters.find((a) => a.id === model.provider);
    if (!adapter || !adapter.configured) throw new ProviderNotConfiguredError(model.provider);
    const breaker = this.breakers.get(adapter.id)!;
    if (!breaker.canPass()) throw new ProviderUnavailableError(`circuit breaker open for provider ${adapter.id}`);
    const policyReason = await this.policyBlockReason(model, req, stage, ledger);
    if (policyReason) throw new DataPolicyError(policyReason);
    const tokensInEstimate = estimateTokens(req.messages.map((m) => m.content).join(' '));
    const estimate = estimateCost(model, tokensInEstimate, req.maxTokens ?? 1024);
    const paidBlock = this.paidBlockReason(model, estimate);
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
    try {
      const raw = await adapter.chat(model.id, req, this.timeoutMs);
      const priced = {
        ...raw,
        costAmount: raw.tokensIn * model.promptPricePerToken + raw.tokensOut * model.completionPricePerToken,
      };
      breaker.recordSuccess();
      await ledger({
        provider: adapter.id,
        model: model.id,
        purpose: req.purpose,
        stage,
        status: 'succeeded',
        tokensIn: priced.tokensIn,
        tokensOut: priced.tokensOut,
        costAmount: priced.costAmount,
        latencyMs: priced.latencyMs,
        selectionReason: `benchmark direct call (stage=${stage})`,
      });
      if (!model.free) this.paidSpentUsd += priced.costAmount;
      return { ...priced, stage };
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
        errorCode: e instanceof ProviderUnavailableError ? 'provider_unavailable' : e instanceof Error && e.name === 'AbortError' ? 'timeout' : 'provider_error',
      });
      if (this.opts.failureHook) {
        try {
          await this.opts.failureHook({
            provider: model.provider,
            model: model.id,
            tier: pyramidTierForModel(model),
            stage,
            errorClass:
              e instanceof Error && e.name === 'AbortError'
                ? 'timeout'
                : e instanceof ProviderUnavailableError
                  ? 'provider_unavailable'
                  : 'provider_error',
            errorMessage: e instanceof Error ? e.message : 'provider error',
            purpose: req.purpose,
            ...(req.agentId ? { agentId: req.agentId } : {}),
            latencyMs: 0,
          });
        } catch {
          /* Failure Memory must never break a model call */
        }
      }
      throw e;
    }
  }
}
