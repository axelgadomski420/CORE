import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODEL_COLLECTIVE, ROLE_TABLE, planModelRoute } from '../src/model-collective.js';
import { ensureModelPolicies, runModelStep, type ModelEnv } from '../src/models.js';
import { recordModelFailure } from '../src/learning.js';
import type { Env } from '../src/providers.js';

/**
 * ETAP 4 przyrostu workflow (audyt 2026-12-22 pkt 2): adapter
 * egress kroków misji. Do tego przyrostu planModelRoute
 * z plane:'mission' filtrował kandydatów do Workers AI, więc
 * głowa kolektywu (Nemotron 3 Ultra) była w tabelach ról
 * verify/forecast/mission wyłącznie zapisem — żaden krok misji
 * nie mógł jej wykonać. Ten plik dowodzi:
 *  - tabele ról wg decyzji właściciela 2026-12-22 12:27,
 *    zaktualizowane decyzją 20:30 tego samego dnia (0.53.0):
 *    głową verify/chat_quality jest gpt-oss-120b@groq,
 *    Nemotron prowadzi forecast/mission i stoi drugi
 *    w verify jako sędzia pracy głowy;
 *  - krok verify, którego producentem jest sama głowa,
 *    realnie obsługuje Nemotron (trasa HTTP kolektywu), ze
 *    śladem trasy i wierszem model_calls provider='nvidia';
 *  - democja modelu tieru w domenie przesuwa krok misji na
 *    głowę; pogoda 429 na głowie kaskaduje w tym samym kroku
 *    na następnego kandydata planu;
 *  - krok powiązany z osobą NIGDY nie schodzi na HTTP (CF-8) —
 *    obsługuje go platforma, bez ani jednej próby HTTP w księdze;
 *  - dane poufne zatrzymuje bramka polityk na każdej trasie;
 *  - seed polityk rejestruje wpisy kolektywu (darmowy:
 *    public approved / confidential denied; płatny: denied);
 *  - ta sama ścieżka działa przez PRAWDZIWĄ fortecę egress
 *    (lokalna fikstura HTTP NVIDIA, bez trybu testowego), a jej
 *    tokeny lądują w telemetrii pul llm_usage_daily.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';
let fixture: Server | undefined;
let fixtureBase = '';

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
  fixture = createServer((req, res) => {
    const path = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (path.startsWith('/nvidia/')) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'VERDICT:PASS' } }],
          usage: { prompt_tokens: 50, completion_tokens: 5 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => fixture!.listen(0, '127.0.0.1', resolve));
  const address = fixture.address() as AddressInfo;
  fixtureBase = `http://127.0.0.1:${address.port}`;

  persistDir = mkdtempSync(join(tmpdir(), 'core-mission-egress-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'mission-egress-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'mission-egress-test' },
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
  fixture?.close();
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

const envTest = (extra: Record<string, unknown> = {}): ModelEnv =>
  ({
    CF_TEST_MODE: '1',
    ALLOW_PRIVATE_TARGETS: 'true',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    ...extra,
  }) as unknown as ModelEnv;

const NEMOTRON = 'nvidia/nemotron-3-ultra-550b-a55b';
let missionSeq = 0;
const nextMission = (): string => `mis-egress-${++missionSeq}`;

describe('etap 4: tabele ról i plan bez filtra płaszczyzny', () => {
  it('decyzja 20:30 (0.53.0): gpt-oss-120b prowadzi verify i chat_quality; Nemotron prowadzi forecast i mission', () => {
    // Układ 12:27 (Nemotron głową czterech tabel) zmieniony
    // decyzją właściciela 2026-12-22 20:30 po żywych timeoutach
    // głowy w turach POTWORA: czat i weryfikację prowadzi
    // gpt-oss-120b@groq, Nemotron zostaje głową prognoz
    // (forecast) i misji oraz drugim kandydatem verify —
    // sędzią pracy głowy.
    expect(ROLE_TABLE.verify[0]).toBe('gpt-oss-120b@groq');
    expect(ROLE_TABLE.verify[1]).toBe('nemotron-3-ultra@nvidia');
    expect(ROLE_TABLE.forecast[0]).toBe('nemotron-3-ultra@nvidia');
    expect(ROLE_TABLE.mission[0]).toBe('nemotron-3-ultra@nvidia');
    expect(ROLE_TABLE.chat_quality[0]).toBe('gpt-oss-120b@groq');
  });

  it('plan bez plane obejmuje głowę; jawny plane:mission nadal filtruje do platformy (filtr istnieje, krok go nie używa)', async () => {
    const org = 'org-egress-plan';
    const plan = await planModelRoute(db, envTest() as unknown as Env, { organizationId: org, taskType: 'verify' });
    expect(plan.primary_key).toBe('gpt-oss-120b@groq');
    expect(plan.candidates[0]!.key).toBe('gpt-oss-120b@groq');
    expect(plan.candidates.some((c) => c.provider !== 'workers-ai')).toBe(true);
    const filtered = await planModelRoute(db, envTest() as unknown as Env, { organizationId: org, taskType: 'verify', plane: 'mission' });
    expect(filtered.candidates.every((c) => c.provider === 'workers-ai')).toBe(true);
  }, 60_000);
});

describe('etap 4: kroki misji na trasach kolektywu', () => {
  it('krok verify obsługuje Nemotron: wynik, ślad trasy i wiersz model_calls provider=nvidia', async () => {
    const org = 'org-egress-verify';
    const missionId = nextMission();
    const result = await runModelStep(db, envTest(), {
      organizationId: org,
      missionId,
      stepId: 'step-verify-1',
      agentId: 'VERIFY',
      tier: 'coordinator',
      prompt: 'VERIFY_CLAIM: teza testowa do weryfikacji',
      dataClass: 'public',
      forVerification: true,
      taskType: 'verify',
      producerModel: { provider: 'groq', model: 'openai/gpt-oss-120b' },
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('nvidia');
    expect(result.model).toBe(NEMOTRON);
    expect(result.text).toBe('VERDICT:PASS');
    // 0.53.0: primary planu to nowa głowa (gpt-oss-120b@groq),
    // ale producentem kroku jest SAMA głowa — reguła
    // różnorodności rodzin stawia więc sędzią drugiego
    // kandydata, Nemotrona. Dokładnie ten mechanizm miała
    // na myśli decyzja właściciela: najmocniejszy model
    // weryfikuje pracę głowy, nie własną.
    expect(result.route?.primary_key).toBe('gpt-oss-120b@groq');
    expect(result.route?.serving_key).toBe('nemotron-3-ultra@nvidia');
    const calls = await db
      .prepare("SELECT * FROM model_calls WHERE mission_id = ? AND step_id = 'step-verify-1'")
      .bind(missionId)
      .all<{ provider: string; model: string; status: string }>();
    expect(calls.results.length).toBe(1);
    expect(calls.results[0]).toMatchObject({ provider: 'nvidia', model: NEMOTRON, status: 'ok' });
  }, 60_000);

  it('democja modelu tieru w domenie mission przesuwa krok producenta na głowę kolektywu', async () => {
    const org = 'org-egress-demoted';
    for (let i = 0; i < 2; i++) {
      await recordModelFailure(db, {
        organizationId: org,
        agentId: 'CORE_BRAIN',
        provider: 'workers-ai',
        model: '@cf/qwen/qwen3.8-27b',
        tier: 'worker',
        errorClass: 'provider_error',
        errorMessage: 'seed failure for demotion',
        missionId: nextMission(),
        domain: 'mission',
      });
    }
    const missionId = nextMission();
    const result = await runModelStep(db, envTest(), {
      organizationId: org,
      missionId,
      stepId: 'step-producer-1',
      agentId: 'CORE_BRAIN',
      tier: 'worker',
      prompt: 'Wykonaj zadanie testowe producenta.',
      dataClass: 'public',
      taskType: 'mission',
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('nvidia');
    expect(result.model).toBe(NEMOTRON);
    // Democja jest faktem planu: kandydat modelu tieru niesie
    // demoted_in_domain, a krok — zamiast niego — obsłużyła
    // głowa (z perspektywy planu to obsługa zgodna z projektem,
    // nie degradacja: primary i serving planu to Nemotron).
    const plan = await planModelRoute(db, envTest() as unknown as Env, { organizationId: org, taskType: 'mission' });
    const tierCandidate = plan.candidates.find((c) => c.provider === 'workers-ai' && c.model === '@cf/qwen/qwen3.8-27b');
    expect(tierCandidate?.demoted_in_domain).toBe(true);
    expect(result.route?.serving_key).toBe('nemotron-3-ultra@nvidia');
  }, 60_000);

  it('429 na głowie: kaskada kwotowa przechodzi w tym samym kroku na następnego kandydata planu (Nemotron)', async () => {
    // 0.53.0: głową verify jest gpt-oss-120b@groq, więc to
    // JEGO 429 wymusza kaskadę — a przejmuje ją drugi
    // kandydat planu, Nemotron (przed 0.53.0 kierunek był
    // odwrotny: 429 Nemotrona przejmował Groq). Sens testu
    // bez zmian: kaskada w obrębie kroku, ze śladem obu prób.
    const org = 'org-egress-cascade';
    const missionId = nextMission();
    const result = await runModelStep(db, envTest(), {
      organizationId: org,
      missionId,
      stepId: 'step-verify-429',
      agentId: 'VERIFY',
      tier: 'coordinator',
      prompt: 'VERIFY_CLAIM: teza RATELIMIT:openai/gpt-oss-120b',
      dataClass: 'public',
      forVerification: true,
      taskType: 'verify',
      producerModel: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' },
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('nvidia');
    expect(result.model).toBe(NEMOTRON);
    expect(result.text).toBe('VERDICT:PASS');
    expect(result.route?.degradation_reasons.some((r) => r.includes('quota_cascade'))).toBe(true);
    const calls = await db
      .prepare("SELECT * FROM model_calls WHERE mission_id = ? AND step_id = 'step-verify-429' ORDER BY created_at")
      .bind(missionId)
      .all<{ provider: string; status: string; error_class: string | null }>();
    expect(calls.results.length).toBe(2);
    expect(calls.results[0]).toMatchObject({ provider: 'groq', status: 'error', error_class: 'rate_limited' });
    expect(calls.results[1]).toMatchObject({ provider: 'nvidia', status: 'ok' });
  }, 60_000);

  it('krok powiązany z osobą: obsługuje platforma, ZERO prób HTTP w księdze (CF-8)', async () => {
    const org = 'org-egress-person';
    const missionId = nextMission();
    const result = await runModelStep(db, envTest(), {
      organizationId: org,
      missionId,
      stepId: 'step-verify-person',
      agentId: 'VERIFY',
      tier: 'coordinator',
      prompt: 'VERIFY_CLAIM: teza powiązana z osobą',
      dataClass: 'public',
      forVerification: true,
      personLinked: true,
      taskType: 'verify',
      producerModel: { provider: 'groq', model: 'openai/gpt-oss-120b' },
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('workers-ai');
    expect(result.model).toMatch(/^@cf\//);
    const calls = await db
      .prepare("SELECT * FROM model_calls WHERE mission_id = ? AND step_id = 'step-verify-person'")
      .bind(missionId)
      .all<{ provider: string }>();
    expect(calls.results.length).toBeGreaterThan(0);
    expect(calls.results.every((c) => c.provider === 'workers-ai')).toBe(true);
  }, 60_000);

  it('dane poufne: bramka polityk zatrzymuje krok na każdej trasie — żadne wywołanie nie dochodzi do skutku', async () => {
    const org = 'org-egress-confidential';
    const missionId = nextMission();
    const result = await runModelStep(db, envTest(), {
      organizationId: org,
      missionId,
      stepId: 'step-conf-1',
      agentId: 'CORE_BRAIN',
      tier: 'worker',
      prompt: 'Zadanie z danymi poufnymi.',
      dataClass: 'confidential',
      taskType: 'mission',
    });
    expect(result.status).toBe('blocked');
    expect(result.error).toContain('blocked_policy');
    const okCalls = await db
      .prepare("SELECT COUNT(*) AS n FROM model_calls WHERE mission_id = ? AND status = 'ok'")
      .bind(missionId)
      .first<{ n: number }>();
    expect(Number(okCalls?.n ?? 0)).toBe(0);
  }, 60_000);
});

describe('etap 4: seed polityk kolektywu i prawdziwa forteca', () => {
  it('ensureModelPolicies rejestruje wpisy kolektywu: darmowy public=approved/confidential=denied, płatny denied', async () => {
    const org = 'org-egress-policies';
    await ensureModelPolicies(db, org);
    const nemotronPublic = await db
      .prepare("SELECT decision FROM model_policies WHERE org_id = ? AND provider = 'nvidia' AND model = ? AND data_class = 'public'")
      .bind(org, NEMOTRON)
      .first<{ decision: string }>();
    expect(nemotronPublic?.decision).toBe('approved');
    const nemotronConf = await db
      .prepare("SELECT decision FROM model_policies WHERE org_id = ? AND provider = 'nvidia' AND model = ? AND data_class = 'confidential'")
      .bind(org, NEMOTRON)
      .first<{ decision: string }>();
    expect(nemotronConf?.decision).toBe('denied');
    const paid = MODEL_COLLECTIVE.find((e) => e.access === 'paid');
    expect(paid).toBeTruthy();
    const paidRow = await db
      .prepare('SELECT decision FROM model_policies WHERE org_id = ? AND provider = ? AND model = ? AND data_class = ?')
      .bind(org, paid!.provider, paid!.model, 'public')
      .first<{ decision: string }>();
    expect(paidRow?.decision).toBe('denied');
  }, 60_000);

  it('prawdziwa forteca: krok verify jedzie HTTP do fikstury NVIDIA; tokeny lądują w telemetrii pul', async () => {
    const org = 'org-egress-live';
    const missionId = nextMission();
    const env = {
      ALLOW_PRIVATE_TARGETS: 'true',
      WORKFLOW_STEPS_DAILY_LIMIT: '5000',
      NVIDIA_API_KEY: 'fixture-nvidia-key',
      NVIDIA_BASE_URL: `${fixtureBase}/nvidia`,
    } as unknown as ModelEnv;
    const result = await runModelStep(db, env, {
      organizationId: org,
      missionId,
      stepId: 'step-verify-live',
      agentId: 'VERIFY',
      tier: 'coordinator',
      prompt: 'VERIFY_CLAIM: teza przez prawdziwą fortecę',
      dataClass: 'public',
      forVerification: true,
      taskType: 'verify',
      producerModel: { provider: 'groq', model: 'openai/gpt-oss-120b' },
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('nvidia');
    expect(result.model).toBe(NEMOTRON);
    expect(result.text).toBe('VERDICT:PASS');
    const daily = await db
      .prepare("SELECT * FROM llm_usage_daily WHERE organization_id = ? AND provider = 'nvidia'")
      .bind(org)
      .first<{ calls: number; output_tokens: number }>();
    expect(Number(daily?.calls ?? 0)).toBeGreaterThan(0);
    expect(Number(daily?.output_tokens ?? 0)).toBe(5);
  }, 60_000);
});
