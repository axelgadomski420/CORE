import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BASE_MODEL_ID,
  BASE_MODEL_KEY,
  FREE_ONLY_RULE,
  MODEL_COLLECTIVE,
  ROLE_TABLE,
  capitalFromStats,
  collectiveEntry,
  entryConfigured,
  entryStatus,
  familyOfModel,
  firewallBlocks,
  listModelForecasts,
  modelCalibrationCapital,
  modelCollectiveStatus,
  planModelRoute,
  PROVIDER_TRAINING_POLICY,
  trainingPolicyOf,
  recordModelForecast,
  settleModelForecast,
  type CollectiveModelEntry,
} from '../src/model-collective.js';
import { GEMINI_CHAT_MODELS, MISTRAL_CHAT_MODELS, QWEN_CHAT_MODELS, resolveChatDestination } from '../src/egress.js';
import { recordModelFailure } from '../src/learning.js';
import { poolEntry } from '../src/llm-optimizer.js';
import { WORKERS_AI_MODELS, runModelStep, type ModelEnv } from '../src/models.js';
import { CHAT_CHAIN, CHAT_LIGHT_MODELS, CHAT_MODELS, WORKERS_AI_CHAT_MODEL } from '../src/core-models.js';
import type { Env } from '../src/providers.js';

/**
 * CF-26 — the model collective (docs/MODEL_COLLECTIVE.md).
 *
 * A separate, light harness on purpose: the collective's router,
 * capital and forecast functions are D1-level machinery, so this
 * suite binds a real Miniflare D1, applies every migration and
 * drives the src modules directly — no Worker bundle, no fixture
 * HTTP (the CF-7 fake adapters serve the model calls, exactly as
 * in the main suite). Each scenario uses its own organization so
 * Failure Memory and capital never leak between tests.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-cf26-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'cf26-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'cf26-test' },
          },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: {
              'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' },
            },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

const testEnv = { CF_TEST_MODE: '1' } as unknown as Env;
const testModelEnv = { CF_TEST_MODE: '1' } as ModelEnv;

describe('CF-26 registry', () => {
  it('has exactly one foundation entry: Qwen3-30B-A3B on Workers AI, no secret', () => {
    const bases = MODEL_COLLECTIVE.filter((e) => e.base);
    expect(bases).toHaveLength(1);
    expect(bases[0]!.key).toBe(BASE_MODEL_KEY);
    expect(bases[0]!.model).toBe(BASE_MODEL_ID);
    expect(bases[0]!.provider).toBe('workers-ai');
    expect(bases[0]!.requiresSecret).toBeNull();
    expect(bases[0]!.family).toBe('qwen3');
    expect(bases[0]!.license).toBe('Apache 2.0');
  });

  it('every entry carries a clean commercial license and every role-table key exists', () => {
    for (const e of MODEL_COLLECTIVE) {
      expect(['Apache 2.0', 'MIT', 'Modified MIT', 'NVIDIA Open Model License', 'Llama Community License', 'Gemma Terms', 'Google Gemini API Terms (free tier)', 'MiniMax Terms', 'StepFun Terms', 'Poolside Terms', 'Thinking Machines Terms', 'Perplexity Terms', 'BigCode OpenRAIL-M', 'Fastino Terms', 'Meta Muse Terms', 'Alibaba Model Studio Terms']).toContain(e.license);
      if (e.base) expect(e.model.toLowerCase()).not.toContain('llama');
    }
    for (const keys of Object.values(ROLE_TABLE)) {
      for (const key of keys) expect(collectiveEntry(key)).not.toBeNull();
    }
  });

  it('the mission ladder and the chat plane share the one foundation model', () => {
    expect(WORKERS_AI_MODELS.worker.id).toBe(BASE_MODEL_ID);
    expect(WORKERS_AI_CHAT_MODEL).toBe(BASE_MODEL_ID);
    expect(WORKERS_AI_MODELS.supervisor.id).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    expect(WORKERS_AI_MODELS.coordinator.id).toBe('@cf/openai/gpt-oss-120b');
  });
});

describe('NVIDIA first free worker (właściciel 2026-12-16)', () => {
  it('Nemotron 3 Ultra is registered as a free NVIDIA entry and leads the heavy role tables', () => {
    const e = collectiveEntry('nemotron-3-ultra@nvidia');
    expect(e).not.toBeNull();
    expect(e!.provider).toBe('nvidia');
    expect(e!.model).toBe('nvidia/nemotron-3-ultra-550b-a55b');
    expect(e!.family).toBe('nemotron');
    expect(e!.access).toBe('free');
    expect(e!.requiresSecret).toBe('NVIDIA_API_KEY');
    // Układ właściciela 2026-12-16 po benchmarku bench-v1 +
    // głowa Hydrogen — ZMIENIONY democją 0.48.0 (2026-12-22):
    // Gemini wychodzi z tabel całkowicie, więc tabele werdyktów
    // i nadzoru (verify, forecast, agent_long) prowadzi teraz
    // Nemotron 3 Ultra, tabelę code prowadzi podstawa
    // Qwen3.8-27B na Groq, a worker główny (mission,
    // chat_quality, agent_tools) bez zmian Qwen3.8-27B.
    // UZUPEŁNIENIE ETAPU 4 (decyzja właściciela 2026-12-22
    // 12:27 domknięta w przyroście workflow): Nemotron jest
    // PIERWSZYM kandydatem także ról mission i chat_quality —
    // głowa kolektywu realnie wykonuje te kroki przez adapter
    // egress (dowód: test/mission-egress.test.ts). Qwen3.8-27B
    // prowadzi dalej tylko agent_tools i code.
    // ZMIANA GŁOWY 0.53.0 (decyzja właściciela 2026-12-22
    // 20:30, po dwóch żywych timeoutach Nemotrona w turach
    // POTWORA tego wieczora): głową verify i chat_quality
    // zostaje gpt-oss-120b@groq — model, który te tury
    // faktycznie obsłużył. Nemotron prowadzi dalej forecast,
    // agent_long i mission (prognozy i głęboka praca, gdzie
    // latencja nie boli) i stoi DRUGI w verify jako sędzia
    // pracy głowy.
    for (const t of ['forecast', 'agent_long', 'mission'] as const) {
      expect(ROLE_TABLE[t][0], t).toBe('nemotron-3-ultra@nvidia');
    }
    for (const t of ['verify', 'chat_quality'] as const) {
      expect(ROLE_TABLE[t][0], t).toBe('gpt-oss-120b@groq');
    }
    for (const t of ['agent_tools', 'code'] as const) {
      expect(ROLE_TABLE[t][0], t).toBe('qwen3.8-27b@groq');
    }
    expect(ROLE_TABLE.verify[1]).toBe('nemotron-3-ultra@nvidia');
    for (const list of Object.values(ROLE_TABLE)) {
      for (const key of list) expect(key.endsWith('@gemini'), key).toBe(false);
    }
    // The fast-chat table keeps its small models first — a 550B
    // reasoning giant is the heavy worker, not the greeter.
    expect(ROLE_TABLE.chat_fast[0]).not.toBe('nemotron-3-ultra@nvidia');
  });

  it('the entry is unconfigured without the secret and live-flagged with it', () => {
    const e = collectiveEntry('nemotron-3-ultra@nvidia')!;
    expect(entryStatus({} as Env, e)).toBe('unconfigured');
    expect(entryStatus({ NVIDIA_API_KEY: 'present' } as unknown as Env, e)).toBe('unverified_live');
    const status = modelCollectiveStatus({ NVIDIA_API_KEY: 'present' } as unknown as Env);
    expect(status.entries.find((x) => x.key === 'nemotron-3-ultra@nvidia')!.status).toBe('unverified_live');
    // The zero-secret floor stays the Workers AI foundation.
    expect(status.base.key).toBe(BASE_MODEL_KEY);
  });

  it('the mission plane filter still exists as a plan option; the step path no longer uses it (etap 4)', async () => {
    // Filtr plane:'mission' zostaje w planModelRoute jako opcja
    // planu (audyt/pomiary toru platformy), ale runModelStep od
    // etapu 4 (2026-12-22) planuje BEZ niego — kroki misji
    // wykonują też trasy HTTP kolektywu przez fortecę egress
    // (dowód wykonania: test/mission-egress.test.ts). Plan bez
    // filtra prowadzi głowa kolektywu.
    const plan = await planModelRoute(db, testEnv, { organizationId: 'org-cf26-route', taskType: 'mission', plane: 'mission' });
    expect(plan.candidates.every((c) => c.provider === 'workers-ai')).toBe(true);
    const anyPlan = await planModelRoute(db, testEnv, { organizationId: 'org-cf26-route', taskType: 'mission' });
    expect(anyPlan.primary_key).toBe('nemotron-3-ultra@nvidia');
  });
});

describe('CF-26 free-only rule (właściciel 2026-12-16)', () => {
  it('every serving registry entry is a free route; a paid entry may only stand disabled, with a reason', () => {
    for (const e of MODEL_COLLECTIVE) {
      if (e.access === 'free') {
        expect(e.disabledReason, e.key).toBeUndefined();
        // OpenRouter free routes stay :free by id — the egress
        // fortress refuses paid ids on any live route.
        if (e.provider === 'openrouter') expect(e.model.endsWith(':free'), e.key).toBe(true);
      } else {
        // A paid entry is evidence, never a route (owner
        // decision 2026-12-16: the cheapest paid Muse stands
        // in the registry disabled, priced, awaiting his word):
        // it must carry its disabling reason and must never
        // appear in a role table.
        expect(e.access, e.key).toBe('paid');
        expect(e.disabledReason, e.key).toBeTruthy();
        for (const keys of Object.values(ROLE_TABLE)) {
          expect(keys).not.toContain(e.key);
        }
      }
    }
    const status = modelCollectiveStatus(testEnv);
    for (const e of status.entries) {
      if (e.access === 'free') {
        expect(e.disabled_reason, e.key).toBeNull();
        expect(e.status, e.key).not.toBe('disabled');
      } else {
        expect(e.status, e.key).toBe('disabled');
        expect(e.disabled_reason, e.key).toBeTruthy();
      }
    }
  });

  it('a paid entry stands disabled even with its secret present — policy, not configuration', () => {
    const paid: CollectiveModelEntry = {
      key: 'paid-synthetic@test',
      family: 'qwen3',
      provider: 'groq',
      model: 'synthetic/paid-model',
      roles: ['mission'],
      license: 'Apache 2.0',
      requiresSecret: 'GROQ_API_KEY',
      access: 'paid',
      disabledReason: FREE_ONLY_RULE,
      contextTokens: null,
      costUsdPer1M: { in: 1, out: 1 },
      notes: 'synthetic test entry',
    };
    const envWithSecret = { GROQ_API_KEY: 'present-but-must-not-matter' } as unknown as Env;
    expect(entryConfigured(envWithSecret, paid)).toBe(false);
    expect(entryConfigured(testEnv, paid)).toBe(false);
    expect(entryStatus(envWithSecret, paid)).toBe('disabled');
  });
});

describe('Meta Muse najtaniej przez OpenRouter (właściciel 2026-12-16 07:16)', () => {
  it('the free Muse Ember 1.1 is a HISTORICAL entry since 0.40.0: out of the catalog (404) and out of chat addressing', () => {
    const e = collectiveEntry('muse-ember-1.1@openrouter');
    expect(e).not.toBeNull();
    expect(e!.provider).toBe('openrouter');
    expect(e!.family).toBe('muse');
    expect(e!.model).toBe('meta/muse-ember-1.1:free');
    expect(e!.access).toBe('free');
    expect(e!.requiresSecret).toBe('OPENROUTER_API_KEY');
    expect(e!.costUsdPer1M).toEqual({ in: 0, out: 0 });
    // Przyrost porządkowy 0.40.0: martwy identyfikator nie jest
    // już adresowany przez ŻADNĄ tabelę czatu; ogony przejęły
    // żywe trasy :free (Gemma lekka / GLM-5.3 jakościowy).
    for (const list of Object.values(ROLE_TABLE)) expect(list).not.toContain('muse-ember-1.1@openrouter');
    expect(ROLE_TABLE.chat_fast[ROLE_TABLE.chat_fast.length - 1]).toBe('gemma-4-31b@openrouter');
    expect(ROLE_TABLE.chat_quality[ROLE_TABLE.chat_quality.length - 1]).toBe('glm-5.3@openrouter');
    // The provider's training policy stays unknown = may_train:
    // the last resort never carries people data either.
    expect(firewallBlocks(e!, 'people')).toBe(true);
    expect(firewallBlocks(e!, 'public')).toBe(false);
  });

  it('the cheapest paid Muse stands disabled with its price, even with the secret present', () => {
    const e = collectiveEntry('muse-ember@openrouter')!;
    expect(e).not.toBeNull();
    expect(e!.access).toBe('paid');
    expect(e!.model).toBe('meta/muse-ember');
    expect(e!.costUsdPer1M).toEqual({ in: 0.1, out: 0.5 });
    expect(e!.disabledReason).toContain('darmowych API');
    const envWithSecret = { OPENROUTER_API_KEY: 'present-but-must-not-matter' } as unknown as Env;
    expect(entryConfigured(envWithSecret, e)).toBe(false);
    expect(entryStatus(envWithSecret, e)).toBe('disabled');
    // And the free twin reports unconfigured without the secret.
    const free = collectiveEntry('muse-ember-1.1@openrouter')!;
    expect(entryStatus({} as Env, free)).toBe('unconfigured');
    expect(entryStatus(envWithSecret, free)).toBe('unverified_live');
  });
});

describe('CF-26 emergency floor', () => {
  it('with the AI binding and zero secrets the foundation is live and the floor is capable', () => {
    const status = modelCollectiveStatus({ AI: { run: async () => ({}) } } as unknown as Env);
    expect(status.base.status).toBe('unverified_live');
    expect(status.emergency_mode_capable).toBe(true);
    // The HTTP rungs honestly report their missing secrets.
    expect(status.entries.find((e) => e.key === 'gpt-oss-120b@groq')!.status).toBe('unconfigured');
    expect(status.entries.find((e) => e.key === 'qwen3-235b@openrouter')!.status).toBe('unconfigured');
  });

  it('without the binding the floor reports itself unconfigured — never ready', () => {
    const status = modelCollectiveStatus({} as Env);
    expect(status.base.status).toBe('unconfigured');
    expect(status.emergency_mode_capable).toBe(false);
  });
});

describe('CF-26 Router v2', () => {
  it('mission plan on the platform plane starts at the foundation and is not degraded', async () => {
    const plan = await planModelRoute(db, testEnv, { organizationId: 'org-cf26-route', taskType: 'mission', plane: 'mission' });
    expect(plan.candidates.every((c) => c.provider === 'workers-ai')).toBe(true);
    expect(plan.primary_key).toBe(BASE_MODEL_KEY);
    expect(plan.serving_key).toBe(BASE_MODEL_KEY);
    expect(plan.degraded).toBe(false);
    expect(plan.candidates.map((c) => c.key)).toEqual([BASE_MODEL_KEY, 'llama-3.3-70b@workers-ai', 'gpt-oss-120b@workers-ai']);
  });

  it('cross-verification puts a different family than the producer first', async () => {
    const plan = await planModelRoute(db, testEnv, {
      organizationId: 'org-cf26-route',
      taskType: 'verify',
      producerModel: { provider: 'workers-ai', model: BASE_MODEL_ID },
      plane: 'mission',
    });
    expect(plan.candidates[0]!.family).not.toBe('qwen3');
    expect(plan.candidates[0]!.key).toBe('gpt-oss-120b@workers-ai');
    expect(plan.degradation_reasons.some((r) => r.startsWith('cross_verification'))).toBe(true);
  });

  it('Failure Memory demotes a model in the domain it failed in — to the end, not off the list', async () => {
    const org = 'org-cf26-demote';
    // The same failure twice: one fingerprint, two occurrences.
    for (let i = 0; i < 2; i++) {
      await recordModelFailure(db, {
        organizationId: org,
        agentId: 'MARKET',
        provider: 'workers-ai',
        model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        tier: 'supervisor',
        errorClass: 'provider_error',
        errorMessage: 'provider exploded in the same way',
        domain: 'mission',
      });
    }
    const plan = await planModelRoute(db, testEnv, { organizationId: org, taskType: 'mission', plane: 'mission' });
    const qwq = plan.candidates.find((c) => c.key === 'llama-3.3-70b@workers-ai')!;
    expect(qwq.demoted_in_domain).toBe(true);
    expect(qwq.domain_failures).toBeGreaterThanOrEqual(2);
    expect(plan.candidates[plan.candidates.length - 1]!.key).toBe('llama-3.3-70b@workers-ai');
    expect(plan.candidates.find((c) => c.key === BASE_MODEL_KEY)!.demoted_in_domain).toBe(false);
    // A domain-less failure demotes nobody: another domain's plan is clean.
    const other = await planModelRoute(db, testEnv, { organizationId: org, taskType: 'forecast', plane: 'mission' });
    expect(other.candidates.find((c) => c.key === 'llama-3.3-70b@workers-ai')!.demoted_in_domain).toBe(false);
  });
});

describe('CF-26 model forecasts and calibration capital', () => {
  it('refuses a forecast without a criterion, a deadline or a sane probability', async () => {
    const base = {
      organizationId: 'org-cf26-fc',
      provider: 'workers-ai',
      model: BASE_MODEL_ID,
      domain: 'forecast',
      claim: 'Pool wyczerpie się jutro',
      probability: 0.7,
      dueAt: '2026-12-20T00:00:00Z',
      criterion: 'llm_usage_daily pokazuje wyczerpanie puli',
    };
    await expect(recordModelForecast(db, { ...base, criterion: '' })).rejects.toThrow(/criterion/);
    await expect(recordModelForecast(db, { ...base, dueAt: '' })).rejects.toThrow(/dueAt/);
    await expect(recordModelForecast(db, { ...base, probability: 1.5 })).rejects.toThrow(/probability/);
  });

  it('settles with a Brier score, refuses double settlement, and undecidable settles unscored', async () => {
    const org = 'org-cf26-fc';
    const f = await recordModelForecast(db, {
      organizationId: org,
      provider: 'workers-ai',
      model: BASE_MODEL_ID,
      domain: 'forecast',
      claim: 'Misja testowa zakończy się sukcesem',
      probability: 0.9,
      dueAt: '2026-12-16T00:00:00Z',
      criterion: 'status misji = done',
    });
    const settled = await settleModelForecast(db, { organizationId: org, forecastId: f.id, outcome: 1 });
    expect(settled.status).toBe('settled');
    expect(settled.brier_score).toBeCloseTo(0.01, 6);
    await expect(settleModelForecast(db, { organizationId: org, forecastId: f.id, outcome: 0 })).rejects.toThrow(/already settled/);

    const undecidable = await recordModelForecast(db, {
      organizationId: org,
      provider: 'workers-ai',
      model: BASE_MODEL_ID,
      domain: 'forecast',
      claim: 'Nierozstrzygalne w terminie',
      probability: 0.5,
      dueAt: '2026-12-16T00:00:00Z',
      criterion: 'brak danych w terminie',
    });
    const settledNull = await settleModelForecast(db, { organizationId: org, forecastId: undecidable.id, outcome: null });
    expect(settledNull.brier_score).toBeNull();
    const open = await listModelForecasts(db, org, 'open');
    expect(open).toHaveLength(0);
  });

  it('capital is null below the sample minimum and a number at/above it', () => {
    expect(capitalFromStats(4, 4, 0.01).capital).toBeNull();
    expect(capitalFromStats(4, 4, 0.01).calibration_status).toBe('insufficient_data');
    expect(capitalFromStats(5, 5, 0.01).capital).toBe(96);
    expect(capitalFromStats(9, 9, 0.25).capital).toBe(0);
  });

  it('settled forecasts build per-model capital, and capital reorders the forecast route', async () => {
    const org = 'org-cf26-capital';
    const record = (provider: string, model: string, probability: number) =>
      recordModelForecast(db, {
        organizationId: org,
        provider,
        model,
        domain: 'forecast',
        claim: 'zdarzenie testowe',
        probability,
        dueAt: '2026-12-16T00:00:00Z',
        criterion: 'wynik znany w teście',
      });
    // The ceiling model predicts sharply and is right five times.
    for (let i = 0; i < 5; i++) {
      const f = await record('openrouter', 'qwen/qwen3-235b-a22b:free', 0.9);
      await settleModelForecast(db, { organizationId: org, forecastId: f.id, outcome: 1 });
    }
    // The platform reserve predicts coin-flips and is right five times (Brier 0.25 -> capital 0).
    for (let i = 0; i < 5; i++) {
      const f = await record('workers-ai', '@cf/openai/gpt-oss-120b', 0.5);
      await settleModelForecast(db, { organizationId: org, forecastId: f.id, outcome: 1 });
    }
    const capital = await modelCalibrationCapital(db, org);
    expect(capital.by_model['openrouter/qwen/qwen3-235b-a22b:free']!.capital).toBe(96);
    expect(capital.by_model['workers-ai/@cf/openai/gpt-oss-120b']!.capital).toBe(0);
    expect(capital.by_model_domain['openrouter/qwen/qwen3-235b-a22b:free|forecast']!.capital).toBe(96);

    const plan = await planModelRoute(db, testEnv, { organizationId: org, taskType: 'forecast' });
    expect(plan.candidates[0]!.key).toBe('qwen3-235b@openrouter');
    expect(plan.degradation_reasons.some((r) => r.startsWith('calibration_capital'))).toBe(true);
    const reserve = plan.candidates.find((c) => c.key === 'gpt-oss-120b@workers-ai')!;
    expect(reserve.capital).toBe(0);
    // Unknown capital is mid-scale, never a punishment: the
    // foundation (no forecasts settled) still outranks capital 0.
    const baseIdx = plan.candidates.findIndex((c) => c.key === BASE_MODEL_KEY);
    const reserveIdx = plan.candidates.findIndex((c) => c.key === 'gpt-oss-120b@workers-ai');
    expect(baseIdx).toBeLessThan(reserveIdx);
  });
});

describe('CF-26 runModelStep integration', () => {
  it('without a task type the step is the CF-7 tier call on the Qwen3 foundation', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-cf26-step',
      missionId: 'cf26-mission-plain',
      stepId: 'cf26-step-plain',
      agentId: 'SEARCH',
      tier: 'worker',
      prompt: 'zbadaj temat',
      dataClass: 'public',
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(BASE_MODEL_ID);
    expect(result.route).toBeUndefined();
  });

  it('with a task type the step carries the route trace and serves the foundation', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-cf26-step',
      missionId: 'cf26-mission-routed',
      stepId: 'cf26-step-routed',
      agentId: 'SEARCH',
      tier: 'worker',
      prompt: 'zbadaj temat',
      dataClass: 'public',
      taskType: 'mission',
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(BASE_MODEL_ID);
    expect(result.route?.task_type).toBe('mission');
    expect(result.route?.serving_key).toBe(BASE_MODEL_KEY);
    expect(result.route?.degraded).toBe(false);
    expect((result.output?.['route'] as { serving_key?: string } | undefined)?.serving_key).toBe(BASE_MODEL_KEY);
  });

  it('a verification step is served by a different family than the producer', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-cf26-step',
      missionId: 'cf26-mission-verify',
      stepId: 'cf26-step-verify',
      agentId: 'VERIFY',
      tier: 'supervisor',
      prompt: 'VERIFY_CLAIM: fake:@cf/qwen/qwen3-30b-a3b-fp8:abc\nAnswer with exactly VERDICT:PASS or VERDICT:FAIL.',
      dataClass: 'public',
      forVerification: true,
      taskType: 'verify',
      producerModel: { provider: 'workers-ai', model: BASE_MODEL_ID },
    });
    expect(result.status).toBe('completed');
    // ETAP 4 (2026-12-22): weryfikatorem jest głowa kolektywu
    // przez adapter egress (decyzja właściciela 12:27: głowa
    // prowadzi verify). ZMIANA GŁOWY 0.53.0 (decyzja 20:30):
    // głową verify jest gpt-oss-120b na Groq, więc to on
    // weryfikuje producenta Workers AI (Qwen) — inna rodzina
    // na innej trasie, sens testu bez zmian. Gdy producentem
    // jest sama głowa, sędzią zostaje Nemotron (dowód:
    // test/mission-egress.test.ts, krok verify).
    expect(result.model).toBe('openai/gpt-oss-120b');
    expect(result.route?.serving_key).toBe('gpt-oss-120b@groq');
  });
});

describe('Zapora danych przed treningiem (właściciel 2026-12-16)', () => {
  it('every provider carries a verified training policy; unknown is not no_train', () => {
    expect(PROVIDER_TRAINING_POLICY['workers-ai']).toBe('no_train');
    expect(PROVIDER_TRAINING_POLICY['groq']).toBe('no_train');
    expect(PROVIDER_TRAINING_POLICY['nvidia']).toBe('may_train');
    expect(PROVIDER_TRAINING_POLICY['openrouter']).toBe('unknown');
    for (const entry of MODEL_COLLECTIVE) {
      expect(trainingPolicyOf(entry)).toBe(PROVIDER_TRAINING_POLICY[entry.provider]);
    }
    const status = modelCollectiveStatus(testEnv);
    for (const e of status.entries) {
      expect(e.training_policy).toBe(PROVIDER_TRAINING_POLICY[e.provider as keyof typeof PROVIDER_TRAINING_POLICY]);
    }
  });

  it('people data never serves on a may_train or unknown route, even when configured', async () => {
    const plan = await planModelRoute(db, testEnv, {
      organizationId: 'org-firewall',
      taskType: 'chat_quality',
      dataClass: 'people',
    });
    for (const c of plan.candidates) {
      if (c.provider === 'nvidia' || c.provider === 'openrouter' || c.provider === 'gemini') {
        expect(c.firewall_blocked).toBe(true);
        expect(c.reasons.some((r) => r.startsWith('data_firewall'))).toBe(true);
      } else {
        expect(c.firewall_blocked).toBe(false);
      }
    }
    const serving = plan.candidates.find((c) => c.key === plan.serving_key);
    expect(serving).toBeDefined();
    expect(serving!.training_policy).toBe('no_train');
    expect(plan.degradation_reasons.some((r) => r.startsWith('data_firewall'))).toBe(true);
  });

  it('public data may carry the may_train route in the plan, with the firewall note on the candidate', async () => {
    const plan = await planModelRoute(db, testEnv, {
      organizationId: 'org-firewall',
      taskType: 'chat_quality',
      dataClass: 'public',
    });
    const nemotron = plan.candidates.find((c) => c.key === 'nemotron-3-ultra@nvidia');
    expect(nemotron).toBeDefined();
    expect(nemotron!.firewall_blocked).toBe(false);
    expect(nemotron!.training_policy).toBe('may_train');
    expect(nemotron!.reasons.some((r) => r.startsWith('data_firewall'))).toBe(true);
    // ETAP 4 (2026-12-22): chat_quality prowadziła głowa
    // kolektywu na trasie may_train i to ona obsługiwała plan.
    // ZMIANA GŁOWY 0.53.0 (decyzja właściciela 20:30): głową
    // chat_quality jest gpt-oss-120b@groq (no_train), więc to
    // ona obsługuje plan, a trasa may_train zostaje w planie
    // jako dopuszczony kandydat z notą zapory — punkt testu
    // (may_train dopuszczony przy danych publicznych, nigdy
    // po cichu) bez zmian.
    expect(plan.serving_key).toBe('gpt-oss-120b@groq');
  });

  it('confidential data is blocked exactly like people data', async () => {
    const plan = await planModelRoute(db, testEnv, {
      organizationId: 'org-firewall',
      taskType: 'mission',
      dataClass: 'confidential',
    });
    const serving = plan.candidates.find((c) => c.key === plan.serving_key);
    expect(serving).toBeDefined();
    expect(serving!.training_policy).toBe('no_train');
  });
});

describe('Przyrost HF — polskie modele z Hugging Face (właściciel 2026-12-18)', () => {
  const HF_KEYS = [
    'bielik-11b-v3.0@huggingface',
    'bielik-4.5b-v3.0@huggingface',
    'pllum-12b-chat@huggingface',
    'pllum-4b-chat@huggingface',
    'mmlw-retrieval-roberta-large@huggingface',
    'mmlw-retrieval-e5-large@huggingface',
    'polish-reranker-bge-v2@huggingface',
    'bielik-guard-0.1b@huggingface',
  ];
  const hfEntry = (key: string) => {
    const e = MODEL_COLLECTIVE.find((m) => m.key === key);
    if (!e) throw new Error(`brak wpisu ${key}`);
    return e;
  };

  it('polskie modele są w rejestrze jako darmowa rezerwa biblioteczna HF z właściwymi rolami i licencjami', () => {
    for (const key of HF_KEYS) {
      const e = hfEntry(key);
      expect(e.provider).toBe('huggingface');
      expect(e.access).toBe('free');
      expect(e.reserve).toBe(true);
      expect(e.requiresSecret).toBe('HF_TOKEN');
      expect(e.disabledReason).toBeUndefined();
    }
    expect(hfEntry('bielik-11b-v3.0@huggingface').license).toBe('Apache 2.0');
    expect(hfEntry('bielik-11b-v3.0@huggingface').roles).toContain('mission');
    expect(hfEntry('pllum-12b-chat@huggingface').license).toBe('Apache 2.0');
    expect(hfEntry('mmlw-retrieval-e5-large@huggingface').roles).toContain('embed');
    expect(hfEntry('polish-reranker-bge-v2@huggingface').license).toBe('Gemma Terms');
    expect(hfEntry('bielik-guard-0.1b@huggingface').roles).toContain('safety');
  });

  it('bez HF_TOKEN wpisy HF są unconfigured; z tokenem tylko unverified_live — żaden nie jest aktywną trasą z automatu', () => {
    const bare = {} as Env;
    const withToken = { HF_TOKEN: 'present' } as unknown as Env;
    for (const key of HF_KEYS) {
      const e = hfEntry(key);
      expect(entryConfigured(bare, e)).toBe(false);
      expect(entryStatus(bare, e)).toBe('unconfigured');
      expect(entryConfigured(withToken, e)).toBe(true);
      expect(entryStatus(withToken, e)).toBe('unverified_live');
    }
  });

  it('zapora: żaden wpis HF nie niesie danych klientów ani osób (polityka unknown), dane publiczne przechodzą', () => {
    expect(PROVIDER_TRAINING_POLICY.huggingface).toBe('unknown');
    for (const key of HF_KEYS) {
      const e = hfEntry(key);
      expect(trainingPolicyOf(e)).toBe('unknown');
      expect(firewallBlocks(e, 'confidential')).toBe(true);
      expect(firewallBlocks(e, 'people')).toBe(true);
      expect(firewallBlocks(e, 'public')).toBe(false);
    }
  });

  it('model nieosiągalny darmową trasą nie wchodzi jako aktywny: Bielik nie jest trasą :free OpenRouter ani głową żadnej tabeli ról', () => {
    // Weryfikacja 2026-12-18: Bielik na OpenRouter to wyłącznie
    // trasy PŁATNE (brak :free) — rejestr nie może go mieć jako
    // darmowej trasy wykonawczej.
    for (const e of MODEL_COLLECTIVE) {
      if (e.provider === 'openrouter') expect(e.model.toLowerCase()).not.toContain('bielik');
      if (e.provider === 'openrouter') expect(e.model.toLowerCase()).not.toContain('pllum');
    }
    // Modele czatowe HF nie figurują w ŻADNEJ tabeli ról
    // (rezerwa biblioteczna); embeddingi i strażnik stoją
    // wyłącznie na OGONACH swoich tabel.
    for (const list of Object.values(ROLE_TABLE)) {
      expect(list).not.toContain('bielik-11b-v3.0@huggingface');
      expect(list).not.toContain('bielik-4.5b-v3.0@huggingface');
      expect(list).not.toContain('pllum-12b-chat@huggingface');
      expect(list).not.toContain('pllum-4b-chat@huggingface');
    }
    // Ogon embed od 0.47.0 zamyka zweryfikowana rezerwa Alibaby
    // (qwen3.7-text-embedding) za biblioteką HF.
    expect(ROLE_TABLE.embed.slice(-4)).toEqual([
      'mmlw-retrieval-roberta-large@huggingface',
      'mmlw-retrieval-e5-large@huggingface',
      'polish-reranker-bge-v2@huggingface',
      'qwen3.7-text-embedding@qwen',
    ]);
    expect(ROLE_TABLE.safety[ROLE_TABLE.safety.length - 1]).toBe('bielik-guard-0.1b@huggingface');
  });

  it('plan embed dla danych osób: kandydaci HF zablokowani zaporą, serwuje trasa no_train', async () => {
    const plan = await planModelRoute(db, testEnv, { organizationId: 'org-hf-fw', taskType: 'embed', dataClass: 'people' });
    const hfCandidates = plan.candidates.filter((c) => c.key.endsWith('@huggingface'));
    expect(hfCandidates.length).toBeGreaterThan(0);
    for (const c of hfCandidates) {
      expect(c.firewall_blocked).toBe(true);
      expect(plan.serving_key).not.toBe(c.key);
    }
    const serving = plan.candidates.find((c) => c.key === plan.serving_key);
    expect(serving).toBeDefined();
    expect(serving!.training_policy).toBe('no_train');
  });
});

describe('Skan katalogów 2026-12-18 — nowe darmowe modele (0.39.0-skan-modeli)', () => {
  const entry = (key: string) => {
    const e = MODEL_COLLECTIVE.find((m) => m.key === key);
    if (!e) throw new Error(`brak wpisu ${key}`);
    return e;
  };
  const aiEnv = { AI: {} } as unknown as Env;

  it('Workers AI: nowe wpisy platformy są darmową rezerwą bez klucza, skonfigurowaną z definicji platformy', () => {
    for (const key of [
      'glm-4.7-flash@workers-ai',
      'gemma-4-26b-a4b@workers-ai',
      'mistral-small-3.1@workers-ai',
      'eurollm-9b@workers-ai',
      'bge-m3@workers-ai',
      'whisper-large-v3-turbo@workers-ai',
    ]) {
      const e = entry(key);
      expect(e.provider, key).toBe('workers-ai');
      expect(e.access, key).toBe('free');
      expect(e.reserve, key).toBe(true);
      expect(e.requiresSecret, key).toBeNull();
      expect(entryConfigured(aiEnv, e), key).toBe(true);
      expect(entryStatus(aiEnv, e), key).toBe('unverified_live');
      expect(entryStatus({} as Env, e), key).toBe('unconfigured');
      // Platforma to no_train: wpisy niosą każdą klasę danych.
      expect(firewallBlocks(e, 'people'), key).toBe(false);
    }
    expect(entry('glm-4.7-flash@workers-ai').license).toBe('MIT');
    expect(entry('glm-4.7-flash@workers-ai').contextTokens).toBe(131_072);
    expect(entry('gemma-4-26b-a4b@workers-ai').license).toBe('Gemma Terms');
    expect(entry('mistral-small-3.1@workers-ai').license).toBe('Apache 2.0');
    expect(entry('eurollm-9b@workers-ai').license).toBe('Apache 2.0');
    expect(entry('bge-m3@workers-ai').license).toBe('MIT');
    expect(entry('bge-m3@workers-ai').roles).toContain('embed');
    expect(entry('whisper-large-v3-turbo@workers-ai').roles).toContain('speech_to_text');
    // Nowe rodziny wag rozwiązują się z rejestru i z fallbacku id.
    expect(familyOfModel('workers-ai', '@cf/baai/bge-m3')).toBe('bge');
    expect(familyOfModel('workers-ai', '@cf/utter-project/eurollm-9b-it')).toBe('eurollm');
    expect(familyOfModel('workers-ai', '@cf/mistralai/mistral-small-3.1-24b-instruct')).toBe('mistral');
  });

  it('Workers AI: ogony tabel — szybkie platformowe przed ostatnią deską czatu, BGE-M3 drugi w embed, Whisper Turbo zamyka STT', () => {
    const fast = ROLE_TABLE.chat_fast;
    expect(fast[fast.length - 1]).toBe('gemma-4-31b@openrouter');
    expect(fast.indexOf('glm-4.7-flash@workers-ai')).toBeGreaterThan(fast.indexOf('gpt-oss-120b@workers-ai'));
    expect(fast.indexOf('gemma-4-26b-a4b@workers-ai')).toBeLessThan(fast.length - 1);
    expect(ROLE_TABLE.embed[1]).toBe('bge-m3@workers-ai');
    // Ogon embed od 0.47.0 zamyka zweryfikowana rezerwa Alibaby
    // (qwen3.7-text-embedding) za biblioteką HF.
    expect(ROLE_TABLE.embed.slice(-4)).toEqual([
      'mmlw-retrieval-roberta-large@huggingface',
      'mmlw-retrieval-e5-large@huggingface',
      'polish-reranker-bge-v2@huggingface',
      'qwen3.7-text-embedding@qwen',
    ]);
    const stt = ROLE_TABLE.speech_to_text;
    // Whisper Turbo zamykał tabelę do przyrostu Qwen 2026-12-21;
    // potem ogon przejęły rezerwy DashScope — Qwen3-ASR-Flash
    // (0.44.0) i fun-asr-flash (0.47.0) — więc Whisper Turbo
    // platformy stoi dziś na trzeciej pozycji od końca (blok
    // „Dostawca Qwen" niżej przypina nowy koniec tabeli).
    expect(stt[stt.length - 3]).toBe('whisper-large-v3-turbo@workers-ai');
  });

  it('GLM-5.3 na Workers AI stoi WYŁĄCZONY jako płatny (require_workers_paid + cennik per-token), z powodem i poza tabelami', () => {
    const e = entry('glm-5.3@workers-ai');
    expect(e.access).toBe('paid');
    expect(e.disabledReason).toBeTruthy();
    expect(entryConfigured(aiEnv, e)).toBe(false);
    expect(entryConfigured(testEnv, e)).toBe(false);
    expect(entryStatus(aiEnv, e)).toBe('disabled');
    for (const list of Object.values(ROLE_TABLE)) expect(list).not.toContain(e.key);
  });

  it('OpenRouter po rotacji: następcy :free — Gemma i GLM aktywni w tabelach czatu od 0.40.0, Nemotron zostaje rezerwą tabel ról', () => {
    for (const key of ['glm-5.3@openrouter', 'nemotron-3-ultra@openrouter', 'gemma-4-31b@openrouter']) {
      const e = entry(key);
      expect(e.provider, key).toBe('openrouter');
      expect(e.access, key).toBe('free');
      expect(e.model.endsWith(':free'), key).toBe(true);
      expect(e.requiresSecret, key).toBe('OPENROUTER_API_KEY');
      expect(entryStatus({} as Env, e), key).toBe('unconfigured');
      // Polityka unknown: zapora trzyma trasę z dala od danych
      // klientów i osób, dane publiczne przechodzą.
      expect(firewallBlocks(e, 'confidential'), key).toBe(true);
      expect(firewallBlocks(e, 'people'), key).toBe(true);
      expect(firewallBlocks(e, 'public'), key).toBe(false);
    }
    // 0.40.0: sekret stoi na Workerze (paczka kluczy), więc dwie
    // trasy czatu wyszły z rezerwy do tabel; Nemotron czeka na
    // bench jako rezerwa tabel ról (kanał zapasowy w egress).
    expect(entry('gemma-4-31b@openrouter').reserve).toBeUndefined();
    expect(entry('glm-5.3@openrouter').reserve).toBeUndefined();
    expect(entry('nemotron-3-ultra@openrouter').reserve).toBe(true);
    expect(ROLE_TABLE.chat_fast).toContain('gemma-4-31b@openrouter');
    expect(ROLE_TABLE.chat_quality).toContain('glm-5.3@openrouter');
    for (const list of Object.values(ROLE_TABLE)) expect(list).not.toContain('nemotron-3-ultra@openrouter');
    expect(entry('glm-5.3@openrouter').roles).toContain('verify');
    expect(entry('glm-5.3@openrouter').roles).toContain('chat_quality');
    expect(entry('glm-5.3@openrouter').contextTokens).toBe(1_048_576);
    expect(entry('nemotron-3-ultra@openrouter').family).toBe('nemotron');
    expect(entry('gemma-4-31b@openrouter').license).toBe('Gemma Terms');
  });

  it('przywrócenie 0.49.0: wpisy Gemini wracają jako aktywne trasy w trybie ciemnym — unconfigured bez sekretu, unverified_live z sekretem', () => {
    // Zastępuje test democji 0.48.0: warunek przywrócenia
    // (żywy dowód odpowiedzi) został spełniony 2026-12-22 —
    // klucz AI Studio właściciela odpowiedział przez
    // konektor custom.google-gemini (lista modeli 200, próba
    // generateContent 200). Wpisy są 'free' z datą żywego
    // dowodu; bez GEMINI_API_KEY na Workerze stoją
    // unconfigured (jak NVIDIA), z sekretem — unverified_live
    // do pierwszego żywego wywołania z poziomu Workera.
    const e = entry('gemini-2.5-flash@gemini');
    expect(e.requiresSecret).toBe('GEMINI_API_KEY');
    expect(e.access).toBe('free');
    expect(e.disabledReason).toBeUndefined();
    expect(e.liveVerifiedAt).toBe('2026-12-22');
    expect(e.roles).toContain('vision');
    expect(entryConfigured({} as Env, e)).toBe(false);
    expect(entryStatus({} as Env, e)).toBe('unconfigured');
    expect(entryStatus({ GEMINI_API_KEY: 'present' } as Env, e)).toBe('unverified_live');
    // Cała przywrócona rodzina: te same reguły, każdy wpis
    // z żywym dowodem z 2026-12-22 i bez powodu wyłączenia.
    for (const key of [
      'gemini-2.5-flash-lite@gemini',
      'gemini-2.5-pro@gemini',
      'gemini-flash-latest@gemini',
      'gemini-flash-lite-latest@gemini',
      'gemini-2.5-flash-image@gemini',
      'gemma-4-26b-a4b-it@gemini',
      'gemma-4-31b-it@gemini',
    ]) {
      const x = entry(key);
      expect(x.provider, key).toBe('gemini');
      expect(x.access, key).toBe('free');
      expect(x.disabledReason, key).toBeUndefined();
      expect(x.liveVerifiedAt, key).toBe('2026-12-22');
      expect(entryStatus({} as Env, x), key).toBe('unconfigured');
      expect(entryStatus({ GEMINI_API_KEY: 'present' } as Env, x), key).toBe('unverified_live');
    }
    // Rezerwa jest rezerwą: tylko model główny slotu i model
    // lekki mają poprowadzoną trasę; reszta rodziny stoi
    // z flagą reserve poza tabelami ról.
    expect(entry('gemini-2.5-flash@gemini').reserve).toBeUndefined();
    expect(entry('gemini-2.5-flash-lite@gemini').reserve).toBeUndefined();
    for (const key of ['gemini-2.5-pro@gemini', 'gemini-flash-latest@gemini', 'gemini-flash-lite-latest@gemini', 'gemini-2.5-flash-image@gemini', 'gemma-4-26b-a4b-it@gemini', 'gemma-4-31b-it@gemini']) {
      expect(entry(key).reserve, key).toBe(true);
    }
    // Dawne wpisy democji wychodzą z rejestru (historia
    // w gicie i docs/MODEL_COLLECTIVE.md): głowa Hydrogen
    // NIE wraca — głową zostaje Nemotron 3 Ultra.
    for (const key of ['gemini-4-hydrogen@gemini', 'gemini-3.8-flash@gemini', 'gemini-3.6-flash@gemini', 'gemini-3.5-flash-lite@gemini']) {
      expect(collectiveEntry(key), key).toBeNull();
    }
    // Doprecyzowanie właściciela 2026-12-22 13:09 („Tylko
    // ustaw z głową agentów"): ŻADEN wpis Gemini nie nosi
    // roli głowy/sędziowskiej — także w metadanych, nie
    // tylko w tabelach. Gemini pracuje wyłącznie wykonawczo
    // (wizja, szybki czat, generowanie obrazu) pod głową
    // Nemotrona 3 Ultra.
    const HEAD_ROLES = ['verify', 'forecast', 'mission', 'chat_quality', 'code', 'agent_tools', 'agent_long'];
    for (const x of MODEL_COLLECTIVE.filter((m) => m.provider === 'gemini')) {
      for (const role of x.roles) expect(HEAD_ROLES, `${x.key}:${role}`).not.toContain(role);
    }
  });

  it('Gemini 2.5 Flash-Lite: lekki model slotu po przywróceniu 0.49.0, polityka may_train jak cała rodzina', () => {
    const e = entry('gemini-2.5-flash-lite@gemini');
    expect(e.provider).toBe('gemini');
    expect(e.access).toBe('free');
    expect(e.roles).toContain('chat_fast');
    expect(trainingPolicyOf(e)).toBe('may_train');
    expect(firewallBlocks(e, 'confidential')).toBe(true);
    expect(firewallBlocks(e, 'people')).toBe(true);
    expect(entryStatus({} as Env, e)).toBe('unconfigured');
  });

  it('HF: nowsze wydania Apache 2.0 (Bielik v3.2, PLLuM 2512, Guard 0.5B) jako rezerwa biblioteczna poza tabelami ról', () => {
    for (const key of ['bielik-11b-v3.2@huggingface', 'pllum-12b-chat-2512@huggingface', 'bielik-guard-0.5b@huggingface']) {
      const e = entry(key);
      expect(e.provider, key).toBe('huggingface');
      expect(e.access, key).toBe('free');
      expect(e.reserve, key).toBe(true);
      expect(e.license, key).toBe('Apache 2.0');
      expect(e.requiresSecret, key).toBe('HF_TOKEN');
      expect(entryStatus({} as Env, e), key).toBe('unconfigured');
      expect(firewallBlocks(e, 'people'), key).toBe(true);
      for (const list of Object.values(ROLE_TABLE)) expect(list, key).not.toContain(key);
    }
    expect(entry('bielik-11b-v3.2@huggingface').model).toBe('speakleash/Bielik-11B-v3.2-Instruct');
    expect(entry('pllum-12b-chat-2512@huggingface').model).toBe('CYFRAGOVPL/PLLuM-12B-chat-2512');
    expect(entry('bielik-guard-0.5b@huggingface').roles).toContain('safety');
    // Ogon safety bez zmian: ostatnim strażnikiem zostaje 0.1B.
    expect(ROLE_TABLE.safety[ROLE_TABLE.safety.length - 1]).toBe('bielik-guard-0.1b@huggingface');
  });
});

describe('Korekta kap Groq po cięciu free tieru 14.12.2026 (AI-WYCZERPANIE §2.1)', () => {
  it('modele czatowe Groq mają 100 zapytań/dobę i 200k tokenów/dobę na model', () => {
    for (const model of ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']) {
      const entry = poolEntry('groq', model, 'free');
      expect(entry, model).not.toBeNull();
      expect(entry?.dailyRequests, model).toBe(100);
      expect(entry?.dailyTokens, model).toBe(200_000);
    }
  });
});

describe('Dostawca Qwen — Alibaba Model Studio / DashScope (przyrost 2026-12-21, korekta 0.47.0)', () => {
  const qwenEntry = (key: string) => MODEL_COLLECTIVE.find((e) => e.key === key)!;

  it('ASR z polskim z 0.44.0 zostaje rezerwą na jednym sekrecie DASHSCOPE_API_KEY', () => {
    // ASR: rezerwa z rolą speech_to_text — adapter wykonawczy
    // DashScope to osobny przyrost, wpis niczego nie udaje.
    const asr = qwenEntry('qwen3-asr-flash@qwen');
    expect(asr.provider).toBe('qwen');
    expect(asr.model).toBe('qwen3-asr-flash');
    expect(asr.requiresSecret).toBe('DASHSCOPE_API_KEY');
    expect(asr.roles).toEqual(['speech_to_text']);
    expect(asr.reserve).toBe(true);
  });

  it('polityka treningu Model Studio to no_train — zapora przepuszcza Qwen także dla klas poufnych', () => {
    expect(PROVIDER_TRAINING_POLICY.qwen).toBe('no_train');
    expect(trainingPolicyOf(qwenEntry('qwen3.7-text-embedding@qwen'))).toBe('no_train');
    expect(firewallBlocks(qwenEntry('qwen3.7-text-embedding@qwen'), 'confidential')).toBe(false);
    expect(firewallBlocks(qwenEntry('qwen3.7-text-embedding@qwen'), 'people')).toBe(false);
  });

  it('bez DASHSCOPE_API_KEY zweryfikowane wpisy są unconfigured; z sekretem tylko unverified_live', () => {
    const bare = {} as Env;
    const withKey = { DASHSCOPE_API_KEY: 'present-but-must-not-matter' } as unknown as Env;
    for (const key of ['qwen3.7-text-embedding@qwen', 'qwen3-asr-flash@qwen']) {
      expect(entryStatus(bare, qwenEntry(key)), key).toBe('unconfigured');
      expect(entryStatus(withKey, qwenEntry(key)), key).toBe('unverified_live');
    }
    const status = modelCollectiveStatus(withKey);
    expect(status.entries.find((x) => x.key === 'qwen3.7-text-embedding@qwen')!.training_policy).toBe('no_train');
    expect(status.entries.find((x) => x.key === 'qwen3.7-text-embedding@qwen')!.status).toBe('unverified_live');
  });
});

describe('Alibaba 0.47.0 — tylko zweryfikowane darmowe modele (decyzja właściciela 2026-12-22)', () => {
  const qwenEntry = (key: string) => MODEL_COLLECTIVE.find((e) => e.key === key)!;
  const VERIFIED: [string, string, string, string][] = [
    // [klucz wpisu, model, rodzina, rola]
    ['qwen3.7-text-embedding@qwen', 'qwen3.7-text-embedding', 'qwen3', 'embed'],
    ['wan2.7-image-pro@qwen', 'wan2.7-image-pro', 'wan', 'image_generation'],
    ['wan2.7-image@qwen', 'wan2.7-image', 'wan', 'image_generation'],
    ['qwen-audio-3.1-tts-next@qwen', 'qwen-audio-3.1-tts-next', 'qwen-audio', 'text_to_speech'],
    ['fun-asr-flash-2026-06-15@qwen', 'fun-asr-flash-2026-06-15', 'qwen-asr', 'speech_to_text'],
    ['qwen-audio-3.1-realtime-plus@qwen', 'qwen-audio-3.1-realtime-plus', 'qwen-audio', 'realtime_voice'],
  ];

  it('rejestruje dokładnie nazwane zweryfikowane modele z rolami, sekretem, no_train i datą weryfikacji', () => {
    for (const [key, model, family, role] of VERIFIED) {
      const e = qwenEntry(key);
      expect(e, key).toBeTruthy();
      expect(e.provider, key).toBe('qwen');
      expect(e.model, key).toBe(model);
      expect(e.family, key).toBe(family);
      expect(e.roles, key).toEqual([role]);
      expect(e.requiresSecret, key).toBe('DASHSCOPE_API_KEY');
      expect(e.access, key).toBe('free');
      expect(e.freeVerifiedAt, key).toBe('2026-12-22');
      expect(e.license, key).toBe('Alibaba Model Studio Terms');
      expect(trainingPolicyOf(e), key).toBe('no_train');
      // Wszystkie zweryfikowane wpisy to REZERWA wykonawcza:
      // forteca egress nie ma kształtu embeddings ani protokołu
      // DashScope multimodal — żaden wpis nie udaje trasy live.
      expect(e.reserve, key).toBe(true);
    }
    // Rodziny nowych wpisów rozwiązują się także z identyfikatora.
    expect(familyOfModel('qwen', 'wan2.7-image')).toBe('wan');
    expect(familyOfModel('qwen', 'qwen-audio-3.1-tts-next')).toBe('qwen-audio');
    expect(familyOfModel('qwen', 'fun-asr-flash-2026-06-15')).toBe('qwen-asr');
  });

  it('tabele ról: zweryfikowane wpisy stoją wyłącznie jako rezerwowe ogony / tabele rezerwowe', () => {
    expect(ROLE_TABLE.embed[ROLE_TABLE.embed.length - 1]).toBe('qwen3.7-text-embedding@qwen');
    expect(ROLE_TABLE.speech_to_text[ROLE_TABLE.speech_to_text.length - 1]).toBe('fun-asr-flash-2026-06-15@qwen');
    expect(ROLE_TABLE.speech_to_text[0]).toBe('whisper-large-v3-turbo@groq');
    expect(ROLE_TABLE.text_to_speech[ROLE_TABLE.text_to_speech.length - 1]).toBe('qwen-audio-3.1-tts-next@qwen');
    expect(ROLE_TABLE.image_generation).toEqual(['wan2.7-image-pro@qwen', 'wan2.7-image@qwen']);
    expect(ROLE_TABLE.realtime_voice).toEqual(['qwen-audio-3.1-realtime-plus@qwen']);
  });

  it('DEMOCJA: modele czatu Qwen są wyłączone (brak zweryfikowanej puli) i nie ma ich w żadnej aktywnej trasie', () => {
    const withKey = { DASHSCOPE_API_KEY: 'present-but-must-not-matter' } as unknown as Env;
    for (const key of ['qwen3.8-max@qwen', 'qwen3.8-flash@qwen']) {
      const e = qwenEntry(key);
      expect(e.access, key).toBe('paid');
      expect(e.disabledReason, key).toContain('Free Quota');
      expect(e.reserve, key).toBe(true);
      expect(e.freeVerifiedAt, key).toBeUndefined();
      // Wyłączenie jest konstrukcyjne: nawet z sekretem wpis
      // nigdy się nie konfiguruje i raportuje się disabled.
      expect(entryConfigured(withKey, e), key).toBe(false);
      expect(entryStatus(withKey, e), key).toBe('disabled');
      for (const list of Object.values(ROLE_TABLE)) expect(list, key).not.toContain(key);
    }
    // Płaszczyzna czatu: dostawcy 'qwen' nie ma w łańcuchu.
    // (Ostatnim slotem jest od 0.49.0 Gemini — przywrócone
    // ZA OpenRouter decyzją właściciela po żywym dowodzie
    // klucza; democji Qwen to nie rusza.)
    expect(CHAT_CHAIN).toEqual(['groq', 'nvidia', 'workers-ai', 'openrouter', 'gemini']);
    expect(CHAT_CHAIN[CHAT_CHAIN.length - 1]).toBe('gemini');
    expect(Object.keys(CHAT_MODELS)).not.toContain('qwen');
    expect(Object.keys(CHAT_LIGHT_MODELS)).not.toContain('qwen');
  });

  it('pula llm: zdemotowane modele czatu bez wpisów, rezerwy zweryfikowane bez kapów udających zużycie', () => {
    for (const model of ['qwen3.8-max', 'qwen3.8-flash']) {
      expect(poolEntry('qwen', model), model).toBeNull();
    }
    for (const [, model] of VERIFIED) {
      expect(poolEntry('qwen', model), model).toBeNull();
    }
  });

  it('forteca egress: destynacji czatu DashScope nie ma — niezweryfikowana trasa jest odrzucana konstrukcyjnie', () => {
    expect(QWEN_CHAT_MODELS).toEqual([]);
    const dest = resolveChatDestination({ DASHSCOPE_API_KEY: 'present-but-must-not-matter' } as unknown as Env, 'qwen');
    expect(dest).toBeNull();
  });
});

describe('Czysty kolektyw 0.48.0 + przywrócenie Gemini 0.49.0 (decyzje właściciela 2026-12-22)', () => {
  it('łańcuch czatu: groq → nvidia → workers-ai → openrouter → gemini; slotu mistral nie ma nigdzie w płaszczyźnie czatu', () => {
    // 0.48.0 zdjął Mistrala (martwy billing) i Gemini (zero
    // żywych odpowiedzi). 0.49.0 tego samego dnia przywraca
    // Gemini po żywym dowodzie klucza AI Studio — ale tylko
    // na KONIEC łańcucha, za OpenRouter, i jako trasę wizji.
    // Mistral zostaje zdemotowany bez zmian.
    expect(CHAT_CHAIN).toEqual(['groq', 'nvidia', 'workers-ai', 'openrouter', 'gemini']);
    expect(CHAT_CHAIN[CHAT_CHAIN.length - 1]).toBe('gemini');
    expect(Object.keys(CHAT_MODELS)).not.toContain('mistral');
    expect(Object.keys(CHAT_MODELS)).toContain('gemini');
    expect(Object.keys(CHAT_LIGHT_MODELS)).not.toContain('mistral');
    expect(CHAT_LIGHT_MODELS.gemini).toBe('gemini-2.5-flash-lite');
    expect(CHAT_MODELS.gemini).toBe('gemini-2.5-flash');
    expect(CHAT_MODELS.nvidia).toBe('nvidia/nemotron-3-ultra-550b-a55b');
    expect(CHAT_MODELS.openrouter).toBe('z-ai/glm-5.3:free');
  });

  it('forteca egress: mistral bez destynacji i z pustą listą; gemini z destynacją Gemini API i listą z żywego katalogu klucza', () => {
    expect(MISTRAL_CHAT_MODELS).toEqual([]);
    expect(resolveChatDestination({} as Env, 'mistral')).toBeNull();
    // Gemini po przywróceniu 0.49.0: destynacja istnieje,
    // sekret nazywa się GEMINI_API_KEY, a lista modeli to
    // identyfikatory zweryfikowane na żywo 2026-12-22
    // (konektor custom.google-gemini) — w tym model główny
    // slotu, model lekki i model wizji (ten sam wpis).
    expect(GEMINI_CHAT_MODELS).toContain('gemini-2.5-flash');
    expect(GEMINI_CHAT_MODELS).toContain('gemini-2.5-flash-lite');
    expect(GEMINI_CHAT_MODELS).toContain('gemini-2.5-pro');
    const dest = resolveChatDestination({} as Env, 'gemini');
    expect(dest).not.toBeNull();
    expect(dest!.credential).toBe('GEMINI_API_KEY');
    expect(dest!.baseUrl).toBe('https://generativelanguage.googleapis.com');
    expect(dest!.models).toBe(GEMINI_CHAT_MODELS);
    // Pozostali dostawcy łańcucha destynacje mają bez zmian.
    expect(resolveChatDestination({} as Env, 'groq')).not.toBeNull();
    expect(resolveChatDestination({} as Env, 'nvidia')).not.toBeNull();
    expect(resolveChatDestination({} as Env, 'openrouter')).not.toBeNull();
  });

  it('pula llmOptimizer: brak wpisów mistral/gemini (wolnych i płatnej instancji) — przywrócenie 0.49.0 puli NIE dotyka', () => {
    expect(poolEntry('mistral', 'mistral-small-latest')).toBeNull();
    expect(poolEntry('mistral', 'mistral-large-latest')).toBeNull();
    expect(poolEntry('gemini', 'gemini-4-hydrogen')).toBeNull();
    expect(poolEntry('gemini', 'gemini-3.8-flash')).toBeNull();
    expect(poolEntry('gemini', 'gemini-3.6-flash')).toBeNull();
    expect(poolEntry('gemini', 'gemini-3.6-flash', 'paid')).toBeNull();
  });

  it('żadna aktywna tabela ról nie prowadzi wpisu @gemini; głową forecast/agent_long jest Nemotron, a verify od 0.53.0 gpt-oss-120b', () => {
    for (const [name, list] of Object.entries(ROLE_TABLE)) {
      for (const key of list) expect(key.endsWith('@gemini'), `${name}:${key}`).toBe(false);
    }
    // 0.53.0 (decyzja właściciela 2026-12-22 20:30): verify
    // prowadzi nowa głowa czatu; forecast i agent_long bez
    // zmian przy Nemotronie.
    expect(ROLE_TABLE.verify[0]).toBe('gpt-oss-120b@groq');
    expect(ROLE_TABLE.forecast[0]).toBe('nemotron-3-ultra@nvidia');
    expect(ROLE_TABLE.agent_long[0]).toBe('nemotron-3-ultra@nvidia');
  });
});
