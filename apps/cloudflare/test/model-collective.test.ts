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
  listModelForecasts,
  modelCalibrationCapital,
  modelCollectiveStatus,
  planModelRoute,
  recordModelForecast,
  settleModelForecast,
  type CollectiveModelEntry,
} from '../src/model-collective.js';
import { recordModelFailure } from '../src/learning.js';
import { WORKERS_AI_MODELS, runModelStep, type ModelEnv } from '../src/models.js';
import { WORKERS_AI_CHAT_MODEL } from '../src/core-models.js';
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
      expect(['Apache 2.0', 'MIT', 'Modified MIT']).toContain(e.license);
      expect(e.model.toLowerCase()).not.toContain('llama');
    }
    for (const keys of Object.values(ROLE_TABLE)) {
      for (const key of keys) expect(collectiveEntry(key)).not.toBeNull();
    }
  });

  it('the mission ladder and the chat plane share the one foundation model', () => {
    expect(WORKERS_AI_MODELS.worker.id).toBe(BASE_MODEL_ID);
    expect(WORKERS_AI_CHAT_MODEL).toBe(BASE_MODEL_ID);
    expect(WORKERS_AI_MODELS.supervisor.id).toBe('@cf/qwen/qwq-32b');
    expect(WORKERS_AI_MODELS.coordinator.id).toBe('@cf/openai/gpt-oss-120b');
  });
});

describe('CF-26 free-only rule (właściciel 2026-12-16)', () => {
  it('every registry entry is a free route and carries no disabled reason', () => {
    for (const e of MODEL_COLLECTIVE) {
      expect(e.access, e.key).toBe('free');
      expect(e.disabledReason, e.key).toBeUndefined();
      // OpenRouter routes stay :free by id — the egress fortress
      // refuses paid ids, and the registry must never name one.
      if (e.provider === 'openrouter') expect(e.model.endsWith(':free'), e.key).toBe(true);
    }
    const status = modelCollectiveStatus(testEnv);
    for (const e of status.entries) {
      expect(e.access, e.key).toBe('free');
      expect(e.disabled_reason, e.key).toBeNull();
      expect(e.status, e.key).not.toBe('disabled');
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
    expect(plan.candidates.map((c) => c.key)).toEqual([BASE_MODEL_KEY, 'qwq-32b@workers-ai', 'gpt-oss-120b@workers-ai']);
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
        model: '@cf/qwen/qwq-32b',
        tier: 'supervisor',
        errorClass: 'provider_error',
        errorMessage: 'provider exploded in the same way',
        domain: 'mission',
      });
    }
    const plan = await planModelRoute(db, testEnv, { organizationId: org, taskType: 'mission', plane: 'mission' });
    const qwq = plan.candidates.find((c) => c.key === 'qwq-32b@workers-ai')!;
    expect(qwq.demoted_in_domain).toBe(true);
    expect(qwq.domain_failures).toBeGreaterThanOrEqual(2);
    expect(plan.candidates[plan.candidates.length - 1]!.key).toBe('qwq-32b@workers-ai');
    expect(plan.candidates.find((c) => c.key === BASE_MODEL_KEY)!.demoted_in_domain).toBe(false);
    // A domain-less failure demotes nobody: another domain's plan is clean.
    const other = await planModelRoute(db, testEnv, { organizationId: org, taskType: 'forecast', plane: 'mission' });
    expect(other.candidates.find((c) => c.key === 'qwq-32b@workers-ai')!.demoted_in_domain).toBe(false);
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
    expect(result.model).toBe('@cf/openai/gpt-oss-120b');
    expect(result.route?.serving_key).toBe('gpt-oss-120b@workers-ai');
  });
});
