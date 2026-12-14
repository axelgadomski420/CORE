import { describe, expect, it } from 'vitest';
import { AGENT_CONTRACTS, agentRegistry, contractToDto } from './contracts.js';
import {
  escalateTier,
  isVerificationCandidate,
  pyramidTierForAgent,
  pyramidTierForModel,
  tierEscalationNote,
  verificationPool,
} from './pyramid.js';
import {
  BudgetExceededError,
  DataPolicyError,
  META_MUSE_MODELS,
  ModelRouter,
  ProviderNotConfiguredError,
  createMetaMuseAdapter,
  isContributorModelId,
  type FetchFn,
  type LedgerEntry,
  type ModelFailureInfo,
  type ModelInfo,
  type ModelProviderAdapter,
} from './router.js';

/**
 * Muse pyramid tests. The Meta adapter is exercised through an injected
 * fake fetch (a test double for the provider contract — it proves the
 * adapter/router behaviour, NOT a live Meta integration; no key exists
 * in this environment and no real call is ever made).
 */

interface CapturedCall {
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

function fakeMetaFetch(behavior: { failAll?: boolean; invalidFor?: string } = {}) {
  const calls: CapturedCall[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    if (behavior.failAll) return { status: 503, json: async () => ({}) };
    const parsed = JSON.parse(init.body ?? '{}') as { model: string };
    const content = behavior.invalidFor && parsed.model.includes(behavior.invalidFor) ? 'bad output' : 'good output';
    return {
      status: 200,
      json: async () => ({
        model: parsed.model,
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
    };
  };
  return { fetchFn, calls };
}

const PAID = { mode: 'AUTONOMOUS_BUDGET' as const, paidBudgetUsd: 10 };

describe('pyramid tier mapping (contract data)', () => {
  it('every one of the 22 contracts carries a pyramid tier', () => {
    expect(AGENT_CONTRACTS).toHaveLength(22);
    for (const c of AGENT_CONTRACTS) {
      expect(['worker', 'supervisor', 'coordinator']).toContain(c.pyramidTier);
      expect(pyramidTierForAgent(c.id)).toBe(c.pyramidTier);
      expect(contractToDto(c).pyramid_tier).toBe(c.pyramidTier);
    }
  });

  it('coordinator = ORCHESTRATOR/PLANNER/CRITIC, supervisor = VERIFY & synthesis, worker = execution', () => {
    expect(agentRegistry.get('ORCHESTRATOR').pyramidTier).toBe('coordinator');
    expect(agentRegistry.get('PLANNER').pyramidTier).toBe('coordinator');
    expect(agentRegistry.get('CRITIC').pyramidTier).toBe('coordinator');
    expect(agentRegistry.get('VERIFY').pyramidTier).toBe('supervisor');
    expect(agentRegistry.get('DEEP_RESEARCH').pyramidTier).toBe('supervisor');
    expect(agentRegistry.get('REPORT').pyramidTier).toBe('supervisor');
    expect(agentRegistry.get('SEARCH').pyramidTier).toBe('worker');
    expect(agentRegistry.get('DUPLICATE').pyramidTier).toBe('worker');
    expect(agentRegistry.get('WATCH').pyramidTier).toBe('worker');
  });

  it('escalation walks worker -> supervisor -> coordinator -> null', () => {
    expect(escalateTier('worker')).toBe('supervisor');
    expect(escalateTier('supervisor')).toBe('coordinator');
    expect(escalateTier('coordinator')).toBeNull();
    expect(tierEscalationNote('worker', 'supervisor')).toBe('tier_escalation:worker->supervisor');
  });

  it('pyramidTierForModel resolves only the three verified meta-muse models', () => {
    expect(pyramidTierForModel({ provider: 'meta-muse', id: 'muse-ember-1.1' })).toBe('worker');
    expect(pyramidTierForModel({ provider: 'meta-muse', id: 'muse-spark-1.3' })).toBe('supervisor');
    expect(pyramidTierForModel({ provider: 'meta-muse', id: 'muse-wonder-1.0' })).toBe('coordinator');
    expect(pyramidTierForModel({ provider: 'meta-muse', id: 'muse-spark-1.3-contributor' })).toBeNull();
    expect(pyramidTierForModel({ provider: 'openrouter', id: 'muse-ember-1.1' })).toBeNull();
  });
});

describe('producer != verifier', () => {
  const ember = META_MUSE_MODELS[0]!;
  const spark = META_MUSE_MODELS[1]!;
  const wonder = META_MUSE_MODELS[2]!;

  it('the producing model and its whole tier are ineligible; only a higher tier verifies', () => {
    const producer = { provider: 'meta-muse', model: 'muse-ember-1.1', tier: 'worker' as const };
    expect(isVerificationCandidate(ember, producer)).toBe(false); // same model
    expect(isVerificationCandidate(spark, producer)).toBe(true);
    expect(isVerificationCandidate(wonder, producer)).toBe(true);
    const supervisorProducer = { provider: 'meta-muse', model: 'muse-spark-1.3', tier: 'supervisor' as const };
    expect(isVerificationCandidate(ember, supervisorProducer)).toBe(false); // below
    expect(isVerificationCandidate(spark, supervisorProducer)).toBe(false); // same tier/model
    expect(isVerificationCandidate(wonder, supervisorProducer)).toBe(true);
    // A coordinator-tier output has NO eligible model verifier in the pyramid.
    const coordinatorProducer = { provider: 'meta-muse', model: 'muse-wonder-1.0', tier: 'coordinator' as const };
    expect(verificationPool(META_MUSE_MODELS, coordinatorProducer)).toHaveLength(0);
  });
});

describe('meta-muse adapter (verified contract, fake HTTP)', () => {
  it('is honestly unconfigured without a key: never queried, chat refuses', async () => {
    const adapter = createMetaMuseAdapter();
    expect(adapter.configured).toBe(false);
    await expect(adapter.chat('muse-ember-1.1', { purpose: 'x', messages: [] }, 1000)).rejects.toBeInstanceOf(
      ProviderNotConfiguredError,
    );
    const router = new ModelRouter({ adapters: [adapter] });
    expect(router.configured).toBe(false);
    expect(await router.catalog()).toEqual([]);
    await expect(router.chat({ purpose: 'x', messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(
      ProviderNotConfiguredError,
    );
  });

  it('catalog is exactly the three Standard models with the published pricing', async () => {
    const { fetchFn } = fakeMetaFetch();
    const adapter = createMetaMuseAdapter({ apiKey: 'test-key', fetchFn });
    const models = await adapter.listModels();
    expect(models.map((m) => m.id)).toEqual(['muse-ember-1.1', 'muse-spark-1.3', 'muse-wonder-1.0']);
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get('muse-ember-1.1')!.promptPricePerToken).toBeCloseTo(0.07 / 1_000_000);
    expect(byId.get('muse-ember-1.1')!.cachedPromptPricePerToken).toBeCloseTo(0.002 / 1_000_000);
    expect(byId.get('muse-ember-1.1')!.completionPricePerToken).toBeCloseTo(0.35 / 1_000_000);
    expect(byId.get('muse-spark-1.3')!.promptPricePerToken).toBeCloseTo(1.25 / 1_000_000);
    expect(byId.get('muse-spark-1.3')!.cachedPromptPricePerToken).toBeCloseTo(0.15 / 1_000_000);
    expect(byId.get('muse-spark-1.3')!.completionPricePerToken).toBeCloseTo(4.25 / 1_000_000);
    expect(byId.get('muse-wonder-1.0')!.promptPricePerToken).toBeCloseTo(4.0 / 1_000_000);
    expect(byId.get('muse-wonder-1.0')!.cachedPromptPricePerToken).toBeCloseTo(0.2 / 1_000_000);
    expect(byId.get('muse-wonder-1.0')!.completionPricePerToken).toBeCloseTo(20.0 / 1_000_000);
    expect(models.every((m) => !m.free && m.provider === 'meta-muse')).toBe(true);
  });

  it('chat posts to https://api.meta.ai/v1/chat/completions with a Bearer key', async () => {
    const { fetchFn, calls } = fakeMetaFetch();
    const adapter = createMetaMuseAdapter({ apiKey: 'test-key', fetchFn });
    const res = await adapter.chat('muse-ember-1.1', { purpose: 'x', messages: [{ role: 'user', content: 'hi' }] }, 5000);
    expect(res.text).toBe('good output');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.meta.ai/v1/chat/completions');
    expect(calls[0]!.headers?.Authorization).toBe('Bearer test-key');
  });

  it('contributor models are rejected by the adapter before any network call', async () => {
    const { fetchFn, calls } = fakeMetaFetch();
    const adapter = createMetaMuseAdapter({ apiKey: 'test-key', fetchFn });
    await expect(
      adapter.chat('muse-spark-1.3-contributor', { purpose: 'x', messages: [] }, 1000),
    ).rejects.toBeInstanceOf(DataPolicyError);
    expect(calls).toHaveLength(0);
    expect(isContributorModelId('muse-spark-1.3-contributor')).toBe(true);
    expect(isContributorModelId('muse-spark-1.3')).toBe(false);
  });
});

describe('pyramid routing through ModelRouter', () => {
  function metaRouter(opts: Record<string, unknown> = {}, behavior: { failAll?: boolean; invalidFor?: string } = {}) {
    const { fetchFn, calls } = fakeMetaFetch(behavior);
    const ledger: LedgerEntry[] = [];
    const failures: ModelFailureInfo[] = [];
    const router = new ModelRouter({
      adapters: [createMetaMuseAdapter({ apiKey: 'test-key', fetchFn })],
      sleep: async () => undefined,
      ledger: (e) => {
        ledger.push(e);
      },
      failureHook: (info) => {
        failures.push(info);
      },
      ...opts,
    });
    return { router, ledger, failures, calls };
  }

  it('ZERO_COST: pyramid (paid) models are never called', async () => {
    const { router, calls } = metaRouter(); // default ZERO_COST
    await expect(
      router.chat({ purpose: 'x', pyramidTier: 'worker', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(router.paidBudgetState().paid_spent_usd).toBe(0);
  });

  it('paid budget 0 in AUTONOMOUS_BUDGET blocks with blocked_budget / paid_budget_zero and no call', async () => {
    const { router, ledger, calls } = metaRouter({ mode: 'AUTONOMOUS_BUDGET', paidBudgetUsd: 0 });
    await expect(
      router.chat({ purpose: 'x', pyramidTier: 'worker', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(calls).toHaveLength(0);
    expect(ledger.some((e) => e.status === 'blocked_budget' && e.errorCode === 'paid_budget_zero')).toBe(true);
  });

  it('worker tier is served by Ember, priced from the verified catalog', async () => {
    const { router } = metaRouter(PAID);
    const res = await router.chat({ purpose: 'classify', pyramidTier: 'worker', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.provider).toBe('meta-muse');
    expect(res.model).toBe('muse-ember-1.1');
    expect(res.costAmount).toBeCloseTo(100 * (0.07 / 1_000_000) + 50 * (0.35 / 1_000_000));
    expect(res.selectionReason).toContain('pyramid_tier=worker');
  });

  it('supervisor tier is served by Spark and coordinator tier by Wonder', async () => {
    const { router } = metaRouter(PAID);
    const sup = await router.chat({ purpose: 'verify', pyramidTier: 'supervisor', messages: [{ role: 'user', content: 'hi' }] });
    expect(sup.model).toBe('muse-spark-1.3');
    const coord = await router.chat({ purpose: 'plan', pyramidTier: 'coordinator', messages: [{ role: 'user', content: 'hi' }] });
    expect(coord.model).toBe('muse-wonder-1.0');
  });

  it('verification calls never reuse the producer model or tier (router level)', async () => {
    const { router } = metaRouter(PAID);
    const v1 = await router.chat({
      purpose: 'verify',
      verification: true,
      producer: { provider: 'meta-muse', model: 'muse-ember-1.1', tier: 'worker' },
      messages: [{ role: 'user', content: 'check' }],
    });
    expect(v1.model).toBe('muse-spark-1.3');
    const v2 = await router.chat({
      purpose: 'critic',
      verification: true,
      producer: { provider: 'meta-muse', model: 'muse-spark-1.3', tier: 'supervisor' },
      messages: [{ role: 'user', content: 'check' }],
    });
    expect(v2.model).toBe('muse-wonder-1.0');
    await expect(
      router.chat({
        purpose: 'critic',
        verification: true,
        producer: { provider: 'meta-muse', model: 'muse-wonder-1.0', tier: 'coordinator' },
        messages: [{ role: 'user', content: 'check' }],
      }),
    ).rejects.toThrow();
  });

  it('a validation rejection escalates the tier and records the escalation attempt for Failure Memory', async () => {
    const { router, failures } = metaRouter(PAID, { invalidFor: 'ember' });
    const res = await router.chat({
      purpose: 'extract',
      pyramidTier: 'worker',
      messages: [{ role: 'user', content: 'hi' }],
      validate: (text) => text === 'good output',
    });
    expect(res.model).toBe('muse-spark-1.3'); // escalated worker -> supervisor
    expect(res.selectionReason).toContain('tier_escalation:worker->supervisor');
    const rejection = failures.find((f) => f.errorClass === 'validation_rejected');
    expect(rejection?.model).toBe('muse-ember-1.1');
    expect(rejection?.tier).toBe('worker');
    expect(rejection?.escalatedFromTier).toBe('worker');
    expect(rejection?.escalatedToTier).toBe('supervisor');
  });

  it('provider errors are reported to the Failure Memory hook with provider/model/tier', async () => {
    const { router, failures } = metaRouter(PAID, { failAll: true });
    await expect(router.chat({ purpose: 'x', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow();
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((f) => f.provider === 'meta-muse' && f.errorClass === 'provider_unavailable')).toBe(true);
    expect(failures.some((f) => f.model === 'muse-ember-1.1' && f.tier === 'worker')).toBe(true);
  });

  it('Failure Memory anti-repeat blocks a repeatedly failing model before any call', async () => {
    const { router, ledger, calls } = metaRouter({
      ...PAID,
      antiRepeatCheck: async (model: ModelInfo) =>
        model.id === 'muse-ember-1.1'
          ? { blocked: true, reason: 'anti_repeat: strategy model:meta-muse/muse-ember-1.1 already failed 2 time(s)' }
          : { blocked: false },
    });
    await expect(
      router.chat({ purpose: 'x', pyramidTier: 'worker', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/anti_repeat/);
    expect(calls).toHaveLength(0);
    expect(ledger.some((e) => e.status === 'blocked_policy' && e.errorCode === 'anti_repeat')).toBe(true);
  });

  it('contributor models never enter the catalog or selection of any adapter', async () => {
    const stub: ModelProviderAdapter = {
      id: 'stub',
      configured: true,
      listModels: async () => [
        {
          id: 'muse-spark-1.3-contributor',
          provider: 'stub',
          promptPricePerToken: 0,
          completionPricePerToken: 0,
          free: true,
          capabilities: { toolCalling: true, jsonSchema: true, multimodal: false },
        },
        {
          id: 'vendor/plain-free',
          provider: 'stub',
          promptPricePerToken: 0,
          completionPricePerToken: 0,
          free: true,
          capabilities: { toolCalling: true, jsonSchema: true, multimodal: false },
        },
      ],
      chat: async (modelId: string) => ({
        text: `served by ${modelId}`,
        provider: 'stub',
        model: modelId,
        tokensIn: 1,
        tokensOut: 1,
        costAmount: 0,
        latencyMs: 1,
      }),
    };
    const router = new ModelRouter({ adapters: [stub], sleep: async () => undefined });
    const catalog = await router.catalog();
    expect(catalog.map((m) => m.id)).toEqual(['vendor/plain-free']);
    const res = await router.chat({ purpose: 'x', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.model).toBe('vendor/plain-free');
    await expect(
      router.benchmarkCall(catalog[0]! && { ...catalog[0]!, id: 'muse-spark-1.3-contributor' }, { purpose: 'b', messages: [] }),
    ).rejects.toBeInstanceOf(DataPolicyError);
  });
});
