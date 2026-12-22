import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  STARTER_SCENARIOS,
  TAIL_DAILY_RUN_CAP,
  assembleScenarioFacts,
  chatTurnTailFacts,
  createScenario,
  listScenarios,
  missionTailContextFacts,
  parseScenarioArray,
  runPredictionTail,
  runScenarioDetector,
  runScenarioGeneration,
  scenarioCalibrationSummary,
  seedStarterScenarios,
  settleExpiredScenarios,
  settleScenario,
  transitionScenario,
} from '../src/scenarios.js';
import { listModelForecasts, modelCalibrationCapital } from '../src/model-collective.js';
import type { Env } from '../src/providers.js';

/**
 * SILNIK SCENARIUSZY (docs/SCENARIOS.md; audyt workflow
 * 2026-12-22, P6) + doprecyzowanie właściciela 2026-12-22
 * 13:36: błędy nowych etapów workflow trafiają do REALNEGO
 * uczenia CORE, nie do logów. Ten plik dowodzi trzech
 * połączeń zwrotnych:
 *  (1) scenariusz = prognoza: utworzenie zakłada rekord
 *      model_forecasts (domena 'scenario', producent = model
 *      generatora), a rozliczenie liczy Brier przez
 *      settleModelForecast i ZMIENIA kapitał kalibracji
 *      generatora (modelCalibrationCapital) — po 5 rozliczeniach
 *      kapitał przechodzi z null (insufficient_data) w liczbę;
 *  (2) scenariusze niesprawdzone i przeoczenia detektora
 *      wracają jako rozliczalne błędy: okno bez zdarzenia =
 *      automatyczne not_occurred z Brierem, zdarzenie bez
 *      trafień detektora = detector_missed w rozliczeniu
 *      i w podsumowaniu kalibracji, które wraca do generatora
 *      jako fakt (scenario:history);
 *  (3) porażki tras przebiegów silnika są prawdziwymi turami:
 *      próby lądują w model_calls (degraded run: 429 Groq jest
 *      w księdze, a przebieg zapisuje status degraded z powodem
 *      — silnik nie udaje scenariuszy z odpowiedzi regułowej).
 * Sieć: wyłącznie lokalna fikstura HTTP (127.0.0.1) dla Groq;
 * zero płatnych tras, zero danych klientów.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';
let fixture: Server | undefined;
let fixtureBase = '';
let fixtureMode: 'json' | '429' = 'json';

const GENERATED_JSON = JSON.stringify([
  {
    title: 'Wyczerpanie puli Groq w godzinach szczytu',
    area: 'core',
    situation: 'Porażki tras Groq w księdze model_calls zapowiadają wyczerpanie puli przed końcem doby.',
    signals: ['provider:groq:failures_24h'],
    probability: 0.7,
    impact: 0.9,
    preparation: 'Przygotować komunikat degradacji i kolejność przełączeń na NVIDIA.',
  },
  {
    title: 'Scenariusz nielegalny (prawdopodobieństwo > 1)',
    area: 'core',
    situation: 'Ten rekord ma zostać odrzucony przez walidację silnika.',
    signals: [],
    probability: 2,
    impact: 0.5,
    preparation: 'Brak.',
  },
]);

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
    if (path.startsWith('/groq/')) {
      if (fixtureMode === '429') {
        res.writeHead(429);
        res.end(JSON.stringify({ error: { message: 'rate limited (fixture)' } }));
        return;
      }
      res.writeHead(200);
      res.end(
        JSON.stringify({
          choices: [{ message: { content: GENERATED_JSON } }],
          usage: { prompt_tokens: 120, completion_tokens: 90 },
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

  persistDir = mkdtempSync(join(tmpdir(), 'core-scenarios-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'scenarios-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'scenarios-test' },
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

const envTest = (extra: Record<string, unknown> = {}): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    CF_TEST_MODE: '1',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    ...extra,
  }) as unknown as Env;

const envFixture = (extra: Record<string, unknown> = {}): Env =>
  ({
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    WORKFLOW_STEPS_DAILY_LIMIT: '5000',
    GROQ_API_KEY: 'fixture-groq-key',
    GROQ_BASE_URL: `${fixtureBase}/groq`,
    ...extra,
  }) as unknown as Env;

async function seedModelCallFailure(org: string, provider: string, errorClass: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO model_calls (id, org_id, mission_id, step_id, agent_id, tier, track, provider, model, data_class, est_neurons, actual_neurons, est_cost_usd, status, error_class, prompt_hash, created_at)
       VALUES (?, ?, 'seed-mission', 'seed-step', 'CORE_CHAT', 'worker', 'core-chat', ?, 'seed-model', 'public', 0, NULL, NULL, 'error', ?, 'seedhash', ?)`,
    )
    .bind(crypto.randomUUID(), org, provider, errorClass, new Date().toISOString())
    .run();
}

describe('silnik scenariuszy: rejestr i wsad S1–S5', () => {
  it('seedStarterScenarios wsadza 5 scenariuszy z powiązanymi prognozami kalibracji; drugi wsad jest no-op', async () => {
    const org = 'org-scen-seed';
    expect(await seedStarterScenarios(db, org)).toBe(5);
    expect(await seedStarterScenarios(db, org)).toBe(0);
    const scenarios = await listScenarios(db, org);
    expect(scenarios.length).toBe(5);
    expect(scenarios.map((s) => s.title).sort()).toEqual(STARTER_SCENARIOS.map((s) => s.title).sort());
    for (const s of scenarios) {
      expect(s.status).toBe('proposed');
      expect(s.generator_provider).toBe('groq');
      expect(s.generator_model).toBe('openai/gpt-oss-120b');
      expect(s.forecast_id).toBeTruthy();
      expect(s.facts_hash).toBeTruthy();
    }
    const forecasts = await listModelForecasts(db, org, 'open');
    expect(forecasts.length).toBe(5);
    expect(forecasts.every((f) => f.domain === 'scenario')).toBe(true);
  });

  it('createScenario odrzuca scenariusz bez producenta i z prawdopodobieństwem spoza [0,1]', async () => {
    const org = 'org-scen-validate';
    await expect(
      createScenario(db, { organizationId: org, title: 'X', situation: 'Y', probability: 1.5, impact: 0.5, generatorProvider: 'groq', generatorModel: 'm' }),
    ).rejects.toThrow(/probability/);
    await expect(
      createScenario(db, { organizationId: org, title: 'X', situation: 'Y', probability: 0.5, impact: 0.5, generatorProvider: '', generatorModel: '' }),
    ).rejects.toThrow(/producer/);
    expect((await listScenarios(db, org)).length).toBe(0);
  });

  it('bramka właściciela: proposed → accepted → prepared działa; proposed → prepared i ruch po rozliczeniu są odrzucane', async () => {
    const org = 'org-scen-transitions';
    const s = await createScenario(db, {
      organizationId: org,
      title: 'Scenariusz bramki',
      situation: 'Opis sytuacji testowej.',
      probability: 0.5,
      impact: 0.5,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    await expect(transitionScenario(db, { organizationId: org, scenarioId: s.id, to: 'prepared' })).rejects.toThrow(/not allowed/);
    expect((await transitionScenario(db, { organizationId: org, scenarioId: s.id, to: 'accepted' })).status).toBe('accepted');
    expect((await transitionScenario(db, { organizationId: org, scenarioId: s.id, to: 'prepared' })).status).toBe('prepared');
    await settleScenario(db, { organizationId: org, scenarioId: s.id, outcome: 'not_occurred' });
    await expect(transitionScenario(db, { organizationId: org, scenarioId: s.id, to: 'accepted' })).rejects.toThrow(/not allowed/);
  });
});

describe('silnik scenariuszy: rozliczenie zasila kalibrację (pętla uczenia)', () => {
  it('5 rozliczeń scenariuszy zmienia kapitał generatora w domenie scenario z null w liczbę (Brier)', async () => {
    const org = 'org-scen-capital';
    const mk = (title: string, probability: number) =>
      createScenario(db, {
        organizationId: org,
        title,
        situation: `Sytuacja testowa: ${title}`,
        probability,
        impact: 0.5,
        generatorProvider: 'groq',
        generatorModel: 'openai/gpt-oss-20b',
      });
    const s1 = await mk('K1', 0.9);
    const s2 = await mk('K2', 0.9);
    const s3 = await mk('K3', 0.2);
    const s4 = await mk('K4', 0.2);
    const s5 = await mk('K5', 0.5);
    // 4 rozliczenia: próbka poniżej minimum (5) — kapitał nadal null.
    expect((await settleScenario(db, { organizationId: org, scenarioId: s1.id, outcome: 'occurred' })).brier_score).toBeCloseTo(0.01, 6);
    await settleScenario(db, { organizationId: org, scenarioId: s2.id, outcome: 'occurred' });
    await settleScenario(db, { organizationId: org, scenarioId: s3.id, outcome: 'not_occurred' });
    // occurred_differently liczy się jak nietrafienie (0) — forma była błędna.
    expect((await settleScenario(db, { organizationId: org, scenarioId: s4.id, outcome: 'occurred_differently' })).brier_score).toBeCloseTo(0.04, 6);
    let capital = await modelCalibrationCapital(db, org);
    expect(capital.by_model_domain['groq/openai/gpt-oss-20b|scenario']?.capital).toBeNull();
    expect(capital.by_model_domain['groq/openai/gpt-oss-20b|scenario']?.calibration_status).toBe('insufficient_data');
    // 5. rozliczenie domyka próbkę: śr. Brier = (0.01+0.01+0.04+0.04+0.25)/5 = 0.07 → kapitał 72.
    await settleScenario(db, { organizationId: org, scenarioId: s5.id, outcome: 'not_occurred' });
    capital = await modelCalibrationCapital(db, org);
    const view = capital.by_model_domain['groq/openai/gpt-oss-20b|scenario'];
    expect(view?.calibration_status).toBe('tracking');
    expect(view?.mean_brier).toBeCloseTo(0.07, 4);
    expect(view?.capital).toBe(72);
    // Podsumowanie silnika widzi ten sam kapitał (wraca do generatora jako fakt).
    const summary = await scenarioCalibrationSummary(db, org);
    expect(summary.settled).toBe(5);
    expect(summary.capital_by_model['groq/openai/gpt-oss-20b']).toBe(72);
    const facts = await assembleScenarioFacts(db, org);
    const historyFact = facts.facts.find((f) => f.key === 'scenario:history');
    expect(historyFact).toBeTruthy();
    expect(historyFact!.text).toContain('rozliczonych 5');
  }, 60_000);

  it('zdarzenie bez trafień detektora rozlicza się z detector_missed=1 i wraca do podsumowania; zdarzenie po sygnale — bez flagi', async () => {
    const org = 'org-scen-missed';
    const blind = await createScenario(db, {
      organizationId: org,
      title: 'Zdarzenie ślepe dla detektora',
      situation: 'Sygnały celowo puste — detektor nie ma czego zapalić.',
      signals: [],
      probability: 0.3,
      impact: 0.4,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    const missed = await settleScenario(db, { organizationId: org, scenarioId: blind.id, outcome: 'occurred' });
    expect(missed.detector_missed).toBe(true);
    expect(missed.scenario.detector_missed).toBe(1);

    const seen = await createScenario(db, {
      organizationId: org,
      title: 'Zdarzenie po sygnale',
      situation: 'Detektor zapalił sygnał przed zdarzeniem.',
      signals: ['provider:groq:failures_24h'],
      probability: 0.6,
      impact: 0.4,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    await db.prepare('UPDATE core_scenarios SET signal_hits = 2 WHERE id = ?').bind(seen.id).run();
    const hit = await settleScenario(db, { organizationId: org, scenarioId: seen.id, outcome: 'occurred' });
    expect(hit.detector_missed).toBe(false);
    const summary = await scenarioCalibrationSummary(db, org);
    expect(summary.detector_missed).toBe(1);
  });

  it('okno bez zdarzenia i bez sygnałów: automatyczne not_occurred z Brierem; scenariusz z sygnałami czeka na fakt', async () => {
    const org = 'org-scen-expired';
    const quiet = await createScenario(db, {
      organizationId: org,
      title: 'Cichy scenariusz po horyzoncie',
      situation: 'Nic się nie wydarzyło w oknie.',
      probability: 0.8,
      impact: 0.3,
      horizonDays: 1,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    const loud = await createScenario(db, {
      organizationId: org,
      title: 'Scenariusz z sygnałami po horyzoncie',
      situation: 'Sygnały się zapaliły — automatu nie wolno rozliczać.',
      probability: 0.8,
      impact: 0.3,
      horizonDays: 1,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    await db.prepare("UPDATE core_scenarios SET created_at = '2026-12-19T00:00:00.000Z' WHERE organization_id = ?").bind(org).run();
    await db.prepare('UPDATE core_scenarios SET signal_hits = 1 WHERE id = ?').bind(loud.id).run();
    const sweep = await settleExpiredScenarios(db, org, new Date('2026-12-22T00:00:00.000Z'));
    expect(sweep.settled).toBe(1);
    expect(sweep.awaiting_fact).toBe(1);
    const settled = await listScenarios(db, org, 'settled');
    expect(settled.length).toBe(1);
    expect(settled[0]!.id).toBe(quiet.id);
    expect(settled[0]!.outcome).toBe('not_occurred');
    const forecasts = await listModelForecasts(db, org, 'settled');
    expect(forecasts.length).toBe(1);
    expect(forecasts[0]!.brier_score).toBeCloseTo(0.64, 6);
  });
});

describe('silnik scenariuszy: detektor dopasowania sytuacji', () => {
  it('sygnał z księgi model_calls zapala scenariusz (wiersz trafienia + licznik); wysoki skutek = eskalacja', async () => {
    const org = 'org-scen-detector';
    await seedModelCallFailure(org, 'groq', 'http_error');
    await seedModelCallFailure(org, 'groq', 'empty_response');
    const watched = await createScenario(db, {
      organizationId: org,
      title: 'Obserwowane porażki Groq',
      situation: 'Scenariusz kluczowany na porażki tras Groq.',
      signals: ['provider:groq:failures_24h'],
      probability: 0.6,
      impact: 0.9,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    const other = await createScenario(db, {
      organizationId: org,
      title: 'Scenariusz bez pokrycia w faktach',
      situation: 'Sygnał spoza bieżącej sytuacji.',
      signals: ['pool:nvidia:exhausted'],
      probability: 0.6,
      impact: 0.2,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-20b',
    });
    const result = await runScenarioDetector(db, org);
    expect(result.hits.map((h) => h.scenario_id)).toEqual([watched.id]);
    expect(result.escalations.map((h) => h.scenario_id)).toEqual([watched.id]);
    const rows = await db.prepare('SELECT * FROM core_scenario_signals WHERE scenario_id = ?').bind(watched.id).all<{ signal_key: string }>();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0]!.signal_key).toBe('provider:groq:failures_24h');
    const after = (await listScenarios(db, org)).find((s) => s.id === watched.id);
    expect(after?.signal_hits).toBe(1);
    expect(after?.signals_fired_at).toBeTruthy();
    expect(after?.status).toBe('proposed');
    const untouched = (await listScenarios(db, org)).find((s) => s.id === other.id);
    expect(untouched?.signal_hits).toBe(0);
  });
});

describe('silnik scenariuszy: generator na faktach (bramki i księga)', () => {
  it('brak faktów = brak wywołania modelu: przebieg skipped/no_facts, zero prób w model_calls', async () => {
    const org = 'org-scen-nofacts';
    const result = await runScenarioGeneration(envTest(), org);
    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('no_facts');
    expect(result.seeded).toBe(5);
    expect(result.created.length).toBe(0);
    const calls = await db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE mission_id LIKE 'scenario-gen:%'").first<{ n: number }>();
    expect(Number(calls?.n ?? 0)).toBe(0);
    const run = await db.prepare("SELECT * FROM core_scenario_runs WHERE organization_id = ? AND kind = 'generation'").bind(org).first<{ status: string; reason: string }>();
    expect(run?.status).toBe('skipped');
    expect(run?.reason).toBe('no_facts');
  }, 60_000);

  it('generacja na faktach: model LEKKI tworzy zwalidowane scenariusze z prognozami; nielegalny rekord odpada; tura jest w model_calls', async () => {
    fixtureMode = 'json';
    const org = 'org-scen-gen';
    await seedModelCallFailure(org, 'groq', 'http_error');
    const result = await runScenarioGeneration(envFixture(), org);
    expect(result.status).toBe('completed');
    expect(result.weight_class).toBe('light');
    expect(result.created.length).toBe(1);
    expect(result.dropped).toBe(1);
    const created = result.created[0]!;
    expect(created.title).toBe('Wyczerpanie puli Groq w godzinach szczytu');
    expect(created.generator_provider).toBe('groq');
    expect(created.generator_model).toBe('openai/gpt-oss-20b');
    expect(created.forecast_id).toBeTruthy();
    expect(created.facts_hash).toBeTruthy();
    const forecasts = await listModelForecasts(db, org, 'open');
    const linked = forecasts.find((f) => f.id === created.forecast_id);
    expect(linked?.domain).toBe('scenario');
    expect(linked?.model).toBe('openai/gpt-oss-20b');
    // Przebieg jest prawdziwą turą: próba siedzi w księdze model_calls.
    const calls = await db
      .prepare("SELECT * FROM model_calls WHERE mission_id LIKE 'scenario-gen:%' AND org_id = ?")
      .bind(org)
      .all<{ model: string; status: string }>();
    expect(calls.results.length).toBeGreaterThan(0);
    expect(calls.results[0]!.model).toBe('openai/gpt-oss-20b');
    expect(calls.results[0]!.status).toBe('ok');
    const run = await db.prepare("SELECT * FROM core_scenario_runs WHERE organization_id = ? AND kind = 'generation' AND status = 'completed'").bind(org).first<{ scenarios_created: number; weight_class: string }>();
    expect(run?.scenarios_created).toBe(1);
    expect(run?.weight_class).toBe('light');
  }, 60_000);

  it('porażka trasy w przebiegu generacji: degraded (nie udaje scenariuszy), a 429 jest w model_calls dla optymalizatora', async () => {
    fixtureMode = '429';
    const org = 'org-scen-degraded';
    await seedModelCallFailure(org, 'workers-ai', 'empty_response');
    const result = await runScenarioGeneration(envFixture(), org);
    expect(result.status).toBe('degraded');
    expect(result.created.length).toBe(0);
    // Tylko wsad startowy — żaden scenariusz nie powstał z odpowiedzi regułowej.
    expect((await listScenarios(db, org)).length).toBe(5);
    const run = await db.prepare("SELECT * FROM core_scenario_runs WHERE organization_id = ? AND kind = 'generation'").bind(org).first<{ status: string; reason: string }>();
    expect(run?.status).toBe('degraded');
    expect(run?.reason).toBe('served_by_rules');
    const failed = await db
      .prepare("SELECT * FROM model_calls WHERE mission_id LIKE 'scenario-gen:%' AND org_id = ? AND status = 'error'")
      .bind(org)
      .all<{ provider: string; error_class: string | null }>();
    expect(failed.results.length).toBeGreaterThan(0);
    expect(failed.results[0]!.provider).toBe('groq');
    fixtureMode = 'json';
  }, 60_000);

  it('parseScenarioArray: śmieci i nielegalne rekordy odpadają, legalne przechodzą', () => {
    expect(parseScenarioArray('brak json').items).toEqual([]);
    expect(parseScenarioArray('[{"title":"A","situation":"B","probability":0.5,"impact":0.5}]').items.length).toBe(1);
    const mixed = parseScenarioArray('[{"title":"A","situation":"B","probability":0.5,"impact":0.5},{"title":"","situation":"B","probability":0.5,"impact":0.5},{"title":"C","situation":"D","probability":7,"impact":0.5}]');
    expect(mixed.items.length).toBe(1);
    expect(mixed.dropped).toBe(2);
  });
});

describe('ogon przewidywania: koniec przepływu, propozycje, budżet, nauka', () => {
  it('fakty kontekstu tury: czysta tura bez narzędzi nie daje nic; degradacja i narzędzia dają fakty merytoryczne', () => {
    expect(chatTurnTailFacts({ status: 'completed', served_by: 'model', provider: 'groq', model: 'm', toolsUsed: [] })).toEqual([]);
    const degraded = chatTurnTailFacts({ status: 'completed', served_by: 'rules', toolsUsed: [] });
    expect(degraded.length).toBe(1);
    expect(degraded[0]!.key).toBe('tail:turn_degraded');
    expect(degraded[0]!.substantive).toBe(true);
    const withTools = chatTurnTailFacts({ status: 'completed', served_by: 'model', toolsUsed: [{ name: 'saldo_faktura' }, { name: 'saldo_faktura' }] });
    expect(withTools.length).toBe(1);
    expect(withTools[0]!.key).toBe('tail:turn_tools');
    expect(withTools[0]!.text).toContain('saldo_faktura');
  });

  it('ogon po zdegradowanej turze: tworzy propozycje (proposed) modelem lekkim, przebieg kind=tail, tura w model_calls pod sesją scenario-tail', async () => {
    fixtureMode = 'json';
    const org = 'org-tail-turn';
    const result = await runPredictionTail(envFixture(), org, {
      source: 'chat_turn',
      sourceId: 'sess-tail-1',
      contextFacts: chatTurnTailFacts({ status: 'completed', served_by: 'rules', toolsUsed: [] }),
    });
    expect(result.status).toBe('completed');
    expect(result.created.length).toBe(1);
    expect(result.created[0]!.status).toBe('proposed');
    expect(result.created[0]!.generator_model).toBe('openai/gpt-oss-20b');
    const run = await db.prepare("SELECT * FROM core_scenario_runs WHERE organization_id = ? AND kind = 'tail'").bind(org).first<{ status: string; detail_json: string }>();
    expect(run?.status).toBe('completed');
    expect(JSON.parse(run!.detail_json)).toMatchObject({ source: 'chat_turn', source_id: 'sess-tail-1' });
    const calls = await db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE mission_id LIKE 'scenario-tail:%' AND org_id = ?").bind(org).first<{ n: number }>();
    expect(Number(calls?.n ?? 0)).toBeGreaterThan(0);
  }, 60_000);

  it('ogon bez faktów: skipped/no_facts, zero wywołań, a pominięcie księguje się raz dziennie (nie po każdej turze)', async () => {
    const org = 'org-tail-quiet';
    const ctx = { source: 'chat_turn' as const, sourceId: 'sess-quiet', contextFacts: chatTurnTailFacts({ status: 'completed', served_by: 'model', toolsUsed: [] }) };
    expect((await runPredictionTail(envTest(), org, ctx)).status).toBe('skipped');
    expect((await runPredictionTail(envTest(), org, ctx)).reason).toBe('no_facts');
    const runs = await db.prepare("SELECT COUNT(*) AS n FROM core_scenario_runs WHERE organization_id = ? AND kind = 'tail' AND status = 'skipped'").bind(org).first<{ n: number }>();
    expect(Number(runs?.n ?? 0)).toBe(1);
    const calls = await db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE mission_id LIKE 'scenario-tail:%' AND org_id = ?").bind(org).first<{ n: number }>();
    expect(Number(calls?.n ?? 0)).toBe(0);
  }, 60_000);

  it('kap dzienny ogona: po limicie przebiegów wołających modele ogon milknie z powodem daily_cap', async () => {
    const org = 'org-tail-cap';
    const today = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < TAIL_DAILY_RUN_CAP; i++) {
      await db
        .prepare("INSERT INTO core_scenario_runs (id, organization_id, kind, status, created_at) VALUES (?, ?, 'tail', 'completed', ?)")
        .bind(crypto.randomUUID(), org, `${today}T0${i}:00:00.000Z`)
        .run();
    }
    const result = await runPredictionTail(envFixture(), org, {
      source: 'chat_turn',
      sourceId: 'sess-cap',
      contextFacts: chatTurnTailFacts({ status: 'failed', toolsUsed: [] }),
    });
    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('daily_cap');
    expect(result.created.length).toBe(0);
  }, 60_000);

  it('ogon po misji: kontekst buduje się z wierszy misji (porażka + martwy krok skutkowy = fakt merytoryczny) i przebieg tworzy propozycje', async () => {
    fixtureMode = 'json';
    const org = 'org-tail-mission';
    const now = new Date().toISOString();
    await db
      .prepare("INSERT INTO missions (id, organization_id, template_key, title, status, error, steps_total, budget_day, created_at, updated_at, finished_at) VALUES ('mis-tail-1', ?, 'smoke', 'Misja ogona', 'failed', 'provider_timeout', 2, ?, ?, ?, ?)")
      .bind(org, now.slice(0, 10), now, now, now)
      .run();
    await db
      .prepare("INSERT INTO mission_steps (id, mission_id, organization_id, seq, step_key, agent_id, kind, status, error, created_at, updated_at) VALUES ('stp-tail-1', 'mis-tail-1', ?, 1, 's1', 'CORE', 'provider', 'dead', 'timeout', ?, ?)")
      .bind(org, now, now)
      .run();
    await db
      .prepare("INSERT INTO mission_steps (id, mission_id, organization_id, seq, step_key, agent_id, kind, status, created_at, updated_at) VALUES ('stp-tail-2', 'mis-tail-1', ?, 2, 's2', 'CORE', 'local', 'done', ?, ?)")
      .bind(org, now, now)
      .run();
    const facts = await missionTailContextFacts(db, 'mis-tail-1');
    expect(facts.length).toBe(1);
    expect(facts[0]!.substantive).toBe(true);
    expect(facts[0]!.text).toContain('Misja ogona');
    expect(facts[0]!.text).toContain('provider_timeout');
    const result = await runPredictionTail(envFixture(), org, { source: 'mission', sourceId: 'mis-tail-1' });
    expect(result.status).toBe('completed');
    expect(result.created.length).toBe(1);
    expect(result.created[0]!.status).toBe('proposed');
    const run = await db.prepare("SELECT * FROM core_scenario_runs WHERE organization_id = ? AND kind = 'tail' AND status = 'completed'").bind(org).first<{ detail_json: string }>();
    expect(JSON.parse(run!.detail_json)).toMatchObject({ source: 'mission', source_id: 'mis-tail-1' });
  }, 60_000);

  it('brak puli w ogóle: degraded ladder_unconfigured bez ani jednej próby — księga nie dostaje fikcyjnych wywołań', async () => {
    const org = 'org-tail-nopool';
    const bareEnv = { DB: db, ALLOW_PRIVATE_TARGETS: 'true', WORKFLOW_STEPS_DAILY_LIMIT: '5000' } as unknown as Env;
    const result = await runPredictionTail(bareEnv, org, {
      source: 'chat_turn',
      sourceId: 'sess-nopool',
      contextFacts: chatTurnTailFacts({ status: 'failed', toolsUsed: [] }),
    });
    expect(result.status).toBe('degraded');
    expect(result.reason).toBe('ladder_unconfigured');
    expect(result.created.length).toBe(0);
    const run = await db.prepare("SELECT * FROM core_scenario_runs WHERE organization_id = ? AND kind = 'tail'").bind(org).first<{ status: string; reason: string }>();
    expect(run?.status).toBe('degraded');
    expect(run?.reason).toBe('ladder_unconfigured');
    const calls = await db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE mission_id LIKE 'scenario-tail:%' AND org_id = ?").bind(org).first<{ n: number }>();
    expect(Number(calls?.n ?? 0)).toBe(0);
  }, 60_000);

  it('porażka trasy ogona: degraded, zero propozycji, a próba jest w model_calls (ogon nie jest ślepą uliczką optymalizatora)', async () => {
    fixtureMode = '429';
    const org = 'org-tail-degraded';
    const result = await runPredictionTail(envFixture(), org, {
      source: 'chat_turn',
      sourceId: 'sess-deg',
      contextFacts: chatTurnTailFacts({ status: 'completed', served_by: 'cache', toolsUsed: [] }),
    });
    expect(result.status).toBe('degraded');
    expect(result.created.length).toBe(0);
    expect((await listScenarios(db, org)).length).toBe(0);
    const run = await db.prepare("SELECT * FROM core_scenario_runs WHERE organization_id = ? AND kind = 'tail'").bind(org).first<{ status: string; reason: string }>();
    expect(run?.status).toBe('degraded');
    const failed = await db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE mission_id LIKE 'scenario-tail:%' AND org_id = ? AND status = 'error'").bind(org).first<{ n: number }>();
    expect(Number(failed?.n ?? 0)).toBeGreaterThan(0);
    fixtureMode = 'json';
  }, 60_000);
});
