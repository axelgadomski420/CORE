import { appendAudit, newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';
import type { Env } from './providers.js';
import { refreshPoolForecasts, settleMissionOutcomeForecasts, settleStepFailureForecasts, warsawParts } from './forecast.js';
import { settleExpiredScenarios } from './scenarios.js';
import { learningAllowed } from './testplan.js';

/**
 * 0.75.0 DZIENNY CYKL UCZENIA — warstwy A+B planu ciągłego
 * uczenia (CORE-UCZENIE-CIAGLE-plan-2026-12-30.md, kroki K1–K2;
 * polecenie właściciela 2026-12-30: „zrób tak, żeby codziennie
 * był mądrzejszy"). Raz na dobę warszawską, per organizacja:
 *
 *   1. ROZLICZENIE (settlement sweep) — prognozy i scenariusze,
 *      których termin minął, są domykane WYŁĄCZNIE wynikami
 *      zapisanymi w danych CORE: brain_forecasts wynikiem z
 *      brain_feedback, strategy_forecasts stanem końcowym misji
 *      (strategy_runs / mission_steps / llm_usage_daily przez
 *      refreshPoolForecasts), scenariusze końcem okna
 *      (settleExpiredScenarios — rozlicza też powiązane
 *      model_forecasts Brierem). Prognoza, której wyniku nie da
 *      się zweryfikować z danych (model_forecasts z kryterium
 *      tekstowym po terminie), zostaje OTWARTA i jest liczona
 *      w raporcie jako pending_unverifiable — cykl nigdy nie
 *      wymyśla wyniku i nie używa rozliczenia „undecidable".
 *      Błędy rozliczeń lądują w istniejącej księdze kalibracji:
 *      kolumnach brier_score tabel prognoz, z których liczone
 *      są widoki kapitału i dokładności (forecastAccuracy,
 *      forecastCalibration, modelCalibrationCapital) — raport
 *      dobowy tylko je agreguje, nie tworzy równoległej księgi.
 *
 *   2. KOŁO DANYCH (harvest) — rekordy ZWERYFIKOWANE
 *      (rozliczone prognozy modełowe/Brain/strategii oraz
 *      rozliczone scenariusze) lądują w learning_corpus jako
 *      rekordy w formacie korpusu CORE-Train (messages
 *      user/assistant + source + pochodzenie). Bramki twarde:
 *      tylko status settled z zapisanym wynikiem i Brierem;
 *      deduplikacja po (source, source_ref) i hashu treści;
 *      żadne źródło nie przekracza 40% puli kandydatów dnia
 *      (nadwyżka czeka na kolejne dni — ochrona przed
 *      zawężeniem korpusu do jednego typu zadań); anonimizacja
 *      deterministyczna (scrubForCorpus) — a przede wszystkim
 *      do korpusu wchodzi praca SYSTEMU (prognozy, scenariusze),
 *      nie prywatne treści użytkowników aplikacji. Pary
 *      sędziego propozycja→krytyka→poprawka nie mają dziś
 *      źródła w D1 (żyją w procesie pracy 2×CORE poza CORE),
 *      więc koło ich nie udaje — dołączy, gdy pojawi się tabela.
 *
 *   3. RAPORT DOBOWY — wiersz learning_daily_reports także
 *      dla dnia bez danych (zera + adnotacja) i dla organizacji
 *      bez zgody na uczenie (skipped_no_learning_consent):
 *      cykl nigdy nie milczy bez śladu.
 *
 * Cykl nie wykonuje ŻADNYCH wywołań modeli: rozliczenie jest
 * deterministyczne z danych, harvest jest przepisywanie
 * rekordów. Koszt dobowy = 0 wywołań, 0 zł.
 */

export const DAILY_LEARNING_START_HOUR_WARSAW = 3;
export const HARVEST_SOURCE_SHARE_CAP = 0.4;
export const HARVEST_CANDIDATE_LIMIT = 500;

export type CorpusSource = 'model_forecast' | 'brain_forecast' | 'strategy_forecast' | 'scenario';

export interface DailyLearningReport {
  id: string;
  organization_id: string;
  day_key: string;
  status: 'completed' | 'failed' | 'skipped_no_learning_consent';
  settled_brain: number;
  settled_strategy: number;
  settled_scenarios: number;
  settled_model: number;
  pending_unverifiable: number;
  awaiting_fact: number;
  harvested_new: number;
  harvested_by_source: Record<string, number>;
  capped_by_source: Record<string, number>;
  corpus_total: number;
  calibration: Record<string, unknown>;
  note: string | null;
  started_at: string;
  finished_at: string | null;
}

// ------------------------------------------------------------ anonimizacja
/** Deterministyczny scrubber korpusu: usuwa kształty danych
 * osobowych/kontaktowych z tekstów pracy systemu, zanim rekord
 * wejdzie do korpusu. Daty, prawdopodobieństwa i liczby domenowe
 * zostają nietknięte (to one niosą wartość treningową). */
export function scrubForCorpus(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[adres e-mail]')
    .replace(/https?:\/\/\S+/g, '[link]')
    .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, '[identyfikator]')
    .replace(/\+\d[\d\s-]{8,}\d/g, '[numer telefonu]')
    .replace(/\b\d{3}[\s-]\d{3}[\s-]\d{3,4}\b/g, '[numer telefonu]');
}

function scrubDeep(value: unknown): unknown {
  if (typeof value === 'string') return scrubForCorpus(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubDeep(v);
    return out;
  }
  return value;
}

// ------------------------------------------------------------ Brier wieloklasowy (jak brain.ts brierScore)
function brierMulti(outcomes: { key: string; probability: number }[], actual: string): number {
  const raw = outcomes.reduce((acc, o) => acc + (o.probability - (o.key === actual ? 1 : 0)) ** 2, 0);
  return Math.round(raw * 1_000_000) / 1_000_000;
}

// ------------------------------------------------------------ 1. rozliczenie
export interface SettlementSweepResult {
  brain: number;
  strategy: number;
  scenarios: number;
  model: number;
  pending_unverifiable: number;
  awaiting_fact: number;
}

async function countSettledModel(db: D1Database, organizationId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM model_forecasts WHERE org_id = ? AND status = 'settled'")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  return row?.n ?? 0;
}

/** brain_forecasts: wynik istnieje w danych dokładnie wtedy,
 * gdy aplikacja złożyła brain_feedback do zadania prognozy.
 * Inline ścieżka feedbacku rozlicza od razu — ten sweep jest
 * siatką na prognozy, które z dowolnego powodu zostały otwarte
 * mimo zapisanego wyniku. */
async function settleBrainCatchUp(db: D1Database, organizationId: string): Promise<number> {
  const { results } = await db
    .prepare("SELECT * FROM brain_forecasts WHERE organization_id = ? AND status = 'open'")
    .bind(organizationId)
    .all<{ id: string; brain_task_id: string; outcomes_json: string }>()
    .catch(() => ({ results: [] as { id: string; brain_task_id: string; outcomes_json: string }[] }));
  let settled = 0;
  for (const f of results) {
    const feedback = await db
      .prepare('SELECT outcome FROM brain_feedback WHERE organization_id = ? AND brain_task_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(organizationId, f.brain_task_id)
      .first<{ outcome: string }>()
      .catch(() => null);
    if (!feedback) continue; // brak zapisanego wyniku — prognoza czeka dalej, nic nie wymyślamy
    let outcomes: { key: string; probability: number }[] = [];
    try {
      outcomes = JSON.parse(f.outcomes_json) as { key: string; probability: number }[];
    } catch {
      continue;
    }
    if (!['success', 'partial', 'failure'].includes(feedback.outcome)) continue;
    const score = brierMulti(outcomes, feedback.outcome);
    const upd = await db
      .prepare("UPDATE brain_forecasts SET status = 'settled', settled_outcome_key = ?, brier_score = ?, settled_at = ? WHERE id = ? AND status = 'open'")
      .bind(feedback.outcome, score, nowIso(), f.id)
      .run()
      .catch(() => null);
    if (upd && upd.meta.changes > 0) settled++;
  }
  return settled;
}

/** strategy_forecasts: wynik misji jest zapisany w
 * strategy_runs (status końcowy) i mission_steps — finalizacja
 * misji rozlicza inline, sweep domyka prognozy misji, które
 * zakończyły się poza tą ścieżką. Pule domyka
 * refreshPoolForecasts (rozlicza wczorajsze prognozy z
 * llm_usage_daily). */
async function settleStrategyCatchUp(db: D1Database, organizationId: string): Promise<number> {
  let settled = 0;
  const countOpen = async (type: string, missionId: string): Promise<number> => {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM strategy_forecasts WHERE organization_id = ? AND forecast_type = ? AND mission_id = ? AND status = 'open'")
      .bind(organizationId, type, missionId)
      .first<{ n: number }>()
      .catch(() => null);
    return row?.n ?? 0;
  };
  const { results: missions } = await db
    .prepare(
      `SELECT DISTINCT f.mission_id AS mission_id FROM strategy_forecasts f
        WHERE f.organization_id = ? AND f.status = 'open' AND f.mission_id IS NOT NULL
          AND f.forecast_type IN ('mission_outcome','step_failure')`,
    )
    .bind(organizationId)
    .all<{ mission_id: string }>()
    .catch(() => ({ results: [] as { mission_id: string }[] }));
  for (const m of missions) {
    const run = await db
      .prepare("SELECT status FROM strategy_runs WHERE organization_id = ? AND mission_id = ? AND status IN ('done','failed')")
      .bind(organizationId, m.mission_id)
      .first<{ status: string }>()
      .catch(() => null);
    if (!run) continue; // misja nie ma zapisanego stanu końcowego — prognozy czekają
    const outcome = (run.status === 'done' ? 1 : 0) as 0 | 1;
    const beforeOutcome = await countOpen('mission_outcome', m.mission_id);
    if (beforeOutcome > 0) {
      await settleMissionOutcomeForecasts(db, organizationId, m.mission_id, outcome).catch(() => undefined);
      settled += beforeOutcome - (await countOpen('mission_outcome', m.mission_id));
    }
    const beforeSteps = await countOpen('step_failure', m.mission_id);
    if (beforeSteps > 0) {
      const { results: steps } = await db
        .prepare('SELECT step_key, attempts, status FROM mission_steps WHERE organization_id = ? AND mission_id = ?')
        .bind(organizationId, m.mission_id)
        .all<{ step_key: string; attempts: number; status: string }>()
        .catch(() => ({ results: [] as { step_key: string; attempts: number; status: string }[] }));
      await settleStepFailureForecasts(db, organizationId, m.mission_id, steps).catch(() => undefined);
      settled += beforeSteps - (await countOpen('step_failure', m.mission_id));
    }
  }
  const pool = await refreshPoolForecasts(db, organizationId).catch(() => ({ settled: 0 }));
  settled += pool.settled;
  return settled;
}

export async function runSettlementSweep(db: D1Database, organizationId: string, now: Date = new Date()): Promise<SettlementSweepResult> {
  const modelBefore = await countSettledModel(db, organizationId);
  const brain = await settleBrainCatchUp(db, organizationId);
  const strategy = await settleStrategyCatchUp(db, organizationId);
  const expired = await settleExpiredScenarios(db, organizationId, now).catch(() => ({ settled: 0, awaiting_fact: 0 }));
  const modelAfter = await countSettledModel(db, organizationId);
  const pendingRow = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM model_forecasts mf
        WHERE mf.org_id = ? AND mf.status = 'open' AND mf.due_at < ?
          AND NOT EXISTS (SELECT 1 FROM core_scenarios s WHERE s.forecast_id = mf.id)`,
    )
    .bind(organizationId, now.toISOString())
    .first<{ n: number }>()
    .catch(() => null);
  return {
    brain,
    strategy,
    scenarios: expired.settled,
    model: Math.max(0, modelAfter - modelBefore),
    pending_unverifiable: pendingRow?.n ?? 0,
    awaiting_fact: expired.awaiting_fact,
  };
}

// ------------------------------------------------------------ 2. koło danych (harvest)
export interface HarvestCandidate {
  source: CorpusSource;
  sourceRef: string;
  settledAt: string;
  record: Record<string, unknown>;
  verifiedVia: string;
}

function corpusRecord(input: {
  user: string;
  assistant: string;
  sourceTag: string;
  category: string;
  verification: string;
  provenance: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    messages: [
      { role: 'user', content: scrubForCorpus(input.user) },
      { role: 'assistant', content: scrubForCorpus(input.assistant) },
    ],
    source: input.sourceTag,
    category: input.category,
    verification: input.verification,
    provenance: scrubDeep(input.provenance) as Record<string, unknown>,
  };
}

const fmtProb = (p: number): string => String(Math.round(p * 10_000) / 10_000);
const fmtBrier = (b: number): string => String(Math.round(b * 10_000) / 10_000);

export async function collectHarvestCandidates(db: D1Database, organizationId: string): Promise<HarvestCandidate[]> {
  const out: HarvestCandidate[] = [];
  const notYet = (source: CorpusSource) =>
    `NOT EXISTS (SELECT 1 FROM learning_corpus c WHERE c.organization_id = ? AND c.source = '${source}' AND c.source_ref = t.id)`;

  // --- rozliczone prognozy modelowe (poza domeną scenariuszy:
  // te wchodzą bogatszym rekordem scenariuszowym niżej)
  const { results: modelRows } = await db
    .prepare(
      `SELECT t.* FROM model_forecasts t
        WHERE t.org_id = ? AND t.status = 'settled' AND t.outcome IS NOT NULL AND t.brier_score IS NOT NULL
          AND t.domain != 'scenario' AND ${notYet('model_forecast')}
        ORDER BY t.settled_at ASC LIMIT ?`,
    )
    .bind(organizationId, organizationId, HARVEST_CANDIDATE_LIMIT)
    .all<{ id: string; provider: string; model: string; domain: string; claim: string; probability: number; criterion: string; outcome: number; brier_score: number; settled_at: string }>()
    .catch(() => ({ results: [] as never[] }));
  for (const r of modelRows) {
    out.push({
      source: 'model_forecast',
      sourceRef: r.id,
      settledAt: r.settled_at,
      verifiedVia: 'model_forecasts: status=settled, outcome i brier_score zapisane przy rozliczeniu',
      record: corpusRecord({
        user: `Prognoza kalibracyjna (domena: ${r.domain}). Zdarzenie: ${r.claim} Kryterium rozstrzygnięcia: ${r.criterion} Podaj prawdopodobieństwo zdarzenia liczbą z przedziału 0–1.`,
        assistant: `Prawdopodobieństwo: ${fmtProb(r.probability)}. Wynik rzeczywisty: ${r.outcome === 1 ? 'zdarzenie nastąpiło' : 'zdarzenie nie nastąpiło'}. Błąd Briera tej prognozy: ${fmtBrier(r.brier_score)}.`,
        sourceTag: 'core:model_forecast',
        category: 'forecast_calibration',
        verification: 'settled_outcome_in_system_data',
        provenance: { forecast_id: r.id, provider: r.provider, model: r.model, domain: r.domain, settled_at: r.settled_at },
      }),
    });
  }

  // --- rozliczone prognozy Brain (wynik z brain_feedback)
  const { results: brainRows } = await db
    .prepare(
      `SELECT t.* FROM brain_forecasts t
        WHERE t.organization_id = ? AND t.status = 'settled' AND t.settled_outcome_key IS NOT NULL AND t.brier_score IS NOT NULL
          AND ${notYet('brain_forecast')}
        ORDER BY t.settled_at ASC LIMIT ?`,
    )
    .bind(organizationId, organizationId, HARVEST_CANDIDATE_LIMIT)
    .all<{ id: string; task_type: string; outcomes_json: string; settled_outcome_key: string; brier_score: number; settled_at: string }>()
    .catch(() => ({ results: [] as never[] }));
  for (const r of brainRows) {
    let outcomes: { key: string; probability: number }[] = [];
    try {
      outcomes = JSON.parse(r.outcomes_json) as { key: string; probability: number }[];
    } catch {
      continue;
    }
    const lines = outcomes.map((o) => `${o.key}: ${fmtProb(o.probability)}`).join(', ');
    out.push({
      source: 'brain_forecast',
      sourceRef: r.id,
      settledAt: r.settled_at,
      verifiedVia: 'brain_forecasts: rozliczona wynikiem z brain_feedback',
      record: corpusRecord({
        user: `Prognoza wyniku zadania Brain (typ zadania: ${r.task_type}). Podaj prawdopodobieństwa wyników: success, partial, failure.`,
        assistant: `Prawdopodobieństwa: ${lines}. Wynik rzeczywisty: ${r.settled_outcome_key}. Błąd Briera tej prognozy: ${fmtBrier(r.brier_score)}.`,
        sourceTag: 'core:brain_forecast',
        category: 'forecast_calibration',
        verification: 'settled_outcome_in_system_data',
        provenance: { forecast_id: r.id, task_type: r.task_type, settled_at: r.settled_at },
      }),
    });
  }

  // --- rozliczone prognozy warstwy strategii
  const { results: strategyRows } = await db
    .prepare(
      `SELECT t.* FROM strategy_forecasts t
        WHERE t.organization_id = ? AND t.status = 'settled' AND t.brier_score IS NOT NULL AND t.actual_json IS NOT NULL
          AND ${notYet('strategy_forecast')}
        ORDER BY t.settled_at ASC LIMIT ?`,
    )
    .bind(organizationId, organizationId, HARVEST_CANDIDATE_LIMIT)
    .all<{ id: string; forecast_type: string; subject_key: string; prediction_json: string; actual_json: string; brier_score: number; settled_at: string }>()
    .catch(() => ({ results: [] as never[] }));
  for (const r of strategyRows) {
    out.push({
      source: 'strategy_forecast',
      sourceRef: r.id,
      settledAt: r.settled_at,
      verifiedVia: 'strategy_forecasts: status=settled, actual_json i brier_score zapisane przy rozliczeniu',
      record: corpusRecord({
        user: `Prognoza warstwy strategii (typ: ${r.forecast_type}, podmiot: ${r.subject_key}). Treść prognozy: ${r.prediction_json}`,
        assistant: `Wynik rzeczywisty: ${r.actual_json}. Błąd Briera tej prognozy: ${fmtBrier(r.brier_score)}.`,
        sourceTag: 'core:strategy_forecast',
        category: 'forecast_calibration',
        verification: 'settled_outcome_in_system_data',
        provenance: { forecast_id: r.id, forecast_type: r.forecast_type, subject_key: r.subject_key, settled_at: r.settled_at },
      }),
    });
  }

  // --- rozliczone scenariusze (wynik + Brier powiązanej prognozy)
  const { results: scenarioRows } = await db
    .prepare(
      `SELECT t.*, mf.brier_score AS linked_brier FROM core_scenarios t
         LEFT JOIN model_forecasts mf ON mf.id = t.forecast_id
        WHERE t.organization_id = ? AND t.status = 'settled' AND t.outcome IS NOT NULL
          AND ${notYet('scenario')}
        ORDER BY t.settled_at ASC LIMIT ?`,
    )
    .bind(organizationId, organizationId, HARVEST_CANDIDATE_LIMIT)
    .all<{
      id: string;
      title: string;
      situation: string;
      probability: number;
      horizon_days: number;
      outcome: string;
      detector_missed: number;
      linked_brier: number | null;
      settled_at: string;
      generator_provider: string;
      generator_model: string;
    }>()
    .catch(() => ({ results: [] as never[] }));
  const outcomePl: Record<string, string> = {
    occurred: 'sytuacja nastąpiła',
    not_occurred: 'sytuacja nie nastąpiła w horyzoncie',
    occurred_differently: 'sytuacja nastąpiła w innej formie niż opisana',
  };
  for (const r of scenarioRows) {
    out.push({
      source: 'scenario',
      sourceRef: r.id,
      settledAt: r.settled_at,
      verifiedVia: 'core_scenarios: status=settled z outcome; Brier z powiązanej prognozy model_forecasts',
      record: corpusRecord({
        user: `Scenariusz: ${r.title}. Sytuacja: ${r.situation} Podaj prawdopodobieństwo, że sytuacja nastąpi w horyzoncie ${r.horizon_days} dni.`,
        assistant:
          `Prawdopodobieństwo: ${fmtProb(r.probability)}. Wynik: ${outcomePl[r.outcome] ?? r.outcome}.` +
          (r.linked_brier !== null ? ` Błąd Briera powiązanej prognozy: ${fmtBrier(r.linked_brier)}.` : '') +
          (r.detector_missed === 1 ? ' Detektor ani razu nie zapalił sygnałów przed zdarzeniem — przeoczenie detekcji wraca jako lekcja.' : ''),
        sourceTag: 'core:scenario',
        category: 'scenario_calibration',
        verification: 'settled_outcome_in_system_data',
        provenance: {
          scenario_id: r.id,
          generator: `${r.generator_provider}/${r.generator_model}`,
          outcome: r.outcome,
          detector_missed: r.detector_missed === 1,
          settled_at: r.settled_at,
        },
      }),
    });
  }

  out.sort((a, b) => a.settledAt.localeCompare(b.settledAt));
  return out;
}

/** Bramka udziału źródła: żadne źródło nie przekracza 40% puli
 * kandydatów dnia; nadwyżka zostaje kandydatem kolejnych dni
 * (nie jest odrzucana na zawsze). Przy jednym aktywnym źródle
 * limit też obowiązuje — dopływ rozkłada się w czasie zamiast
 * zalać korpus jednym typem zadań. */
export function applySourceShareCap(candidates: HarvestCandidate[]): { accepted: HarvestCandidate[]; capped: Record<string, number> } {
  const total = candidates.length;
  if (total === 0) return { accepted: [], capped: {} };
  const cap = Math.max(1, Math.floor(total * HARVEST_SOURCE_SHARE_CAP));
  const perSource = new Map<string, number>();
  const accepted: HarvestCandidate[] = [];
  const capped: Record<string, number> = {};
  for (const c of candidates) {
    const n = perSource.get(c.source) ?? 0;
    if (n >= cap) {
      capped[c.source] = (capped[c.source] ?? 0) + 1;
      continue;
    }
    perSource.set(c.source, n + 1);
    accepted.push(c);
  }
  return { accepted, capped };
}

export async function harvestToCorpus(
  db: D1Database,
  organizationId: string,
  dayKey: string,
): Promise<{ added: number; bySource: Record<string, number>; capped: Record<string, number> }> {
  const candidates = await collectHarvestCandidates(db, organizationId);
  const { accepted, capped } = applySourceShareCap(candidates);
  const bySource: Record<string, number> = {};
  let added = 0;
  for (const c of accepted) {
    const recordJson = JSON.stringify(c.record);
    const hash = await sha256Hex(recordJson);
    const res = await db
      .prepare(
        `INSERT INTO learning_corpus (id, organization_id, source, source_ref, content_hash, record_json, verified_via, day_key, harvested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (organization_id, source, source_ref) DO NOTHING`,
      )
      .bind(newId(), organizationId, c.source, c.sourceRef, hash, recordJson, c.verifiedVia, dayKey, nowIso())
      .run()
      .catch(() => null);
    // Drugi konflikt (content_hash) łapie ten sam .catch przez
    // błąd zapytania — rekord bliźniaczy treścią jest pomijany,
    // nie duplikowany.
    if (res && res.meta.changes > 0) {
      added++;
      bySource[c.source] = (bySource[c.source] ?? 0) + 1;
    }
  }
  return { added, bySource, capped };
}

// ------------------------------------------------------------ 3. raport dobowy
interface CalibrationClass {
  settled: number;
  mean_brier: number | null;
  mean_brier_7d: number | null;
  mean_brier_prev_7d: number | null;
}

async function calibrationSnapshot(db: D1Database, organizationId: string, now: Date): Promise<Record<string, CalibrationClass>> {
  const out: Record<string, CalibrationClass> = {};
  const dayMs = 24 * 3600_000;
  const since7 = new Date(now.getTime() - 7 * dayMs).toISOString();
  const since14 = new Date(now.getTime() - 14 * dayMs).toISOString();
  const add = async (
    prefix: string,
    rows: { cls: string; brier_score: number | null; settled_at: string | null }[],
  ): Promise<void> => {
    const byClass = new Map<string, { all: number[]; last7: number[]; prev7: number[] }>();
    for (const r of rows) {
      if (r.brier_score === null) continue;
      const key = `${prefix}:${r.cls}`;
      const bucket = byClass.get(key) ?? { all: [], last7: [], prev7: [] };
      bucket.all.push(r.brier_score);
      if (r.settled_at && r.settled_at >= since7) bucket.last7.push(r.brier_score);
      else if (r.settled_at && r.settled_at >= since14) bucket.prev7.push(r.brier_score);
      byClass.set(key, bucket);
    }
    const mean = (xs: number[]): number | null => (xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10_000) / 10_000);
    for (const [key, b] of byClass) {
      out[key] = { settled: b.all.length, mean_brier: mean(b.all), mean_brier_7d: mean(b.last7), mean_brier_prev_7d: mean(b.prev7) };
    }
  };
  const brain = await db
    .prepare("SELECT task_type AS cls, brier_score, settled_at FROM brain_forecasts WHERE organization_id = ? AND status = 'settled' LIMIT 5000")
    .bind(organizationId)
    .all<{ cls: string; brier_score: number | null; settled_at: string | null }>()
    .catch(() => ({ results: [] as { cls: string; brier_score: number | null; settled_at: string | null }[] }));
  await add('brain', brain.results);
  const strategy = await db
    .prepare("SELECT forecast_type AS cls, brier_score, settled_at FROM strategy_forecasts WHERE organization_id = ? AND status = 'settled' LIMIT 5000")
    .bind(organizationId)
    .all<{ cls: string; brier_score: number | null; settled_at: string | null }>()
    .catch(() => ({ results: [] as { cls: string; brier_score: number | null; settled_at: string | null }[] }));
  await add('strategy', strategy.results);
  const model = await db
    .prepare("SELECT domain AS cls, brier_score, settled_at FROM model_forecasts WHERE org_id = ? AND status = 'settled' LIMIT 5000")
    .bind(organizationId)
    .all<{ cls: string; brier_score: number | null; settled_at: string | null }>()
    .catch(() => ({ results: [] as { cls: string; brier_score: number | null; settled_at: string | null }[] }));
  await add('model', model.results);
  return out;
}

interface ReportRow {
  id: string;
  organization_id: string;
  day_key: string;
  status: DailyLearningReport['status'];
  settled_brain: number;
  settled_strategy: number;
  settled_scenarios: number;
  settled_model: number;
  pending_unverifiable: number;
  awaiting_fact: number;
  harvested_new: number;
  harvested_by_source_json: string;
  capped_by_source_json: string;
  corpus_total: number;
  calibration_json: string;
  note: string | null;
  started_at: string;
  finished_at: string | null;
}

function reportDto(r: ReportRow): DailyLearningReport {
  const parse = (s: string): Record<string, unknown> => {
    try {
      return JSON.parse(s) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  return {
    id: r.id,
    organization_id: r.organization_id,
    day_key: r.day_key,
    status: r.status,
    settled_brain: r.settled_brain,
    settled_strategy: r.settled_strategy,
    settled_scenarios: r.settled_scenarios,
    settled_model: r.settled_model,
    pending_unverifiable: r.pending_unverifiable,
    awaiting_fact: r.awaiting_fact,
    harvested_new: r.harvested_new,
    harvested_by_source: parse(r.harvested_by_source_json) as Record<string, number>,
    capped_by_source: parse(r.capped_by_source_json) as Record<string, number>,
    corpus_total: r.corpus_total,
    calibration: parse(r.calibration_json),
    note: r.note,
    started_at: r.started_at,
    finished_at: r.finished_at,
  };
}

async function getReport(db: D1Database, organizationId: string, dayKey: string): Promise<ReportRow | null> {
  return db
    .prepare('SELECT * FROM learning_daily_reports WHERE organization_id = ? AND day_key = ?')
    .bind(organizationId, dayKey)
    .first<ReportRow>()
    .catch(() => null);
}

async function writeReport(db: D1Database, row: ReportRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO learning_daily_reports (id, organization_id, day_key, status, settled_brain, settled_strategy,
         settled_scenarios, settled_model, pending_unverifiable, awaiting_fact, harvested_new,
         harvested_by_source_json, capped_by_source_json, corpus_total, calibration_json, note,
         started_at, finished_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, day_key) DO UPDATE SET
         status = excluded.status, settled_brain = excluded.settled_brain, settled_strategy = excluded.settled_strategy,
         settled_scenarios = excluded.settled_scenarios, settled_model = excluded.settled_model,
         pending_unverifiable = excluded.pending_unverifiable, awaiting_fact = excluded.awaiting_fact,
         harvested_new = excluded.harvested_new, harvested_by_source_json = excluded.harvested_by_source_json,
         capped_by_source_json = excluded.capped_by_source_json, corpus_total = excluded.corpus_total,
         calibration_json = excluded.calibration_json, note = excluded.note,
         started_at = excluded.started_at, finished_at = excluded.finished_at`,
    )
    .bind(
      row.id,
      row.organization_id,
      row.day_key,
      row.status,
      row.settled_brain,
      row.settled_strategy,
      row.settled_scenarios,
      row.settled_model,
      row.pending_unverifiable,
      row.awaiting_fact,
      row.harvested_new,
      row.harvested_by_source_json,
      row.capped_by_source_json,
      row.corpus_total,
      row.calibration_json,
      row.note,
      row.started_at,
      row.finished_at,
      nowIso(),
    )
    .run();
}

export interface DailyLearningRunResult {
  status: 'completed' | 'already_ran' | 'failed' | 'skipped_no_learning_consent';
  dayKey: string;
  report: DailyLearningReport | null;
}

/** Jeden pełny cykl dobowy dla organizacji. Znak wodny:
 * learning_daily_reports (organization_id, day_key) — drugi
 * przebieg tej samej doby zwraca zapisany raport bez pracy. */
export async function runDailyLearningCycle(
  env: Env,
  organizationId: string,
  opts: { now?: Date } = {},
): Promise<DailyLearningRunResult> {
  const db = env.DB;
  const now = opts.now ?? new Date();
  const dayKey = warsawParts(now).dateKey;
  const existing = await getReport(db, organizationId, dayKey);
  if (existing && existing.status !== 'failed') {
    return { status: existing.status === 'skipped_no_learning_consent' ? 'skipped_no_learning_consent' : 'already_ran', dayKey, report: reportDto(existing) };
  }
  const startedAt = nowIso();
  const base: ReportRow = {
    id: existing?.id ?? newId(),
    organization_id: organizationId,
    day_key: dayKey,
    status: 'completed',
    settled_brain: 0,
    settled_strategy: 0,
    settled_scenarios: 0,
    settled_model: 0,
    pending_unverifiable: 0,
    awaiting_fact: 0,
    harvested_new: 0,
    harvested_by_source_json: '{}',
    capped_by_source_json: '{}',
    corpus_total: 0,
    calibration_json: '{}',
    note: null,
    started_at: startedAt,
    finished_at: null,
  };
  try {
    if (!(await learningAllowed(db, organizationId))) {
      const row: ReportRow = {
        ...base,
        status: 'skipped_no_learning_consent',
        note: 'Organizacja nie ma zgody na uczenie (plan testowy bez learning consent) — cykl niczego nie rozliczył ani nie zebrał; raport istnieje, żeby brak był widoczny, nie cichy.',
        finished_at: nowIso(),
      };
      await writeReport(db, row);
      return { status: 'skipped_no_learning_consent', dayKey, report: reportDto(row) };
    }
    const sweep = await runSettlementSweep(db, organizationId, now);
    const harvest = await harvestToCorpus(db, organizationId, dayKey);
    const corpusRow = await db
      .prepare('SELECT COUNT(*) AS n FROM learning_corpus WHERE organization_id = ?')
      .bind(organizationId)
      .first<{ n: number }>()
      .catch(() => null);
    const calibration = await calibrationSnapshot(db, organizationId, now);
    const nothingMoved = sweep.brain + sweep.strategy + sweep.scenarios + sweep.model + harvest.added === 0;
    const row: ReportRow = {
      ...base,
      status: 'completed',
      settled_brain: sweep.brain,
      settled_strategy: sweep.strategy,
      settled_scenarios: sweep.scenarios,
      settled_model: sweep.model,
      pending_unverifiable: sweep.pending_unverifiable,
      awaiting_fact: sweep.awaiting_fact,
      harvested_new: harvest.added,
      harvested_by_source_json: JSON.stringify(harvest.bySource),
      capped_by_source_json: JSON.stringify(harvest.capped),
      corpus_total: corpusRow?.n ?? 0,
      calibration_json: JSON.stringify(calibration),
      note: nothingMoved
        ? 'Dzień bez rozliczalnych wyników i bez nowych zweryfikowanych rekordów — raport z zerami jest stanem faktycznym, nie awarią cyklu.'
        : null,
      finished_at: nowIso(),
    };
    await writeReport(db, row);
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'learning.daily_cycle_completed',
      entityType: 'learning_daily_report',
      entityId: dayKey,
      metadata: {
        settled_brain: row.settled_brain,
        settled_strategy: row.settled_strategy,
        settled_scenarios: row.settled_scenarios,
        settled_model: row.settled_model,
        pending_unverifiable: row.pending_unverifiable,
        harvested_new: row.harvested_new,
        corpus_total: row.corpus_total,
      },
    }).catch(() => undefined);
    return { status: 'completed', dayKey, report: reportDto(row) };
  } catch (e) {
    await writeReport(db, { ...base, status: 'failed', note: e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500), finished_at: nowIso() }).catch(
      () => undefined,
    );
    throw e;
  }
}

/** Cron entry: cykl dla każdej organizacji z powierzchnią
 * uczenia, raz na dobę warszawską, nie wcześniej niż o 03:00
 * czasu warszawskiego (po starcie okna DREAMS; rozliczenia
 * doby nie zależą od godziny, znak wodny pilnuje jednokrotności). */
export async function runDailyLearningCycles(env: Env, now: Date = new Date()): Promise<{ organizations: number; completed: number; skipped: number }> {
  if (warsawParts(now).hour < DAILY_LEARNING_START_HOUR_WARSAW) return { organizations: 0, completed: 0, skipped: 0 };
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT organization_id AS org FROM brain_forecasts GROUP BY organization_id
       UNION SELECT org_id AS org FROM model_forecasts GROUP BY org_id
       UNION SELECT organization_id AS org FROM strategy_forecasts GROUP BY organization_id
       UNION SELECT organization_id AS org FROM core_scenarios GROUP BY organization_id
       UNION SELECT organization_id AS org FROM learn_cycles GROUP BY organization_id`,
    )
    .all<{ org: string }>()
    .catch(() => ({ results: [] as { org: string }[] }));
  let completed = 0;
  let skipped = 0;
  for (const row of results) {
    const result = await runDailyLearningCycle(env, row.org, { now }).catch((e: unknown) => {
      console.error(`daily learning cycle failed for ${row.org}:`, e instanceof Error ? e.message : String(e));
      return null;
    });
    if (result?.status === 'completed') completed++;
    else if (result?.status === 'skipped_no_learning_consent') skipped++;
  }
  return { organizations: results.length, completed, skipped };
}

/** Powierzchnia admina: ostatni raport + historia + rozmiar
 * korpusu. Brak raportów = jawne null i zera, nie błąd. */
export async function latestLearningStatus(
  db: D1Database,
  organizationId: string,
): Promise<{ latest: DailyLearningReport | null; history: DailyLearningReport[]; corpus_total: number }> {
  const { results } = await db
    .prepare('SELECT * FROM learning_daily_reports WHERE organization_id = ? ORDER BY day_key DESC LIMIT 7')
    .bind(organizationId)
    .all<ReportRow>()
    .catch(() => ({ results: [] as ReportRow[] }));
  const corpus = await db
    .prepare('SELECT COUNT(*) AS n FROM learning_corpus WHERE organization_id = ?')
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  const history = results.map(reportDto);
  return { latest: history[0] ?? null, history, corpus_total: corpus?.n ?? 0 };
}

/** Eksport korpusu jako JSONL — format 1:1 z plikami
 * core-train/dataset_v*.jsonl (jeden rekord JSON na linię). */
export async function corpusJsonl(db: D1Database, organizationId: string): Promise<string> {
  const { results } = await db
    .prepare('SELECT record_json FROM learning_corpus WHERE organization_id = ? ORDER BY harvested_at ASC, id ASC LIMIT 10000')
    .bind(organizationId)
    .all<{ record_json: string }>()
    .catch(() => ({ results: [] as { record_json: string }[] }));
  return results.map((r) => r.record_json).join('\n');
}
