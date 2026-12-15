import { appendAudit, newId, nowIso } from './db.js';
import type { ApiKeyContext } from './auth.js';
import type { Env } from './providers.js';
import type { MissionRow, MissionStepRow } from './missions.js';
import { createProposal } from './learning.js';
import { createIncident } from './incidents.js';
import { contextCacheStats } from './context.js';
import {
  computePoolExhaustion,
  forecastCalibration,
  forecastMinutesExhaustion,
  forecastMissionOutcome,
  forecastStepFailure,
  loadPattern,
  nextOffPeakStart,
  settleMissionOutcomeForecasts,
  settleStepFailureForecasts,
} from './forecast.js';

/**
 * CF-24 STRATEGIES — the strategy & optimization layer (design
 * docs/CF24_STRATEGY_DESIGN.md; owner directive 2026-12-15:
 * teach CORE to "kombinować" — to find the cheapest reliable way
 * to do the work, from its own measured history).
 *
 * What lives here:
 *  - the variant registry (balanced / cheap_first / verified):
 *    DATA describing how a mission's model steps run, never code
 *    paths around a gate;
 *  - the planner: above a complexity threshold a mission gets
 *    2-3 execution variants with cost estimates (strategy memory
 *    medians) and outcome forecasts (src/forecast.ts); the
 *    cheapest variant whose forecast risk is not materially
 *    worse than the baseline wins; large missions park their
 *    plan in pending_approvals (kind 'mission_plan') instead of
 *    starting silently;
 *  - the strategy memory writer: finalizeMission settles every
 *    run from real executor data (attempts, llmOptimizer
 *    telemetry, VERIFY verdicts) and settles the frozen
 *    forecasts with Brier scores;
 *  - shadow evaluation + promotion: candidate variants are
 *    evaluated counterfactually from recorded telemetry (named
 *    'counterfactual_shadow' — never a hidden second execution);
 *    promotion is a HUMAN act with measured gates, regression
 *    retires a variant automatically (the safe direction), and a
 *    variant that touches the rules of the game can only travel
 *    the learning_proposals gate.
 *
 * Hard boundaries (design §0): a strategy decides HOW, never
 * WHETHER a rule applies. Nothing here bypasses an approval
 * gate, a budget, a provider limit or the egress fortress, and
 * no strategy changes tax rules, prices or permissions. Every
 * decision lands in the audit chain under 'strategy.*'.
 */

export const PLAN_MIN_STEPS = 5;
export const PLAN_APPROVAL_STEPS = 10;
export const SHADOW_MIN_SAMPLE = 10;
export const STEP_RISK_THRESHOLD = 0.35;
export const PLAN_RISK_TOLERANCE = 0.1;
export const SHADOW_RETIRE_MIN_SAMPLE = 10;
export const SHADOW_RETIRE_SUCCESS_FLOOR = 0.5;

export type VariantKey = 'balanced' | 'cheap_first' | 'verified';

export interface VariantDef {
  key: VariantKey;
  touchesRules: boolean;
  /** Declared planning factor over the task type's median cost
   * per step — an ESTIMATE input, replaced by measured medians
   * as the variant accumulates its own settled runs. */
  costFactor: number;
  description: string;
}

export const VARIANT_DEFS: Record<VariantKey, VariantDef> = {
  balanced: {
    key: 'balanced',
    touchesRules: false,
    costFactor: 1,
    description: 'Zachowanie dotychczasowe: tiery z kontraktów agentów, weryfikacja jak w szablonie misji.',
  },
  cheap_first: {
    key: 'cheap_first',
    touchesRules: false,
    costFactor: 0.6,
    description:
      'Kroki modelowe startują od najniższego tieru; eskalacja wyłącznie po rzeczywistej porażce wywołania albo odrzuceniu weryfikacji — nigdy „na wszelki wypadek".',
  },
  verified: {
    key: 'verified',
    touchesRules: false,
    costFactor: 1.4,
    description: 'Każdy krok modelowy jest weryfikowany przez model z wyższego tieru (producer != verifier), jak przy input.verify=true.',
  },
};

export const VARIANT_KEYS = Object.keys(VARIANT_DEFS) as VariantKey[];

export interface StrategyDirective {
  variant: VariantKey;
  step_escalations: string[];
  force_verify: boolean;
}

// ------------------------------------------------------------ registry
export interface StrategyVariantRow {
  organization_id: string;
  task_type: string;
  variant_key: string;
  config_json: string;
  status: 'active' | 'shadow' | 'retired';
  touches_rules: number;
  created_at: string;
  updated_at: string;
}

export async function ensureVariantRows(db: D1Database, organizationId: string, taskType: string): Promise<StrategyVariantRow[]> {
  const now = nowIso();
  for (const def of Object.values(VARIANT_DEFS)) {
    await db
      .prepare(
        `INSERT INTO strategy_variants (organization_id, task_type, variant_key, config_json, status, touches_rules, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (organization_id, task_type, variant_key) DO NOTHING`,
      )
      .bind(
        organizationId,
        taskType,
        def.key,
        JSON.stringify({ cost_factor: def.costFactor, description: def.description }),
        def.key === 'balanced' ? 'active' : 'shadow',
        def.touchesRules ? 1 : 0,
        now,
        now,
      )
      .run()
      .catch(() => undefined);
  }
  const { results } = await db
    .prepare('SELECT * FROM strategy_variants WHERE organization_id = ? AND task_type = ? ORDER BY variant_key ASC')
    .bind(organizationId, taskType)
    .all<StrategyVariantRow>();
  return results;
}

export async function activeVariantKey(db: D1Database, organizationId: string, taskType: string): Promise<VariantKey> {
  const row = await db
    .prepare("SELECT variant_key FROM strategy_variants WHERE organization_id = ? AND task_type = ? AND status = 'active' ORDER BY variant_key ASC LIMIT 1")
    .bind(organizationId, taskType)
    .first<{ variant_key: string }>()
    .catch(() => null);
  return (row?.variant_key as VariantKey) ?? 'balanced';
}

// ------------------------------------------------------------ planning
export interface VariantEstimate {
  variant: VariantKey;
  status: string;
  est_cost_usd: number | null;
  risk: number | null;
  forecast_id: string | null;
  forecast_sample: number;
}

export interface PlanResult {
  planned: boolean;
  strategy_run_id: string;
  task_type: string;
  chosen_variant: VariantKey;
  variants: VariantEstimate[];
  held_for_approval: boolean;
  approval_id: string | null;
  deferred_until: string | null;
}

function stepUsesModel(step: MissionStepRow): boolean {
  if (step.kind !== 'local') return true;
  try {
    return (JSON.parse(step.input) as Record<string, unknown>)['use_model'] === true;
  } catch {
    return false;
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

async function medianCostPerStep(db: D1Database, organizationId: string, taskType: string): Promise<number | null> {
  const { results } = await db
    .prepare(
      "SELECT est_cost_usd, steps_total FROM strategy_runs WHERE organization_id = ? AND task_type = ? AND status IN ('done','failed') AND est_cost_usd IS NOT NULL AND steps_total > 0 ORDER BY created_at DESC LIMIT 100",
    )
    .bind(organizationId, taskType)
    .all<{ est_cost_usd: number; steps_total: number }>()
    .catch(() => ({ results: [] as { est_cost_usd: number; steps_total: number }[] }));
  return median(results.map((r) => r.est_cost_usd / r.steps_total));
}

async function insertStrategyRun(
  db: D1Database,
  input: {
    organizationId: string;
    missionId: string;
    taskType: string;
    chosenVariant: VariantKey;
    status: 'planned' | 'held_for_approval' | 'deferred';
    plan: Record<string, unknown>;
    stepsTotal: number;
    plannedStartAt?: string | null;
  },
): Promise<string> {
  const id = newId();
  await db
    .prepare(
      `INSERT INTO strategy_runs (id, organization_id, mission_id, task_type, chosen_variant, status, plan_json, planned_start_at, steps_total, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, mission_id) DO UPDATE SET
         chosen_variant = excluded.chosen_variant, status = excluded.status, plan_json = excluded.plan_json,
         planned_start_at = excluded.planned_start_at, steps_total = excluded.steps_total`,
    )
    .bind(id, input.organizationId, input.missionId, input.taskType, input.chosenVariant, input.status, JSON.stringify(input.plan), input.plannedStartAt ?? null, input.stepsTotal, nowIso())
    .run();
  const row = await db
    .prepare('SELECT id FROM strategy_runs WHERE organization_id = ? AND mission_id = ?')
    .bind(input.organizationId, input.missionId)
    .first<{ id: string }>();
  return row?.id ?? id;
}

async function writeDirective(db: D1Database, mission: MissionRow, directive: StrategyDirective): Promise<void> {
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(mission.input) as Record<string, unknown>;
  } catch {
    input = {};
  }
  input['__strategy'] = directive;
  await db.prepare('UPDATE missions SET input = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(input), nowIso(), mission.id).run();
}

/** Read the strategy directive the planner froze into the
 * mission input (executor side; absent = balanced behavior). */
export function readDirective(missionInput: string): StrategyDirective | null {
  try {
    const parsed = JSON.parse(missionInput) as Record<string, unknown>;
    const raw = parsed['__strategy'] as Partial<StrategyDirective> | undefined;
    if (!raw || typeof raw.variant !== 'string') return null;
    return {
      variant: (VARIANT_KEYS as string[]).includes(raw.variant) ? (raw.variant as VariantKey) : 'balanced',
      step_escalations: Array.isArray(raw.step_escalations) ? raw.step_escalations.filter((s): s is string => typeof s === 'string') : [],
      force_verify: raw.force_verify === true,
    };
  } catch {
    return null;
  }
}

/**
 * Plan a freshly created mission. Called by the missions route
 * AFTER createMissionRecord and BEFORE the executor starts: the
 * plan may hold the mission for a human decision or defer its
 * start off-peak; in both cases the caller must NOT start the
 * executor. Small missions get a registry row and nothing else —
 * planning never taxes a two-step task.
 */
export async function planMission(
  env: Env,
  key: ApiKeyContext,
  mission: MissionRow,
  steps: MissionStepRow[],
): Promise<PlanResult> {
  const db = env.DB;
  const orgId = key.organizationId;
  const taskType = mission.template_key ?? 'ad_hoc';
  const complex = steps.length >= PLAN_MIN_STEPS || steps.some(stepUsesModel);
  if (!complex) {
    const runId = await insertStrategyRun(db, {
      organizationId: orgId,
      missionId: mission.id,
      taskType,
      chosenVariant: 'balanced',
      status: 'planned',
      plan: { planned: false, reason: 'below_complexity_threshold', steps: steps.length },
      stepsTotal: steps.length,
    });
    return { planned: false, strategy_run_id: runId, task_type: taskType, chosen_variant: 'balanced', variants: [], held_for_approval: false, approval_id: null, deferred_until: null };
  }

  const variants = await ensureVariantRows(db, orgId, taskType);
  const baseline = await activeVariantKey(db, orgId, taskType);
  const costPerStep = await medianCostPerStep(db, orgId, taskType);

  // ---- per-variant estimates + frozen outcome forecasts
  const estimates: VariantEstimate[] = [];
  for (const variantRow of variants) {
    if (variantRow.status === 'retired') continue;
    const def = VARIANT_DEFS[variantRow.variant_key as VariantKey];
    if (!def) continue;
    const forecast = await forecastMissionOutcome(db, orgId, { taskType, variantKey: def.key, missionId: mission.id });
    estimates.push({
      variant: def.key,
      status: variantRow.status,
      est_cost_usd: costPerStep === null ? null : Math.round(costPerStep * steps.length * def.costFactor * 10_000) / 10_000,
      risk: forecast.probability === null ? null : Math.round((1 - forecast.probability) * 10_000) / 10_000,
      forecast_id: forecast.forecast_id,
      forecast_sample: forecast.sample,
    });
  }

  // ---- step-failure forecasts -> pre-emptive escalations (BEFORE the fact)
  const escalations: string[] = [];
  const stepForecasts: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    if (!stepUsesModel(step)) continue;
    const dedupe = `${step.agent_id}:${step.kind}`;
    const forecast = await forecastStepFailure(db, orgId, { agentId: step.agent_id, stepKind: step.kind, stepKey: step.step_key, missionId: mission.id });
    if (!seen.has(dedupe)) {
      seen.add(dedupe);
      stepForecasts.push({ step_key: step.step_key, agent_id: step.agent_id, kind: 'ai_prediction', risk: forecast.risk, abstained: forecast.abstained, sample: forecast.sample });
    }
    if (forecast.risk !== null && forecast.risk >= STEP_RISK_THRESHOLD) escalations.push(step.step_key);
  }

  // ---- choice: cheapest variant whose forecast risk is not
  // materially worse than the baseline's; abstention everywhere
  // keeps the baseline (no number, no gamble).
  const baselineEst = estimates.find((e) => e.variant === baseline) ?? estimates.find((e) => e.variant === 'balanced');
  let chosen: VariantKey = baseline;
  let chosenReason = 'baseline_kept';
  if (baselineEst && baselineEst.risk !== null) {
    let best: { variant: VariantKey; score: number } | null = null;
    for (const est of estimates) {
      if (est.risk === null || est.est_cost_usd === null) continue;
      if (est.risk > baselineEst.risk + PLAN_RISK_TOLERANCE) continue;
      const score = est.est_cost_usd * (1 + est.risk);
      if (!best || score < best.score) best = { variant: est.variant, score };
    }
    if (best && best.variant !== baseline) {
      chosen = best.variant;
      chosenReason = 'lowest_cost_at_acceptable_forecast_risk';
    } else if (best) {
      chosenReason = 'baseline_is_optimal_on_forecasts';
    }
  } else {
    chosenReason = 'forecasts_abstained_baseline_kept';
  }

  const directive: StrategyDirective = {
    variant: chosen,
    step_escalations: escalations,
    force_verify: chosen === 'verified',
  };
  const plan: Record<string, unknown> = {
    planned: true,
    kind: 'ai_prediction',
    task_type: taskType,
    baseline,
    chosen_variant: chosen,
    chosen_reason: chosenReason,
    variants: estimates,
    step_failure_forecasts: stepForecasts,
    note: 'Szacunki kosztu pochodzą z median pamięci strategii; ryzyko to prognoza AI z historii wyników (oznaczona, kalibrowana scoringiem Briera) — nigdy pewnik.',
  };

  // ---- deferral off-peak (only when the deadline provably allows)
  const missionInput = (() => {
    try {
      return JSON.parse(mission.input) as Record<string, unknown>;
    } catch {
      return {} as Record<string, unknown>;
    }
  })();
  let deferredUntil: string | null = null;
  if (missionInput['deferrable'] === true && typeof missionInput['deadline'] === 'string') {
    deferredUntil = await nextOffPeakStart(db, orgId, missionInput['deadline']).catch(() => null);
  }

  const large = steps.length >= PLAN_APPROVAL_STEPS;
  const runId = await insertStrategyRun(db, {
    organizationId: orgId,
    missionId: mission.id,
    taskType,
    chosenVariant: chosen,
    status: large ? 'held_for_approval' : deferredUntil ? 'deferred' : 'planned',
    plan,
    stepsTotal: steps.length,
    plannedStartAt: deferredUntil,
  });
  await writeDirective(db, mission, directive);

  let approvalId: string | null = null;
  if (large) {
    approvalId = newId();
    const now = nowIso();
    await db
      .prepare(
        `INSERT INTO pending_approvals (id, organization_id, kind, title, detail_json, status, created_at, updated_at)
         VALUES (?, ?, 'mission_plan', ?, ?, 'pending', ?, ?)`,
      )
      .bind(
        approvalId,
        orgId,
        `Plan misji „${mission.title || mission.goal || mission.id}" czeka na akceptację`,
        JSON.stringify({ mission_id: mission.id, task_type: taskType, strategy_run_id: runId, chosen_variant: chosen, variants: estimates, step_failure_forecasts: stepForecasts }),
        now,
        now,
      )
      .run();
  }
  await appendAudit(db, {
    organizationId: orgId,
    actorType: 'system',
    action: large ? 'strategy.plan_held' : deferredUntil ? 'strategy.defer_offpeak' : 'strategy.plan_created',
    entityType: 'mission',
    entityId: mission.id,
    metadata: {
      task_type: taskType,
      steps: steps.length,
      chosen_variant: chosen,
      chosen_reason: chosenReason,
      escalations,
      approval_id: approvalId,
      deferred_until: deferredUntil,
    },
  });
  return {
    planned: true,
    strategy_run_id: runId,
    task_type: taskType,
    chosen_variant: chosen,
    variants: estimates,
    held_for_approval: large,
    approval_id: approvalId,
    deferred_until: large ? null : deferredUntil,
  };
}

// ------------------------------------------------------------ starting held / deferred missions
/** Start a planned mission's executor, re-checking the off-peak
 * deferral first (an approval may arrive while the peak is still
 * on). Used by the approvals resolver and the cron wake-up. The
 * caller owns executor-start failure auditing, exactly like the
 * missions route. */
export async function startPlannedMission(
  env: Env,
  organizationId: string,
  missionId: string,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ started: boolean; deferred_until: string | null }> {
  const db = env.DB;
  const mission = await db.prepare('SELECT * FROM missions WHERE id = ?').bind(missionId).first<MissionRow>();
  if (!mission || mission.status !== 'queued') return { started: false, deferred_until: null };
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(mission.input) as Record<string, unknown>;
  } catch {
    input = {};
  }
  if (input['deferrable'] === true && typeof input['deadline'] === 'string') {
    const offpeak = await nextOffPeakStart(db, organizationId, input['deadline']).catch(() => null);
    if (offpeak) {
      await db
        .prepare("UPDATE strategy_runs SET status = 'deferred', planned_start_at = ? WHERE organization_id = ? AND mission_id = ?")
        .bind(offpeak, organizationId, missionId)
        .run()
        .catch(() => undefined);
      return { started: false, deferred_until: offpeak };
    }
  }
  const { startMissionExecutor } = await import('./executor.js');
  const result = await startMissionExecutor(env, missionId, waitUntil);
  if (result.started) {
    await db
      .prepare("UPDATE strategy_runs SET status = 'planned', planned_start_at = NULL WHERE organization_id = ? AND mission_id = ? AND status IN ('deferred','held_for_approval')")
      .bind(organizationId, missionId)
      .run()
      .catch(() => undefined);
  } else {
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'mission.executor_start_failed',
      entityType: 'mission',
      entityId: missionId,
      metadata: { executor: result.kind, error: result.error ?? 'unknown', via: 'strategy_start' },
    }).catch(() => undefined);
  }
  return { started: result.started, deferred_until: null };
}

/** Cron wake-up: deferred missions whose off-peak window arrived
 * start now — including past their window (a missed window starts
 * late, never never; the deadline was checked when deferring). */
export async function wakeDeferredMissions(env: Env): Promise<{ woken: number }> {
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT sr.organization_id, sr.mission_id FROM strategy_runs sr JOIN missions m ON m.id = sr.mission_id
        WHERE sr.status = 'deferred' AND sr.planned_start_at IS NOT NULL AND sr.planned_start_at <= ? AND m.status = 'queued'
        ORDER BY sr.planned_start_at ASC LIMIT 20`,
    )
    .bind(nowIso())
    .all<{ organization_id: string; mission_id: string }>()
    .catch(() => ({ results: [] as { organization_id: string; mission_id: string }[] }));
  let woken = 0;
  for (const row of results) {
    const res = await startPlannedMission(env, row.organization_id, row.mission_id).catch(() => ({ started: false, deferred_until: null }));
    if (res.started) {
      woken++;
      await appendAudit(db, {
        organizationId: row.organization_id,
        actorType: 'system',
        action: 'strategy.defer_wake',
        entityType: 'mission',
        entityId: row.mission_id,
        metadata: {},
      }).catch(() => undefined);
    }
  }
  return { woken };
}

// ------------------------------------------------------------ outcome recording (strategy memory writer)
interface ShadowEval {
  variant_key: string;
  method: 'counterfactual_shadow';
  est_cost_usd: number | null;
  actual_cost_usd: number | null;
  quality_basis: string;
  low_tier_success_rate: number | null;
  low_tier_sample: number;
}

/** Counterfactual shadow evaluation for one settled run: what a
 * shadow variant WOULD have cost on this mission, computed from
 * the plan's frozen estimates (or the declared factor over the
 * actual cost when no plan existed), plus the quality evidence
 * the variant's promotion gate reads. It is an estimate about a
 * road not taken — named as such everywhere it surfaces. */
async function evaluateShadowForRun(
  db: D1Database,
  organizationId: string,
  mission: MissionRow,
  taskType: string,
  chosenVariant: string,
  plan: Record<string, unknown>,
  actualCostUsd: number | null,
): Promise<ShadowEval[]> {
  const variants = await ensureVariantRows(db, organizationId, taskType);
  const planVariants = Array.isArray(plan['variants']) ? (plan['variants'] as { variant?: string; est_cost_usd?: number | null }[]) : [];
  const evals: ShadowEval[] = [];
  for (const row of variants) {
    if (row.status !== 'shadow' || row.variant_key === chosenVariant) continue;
    const def = VARIANT_DEFS[row.variant_key as VariantKey];
    if (!def) continue;
    const plannedEst = planVariants.find((v) => v.variant === row.variant_key)?.est_cost_usd ?? null;
    const estCost = plannedEst ?? (actualCostUsd === null ? null : Math.round(actualCostUsd * def.costFactor * 10_000) / 10_000);
    let lowTierRate: number | null = null;
    let lowTierSample = 0;
    if (row.variant_key === 'cheap_first') {
      const agents = await db
        .prepare('SELECT DISTINCT agent_id FROM mission_steps WHERE mission_id = ?')
        .bind(mission.id)
        .all<{ agent_id: string }>()
        .catch(() => ({ results: [] as { agent_id: string }[] }));
      const agentIds = agents.results.map((r) => r.agent_id);
      if (agentIds.length > 0) {
        const placeholders = agentIds.map(() => '?').join(',');
        const agg = await db
          .prepare(
            `SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS ok FROM mission_steps
              WHERE organization_id = ? AND agent_tier = 'worker' AND status IN ('done','dead','blocked') AND agent_id IN (${placeholders})`,
          )
          .bind(organizationId, ...agentIds)
          .first<{ n: number; ok: number | null }>()
          .catch(() => null);
        lowTierSample = agg?.n ?? 0;
        lowTierRate = lowTierSample > 0 ? (agg?.ok ?? 0) / lowTierSample : null;
      }
    }
    evals.push({
      variant_key: row.variant_key,
      method: 'counterfactual_shadow',
      est_cost_usd: estCost,
      actual_cost_usd: actualCostUsd,
      quality_basis:
        row.variant_key === 'cheap_first'
          ? 'historyczna stopa sukcesu kroków tych agentów na najniższym tierze (mission_steps)'
          : 'estimate_only: brak kontrfaktycznej miary jakości — promocja wymaga dodatkowo rollout canary CF-10',
      low_tier_success_rate: lowTierRate,
      low_tier_sample: lowTierSample,
    });
  }
  return evals;
}

/** Retire shadow variants whose measured evidence collapsed
 * (the automatic direction is only ever DOWN: a variant can be
 * retired by data, never promoted by it). */
async function sweepShadowRegressions(db: D1Database, organizationId: string, taskType: string): Promise<void> {
  const { results } = await db
    .prepare("SELECT shadow_json FROM strategy_runs WHERE organization_id = ? AND task_type = ? AND status IN ('done','failed') ORDER BY created_at DESC LIMIT 50")
    .bind(organizationId, taskType)
    .all<{ shadow_json: string }>()
    .catch(() => ({ results: [] as { shadow_json: string }[] }));
  const rates: number[] = [];
  for (const row of results) {
    try {
      const evals = JSON.parse(row.shadow_json) as ShadowEval[];
      for (const e of evals) {
        if (e.variant_key === 'cheap_first' && e.low_tier_success_rate !== null) rates.push(e.low_tier_success_rate);
      }
    } catch {
      /* a malformed shadow record contributes nothing */
    }
  }
  if (rates.length >= SHADOW_RETIRE_MIN_SAMPLE) {
    const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
    if (mean < SHADOW_RETIRE_SUCCESS_FLOOR) {
      const now = nowIso();
      const changed = await db
        .prepare("UPDATE strategy_variants SET status = 'retired', updated_at = ? WHERE organization_id = ? AND task_type = ? AND variant_key = 'cheap_first' AND status = 'shadow'")
        .bind(now, organizationId, taskType)
        .run()
        .catch(() => null);
      if ((changed?.meta.changes ?? 0) > 0) {
        await createIncident(db, {
          orgId: organizationId,
          detectedVia: 'strategy_shadow',
          causeCategory: 'model_error',
          impact: `Wariant cheap_first dla typu ${taskType} wycofany automatycznie: średnia stopa sukcesu niskiego tieru ${mean.toFixed(2)} < ${SHADOW_RETIRE_SUCCESS_FLOOR} na ${rates.length} ewaluacjach cienia.`,
        }).catch(() => undefined);
        await appendAudit(db, {
          organizationId,
          actorType: 'system',
          action: 'strategy.variant_retired',
          entityType: 'strategy_variant',
          entityId: `${taskType}:cheap_first`,
          metadata: { reason: 'shadow_regression', mean_low_tier_success: mean, sample: rates.length },
        }).catch(() => undefined);
      }
    }
  }
}

/**
 * Settle a mission's strategy run from real executor data.
 * Called by finalizeMission for EVERY mission (missions created
 * before CF-24 or through the Brain path get their registry row
 * here). Idempotent: a settled run is not rewritten.
 */
export async function recordStrategyOutcome(db: D1Database, mission: MissionRow): Promise<void> {
  const orgId = mission.organization_id;
  const taskType = mission.template_key ?? 'ad_hoc';
  const steps = await db
    .prepare('SELECT step_key, attempts, status FROM mission_steps WHERE mission_id = ?')
    .bind(mission.id)
    .all<{ step_key: string; attempts: number; status: string }>()
    .catch(() => ({ results: [] as { step_key: string; attempts: number; status: string }[] }));
  const attemptsTotal = steps.results.reduce((a, s) => a + s.attempts, 0);
  const usage = await db
    .prepare('SELECT COALESCE(SUM(est_cost_usd), 0) AS cost, COALESCE(SUM(est_value_usd), 0) AS value FROM llm_usage_events WHERE organization_id = ? AND run_id = ?')
    .bind(orgId, mission.id)
    .first<{ cost: number; value: number }>()
    .catch(() => null);
  const findingCounts = await db
    .prepare("SELECT SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) AS verified, SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected FROM findings WHERE org_id = ? AND mission_id = ?")
    .bind(orgId, mission.id)
    .first<{ verified: number | null; rejected: number | null }>()
    .catch(() => null);
  const decided = (findingCounts?.verified ?? 0) + (findingCounts?.rejected ?? 0);
  const quality = decided > 0 ? Math.round(((findingCounts?.verified ?? 0) / decided) * 10_000) / 10_000 : null;
  const durationMs =
    mission.finished_at && mission.created_at ? Math.max(0, new Date(mission.finished_at).getTime() - new Date(mission.created_at).getTime()) : null;
  const outcome = mission.status === 'done' ? 1 : 0;

  const existing = await db
    .prepare('SELECT id, chosen_variant, plan_json, status FROM strategy_runs WHERE organization_id = ? AND mission_id = ?')
    .bind(orgId, mission.id)
    .first<{ id: string; chosen_variant: string; plan_json: string; status: string }>()
    .catch(() => null);
  const chosenVariant = existing?.chosen_variant ?? 'balanced';
  let plan: Record<string, unknown> = {};
  try {
    plan = existing ? (JSON.parse(existing.plan_json) as Record<string, unknown>) : {};
  } catch {
    plan = {};
  }
  const shadow = await evaluateShadowForRun(db, orgId, mission, taskType, chosenVariant, plan, usage?.cost ?? null).catch(() => [] as ShadowEval[]);
  const finalStatus = mission.status === 'done' ? 'done' : 'failed';
  if (existing) {
    if (existing.status !== 'done' && existing.status !== 'failed') {
      await db
        .prepare(
          `UPDATE strategy_runs SET status = ?, attempts_total = ?, est_cost_usd = ?, est_value_usd = ?, duration_ms = ?,
             quality_score = ?, shadow_json = ?, finished_at = ? WHERE id = ?`,
        )
        .bind(finalStatus, attemptsTotal, usage?.cost ?? null, usage?.value ?? null, durationMs, quality, JSON.stringify(shadow), nowIso(), existing.id)
        .run()
        .catch(() => undefined);
    }
  } else {
    await db
      .prepare(
        `INSERT INTO strategy_runs (id, organization_id, mission_id, task_type, chosen_variant, status, plan_json, shadow_json,
           steps_total, attempts_total, est_cost_usd, est_value_usd, duration_ms, quality_score, created_at, finished_at)
         VALUES (?, ?, ?, ?, 'balanced', ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (organization_id, mission_id) DO NOTHING`,
      )
      .bind(
        newId(),
        orgId,
        mission.id,
        taskType,
        finalStatus,
        JSON.stringify(shadow),
        mission.steps_total,
        attemptsTotal,
        usage?.cost ?? null,
        usage?.value ?? null,
        durationMs,
        quality,
        mission.created_at,
        nowIso(),
      )
      .run()
      .catch(() => undefined);
  }
  await settleMissionOutcomeForecasts(db, orgId, mission.id, outcome as 0 | 1).catch(() => undefined);
  await settleStepFailureForecasts(db, orgId, mission.id, steps.results).catch(() => undefined);
  await sweepShadowRegressions(db, orgId, taskType).catch(() => undefined);
  await appendAudit(db, {
    organizationId: orgId,
    actorType: 'system',
    action: 'strategy.outcome_recorded',
    entityType: 'mission',
    entityId: mission.id,
    metadata: {
      task_type: taskType,
      chosen_variant: chosenVariant,
      outcome: mission.status,
      attempts_total: attemptsTotal,
      est_cost_usd: usage?.cost ?? null,
      quality_score: quality,
      shadow_evals: shadow.length,
    },
  }).catch(() => undefined);
}

// ------------------------------------------------------------ promotion
export interface ShadowAggregate {
  variant_key: string;
  task_type: string;
  sample: number;
  est_cost_avg: number | null;
  actual_cost_avg: number | null;
  promotable: boolean;
  reasons: string[];
}

export async function shadowAggregate(db: D1Database, organizationId: string, taskType: string, variantKey: string): Promise<ShadowAggregate> {
  const { results } = await db
    .prepare("SELECT shadow_json, est_cost_usd FROM strategy_runs WHERE organization_id = ? AND task_type = ? AND status IN ('done','failed') ORDER BY created_at DESC LIMIT 100")
    .bind(organizationId, taskType)
    .all<{ shadow_json: string; est_cost_usd: number | null }>()
    .catch(() => ({ results: [] as { shadow_json: string; est_cost_usd: number | null }[] }));
  const ests: number[] = [];
  const actuals: number[] = [];
  for (const row of results) {
    try {
      const evals = JSON.parse(row.shadow_json) as ShadowEval[];
      for (const e of evals) {
        if (e.variant_key !== variantKey) continue;
        if (e.est_cost_usd !== null) ests.push(e.est_cost_usd);
        if (e.actual_cost_usd !== null) actuals.push(e.actual_cost_usd);
      }
    } catch {
      /* malformed rows contribute nothing */
    }
  }
  const avg = (xs: number[]): number | null => (xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10_000) / 10_000);
  const estAvg = avg(ests);
  const actualAvg = avg(actuals);
  const reasons: string[] = [];
  if (ests.length < SHADOW_MIN_SAMPLE) reasons.push(`próbka cienia ${ests.length} < ${SHADOW_MIN_SAMPLE}`);
  if (estAvg === null || actualAvg === null) reasons.push('brak porównywalnych kosztów cienia i wykonań');
  else if (estAvg > actualAvg) reasons.push(`szacowany koszt cienia ${estAvg} > rzeczywisty koszt aktywnego wariantu ${actualAvg}`);
  return {
    variant_key: variantKey,
    task_type: taskType,
    sample: ests.length,
    est_cost_avg: estAvg,
    actual_cost_avg: actualAvg,
    promotable: reasons.length === 0,
    reasons,
  };
}

/**
 * Promote a shadow variant to active for its task type. A HUMAN
 * act (`by` is required and audited) behind measured gates; a
 * variant flagged touches_rules is REFUSED here — its only road
 * is a learning proposal through PROPOSE→REVIEW→TEST→APPROVE,
 * which this function creates and returns instead.
 */
export async function promoteVariant(
  db: D1Database,
  organizationId: string,
  input: { taskType: string; variantKey: string; by: string },
): Promise<{ promoted: boolean; proposal_id?: string; aggregate?: ShadowAggregate }> {
  if (!input.by) throw new Error('strategy_promotion_gate: promotion requires a human decision (by)');
  const row = await db
    .prepare('SELECT * FROM strategy_variants WHERE organization_id = ? AND task_type = ? AND variant_key = ?')
    .bind(organizationId, input.taskType, input.variantKey)
    .first<StrategyVariantRow>();
  if (!row) throw new Error(`variant_not_found: ${input.taskType}:${input.variantKey}`);
  if (row.status === 'active') return { promoted: false };
  if (row.status === 'retired') throw new Error('strategy_promotion_gate: a retired variant cannot be promoted; it must re-enter as a new shadow');
  if (row.touches_rules === 1) {
    const proposal = await createProposal(db, {
      organizationId,
      scope: 'strategy_variant',
      strategyKey: `variant:${input.taskType}:${input.variantKey}`,
      payload: { action: 'promote_variant', task_type: input.taskType, variant_key: input.variantKey, requested_by: input.by },
      evidence: [{ kind: 'promotion_request', by: input.by, at: nowIso() }],
    });
    return { promoted: false, proposal_id: proposal.id };
  }
  const aggregate = await shadowAggregate(db, organizationId, input.taskType, input.variantKey);
  if (!aggregate.promotable) {
    throw new Error(`strategy_promotion_gate: ${aggregate.reasons.join('; ')}`);
  }
  const now = nowIso();
  await db.batch([
    db
      .prepare("UPDATE strategy_variants SET status = 'shadow', updated_at = ? WHERE organization_id = ? AND task_type = ? AND status = 'active'")
      .bind(now, organizationId, input.taskType),
    db
      .prepare("UPDATE strategy_variants SET status = 'active', updated_at = ? WHERE organization_id = ? AND task_type = ? AND variant_key = ?")
      .bind(now, organizationId, input.taskType, input.variantKey),
  ]);
  await appendAudit(db, {
    organizationId,
    actorType: 'api_key',
    action: 'strategy.variant_promoted',
    entityType: 'strategy_variant',
    entityId: `${input.taskType}:${input.variantKey}`,
    metadata: { by: input.by, shadow_sample: aggregate.sample, est_cost_avg: aggregate.est_cost_avg, actual_cost_avg: aggregate.actual_cost_avg },
  });
  return { promoted: true, aggregate };
}

// ------------------------------------------------------------ views
export async function strategiesAdminView(db: D1Database, organizationId: string): Promise<Record<string, unknown>> {
  const { results: variantRows } = await db
    .prepare('SELECT * FROM strategy_variants WHERE organization_id = ? ORDER BY task_type ASC, variant_key ASC')
    .bind(organizationId)
    .all<StrategyVariantRow>()
    .catch(() => ({ results: [] as StrategyVariantRow[] }));
  const { results: runStats } = await db
    .prepare(
      `SELECT task_type, chosen_variant, COUNT(*) AS runs,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
              AVG(est_cost_usd) AS avg_cost, AVG(quality_score) AS avg_quality
         FROM strategy_runs WHERE organization_id = ? AND status IN ('done','failed')
        GROUP BY task_type, chosen_variant`,
    )
    .bind(organizationId)
    .all<{ task_type: string; chosen_variant: string; runs: number; done: number; avg_cost: number | null; avg_quality: number | null }>()
    .catch(() => ({ results: [] as { task_type: string; chosen_variant: string; runs: number; done: number; avg_cost: number | null; avg_quality: number | null }[] }));
  const statFor = (taskType: string, variantKey: string) => runStats.find((s) => s.task_type === taskType && s.chosen_variant === variantKey) ?? null;

  const variants: Record<string, unknown>[] = [];
  const shadow: Record<string, unknown>[] = [];
  for (const row of variantRows) {
    const stat = statFor(row.task_type, row.variant_key);
    const base: Record<string, unknown> = {
      task_type: row.task_type,
      variant: row.variant_key,
      status: row.status,
      touches_rules: row.touches_rules === 1,
      runs: stat?.runs ?? 0,
      success_rate: stat && stat.runs > 0 ? Math.round((stat.done / stat.runs) * 10_000) / 10_000 : null,
      avg_cost_usd: stat?.avg_cost ?? null,
      avg_quality: stat?.avg_quality ?? null,
    };
    variants.push(base);
    if (row.status === 'shadow') {
      const agg = await shadowAggregate(db, organizationId, row.task_type, row.variant_key);
      shadow.push({ ...base, shadow_sample: agg.sample, shadow_est_cost_avg: agg.est_cost_avg, active_actual_cost_avg: agg.actual_cost_avg, promotable: agg.promotable, promotion_blockers: agg.reasons, method: 'counterfactual_shadow' });
    }
  }

  const held = await db
    .prepare("SELECT COUNT(*) AS n FROM strategy_runs WHERE organization_id = ? AND status = 'held_for_approval'")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  const deferred = await db
    .prepare("SELECT mission_id, planned_start_at FROM strategy_runs WHERE organization_id = ? AND status = 'deferred' ORDER BY planned_start_at ASC LIMIT 10")
    .bind(organizationId)
    .all<{ mission_id: string; planned_start_at: string | null }>()
    .catch(() => ({ results: [] as { mission_id: string; planned_start_at: string | null }[] }));
  const runsTotal = await db
    .prepare("SELECT COUNT(*) AS n FROM strategy_runs WHERE organization_id = ?")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);

  // ---- honest savings counter: settled runs on non-balanced
  // variants vs the balanced median of the same task type. Below
  // the sample threshold there is NO counter (has_data: false) —
  // the card shows the absence instead of a flattering number.
  const { results: optimizedRuns } = await db
    .prepare(
      "SELECT task_type, est_cost_usd FROM strategy_runs WHERE organization_id = ? AND status IN ('done','failed') AND chosen_variant != 'balanced' AND est_cost_usd IS NOT NULL",
    )
    .bind(organizationId)
    .all<{ task_type: string; est_cost_usd: number }>()
    .catch(() => ({ results: [] as { task_type: string; est_cost_usd: number }[] }));
  let savings: Record<string, unknown> = { has_data: false, reason: 'za mało rozliczonych misji na wariantach zoptymalizowanych (minimum 5 z medianą balanced)' };
  if (optimizedRuns.length >= 5) {
    let net = 0;
    let counted = 0;
    for (const run of optimizedRuns) {
      const { results: balancedCosts } = await db
        .prepare(
          "SELECT est_cost_usd FROM strategy_runs WHERE organization_id = ? AND task_type = ? AND chosen_variant = 'balanced' AND status IN ('done','failed') AND est_cost_usd IS NOT NULL ORDER BY created_at DESC LIMIT 100",
        )
        .bind(organizationId, run.task_type)
        .all<{ est_cost_usd: number }>();
      const med = median(balancedCosts.map((r) => r.est_cost_usd));
      if (med === null) continue;
      net += med - run.est_cost_usd;
      counted++;
    }
    if (counted >= 5) {
      savings = {
        has_data: true,
        net_usd: Math.round(net * 10_000) / 10_000,
        runs_counted: counted,
        basis: 'suma różnic: mediana kosztu misji balanced danego typu minus rzeczywisty koszt misji na wariancie zoptymalizowanym (telemetria llmOptimizer)',
      };
    }
  }

  const [calibration, pools, minutes, pattern, cache] = await Promise.all([
    forecastCalibration(db, organizationId).catch(() => null),
    computePoolExhaustion(db, organizationId).catch(() => [] as Awaited<ReturnType<typeof computePoolExhaustion>>),
    forecastMinutesExhaustion(db, organizationId).catch(() => null),
    loadPattern(db, organizationId).catch(() => null),
    contextCacheStats(db, organizationId).catch(() => ({ hits: 0, sections: 0, ttl_seconds: 300 })),
  ]);
  const { results: openForecasts } = await db
    .prepare("SELECT forecast_type, COUNT(*) AS n FROM strategy_forecasts WHERE organization_id = ? AND status = 'open' GROUP BY forecast_type")
    .bind(organizationId)
    .all<{ forecast_type: string; n: number }>()
    .catch(() => ({ results: [] as { forecast_type: string; n: number }[] }));

  return {
    generated_at: nowIso(),
    has_data: (runsTotal?.n ?? 0) > 0 || variantRows.length > 0,
    runs_total: runsTotal?.n ?? 0,
    variants,
    shadow,
    held_for_approval: held?.n ?? 0,
    deferred: deferred.results,
    savings,
    context_cache: cache,
    forecasts: {
      kind: 'ai_prediction',
      open_by_type: Object.fromEntries(openForecasts.map((r) => [r.forecast_type, r.n])),
      calibration,
      pools,
      minutes,
      load_pattern: pattern ? { abstained: pattern.abstained, sample: pattern.sample, peak_hours: pattern.peak_hours } : null,
    },
  };
}

/** The Mission Control summary (read-only, has_data honest). */
export async function missionControlStrategies(db: D1Database, organizationId: string): Promise<Record<string, unknown>> {
  const counts = await db
    .prepare(
      `SELECT SUM(CASE WHEN status = 'held_for_approval' THEN 1 ELSE 0 END) AS held,
              SUM(CASE WHEN status = 'deferred' THEN 1 ELSE 0 END) AS deferred,
              COUNT(*) AS total
         FROM strategy_runs WHERE organization_id = ?`,
    )
    .bind(organizationId)
    .first<{ held: number | null; deferred: number | null; total: number }>()
    .catch(() => null);
  const today = nowIso().slice(0, 10);
  const plansToday = await db
    .prepare("SELECT COUNT(*) AS n FROM strategy_runs WHERE organization_id = ? AND substr(created_at, 1, 10) = ? AND plan_json LIKE '%\"planned\":true%'")
    .bind(organizationId, today)
    .first<{ n: number }>()
    .catch(() => null);
  const calibration = await forecastCalibration(db, organizationId).catch(() => null);
  let worst: { type: string; mean_brier: number } | null = null;
  if (calibration) {
    for (const [type, c] of Object.entries(calibration)) {
      if (c.calibration_status === 'tracking' && c.mean_brier !== null && (worst === null || c.mean_brier > worst.mean_brier)) {
        worst = { type, mean_brier: c.mean_brier };
      }
    }
  }
  const openForecasts = await db
    .prepare("SELECT COUNT(*) AS n FROM strategy_forecasts WHERE organization_id = ? AND status = 'open'")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  return {
    has_data: (counts?.total ?? 0) > 0,
    runs_total: counts?.total ?? 0,
    plans_today: plansToday?.n ?? 0,
    held_for_approval: counts?.held ?? 0,
    deferred: counts?.deferred ?? 0,
    open_forecasts: openForecasts?.n ?? 0,
    forecast_calibration: calibration,
    worst_calibration: worst,
  };
}
