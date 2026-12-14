/**
 * Model scoring from REAL ledger data (Stage 6, MODEL_ROUTING §3/§9).
 *
 * Statistics are computed exclusively from recorded model_calls: call
 * counts, success rate, latency percentiles, average cost and error
 * classes, combined with catalog parameters (context window, prices,
 * capabilities). There are NO invented quality benchmarks: with fewer
 * than MIN_SAMPLE calls a model is `insufficient_data` and gets no score.
 * The router uses the ranking only inside the class the strategy stage
 * already allows — FREE-FIRST stays the primary rule.
 */
import type { ModelInfo } from './router.js';

export const SCORE_MIN_SAMPLE = 10;

export interface LedgerStatEntry {
  provider: string;
  modelRef: string | null;
  status: string;
  latencyMs: number;
  costAmount: number;
  errorCode?: string | null;
}

export interface ModelStats {
  provider: string;
  modelRef: string;
  calls: number;
  succeeded: number;
  failed: number;
  successRate: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  avgCost: number | null;
  errorsByCode: Record<string, number>;
  lastErrorCode: string | null;
}

export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx]!;
}

export function computeModelStats(entries: LedgerStatEntry[]): Map<string, ModelStats> {
  const groups = new Map<string, LedgerStatEntry[]>();
  for (const e of entries) {
    if (!e.modelRef) continue;
    const key = `${e.provider}/${e.modelRef}`;
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  const out = new Map<string, ModelStats>();
  for (const [key, list] of groups) {
    const attempted = list.filter((e) => e.status === 'succeeded' || e.status === 'failed');
    const succeeded = attempted.filter((e) => e.status === 'succeeded');
    const latencies = succeeded.map((e) => e.latencyMs).sort((a, b) => a - b);
    const errorsByCode: Record<string, number> = {};
    let lastErrorCode: string | null = null;
    for (const e of list) {
      if (e.status === 'failed' || e.status === 'blocked_budget' || e.status === 'blocked_policy') {
        const code = e.errorCode ?? e.status;
        errorsByCode[code] = (errorsByCode[code] ?? 0) + 1;
        if (e.status === 'failed') lastErrorCode = code;
      }
    }
    const first = list[0]!;
    out.set(key, {
      provider: first.provider,
      modelRef: first.modelRef!,
      calls: attempted.length,
      succeeded: succeeded.length,
      failed: attempted.length - succeeded.length,
      successRate: attempted.length > 0 ? succeeded.length / attempted.length : null,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      avgCost: succeeded.length > 0 ? succeeded.reduce((s, e) => s + e.costAmount, 0) / succeeded.length : null,
      errorsByCode,
      lastErrorCode,
    });
  }
  return out;
}

export interface ModelScore {
  provider: string;
  modelRef: string;
  /** Null when the sample is insufficient — never an invented number. */
  score: number | null;
  sufficient: boolean;
  sampleSize: number;
  components: {
    reliability: number | null;
    latency: number | null;
    cost: number | null;
  };
  stats: ModelStats | null;
  catalog: {
    contextWindow: number | null;
    promptPricePerToken: number;
    completionPricePerToken: number;
    free: boolean;
    capabilities: ModelInfo['capabilities'];
  } | null;
  /** Set when the model is excluded from selection (e.g. open breaker). */
  excludedReason?: string;
}

function invertedRange(value: number, min: number, max: number): number {
  if (max <= min) return 1;
  return 1 - (value - min) / (max - min);
}

/**
 * Rank catalog models against ledger stats. Reliability (success rate)
 * weighs 0.5, latency p95 0.25, average cost 0.25 — latency and cost are
 * normalized across the ranked set so components stay explicit and
 * comparable. Models without enough ledger history keep score=null.
 */
export function rankModels(models: ModelInfo[], stats: Map<string, ModelStats>): ModelScore[] {
  const rows: ModelScore[] = models.map((m) => {
    const s = stats.get(`${m.provider}/${m.id}`) ?? null;
    return {
      provider: m.provider,
      modelRef: m.id,
      score: null,
      sufficient: false,
      sampleSize: s?.calls ?? 0,
      components: { reliability: null, latency: null, cost: null },
      stats: s,
      catalog: {
        contextWindow: m.contextWindow ?? null,
        promptPricePerToken: m.promptPricePerToken,
        completionPricePerToken: m.completionPricePerToken,
        free: m.free,
        capabilities: m.capabilities,
      },
    };
  });
  const sufficient = rows.filter((r) => r.stats && r.sampleSize >= SCORE_MIN_SAMPLE && r.stats.successRate !== null);
  if (sufficient.length > 0) {
    const p95s = sufficient.map((r) => r.stats!.p95LatencyMs ?? 0);
    const costs = sufficient.map((r) => r.stats!.avgCost ?? 0);
    const minP95 = Math.min(...p95s);
    const maxP95 = Math.max(...p95s);
    const minCost = Math.min(...costs);
    const maxCost = Math.max(...costs);
    for (const r of sufficient) {
      const reliability = r.stats!.successRate!;
      const latency = invertedRange(r.stats!.p95LatencyMs ?? 0, minP95, maxP95);
      const cost = invertedRange(r.stats!.avgCost ?? 0, minCost, maxCost);
      r.components = { reliability, latency, cost };
      r.score = 0.5 * reliability + 0.25 * latency + 0.25 * cost;
      r.sufficient = true;
    }
  }
  // Scored models first (best first); unscored keep catalog order after.
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      if (a.r.score !== null && b.r.score !== null) return b.r.score - a.r.score;
      if (a.r.score !== null) return -1;
      if (b.r.score !== null) return 1;
      return a.i - b.i;
    })
    .map((x) => x.r);
}
