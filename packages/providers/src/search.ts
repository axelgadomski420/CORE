import { ProviderError, type Provider, type ProviderOutcome } from './types.js';
import { RateLimiter } from './http.js';
import { classifyQuery, type QueryPlan } from './planner.js';
import { dedupeResults, scoreResult, type RankedResult } from './ranking.js';
import { buildClaims, type BuiltClaim } from './claims.js';

/**
 * Search orchestration: plan → parallel fan-out with per-provider
 * timeouts → score → dedupe (DUPLICATE) → claims (VERIFY input).
 * A provider failure is an outcome with status 'error', never a silently
 * missing source.
 */

export interface ExecutedSearch {
  plan: QueryPlan;
  outcomes: ProviderOutcome[];
  results: RankedResult[];
  duplicatesRemoved: number;
  claims: BuiltClaim[];
  /** Claims reference results by index into `results` (after dedupe);
   * claim citations are remapped to the kept copies. */
}

const PROVIDER_TIMEOUT_MS = 25_000;

export async function executeSearch(
  providers: Provider[],
  query: string,
  opts: { limit?: number; rateLimiter?: RateLimiter } = {},
): Promise<ExecutedSearch> {
  const plan = classifyQuery(query);
  const byId = new Map(providers.map((p) => [p.definition.id, p]));

  let providerIds = plan.providerIds;
  const unavailable = [...plan.unavailable];
  if (plan.kind === 'general') {
    providerIds = providers
      .filter((p) => p.definition.category === 'web_search' && p.configuredStatus === 'connected')
      .map((p) => p.definition.id);
    for (const p of providers) {
      if (p.definition.category === 'web_search' && p.configuredStatus !== 'connected') {
        unavailable.push({ providerId: p.definition.id, reason: p.unconfiguredReason ?? `${p.definition.id} is not configured.` });
      }
    }
  }
  // Keyed registry providers selected by the plan but unconfigured are
  // reported, not silently skipped.
  const runnable: Provider[] = [];
  for (const id of providerIds) {
    const provider = byId.get(id);
    if (!provider) continue;
    if (provider.configuredStatus === 'unconfigured') {
      unavailable.push({ providerId: id, reason: provider.unconfiguredReason ?? `${id} is not configured.` });
      continue;
    }
    runnable.push(provider);
  }
  const planOut: QueryPlan = { ...plan, providerIds: runnable.map((p) => p.definition.id), unavailable };

  const limiter = opts.rateLimiter ?? new RateLimiter(new Map(runnable.map((p) => [p.definition.id, p.definition.rateLimitPerMinute ?? Number.POSITIVE_INFINITY]).filter(([, v]) => Number.isFinite(v)) as [string, number][]));

  const outcomes = await Promise.all(
    runnable.map(async (provider): Promise<ProviderOutcome> => {
      const started = Date.now();
      try {
        await limiter.acquire(provider.definition.id);
        const results = await withTimeout(provider.search({ ...plan.request, limit: opts.limit ?? 10 }), PROVIDER_TIMEOUT_MS, provider.definition.id);
        return { providerId: provider.definition.id, status: 'ok', results, latencyMs: Date.now() - started };
      } catch (e) {
        const message = e instanceof ProviderError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
        return { providerId: provider.definition.id, status: 'error', results: [], error: message, latencyMs: Date.now() - started };
      }
    }),
  );

  const scored: RankedResult[] = [];
  for (const outcome of outcomes) {
    const provider = byId.get(outcome.providerId)!;
    for (const result of outcome.results) {
      scored.push(scoreResult(query, result, outcome.providerId, provider.definition.isPrimarySource));
    }
  }
  const { kept, duplicatesRemoved } = dedupeResults(scored);
  kept.sort((a, b) => b.score - a.score);

  // Claims are built over kept results; citations index into `kept`.
  const claims = buildClaims(kept);
  return { plan: planOut, outcomes, results: kept, duplicatesRemoved, claims };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, providerId: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderError('timeout', `Provider ${providerId} timed out after ${ms} ms`)), ms);
  });
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
