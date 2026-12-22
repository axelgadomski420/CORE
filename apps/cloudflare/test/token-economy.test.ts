import { CHAT_LIGHT_MODELS, runChatTurn } from '../src/core-models.js';
import { buildDrillTask } from '../src/calibration-drill.js';
import { estimateTokens, neuronsFor } from '../src/models.js';
import {
  classifyTaskWeight,
  detectOutputShape,
  estimateTextTokens,
  historyBudgetForClass,
  outputBudgetFor,
  trimMessagesToBudget,
} from '../src/token-economy.js';
import {
  GEMINI_CHAT_MODELS,
  GROQ_CHAT_MODELS,
  NVIDIA_CHAT_MODELS,
  OPENROUTER_CHAT_MODELS,
} from '../src/egress.js';

/**
 * EKONOMIA TOKENÓW (polecenie właściciela 2026-12-18 04:31):
 * ciężkie zapytania do dużych modeli, krótkie odpowiedzi tanio.
 * Testy dowodzą: klasyfikacji wagi zadania (deterministycznej,
 * przed wywołaniem), budżetów wyjścia per kształt/klasa,
 * przycinania historii do budżetu klasy, democji klasy lekkiej
 * na płaszczyźnie misji (z eskalacją jakościową w kroku),
 * lekkich modeli czatu — oraz szacunku PRZED/PO na zbiorze
 * wiertła kalibracyjnego tą samą metodą, co dokument
 * KOSZTY-MODELE (scenariusze free-budget + ceny neuronowe
 * models.ts). Wszystko na adapterach testowych — zero sieci,
 * zero płatnych tras.
 */

const WORKER_MODEL = WORKERS_AI_MODELS.worker.id;
const SUPERVISOR_MODEL = WORKERS_AI_MODELS.supervisor.id;
const COORDINATOR_MODEL = WORKERS_AI_MODELS.coordinator.id;
// ETAP 4: głowa ról jakościowych jechała adapterem egress kroków
// misji, nie Workers AI. ZMIANA GŁOWY 0.53.0 (decyzja właściciela
// 2026-12-22 20:30): głową verify jest gpt-oss-120b na Groq;
// Nemotron 3 Ultra zostaje głową forecast/mission.
const VERIFY_HEAD_MODEL = 'openai/gpt-oss-120b';

describe('token-economy: klasyfikacja wagi zadania', () => {
  it('krótkie zapytanie czatu jest lekkie; długie wejście jest ciężkie', () => {
    expect(classifyTaskWeight({ inputTokens: 40, taskType: 'chat_fast' })).toBe('light');
    expect(classifyTaskWeight({ inputTokens: 700, taskType: 'mission' })).toBe('light');
    expect(classifyTaskWeight({ inputTokens: 701, taskType: 'mission' })).toBe('standard');
    expect(classifyTaskWeight({ inputTokens: 4000, taskType: 'mission' })).toBe('heavy');
    expect(classifyTaskWeight({ inputTokens: 12_000, taskType: 'chat_fast' })).toBe('heavy');
  });

  it('typy długiej formy mają podłogę wagi: nigdy lekkie, z dużym wejściem ciężkie', () => {
    for (const taskType of ['agent_long', 'documents', 'code', 'forecast']) {
      expect(classifyTaskWeight({ inputTokens: 50, taskType })).toBe('standard');
      expect(classifyTaskWeight({ inputTokens: 2500, taskType })).toBe('heavy');
    }
  });

  it('narzędzia i obraz nigdy nie są lekkie (potrzebują modelu głównego i miejsca na odpowiedź)', () => {
    expect(classifyTaskWeight({ inputTokens: 30, taskType: 'chat_fast', hasTools: true })).toBe('standard');
    expect(classifyTaskWeight({ inputTokens: 30, taskType: 'vision', hasImage: true })).toBe('standard');
    expect(classifyTaskWeight({ inputTokens: 9000, taskType: 'chat_fast', hasTools: true })).toBe('heavy');
  });

  it('estymator tokenów jest zgodny z estymatorem płaszczyzny modeli', () => {
    for (const text of ['', 'a', 'Która godzina?', 'x'.repeat(1000), 'Zażółć gęślą jaźń '.repeat(50)]) {
      expect(estimateTextTokens(text)).toBe(estimateTokens(text));
    }
  });
});

describe('token-economy: kształt i budżet wyjścia', () => {
  it('werdykt i krótka forma mają twarde, niskie budżety; długa forma ma miejsce', () => {
    expect(outputBudgetFor({ shape: 'verdict', weightClass: 'standard' })).toBe(24);
    expect(outputBudgetFor({ shape: 'verdict', weightClass: 'heavy' })).toBe(24);
    expect(outputBudgetFor({ shape: 'short_form', weightClass: 'light' })).toBe(96);
    expect(outputBudgetFor({ shape: 'long_form', weightClass: 'standard' })).toBe(1536);
    expect(outputBudgetFor({ shape: 'standard', weightClass: 'standard' })).toBe(512);
    expect(outputBudgetFor({ shape: 'standard', weightClass: 'light' })).toBe(256);
  });

  it('czat: lekka tura 192, standard 512 (historyczna płaska wartość), ciężka 1024; głos jest ciaśniejszy', () => {
    expect(outputBudgetFor({ shape: 'chat', weightClass: 'light' })).toBe(192);
    expect(outputBudgetFor({ shape: 'chat', weightClass: 'standard' })).toBe(512);
    expect(outputBudgetFor({ shape: 'chat', weightClass: 'heavy' })).toBe(1024);
    expect(outputBudgetFor({ shape: 'chat', weightClass: 'standard', voice: true })).toBe(256);
    expect(outputBudgetFor({ shape: 'chat', weightClass: 'light', voice: true })).toBe(160);
    // Tool-calling nigdy nie spada pod historyczne 512 (JSON wywołań potrzebuje miejsca).
    expect(outputBudgetFor({ shape: 'chat', weightClass: 'light', hasTools: true })).toBe(512);
  });

  it('detektor kształtu czyta żądanie z promptu, nie z deklaracji', () => {
    expect(detectOutputShape({ taskType: 'verify', prompt: 'cokolwiek' })).toBe('verdict');
    expect(detectOutputShape({ forVerification: true, prompt: 'cokolwiek' })).toBe('verdict');
    expect(detectOutputShape({ taskType: 'mission', prompt: 'Oblicz. Odpowiedz wyłącznie samą liczbą.' })).toBe('short_form');
    expect(detectOutputShape({ taskType: 'agent_long', prompt: 'krótko' })).toBe('long_form');
    expect(detectOutputShape({ taskType: 'mission', stepKind: 'final-report', prompt: 'zbierz' })).toBe('long_form');
    expect(detectOutputShape({ taskType: 'mission', prompt: 'zbadaj temat' })).toBe('standard');
  });
});

describe('token-economy: przycinanie historii', () => {
  const msg = (role: string, chars: number, extra: Record<string, unknown> = {}) => ({
    role,
    content: 'x'.repeat(chars),
    ...extra,
  });

  it('prefiks systemowy i ostatnia wiadomość zawsze zostają; najstarsze tury wypadają pierwsze', () => {
    const messages = [
      msg('system', 400),
      msg('user', 2000),
      msg('assistant', 2000),
      msg('user', 2000),
      msg('assistant', 2000),
      msg('user', 40),
    ];
    const trimmed = trimMessagesToBudget(messages, historyBudgetForClass('light'));
    expect(trimmed[0]!.role).toBe('system');
    expect(trimmed[trimmed.length - 1]).toBe(messages[messages.length - 1]);
    const keptTurns = trimmed.filter((m) => m.role !== 'system');
    const keptTokens = keptTurns.reduce((s, m) => s + estimateTextTokens(m.content), 0);
    expect(keptTokens).toBeLessThanOrEqual(historyBudgetForClass('light'));
    expect(keptTurns.length).toBeLessThan(5);
  });

  it('głowa okna po przycięciu nigdy nie jest sierotą narzędziową', () => {
    const messages = [
      msg('system', 100),
      msg('user', 4000),
      msg('assistant', 100, { toolCalls: [{ id: 'c1' }] }),
      msg('tool', 4000),
      msg('user', 4000),
      msg('assistant', 100),
      msg('user', 40),
    ];
    const trimmed = trimMessagesToBudget(messages, 1100);
    const firstTurn = trimmed.find((m) => m.role !== 'system')!;
    expect(firstTurn.role).not.toBe('tool');
    expect(!(firstTurn.role === 'assistant' && firstTurn.toolCalls)).toBe(true);
  });

  it('historia mieszcząca się w budżecie przechodzi bez zmian', () => {
    const messages = [msg('system', 100), msg('user', 100), msg('assistant', 100), msg('user', 100)];
    expect(trimMessagesToBudget(messages, historyBudgetForClass('standard'))).toEqual(messages);
  });
});

describe('token-economy: lekkie modele czatu są prawdziwymi trasami', () => {
  it('każdy lekki model czatu stoi w rejestrze egress swojego dostawcy', () => {
    const registries: Record<string, readonly string[]> = {
      groq: GROQ_CHAT_MODELS,
      gemini: GEMINI_CHAT_MODELS,
      nvidia: NVIDIA_CHAT_MODELS,
      openrouter: OPENROUTER_CHAT_MODELS,
      // Slot 'qwen' zdjęty z łańcucha w 0.47.0 (2026-12-22) —
      // CHAT_LIGHT_MODELS nie ma już wpisu DashScope.
    };
    for (const [provider, model] of Object.entries(CHAT_LIGHT_MODELS)) {
      expect(registries[provider]).toContain(model);
    }
  });
});
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WORKERS_AI_MODELS, runModelStep, tierBudget, type ModelEnv } from '../src/models.js';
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-token-economy-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'token-economy-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'token-economy-test' },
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


describe('token-economy: płaszczyzna misji (democja lekkiej klasy + eskalacja)', () => {
  it('lekki krok misji na tierze coordinator obsługuje model workera — ze śladem w trasie i wyniku', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-te-light',
      missionId: 'mission-te-light',
      stepId: 'step-te-light',
      agentId: 'agent-te-light',
      tier: 'coordinator',
      prompt: 'Sklasyfikuj zgłoszenie klienta do jednej kategorii.',
      dataClass: 'public',
      track: 'workers-ai',
      taskType: 'mission',
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(WORKER_MODEL);
    // NAPRAWA 0.38.0: model workera (Qwen3) jest modelem
    // ROZUMUJĄCYM — budżet klasy lekkiej (256) podnosi podłoga
    // rozumowania do 1024, bo przy 256 model zwracał pusty
    // tekst (budżet zjadało rozumowanie; pomiar 0.37.0).
    expect(result.economy).toEqual({ weight_class: 'light', output_budget: 1024, demoted_from: COORDINATOR_MODEL });
    expect(result.route?.degradation_reasons.some((r) => r.startsWith('token_economy:'))).toBe(true);
  });

  it('ciężki krok NIE jest duszony małym modelem: zostaje na przydzielonym tierze', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-te-heavy',
      missionId: 'mission-te-heavy',
      stepId: 'step-te-heavy',
      agentId: 'agent-te-heavy',
      tier: 'coordinator',
      prompt: `Przeanalizuj pełny materiał sprawy:\n${'x'.repeat(17_000)}`,
      dataClass: 'public',
      track: 'workers-ai',
      taskType: 'mission',
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(COORDINATOR_MODEL);
    expect(result.economy?.weight_class).toBe('heavy');
    expect(result.economy?.demoted_from).toBeNull();
  });

  it('eskalacja ekonomiczna: mały model odpowiada PUSTO → krok ponawia przydzielony model w tej samej misji', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-te-esc',
      missionId: 'mission-te-esc',
      stepId: 'step-te-esc',
      agentId: 'agent-te-esc',
      tier: 'supervisor',
      prompt: `Sklasyfikuj zgłoszenie. EMPTYMODEL:${WORKER_MODEL}`,
      dataClass: 'public',
      track: 'workers-ai',
      taskType: 'mission',
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(SUPERVISOR_MODEL);
    expect(result.text ?? '').not.toBe('');
    expect(result.economy?.demoted_from).toBe(SUPERVISOR_MODEL);
    expect(result.route?.candidates_tried).toEqual([WORKER_MODEL, SUPERVISOR_MODEL]);
    expect(result.route?.degradation_reasons.some((r) => r.startsWith('token_economy_escalation:'))).toBe(true);
  });

  it('błąd małego modelu NIE ponawia się w kroku: jedna próba, eskalację tierów robi wywołujący (jak CF-7)', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-te-fail',
      missionId: 'mission-te-fail',
      stepId: 'step-te-fail',
      agentId: 'agent-te-fail',
      tier: 'supervisor',
      prompt: `Sklasyfikuj zgłoszenie. FAILMODEL:${WORKER_MODEL}`,
      dataClass: 'public',
      track: 'workers-ai',
      taskType: 'mission',
    });
    expect(result.status).toBe('failed');
    expect(result.model).toBe(WORKER_MODEL);
    expect(result.route?.candidates_tried).toEqual([WORKER_MODEL]);
  });

  it('wywołanie oznaczone jako eskalacja jakościowa nigdy nie jest demotowane', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-te-noesc',
      missionId: 'mission-te-noesc',
      stepId: 'step-te-noesc',
      agentId: 'agent-te-noesc',
      tier: 'supervisor',
      prompt: 'Sklasyfikuj zgłoszenie klienta do jednej kategorii.',
      dataClass: 'public',
      track: 'workers-ai',
      taskType: 'mission',
      economyEscalation: true,
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(SUPERVISOR_MODEL);
    expect(result.economy?.demoted_from).toBeNull();
  });

  it('krok bez typu zadania (wiertło kalibracyjne) nigdy nie jest demotowany — mierzy nazwany model', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-te-drill',
      missionId: 'mission-te-drill',
      stepId: 'step-te-drill',
      agentId: 'agent-te-drill',
      tier: 'supervisor',
      prompt: buildDrillTask({ id: 'te-drill-1', statement: 'Do końca 2026 roku Polska przyjmie euro.', deadline: '2026-12-31' }),
      dataClass: 'public',
      track: 'workers-ai',
    });
    expect(result.status).toBe('completed');
    expect(result.model).toBe(SUPERVISOR_MODEL);
    expect(result.economy).toBeUndefined();
  });

  it('weryfikacja jest wyłączona z democji (producent ≠ weryfikator); jej budżet to 24 tokeny planu, podniesione podłogą rozumowania weryfikatora (gpt-oss-120b) do 256', async () => {
    const result = await runModelStep(db, testModelEnv, {
      organizationId: 'org-te-verify',
      missionId: 'mission-te-verify',
      stepId: 'step-te-verify',
      agentId: 'agent-te-verify',
      tier: 'supervisor',
      prompt: 'Oceń treść kroku. Werdykt.',
      dataClass: 'public',
      track: 'workers-ai',
      taskType: 'verify',
      forVerification: true,
      producerModel: { provider: 'workers-ai', model: WORKER_MODEL },
    });
    expect(result.status).toBe('completed');
    // ETAP 4: weryfikatora wybiera trasa roli verify z rejestru,
    // nie ekonomia — krok idzie adapterem egress misji, nie na
    // Workers AI producenta. 0.53.0: głową verify jest
    // gpt-oss-120b (Groq) — też model rozumujący, więc podłoga
    // budżetu werdyktu działa jak przy Nemotronie.
    expect(result.model).toBe(VERIFY_HEAD_MODEL);
    expect(result.economy?.output_budget).toBe(256);
    expect(result.economy?.demoted_from).toBeNull();
  });
});

describe('token-economy: płaszczyzna czatu', () => {
  it('krótka tura czatu idzie lekkim modelem dostawcy (groq 20b zamiast 120b)', async () => {
    const result = await runChatTurn(envBase(), {
      organizationId: 'org-te-chat-light',
      sessionId: 'session-te-chat-light',
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: 'Cześć, która jest godzina?' },
      ],
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('groq');
    expect(result.model).toBe('openai/gpt-oss-20b');
    expect(result.attempts[0]?.model).toBe('openai/gpt-oss-20b');
  });

  it('długa, ciężka tura czatu zostaje na modelu głównym', async () => {
    const result = await runChatTurn(envBase(), {
      organizationId: 'org-te-chat-heavy',
      sessionId: 'session-te-chat-heavy',
      messages: [
        { role: 'system', content: 'Jesteś CORE.' },
        { role: 'user', content: `Oto pełna dokumentacja do analizy:\n${'x'.repeat(17_000)}` },
      ],
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('groq');
    expect(result.model).toBe('openai/gpt-oss-120b');
  });
});

describe('token-economy: pomiar PRZED/PO na zbiorze wiertła (szacunek z modelu kosztów)', () => {
  // Zbiór wiertła kalibracyjnego: 69 rozliczonych prognoz
  // (dokument KOSZTY-MODELE §2.3 — skład modelowany: 45 kroków
  // tieru worker + 24 kroki tieru supervisor; to rekonstrukcja
  // modelowana, NIE pomiar produkcyjnej D1). Metoda: scenariusze
  // free-budget tego samego dokumentu + ceny neuronowe z
  // models.ts (neuronsFor). PO: te same krótkie formy w reżimie
  // ekonomii — wejście przycięte do scenariusza niskiego
  // (800 tok.), wyjście ograniczone budżetem krótkiej formy
  // (96 tok.). Uwaga: samo wiertło jako narzędzie pomiaru tierów
  // jest z democji wyłączone (test wyżej) — szacunek PO dotyczy
  // równoważnych kroków krótkiej formy w produkcji.
  const DRILL_STEPS = { worker: 45, supervisor: 24 } as const;

  it('PRZED: scenariusz średni (2000 wej + 1000 wyj) na przydzielonych tierach', () => {
    const beforeWorker = neuronsFor(WORKER_MODEL, 2000, 1000);
    const beforeSupervisor = neuronsFor(SUPERVISOR_MODEL, 2000, 1000);
    expect(beforeWorker).toBe(44);
    expect(beforeSupervisor).toBe(87);
    const beforeTotal = DRILL_STEPS.worker * beforeWorker + DRILL_STEPS.supervisor * beforeSupervisor;
    expect(beforeTotal).toBe(4068);
  });

  it('PO: wejście niskie (800) + budżet krótkiej formy (96) — oszczędność ok. 76%', () => {
    const shortFormBudget = outputBudgetFor({ shape: 'short_form', weightClass: 'light' });
    expect(shortFormBudget).toBe(96);
    const afterWorker = neuronsFor(WORKER_MODEL, 800, shortFormBudget);
    const afterSupervisor = neuronsFor(SUPERVISOR_MODEL, 800, shortFormBudget);
    expect(afterWorker).toBe(8);
    expect(afterSupervisor).toBe(26);
    const afterTotal = DRILL_STEPS.worker * afterWorker + DRILL_STEPS.supervisor * afterSupervisor;
    expect(afterTotal).toBe(984);
    const beforeTotal = 4068;
    expect(afterTotal / beforeTotal).toBeLessThan(0.25);
  });

  it('klasa ciężka zachowuje duży model — oszczędność tylko z sufitu wyjścia długiej formy', () => {
    // Scenariusz wysoki dokumentu KOSZTY: 5000 wej + 3000 wyj na
    // modelu koordynatora. PO: budżet long_form 1536.
    const before = neuronsFor(COORDINATOR_MODEL, 5000, 3000);
    const after = neuronsFor(COORDINATOR_MODEL, 5000, outputBudgetFor({ shape: 'long_form', weightClass: 'heavy' }));
    expect(before).toBe(400);
    expect(after).toBe(291);
    expect(after).toBeLessThan(before);
  });
});
