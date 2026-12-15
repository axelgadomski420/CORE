import { appendAudit, newId, nowIso } from './db.js';
import { LLM_POOL, getPoolSnapshot } from './llm-optimizer.js';
import { recordFinding } from './findings.js';

/**
 * CF-24 FORECAST — the prediction engine of the strategy layer
 * (design docs/CF24_STRATEGY_DESIGN.md §4; owner extension
 * 2026-12-15 17:02: forecasts feed planning and optimization,
 * they are not a separate toy).
 *
 * One pattern for all four forecast types, inherited from the
 * BRAIN forecast (src/brain.ts): the prediction is DETERMINISTIC
 * (base rates and burn rates from the organization's OWN data —
 * no model call, no invented numbers), it is FROZEN in
 * strategy_forecasts at creation, and it is settled
 * deterministically with a Brier score once the fact is known.
 * Calibration is reported per forecast type.
 *
 * The CF-24 layer is STRICTER than BRAIN about thin data: below
 * STRATEGY_FORECAST_MIN_SAMPLE settled observations a forecast
 * ABSTAINS — prediction_json carries { abstained: true } and no
 * probability at all, calibration_status stays
 * 'insufficient_data', and no consumer (planner, executor, UI)
 * may treat it as a number. Every DTO marks the forecast as
 * kind: 'ai_prediction' — a prediction, never a certainty and
 * never a statutory/official figure.
 */

export const STRATEGY_FORECAST_MIN_SAMPLE = 10;
/** Pool burn-rate forecasts need a busier signal than outcome
 * base rates: fewer than this many calls today is weather noise. */
export const POOL_FORECAST_MIN_CALLS = 20;
/** Load-pattern forecasts abstain below this many usage events
 * in the 14-day window. */
export const LOAD_PATTERN_MIN_EVENTS = 100;

export type StrategyForecastType = 'pool_exhaustion' | 'mission_outcome' | 'step_failure' | 'load_pattern';
export type CalibrationStatus = 'tracking' | 'insufficient_data';

export interface StrategyForecastRow {
  id: string;
  organization_id: string;
  forecast_type: StrategyForecastType;
  subject_key: string;
  mission_id: string | null;
  prediction_json: string;
  abstained: number;
  calibration_status: CalibrationStatus;
  history_sample: number;
  status: 'open' | 'settled';
  actual_json: string | null;
  brier_score: number | null;
  created_at: string;
  settled_at: string | null;
}

export interface ForecastVerdict {
  /** Every forecast surface carries this marker: the number is a
   * prediction produced from historical data, never a fact. */
  kind: 'ai_prediction';
  abstained: boolean;
  reason?: 'insufficient_data';
  sample: number;
  calibration_status: CalibrationStatus;
}

// ------------------------------------------------------------ Warsaw time helpers
const warsawFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function warsawParts(at: Date): { dateKey: string; hour: number; minute: number } {
  const parts = Object.fromEntries(warsawFmt.formatToParts(at).map((p) => [p.type, p.value]));
  return {
    dateKey: `${parts['year']}-${parts['month']}-${parts['day']}`,
    hour: Number(parts['hour'] ?? '0'),
    minute: Number(parts['minute'] ?? '0'),
  };
}

/** Fraction of the Warsaw day already elapsed, in hours (0-24). */
export function warsawHoursElapsed(at: Date = new Date()): number {
  const { hour, minute } = warsawParts(at);
  return hour + minute / 60;
}

export function brierBinary(probability: number, outcome: 0 | 1): number {
  return Math.round((probability - outcome) ** 2 * 10_000) / 10_000;
}

// ------------------------------------------------------------ record + settle
async function recordForecast(
  db: D1Database,
  input: {
    organizationId: string;
    forecastType: StrategyForecastType;
    subjectKey: string;
    missionId?: string | null;
    prediction: Record<string, unknown>;
    abstained: boolean;
    sample: number;
  },
): Promise<StrategyForecastRow> {
  const id = newId();
  const calibrationStatus: CalibrationStatus = input.abstained ? 'insufficient_data' : 'tracking';
  await db
    .prepare(
      `INSERT INTO strategy_forecasts (id, organization_id, forecast_type, subject_key, mission_id, prediction_json,
         abstained, calibration_status, history_sample, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    )
    .bind(
      id,
      input.organizationId,
      input.forecastType,
      input.subjectKey,
      input.missionId ?? null,
      JSON.stringify(input.prediction),
      input.abstained ? 1 : 0,
      calibrationStatus,
      input.sample,
      nowIso(),
    )
    .run();
  const row = await db.prepare('SELECT * FROM strategy_forecasts WHERE id = ?').bind(id).first<StrategyForecastRow>();
  return row!;
}

async function settleForecast(
  db: D1Database,
  organizationId: string,
  forecastId: string,
  actual: Record<string, unknown>,
  brier: number | null,
): Promise<void> {
  await db
    .prepare("UPDATE strategy_forecasts SET status = 'settled', actual_json = ?, brier_score = ?, settled_at = ? WHERE id = ? AND status = 'open'")
    .bind(JSON.stringify(actual), brier, nowIso(), forecastId)
    .run()
    .catch(() => undefined);
}

/** Calibration per forecast type: how many forecasts were scored
 * and their mean Brier (lower = better; 0.25 is the coin-flip
 * line for binary forecasts). Types without scored settlements
 * report insufficient_data — the card shows the abstention, not
 * a fake accuracy. */
export async function forecastCalibration(
  db: D1Database,
  organizationId: string,
): Promise<Record<StrategyForecastType, { settled: number; scored: number; mean_brier: number | null; calibration_status: CalibrationStatus }>> {
  const { results } = await db
    .prepare(
      `SELECT forecast_type, COUNT(*) AS settled, SUM(CASE WHEN brier_score IS NOT NULL THEN 1 ELSE 0 END) AS scored,
              AVG(brier_score) AS mean_brier
         FROM strategy_forecasts WHERE organization_id = ? AND status = 'settled' GROUP BY forecast_type`,
    )
    .bind(organizationId)
    .all<{ forecast_type: StrategyForecastType; settled: number; scored: number; mean_brier: number | null }>()
    .catch(() => ({ results: [] as { forecast_type: StrategyForecastType; settled: number; scored: number; mean_brier: number | null }[] }));
  const out = {} as Record<StrategyForecastType, { settled: number; scored: number; mean_brier: number | null; calibration_status: CalibrationStatus }>;
  for (const t of ['pool_exhaustion', 'mission_outcome', 'step_failure', 'load_pattern'] as StrategyForecastType[]) {
    const row = results.find((r) => r.forecast_type === t);
    const scored = row?.scored ?? 0;
    out[t] = {
      settled: row?.settled ?? 0,
      scored,
      mean_brier: row?.mean_brier !== null && row?.mean_brier !== undefined ? Math.round(row.mean_brier * 10_000) / 10_000 : null,
      calibration_status: scored >= STRATEGY_FORECAST_MIN_SAMPLE ? 'tracking' : 'insufficient_data',
    };
  }
  return out;
}

// ------------------------------------------------------------ 4.2 mission outcome
export interface MissionOutcomeForecast extends ForecastVerdict {
  probability: number | null;
  basis: 'variant_history' | 'task_type_history' | null;
  forecast_id: string;
}

/** Success base rate for (task_type[, variant]) from settled
 * strategy runs. Variant history wins when it alone clears the
 * sample threshold; otherwise the task type's whole history is
 * the basis; below the threshold everywhere the forecast
 * abstains and NO probability is produced. Laplace smoothing
 * (+1/+2) mirrors the BRAIN forecast. */
export async function forecastMissionOutcome(
  db: D1Database,
  organizationId: string,
  input: { taskType: string; variantKey: string; missionId: string },
): Promise<MissionOutcomeForecast> {
  const rate = async (variant: string | null): Promise<{ sample: number; successes: number }> => {
    const row = await db
      .prepare(
        variant
          ? "SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS ok FROM strategy_runs WHERE organization_id = ? AND task_type = ? AND chosen_variant = ? AND status IN ('done','failed')"
          : "SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS ok FROM strategy_runs WHERE organization_id = ? AND task_type = ? AND status IN ('done','failed')",
      )
      .bind(...(variant ? [organizationId, input.taskType, variant] : [organizationId, input.taskType]))
      .first<{ n: number; ok: number | null }>()
      .catch(() => null);
    return { sample: row?.n ?? 0, successes: row?.ok ?? 0 };
  };
  const variantRate = await rate(input.variantKey);
  const typeRate = variantRate.sample >= STRATEGY_FORECAST_MIN_SAMPLE ? variantRate : await rate(null);
  const basis: MissionOutcomeForecast['basis'] =
    variantRate.sample >= STRATEGY_FORECAST_MIN_SAMPLE ? 'variant_history' : typeRate.sample >= STRATEGY_FORECAST_MIN_SAMPLE ? 'task_type_history' : null;
  const chosen = basis === 'variant_history' ? variantRate : typeRate;
  const abstained = basis === null;
  const probability = abstained ? null : Math.round(((chosen.successes + 1) / (chosen.sample + 2)) * 10_000) / 10_000;
  const row = await recordForecast(db, {
    organizationId,
    forecastType: 'mission_outcome',
    subjectKey: `${input.taskType}:${input.variantKey}`,
    missionId: input.missionId,
    prediction: abstained
      ? { abstained: true, reason: 'insufficient_data', task_type: input.taskType, variant: input.variantKey }
      : { probability, task_type: input.taskType, variant: input.variantKey, basis },
    abstained,
    sample: chosen.sample,
  });
  return {
    kind: 'ai_prediction',
    abstained,
    ...(abstained ? { reason: 'insufficient_data' as const } : {}),
    sample: chosen.sample,
    calibration_status: abstained ? 'insufficient_data' : 'tracking',
    probability,
    basis,
    forecast_id: row.id,
  };
}

/** Settle every open mission-outcome forecast of a mission once
 * its terminal state is known (done = 1, failed = 0). Abstained
 * forecasts settle without a score — they never made a claim. */
export async function settleMissionOutcomeForecasts(
  db: D1Database,
  organizationId: string,
  missionId: string,
  outcome: 0 | 1,
): Promise<void> {
  const { results } = await db
    .prepare("SELECT * FROM strategy_forecasts WHERE organization_id = ? AND mission_id = ? AND forecast_type = 'mission_outcome' AND status = 'open'")
    .bind(organizationId, missionId)
    .all<StrategyForecastRow>()
    .catch(() => ({ results: [] as StrategyForecastRow[] }));
  for (const row of results) {
    const prediction = JSON.parse(row.prediction_json) as { probability?: number };
    const brier = row.abstained === 0 && typeof prediction.probability === 'number' ? brierBinary(prediction.probability, outcome) : null;
    await settleForecast(db, organizationId, row.id, { mission_outcome: outcome === 1 ? 'done' : 'failed' }, brier);
  }
}

// ------------------------------------------------------------ 4.3 step failure
export interface StepFailureForecast extends ForecastVerdict {
  risk: number | null;
  forecast_id: string | null;
}

/** First-attempt failure rate for (agent_id, step kind) from the
 * mission_steps ledger: a step counts as troubled when it needed
 * more than one attempt or never completed (dead/blocked). When
 * the planner asks (missionId given), the forecast is frozen so
 * the outcome can be settled and scored per step. */
export async function forecastStepFailure(
  db: D1Database,
  organizationId: string,
  input: { agentId: string; stepKind: string; stepKey?: string; missionId?: string },
): Promise<StepFailureForecast> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN attempts > 1 OR status IN ('dead','blocked') THEN 1 ELSE 0 END) AS troubled
         FROM mission_steps
        WHERE organization_id = ? AND agent_id = ? AND kind = ? AND status IN ('done','dead','blocked')`,
    )
    .bind(organizationId, input.agentId, input.stepKind)
    .first<{ n: number; troubled: number | null }>()
    .catch(() => null);
  const sample = row?.n ?? 0;
  const troubled = row?.troubled ?? 0;
  const abstained = sample < STRATEGY_FORECAST_MIN_SAMPLE;
  const risk = abstained ? null : Math.round(((troubled + 1) / (sample + 2)) * 10_000) / 10_000;
  let forecastId: string | null = null;
  if (input.missionId) {
    const recorded = await recordForecast(db, {
      organizationId,
      forecastType: 'step_failure',
      subjectKey: `${input.agentId}:${input.stepKind}`,
      missionId: input.missionId,
      prediction: abstained
        ? { abstained: true, reason: 'insufficient_data', agent_id: input.agentId, step_kind: input.stepKind, step_key: input.stepKey ?? null }
        : { risk, agent_id: input.agentId, step_kind: input.stepKind, step_key: input.stepKey ?? null },
      abstained,
      sample,
    });
    forecastId = recorded.id;
  }
  return {
    kind: 'ai_prediction',
    abstained,
    ...(abstained ? { reason: 'insufficient_data' as const } : {}),
    sample,
    calibration_status: abstained ? 'insufficient_data' : 'tracking',
    risk,
    forecast_id: forecastId,
  };
}

/** Settle a mission's open step-failure forecasts from the final
 * step rows: outcome 1 when the step's first attempt failed
 * (attempts > 1 or the step never completed), else 0. */
export async function settleStepFailureForecasts(
  db: D1Database,
  organizationId: string,
  missionId: string,
  steps: { step_key: string; attempts: number; status: string }[],
): Promise<void> {
  const { results } = await db
    .prepare("SELECT * FROM strategy_forecasts WHERE organization_id = ? AND mission_id = ? AND forecast_type = 'step_failure' AND status = 'open'")
    .bind(organizationId, missionId)
    .all<StrategyForecastRow>()
    .catch(() => ({ results: [] as StrategyForecastRow[] }));
  for (const row of results) {
    const prediction = JSON.parse(row.prediction_json) as { risk?: number; step_key?: string | null };
    const step = steps.find((s) => s.step_key === prediction.step_key);
    if (!step) {
      await settleForecast(db, organizationId, row.id, { step_outcome: 'step_not_found' }, null);
      continue;
    }
    const failedFirst = step.attempts > 1 || step.status === 'dead' || step.status === 'blocked' ? 1 : 0;
    const brier = row.abstained === 0 && typeof prediction.risk === 'number' ? brierBinary(prediction.risk, failedFirst as 0 | 1) : null;
    await settleForecast(db, organizationId, row.id, { step_key: step.step_key, first_attempt_failed: failedFirst === 1 }, brier);
  }
}

// ------------------------------------------------------------ 4.1 pool exhaustion
export interface PoolExhaustionForecast extends ForecastVerdict {
  provider: string;
  model: string;
  eta_hours: number | null;
  will_exhaust_today: boolean | null;
  probability: number | null;
  pct_used: number | null;
}

/** Burn-rate forecast for one chat pool: today's calls extrapolated
 * linearly against the pool's daily cap. The exhaustion
 * probability is a DECLARED heuristic — p = hoursLeft /
 * (hoursLeft + etaHours) — deterministic, frozen with the
 * forecast, and judged by its Brier settlements like every other
 * type; it is not presented as anything more. */
export async function computePoolExhaustion(
  db: D1Database,
  organizationId: string,
  now: Date = new Date(),
): Promise<PoolExhaustionForecast[]> {
  const snapshot = await getPoolSnapshot(db, organizationId);
  const elapsed = Math.max(0.5, warsawHoursElapsed(now));
  const hoursLeft = Math.max(0, 24 - elapsed);
  const out: PoolExhaustionForecast[] = [];
  for (const pool of snapshot) {
    if (!pool.entry.chatPrimary || pool.entry.billingType !== 'free') continue;
    const limit = pool.entry.dailyRequests;
    const used = pool.callsToday;
    const abstained = limit === null || used < POOL_FORECAST_MIN_CALLS;
    let etaHours: number | null = null;
    let probability: number | null = null;
    let willExhaust: boolean | null = null;
    if (!abstained && limit !== null) {
      const ratePerHour = used / elapsed;
      const remaining = Math.max(0, limit - used);
      etaHours = remaining === 0 ? 0 : Math.round((remaining / ratePerHour) * 100) / 100;
      willExhaust = etaHours < hoursLeft;
      probability = Math.round((hoursLeft / (hoursLeft + Math.max(etaHours, 0.01))) * 10_000) / 10_000;
      if (remaining === 0) probability = 1;
    }
    out.push({
      kind: 'ai_prediction',
      abstained,
      ...(abstained ? { reason: 'insufficient_data' as const } : {}),
      sample: used,
      calibration_status: abstained ? 'insufficient_data' : 'tracking',
      provider: pool.entry.provider,
      model: pool.entry.model,
      eta_hours: etaHours,
      will_exhaust_today: willExhaust,
      probability,
      pct_used: pool.pctUsed === null ? null : Math.round(pool.pctUsed * 1000) / 10,
    });
  }
  return out;
}

/** The planner-facing reaction (design §4.1a): providers whose
 * pool is forecast to exhaust within `withinHours` are skipped
 * BEFORE the fact — the same skip map the chat router already
 * honors for margins and cooldowns, with the reason named
 * 'forecast_margin'. Abstained forecasts never skip anything. */
export async function forecastPoolSkips(
  db: D1Database,
  organizationId: string,
  withinHours = 2,
): Promise<Map<string, string>> {
  const skips = new Map<string, string>();
  const forecasts = await computePoolExhaustion(db, organizationId).catch(() => [] as PoolExhaustionForecast[]);
  const healthy = forecasts.some((f) => !f.abstained && f.will_exhaust_today === false);
  if (!healthy) return skips; // never skip the last healthy road on a forecast
  for (const f of forecasts) {
    if (!f.abstained && f.eta_hours !== null && f.eta_hours < withinHours) skips.set(f.provider, 'forecast_margin');
  }
  return skips;
}

/** Hourly refresh (cron/LEARN path): settle yesterday's open pool
 * forecasts against the recorded daily aggregates, freeze today's
 * forecasts (one open row per pool per Warsaw day), and — when
 * EVERY chat pool is forecast to exhaust within the hour — put a
 * capacity alert in front of the owner as a finding (the
 * 'budgets' scope is forbidden to learning proposals by design,
 * so the owner's proposal channel here is the finding + the
 * strategy card; nothing about budgets changes silently). */
export async function refreshPoolForecasts(db: D1Database, organizationId: string): Promise<{ recorded: number; settled: number; capacity_alert: boolean }> {
  const now = new Date();
  const today = warsawParts(now).dateKey;
  let settled = 0;
  // ---- settle stale open forecasts (their day has ended)
  const { results: open } = await db
    .prepare("SELECT * FROM strategy_forecasts WHERE organization_id = ? AND forecast_type = 'pool_exhaustion' AND status = 'open'")
    .bind(organizationId)
    .all<StrategyForecastRow>()
    .catch(() => ({ results: [] as StrategyForecastRow[] }));
  for (const row of open) {
    const prediction = JSON.parse(row.prediction_json) as { day?: string; probability?: number; provider?: string; model?: string };
    if (prediction.day === today) continue;
    const dayRow = await db
      .prepare('SELECT calls FROM llm_usage_daily WHERE organization_id = ? AND day = ? AND provider = ? AND model = ?')
      .bind(organizationId, prediction.day ?? '', prediction.provider ?? '', prediction.model ?? '')
      .first<{ calls: number }>()
      .catch(() => null);
    const entry = LLM_POOL.find((e) => e.provider === prediction.provider && e.model === prediction.model && e.chatPrimary);
    const exhausted = entry?.dailyRequests != null && dayRow !== null ? (dayRow?.calls ?? 0) >= entry.dailyRequests : false;
    const brier = row.abstained === 0 && typeof prediction.probability === 'number' ? brierBinary(prediction.probability, exhausted ? 1 : 0) : null;
    await settleForecast(db, organizationId, row.id, { day: prediction.day ?? null, exhausted }, brier);
    settled++;
  }
  // ---- freeze today's forecasts (idempotent per pool per day)
  const forecasts = await computePoolExhaustion(db, organizationId, now);
  let recorded = 0;
  for (const f of forecasts) {
    const existing = open.find((r) => {
      const p = JSON.parse(r.prediction_json) as { day?: string; provider?: string; model?: string };
      return p.day === today && p.provider === f.provider && p.model === f.model;
    });
    if (existing) continue;
    await recordForecast(db, {
      organizationId,
      forecastType: 'pool_exhaustion',
      subjectKey: `pool:${f.provider}:${f.model}`,
      prediction: {
        day: today,
        provider: f.provider,
        model: f.model,
        eta_hours: f.eta_hours,
        will_exhaust_today: f.will_exhaust_today,
        probability: f.probability,
        pct_used: f.pct_used,
        heuristic: 'p = hoursLeft / (hoursLeft + etaHours) over a linear burn-rate extrapolation',
      },
      abstained: f.abstained,
      sample: f.sample,
    });
    recorded++;
  }
  // ---- capacity alert: every chat pool forecast to exhaust < 1 h
  const actionable = forecasts.filter((f) => !f.abstained);
  const capacityAlert = actionable.length > 0 && actionable.every((f) => f.eta_hours !== null && f.eta_hours < 1);
  if (capacityAlert) {
    await recordFinding(db, {
      organizationId,
      missionId: 'strategy-forecast',
      stepId: null,
      agentId: 'STRATEGY',
      kind: 'forecast',
      title: 'Prognoza: wszystkie pule modeli czatu mogą wyczerpać się w ciągu godziny',
      detail:
        'Warstwa strategii przewiduje (prognoza AI z tempa zużycia, nie pewnik) wyczerpanie wszystkich darmowych pul czatu w ciągu < 1 h. Obciążenie jest przesuwane między pulami automatycznie; włączenie płatnego fallbacku albo podniesienie budżetów to decyzja właściciela — system nie zmienia budżetów po cichu.',
      severity: 'high',
      evidence: [{ type: 'step_output', pools: actionable.map((f) => ({ provider: f.provider, eta_hours: f.eta_hours })) }],
      dedupeKey: `capacity_alert:${today}`,
    }).catch(() => undefined);
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'strategy.capacity_alert',
      entityType: 'strategy_forecast',
      entityId: 'pool_exhaustion',
      metadata: { day: today, pools: actionable.map((f) => f.provider) },
    }).catch(() => undefined);
  }
  return { recorded, settled, capacity_alert: capacityAlert };
}

// ------------------------------------------------------------ 4.4 load pattern
export interface LoadPattern extends ForecastVerdict {
  peak_hours: number[];
  hourly_avg: Record<string, number>;
}

const loadPatternCache = new Map<string, { at: number; pattern: LoadPattern }>();

/** Hourly usage pattern (Warsaw) from the last 14 days of
 * llm_usage_events. Peak hours average >= 1.5x the overall hourly
 * mean. Below LOAD_PATTERN_MIN_EVENTS events the pattern
 * abstains — no peak is invented from a handful of calls. The
 * result is memoized per organization for 5 minutes inside the
 * isolate (a pure read model; D1 remains the source of truth). */
export async function loadPattern(db: D1Database, organizationId: string): Promise<LoadPattern> {
  const cached = loadPatternCache.get(organizationId);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.pattern;
  const since = new Date(Date.now() - 14 * 24 * 3600_000).toISOString();
  const { results } = await db
    .prepare('SELECT ts FROM llm_usage_events WHERE organization_id = ? AND ts >= ? LIMIT 20000')
    .bind(organizationId, since)
    .all<{ ts: string }>()
    .catch(() => ({ results: [] as { ts: string }[] }));
  const buckets = new Array<number>(24).fill(0);
  for (const row of results) buckets[warsawParts(new Date(row.ts)).hour]!++;
  const sample = results.length;
  const abstained = sample < LOAD_PATTERN_MIN_EVENTS;
  const mean = sample / 24;
  const peakHours: number[] = [];
  const hourlyAvg: Record<string, number> = {};
  for (let h = 0; h < 24; h++) {
    hourlyAvg[String(h)] = Math.round((buckets[h]! / 14) * 100) / 100;
    if (!abstained && buckets[h]! / 14 >= mean * 1.5 && buckets[h]! > 0) peakHours.push(h);
  }
  const pattern: LoadPattern = {
    kind: 'ai_prediction',
    abstained,
    ...(abstained ? { reason: 'insufficient_data' as const } : {}),
    sample,
    calibration_status: abstained ? 'insufficient_data' : 'tracking',
    peak_hours: peakHours,
    hourly_avg: hourlyAvg,
  };
  loadPatternCache.set(organizationId, { at: Date.now(), pattern });
  return pattern;
}

/** The next off-peak start for a deferrable mission: null when
 * starting now is already off-peak (or the pattern abstains, or
 * no off-peak hour exists before the deadline — in all those
 * cases the mission starts immediately; deferral is allowed
 * ONLY when the deadline provably leaves room). */
export async function nextOffPeakStart(
  db: D1Database,
  organizationId: string,
  deadlineIso: string,
  now: Date = new Date(),
): Promise<string | null> {
  const pattern = await loadPattern(db, organizationId);
  if (pattern.abstained) return null;
  const nowParts = warsawParts(now);
  if (!pattern.peak_hours.includes(nowParts.hour)) return null;
  const deadline = new Date(deadlineIso).getTime();
  if (!Number.isFinite(deadline) || deadline <= now.getTime()) return null;
  // Walk forward hour by hour (Warsaw wall clock approximated by
  // UTC offsets of the candidate instants — the pattern itself is
  // computed in Warsaw hours, and candidates are re-checked with
  // warsawParts, so DST edges resolve correctly).
  for (let addHours = 1; addHours <= 48; addHours++) {
    const candidate = new Date(now.getTime() + addHours * 3600_000);
    candidate.setMinutes(0, 0, 0);
    if (candidate.getTime() >= deadline) return null;
    if (!pattern.peak_hours.includes(warsawParts(candidate).hour)) return candidate.toISOString();
  }
  return null;
}

// ------------------------------------------------------------ 4.1b minutes exhaustion (advisory)
export interface MinutesForecast extends ForecastVerdict {
  eta_hours: number | null;
  used_today: number;
  limit_total: number | null;
}

/** Advisory-only forecast for the CORE minute pools: today's
 * charged minutes extrapolated against the organization's total
 * monthly limit pace. Minutes are a PRODUCT rule (60+60 per
 * agent), not a strategy variable — this forecast never triggers
 * an action; it is shown on the strategy card and in Mission
 * Control so exhaustion is seen before it bites. */
export async function forecastMinutesExhaustion(db: D1Database, organizationId: string): Promise<MinutesForecast> {
  const { getCoreBalance } = await import('./core.js');
  const balance = await getCoreBalance(db, organizationId).catch(() => null);
  const dayStart = `${warsawParts(new Date()).dateKey}T00:00:00.000Z`;
  const row = await db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(charged_minutes), 0) AS minutes FROM core_sessions WHERE organization_id = ? AND created_at >= ? AND charged_minutes IS NOT NULL")
    .bind(organizationId, dayStart)
    .first<{ n: number; minutes: number }>()
    .catch(() => null);
  const sessions = row?.n ?? 0;
  const usedToday = row?.minutes ?? 0;
  const elapsed = Math.max(0.5, warsawHoursElapsed(new Date()));
  const abstained = sessions < 3 || usedToday <= 0 || !balance || balance.minutes_limit_total <= 0;
  let etaHours: number | null = null;
  if (!abstained && balance) {
    // Pace against the MONTHLY pool: remaining minutes at today's
    // burn rate, expressed in hours of similar usage.
    const remaining = Math.max(0, balance.minutes_limit_total - balance.minutes_used_total);
    const ratePerHour = usedToday / elapsed;
    etaHours = ratePerHour > 0 ? Math.round((remaining / ratePerHour) * 100) / 100 : null;
  }
  return {
    kind: 'ai_prediction',
    abstained,
    ...(abstained ? { reason: 'insufficient_data' as const } : {}),
    sample: sessions,
    calibration_status: abstained ? 'insufficient_data' : 'tracking',
    eta_hours: etaHours,
    used_today: usedToday,
    limit_total: balance?.minutes_limit_total ?? null,
  };
}
