import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freeQuotaStatus, recordFreeQuotaUsage, FREE_QUOTA_LIMITS } from '../src/free-quota.js';
import { dailyFreeBudget } from '../src/free-budget.js';
import {
  countDeferredMissions,
  isQuotaDeferrableBlock,
  nextUtcMidnight,
  quotaExhaustion,
  recordQuotaExhaustionIncident,
} from '../src/quota-degradation.js';
import { createMissionRecord, loadSteps } from '../src/missions.js';
import { driveMissionInProcess } from '../src/executor.js';
import { runChatTurn } from '../src/core-models.js';
import type { Env } from '../src/providers.js';

/**
 * WORKFLOW WYCZERPANIA (rozszerzenie właściciela 2026-12-16
 * 07:18): simulated exhaustion of EVERY free option must degrade
 * down the ladder — Workers AI floor, then rules, missions to the
 * queue until the window reset, an incident record — and must
 * NEVER produce a paid call. Plus the daily-budget arithmetic and
 * the admin status fields the panel renders.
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-quota-degradation-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'quota-degradation-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'quota-degradation-test' },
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

const envBase = (extra: Record<string, unknown> = {}): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    CF_TEST_MODE: '1',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    ...extra,
  }) as unknown as Env;

const keyCtx = { keyId: 'quota-test-key', organizationId: 'org-quota', scopes: [] as string[], keyName: 'quota-test' };

function localStep(key: string, agentId: string, input: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key,
    agent_id: agentId,
    kind: 'local',
    title: `quota ${key}`,
    requires_approval: false,
    input,
    depends_on: [],
    retry: { max_attempts: 1, backoff_ms: 0 },
  };
}

describe('daily free budget (rachunek z kap strażnika)', () => {
  it('totals are the guard ceilings at every scenario; no measured data yet', async () => {
    const budget = await dailyFreeBudget(db, {} as Env);
    const byScenario = Object.fromEntries(budget.totals.map((t) => [t.scenario, t]));
    // Provider ceilings: groq 30 RPM -> 43 200; nvidia 40 RPM ->
    // 57 600; gemini 1000 RPD; openrouter 50 RPD; mistral 30 RPM
    // -> 43 200; qwen 60 RPM -> 86 400 (przyrost Qwen 2026-12-21;
    // sufit zapytaniowy strażnika — wiążącym limitem Qwen jest
    // pula tokenów grantu, liczona w puli llm, nie tutaj).
    // Sum without the floor: 231 450.
    expect(byScenario['mid']!.requests - 228).toBe(231_450);
    // Floor at mid (2000 in / 1000 out): (2000*5100 + 1000*33500)
    // / 1e6 = 43.7 neurons per request -> floor(10000/43.7) = 228.
    expect(byScenario['mid']!.requests).toBe(231_678);
    expect(byScenario['mid']!.tokens).toBe(231_678 * 3000);
    // Floor at low: 17.48 neurons -> 572; at high: 126 -> 79.
    expect(byScenario['low']!.requests).toBe(232_022);
    expect(byScenario['low']!.tokens).toBe(232_022 * 1200);
    expect(byScenario['high']!.requests).toBe(231_529);
    expect(byScenario['high']!.tokens).toBe(231_529 * 8000);
    // Nothing recorded yet in this DB: the report says so instead
    // of inventing an average.
    expect(budget.measured_avg_input_tokens_per_call).toBeNull();
    const gemini = budget.providers.find((p) => p.provider === 'gemini')!;
    expect(gemini.model_caps).toEqual([{ scope: 'gemini/gemini-4-hydrogen', rpd: 20, rpm: 5 }]);
    const floor = budget.providers.find((p) => p.provider === 'workers-ai')!;
    expect(floor.basis).toBe('neuron_pool');
  });
});

describe('admin quota status fields (panel: zostało / reset)', () => {
  it('remaining counts and the reset instant ride the status', async () => {
    const t0 = new Date('2026-12-16T10:00:00.000Z');
    for (let i = 0; i < 3; i++) await recordFreeQuotaUsage(db, 'groq', 100, new Date(t0.getTime() + i * 2000));
    const status = await freeQuotaStatus(db, new Date(t0.getTime() + 10_000));
    const groq = status.find((s) => s.provider === 'groq')!;
    expect(groq.calls_last_minute).toBe(3);
    expect(groq.remaining_minute).toBe(FREE_QUOTA_LIMITS['groq']!.rpm! - 3);
    expect(groq.remaining_day).toBeNull(); // no RPD cap on Groq
    expect(new Date(groq.resets_at).getTime()).toBeGreaterThan(t0.getTime());
    const gemini = status.find((s) => s.provider === 'gemini')!;
    expect(gemini.remaining_day).toBe(FREE_QUOTA_LIMITS['gemini']!.rpd);
  });
});

describe('exhaustion state + incident dedupe', () => {
  it('reads the cut-off scopes and opens ONE incident per org/day/provider set', async () => {
    const now = new Date();
    const in1h = new Date(now.getTime() + 3_600_000).toISOString();
    const in2h = new Date(now.getTime() + 7_200_000).toISOString();
    for (const [provider, until] of [['groq', in1h], ['openrouter', in2h]] as const) {
      await db
        .prepare(
          `INSERT INTO provider_quota_state (provider, last_call_at, blocked_until, block_reason, updated_at) VALUES (?, NULL, ?, 'quota_free_exhausted', ?)
           ON CONFLICT (provider) DO UPDATE SET blocked_until = excluded.blocked_until, block_reason = 'quota_free_exhausted', updated_at = excluded.updated_at`,
        )
        .bind(provider, until, now.toISOString())
        .run();
    }
    const state = await quotaExhaustion(db, now);
    expect(state.any_exhausted).toBe(true);
    expect(state.exhausted.map((e) => e.provider).sort()).toEqual(['groq', 'openrouter']);
    expect(state.next_reset_at).toBe(in1h);

    const first = await recordQuotaExhaustionIncident(db, { organizationId: 'org-quota', exhaustedProviders: ['groq', 'openrouter'], detectedVia: 'test' }, now);
    expect(first.created).toBe(true);
    expect(first.incident.cause_category).toBe('budget_pressure');
    const second = await recordQuotaExhaustionIncident(db, { organizationId: 'org-quota', exhaustedProviders: ['openrouter', 'groq'], detectedVia: 'test' }, now);
    expect(second.created).toBe(false);
    expect(second.incident.id).toBe(first.incident.id);
  });

  it('pure helpers: only the floor budget block defers; the neuron day resets at UTC midnight', () => {
    expect(isQuotaDeferrableBlock('blocked_budget: the worker tier neuron budget for today is exhausted; no call was made')).toBe(true);
    expect(isQuotaDeferrableBlock('blocked_policy: denied')).toBe(false);
    expect(isQuotaDeferrableBlock('llm_optimizer_run_limit: x')).toBe(false);
    expect(isQuotaDeferrableBlock(null)).toBe(false);
    expect(nextUtcMidnight(new Date('2026-12-16T10:00:00.000Z'))).toBe('2026-12-17T00:00:00.000Z');
  });
});

describe('workflow wyczerpania — misje', () => {
  it('a non-critical mission defers to the queue on floor budget exhaustion — no failure, no paid call', async () => {
    const tinyPool = envBase({ WORKERS_AI_NEURONS_DAILY_LIMIT: '100' });
    const { mission } = await createMissionRecord(tinyPool, keyCtx, {
      templateDef: { intent: 'quota-defer', steps: [localStep('analyze', 'DATA', { use_model: true })] },
      goal: 'quota deferral',
    });
    const outcome = await driveMissionInProcess(tinyPool, mission.id);
    expect(outcome).toBe('blocked'); // the driver stops; the mission itself is parked, not failed
    const row = await db.prepare('SELECT status, error FROM missions WHERE id = ?').bind(mission.id).first<{ status: string; error: string }>();
    expect(row!.status).toBe('queued');
    expect(row!.error).toContain('deferred_quota_exhausted');
    expect(row!.error).toContain('reset_at=');
    const steps = await loadSteps(db, mission.id);
    expect(steps[0]!.status).toBe('queued');
    expect(steps[0]!.attempts).toBe(0);
    // The only ledger row is the honest budget refusal — the call
    // never happened, and nothing anywhere billed as paid.
    const calls = await db
      .prepare('SELECT status, track FROM model_calls WHERE mission_id = ?')
      .bind(mission.id)
      .all<{ status: string; track: string }>();
    expect(calls.results).toHaveLength(1);
    expect(calls.results[0]!.status).toBe('blocked_budget');
    const paid = await db
      .prepare("SELECT COUNT(*) AS n FROM llm_usage_events WHERE organization_id = 'org-quota' AND billing_type = 'paid'")
      .first<{ n: number }>();
    expect(paid!.n).toBe(0);
    // Rung (d): the incident + the panel's deferred count.
    const incident = await db
      .prepare("SELECT cause_category, detected_via FROM incidents WHERE org_id = 'org-quota' AND failure_fingerprint LIKE 'quota_exhausted:%' AND status = 'open'")
      .first<{ cause_category: string; detected_via: string }>();
    expect(incident!.cause_category).toBe('budget_pressure');
    expect(incident!.detected_via).toBe('mission_executor');
    expect(await countDeferredMissions(db, 'org-quota')).toBe(1);
  }, 60_000);

  it('a critical step keeps the honest blocked completion — deferral never hides a refusal that matters', async () => {
    const tinyPool = envBase({ WORKERS_AI_NEURONS_DAILY_LIMIT: '100' });
    const { mission } = await createMissionRecord(tinyPool, keyCtx, {
      templateDef: { intent: 'quota-critical', steps: [localStep('analyze', 'DATA', { use_model: true, critical: true })] },
      goal: 'quota critical',
    });
    expect(await driveMissionInProcess(tinyPool, mission.id)).toBe('done');
    const steps = await loadSteps(db, mission.id);
    expect(steps[0]!.status).toBe('done');
    const output = JSON.parse(steps[0]!.output!) as Record<string, unknown>;
    expect(output['model_blocked']).toBe(true);
    expect(String(output['reason'])).toContain('blocked_budget');
    expect(await countDeferredMissions(db, 'org-quota')).toBe(1); // still only the first mission
  }, 60_000);
});

describe('workflow wyczerpania — czat', () => {
  it('total exhaustion of every provider lands on the rules rung, flags the degradation and pays nothing', async () => {
    // Every guarded provider stands cut off by the hard stop…
    const now = new Date();
    const until = new Date(now.getTime() + 3_600_000).toISOString();
    for (const provider of Object.keys(FREE_QUOTA_LIMITS)) {
      await db
        .prepare(
          `INSERT INTO provider_quota_state (provider, last_call_at, blocked_until, block_reason, updated_at) VALUES (?, NULL, ?, 'quota_free_exhausted', ?)
           ON CONFLICT (provider) DO UPDATE SET blocked_until = excluded.blocked_until, block_reason = 'quota_free_exhausted', updated_at = excluded.updated_at`,
        )
        .bind(provider, until, now.toISOString())
        .run();
    }
    // …and every chat adapter fails over (429 markers for the
    // whole chain, the Workers AI floor included).
    const result = await runChatTurn(envBase(), {
      organizationId: 'org-quota-chat',
      sessionId: 'quota-chat-session',
      generation: 0,
      messages: [
        {
          role: 'user',
          content: 'FAIL:groq FAIL:nvidia FAIL:workers-ai FAIL:openrouter FAIL:gemini Cześć!',
        },
      ],
    });
    expect(result.status).toBe('completed');
    expect(result.served_by).toBe('rules');
    expect(result.brain_mode).toBe('rules_only');
    expect(result.quota_degraded).toBe(true);
    expect(result.text).toContain('trybie regułowym');
    // Pięć prób od 0.49.0 (2026-12-22): 0.48.0 zostawił
    // czterech dostawców (democje Qwen/Mistral/Gemini), ale
    // tego samego dnia właściciel przywrócił Gemini po
    // żywym dowodzie klucza — jako ostatni fallback za
    // OpenRouter — więc pełne wyczerpanie to znów 5 prób,
    // z Gemini jako piątą.
    expect(result.attempts).toHaveLength(5);
    expect(result.attempts[result.attempts.length - 1]!.provider).toBe('gemini');
    expect(result.attempts.every((a) => a.status === 'failed')).toBe(true);
    // Zero paid calls, in events and in the daily rollup alike.
    const paidEvents = await db
      .prepare("SELECT COUNT(*) AS n FROM llm_usage_events WHERE organization_id = 'org-quota-chat' AND billing_type = 'paid'")
      .first<{ n: number }>();
    expect(paidEvents!.n).toBe(0);
    const paidDaily = await db
      .prepare("SELECT COUNT(*) AS n FROM llm_usage_daily WHERE organization_id = 'org-quota-chat' AND billing_type = 'paid'")
      .first<{ n: number }>();
    expect(paidDaily!.n).toBe(0);
    // Rung (d) for the chat plane too.
    const incident = await db
      .prepare("SELECT COUNT(*) AS n FROM incidents WHERE org_id = 'org-quota-chat' AND failure_fingerprint LIKE 'quota_exhausted:%' AND status = 'open'")
      .first<{ n: number }>();
    expect(incident!.n).toBe(1);
  }, 60_000);
});
