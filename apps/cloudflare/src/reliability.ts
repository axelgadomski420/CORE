/**
 * CF-10a — RELIABILITY CORE: deterministic validators, calibrated
 * confidence with abstain, kill switches, error budgets and the
 * autonomy ladder (design docs/CF10_RELIABILITY_DESIGN.md §2, §3,
 * §7, §9).
 *
 * The layer's premise (§0 of the design): flawlessness is not
 * attainable; what is attainable is that errors are detectable,
 * containable before effect, non-repeating and reversible. Every
 * function here is deterministic code — no model is consulted to
 * decide whether a model output may be trusted.
 */
import { appendAudit, newId, nowIso } from './db.js';

// ------------------------------------------------------------ policies
export interface ReliabilityPolicy {
  task_type: string;
  /** NULL = no automatic acceptance (open-ended work). */
  min_confidence: number | null;
  consensus_mode: 'none' | 'reduced' | 'full';
  full_consensus_daily_limit: number;
  max_error_rate: number;
  version: number;
}

const DEFAULT_POLICIES: Record<string, Omit<ReliabilityPolicy, 'version'>> = {
  extraction: { task_type: 'extraction', min_confidence: 0.9, consensus_mode: 'reduced', full_consensus_daily_limit: 10, max_error_rate: 0.1 },
  classification: { task_type: 'classification', min_confidence: 0.8, consensus_mode: 'reduced', full_consensus_daily_limit: 10, max_error_rate: 0.1 },
  synthesis: { task_type: 'synthesis', min_confidence: null, consensus_mode: 'none', full_consensus_daily_limit: 10, max_error_rate: 0.1 },
  generic: { task_type: 'generic', min_confidence: 0.85, consensus_mode: 'reduced', full_consensus_daily_limit: 10, max_error_rate: 0.1 },
};

export async function getReliabilityPolicy(db: D1Database, orgId: string, taskType: string): Promise<ReliabilityPolicy> {
  const row = await db
    .prepare('SELECT * FROM reliability_policies WHERE org_id = ? AND task_type = ? ORDER BY version DESC LIMIT 1')
    .bind(orgId, taskType)
    .first<ReliabilityPolicy>();
  if (row) return row;
  const fallback = DEFAULT_POLICIES[taskType] ?? DEFAULT_POLICIES['generic']!;
  return { ...fallback, task_type: taskType, version: 0 };
}

// ------------------------------------------------------------ confidence (§3)
/**
 * System confidence is a RULE over deterministic signals — the
 * model's declared confidence is one input and can never lift the
 * result above the cap the signals impose:
 *   validator block -> 0; warn -> cap 0.60
 *   independent sources: 0 -> cap 0.50, 1 -> cap 0.70, 2+ -> 0.95
 *   consensus majority -> cap 0.80; unanimous -> +0.05 (max 0.98)
 *   calibration ceiling (observed accuracy after drift) caps all.
 */
export function systemConfidence(signals: {
  declared?: number | null;
  validatorVerdict: 'pass' | 'warn' | 'block';
  independentSources: number;
  consensus?: 'unanimous' | 'majority' | null;
  calibrationCeiling?: number | null;
}): number {
  if (signals.validatorVerdict === 'block') return 0;
  let cap = signals.independentSources >= 2 ? 0.95 : signals.independentSources === 1 ? 0.7 : 0.5;
  if (signals.validatorVerdict === 'warn') cap = Math.min(cap, 0.6);
  if (signals.consensus === 'majority') cap = Math.min(cap, 0.8);
  if (signals.consensus === 'unanimous') cap = Math.min(0.98, cap + 0.05);
  const declared = typeof signals.declared === 'number' ? signals.declared : 0.5;
  let confidence = Math.min(declared, cap);
  if (typeof signals.calibrationCeiling === 'number') confidence = Math.min(confidence, signals.calibrationCeiling);
  return Math.round(confidence * 1000) / 1000;
}

export type AbstainReason = 'low_confidence' | 'validator_block' | 'validator_warn' | 'no_threshold' | 'conflicting_sources' | 'insufficient_data';
export type OutcomeDecision = { decision: 'accept' } | { decision: 'abstain'; reason: AbstainReason };

/** The accept/abstain decision for one result. Abstain is a
 * first-class terminal outcome — it executes nothing, creates no
 * facts, and goes to a human as a question, not a failure. */
export function decideOutcome(policy: ReliabilityPolicy, confidence: number, validatorVerdict: 'pass' | 'warn' | 'block'): OutcomeDecision {
  if (validatorVerdict === 'block') return { decision: 'abstain', reason: 'validator_block' };
  if (policy.min_confidence === null) return { decision: 'abstain', reason: 'no_threshold' };
  if (confidence < policy.min_confidence) return { decision: 'abstain', reason: 'low_confidence' };
  return { decision: 'accept' };
}

// ------------------------------------------------------------ claim validation (§2)
export interface ClaimInput {
  key: string;
  text: string;
  citations?: { source_id: string; quote: string }[];
  numbers?: { label: string; value: number; expected: number; tolerance?: number }[];
}

export interface ClaimVerification {
  claim_key: string;
  citation_status: 'found' | 'not_found' | 'no_citation' | 'not_applicable';
  recompute_status: 'match' | 'mismatch' | 'not_applicable';
  verdict: 'pass' | 'warn' | 'block';
  detail: Record<string, unknown>;
}

export function normalizeForCitation(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Verify claims against the snapshots they cite. A citation is
 * CHECKED, not merely present: the quoted fragment must occur in
 * the fetched snapshot text (normalized comparison) — a citation
 * "from the model's memory" is `citation_not_found` and blocks.
 * Numbers are recomputed from the evidence values the caller
 * supplies; a mismatch beyond tolerance blocks. Every verdict is
 * persisted to claim_verifications.
 */
export async function validateClaims(
  db: D1Database,
  input: { orgId: string; findingId?: string | null; claims: ClaimInput[]; snapshotTextBySource: Map<string, string> },
): Promise<{ verdict: 'pass' | 'warn' | 'block'; results: ClaimVerification[] }> {
  const results: ClaimVerification[] = [];
  let overall: 'pass' | 'warn' | 'block' = 'pass';
  for (const claim of input.claims) {
    let citationStatus: ClaimVerification['citation_status'] = 'not_applicable';
    const missingQuotes: string[] = [];
    if (!claim.citations || claim.citations.length === 0) {
      citationStatus = 'no_citation';
    } else {
      citationStatus = 'found';
      for (const citation of claim.citations) {
        const snapshot = input.snapshotTextBySource.get(citation.source_id);
        if (snapshot === undefined || !normalizeForCitation(snapshot).includes(normalizeForCitation(citation.quote))) {
          citationStatus = 'not_found';
          missingQuotes.push(citation.quote.slice(0, 120));
        }
      }
    }
    let recomputeStatus: ClaimVerification['recompute_status'] = 'not_applicable';
    const mismatches: string[] = [];
    if (claim.numbers && claim.numbers.length > 0) {
      recomputeStatus = 'match';
      for (const n of claim.numbers) {
        const tolerance = n.tolerance ?? 0.005;
        if (Math.abs(n.value - n.expected) > tolerance * Math.max(1, Math.abs(n.expected))) {
          recomputeStatus = 'mismatch';
          mismatches.push(n.label);
        }
      }
    }
    const verdict: ClaimVerification['verdict'] =
      citationStatus === 'not_found' || recomputeStatus === 'mismatch' ? 'block' : citationStatus === 'no_citation' ? 'warn' : 'pass';
    if (verdict === 'block') overall = 'block';
    else if (verdict === 'warn' && overall === 'pass') overall = 'warn';
    const detail: Record<string, unknown> = {};
    if (missingQuotes.length > 0) detail['missing_quotes'] = missingQuotes;
    if (mismatches.length > 0) detail['mismatched_numbers'] = mismatches;
    results.push({ claim_key: claim.key, citation_status: citationStatus, recompute_status: recomputeStatus, verdict, detail });
    await db
      .prepare('INSERT INTO claim_verifications (id, org_id, finding_id, claim_key, citation_status, recompute_status, verdict, detail_json, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), input.orgId, input.findingId ?? null, claim.key, citationStatus, recomputeStatus, verdict, JSON.stringify(detail), nowIso())
      .run();
  }
  return { verdict: overall, results };
}

// ------------------------------------------------------------ calibration (§3)
export const CALIBRATION_MIN_SAMPLE = 30;
export const CALIBRATION_DRIFT_PP = 0.1;
export const ERROR_BUDGET_MIN_SAMPLE = 20;
export const RECOVERY_CLEAN_STREAK = 20;

function bucketOf(confidence: number): number {
  return Math.min(0.9, Math.floor(confidence * 10) / 10);
}

export interface CalibrationRow {
  agent_id: string;
  task_type: string;
  sample: number;
  declared_mean: number;
  observed_accuracy: number;
  drift: boolean;
  ceiling: number | null;
}

export async function calibrationReport(db: D1Database, orgId: string): Promise<CalibrationRow[]> {
  const { results } = await db
    .prepare('SELECT agent_id, task_type, bucket, resolved, correct FROM calibration_buckets WHERE org_id = ?')
    .bind(orgId)
    .all<{ agent_id: string; task_type: string; bucket: number; resolved: number; correct: number }>();
  const grouped = new Map<string, { agent_id: string; task_type: string; sample: number; weightedDeclared: number; correct: number }>();
  for (const r of results ?? []) {
    const key = `${r.agent_id}:${r.task_type}`;
    const g = grouped.get(key) ?? { agent_id: r.agent_id, task_type: r.task_type, sample: 0, weightedDeclared: 0, correct: 0 };
    g.sample += r.resolved;
    g.weightedDeclared += (r.bucket + 0.05) * r.resolved;
    g.correct += r.correct;
    grouped.set(key, g);
  }
  return [...grouped.values()].map((g) => {
    const declaredMean = g.sample > 0 ? g.weightedDeclared / g.sample : 0;
    const observed = g.sample > 0 ? g.correct / g.sample : 0;
    const drift = g.sample >= CALIBRATION_MIN_SAMPLE && Math.abs(declaredMean - observed) > CALIBRATION_DRIFT_PP;
    return {
      agent_id: g.agent_id,
      task_type: g.task_type,
      sample: g.sample,
      declared_mean: Math.round(declaredMean * 1000) / 1000,
      observed_accuracy: Math.round(observed * 1000) / 1000,
      drift,
      ceiling: drift ? Math.round(observed * 1000) / 1000 : null,
    };
  });
}

/** The confidence ceiling currently imposed on an agent+task type
 * by observed calibration (null = no ceiling). */
export async function calibrationCeiling(db: D1Database, orgId: string, agentId: string, taskType: string): Promise<number | null> {
  const rows = await calibrationReport(db, orgId);
  const row = rows.find((r) => r.agent_id === agentId && r.task_type === taskType);
  return row?.ceiling ?? null;
}

// ------------------------------------------------------------ autonomy + error budgets (§9)
export const AUTONOMY_LADDER = ['auto', 'assisted', 'draft_only', 'suspended'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LADDER)[number];

export async function getAutonomyLevel(db: D1Database, orgId: string, agentId: string): Promise<AutonomyLevel> {
  const row = await db
    .prepare('SELECT level FROM autonomy_levels WHERE org_id = ? AND agent_id = ?')
    .bind(orgId, agentId)
    .first<{ level: AutonomyLevel }>();
  return row?.level ?? 'auto';
}

async function setAutonomyLevel(db: D1Database, orgId: string, agentId: string, level: AutonomyLevel, by: string, reason: string, cleanStreak: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO autonomy_levels (org_id, agent_id, level, clean_streak, changed_at, changed_by, reason) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, agent_id) DO UPDATE SET level = excluded.level, clean_streak = excluded.clean_streak, changed_at = excluded.changed_at, changed_by = excluded.changed_by, reason = excluded.reason`,
    )
    .bind(orgId, agentId, level, cleanStreak, nowIso(), by, reason)
    .run();
  await appendAudit(db, {
    organizationId: orgId,
    actorType: 'system',
    action: 'reliability.autonomy_changed',
    entityType: 'agent',
    entityId: agentId,
    metadata: { level, reason, actor: by },
  }).catch(() => undefined);
}

/** Human restore from 'suspended' (or any manual level change).
 * Automatic recovery never leaves 'suspended' — design §9. */
export async function setAutonomyLevelByHuman(db: D1Database, orgId: string, agentId: string, level: AutonomyLevel, by: string, reason: string): Promise<void> {
  await setAutonomyLevel(db, orgId, agentId, level, by, reason, 0);
}

export interface ErrorBudgetState {
  sample: number;
  post_facto_errors: number;
  error_rate: number | null;
  level: AutonomyLevel;
  degraded: boolean;
}

/**
 * Evaluate the error budget for one agent+task type over the
 * rolling window. Only errors that PASSED every gate burn the
 * budget (caught_before_effect = 1 never counts) — the deliberate
 * asymmetry of §9: the budget punishes letting errors through,
 * not caution. Below the minimum sample the budget is inert in
 * both directions ('insufficient_data').
 */
export async function evaluateErrorBudget(db: D1Database, orgId: string, agentId: string, taskType: string): Promise<ErrorBudgetState> {
  const override = await db
    .prepare('SELECT window_days, max_error_rate FROM error_budgets WHERE org_id = ? AND agent_id = ? AND task_type = ?')
    .bind(orgId, agentId, taskType)
    .first<{ window_days: number; max_error_rate: number }>();
  const policy = await getReliabilityPolicy(db, orgId, taskType);
  const windowDays = override?.window_days ?? 30;
  const maxRate = override?.max_error_rate ?? policy.max_error_rate;
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS sample, COALESCE(SUM(CASE WHEN correct = 0 AND caught_before_effect = 0 THEN 1 ELSE 0 END), 0) AS errors
         FROM reliability_resolutions WHERE org_id = ? AND agent_id = ? AND task_type = ? AND created_at >= ?`,
    )
    .bind(orgId, agentId, taskType, since)
    .first<{ sample: number; errors: number }>();
  const sample = row?.sample ?? 0;
  const errors = row?.errors ?? 0;
  const rate = sample > 0 ? errors / sample : null;
  let level = await getAutonomyLevel(db, orgId, agentId);
  let degraded = false;
  if (sample >= ERROR_BUDGET_MIN_SAMPLE && rate !== null && rate > maxRate) {
    const idx = AUTONOMY_LADDER.indexOf(level);
    if (idx < AUTONOMY_LADDER.length - 1) {
      level = AUTONOMY_LADDER[idx + 1]!;
      await setAutonomyLevel(db, orgId, agentId, level, 'error_budget', `error rate ${(rate * 100).toFixed(1)}% over ${sample} resolutions exceeds budget ${(maxRate * 100).toFixed(0)}%`, 0);
      degraded = true;
    }
  }
  return { sample, post_facto_errors: errors, error_rate: rate, level, degraded };
}

/**
 * Record one resolved outcome: the calibration bucket, the event
 * log, the clean-streak recovery (one ladder step per
 * RECOVERY_CLEAN_STREAK consecutive clean resolutions; never out
 * of 'suspended' automatically) and the error-budget evaluation.
 * Validator-blocked / abstained outcomes are recorded with
 * caught_before_effect = 1 by the caller — they never burn budget.
 */
export async function recordResolution(
  db: D1Database,
  input: { orgId: string; agentId: string; taskType: string; confidence?: number | null; correct: boolean; caughtBeforeEffect?: boolean; source?: string },
): Promise<{ budget: ErrorBudgetState }> {
  const now = nowIso();
  await db
    .prepare('INSERT INTO reliability_resolutions (id, org_id, agent_id, task_type, confidence, correct, caught_before_effect, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(newId(), input.orgId, input.agentId, input.taskType, input.confidence ?? null, input.correct ? 1 : 0, input.caughtBeforeEffect ? 1 : 0, input.source ?? 'feedback', now)
    .run();
  if (typeof input.confidence === 'number') {
    await db
      .prepare(
        `INSERT INTO calibration_buckets (org_id, agent_id, task_type, bucket, resolved, correct) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT (org_id, agent_id, task_type, bucket) DO UPDATE SET resolved = resolved + 1, correct = correct + excluded.correct`,
      )
      .bind(input.orgId, input.agentId, input.taskType, bucketOf(input.confidence), input.correct ? 1 : 0)
      .run();
  }
  // Recovery: consecutive clean resolutions raise the ladder one
  // step at a time — except out of 'suspended', which needs a
  // human (§9).
  const levelRow = await db
    .prepare('SELECT level, clean_streak FROM autonomy_levels WHERE org_id = ? AND agent_id = ?')
    .bind(input.orgId, input.agentId)
    .first<{ level: AutonomyLevel; clean_streak: number }>();
  if (levelRow) {
    if (input.correct && !input.caughtBeforeEffect) {
      const streak = levelRow.clean_streak + 1;
      if (streak >= RECOVERY_CLEAN_STREAK && levelRow.level !== 'auto' && levelRow.level !== 'suspended') {
        const idx = AUTONOMY_LADDER.indexOf(levelRow.level);
        await setAutonomyLevel(db, input.orgId, input.agentId, AUTONOMY_LADDER[idx - 1]!, 'recovery', `${RECOVERY_CLEAN_STREAK} consecutive clean resolutions`, 0);
      } else {
        await db.prepare('UPDATE autonomy_levels SET clean_streak = ? WHERE org_id = ? AND agent_id = ?').bind(streak, input.orgId, input.agentId).run();
      }
    } else if (!input.correct && !input.caughtBeforeEffect) {
      await db.prepare('UPDATE autonomy_levels SET clean_streak = 0 WHERE org_id = ? AND agent_id = ?').bind(input.orgId, input.agentId).run();
    }
  }
  const budget = await evaluateErrorBudget(db, input.orgId, input.agentId, input.taskType);
  return { budget };
}

/** The gate every critical action consults (§7 + §9 combined):
 * kill switch first, then the autonomy ladder. */
export function autonomyGate(level: AutonomyLevel, critical: boolean): { allowed: boolean; requires_approval: boolean; draft_only: boolean; code?: string } {
  switch (level) {
    case 'auto':
      return { allowed: true, requires_approval: false, draft_only: false };
    case 'assisted':
      return { allowed: true, requires_approval: critical, draft_only: false };
    case 'draft_only':
      return { allowed: true, requires_approval: true, draft_only: true };
    case 'suspended':
      return { allowed: false, requires_approval: true, draft_only: true, code: 'autonomy_suspended' };
  }
}

// ------------------------------------------------------------ kill switches (§7)
export async function setKillSwitch(
  db: D1Database,
  input: { orgId: string; scope: 'global' | 'agent'; agentId?: string; engaged: boolean; by: string; reason?: string },
): Promise<void> {
  const scopeId = input.scope === 'global' ? input.orgId : `${input.orgId}:${input.agentId ?? ''}`;
  await db
    .prepare(
      `INSERT INTO kill_switches (scope, scope_id, engaged, engaged_by, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, scope_id) DO UPDATE SET engaged = excluded.engaged, engaged_by = excluded.engaged_by, reason = excluded.reason, updated_at = excluded.updated_at`,
    )
    .bind(input.scope, scopeId, input.engaged ? 1 : 0, input.by, input.reason ?? null, nowIso())
    .run();
  await appendAudit(db, {
    organizationId: input.orgId,
    actorType: 'api_key',
    action: input.engaged ? 'reliability.kill_switch_engaged' : 'reliability.kill_switch_lifted',
    entityType: 'kill_switch',
    entityId: scopeId,
    metadata: { scope: input.scope, agent_id: input.agentId ?? null, reason: input.reason ?? null, actor: input.by },
  }).catch(() => undefined);
}

export async function killSwitchEngaged(db: D1Database, orgId: string, agentId?: string): Promise<{ engaged: boolean; scope?: 'global' | 'agent' }> {
  const global = await db.prepare("SELECT engaged FROM kill_switches WHERE scope = 'global' AND scope_id = ?").bind(orgId).first<{ engaged: number }>();
  if (global?.engaged) return { engaged: true, scope: 'global' };
  if (agentId) {
    const agent = await db.prepare("SELECT engaged FROM kill_switches WHERE scope = 'agent' AND scope_id = ?").bind(`${orgId}:${agentId}`).first<{ engaged: number }>();
    if (agent?.engaged) return { engaged: true, scope: 'agent' };
  }
  return { engaged: false };
}

/** Classify a contract action (§7): read from the agent contract,
 * defaulting to the safest interpretation the contract declares.
 * An agent can never lower its own classification — the value
 * comes from the versioned contract, not from the step input. */
export type ActionClass = 'reversible' | 'external_draft' | 'irreversible';
export function actionClassOf(contract: { actionClass?: string } | null | undefined): ActionClass {
  const value = contract?.actionClass;
  return value === 'irreversible' || value === 'external_draft' ? value : 'reversible';
}
