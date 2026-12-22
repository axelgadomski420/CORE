import { appendAudit, newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';
import { runChatTurn, chatProviderStatus, CHAT_CHAIN } from './core-models.js';
import { getPoolSnapshot } from './llm-optimizer.js';
import { forecastPoolSkips } from './forecast.js';
import { quotaExhaustion } from './quota-degradation.js';
import { modelCalibrationCapital, recordModelForecast, settleModelForecast } from './model-collective.js';
import { estimateTextTokens, LIGHT_INPUT_MAX_TOKENS, type TaskWeightClass } from './token-economy.js';
import { recordCapabilityGap } from './capability-gaps.js';
import type { Env } from './providers.js';

/**
 * SILNIK SCENARIUSZY (decyzja właściciela 2026-12-22 10:14;
 * projekt: docs/SCENARIOS.md; audyt workflow 2026-12-22,
 * przyrost P6). Najtańsze modele CORE wymyślają scenariusze
 * przyszłych sytuacji i przygotowują ich załatwienie, ZANIM
 * sytuacja stanie się problemem; kalibracja rozlicza
 * scenariusze tak, jak rozlicza prognozy.
 *
 * Zasady twarde (docs/SCENARIOS.md §1 i §4, doprecyzowanie
 * właściciela 2026-12-22 13:36):
 *
 *  1. FAKTY ALBO NIC. Generator dostaje wyłącznie fakty
 *     o stanie systemu (telemetria pul, porażki tras z księgi
 *     model_calls, prognozy wyczerpania, incydenty, stan
 *     konfiguracji łańcucha, historię rozliczeń scenariuszy).
 *     Brak faktów MERYTORYCZNYCH (sama linia bazowa pul to
 *     kontekst, nie fakt — patrz ScenarioFact.substantive) =
 *     przebieg pominięty z powodem 'no_facts' — silnik NIE
 *     woła modelu z otwartym promptem (pomiar wsadu S1–S5:
 *     otwarty prompt = odmowa modeli; scenariusz bez
 *     uziemienia nie wchodzi do rejestru).
 *
 *  2. TYLKO NAJTAŃSZA KLASA. Generacja idzie zwykłą turą
 *     czatu (runChatTurn) z krótkim promptem systemowym
 *     i faktami przyciętymi do budżetu klasy lekkiej — serwuje
 *     ją mały model pierwszego zdrowego dostawcy. Przebieg
 *     zapisuje weight_class z wyniku tury: ekonomia jest
 *     mierzona, nie deklarowana.
 *
 *  3. KAŻDY BŁĄD WRACA DO UCZENIA, NIE DO LOGÓW. Przebieg
 *     generacji jest prawdziwą turą: każda próba dostawcy
 *     (pustka, 429, cooldown, odmowa) ląduje w model_calls
 *     i telemetrii llmOptimizer (recordUsage w runChatTurn),
 *     więc optymalizator tras uczy się na porażkach ogona
 *     i silnika tak samo, jak na porażkach rozmów. Sam
 *     scenariusz jest PROGNOZĄ: przy utworzeniu dostaje
 *     powiązany rekord model_forecasts (domena 'scenario',
 *     producent = model generatora), a rozliczenie idzie
 *     przez settleModelForecast — Brier zmienia kapitał
 *     generatora w domenie 'scenario' (modelCalibrationCapital),
 *     a podsumowanie rozliczeń wraca do generatora jako fakt
 *     kontekstowy następnych przebiegów (lekcja wprost).
 *
 *  4. SCENARIUSZ JEST PROPOZYCJĄ. Status 'proposed' jest
 *     martwy decyzyjnie jak propozycje pamięci: scenariusz
 *     niczego nie zmienia i niczego nie wykonuje — także
 *     przygotowanie jest planem/materiałem, nie działaniem.
 *     Zero działań nieodwracalnych, wydatków, wysyłek i obejść
 *     bramek (docs/SCENARIOS.md §4).
 *
 *  5. NIC NIE ZNIKA. Scenariusz, który się nie wydarzył,
 *     rozlicza się po oknie jako not_occurred (Brier od jego
 *     prawdopodobieństwa). Zdarzenie, którego detektor nie
 *     zapalił, rozlicza się z flagą detector_missed — to jest
 *     rozliczalny błąd predykcji warstwy detekcji i wraca do
 *     kalibracji oraz do faktów generatora. Scenariusze,
 *     których sygnały się zapaliły, NIE są rozliczane
 *     automatem po oknie (sygnał ≠ zdarzenie) — czekają na
 *     jawne rozliczenie z faktem.
 */

export const SCENARIO_DOMAIN = 'scenario';
/** The two model-calling run kinds in the runs ledger:
 * periodic generation and the prediction tail. */
export type ScenarioRunKind = 'generation' | 'tail';
/** Kap przebiegów generacji, które realnie wołają modele,
 * na organizację i dobę (UTC) — po kapie silnik milknie do
 * następnej doby, zamiast konkurować o pulę z rozmowami
 * (docs/SCENARIOS.md §1: własny, mały kap puli silnika). */
export const SCENARIO_GENERATION_DAILY_RUN_CAP = 2;
/** Maksimum scenariuszy z jednego przebiegu generacji. */
export const SCENARIO_PER_RUN_CAP = 5;
/** Skutek, od którego trafienie detektora jest eskalacją
 * (pojedynczy komunikat z gotowym planem, nie goły alarm —
 * zasada ciszy poza wysokim skutkiem, docs/SCENARIOS.md §4). */
export const SCENARIO_HIGH_IMPACT = 0.7;
export const SCENARIO_AREAS: readonly string[] = ['core', 'saldo', 'halo', 'lens', 'legal', 'store', 'ekosystem'];
const SCENARIO_CRITERION =
  'Rozliczenie przy końcu okna scenariusza: occurred = sytuacja wydarzyła się naprawdę (fakt operacyjny albo trafienie sygnału potwierdzone zdarzeniem); not_occurred = okno minęło bez zdarzenia; occurred_differently = sytuacja wydarzyła się w innej formie niż opisana (prognoza chybiona co do formy — Brier liczony jak za nietrafienie).';

export type ScenarioStatus = 'proposed' | 'accepted' | 'rejected' | 'prepared' | 'settled';
export type ScenarioOutcome = 'occurred' | 'not_occurred' | 'occurred_differently';

export interface ScenarioRow {
  id: string;
  organization_id: string;
  area: string;
  title: string;
  situation: string;
  signals_json: string;
  probability: number;
  impact: number;
  preparation: string | null;
  status: ScenarioStatus;
  generator_provider: string;
  generator_model: string;
  facts_hash: string | null;
  forecast_id: string | null;
  horizon_days: number;
  signal_hits: number;
  signals_fired_at: string | null;
  outcome: ScenarioOutcome | null;
  detector_missed: number;
  settle_note: string | null;
  settled_at: string | null;
  created_at: string;
  updated_at: string;
}

export function scenarioSignals(row: ScenarioRow): string[] {
  try {
    const parsed = JSON.parse(row.signals_json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

// ------------------------------------------------------------ registry

function clampProbability(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function cleanSignals(input: readonly string[] | undefined): string[] {
  if (!input) return [];
  const out: string[] = [];
  for (const s of input) {
    const key = typeof s === 'string' ? s.trim() : '';
    if (key && !out.includes(key)) out.push(key);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Create a scenario AND its linked calibration forecast. The
 * pair is the unit of the learning loop: the scenario is the
 * readable artefact, the forecast (domain 'scenario', producer
 * = the generating model) is what settlement scores. A
 * scenario without a named producer is refused — it could
 * never earn or lose capital, exactly like a forecast without
 * a criterion (recordModelForecast's own rule).
 */
export async function createScenario(
  db: D1Database,
  input: {
    organizationId: string;
    area?: string;
    title: string;
    situation: string;
    signals?: readonly string[];
    probability: number;
    impact: number;
    preparation?: string | null;
    generatorProvider: string;
    generatorModel: string;
    factsHash?: string | null;
    horizonDays?: number;
  },
): Promise<ScenarioRow> {
  const title = (input.title ?? '').trim();
  const situation = (input.situation ?? '').trim();
  if (!title) throw new Error('scenario: title is required');
  if (!situation) throw new Error('scenario: situation is required — a scenario without a described situation is a headline, not a prediction');
  if (!input.generatorProvider || !input.generatorModel) throw new Error('scenario: generator provider and model (the producer) are required');
  const probability = clampProbability(input.probability);
  if (probability === null) throw new Error('scenario: probability must be a number in [0, 1]');
  const impact = clampProbability(input.impact);
  if (impact === null) throw new Error('scenario: impact must be a number in [0, 1]');
  const area = input.area && SCENARIO_AREAS.includes(input.area) ? input.area : 'core';
  const horizonDays = Math.min(365, Math.max(1, Math.floor(input.horizonDays ?? 30)));
  const now = nowIso();
  const dueAt = new Date(Date.parse(now) + horizonDays * 86_400_000).toISOString();
  const forecast = await recordModelForecast(db, {
    organizationId: input.organizationId,
    provider: input.generatorProvider,
    model: input.generatorModel,
    domain: SCENARIO_DOMAIN,
    claim: `${title} — ${situation}`,
    probability,
    dueAt,
    criterion: SCENARIO_CRITERION,
  });
  const row: ScenarioRow = {
    id: newId(),
    organization_id: input.organizationId,
    area,
    title: title.slice(0, 300),
    situation: situation.slice(0, 2000),
    signals_json: JSON.stringify(cleanSignals(input.signals)),
    probability,
    impact,
    preparation: input.preparation ? String(input.preparation).slice(0, 2000) : null,
    status: 'proposed',
    generator_provider: input.generatorProvider,
    generator_model: input.generatorModel,
    facts_hash: input.factsHash ?? null,
    forecast_id: forecast.id,
    horizon_days: horizonDays,
    signal_hits: 0,
    signals_fired_at: null,
    outcome: null,
    detector_missed: 0,
    settle_note: null,
    settled_at: null,
    created_at: now,
    updated_at: now,
  };
  await db
    .prepare(
      `INSERT INTO core_scenarios (id, organization_id, area, title, situation, signals_json, probability, impact, preparation, status,
         generator_provider, generator_model, facts_hash, forecast_id, horizon_days, signal_hits, signals_fired_at, outcome,
         detector_missed, settle_note, settled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, 0, NULL, NULL, 0, NULL, NULL, ?, ?)`,
    )
    .bind(
      row.id,
      row.organization_id,
      row.area,
      row.title,
      row.situation,
      row.signals_json,
      row.probability,
      row.impact,
      row.preparation,
      row.generator_provider,
      row.generator_model,
      row.facts_hash,
      row.forecast_id,
      row.horizon_days,
      row.created_at,
      row.updated_at,
    )
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'core.scenario_created',
    entityType: 'core_scenario',
    entityId: row.id,
    metadata: { area: row.area, title: row.title, probability, impact, generator: `${row.generator_provider}/${row.generator_model}`, forecast_id: row.forecast_id },
  }).catch(() => undefined);
  return row;
}

export async function getScenario(db: D1Database, organizationId: string, scenarioId: string): Promise<ScenarioRow | null> {
  const row = await db
    .prepare('SELECT * FROM core_scenarios WHERE organization_id = ? AND id = ?')
    .bind(organizationId, scenarioId)
    .first<ScenarioRow>();
  return row ?? null;
}

export async function listScenarios(db: D1Database, organizationId: string, status?: ScenarioStatus): Promise<ScenarioRow[]> {
  const query = status
    ? db.prepare('SELECT * FROM core_scenarios WHERE organization_id = ? AND status = ? ORDER BY created_at DESC LIMIT 200').bind(organizationId, status)
    : db.prepare('SELECT * FROM core_scenarios WHERE organization_id = ? ORDER BY created_at DESC LIMIT 200').bind(organizationId);
  const { results } = await query.all<ScenarioRow>();
  return results;
}

const SCENARIO_TRANSITIONS: Record<string, readonly ScenarioStatus[]> = {
  proposed: ['accepted', 'rejected'],
  accepted: ['prepared'],
  prepared: [],
  rejected: [],
  settled: [],
};

/** Owner-gate transitions: proposed → accepted/rejected,
 * accepted → prepared. Settlement is NOT a transition here —
 * it goes through settleScenario (it must score the forecast). */
export async function transitionScenario(
  db: D1Database,
  input: { organizationId: string; scenarioId: string; to: 'accepted' | 'rejected' | 'prepared' },
): Promise<ScenarioRow> {
  const row = await getScenario(db, input.organizationId, input.scenarioId);
  if (!row) throw new Error('scenario: not found');
  const allowed = SCENARIO_TRANSITIONS[row.status] ?? [];
  if (!allowed.includes(input.to)) throw new Error(`scenario: transition ${row.status} -> ${input.to} is not allowed`);
  const now = nowIso();
  await db
    .prepare('UPDATE core_scenarios SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
    .bind(input.to, now, row.id, row.status)
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'core.scenario_transition',
    entityType: 'core_scenario',
    entityId: row.id,
    metadata: { from: row.status, to: input.to, title: row.title },
  }).catch(() => undefined);
  return { ...row, status: input.to, updated_at: now };
}

// ------------------------------------------------------------ facts

export interface ScenarioFact {
  /** Machine key — the vocabulary detector signals use. */
  key: string;
  /** Human line the generator reads. */
  text: string;
  /** A SUBSTANTIVE fact describes something that happened or
   * is measurably off (failures, exhaustion, an unconfigured
   * slot, an open incident, settlement history) — it can ground
   * a scenario. The 'chain:pools' baseline is context only
   * (substantive: false): the pool snapshot is registry-shaped
   * and exists even for an organization with zero telemetry, so
   * letting the baseline unlock generation would make the
   * no-facts gate unreachable — a healthy, silent system is
   * the empty-prompt case in substance, and the generator must
   * refuse it exactly the same way. */
  substantive: boolean;
  /** A STANDING fact describes configuration, not an event: it
   * is true every day until someone changes a secret or a
   * binding (today: chain:unconfigured:*). Standing facts
   * ground the PERIODIC generator (the S1 starter scenario is
   * exactly one) and fire the detector, but they must not
   * unlock the per-turn prediction tail: the tail hangs off
   * every turn, and a standing fact would make it burn its
   * whole daily cap on the same configuration note every
   * morning, crowding out the runs that follow real events. */
  standing?: boolean;
}

export interface ScenarioFacts {
  facts: ScenarioFact[];
  hash: string;
  text: string;
}

export interface ScenarioCalibrationSummary {
  settled: number;
  scored: number;
  mean_brier: number | null;
  detector_missed: number;
  open: number;
  /** Kapitał generatorów w domenie 'scenario' (z modelCalibrationCapital). */
  capital_by_model: Record<string, number | null>;
}

export async function scenarioCalibrationSummary(db: D1Database, organizationId: string): Promise<ScenarioCalibrationSummary> {
  const agg = await db
    .prepare(
      `SELECT COUNT(*) AS settled, SUM(CASE WHEN brier_score IS NOT NULL THEN 1 ELSE 0 END) AS scored, AVG(brier_score) AS mean_brier
         FROM model_forecasts WHERE org_id = ? AND domain = ? AND status = 'settled'`,
    )
    .bind(organizationId, SCENARIO_DOMAIN)
    .first<{ settled: number; scored: number | null; mean_brier: number | null }>()
    .catch(() => null);
  const missed = await db
    .prepare('SELECT COUNT(*) AS n FROM core_scenarios WHERE organization_id = ? AND detector_missed = 1')
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  const open = await db
    .prepare("SELECT COUNT(*) AS n FROM core_scenarios WHERE organization_id = ? AND status IN ('proposed','accepted','prepared')")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  const capital = await modelCalibrationCapital(db, organizationId).catch(() => null);
  const capitalByModel: Record<string, number | null> = {};
  if (capital) {
    for (const [key, view] of Object.entries(capital.by_model_domain)) {
      if (key.endsWith(`|${SCENARIO_DOMAIN}`)) capitalByModel[key.slice(0, key.lastIndexOf('|'))] = view.capital;
    }
  }
  return {
    settled: Number(agg?.settled ?? 0),
    scored: Number(agg?.scored ?? 0),
    mean_brier: agg?.mean_brier ?? null,
    detector_missed: Number(missed?.n ?? 0),
    open: Number(open?.n ?? 0),
    capital_by_model: capitalByModel,
  };
}

/**
 * Assemble the deterministic fact set the generator is fed.
 * Every fact has a machine KEY — the generator may only cite
 * these keys as early-warning signals, and the detector
 * matches scenario signals against the SAME key set, so
 * generation and detection share one vocabulary by
 * construction. No model is consulted here; a fact is a read
 * of a ledger, never an opinion.
 */
export async function assembleScenarioFacts(db: D1Database, organizationId: string, env?: Env): Promise<ScenarioFacts> {
  const facts: ScenarioFact[] = [];
  const snapshot = await getPoolSnapshot(db, organizationId).catch(() => []);
  if (snapshot.length > 0) {
    const byStatus = new Map<string, number>();
    for (const usage of snapshot) {
      byStatus.set(usage.status, (byStatus.get(usage.status) ?? 0) + 1);
      if (usage.status === 'ok') continue;
      const label = `${usage.entry.provider}/${usage.entry.model}`;
      if (usage.status === 'exhausted') {
        facts.push({ substantive: true, key: `pool:${usage.entry.provider}:exhausted`, text: `Pula ${label} wyczerpana na dziś (kap dobowy osiągnięty w ${(usage.pctUsed ?? 1) * 100}%).` });
      } else if (usage.status === 'cooldown') {
        facts.push({ substantive: true, key: `pool:${usage.entry.provider}:cooldown`, text: `Pula ${label} w cooldownie optymalizatora po serii błędów (do ${usage.cooldownUntil ?? '?'})` });
      } else if (usage.status === 'critical') {
        facts.push({ substantive: true, key: `pool:${usage.entry.provider}:critical`, text: `Pula ${label} w stanie krytycznym (${Math.round((usage.pctUsed ?? 0) * 100)}% kapa dobowego).` });
      } else if (usage.status === 'warning') {
        facts.push({ substantive: true, key: `pool:${usage.entry.provider}:warning`, text: `Pula ${label} w stanie ostrzeżenia (${Math.round((usage.pctUsed ?? 0) * 100)}% kapa dobowego).` });
      }
    }
    const summary = [...byStatus.entries()].map(([s, n]) => `${s}: ${n}`).join(', ');
    facts.push({ substantive: false, key: 'chain:pools', text: `Śledzone pule modeli dziś: ${snapshot.length} (${summary}).` });
  }
  const exhaustion = await quotaExhaustion(db).catch(() => null);
  if (exhaustion?.any_exhausted) {
    facts.push({
      substantive: true,
      key: 'degradation:quota_exhausted',
      text: `Twardy stop darmowych kwot aktywny: ${exhaustion.exhausted.map((e) => e.provider).join(', ')}; reset najwcześniej ${exhaustion.next_reset_at ?? '?'}.`,
    });
  }
  const skips = await forecastPoolSkips(db, organizationId).catch(() => new Map<string, string>());
  for (const [provider, reason] of skips) {
    facts.push({ substantive: true, key: `forecast:pool:${provider}`, text: `Prognoza wyczerpania: pula ${provider} jest pomijana wyprzedzająco (${reason}) — wyschnie w ~2 h przy obecnym tempie.` });
  }
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { results: failureRows } = await db
    .prepare(
      `SELECT provider, error_class, COUNT(*) AS n FROM model_calls
        WHERE org_id = ? AND status = 'error' AND created_at >= ? GROUP BY provider, error_class ORDER BY n DESC LIMIT 20`,
    )
    .bind(organizationId, since)
    .all<{ provider: string; error_class: string | null; n: number }>()
    .catch(() => ({ results: [] as { provider: string; error_class: string | null; n: number }[] }));
  const failuresByProvider = new Map<string, { total: number; classes: string[] }>();
  for (const r of failureRows) {
    const agg = failuresByProvider.get(r.provider) ?? { total: 0, classes: [] };
    agg.total += Number(r.n);
    agg.classes.push(`${r.error_class ?? 'error'}×${r.n}`);
    failuresByProvider.set(r.provider, agg);
  }
  for (const [provider, agg] of failuresByProvider) {
    facts.push({ substantive: true, key: `provider:${provider}:failures_24h`, text: `Porażki tras z księgi model_calls (24 h): ${provider} — ${agg.total} błędów (${agg.classes.join(', ')}).` });
  }
  if (env) {
    for (const slot of chatProviderStatus(env)) {
      if (slot.status === 'unconfigured') {
        facts.push({ substantive: true, standing: true, key: `chain:unconfigured:${slot.provider}`, text: `Slot ${slot.provider} (${slot.model}) nieskonfigurowany na Workerze — drabina pomija go bez wywołania i bez śladu w odpowiedzi użytkownika.` });
      }
    }
  }
  const incidents = await db
    .prepare("SELECT COUNT(*) AS n FROM incidents WHERE org_id = ? AND status = 'open'")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  if (incidents && Number(incidents.n) > 0) {
    facts.push({ substantive: true, key: 'incident:open', text: `Otwarte incydenty niezawodności: ${Number(incidents.n)}.` });
  }
  const history = await scenarioCalibrationSummary(db, organizationId);
  if (history.settled > 0) {
    facts.push({
      substantive: true,
      key: 'scenario:history',
      text: `Historia scenariuszy tej organizacji: rozliczonych ${history.settled}, średni Brier ${history.mean_brier !== null ? history.mean_brier.toFixed(3) : 'brak'}, przeoczeń detektora ${history.detector_missed}, otwartych ${history.open}. Generator ma zaniżać prawdopodobieństwa klas, które przeszacowywał.`,
    });
  }
  const text = facts.map((f) => `- [${f.key}] ${f.text}`).join('\n');
  const hash = await sha256Hex(facts.map((f) => `${f.key}|${f.text}`).join('\n'));
  return { facts, hash, text };
}

// ------------------------------------------------------------ runs ledger

interface ScenarioRunRecord {
  organizationId: string;
  kind: ScenarioRunKind;
  status: 'completed' | 'skipped' | 'degraded';
  reason?: string | null;
  provider?: string | null;
  model?: string | null;
  weightClass?: string | null;
  scenariosCreated?: number;
  scenariosDropped?: number;
  detail?: Record<string, unknown> | null;
}

export async function recordScenarioRun(db: D1Database, run: ScenarioRunRecord): Promise<void> {
  await db
    .prepare(
      `INSERT INTO core_scenario_runs (id, organization_id, kind, status, reason, provider, model, weight_class, scenarios_created, scenarios_dropped, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId(),
      run.organizationId,
      run.kind,
      run.status,
      run.reason ?? null,
      run.provider ?? null,
      run.model ?? null,
      run.weightClass ?? null,
      run.scenariosCreated ?? 0,
      run.scenariosDropped ?? 0,
      run.detail ? JSON.stringify(run.detail) : null,
      nowIso(),
    )
    .run()
    .catch(() => undefined);
}

async function scenarioRunsToday(db: D1Database, organizationId: string, kind: 'generation' | 'tail'): Promise<{ consuming: number; reasons: Set<string> }> {
  const day = nowIso().slice(0, 10);
  const { results } = await db
    .prepare('SELECT status, reason FROM core_scenario_runs WHERE organization_id = ? AND kind = ? AND created_at >= ?')
    .bind(organizationId, kind, `${day}T00:00:00.000Z`)
    .all<{ status: string; reason: string | null }>()
    .catch(() => ({ results: [] as { status: string; reason: string | null }[] }));
  let consuming = 0;
  const reasons = new Set<string>();
  for (const r of results) {
    if (r.status === 'completed' || r.status === 'degraded') consuming++;
    if (r.reason) reasons.add(r.reason);
  }
  return { consuming, reasons };
}

// ------------------------------------------------------------ generator

const SCENARIO_GENERATOR_SYSTEM = [
  'Jesteś generatorem scenariuszy operacyjnych CORE. Pracujesz WYŁĄCZNIE na faktach podanych w wiadomości użytkownika — nigdy nie wymyślasz danych, dostawców, liczb ani zdarzeń spoza faktów.',
  'Twoje zadanie: ułożyć fakty w scenariusze przyszłych sytuacji, które mogą stać się problemem, wraz z propozycją przygotowania (plan i materiały — nigdy wykonanie działania).',
  'Odpowiedz wyłącznie tablicą JSON, bez żadnego tekstu poza nią: [{"title":"krótki tytuł","area":"core|saldo|halo|lens|legal|store|ekosystem","situation":"co może się stać i dlaczego z faktów to wynika","signals":["klucz-faktu"],"probability":0.0,"impact":0.0,"preparation":"jak CORE ma się przygotować, zanim to się stanie"}].',
  'Pole signals wypełniaj WYŁĄCZNIE kluczami faktów podanymi w nawiasach kwadratowych. Prawdopodobieństwo i skutek to liczby 0–1. Maksymalnie 5 scenariuszy; mniej, jeśli fakty nie uzasadniają więcej. Nie powtarzaj scenariuszy z listy już otwartych.',
].join(' ');

export interface ScenarioGenerationResult {
  status: 'completed' | 'skipped' | 'degraded';
  reason?: string;
  created: ScenarioRow[];
  dropped: number;
  provider?: string | null;
  model?: string | null;
  weight_class?: string;
  seeded: number;
}

/** Trim the fact list so the whole generation prompt stays
 * inside the LIGHT input budget — the generator's economy is
 * enforced by construction, and the run record's weight_class
 * proves what actually served (a run that still lands standard
 * is named in the ledger, not hidden). */
function factsWithinLightBudget(facts: ScenarioFact[], fixedText: string, system: string): { facts: ScenarioFact[]; droppedFacts: number } {
  const budget = LIGHT_INPUT_MAX_TOKENS - 60;
  const kept: ScenarioFact[] = [];
  let used = estimateTextTokens(system) + estimateTextTokens(fixedText);
  for (const fact of facts) {
    const cost = estimateTextTokens(`- [${fact.key}] ${fact.text}`) + 1;
    if (kept.length > 0 && used + cost > budget) break;
    kept.push(fact);
    used += cost;
  }
  return { facts: kept, droppedFacts: facts.length - kept.length };
}

/**
 * One periodic generation run for an organization. Order of
 * gates, each named in the runs ledger: starter seed (first
 * run only) → daily cap → facts gate (no facts, no call) →
 * the turn itself (a real chat turn: attempts ledgered in
 * model_calls, telemetry in llm_usage_events) → parse +
 * validate + dedupe → registry rows with linked forecasts.
 * A turn the ladder could not serve with a model (rules/cache
 * rungs) is a DEGRADED run: zero scenarios, the failure is
 * already in model_calls, and the run row says why.
 */
export async function runScenarioGeneration(env: Env, organizationId: string): Promise<ScenarioGenerationResult> {
  const db = env.DB;
  const seeded = await seedStarterScenarios(db, organizationId).catch(() => 0);
  const today = await scenarioRunsToday(db, organizationId, 'generation');
  if (today.consuming >= SCENARIO_GENERATION_DAILY_RUN_CAP) {
    return { status: 'skipped', reason: 'daily_cap', created: [], dropped: 0, seeded };
  }
  const assembled = await assembleScenarioFacts(db, organizationId, env);
  if (!assembled.facts.some((f) => f.substantive)) {
    if (!today.reasons.has('no_facts')) {
      await recordScenarioRun(db, { organizationId, kind: 'generation', status: 'skipped', reason: 'no_facts', detail: { seeded } });
    }
    return { status: 'skipped', reason: 'no_facts', created: [], dropped: 0, seeded };
  }
  const pass = await executeScenarioPass(env, organizationId, assembled, {
    kind: 'generation',
    sessionId: `scenario-gen:${organizationId}:${nowIso().slice(0, 10)}`,
    generation: today.consuming + 1,
    system: SCENARIO_GENERATOR_SYSTEM,
    contextText: '',
    detail: { seeded },
  });
  if (pass.status === 'degraded') {
    return { status: 'degraded', reason: 'ladder_unserved', created: [], dropped: 0, seeded, provider: pass.provider, model: pass.model, weight_class: pass.weight_class };
  }
  return { status: 'completed', created: pass.created, dropped: pass.dropped, seeded, provider: pass.provider, model: pass.model, weight_class: pass.weight_class };
}

interface ScenarioPassOutcome {
  status: 'completed' | 'degraded';
  created: ScenarioRow[];
  dropped: number;
  provider?: string | null;
  model?: string | null;
  weight_class?: TaskWeightClass;
}

/**
 * The shared model pass behind periodic generation AND the
 * prediction tail: facts (+ optional run context) trimmed to
 * the light budget → one real chat turn on the cheapest models
 * → defensive parse → validated, deduplicated registry rows
 * with linked calibration forecasts → the run ledgered under
 * its kind. A turn the ladder could not serve with a model is
 * a DEGRADED pass: zero scenarios created, the attempts are
 * already in model_calls for the route optimizer, and the run
 * row names the reason. The pass NEVER executes anything the
 * model proposes — its only writes are scenario proposals in
 * 'proposed' and the run's own bookkeeping.
 */
async function executeScenarioPass(
  env: Env,
  organizationId: string,
  assembled: { facts: ScenarioFact[] },
  opts: {
    kind: ScenarioRunKind;
    sessionId: string;
    generation: number;
    system: string;
    contextText: string;
    detail: Record<string, unknown>;
  },
): Promise<ScenarioPassOutcome> {
  const db = env.DB;
  const open = await listScenarios(db, organizationId);
  const openTitles = open.filter((s) => s.status === 'proposed' || s.status === 'accepted' || s.status === 'prepared').map((s) => s.title);
  const fixedText = `${opts.contextText}\nOtwarte scenariusze (nie powtarzaj): ${openTitles.length > 0 ? openTitles.join(' | ') : 'brak'}.`;
  const { facts: keptFacts, droppedFacts } = factsWithinLightBudget(assembled.facts, fixedText, opts.system);
  const factsText = keptFacts.map((f) => `- [${f.key}] ${f.text}`).join('\n');
  const factsHash = await sha256Hex(keptFacts.map((f) => `${f.key}|${f.text}`).join('\n'));
  const result = await runChatTurn(env, {
    organizationId,
    sessionId: opts.sessionId,
    generation: opts.generation,
    messages: [
      { role: 'system', content: opts.system },
      { role: 'user', content: `FAKTY O STANIE SYSTEMU:\n${factsText}${fixedText}` },
    ],
  });
  if (result.status !== 'completed' || !result.provider || !result.model || (result.served_by && result.served_by !== 'model')) {
    await recordScenarioRun(db, {
      organizationId,
      kind: opts.kind,
      status: 'degraded',
      reason: result.status !== 'completed' ? `turn_${result.status}` : `served_by_${result.served_by ?? 'unknown'}`,
      provider: result.provider ?? null,
      model: result.model ?? null,
      weightClass: result.weight_class ?? null,
      detail: { ...opts.detail, attempts: result.attempts.map((a) => ({ provider: a.provider, status: a.status, error_code: a.error_code ?? null })), dropped_facts: droppedFacts },
    });
    return { status: 'degraded', created: [], dropped: 0, provider: result.provider, model: result.model, weight_class: result.weight_class };
  }
  const parsed = parseScenarioArray(result.text ?? '');
  const created: ScenarioRow[] = [];
  let dropped = parsed.dropped;
  const seenTitles = new Set(openTitles.map((t) => t.trim().toLowerCase()));
  for (const item of parsed.items.slice(0, SCENARIO_PER_RUN_CAP)) {
    const titleKey = item.title.trim().toLowerCase();
    if (seenTitles.has(titleKey)) {
      dropped++;
      continue;
    }
    seenTitles.add(titleKey);
    try {
      const row = await createScenario(db, {
        organizationId,
        area: item.area,
        title: item.title,
        situation: item.situation,
        signals: item.signals,
        probability: item.probability,
        impact: item.impact,
        preparation: item.preparation,
        generatorProvider: result.provider,
        generatorModel: result.model,
        factsHash,
      });
      created.push(row);
    } catch {
      dropped++;
    }
  }
  if (parsed.items.length > SCENARIO_PER_RUN_CAP) dropped += parsed.items.length - SCENARIO_PER_RUN_CAP;
  await recordScenarioRun(db, {
    organizationId,
    kind: opts.kind,
    status: 'completed',
    provider: result.provider,
    model: result.model,
    weightClass: result.weight_class ?? null,
    scenariosCreated: created.length,
    scenariosDropped: dropped,
    detail: { ...opts.detail, dropped_facts: droppedFacts, facts_hash: factsHash },
  });
  return { status: 'completed', created, dropped, provider: result.provider, model: result.model, weight_class: result.weight_class };
}

interface ParsedScenarioItem {
  title: string;
  area?: string;
  situation: string;
  signals: string[];
  probability: number;
  impact: number;
  preparation?: string;
}

/** Defensive parse of a model-produced scenario array: extract
 * the JSON array, validate every field, count the rejects.
 * A malformed item is dropped, never repaired into existence. */
export function parseScenarioArray(text: string): { items: ParsedScenarioItem[]; dropped: number } {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return { items: [], dropped: 1 };
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return { items: [], dropped: 1 };
  }
  if (!Array.isArray(raw)) return { items: [], dropped: 1 };
  const items: ParsedScenarioItem[] = [];
  let dropped = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      dropped++;
      continue;
    }
    const e = entry as Record<string, unknown>;
    const title = typeof e['title'] === 'string' ? e['title'].trim() : '';
    const situation = typeof e['situation'] === 'string' ? e['situation'].trim() : '';
    const probability = clampProbability(e['probability']);
    const impact = clampProbability(e['impact']);
    if (!title || !situation || probability === null || impact === null) {
      dropped++;
      continue;
    }
    items.push({
      title,
      ...(typeof e['area'] === 'string' ? { area: e['area'] } : {}),
      situation,
      signals: cleanSignals(Array.isArray(e['signals']) ? (e['signals'] as string[]) : []),
      probability,
      impact,
      ...(typeof e['preparation'] === 'string' ? { preparation: e['preparation'] } : {}),
    });
  }
  return { items, dropped };
}

// ------------------------------------------------------------ detector

export interface ScenarioDetectorResult {
  checked: number;
  hits: { scenario_id: string; title: string; matched: string[] }[];
  escalations: { scenario_id: string; title: string; impact: number; matched: string[] }[];
}

/**
 * Match active scenarios' signal keys against the CURRENT fact
 * key set (the same vocabulary the generator was given). A hit
 * raises readiness: signal rows are written (history, not just
 * a counter) and high-impact hits are returned as escalations
 * for the caller to surface — the detector itself sends
 * nothing and settles nothing: a fired signal is evidence to
 * check, not the event itself.
 */
export async function runScenarioDetector(db: D1Database, organizationId: string, env?: Env): Promise<ScenarioDetectorResult> {
  const assembled = await assembleScenarioFacts(db, organizationId, env);
  // Only substantive facts can fire a signal — the baseline
  // context line ('chain:pools') describes the registry, not
  // the situation, and matching it would light every scenario
  // whose author cited it by mistake.
  const factByKey = new Map(assembled.facts.filter((f) => f.substantive).map((f) => [f.key, f.text]));
  const active = (await listScenarios(db, organizationId)).filter((s) => s.status === 'proposed' || s.status === 'accepted' || s.status === 'prepared');
  const hits: ScenarioDetectorResult['hits'] = [];
  const escalations: ScenarioDetectorResult['escalations'] = [];
  const now = nowIso();
  for (const scenario of active) {
    const matched = scenarioSignals(scenario).filter((key) => factByKey.has(key));
    if (matched.length === 0) continue;
    for (const key of matched) {
      await db
        .prepare('INSERT INTO core_scenario_signals (id, scenario_id, organization_id, signal_key, fact_text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(newId(), scenario.id, organizationId, key, factByKey.get(key) ?? null, now)
        .run();
    }
    await db
      .prepare('UPDATE core_scenarios SET signal_hits = signal_hits + ?, signals_fired_at = ?, updated_at = ? WHERE id = ?')
      .bind(matched.length, now, now, scenario.id)
      .run();
    hits.push({ scenario_id: scenario.id, title: scenario.title, matched });
    if (scenario.impact >= SCENARIO_HIGH_IMPACT) {
      escalations.push({ scenario_id: scenario.id, title: scenario.title, impact: scenario.impact, matched });
    }
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'core.scenario_signal_hit',
      entityType: 'core_scenario',
      entityId: scenario.id,
      metadata: { title: scenario.title, matched, impact: scenario.impact, escalation: scenario.impact >= SCENARIO_HIGH_IMPACT },
    }).catch(() => undefined);
  }
  return { checked: active.length, hits, escalations };
}

// ------------------------------------------------------------ settlement

export interface ScenarioSettlementResult {
  scenario: ScenarioRow;
  brier_score: number | null;
  detector_missed: boolean;
}

/**
 * Settle a scenario against its fact — the calibration moment.
 * occurred → forecast outcome 1; not_occurred → 0;
 * occurred_differently → 0 (the claim AS STATED did not come
 * true; the form-miss is named in the outcome and the note,
 * not averaged away). detector_missed is computed here, not
 * by the detector: an occurred event the detector never fired
 * on is the detection layer's scored miss, and it returns to
 * the generator as a fact (assembleScenarioFacts →
 * scenario:history) and to this org's calibration summary.
 */
export async function settleScenario(
  db: D1Database,
  input: { organizationId: string; scenarioId: string; outcome: ScenarioOutcome; note?: string },
): Promise<ScenarioSettlementResult> {
  const row = await getScenario(db, input.organizationId, input.scenarioId);
  if (!row) throw new Error('scenario: not found');
  if (row.status === 'settled') throw new Error('scenario: already settled');
  if (row.status === 'rejected') throw new Error('scenario: a rejected scenario is closed by the owner gate, not settled');
  const detectorMissed = input.outcome === 'occurred' && row.signal_hits === 0;
  const now = nowIso();
  await db
    .prepare(
      "UPDATE core_scenarios SET status = 'settled', outcome = ?, detector_missed = ?, settle_note = ?, settled_at = ?, updated_at = ? WHERE id = ? AND status != 'settled'",
    )
    .bind(input.outcome, detectorMissed ? 1 : 0, input.note ? input.note.slice(0, 1000) : null, now, now, row.id)
    .run();
  let brier: number | null = null;
  if (row.forecast_id) {
    const settled = await settleModelForecast(db, {
      organizationId: input.organizationId,
      forecastId: row.forecast_id,
      outcome: input.outcome === 'occurred' ? 1 : 0,
    }).catch(() => null);
    brier = settled?.brier_score ?? null;
  }
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'core.scenario_settled',
    entityType: 'core_scenario',
    entityId: row.id,
    metadata: { title: row.title, outcome: input.outcome, brier_score: brier, detector_missed: detectorMissed, generator: `${row.generator_provider}/${row.generator_model}` },
  }).catch(() => undefined);
  if (detectorMissed) {
    // SKOK 1 (rejestr braków, src/capability-gaps.ts): przeoczenie
    // detektora to brak zdolności wykrywania, nie tylko statystyka
    // kalibracji. Propozycja jest wyprowadzona z KSZTAŁTU
    // scenariusza — obszar, liczba terminów sygnałów, horyzont —
    // bez tytułu, sytuacji ani treści sygnałów (rejestr braków
    // nie niesie treści, patrz nagłówek capability-gaps.ts).
    // Nazwa jest per obszar: powtarzające się przeoczenia w tym
    // samym obszarze podbijają jeden licznik.
    await recordCapabilityGap(db, {
      organizationId: input.organizationId,
      source: 'detector_missed',
      proposedName: `scenario_detector:${row.area}`,
      shape: { area: 'string', signals: 'array<string>', signal_count: 'number', horizon_days: 'number' },
      proposedInputSchema: {
        type: 'object',
        properties: {
          area: { type: 'string', enum: [row.area] },
          signals: { type: 'array', items: { type: 'string' }, description: 'Terminy sygnałów do obserwacji (kształt; treść zostaje w scenariuszu)' },
          horizon_days: { type: 'integer', minimum: 1, maximum: 365 },
        },
        required: ['area', 'signals'],
        additionalProperties: false,
      },
      proposedOutputSchema: {
        type: 'object',
        properties: {
          detected: { type: 'boolean' },
          matched_signals: { type: 'array', items: { type: 'string' } },
        },
        required: ['detected'],
        additionalProperties: false,
      },
    }).catch(() => undefined);
  }
  const updated = await getScenario(db, input.organizationId, row.id);
  return { scenario: updated ?? row, brier_score: brier, detector_missed: detectorMissed };
}

/**
 * Horizon sweep: a scenario whose window closed with NO
 * signal ever fired settles automatically as not_occurred —
 * the window passing without the event IS the fact (design
 * §3.5, and forecast parity: CF-24 settles yesterday's pool
 * forecasts the same way). A scenario whose signals DID fire
 * is never auto-settled: a fired signal means the situation
 * may have materialized, and only an explicit settlement
 * against the fact may score it.
 */
export async function settleExpiredScenarios(
  db: D1Database,
  organizationId: string,
  now: Date = new Date(),
): Promise<{ settled: number; awaiting_fact: number }> {
  const { results } = await db
    .prepare(
      `SELECT * FROM core_scenarios
        WHERE organization_id = ? AND status IN ('proposed','accepted','prepared')
          AND datetime(created_at, '+' || horizon_days || ' days') <= datetime(?)`,
    )
    .bind(organizationId, now.toISOString())
    .all<ScenarioRow>();
  let settled = 0;
  let awaitingFact = 0;
  for (const row of results) {
    if (row.signal_hits > 0) {
      awaitingFact++;
      continue;
    }
    await settleScenario(db, {
      organizationId,
      scenarioId: row.id,
      outcome: 'not_occurred',
      note: 'Okno scenariusza minęło bez zdarzenia i bez ani jednego trafienia detektora — rozliczenie automatyczne po horyzoncie (jak prognoza po terminie).',
    });
    settled++;
  }
  return { settled, awaiting_fact: awaitingFact };
}

// ------------------------------------------------------------ cron sweep

export interface ScenarioSweepResult {
  signal_hits: number;
  escalations: number;
  settled: number;
  generated: number;
  generation_status: string;
}

/**
 * One cron tick of the engine for one organization, in the
 * design's order: detector (readiness on live facts) →
 * horizon settlement (facts whose window closed) → periodic
 * generation (facts → cheapest models → new proposals). Each
 * step is independently gated inside its function; the sweep
 * only sequences them and counts what happened, so the cron
 * caller can audit a non-empty tick and stay silent on an
 * empty one (zasada ciszy).
 */
export async function runScenarioSweep(env: Env, organizationId: string): Promise<ScenarioSweepResult> {
  const db = env.DB;
  const detector = await runScenarioDetector(db, organizationId, env);
  const expired = await settleExpiredScenarios(db, organizationId);
  const generation = await runScenarioGeneration(env, organizationId);
  return {
    signal_hits: detector.hits.length,
    escalations: detector.escalations.length,
    settled: expired.settled,
    generated: generation.created.length,
    generation_status: generation.status,
  };
}

// ------------------------------------------------------------ prediction tail (ogon przewidywania)

/** Owner decision 2026-12-22 13:32: at the VERY END of the
 * workflow — after the main chat turn's work is done and after
 * a mission closes — the WEAKEST models get one pass to think
 * ahead: what can happen next, and how to prevent it. The tail
 * is a second consumer of this engine, not a second engine:
 * same facts gate, same light-class pass, same registry, same
 * calibration loop. Its hard rules:
 *  - proposals only: output lands as scenarios in 'proposed'
 *    (the owner's gate, like memory proposals) — the tail NEVER
 *    executes an action, and its prompt forbids proposing
 *    execution as a fact: preparation is a plan for a human or
 *    a future gated mission, never a step the tail takes;
 *  - budget: free pools only (the pass is an ordinary light
 *    chat turn), a per-run scenario cap (shared with
 *    generation) and a daily cap of model-calling tail runs
 *    per organization — beyond it the tail is skipped with the
 *    named reason 'daily_cap';
 *  - degradation is named, never faked: no substantive facts →
 *    skipped 'no_facts'; ladder unserved → degraded run row,
 *    zero scenarios, attempts already in model_calls;
 *  - learning (owner steer 2026-12-22 13:36): tail scenarios
 *    are forecasts like any other (settlement moves the tail
 *    model's capital), and tail route failures are real turns
 *    in model_calls — the tail is not a dead end. */
export const TAIL_DAILY_RUN_CAP = 6;

const TAIL_SYSTEM = [
  'Jesteś OGONEM PRZEWIDYWANIA systemu CORE — najsłabszy, najtańszy model na samym końcu przepływu pracy. Główna praca właśnie się skończyła; Twoje zadanie to pomyśleć NAPRZÓD: co może się stać w następstwie tego, co zaszło (KONTEKST PRZEBIEGU), na tle FAKTÓW o stanie systemu — i jak temu zapobiec, zanim się stanie.',
  'NIGDY niczego nie wykonujesz i nie zlecasz wykonania. Twój jedyny produkt to propozycje scenariuszy do rejestru; o ich przyjęciu decyduje właściciel. Pole preparation to plan przygotowania dla człowieka albo przyszłej misji za bramką akceptacji — nie krok, który ktokolwiek ma wykonać automatycznie.',
  'Zasady: opieraj się WYŁĄCZNIE na podanych faktach i kontekście — nie wymyślaj stanu systemu, nazw, liczb ani zdarzeń spoza nich. Scenariusz bez uziemienia w faktach jest bezwartościowy. Sygnały wybieraj z kluczy faktów w nawiasach kwadratowych. Zwróć WYŁĄCZNIE tablicę JSON (bez markdown i komentarzy), 0–3 obiekty: {"title": "krótki tytuł po polsku", "area": "core|saldo|halo|lens|legal|store|inne", "situation": "co może się stać i dlaczego — na faktach, po polsku", "signals": ["klucz:faktu"], "probability": 0.0-1.0, "impact": 0.0-1.0, "preparation": "jak się przygotować / jak zapobiec — plan, nie wykonanie"}. Gdy fakty nie dają podstaw do żadnego scenariusza następstw, zwróć pustą tablicę [].',
].join('\n');

export interface PredictionTailContext {
  source: 'chat_turn' | 'mission';
  sourceId: string;
  /** Deterministic context facts built by the caller from real
   * records (turn outcome, tools used). Mission context is
   * built inside runPredictionTail from the mission rows
   * themselves, so the mission call site stays one line. */
  contextFacts?: ScenarioFact[];
}

export interface PredictionTailResult {
  status: 'completed' | 'skipped' | 'degraded';
  reason?: string;
  created: ScenarioRow[];
  dropped: number;
}

/** Context facts for a finished chat turn, built from the
 * turn's own result record — the two grounded things a turn
 * leaves behind: whether it degraded, and whether it DID
 * things (tool calls with side effects are exactly what
 * consequences grow from). A clean, tool-less turn contributes
 * no context fact: the tail then stands or falls on system
 * facts alone. */
export function chatTurnTailFacts(result: {
  status: string;
  served_by?: string;
  provider?: string | null;
  model?: string | null;
  toolsUsed?: { name: string }[];
}): ScenarioFact[] {
  const facts: ScenarioFact[] = [];
  if (result.status !== 'completed' || (result.served_by && result.served_by !== 'model')) {
    facts.push({
      substantive: true,
      key: 'tail:turn_degraded',
      text: `Tura czatu, po której biegnie ogon, zakończyła się degradacją (status: ${result.status}, obsłużył: ${result.served_by ?? 'brak'}, próby: ${result.provider ?? '?'}/${result.model ?? '?'}).`,
    });
  }
  const tools = (result.toolsUsed ?? []).map((t) => t.name).filter((t) => typeof t === 'string' && t.trim().length > 0);
  if (tools.length > 0) {
    facts.push({
      substantive: true,
      key: 'tail:turn_tools',
      text: `Tura czatu wykonała narzędzia (skutki w świecie zewnętrznym lub rejestrach): ${[...new Set(tools)].slice(0, 8).join(', ')}.`,
    });
  }
  return facts;
}

/** Context facts for a closed mission, read from the mission
 * and step rows themselves: terminal status, error, step
 * outcomes and whether the mission took effectful steps
 * (external/model kinds). A failed mission or a mission with
 * dead/blocked steps is substantive grounding; a clean mission
 * of purely local steps rides as context only. */
export async function missionTailContextFacts(db: D1Database, missionId: string): Promise<ScenarioFact[]> {
  const mission = await db
    .prepare('SELECT id, title, template_key, status, error FROM missions WHERE id = ?')
    .bind(missionId)
    .first<{ id: string; title: string; template_key: string; status: string; error: string | null }>()
    .catch(() => null);
  if (!mission) return [];
  const { results: steps } = await db
    .prepare('SELECT kind, status FROM mission_steps WHERE mission_id = ?')
    .bind(missionId)
    .all<{ kind: string; status: string }>()
    .catch(() => ({ results: [] as { kind: string; status: string }[] }));
  const done = steps.filter((s) => s.status === 'done').length;
  const broken = steps.filter((s) => s.status === 'dead' || s.status === 'blocked');
  const effectful = [...new Set(steps.filter((s) => s.kind.startsWith('external') || s.kind === 'model' || s.kind === 'provider').map((s) => s.kind))];
  const substantive = mission.status === 'failed' || broken.length > 0 || effectful.length > 0;
  const parts = [
    `Zamknięta misja „${mission.title}" (szablon ${mission.template_key}): status ${mission.status}${mission.error ? `, błąd: ${mission.error}` : ''}.`,
    `Kroki: ${done}/${steps.length} ukończonych${broken.length > 0 ? `, niedomknięte: ${broken.map((s) => `${s.kind}:${s.status}`).join(', ')}` : ''}${effectful.length > 0 ? `; kroki skutkowe: ${effectful.join(', ')}` : ''}.`,
  ];
  return [{ substantive, key: 'tail:mission_closed', text: parts.join(' ') }];
}

/**
 * One prediction-tail pass. Gates in order, each named in the
 * runs ledger under kind 'tail': daily cap → context + system
 * facts (no substantive facts, no call — the tail does not
 * invent things to worry about) → the shared light pass.
 * Skips are ledgered at most once per reason per day: the tail
 * hangs off EVERY turn and mission, and a skip row per turn
 * would flood the ledger with silence.
 */
export async function runPredictionTail(env: Env, organizationId: string, context: PredictionTailContext): Promise<PredictionTailResult> {
  const db = env.DB;
  const today = await scenarioRunsToday(db, organizationId, 'tail');
  if (today.consuming >= TAIL_DAILY_RUN_CAP) {
    return { status: 'skipped', reason: 'daily_cap', created: [], dropped: 0 };
  }
  const assembled = await assembleScenarioFacts(db, organizationId, env);
  const contextFacts = [...(context.contextFacts ?? [])];
  if (context.source === 'mission') {
    contextFacts.push(...(await missionTailContextFacts(db, context.sourceId).catch(() => [] as ScenarioFact[])));
  }
  const allFacts = [...contextFacts, ...assembled.facts];
  // The tail's gate counts events, not configuration: run
  // context facts and live operational facts unlock it;
  // standing facts (chain:unconfigured:*) do not — see
  // ScenarioFact.standing.
  if (!allFacts.some((f) => f.substantive && !f.standing)) {
    if (!today.reasons.has('no_facts')) {
      await recordScenarioRun(db, {
        organizationId,
        kind: 'tail',
        status: 'skipped',
        reason: 'no_facts',
        detail: { source: context.source, source_id: context.sourceId },
      });
    }
    return { status: 'skipped', reason: 'no_facts', created: [], dropped: 0 };
  }
  // Named degradation at no pool (the tail's budget rule):
  // when EVERY ladder slot is unconfigured there is nothing to
  // attempt — a turn would only walk the unconfigured rungs to
  // the rules fallback. The run is ledgered degraded with the
  // reason 'ladder_unconfigured' and NO turn is spent; claiming
  // model_calls rows for attempts never made would falsify the
  // optimizer's input. (Periodic generation deliberately keeps
  // the full attempt path: it is rare and scheduled, and its
  // failures are calibration-grade evidence.)
  const slotByProvider = new Map(chatProviderStatus(env).map((s) => [s.provider, s.status]));
  if (CHAT_CHAIN.every((provider) => (slotByProvider.get(provider) ?? 'unconfigured') === 'unconfigured')) {
    await recordScenarioRun(db, {
      organizationId,
      kind: 'tail',
      status: 'degraded',
      reason: 'ladder_unconfigured',
      detail: { source: context.source, source_id: context.sourceId },
    });
    return { status: 'degraded', reason: 'ladder_unconfigured', created: [], dropped: 0 };
  }
  const contextText = contextFacts.length > 0 ? `\nKONTEKST PRZEBIEGU (to właśnie się wydarzyło):\n${contextFacts.map((f) => `- [${f.key}] ${f.text}`).join('\n')}` : '';
  const pass = await executeScenarioPass(env, organizationId, { facts: allFacts }, {
    kind: 'tail',
    sessionId: `scenario-tail:${organizationId}:${context.source}:${context.sourceId}`,
    generation: today.consuming + 1,
    system: TAIL_SYSTEM,
    contextText,
    detail: { source: context.source, source_id: context.sourceId },
  });
  if (pass.status === 'degraded') {
    return { status: 'degraded', reason: 'ladder_unserved', created: [], dropped: 0 };
  }
  return { status: 'completed', created: pass.created, dropped: pass.dropped };
}

/**
 * The call-site wrapper: the tail hangs off hot paths (chat
 * turns, mission finalize) where its failure must NEVER
 * propagate — every best-effort hook in those paths follows
 * the same contract (recordExperience, recordStrategyOutcome).
 * Errors are logged and swallowed here; the runs ledger and
 * model_calls already carry whatever the tail managed to
 * record before failing.
 */
export async function schedulePredictionTail(env: Env, organizationId: string, context: PredictionTailContext): Promise<PredictionTailResult | null> {
  try {
    return await runPredictionTail(env, organizationId, context);
  } catch (e) {
    console.error('core prediction tail failed:', e instanceof Error ? e.message : String(e));
    return null;
  }
}

// ------------------------------------------------------------ starter seed (S1–S5)

/** The five bench facts the starter batch was generated from
 * (docs/SCENARIOS.md §6.1, pomiar 2026-12-22, żywe API CORE
 * 0.46.0) — kept verbatim as the seed's grounding record. */
export const STARTER_FACTS_TEXT = [
  'Mistral 402 przy koncie 0 € — usunięty z łańcucha (0.48.0).',
  'Podłoga Workers AI @cf/qwen/qwen3.8-27b: puste odpowiedzi (empty_response) w 2 z 5 tur, potem cooldown optymalizatora.',
  'OpenRouter z-ai/glm-5.3:free: HTTP 429 w 5 z 5 tur pomiaru (wspólny limit :free).',
  'NVIDIA w łańcuchu druga, ale bez klucza na Workerze (unconfigured).',
  'Groq gpt-oss-120b: 5/5 tur obsłużonych, jedna odmowa odpowiedzi na proste pytanie faktograficzne.',
].join('\n');

interface StarterScenario {
  title: string;
  situation: string;
  signals: string[];
  probability: number;
  impact: number;
  preparation: string;
}

/** Pierwszy wsad z docs/SCENARIOS.md §6.2 — z korektą sędziego
 * już w treści (opis modelu skonfrontowany z kodem drabiny;
 * tam, gdzie się mijali, obowiązuje korekta). Producent:
 * Groq gpt-oss-120b — wsad poszedł modelem głównym, bo klasa
 * lekka była wtedy konstrukcyjnie martwa (audyt L2); kapitał
 * tego wsadu należy się więc temu modelowi, uczciwie. */
export const STARTER_SCENARIOS: readonly StarterScenario[] = [
  {
    title: 'Brak klucza NVIDIA',
    situation:
      'Tura dociera do drugiego szczebla łańcucha, a slot NVIDIA stoi nieskonfigurowany (brak NVIDIA_API_KEY na Workerze). Korekta sędziego: użytkownik nie widzi nic — drabina pomija unconfigured bez wywołania i bez śladu w odpowiedzi; koszt to wyłącznie utrata najmocniejszego szczebla łańcucha.',
    signals: ['chain:unconfigured:nvidia'],
    probability: 0.9,
    impact: 0.3,
    preparation: 'Klucz NVIDIA wkleja właściciel w sesji paczki 0; do tego czasu scenariusz rozlicza się jako trwający (slot pomijany).',
  },
  {
    title: 'Pusta odpowiedź Workers AI',
    situation:
      'Tura, w której podłoga Workers AI dostaje głos, kończy się pustą odpowiedzią (zmierzone 2/5 = 40% w benchu 2026-12-22; rozumowanie modelu zjada budżet wyjścia). Korekta sędziego: pustka nie dociera do użytkownika — drabina traktuje empty_response jako porażkę próby i idzie dalej w tej samej turze, a po serii porażek optymalizator włącza trasie cooldown.',
    signals: ['provider:workers-ai:failures_24h'],
    probability: 0.4,
    impact: 0.4,
    preparation: 'Nie krótszy cooldown, tylko kandydat na podmianę podłogi z katalogu Workers AI oceniony benchem zadań lekkich — decyzja właściciela po pomiarze kandydatów (audyt P2).',
  },
  {
    title: 'OpenRouter 429 na ostatnim szczeblu',
    situation:
      'Tura dociera do ostatniego szczebla przy wyczerpanej wspólnej puli darmowego endpointu OpenRouter (zmierzone 5/5 w oknie benchu). Korekta sędziego: skutek jest wysoki tylko w kaskadzie (gdy wcześniejsze szczeble też padły); sam 429 ostatniego szczebla przy zdrowym Groq nie dotyka użytkownika.',
    signals: ['pool:openrouter:cooldown', 'provider:openrouter:failures_24h'],
    probability: 0.9,
    impact: 0.5,
    preparation: 'Monitoring limitu :free i scenariusz kaskady S5 jako osobny rekord kalibracji; NIE podmiana dostawcy (OpenRouter jest ostatni i darmowy z reguły właściciela).',
  },
  {
    title: 'Groq odmawia faktu',
    situation:
      'Proste pytanie faktograficzne; model odpowiada „Nie mam tej informacji" mimo że odpowiedź jest powszechna (zmierzone: stolica Australii, 1/5 tur). Korekta sędziego: drabina NIE ponawia tury na innym dostawcy po niepustej odpowiedzi — odmowa faktu przechodzi do użytkownika jak odpowiedź. Sygnały celowo puste: telemetria nie widzi odmów (to jest treść, nie błąd trasy), więc detektor tego scenariusza nie zapali — rozliczenie „occurred" oznaczy przeoczenie detektora.',
    signals: [],
    probability: 0.2,
    impact: 0.2,
    preparation: 'Kandydat do osobnego przyrostu (audyt P5): detektor odmowy bez podstaw przy pytaniach faktograficznych + ponowienie na kolejnym szczeblu. Nie naprawiane w tym przyroście.',
  },
  {
    title: 'Kaskadowy spadek wydajności łańcucha',
    situation:
      'Złożenie S1+S2+S3 w jednym oknie (NVIDIA bez klucza, podłoga pusta, OpenRouter 429) przy jednoczesnej awarii Groq. Zachowanie rzeczywiste (test quota-degradation): drabina próbuje czterech dostawców, po czym tura ląduje na szczeblu reguł/cache z flagą quota_degraded — użytkownik dostaje odpowiedź regułową i nazwany komunikat degradacji, nie błąd; koszt płatny = 0.',
    signals: ['degradation:quota_exhausted', 'pool:groq:exhausted'],
    probability: 0.6,
    impact: 0.8,
    preparation: 'Pierwszy kandydat do rozliczeń kalibracji silnika: zdarzenie = dzień, w którym wszystkie cztery trasy padły w jednej turze (widoczne w model_calls i księdze przebiegów jako degraded).',
  },
];

/** Seed the starter batch for an organization whose registry
 * is empty. Idempotent: a non-empty registry is never topped
 * up by the seed (generation takes over from there). */
export async function seedStarterScenarios(db: D1Database, organizationId: string): Promise<number> {
  const existing = await db
    .prepare('SELECT COUNT(*) AS n FROM core_scenarios WHERE organization_id = ?')
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  if (!existing || Number(existing.n) > 0) return 0;
  const factsHash = await sha256Hex(STARTER_FACTS_TEXT);
  let seeded = 0;
  for (const starter of STARTER_SCENARIOS) {
    await createScenario(db, {
      organizationId,
      area: 'core',
      title: starter.title,
      situation: starter.situation,
      signals: starter.signals,
      probability: starter.probability,
      impact: starter.impact,
      preparation: starter.preparation,
      generatorProvider: 'groq',
      generatorModel: 'openai/gpt-oss-120b',
      factsHash,
      horizonDays: 30,
    });
    seeded++;
  }
  return seeded;
}
