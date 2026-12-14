import { describe, expect, it } from 'vitest';
import { computeModelStats, percentile, rankModels, SCORE_MIN_SAMPLE, type LedgerStatEntry } from './scoring.js';
import type { ModelInfo } from './router.js';

function entries(modelRef: string, n: number, over: Partial<LedgerStatEntry> = {}): LedgerStatEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    provider: 'openrouter',
    modelRef,
    status: 'succeeded',
    latencyMs: 100 + i * 10,
    costAmount: 0.001,
    ...over,
  }));
}

function model(id: string, over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    provider: 'openrouter',
    promptPricePerToken: 0,
    completionPricePerToken: 0,
    free: true,
    capabilities: { toolCalling: true, jsonSchema: true, multimodal: false },
    ...over,
  };
}

describe('model scoring from the ledger (Stage 6)', () => {
  it('percentile handles empty and small samples', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([10], 95)).toBe(10);
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
  });

  it('computes success rate, latency percentiles and error classes from real entries only', () => {
    const list = [
      ...entries('m1', 8),
      { provider: 'openrouter', modelRef: 'm1', status: 'failed', latencyMs: 0, costAmount: 0, errorCode: 'provider_unavailable' },
      { provider: 'openrouter', modelRef: 'm1', status: 'blocked_budget', latencyMs: 0, costAmount: 0, errorCode: 'paid_budget_zero' },
      { provider: 'openrouter', modelRef: null, status: 'not_configured', latencyMs: 0, costAmount: 0 },
    ];
    const stats = computeModelStats(list).get('openrouter/m1')!;
    expect(stats.calls).toBe(9);
    expect(stats.succeeded).toBe(8);
    expect(stats.successRate).toBeCloseTo(8 / 9);
    expect(stats.p50LatencyMs).toBe(130);
    expect(stats.errorsByCode.provider_unavailable).toBe(1);
    expect(stats.errorsByCode.paid_budget_zero).toBe(1);
    expect(stats.lastErrorCode).toBe('provider_unavailable');
  });

  it('marks models below the sample threshold insufficient_data with no score', () => {
    const stats = computeModelStats(entries('m1', SCORE_MIN_SAMPLE - 1));
    const ranked = rankModels([model('m1')], stats);
    expect(ranked[0]!.sufficient).toBe(false);
    expect(ranked[0]!.score).toBeNull();
    expect(ranked[0]!.sampleSize).toBe(SCORE_MIN_SAMPLE - 1);
  });

  it('ranks a reliable model above a failing one once the sample is sufficient', () => {
    const good = entries('good', 12, { latencyMs: 100 });
    const bad = [
      ...entries('bad', 6, { latencyMs: 900 }),
      ...Array.from({ length: 6 }, () => ({
        provider: 'openrouter',
        modelRef: 'bad',
        status: 'failed',
        latencyMs: 0,
        costAmount: 0,
        errorCode: 'provider_error',
      })),
    ];
    const stats = computeModelStats([...good, ...bad]);
    const ranked = rankModels([model('bad'), model('good')], stats);
    expect(ranked[0]!.modelRef).toBe('good');
    expect(ranked[0]!.sufficient).toBe(true);
    expect(ranked[0]!.components.reliability).toBe(1);
    expect(ranked[1]!.components.reliability).toBe(0.5);
    expect(ranked[0]!.score!).toBeGreaterThan(ranked[1]!.score!);
  });
});
