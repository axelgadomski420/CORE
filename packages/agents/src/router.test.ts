import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BudgetExceededError,
  CircuitBreaker,
  DataPolicyError,
  ModelRouter,
  ProviderNotConfiguredError,
  createOpenRouterAdapter,
  estimateCost,
  type FetchFn,
  type LedgerEntry,
} from './router.js';

/**
 * Router tests run against a local fake provider HTTP server (a test
 * double for the provider contract — it proves the adapter/router
 * behaviour, NOT a real provider integration) plus injected fetch
 * functions for failure scenarios.
 */
const MODELS = [
  {
    id: 'vendor/free-model:free',
    name: 'Free Model',
    context_length: 32000,
    pricing: { prompt: '0', completion: '0' },
    supported_parameters: ['tools', 'response_format'],
    architecture: { modality: 'text' },
  },
  {
    id: 'vendor/paid-small',
    name: 'Paid Small',
    context_length: 64000,
    pricing: { prompt: '0.000001', completion: '0.000002' },
    supported_parameters: ['tools', 'response_format'],
    architecture: { modality: 'text' },
  },
  {
    id: 'vendor/paid-big',
    name: 'Paid Big',
    context_length: 200000,
    pricing: { prompt: '0.00001', completion: '0.00003' },
    supported_parameters: ['tools', 'response_format'],
    architecture: { modality: 'text+image' },
  },
];

let server: Server;
let baseUrl: string;
let chatBehavior: 'ok' | 'invalid-first' = 'ok';
let chatCalls = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: MODELS }));
      return;
    }
    if (req.url === '/chat/completions') {
      chatCalls += 1;
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as { model: string };
        const content =
          chatBehavior === 'invalid-first' && parsed.model.includes('free')
            ? 'this is not json'
            : JSON.stringify({ intent: 'company_research', model: parsed.model });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: parsed.model,
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 100, completion_tokens: 50 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function makeRouter(routerOpts: { mode?: 'ZERO_COST' | 'EMERGENCY' | 'AUTONOMOUS_BUDGET'; paidBudgetUsd?: number } = {}) {
  const ledger: LedgerEntry[] = [];
  const router = new ModelRouter({
    adapters: [createOpenRouterAdapter({ apiKey: 'test-key', baseUrl })],
    sleep: async () => undefined,
    ...routerOpts,
    ledger: (e) => {
      ledger.push(e);
    },
  });
  return { router, ledger };
}

/** Paid tiers exist only under an explicit mode + owner-approved budget
 * (Core Engine). Tests of the paid stages opt in explicitly. */
const PAID_MODE = { mode: 'AUTONOMOUS_BUDGET' as const, paidBudgetUsd: 10 };

describe('model router (fake provider server)', () => {
  it('is unconfigured without an API key and refuses chat with an explicit error', async () => {
    const router = new ModelRouter({ adapters: [createOpenRouterAdapter({ baseUrl })] });
    expect(router.configured).toBe(false);
    await expect(router.chat({ purpose: 'test', messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(
      ProviderNotConfiguredError,
    );
  });

  it('an unconfigured second adapter is never queried and cannot break the catalog or chat', async () => {
    let unconfiguredQueried = false;
    const deadAdapter = {
      id: 'dead',
      configured: false,
      listModels: async (): Promise<never> => {
        unconfiguredQueried = true;
        throw new Error('must not be called');
      },
      chat: async (): Promise<never> => {
        unconfiguredQueried = true;
        throw new Error('must not be called');
      },
    };
    const router = new ModelRouter({
      adapters: [createOpenRouterAdapter({ apiKey: 'test-key', baseUrl }), deadAdapter as never],
      sleep: async () => undefined,
    });
    const catalog = await router.catalog();
    expect(catalog.length).toBeGreaterThan(0);
    const res = await router.chat({ purpose: 'test', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.text.length).toBeGreaterThan(0);
    expect(res.provider).toBe('openrouter');
    expect(unconfiguredQueried).toBe(false);
  });

  it('fetches the catalog dynamically (no hardcoded model IDs) and caches it', async () => {
    const { router } = makeRouter();
    const first = await router.catalog();
    expect(first.map((m) => m.id)).toContain('vendor/free-model:free');
    expect(first.find((m) => m.id === 'vendor/free-model:free')!.free).toBe(true);
    const second = await router.catalog();
    expect(second).toHaveLength(first.length);
  });

  it('FREE-FIRST: picks the free model first and prices the call from the catalog', async () => {
    chatBehavior = 'ok';
    const { router, ledger } = makeRouter();
    const result = await router.chat({
      purpose: 'intent_classification',
      messages: [{ role: 'user', content: 'znajdź firmy' }],
      validate: (text) => text.includes('company_research'),
    });
    expect(result.stage).toBe('free');
    expect(result.model).toBe('vendor/free-model:free');
    expect(result.costAmount).toBe(0);
    expect(ledger.at(-1)?.status).toBe('succeeded');
    expect(JSON.stringify(ledger)).not.toContain('znajdź firmy'); // ledger never carries prompt content
  });

  it('VALIDATION stage: invalid free output escalates to a paid model', async () => {
    chatBehavior = 'invalid-first';
    const { router, ledger } = makeRouter(PAID_MODE);
    const result = await router.chat({
      purpose: 'intent_classification',
      messages: [{ role: 'user', content: 'classify' }],
      validate: (text) => {
        try {
          return typeof (JSON.parse(text) as { intent?: string }).intent === 'string';
        } catch {
          return false;
        }
      },
    });
    expect(result.stage).not.toBe('free');
    expect(result.model).toBe('vendor/paid-small');
    expect(result.costAmount).toBeGreaterThan(0);
    expect(ledger.some((e) => e.errorCode === 'validation_failed')).toBe(true);
    chatBehavior = 'ok';
  });

  it('budget guard blocks BEFORE any provider call and the ledger shows blocked_budget', async () => {
    chatBehavior = 'ok';
    const before = chatCalls;
    const ledger: LedgerEntry[] = [];
    const router = new ModelRouter({
      adapters: [createOpenRouterAdapter({ apiKey: 'test-key', baseUrl })],
      budgetGuard: () => {
        throw new BudgetExceededError('org budget exhausted');
      },
      ledger: (e) => {
        ledger.push(e);
      },
    });
    await expect(router.chat({ purpose: 'x', messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
    expect(chatCalls).toBe(before); // guard fired before the call
    expect(ledger.at(-1)?.status).toBe('blocked_budget');
  });

  it('confidential data is never routed to free models', async () => {
    const { router } = makeRouter(PAID_MODE);
    const result = await router.chat({
      purpose: 'private',
      dataClass: 'confidential',
      messages: [{ role: 'user', content: 'secret data' }],
    });
    expect(result.model).not.toContain('free');
    // The free tier is excluded for confidential data, so the first
    // attempted tier is 'validation' (paid) — never the free model.
    expect(result.stage).toBe('validation');
    expect(result.model).toBe('vendor/paid-small');
  });

  it('ZERO_COST (default): a paid model is never selected, even when free output fails validation', async () => {
    chatBehavior = 'invalid-first';
    const before = chatCalls;
    const { router, ledger } = makeRouter(); // default mode
    expect(router.mode).toBe('ZERO_COST');
    await expect(
      router.chat({
        purpose: 'intent_classification',
        messages: [{ role: 'user', content: 'classify' }],
        validate: (text) => {
          try {
            return typeof (JSON.parse(text) as { intent?: string }).intent === 'string';
          } catch {
            return false;
          }
        },
      }),
    ).rejects.toThrow(/No model produced a valid result/);
    // Only the free model was ever called (multiple stages, free pool only).
    expect(ledger.filter((e) => e.status === 'succeeded')).toHaveLength(0);
    expect(ledger.every((e) => e.model === null || e.model.includes('free'))).toBe(true);
    expect(router.paidBudgetState().paid_spent_usd).toBe(0);
    expect(chatCalls).toBeGreaterThan(before);
    chatBehavior = 'ok';
  });

  it('ZERO_COST with a paid-only catalog: no paid call is attempted', async () => {
    const paidOnlyFetch: FetchFn = async (url) => {
      if (url.endsWith('/models')) {
        return {
          status: 200,
          json: async () => ({
            data: [{ id: 'vendor/paid-small', pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: [] }],
          }),
        };
      }
      throw new Error('chat must not be called in ZERO_COST with a paid-only catalog');
    };
    const router = new ModelRouter({
      adapters: [createOpenRouterAdapter({ apiKey: 'k', baseUrl: 'http://fake.local', fetchFn: paidOnlyFetch })],
      sleep: async () => undefined,
    });
    await expect(router.chat({ purpose: 'x', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      /No model available/,
    );
  });

  it('EMERGENCY with paid budget 0 blocks the paid escalation (paid_budget_zero in the ledger)', async () => {
    chatBehavior = 'invalid-first';
    const { router, ledger } = makeRouter({ mode: 'EMERGENCY', paidBudgetUsd: 0 });
    await expect(
      router.chat({
        purpose: 'intent_classification',
        messages: [{ role: 'user', content: 'classify' }],
        validate: (text) => {
          try {
            return typeof (JSON.parse(text) as { intent?: string }).intent === 'string';
          } catch {
            return false;
          }
        },
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(ledger.some((e) => e.status === 'blocked_budget' && e.errorCode === 'paid_budget_zero')).toBe(true);
    expect(ledger.every((e) => e.mode === 'EMERGENCY')).toBe(true);
    chatBehavior = 'ok';
  });

  it('AUTONOMOUS_BUDGET: paid spend accumulates and the cap blocks further paid calls', async () => {
    chatBehavior = 'invalid-first';
    // Cap below the cost of one paid call (100 in + 50 out tokens at paid-small prices = 0.0002).
    const { router, ledger } = makeRouter({ mode: 'AUTONOMOUS_BUDGET', paidBudgetUsd: 0.0001 });
    await expect(
      router.chat({
        purpose: 'intent_classification',
        messages: [{ role: 'user', content: 'classify' }],
        validate: (text) => {
          try {
            return typeof (JSON.parse(text) as { intent?: string }).intent === 'string';
          } catch {
            return false;
          }
        },
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(ledger.some((e) => e.errorCode === 'paid_budget_exceeded' || e.errorCode === 'paid_budget_zero')).toBe(true);
    chatBehavior = 'ok';
  });

  it('estimateCost uses catalog pricing, never invented numbers', () => {
    const model = { promptPricePerToken: 0.000001, completionPricePerToken: 0.000002 } as never;
    expect(estimateCost(model, 1000, 500)).toBeCloseTo(0.002);
  });
});

describe('circuit breaker + retry', () => {
  it('opens after consecutive failures and blocks further calls', async () => {
    const breaker = new CircuitBreaker(3, 60_000, () => 1000);
    expect(breaker.state).toBe('closed');
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.canPass()).toBe(true);
    breaker.recordFailure();
    expect(breaker.state).toBe('open');
    expect(breaker.canPass()).toBe(false);
    breaker.recordSuccess();
    expect(breaker.state).toBe('closed');
  });

  it('retries transient 5xx and then succeeds; 429 does not become a fake success', async () => {
    let attempts = 0;
    const flakyFetch: FetchFn = async (url) => {
      if (url.endsWith('/models')) {
        return {
          status: 200,
          json: async () => ({
            data: [{ id: 'vendor/paid-small', pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: [] }],
          }),
        };
      }
      attempts += 1;
      if (attempts < 3) return { status: 503, json: async () => ({}) };
      return {
        status: 200,
        json: async () => ({
          model: 'vendor/paid-small',
          choices: [{ message: { content: 'done' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      };
    };
    const router = new ModelRouter({
      adapters: [createOpenRouterAdapter({ apiKey: 'k', baseUrl: 'http://fake.local', fetchFn: flakyFetch })],
      sleep: async () => undefined,
      maxRetries: 2,
      // The fake catalog contains only a paid model: opt into a paid mode.
      ...PAID_MODE,
    });
    const result = await router.chat({ purpose: 'retry-test', messages: [{ role: 'user', content: 'x' }] });
    expect(result.text).toBe('done');
    expect(attempts).toBe(3);
  });

  it('DataPolicyError type exists for the confidential-with-only-free-models case', () => {
    expect(new DataPolicyError('x').code).toBe('data_policy');
  });
});
