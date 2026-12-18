import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE_MODEL_ID, planModelRoute } from '../src/model-collective.js';
import { WORKERS_AI_MODELS, runModelStep, tierBudget, type ModelEnv } from '../src/models.js';
import { countDeferredMissions } from '../src/quota-degradation.js';
import { createMissionRecord, loadSteps } from '../src/missions.js';
import { driveMissionInProcess } from '../src/executor.js';
import type { Env } from '../src/providers.js';

/**
 * KASKADA KWOTOWA (polecenie właściciela 2026-12-18 02:47):
 * wyczerpanie kwoty na JEDNEJ trasie nie wyłącza pracy — krok
 * misji próbuje kolejnych skonfigurowanych kandydatów planu w
 * tej samej misji, a dopiero wyczerpanie wszystkich kandydatów
 * odracza misję do resetu okna. Symulowane 429 (marker
 * RATELIMIT:<model> w adapterze testowym) i symulowane
 * wyczerpanie budżetu tieru (wiersze ai_budget_days) — bez
 * żadnego wywołania sieciowego i bez złotówki płatnych tras.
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
        continue;
      }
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-quota-cascade-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'quota-cascade-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'quota-cascade-test' },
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
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

const testModelEnv = { CF_TEST_MODE: '1' } as ModelEnv;
const envBase = (extra: Record<string, unknown> = {}): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    CF_TEST_MODE: '1',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    ...extra,
  }) as unknown as Env;

const WORKER_MODEL = WORKERS_AI_MODELS.worker.id;
const SUPERVISOR_MODEL = WORKERS_AI_MODELS.supervisor.id;
const COORDINATOR_MODEL = WORKERS_AI_MODELS.coordinator.id;

async function seedTierUsed(tier: string, used: number): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  await db
    .prepare(
      `INSERT INTO ai_budget_days (day, tier, reserved_neurons, used_neurons, updated_at) VALUES (?, ?, 0, ?, ?)
       ON CONFLICT (day, tier) DO UPDATE SET used_neurons = excluded.used_neurons, updated_at = excluded.updated_at`,
    )
    .bind(day, tier, used, new Date().toISOString())
    .run();
}

async function clearBudgets(): Promise<void> {
  await db.prepare('DELETE FROM ai_budget_days').run();
}

async function ledgerFor(missionId: string): Promise<{ model: string; provider: string; status: string; error_class: string | null }[]> {
  const { results } = await db
    .prepare('SELECT model, provider, status, error_class FROM model_calls WHERE mission_id = ? ORDER BY created_at, rowid')
    .bind(missionId)
    .all<{ model: string; provider: string; status: string; error_class: string | null }>();
  return results;
}

describe('kaskada kwotowa w kroku misji (runModelStep)', () => {
  it('429 na wybranym modelu: krok przechodzi na następnego kandydata planu w tej samej misji', async () => {
    const org = 'org-cascade-429';
    const result = await runModelStep(db, testModelEnv, {
      organizationId: org,
      missionId: 'cascade-mission-429',
      stepId: 'cascade-step-429',
      agentId: 'SEARCH',
      tier: 'worker',
      prompt: `zbadaj temat RATELIMIT:${WORKER_MODEL}`,
      dataClass: 'public',
      taskType: 'mission',
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(SUPERVISOR_MODEL);
    expect(result.route?.candidates_tried).toEqual([WORKER_MODEL, SUPERVISOR_MODEL]);
    expect(result.route?.degraded).toBe(true);
    expect(result.route?.degradation_reasons.some((r) => r.startsWith('quota_cascade:'))).toBe(true);
    // Ledger: najpierw uczciwa porażka klasy rate_limited na
    // podłodze, potem udane wywołanie kandydata — nic więcej.
    const calls = await ledgerFor('cascade-mission-429');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ model: WORKER_MODEL, status: 'error', error_class: 'rate_limited' });
    expect(calls[1]).toMatchObject({ model: SUPERVISOR_MODEL, status: 'ok' });
    // Kaskada nie wychodzi poza plan płaszczyzny misji ani na
    // płatną trasę: wszyscy kandydaci to skonfigurowane modele
    // planu (plane 'mission'), a płatnych zdarzeń nie ma wcale.
    const plan = await planModelRoute(db, envBase(), { organizationId: org, taskType: 'mission', plane: 'mission' });
    const planModels = new Set(plan.candidates.map((c) => c.model));
    for (const tried of result.route!.candidates_tried) expect(planModels.has(tried)).toBe(true);
    expect(calls.every((c) => c.provider === 'workers-ai')).toBe(true);
    const paid = await db
      .prepare("SELECT COUNT(*) AS n FROM llm_usage_events WHERE organization_id = ? AND billing_type = 'paid'")
      .bind(org)
      .first<{ n: number }>();
    expect(paid!.n).toBe(0);
  });

  it('wyczerpany budżet tieru workera: rezerwacja podąża za modelem kandydata i krok żyje', async () => {
    const org = 'org-cascade-budget';
    await seedTierUsed('worker', tierBudget(testModelEnv, 'worker'));
    try {
      const result = await runModelStep(db, testModelEnv, {
        organizationId: org,
        missionId: 'cascade-mission-budget',
        stepId: 'cascade-step-budget',
        agentId: 'SEARCH',
        tier: 'worker',
        prompt: 'zbadaj temat',
        dataClass: 'public',
        taskType: 'mission',
      });
      expect(result.status).toBe('completed');
      expect(result.model).toBe(SUPERVISOR_MODEL);
      expect(result.route?.candidates_tried).toEqual([WORKER_MODEL, SUPERVISOR_MODEL]);
      expect(result.route?.degradation_reasons.some((r) => r.startsWith('quota_cascade:'))).toBe(true);
      const calls = await ledgerFor('cascade-mission-budget');
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ model: WORKER_MODEL, status: 'blocked_budget' });
      expect(calls[1]).toMatchObject({ model: SUPERVISOR_MODEL, status: 'ok' });
    } finally {
      await clearBudgets();
    }
  });

  it('zwykły błąd dostawcy NIE uruchamia kaskady — granica mechanizmu jest kwotowa', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-cascade-plain-failure',
      missionId: 'cascade-mission-plain',
      stepId: 'cascade-step-plain',
      agentId: 'SEARCH',
      tier: 'worker',
      prompt: 'FAIL:provider zbadaj temat',
      dataClass: 'public',
      taskType: 'mission',
    });
    expect(result.status).toBe('failed');
    expect(result.route?.candidates_tried).toEqual([WORKER_MODEL]);
    const calls = await ledgerFor('cascade-mission-plain');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: WORKER_MODEL, status: 'error', error_class: 'provider_error' });
  });
});

describe('kaskada kwotowa — misja end-to-end', () => {
  it('wszystkie budżety puste: jedna uczciwa odmowa, misja odroczona (nie zgubiona) i wznowiona po resecie', async () => {
    const org = 'org-cascade-mission';
    const keyCtx = { keyId: 'cascade-key', organizationId: org, scopes: [] as string[], keyName: 'cascade-test' };
    // Najpierw poziom kroku: przy pustych budżetach wszystkich
    // tierów kaskada pomija kandydatów BEZ wywołań (sonda
    // headroom) — dokładnie jeden wiersz odmowy budżetowej.
    for (const tier of ['worker', 'supervisor', 'coordinator', 'reserve']) {
      await seedTierUsed(tier, tierBudget(testModelEnv, tier));
    }
    const stepResult = await runModelStep(db, testModelEnv, {
      organizationId: org,
      missionId: 'cascade-mission-dry',
      stepId: 'cascade-step-dry',
      agentId: 'SEARCH',
      tier: 'worker',
      prompt: 'zbadaj temat',
      dataClass: 'public',
      taskType: 'mission',
    });
    expect(stepResult.status).toBe('blocked');
    expect(stepResult.error).toContain('blocked_budget');
    expect(stepResult.route?.candidates_tried).toEqual([WORKER_MODEL]);
    expect(stepResult.route?.degradation_reasons.filter((r) => r.startsWith('quota_cascade_skip:'))).toHaveLength(2);
    const dryCalls = await ledgerFor('cascade-mission-dry');
    expect(dryCalls).toHaveLength(1);
    expect(dryCalls[0]).toMatchObject({ model: WORKER_MODEL, status: 'blocked_budget' });

    // Poziom misji: ta sama pogoda odracza misję do kolejki ze
    // znacznikiem resetu — bez porażki i bez utraty pracy.
    const env = envBase();
    const { mission } = await createMissionRecord(env, keyCtx, {
      templateDef: {
        intent: 'cascade-defer',
        steps: [
          {
            key: 'analyze',
            agent_id: 'DATA',
            kind: 'local',
            title: 'cascade analyze',
            requires_approval: false,
            input: { use_model: true },
            depends_on: [],
            retry: { max_attempts: 1, backoff_ms: 0 },
          },
        ],
      },
      goal: 'cascade deferral',
    });
    expect(await driveMissionInProcess(env, mission.id)).toBe('blocked');
    const parked = await db.prepare('SELECT status, error FROM missions WHERE id = ?').bind(mission.id).first<{ status: string; error: string }>();
    expect(parked!.status).toBe('queued');
    expect(parked!.error).toContain('deferred_quota_exhausted');
    expect(await countDeferredMissions(db, org)).toBe(1);
    const missionCalls = await ledgerFor(mission.id);
    expect(missionCalls).toHaveLength(1);
    expect(missionCalls[0]!.status).toBe('blocked_budget');

    // Reset okna (w teście: czysta tabela budżetów dnia) —
    // ponowny napęd kończy misję: odroczenie było odroczeniem,
    // nie zgubą.
    await clearBudgets();
    expect(await driveMissionInProcess(env, mission.id)).toBe('done');
    const steps = await loadSteps(db, mission.id);
    expect(steps[0]!.status).toBe('done');
    expect(await countDeferredMissions(db, org)).toBe(0);
    void COORDINATOR_MODEL;
    void BASE_MODEL_ID;
  }, 60_000);
});
