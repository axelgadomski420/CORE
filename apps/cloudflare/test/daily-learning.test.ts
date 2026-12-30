import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applySourceShareCap,
  collectHarvestCandidates,
  corpusJsonl,
  harvestToCorpus,
  latestLearningStatus,
  runDailyLearningCycle,
  runSettlementSweep,
  scrubForCorpus,
  type HarvestCandidate,
} from '../src/daily-learning.js';
import type { Env } from '../src/providers.js';

/**
 * 0.75.0 DZIENNY CYKL UCZENIA — dowody kontraktu warstw A+B
 * planu ciągłego uczenia:
 *  (1) rozliczenie WYŁĄCZNIE z wyniku zapisanego w danych:
 *      brain_forecast z brain_feedback domyka się z Brierem,
 *      bez feedbacku zostaje otwarta; model_forecast po
 *      terminie z kryterium tekstowym zostaje otwarta i jest
 *      liczona jako pending_unverifiable (zero wymyślonych
 *      wyników); scenariusz po horyzoncie bez sygnałów rozlicza
 *      się not_occurred razem z powiązaną prognozą modelową;
 *  (2) bramka korpusu: do learning_corpus wchodzą tylko rekordy
 *      settled z wynikiem i Brierem — settled bez wyniku
 *      (undecidable) i otwarte nie wchodzą;
 *  (3) anonimizacja: e-mail i telefon są wycinane z rekordów
 *      korpusu, daty i liczby zostają;
 *  (4) limit źródła 40% puli kandydatów dnia + deduplikacja;
 *  (5) raport zerowy: dzień bez danych daje raport z zerami
 *      i adnotacją, a drugi przebieg tej samej doby to
 *      already_ran (znak wodny).
 * Harness Miniflare D1 jak reszta suite'ów: prawdziwe migracje,
 * zero sieci, zero wywołań modeli (cykl jest deterministyczny).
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-daily-learning-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'daily-learning-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'daily-learning-test' } },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: { 'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' } },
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

const envTest = (): Env => ({ DB: db }) as unknown as Env;
const ORG = 'org-daily-learning';
const ORG_EMPTY = 'org-daily-empty';
const NOW = new Date('2026-12-30T10:00:00.000Z'); // 11:00 Warszawa
const NEXT_DAY = new Date('2026-12-31T10:00:00.000Z');
const iso = (d: Date): string => d.toISOString();
const daysAgo = (n: number): string => new Date(NOW.getTime() - n * 24 * 3600_000).toISOString();

let seq = 0;
const uid = (prefix: string): string => `${prefix}-${++seq}`;

async function seedBrainTask(org: string): Promise<string> {
  const id = uid('task');
  await db
    .prepare(
      `INSERT INTO brain_tasks (id, organization_id, application_id, api_key_id, template_key, template_version, goal, input_json, status, idempotency_key, created_at, updated_at)
       VALUES (?, ?, 'app-1', 'key-1', 'research', 1, 'cel', '{}', 'done', ?, ?, ?)`,
    )
    .bind(id, org, uid('idem'), daysAgo(2), daysAgo(2))
    .run();
  return id;
}

async function seedBrainForecast(org: string, taskId: string, withFeedback: boolean): Promise<string> {
  const id = uid('bf');
  await db
    .prepare(
      `INSERT INTO brain_forecasts (id, organization_id, application_id, brain_task_id, task_type, outcomes_json, consequences_json, risks_json, forecast_hash, calibration_status, history_sample, status, created_at)
       VALUES (?, ?, 'app-1', ?, 'research', ?, '[]', '[]', ?, 'insufficient_data', 0, 'open', ?)`,
    )
    .bind(id, org, taskId, JSON.stringify([
      { key: 'success', probability: 0.5 },
      { key: 'partial', probability: 0.3 },
      { key: 'failure', probability: 0.2 },
    ]), uid('hash'), daysAgo(2))
    .run();
  if (withFeedback) {
    await db
      .prepare(
        `INSERT INTO brain_feedback (id, organization_id, application_id, api_key_id, brain_task_id, outcome, observed_at, idempotency_key, created_at)
         VALUES (?, ?, 'app-1', 'key-1', ?, 'success', ?, ?, ?)`,
      )
      .bind(uid('fb'), org, taskId, daysAgo(1), uid('idem'), daysAgo(1))
      .run();
  }
  return id;
}

async function seedModelForecast(
  org: string,
  opts: { status?: string; outcome?: number | null; brier?: number | null; dueDaysAgo?: number; claim?: string; domain?: string } = {},
): Promise<string> {
  const id = uid('mf');
  await db
    .prepare(
      `INSERT INTO model_forecasts (id, org_id, provider, model, domain, claim, probability, due_at, criterion, status, outcome, brier_score, created_at, settled_at)
       VALUES (?, ?, 'groq', 'gpt-oss-120b', ?, ?, 0.7, ?, 'kryterium testowe', ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      org,
      opts.domain ?? 'operations',
      opts.claim ?? 'Pula wyczerpie się przed końcem doby',
      daysAgo(opts.dueDaysAgo ?? 1),
      opts.status ?? 'open',
      opts.outcome ?? null,
      opts.brier ?? null,
      daysAgo(3),
      opts.status === 'settled' ? daysAgo(1) : null,
    )
    .run();
  return id;
}

describe('0.75.0 scrubForCorpus (anonimizacja)', () => {
  it('wycina e-mail, telefon i UUID, zostawia daty i prawdopodobieństwa', () => {
    const out = scrubForCorpus('Kontakt: jan.kowalski@example.com, tel. +48 601 202 303, id 123e4567-e89b-12d3-a456-426614174000, termin 2026-03-15, p=0.75');
    expect(out).not.toContain('jan.kowalski@example.com');
    expect(out).not.toContain('601 202 303');
    expect(out).not.toContain('123e4567');
    expect(out).toContain('[adres e-mail]');
    expect(out).toContain('[numer telefonu]');
    expect(out).toContain('2026-03-15');
    expect(out).toContain('0.75');
  });
});

describe('0.75.0 applySourceShareCap (limit 40%)', () => {
  it('żadne źródło nie przekracza 40% puli kandydatów; nadwyżka jest liczona jako capped', () => {
    const mk = (source: HarvestCandidate['source'], n: number): HarvestCandidate[] =>
      Array.from({ length: n }, (_, i) => ({ source, sourceRef: `${source}-${i}`, settledAt: '2026-12-01T00:00:00.000Z', record: {}, verifiedVia: 'test' }));
    const { accepted, capped } = applySourceShareCap([...mk('model_forecast', 10), ...mk('brain_forecast', 10)]);
    // pula 20 → limit 8 na źródło
    expect(accepted.filter((c) => c.source === 'model_forecast').length).toBe(8);
    expect(accepted.filter((c) => c.source === 'brain_forecast').length).toBe(8);
    expect(capped['model_forecast']).toBe(2);
    expect(capped['brain_forecast']).toBe(2);
  });
  it('pusta pula = pusty wynik', () => {
    expect(applySourceShareCap([])).toEqual({ accepted: [], capped: {} });
  });
});

describe('0.75.0 sweep rozliczeń — tylko wyniki zapisane w danych', () => {
  it('brain: feedback domyka prognozę z Brierem; bez feedbacku prognoza zostaje otwarta', async () => {
    const taskA = await seedBrainTask(ORG);
    const bfSettled = await seedBrainForecast(ORG, taskA, true);
    const taskB = await seedBrainTask(ORG);
    const bfOpen = await seedBrainForecast(ORG, taskB, false);
    const result = await runSettlementSweep(db, ORG, NOW);
    expect(result.brain).toBe(1);
    const settled = await db.prepare('SELECT status, settled_outcome_key, brier_score FROM brain_forecasts WHERE id = ?').bind(bfSettled).first<{ status: string; settled_outcome_key: string; brier_score: number }>();
    expect(settled?.status).toBe('settled');
    expect(settled?.settled_outcome_key).toBe('success');
    // (0.5-1)^2 + (0.3)^2 + (0.2)^2 = 0.38
    expect(settled?.brier_score).toBeCloseTo(0.38, 6);
    const open = await db.prepare('SELECT status FROM brain_forecasts WHERE id = ?').bind(bfOpen).first<{ status: string }>();
    expect(open?.status).toBe('open');
  });

  it('model_forecast po terminie bez weryfikowalnego wyniku zostaje otwarta i liczona jako pending', async () => {
    const id = await seedModelForecast(ORG, { dueDaysAgo: 2 });
    const result = await runSettlementSweep(db, ORG, NOW);
    const row = await db.prepare('SELECT status FROM model_forecasts WHERE id = ?').bind(id).first<{ status: string }>();
    expect(row?.status).toBe('open');
    expect(result.pending_unverifiable).toBeGreaterThanOrEqual(1);
  });

  it('strategy: misja zakończona w strategy_runs domyka otwartą prognozę mission_outcome', async () => {
    const missionId = uid('mission');
    await db
      .prepare(
        `INSERT INTO strategy_runs (id, organization_id, mission_id, task_type, chosen_variant, status, created_at, finished_at)
         VALUES (?, ?, ?, 'research', 'balanced', 'done', ?, ?)`,
      )
      .bind(uid('run'), ORG, missionId, daysAgo(2), daysAgo(1))
      .run();
    await db
      .prepare(
        `INSERT INTO strategy_forecasts (id, organization_id, forecast_type, subject_key, mission_id, prediction_json, abstained, calibration_status, history_sample, status, created_at)
         VALUES (?, ?, 'mission_outcome', 'research:balanced', ?, ?, 0, 'tracking', 12, 'open', ?)`,
      )
      .bind(uid('sf'), ORG, missionId, JSON.stringify({ probability: 0.8, task_type: 'research', variant: 'balanced' }), daysAgo(2))
      .run();
    const result = await runSettlementSweep(db, ORG, NOW);
    expect(result.strategy).toBeGreaterThanOrEqual(1);
    const row = await db
      .prepare("SELECT status, brier_score FROM strategy_forecasts WHERE mission_id = ? AND forecast_type = 'mission_outcome'")
      .bind(missionId)
      .first<{ status: string; brier_score: number }>();
    expect(row?.status).toBe('settled');
    expect(row?.brier_score).toBeCloseTo(0.04, 6); // (0.8-1)^2
  });

  it('scenariusz po horyzoncie bez sygnałów rozlicza się not_occurred razem z prognozą modelową', async () => {
    const forecastId = await seedModelForecast(ORG, { domain: 'scenario', dueDaysAgo: 1 });
    const scenarioId = uid('scen');
    await db
      .prepare(
        `INSERT INTO core_scenarios (id, organization_id, area, title, situation, signals_json, probability, impact, status, generator_provider, generator_model, forecast_id, horizon_days, signal_hits, created_at, updated_at)
         VALUES (?, ?, 'core', 'Testowy scenariusz', 'Sytuacja testowa bez zdarzeń.', '[]', 0.6, 0.5, 'accepted', 'groq', 'llama', ?, 30, 0, ?, ?)`,
      )
      .bind(scenarioId, ORG, forecastId, daysAgo(40), daysAgo(40))
      .run();
    const result = await runSettlementSweep(db, ORG, NOW);
    expect(result.scenarios).toBeGreaterThanOrEqual(1);
    expect(result.model).toBeGreaterThanOrEqual(1);
    const scen = await db.prepare('SELECT status, outcome FROM core_scenarios WHERE id = ?').bind(scenarioId).first<{ status: string; outcome: string }>();
    expect(scen?.status).toBe('settled');
    expect(scen?.outcome).toBe('not_occurred');
    const mf = await db.prepare('SELECT status, outcome, brier_score FROM model_forecasts WHERE id = ?').bind(forecastId).first<{ status: string; outcome: number; brier_score: number }>();
    expect(mf?.status).toBe('settled');
    expect(mf?.outcome).toBe(0);
    expect(mf?.brier_score).toBeCloseTo(0.49, 6); // (0.7-0)^2 — Brier liczony z prawdopodobieństwa prognozy modelowej
  });
});

describe('0.75.0 koło danych — bramki korpusu', () => {
  it('wchodzą tylko settled z wynikiem i Brierem; undecidable i otwarte nie wchodzą', async () => {
    const org = 'org-harvest-gate';
    await seedModelForecast(org, { status: 'settled', outcome: 1, brier: 0.09, claim: 'Zdarzenie z wynikiem' });
    await seedModelForecast(org, { status: 'settled', outcome: null, brier: null, claim: 'Rozliczona jako nierozstrzygalna' });
    await seedModelForecast(org, { status: 'open', claim: 'Wciąż otwarta' });
    const candidates = await collectHarvestCandidates(db, org);
    expect(candidates.length).toBe(1);
    expect(candidates[0]?.source).toBe('model_forecast');
    const text = JSON.stringify(candidates[0]?.record);
    expect(text).toContain('Zdarzenie z wynikiem');
    expect(text).not.toContain('nierozstrzygalna');
  });

  it('rekord korpusu jest zanonimizowany i ma pochodzenie', async () => {
    const org = 'org-harvest-anon';
    await seedModelForecast(org, {
      status: 'settled',
      outcome: 0,
      brier: 0.49,
      claim: 'Awaria u klienta jan.kowalski@example.com, kontakt +48 601 202 303, termin 2026-03-15',
    });
    const { added, bySource } = await harvestToCorpus(db, org, '2026-12-30');
    expect(added).toBe(1);
    expect(bySource['model_forecast']).toBe(1);
    const row = await db.prepare('SELECT record_json, verified_via, source FROM learning_corpus WHERE organization_id = ?').bind(org).first<{ record_json: string; verified_via: string; source: string }>();
    expect(row?.record_json).not.toContain('jan.kowalski@example.com');
    expect(row?.record_json).not.toContain('601 202 303');
    expect(row?.record_json).toContain('[adres e-mail]');
    expect(row?.record_json).toContain('2026-03-15');
    expect(row?.verified_via).toContain('settled');
    const parsed = JSON.parse(row!.record_json) as { messages: { role: string }[]; source: string; provenance: unknown };
    expect(parsed.messages[0]?.role).toBe('user');
    expect(parsed.messages[1]?.role).toBe('assistant');
    expect(parsed.source).toBe('core:model_forecast');
    expect(parsed.provenance).toBeTruthy();
  });

  it('limit źródła w cyklu: dominujące źródło jest przycinane, reszta czeka', async () => {
    const org = 'org-harvest-cap';
    for (let i = 0; i < 10; i++) await seedModelForecast(org, { status: 'settled', outcome: 1, brier: 0.09, claim: `Zdarzenie numer ${i}` });
    const task = await seedBrainTask(org);
    const bf = await seedBrainForecast(org, task, true);
    // domknięcie prognozy Brain przez sweep, żeby była kandydatem
    await runSettlementSweep(db, org, NOW);
    void bf;
    const { added, capped } = await harvestToCorpus(db, org, '2026-12-30');
    // kandydaci: 10 model_forecast + 1 brain_forecast = 11 → limit floor(0.4*11)=4
    expect(added).toBe(5);
    expect(capped['model_forecast']).toBe(6);
    // deduplikacja: ponowny harvest nie dokłada tych samych rekordów
    const again = await harvestToCorpus(db, org, '2026-12-30');
    const total = await db.prepare('SELECT COUNT(*) AS n FROM learning_corpus WHERE organization_id = ?').bind(org).first<{ n: number }>();
    expect(total?.n).toBe(5 + again.added);
    const refs = await db.prepare('SELECT COUNT(DISTINCT source_ref) AS n FROM learning_corpus WHERE organization_id = ?').bind(org).first<{ n: number }>();
    expect(refs?.n).toBe(total?.n);
  });
});

describe('0.75.0 raport dobowy', () => {
  it('dzień bez danych: raport z zerami i adnotacją; drugi przebieg = already_ran', async () => {
    const result = await runDailyLearningCycle(envTest(), ORG_EMPTY, { now: NOW });
    expect(result.status).toBe('completed');
    expect(result.report?.settled_brain).toBe(0);
    expect(result.report?.harvested_new).toBe(0);
    expect(result.report?.corpus_total).toBe(0);
    expect(result.report?.note).toContain('zerami');
    const again = await runDailyLearningCycle(envTest(), ORG_EMPTY, { now: NOW });
    expect(again.status).toBe('already_ran');
    const status = await latestLearningStatus(db, ORG_EMPTY);
    expect(status.latest?.day_key).toBe('2026-12-30');
    expect(status.corpus_total).toBe(0);
  });

  it('pełny cykl liczy rozliczenia i dopływ, a następna doba nie duplikuje korpusu', async () => {
    // Świeże, nierozliczone jeszcze pozycje dla tej organizacji
    // (wcześniejsze testy rozliczyły swoje własne):
    const task = await seedBrainTask(ORG);
    await seedBrainForecast(ORG, task, true);
    const missionId = uid('mission');
    await db
      .prepare(
        `INSERT INTO strategy_runs (id, organization_id, mission_id, task_type, chosen_variant, status, created_at, finished_at)
         VALUES (?, ?, ?, 'research', 'balanced', 'failed', ?, ?)`,
      )
      .bind(uid('run'), ORG, missionId, daysAgo(2), daysAgo(1))
      .run();
    await db
      .prepare(
        `INSERT INTO strategy_forecasts (id, organization_id, forecast_type, subject_key, mission_id, prediction_json, abstained, calibration_status, history_sample, status, created_at)
         VALUES (?, ?, 'mission_outcome', 'research:balanced', ?, ?, 0, 'tracking', 12, 'open', ?)`,
      )
      .bind(uid('sf'), ORG, missionId, JSON.stringify({ probability: 0.9, task_type: 'research', variant: 'balanced' }), daysAgo(2))
      .run();
    const scenForecastId = await seedModelForecast(ORG, { domain: 'scenario', dueDaysAgo: 1 });
    await db
      .prepare(
        `INSERT INTO core_scenarios (id, organization_id, area, title, situation, signals_json, probability, impact, status, generator_provider, generator_model, forecast_id, horizon_days, signal_hits, created_at, updated_at)
         VALUES (?, ?, 'core', 'Drugi scenariusz testowy', 'Sytuacja bez zdarzeń.', '[]', 0.4, 0.5, 'accepted', 'groq', 'llama', ?, 30, 0, ?, ?)`,
      )
      .bind(uid('scen'), ORG, scenForecastId, daysAgo(40), daysAgo(40))
      .run();
    const first = await runDailyLearningCycle(envTest(), ORG, { now: NOW });
    expect(first.status).toBe('completed');
    expect((first.report?.settled_brain ?? 0) + (first.report?.settled_strategy ?? 0) + (first.report?.settled_scenarios ?? 0)).toBeGreaterThanOrEqual(3);
    expect(first.report?.pending_unverifiable).toBeGreaterThanOrEqual(1);
    expect(first.report?.harvested_new).toBeGreaterThanOrEqual(1);
    const corpusAfterFirst = first.report?.corpus_total ?? 0;
    expect(corpusAfterFirst).toBeGreaterThanOrEqual(1);
    const second = await runDailyLearningCycle(envTest(), ORG, { now: NEXT_DAY });
    expect(second.status).toBe('completed');
    expect(second.report?.corpus_total).toBe(corpusAfterFirst + (second.report?.harvested_new ?? 0));
    // eksport JSONL: każda linia to rekord z messages jak w dataset_v*
    const jsonl = await corpusJsonl(db, ORG);
    const lines = jsonl.split('\n').filter(Boolean);
    expect(lines.length).toBe(corpusAfterFirst + (second.report?.harvested_new ?? 0));
    const parsed = JSON.parse(lines[0]!) as { messages: { role: string; content: string }[] };
    expect(parsed.messages[0]?.role).toBe('user');
    expect(parsed.messages[1]?.role).toBe('assistant');
  });
});
