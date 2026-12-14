import { describe, expect, it } from 'vitest';
import {
  BudgetExceededError,
  DataPolicyError,
  ModelRouter,
  type ChatRequest,
  type LedgerEntry,
  type ModelInfo,
  type ModelProviderAdapter,
} from './router.js';

/**
 * Stage 6 router gates: per-model data policies, ledger-score ordering
 * and benchmarkCall — all against stub adapters (test doubles proving
 * gate behaviour, not a provider integration).
 */
function model(id: string, over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    provider: 'stub',
    promptPricePerToken: 0,
    completionPricePerToken: 0,
    free: id.includes('free'),
    capabilities: { toolCalling: true, jsonSchema: true, multimodal: false },
    ...over,
  };
}

function stubAdapter(models: ModelInfo[], chatImpl?: ModelProviderAdapter['chat']): ModelProviderAdapter & { chatCalls: string[] } {
  const chatCalls: string[] = [];
  return {
    id: 'stub',
    configured: true,
    chatCalls,
    async listModels() {
      return models;
    },
    chat:
      chatImpl ??
      (async (modelId: string) => {
        chatCalls.push(modelId);
        return {
          text: JSON.stringify({ intent: 'company_research' }),
          provider: 'stub',
          model: modelId,
          tokensIn: 10,
          tokensOut: 5,
          costAmount: 0,
          latencyMs: 7,
        };
      }),
  };
}

const REQ: ChatRequest = { purpose: 'test', messages: [{ role: 'user', content: 'hi' }] };

describe('Stage 6 router gates', () => {
  it('policy check blocks every candidate: DataPolicyError, ledger blocked_policy, adapter never called', async () => {
    const adapter = stubAdapter([model('a-free')]);
    const ledger: LedgerEntry[] = [];
    const router = new ModelRouter({
      adapters: [adapter],
      policyCheck: () => ({ allowed: false, reason: 'no approved policy' }),
      ledger: (e) => {
        ledger.push(e);
      },
    });
    await expect(router.chat({ ...REQ, dataClass: 'internal' })).rejects.toBeInstanceOf(DataPolicyError);
    expect(adapter.chatCalls).toEqual([]);
    expect(ledger.some((e) => e.status === 'blocked_policy' && e.errorCode === 'data_policy')).toBe(true);
  });

  it('ledger scores reorder candidates inside the free stage (FREE-FIRST preserved)', async () => {
    const adapter = stubAdapter([model('cheap-free'), model('better-free')]);
    const router = new ModelRouter({
      adapters: [adapter],
      modelScores: new Map([
        ['stub/cheap-free', { score: 0.1, sufficient: true }],
        ['stub/better-free', { score: 0.9, sufficient: true }],
      ]),
    });
    const result = await router.chat(REQ);
    expect(result.model).toBe('better-free');
    expect(result.selectionReason).toContain('ledger_score=0.900');
  });

  it('benchmarkCall succeeds on a free model and ledgers with the benchmark purpose', async () => {
    const adapter = stubAdapter([model('a-free')]);
    const ledger: LedgerEntry[] = [];
    const router = new ModelRouter({
      adapters: [adapter],
      ledger: (e) => {
        ledger.push(e);
      },
    });
    const result = await router.benchmarkCall(model('a-free'), { purpose: 'benchmark:intent_classification', messages: REQ.messages });
    expect(result.text).toContain('company_research');
    expect(ledger.some((e) => e.purpose === 'benchmark:intent_classification' && e.status === 'succeeded')).toBe(true);
  });

  it('benchmarkCall never bypasses the paid gate: paid model with budget 0 is not called', async () => {
    const paid = model('paid-x', { promptPricePerToken: 0.001, completionPricePerToken: 0.002 });
    const adapter = stubAdapter([paid]);
    const ledger: LedgerEntry[] = [];
    const router = new ModelRouter({
      adapters: [adapter],
      mode: 'AUTONOMOUS_BUDGET',
      paidBudgetUsd: 0,
      ledger: (e) => {
        ledger.push(e);
      },
    });
    await expect(router.benchmarkCall(paid, { purpose: 'benchmark:x', messages: REQ.messages })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(adapter.chatCalls).toEqual([]);
    expect(ledger.some((e) => e.status === 'blocked_budget')).toBe(true);
  });

  it('benchmarkCall never bypasses policies', async () => {
    const adapter = stubAdapter([model('a-free')]);
    const router = new ModelRouter({
      adapters: [adapter],
      policyCheck: () => ({ allowed: false, reason: 'denied by operator' }),
    });
    await expect(
      router.benchmarkCall(model('a-free'), { purpose: 'benchmark:x', dataClass: 'internal', messages: REQ.messages }),
    ).rejects.toBeInstanceOf(DataPolicyError);
    expect(adapter.chatCalls).toEqual([]);
  });

  it('benchmarkCall records a timeout as a failed ledger entry and rethrows', async () => {
    const adapter = stubAdapter([model('a-free')], async () => {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      throw e;
    });
    const ledger: LedgerEntry[] = [];
    const router = new ModelRouter({
      adapters: [adapter],
      ledger: (e) => {
        ledger.push(e);
      },
    });
    await expect(router.benchmarkCall(model('a-free'), { purpose: 'benchmark:x', messages: REQ.messages })).rejects.toThrow('aborted');
    expect(ledger.some((e) => e.status === 'failed' && e.errorCode === 'timeout')).toBe(true);
  });
});
