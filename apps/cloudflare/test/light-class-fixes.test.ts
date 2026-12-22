import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runChatTurn } from '../src/core-models.js';
import { billingUnavailableProviders, planChatRoute } from '../src/llm-optimizer.js';
import { createMissionRecord, loadSteps, verdictForVerification } from '../src/missions.js';
import { driveMissionInProcess } from '../src/executor.js';
import { WORKERS_AI_MODELS, runModelStep, type ModelEnv } from '../src/models.js';
import { budgetForServingModel, isReasoningModel } from '../src/token-economy.js';
import type { Env } from '../src/providers.js';

/**
 * NAPRAWA KLASY LEKKIEJ 0.38.0 (pomiary produkcyjne
 * 0.37.0-ekonomia, ustaleń ubocznych 1–3):
 *  (a) błąd HTTP dostawcy (402 płatniczy Mistrala) trasą primary
 *      NIE kończy tury czatu — drabina przechodzi w tej samej
 *      turze na kolejną skonfigurowaną trasę;
 *  (b) weryfikator misji ODRZUCA pusty tekst producenta
 *      (werdykt fail + eskalacja producenta), „pass" wymaga
 *      jawnego VERDICT:PASS, a modele rozumujące mają podłogę
 *      budżetu wyjścia, żeby budżet nie zjadał odpowiedzi;
 *  (c) potwierdzony 402 = nazwana degradacja billing_unavailable:
 *      trasa jest POMIJANA w drabinie czatu do zmiany stanu
 *      konta (sukces ją zdejmuje), bez usuwania z rejestru.
 * Sieć: wyłącznie lokalny fixture HTTP (127.0.0.1) i adaptery
 * testowe — zero płatnych tras, zero danych klientów.
 */

const WORKER_MODEL = WORKERS_AI_MODELS.worker.id;
const SUPERVISOR_MODEL = WORKERS_AI_MODELS.supervisor.id;

describe('naprawa 0.38.0 (b): podłoga budżetu modeli rozumujących', () => {
  it('model rozumujący dostaje podłogę 1024 (standard) / 256 (werdykt); model nierozumujący zachowuje budżet klasy', () => {
    expect(isReasoningModel('@cf/qwen/qwen3.8-27b')).toBe(true);
    expect(isReasoningModel('@cf/openai/gpt-oss-120b')).toBe(true);
    expect(isReasoningModel('@cf/meta/llama-3.3-70b-instruct-fp8-fast')).toBe(false);
    // Lekki krok misji przy budżecie 256 na Qwen3 wracał pusty —
    // podłoga podnosi budżet ZANIM budżet zje rozumowanie.
    expect(budgetForServingModel(256, '@cf/qwen/qwen3.8-27b', 'standard')).toBe(1024);
    expect(budgetForServingModel(512, '@cf/qwen/qwen3.8-27b', 'standard')).toBe(1024);
    expect(budgetForServingModel(1536, '@cf/qwen/qwen3.8-27b', 'long_form')).toBe(1536);
    expect(budgetForServingModel(24, '@cf/openai/gpt-oss-120b', 'verdict')).toBe(256);
    expect(budgetForServingModel(256, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'standard')).toBe(256);
  });
});

describe('naprawa 0.38.0 (b): reguła werdyktu weryfikacji', () => {
  it('pusty / whitespace-only tekst producenta to zawsze fail — nawet przy VERDICT:PASS weryfikatora', () => {
    expect(verdictForVerification('', 'VERDICT:PASS')).toBe('fail');
    expect(verdictForVerification('   \n\t ', 'VERDICT:PASS')).toBe('fail');
  });

  it('„pass" wymaga jawnego VERDICT:PASS; pusty lub niejednoznaczny werdykt modelu to fail', () => {
    expect(verdictForVerification('treść kroku', 'VERDICT:PASS')).toBe('pass');
    expect(verdictForVerification('treść kroku', 'VERDICT:FAIL')).toBe('fail');
    expect(verdictForVerification('treść kroku', '')).toBe('fail');
    expect(verdictForVerification('treść kroku', 'nie jestem pewien')).toBe('fail');
    expect(verdictForVerification('treść kroku', null)).toBe('fail');
  });
});
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
  // Fixture HTTP dla (a): Groq zwraca 402 (jak produkcyjny
  // Mistral z kontem 0 €), OpenRouter odpowiada poprawnie.
  fixture = createServer((req, res) => {
    const path = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (path.startsWith('/groq/')) {
      res.writeHead(402);
      res.end(JSON.stringify({ error: { message: 'insufficient credits (fixture)' } }));
      return;
    }
    if (path.startsWith('/openrouter/')) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'fixture-openrouter-answer' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4 },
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

  persistDir = mkdtempSync(join(tmpdir(), 'core-light-fixes-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'light-fixes-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'light-fixes-test' },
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

const envBase = (extra: Record<string, unknown> = {}): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    CF_TEST_MODE: '1',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    ...extra,
  }) as unknown as Env;

async function seedUsageEvent(org: string, provider: string, status: string, httpStatus: number | null, minutesAgo: number): Promise<void> {
  const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  await db
    .prepare(
      `INSERT INTO llm_usage_events (id, organization_id, ts, provider, model, billing_type, agent_name, run_id, input_tokens, output_tokens, est_cost_usd, est_value_usd, status, http_status, latency_ms, error_message)
       VALUES (?, ?, ?, ?, 'fixture-model', 'free', 'core-chat', 'fixture-run', 0, 0, 0, 0, ?, ?, 10, ?)`,
    )
    .bind(`ev-${org}-${provider}-${ts}-${Math.random()}`, org, ts, provider, status, httpStatus, status === 'error' ? 'http_error: fixture' : null)
    .run();
}

describe('naprawa 0.38.0 (a): błąd HTTP primary nie kończy tury czatu', () => {
  it('402 z pierwszej trasy → ta sama tura schodzi drabiną do kolejnej skonfigurowanej trasy i odpowiada', async () => {
    const env = envBase({
      CF_TEST_MODE: undefined,
      GROQ_API_KEY: 'fixture-groq-key',
      GROQ_BASE_URL: `${fixtureBase}/groq`,
      OPENROUTER_API_KEY: 'fixture-openrouter-key',
      OPENROUTER_BASE_URL: `${fixtureBase}/openrouter`,
    });
    const result = await runChatTurn(env, {
      organizationId: 'org-fix-chat-402',
      sessionId: 'session-fix-chat-402',
      generation: 1,
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: 'Krótkie pytanie testowe o dokumentację repozytorium.' },
      ],
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('openrouter');
    expect(result.text).toBe('fixture-openrouter-answer');
    const groqAttempt = result.attempts.find((a) => a.provider === 'groq');
    expect(groqAttempt?.status).toBe('failed');
    expect(groqAttempt?.http_status).toBe(402);
    // Drabina przeszła dalej w TEJ SAMEJ turze: próby po Groq istnieją.
    expect(result.attempts.length).toBeGreaterThan(1);
    expect(result.attempts[result.attempts.length - 1]?.provider).toBe('openrouter');
  }, 60_000);
});

describe('naprawa 0.38.2 (weryfikacja na żywo 0.38.1): pusta odpowiedź czatu nie jest udaną turą', () => {
  it('podłoga budżetu czatu: lekka tura na modelu rozumującym dostaje 1024 zamiast 192', () => {
    expect(budgetForServingModel(192, '@cf/qwen/qwen3.8-27b', 'chat')).toBe(1024);
    expect(budgetForServingModel(192, 'openai/gpt-oss-20b', 'chat')).toBe(1024);
    expect(budgetForServingModel(512, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'chat')).toBe(512);
  });

  it('pusta odpowiedź dostawcy → drabina idzie dalej w tej samej turze i odpowiada z następnej trasy', async () => {
    const result = await runChatTurn(envBase(), {
      organizationId: 'org-fix-chat-empty',
      sessionId: 'session-fix-chat-empty',
      generation: 1,
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: 'EMPTY:groq Krótkie pytanie testowe.' },
      ],
    });
    expect(result.status).toBe('completed');
    // Po democji Mistrala (0.48.0) następną trasą po Groq jest NVIDIA.
    expect(result.provider).toBe('nvidia');
    expect((result.text ?? '').trim().length).toBeGreaterThan(0);
    const groqAttempt = result.attempts.find((a) => a.provider === 'groq');
    expect(groqAttempt?.status).toBe('failed');
    expect(groqAttempt?.error_code).toBe('empty_response');
  }, 60_000);
});

describe('naprawa 0.38.0 (c): potwierdzony 402 = billing_unavailable, trasa pomijana w drabinie', () => {
  it('najnowsze zdarzenie 402 stawia stan; plan trasy pomija dostawcę; późniejszy sukces stan zdejmuje', async () => {
    const org = 'org-fix-billing';
    await seedUsageEvent(org, 'mistral', 'error', 402, 30);
    await seedUsageEvent(org, 'mistral', 'error', 402, 10);
    expect(await billingUnavailableProviders(db, org)).toContain('mistral');
    const plan = await planChatRoute(db, org, envBase());
    expect(plan.skip.get('mistral')).toBe('billing_unavailable');
    // Zmiana stanu konta: dostawca znów serwuje → najnowsze
    // zdarzenie to sukces i pomijanie znika (powrót trasy).
    await seedUsageEvent(org, 'mistral', 'ok', 200, 1);
    expect(await billingUnavailableProviders(db, org)).not.toContain('mistral');
    const planAfter = await planChatRoute(db, org, envBase());
    expect(planAfter.skip.get('mistral')).not.toBe('billing_unavailable');
  });

  it('wiersze blocked_limit optymalizatora NIE maskują stanu billingowego (regresja z weryfikacji na żywo 0.38.0)', async () => {
    const org = 'org-fix-billing-mask';
    await seedUsageEvent(org, 'mistral', 'error', 402, 20);
    // Po 402 optymalizator zaczął pomijać trasę (cooldown) i
    // zapisywał własne odmowy blocked_limit — to NIE są wyniki
    // wywołań i nie mogą zdejmować stanu konta.
    await seedUsageEvent(org, 'mistral', 'blocked_limit', null, 5);
    expect(await billingUnavailableProviders(db, org)).toContain('mistral');
    const plan = await planChatRoute(db, org, envBase());
    expect(plan.skip.get('mistral')).toBe('billing_unavailable');
  });

  it('tura czatu POMIJA trasę billing_unavailable bez próby wywołania i odpowiada z kolejnej trasy', async () => {
    // Przepisane w 0.48.0: historyczny przykład tego mechanizmu
    // (Mistral 402) wyszedł z łańcucha democją właściciela, więc
    // turę prowadzi Groq — mechanizm pomijania jest ogólny
    // (stan z telemetrii, nie z nazwy dostawcy), a odpowiedź
    // serwuje następna trasa łańcucha, NVIDIA.
    const org = 'org-fix-billing-turn';
    await seedUsageEvent(org, 'groq', 'error', 402, 5);
    const result = await runChatTurn(envBase(), {
      organizationId: org,
      sessionId: 'session-fix-billing-turn',
      generation: 1,
      preferredProvider: 'groq',
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: 'Krótkie pytanie testowe.' },
      ],
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('nvidia');
    const groqAttempt = result.attempts.find((a) => a.provider === 'groq');
    expect(groqAttempt?.status).toBe('blocked_policy');
    expect(groqAttempt?.error_code).toBe('llm_billing_unavailable');
  }, 60_000);
});

describe('naprawa 0.38.0 (b): pustka producenta w misji', () => {
  it('krok kończący się pustym tekstem jest ponawiany w kroku z podniesionym budżetem (ślad empty_output_retry)', async () => {
    const result = await runModelStep(db, { CF_TEST_MODE: '1' } as ModelEnv, {
      organizationId: 'org-fix-empty-step',
      missionId: 'mission-fix-empty-step',
      stepId: 'step-fix-empty-step',
      agentId: 'agent-fix-empty',
      tier: 'worker',
      prompt: `Sklasyfikuj zgłoszenie. EMPTYMODEL:${WORKER_MODEL}`,
      dataClass: 'public',
      track: 'workers-ai',
      taskType: 'mission',
    });
    expect(result.status).toBe('completed');
    expect((result.text ?? '').trim()).toBe('');
    // Dwie próby w ledgerze: pierwotna (budżet po podłodze
    // rozumowania: 1024) i ponowienie z budżetem 2048.
    const { results } = await db
      .prepare('SELECT id FROM model_calls WHERE mission_id = ? AND step_id = ?')
      .bind('mission-fix-empty-step', 'step-fix-empty-step')
      .all<{ id: string }>();
    expect(results.length).toBe(2);
    expect(result.economy?.output_budget).toBe(2048);
    expect(result.route?.degradation_reasons.some((r) => r.startsWith('empty_output_retry:'))).toBe(true);
  }, 60_000);

  it('misja: pusty producent dostaje werdykt fail (deterministyczny), producent eskaluje na wyższy tier i krok zwraca NIEpusty tekst', async () => {
    const env = envBase();
    const keyCtx = { keyId: 'fix-test-key', organizationId: 'org-fix-mission', scopes: ['missions:read', 'missions:write', 'admin'], keyName: 'fix', applicationId: null };
    const { mission } = await createMissionRecord(env, keyCtx, {
      templateDef: {
        intent: 'fix-empty-producer',
        steps: [
          {
            key: 'research',
            agent_id: 'SEARCH',
            kind: 'local',
            title: 'FIX research',
            requires_approval: false,
            input: { use_model: true, verify: true, prompt: `Opisz krótko temat testowy. EMPTYMODEL:${WORKER_MODEL}` },
            depends_on: [],
            retry: { max_attempts: 1, backoff_ms: 0 },
          },
        ],
      },
      goal: 'fix empty producer (dane publiczne, test)',
    });
    expect(await driveMissionInProcess(env, mission.id)).toBe('done');
    const steps = await loadSteps(db, mission.id);
    const output = JSON.parse(steps[0]!.output!) as Record<string, unknown>;
    const verification = output['verification'] as Record<string, unknown>;
    expect(verification['verdict']).toBe('fail');
    expect(verification['method']).toBe('deterministic');
    expect(output['escalated_after_rejection']).toBe(true);
    expect(output['model']).toBe(SUPERVISOR_MODEL);
    expect(String(output['text'] ?? '').trim().length).toBeGreaterThan(0);
    const failure = await db
      .prepare("SELECT id FROM failures WHERE org_id = 'org-fix-mission' AND error_class = 'validation_rejected' LIMIT 1")
      .first<{ id: string }>();
    expect(failure).toBeTruthy();
  }, 60_000);
});
