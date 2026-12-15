/**
 * CORE CF-10c — regression cases, incidents, rollouts, and the
 * nightly quality report (design CF-10 §4, §5, §8, §10).
 *
 * The guarantees this module carries:
 *  - NON-REPETITION: every resolved failure becomes a regression
 *    case (data, not code); a learning proposal whose regression
 *    run has failures cannot be approved (gate wired in
 *    src/learning.ts).
 *  - REVERSIBILITY: strategy changes roll out shadow -> canary
 *    -> promoted, with automatic rollback on regression metrics;
 *    promotion is a human act, never an automatic one.
 *  - INCIDENT MEMORY: a post-facto error is an organizational
 *    event with a cause category and a preventive rule; an
 *    incident cannot close without one (or an explicit human
 *    accepted-risk decision with a reason).
 *  - The quality report lists EXCEPTIONS and counts only — a
 *    clean night reports "no exceptions", never noise.
 */

import { appendAudit, newId, nowIso, verifyAuditChain } from './db.js';
import { checkAntiRepeat } from './learning.js';
import { calibrationReport } from './reliability.js';
import { sha256Hex } from './util.js';

// ------------------------------------------------------------------
// Regression cases (§4)
// ------------------------------------------------------------------

export interface RegressionCaseRow {
  id: string;
  org_id: string;
  failure_fingerprint: string | null;
  source_kind: string;
  input_json: string;
  expectation_json: string;
  status: string;
  created_at: string;
}

interface FailureRow {
  id: string;
  fingerprint: string;
  agent_id: string;
  step_key: string;
  strategy_key: string;
  kind: string;
  error_class: string;
  error_template: string;
  context_json: string;
}

/** Turn a Failure Memory row into a regression case. Idempotent:
 * an active case for the same fingerprint is returned as-is. The
 * frozen input is the failure's already-sanitized context. */
export async function createRegressionCaseFromFailure(
  db: D1Database,
  orgId: string,
  failureId: string,
): Promise<{ testCase: RegressionCaseRow; created: boolean }> {
  const failure = await db
    .prepare('SELECT * FROM failures WHERE org_id = ? AND id = ?')
    .bind(orgId, failureId)
    .first<FailureRow>();
  if (!failure) throw new Error(`failure_not_found: ${failureId}`);
  const existing = await db
    .prepare("SELECT * FROM regression_cases WHERE org_id = ? AND failure_fingerprint = ? AND status = 'active'")
    .bind(orgId, failure.fingerprint)
    .first<RegressionCaseRow>();
  if (existing) return { testCase: existing, created: false };
  const id = newId();
  const ts = nowIso();
  await db
    .prepare('INSERT INTO regression_cases (id, org_id, failure_fingerprint, source_kind, input_json, expectation_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(
      id,
      orgId,
      failure.fingerprint,
      'failure',
      JSON.stringify({ context: JSON.parse(failure.context_json || '{}'), error_template: failure.error_template }),
      JSON.stringify({
        kind: 'must_not_repeat',
        fingerprint: failure.fingerprint,
        agent_id: failure.agent_id,
        step_key: failure.step_key,
        strategy_key: failure.strategy_key,
        failure_kind: failure.kind,
        error_class: failure.error_class,
      }),
      'active',
      ts,
    )
    .run();
  await appendAudit(db, {
    organizationId: orgId,
    actorType: 'system',
    action: 'reliability.regression_case_created',
    entityType: 'regression_case',
    entityId: id,
    metadata: { failure_id: failureId, fingerprint: failure.fingerprint },
  }).catch(() => undefined);
  const row = await db.prepare('SELECT * FROM regression_cases WHERE id = ?').bind(id).first<RegressionCaseRow>();
  return { testCase: row!, created: true };
}

export type RegressionRunner = (testCase: RegressionCaseRow) => Promise<'pass' | 'fail' | 'skip'>;

/** Execute the organization's active regression set. The default
 * runner proves 'must_not_repeat' cases through the CF-7
 * anti-repeat gate: the case passes when the gate now BLOCKS the
 * repetition. Other expectation kinds are skipped (named, not
 * silently passed). The run is persisted with failing case ids. */
export async function runRegressionSet(
  db: D1Database,
  orgId: string,
  opts: { trigger: string; proposalId?: string; runner?: RegressionRunner },
): Promise<{ runId: string; total: number; passed: number; failed: number; skipped: number; failedCaseIds: string[] }> {
  const { results: cases } = await db
    .prepare("SELECT * FROM regression_cases WHERE org_id = ? AND status = 'active' ORDER BY created_at ASC")
    .bind(orgId)
    .all<RegressionCaseRow>();
  const runner: RegressionRunner =
    opts.runner ??
    (async (testCase) => {
      const expectation = JSON.parse(testCase.expectation_json) as { kind?: string; agent_id?: string; step_key?: string; failure_kind?: string };
      if (expectation.kind !== 'must_not_repeat' || !expectation.agent_id || !expectation.step_key) return 'skip';
      const verdict = await checkAntiRepeat(db, {
        organizationId: orgId,
        agentId: expectation.agent_id,
        stepKey: expectation.step_key,
        kind: expectation.failure_kind ?? 'model_call',
      });
      return verdict.blocked ? 'pass' : 'fail';
    });
  let passed = 0;
  let skipped = 0;
  const failedCaseIds: string[] = [];
  for (const testCase of cases) {
    const outcome = await runner(testCase);
    if (outcome === 'pass') passed++;
    else if (outcome === 'skip') skipped++;
    else failedCaseIds.push(testCase.id);
  }
  const runId = newId();
  await db
    .prepare('INSERT INTO regression_runs (id, org_id, trigger, proposal_id, total, passed, failed_cases_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(runId, orgId, opts.trigger, opts.proposalId ?? null, passed + failedCaseIds.length, passed, JSON.stringify(failedCaseIds), nowIso())
    .run();
  return { runId, total: passed + failedCaseIds.length, passed, failed: failedCaseIds.length, skipped, failedCaseIds };
}

/** The proposal gate (§4.1): when a regression run exists FOR the
 * proposal and any case failed, approval is refused. No run for
 * the proposal = the gate does not invent a verdict. */
export async function regressionGateForProposal(
  db: D1Database,
  orgId: string,
  proposalId: string,
): Promise<{ blocked: boolean; runId?: string; failedCaseIds: string[] }> {
  const run = await db
    .prepare('SELECT id, failed_cases_json FROM regression_runs WHERE org_id = ? AND proposal_id = ? ORDER BY created_at DESC LIMIT 1')
    .bind(orgId, proposalId)
    .first<{ id: string; failed_cases_json: string }>();
  if (!run) return { blocked: false, failedCaseIds: [] };
  const failedCaseIds = JSON.parse(run.failed_cases_json) as string[];
  return { blocked: failedCaseIds.length > 0, runId: run.id, failedCaseIds };
}

// ------------------------------------------------------------------
// Incidents (§10)
// ------------------------------------------------------------------

export const INCIDENT_CAUSES = [
  'model_error',
  'source_error',
  'spec_ambiguity',
  'validator_gap',
  'consensus_correlated',
  'stale_data',
  'budget_pressure',
  'platform',
  'unknown',
] as const;

export interface IncidentRow {
  id: string;
  org_id: string;
  task_id: string | null;
  finding_id: string | null;
  failure_fingerprint: string | null;
  detected_via: string;
  cause_category: string;
  impact: string | null;
  preventive_rule: string | null;
  regression_case_id: string | null;
  status: string;
  created_at: string;
  closed_at: string | null;
  closed_by: string | null;
  close_reason: string | null;
}

export async function createIncident(
  db: D1Database,
  input: {
    orgId: string;
    detectedVia: string;
    taskId?: string;
    findingId?: string;
    failureFingerprint?: string;
    causeCategory?: string;
    impact?: string;
  },
): Promise<IncidentRow> {
  const cause = INCIDENT_CAUSES.includes(input.causeCategory as (typeof INCIDENT_CAUSES)[number]) ? input.causeCategory! : 'unknown';
  const id = newId();
  await db
    .prepare(
      'INSERT INTO incidents (id, org_id, task_id, finding_id, failure_fingerprint, detected_via, cause_category, impact, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(id, input.orgId, input.taskId ?? null, input.findingId ?? null, input.failureFingerprint ?? null, input.detectedVia, cause, input.impact ?? null, 'open', nowIso())
    .run();
  await appendAudit(db, {
    organizationId: input.orgId,
    actorType: 'system',
    action: 'reliability.incident_opened',
    entityType: 'incident',
    entityId: id,
    metadata: { detected_via: input.detectedVia, cause_category: cause, task_id: input.taskId ?? null },
  }).catch(() => undefined);
  return (await db.prepare('SELECT * FROM incidents WHERE id = ?').bind(id).first<IncidentRow>())!;
}

/** Close an incident. Refused (throws `incident_close_gate`)
 * unless a preventive rule exists — on the incident, supplied
 * now, or embodied by a linked regression case — or a human
 * explicitly accepts the risk with a reason. Closing an already
 * closed incident is idempotent. */
export async function closeIncident(
  db: D1Database,
  orgId: string,
  incidentId: string,
  opts: { by: string; preventiveRule?: string; regressionCaseId?: string; causeCategory?: string; acceptedRisk?: boolean; reason?: string },
): Promise<IncidentRow> {
  const row = await db
    .prepare('SELECT * FROM incidents WHERE org_id = ? AND id = ?')
    .bind(orgId, incidentId)
    .first<IncidentRow>();
  if (!row) throw new Error(`incident_not_found: ${incidentId}`);
  if (row.status !== 'open') return row;
  const rule = opts.preventiveRule ?? row.preventive_rule;
  const caseId = opts.regressionCaseId ?? row.regression_case_id;
  const accepted = opts.acceptedRisk === true && typeof opts.reason === 'string' && opts.reason.trim().length > 0;
  if (!rule && !caseId && !accepted) {
    throw new Error(
      'incident_close_gate: an incident cannot close without a preventive rule (or a linked regression case), or an explicit accepted-risk decision with a reason',
    );
  }
  const cause =
    opts.causeCategory && INCIDENT_CAUSES.includes(opts.causeCategory as (typeof INCIDENT_CAUSES)[number]) ? opts.causeCategory : row.cause_category;
  const ts = nowIso();
  await db
    .prepare('UPDATE incidents SET status = ?, preventive_rule = ?, regression_case_id = ?, cause_category = ?, closed_at = ?, closed_by = ?, close_reason = ? WHERE id = ?')
    .bind(accepted ? 'accepted_risk' : 'closed', rule ?? null, caseId ?? null, cause, ts, opts.by, opts.reason ?? null, incidentId)
    .run();
  await appendAudit(db, {
    organizationId: orgId,
    actorType: 'api_key',
    action: accepted ? 'reliability.incident_accepted_risk' : 'reliability.incident_closed',
    entityType: 'incident',
    entityId: incidentId,
    metadata: { by: opts.by, has_preventive_rule: Boolean(rule), regression_case_id: caseId ?? null },
  }).catch(() => undefined);
  return (await db.prepare('SELECT * FROM incidents WHERE id = ?').bind(incidentId).first<IncidentRow>())!;
}

// ------------------------------------------------------------------
// Rollouts (§5)
// ------------------------------------------------------------------

export interface RolloutRow {
  id: string;
  org_id: string;
  strategy_key: string;
  from_version: string | null;
  to_version: string;
  phase: string;
  sample_pct: number;
  metrics_json: string;
  status: string;
  created_at: string;
  decided_at: string | null;
}

export async function createRollout(
  db: D1Database,
  orgId: string,
  input: { strategyKey: string; fromVersion?: string; toVersion: string; samplePct?: number },
): Promise<RolloutRow> {
  const id = newId();
  const pct = Math.min(100, Math.max(1, Math.round(input.samplePct ?? 10)));
  await db
    .prepare('INSERT INTO change_rollouts (id, org_id, strategy_key, from_version, to_version, phase, sample_pct, metrics_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, orgId, input.strategyKey, input.fromVersion ?? null, input.toVersion, 'shadow', pct, '{}', 'running', nowIso())
    .run();
  return (await db.prepare('SELECT * FROM change_rollouts WHERE id = ?').bind(id).first<RolloutRow>())!;
}

/** Deterministic canary assignment: sha256(missionId) mod 100 —
 * auditable, no randomness. */
export async function canaryAssignment(missionId: string, samplePct: number): Promise<boolean> {
  const hash = await sha256Hex(missionId);
  const bucket = parseInt(hash.slice(0, 8), 16) % 100;
  return bucket < samplePct;
}

export const ROLLOUT_MIN_SAMPLE = 20;
export const ROLLOUT_ACCURACY_DROP_PP = 0.1;

/** Evaluate a canary window. Any critical error attributed to the
 * new version, or an accuracy drop >= 10pp on a sufficient
 * sample, rolls back automatically (phase flip + incident).
 * Below the minimum sample the verdict is insufficient_data and
 * NOTHING is promoted on a feeling. */
export async function evaluateRollout(
  db: D1Database,
  orgId: string,
  rolloutId: string,
  metrics: { sample: number; accuracyFrom: number; accuracyTo: number; criticalErrors: number },
): Promise<{ verdict: 'rolled_back' | 'insufficient_data' | 'promotable'; rollout: RolloutRow }> {
  const row = await db
    .prepare('SELECT * FROM change_rollouts WHERE org_id = ? AND id = ?')
    .bind(orgId, rolloutId)
    .first<RolloutRow>();
  if (!row) throw new Error(`rollout_not_found: ${rolloutId}`);
  const merged = { ...JSON.parse(row.metrics_json || '{}'), ...metrics, evaluated_at: nowIso() };
  const rollback = async (reason: string) => {
    await db
      .prepare("UPDATE change_rollouts SET phase = 'rolled_back', status = 'rolled_back', metrics_json = ?, decided_at = ? WHERE id = ?")
      .bind(JSON.stringify({ ...merged, rollback_reason: reason }), nowIso(), rolloutId)
      .run();
    await createIncident(db, {
      orgId,
      detectedVia: 'rollout',
      causeCategory: 'model_error',
      impact: `Rollout ${row.strategy_key} ${row.from_version ?? '?'} -> ${row.to_version} rolled back automatically: ${reason}`,
    });
    await appendAudit(db, {
      organizationId: orgId,
      actorType: 'system',
      action: 'reliability.rollout_rolled_back',
      entityType: 'change_rollout',
      entityId: rolloutId,
      metadata: { reason, ...metrics },
    }).catch(() => undefined);
    return (await db.prepare('SELECT * FROM change_rollouts WHERE id = ?').bind(rolloutId).first<RolloutRow>())!;
  };
  if (metrics.criticalErrors > 0) return { verdict: 'rolled_back', rollout: await rollback(`${metrics.criticalErrors} critical error(s) attributed to the new version`) };
  if (metrics.sample < ROLLOUT_MIN_SAMPLE) {
    await db.prepare('UPDATE change_rollouts SET metrics_json = ? WHERE id = ?').bind(JSON.stringify(merged), rolloutId).run();
    return { verdict: 'insufficient_data', rollout: (await db.prepare('SELECT * FROM change_rollouts WHERE id = ?').bind(rolloutId).first<RolloutRow>())! };
  }
  if (metrics.accuracyFrom - metrics.accuracyTo >= ROLLOUT_ACCURACY_DROP_PP) {
    return { verdict: 'rolled_back', rollout: await rollback(`accuracy drop ${(metrics.accuracyFrom - metrics.accuracyTo).toFixed(3)} >= ${ROLLOUT_ACCURACY_DROP_PP}`) };
  }
  await db.prepare('UPDATE change_rollouts SET metrics_json = ? WHERE id = ?').bind(JSON.stringify(merged), rolloutId).run();
  return { verdict: 'promotable', rollout: (await db.prepare('SELECT * FROM change_rollouts WHERE id = ?').bind(rolloutId).first<RolloutRow>())! };
}

/** Advance a rollout phase. shadow -> canary is a phase step;
 * promotion to 'promoted' is a HUMAN act — `by` is required and
 * recorded; without it the call throws `rollout_promotion_gate`. */
export async function advanceRolloutPhase(
  db: D1Database,
  orgId: string,
  rolloutId: string,
  to: 'canary' | 'promoted',
  opts: { by?: string } = {},
): Promise<RolloutRow> {
  const row = await db
    .prepare('SELECT * FROM change_rollouts WHERE org_id = ? AND id = ?')
    .bind(orgId, rolloutId)
    .first<RolloutRow>();
  if (!row) throw new Error(`rollout_not_found: ${rolloutId}`);
  if (row.phase === 'rolled_back' || row.phase === 'promoted') throw new Error(`rollout_terminal: phase is ${row.phase}`);
  if (to === 'promoted') {
    if (!opts.by) throw new Error('rollout_promotion_gate: promotion requires a human decision (by)');
    if (row.phase !== 'canary') throw new Error(`rollout_phase_gate: cannot promote from phase ${row.phase} (canary required first)`);
  }
  if (to === 'canary' && row.phase !== 'shadow') throw new Error(`rollout_phase_gate: cannot enter canary from phase ${row.phase}`);
  await db
    .prepare('UPDATE change_rollouts SET phase = ?, status = ?, decided_at = ? WHERE id = ?')
    .bind(to, to === 'promoted' ? 'promoted' : 'running', to === 'promoted' ? nowIso() : row.decided_at, rolloutId)
    .run();
  await appendAudit(db, {
    organizationId: orgId,
    actorType: opts.by ? 'api_key' : 'system',
    action: 'reliability.rollout_phase',
    entityType: 'change_rollout',
    entityId: rolloutId,
    metadata: { from: row.phase, to, by: opts.by ?? null },
  }).catch(() => undefined);
  return (await db.prepare('SELECT * FROM change_rollouts WHERE id = ?').bind(rolloutId).first<RolloutRow>())!;
}

// ------------------------------------------------------------------
// Nightly quality report (§8) — exceptions and counts only
// ------------------------------------------------------------------

export async function qualityReport(db: D1Database, orgId: string): Promise<Record<string, unknown>> {
  const chain = await verifyAuditChain(db).catch(() => null);
  const calibration = await calibrationReport(db, orgId).catch(() => []);
  const drift = calibration.filter((r) => r.drift).map((r) => ({ agent_id: r.agent_id, task_type: r.task_type, sample: r.sample }));
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const { results: orphanFailures } = await db
    .prepare(
      `SELECT f.id, f.fingerprint, f.strategy_key, f.first_seen_at FROM failures f
        WHERE f.org_id = ? AND f.first_seen_at < ?
          AND NOT EXISTS (SELECT 1 FROM regression_cases rc WHERE rc.org_id = f.org_id AND rc.failure_fingerprint = f.fingerprint)
        ORDER BY f.first_seen_at ASC LIMIT 20`,
    )
    .bind(orgId, sevenDaysAgo)
    .all<{ id: string; fingerprint: string; strategy_key: string; first_seen_at: string }>();
  const { results: lowered } = await db
    .prepare("SELECT agent_id, level FROM autonomy_levels WHERE org_id = ? AND level != 'auto'")
    .bind(orgId)
    .all<{ agent_id: string; level: string }>();
  const openIncidents = await db
    .prepare("SELECT COUNT(*) AS n FROM incidents WHERE org_id = ? AND status = 'open'")
    .bind(orgId)
    .first<{ n: number }>();
  const exceptions: string[] = [];
  if (chain && !chain.ok) exceptions.push('audit_chain_broken');
  if (drift.length > 0) exceptions.push('calibration_drift');
  if (orphanFailures.length > 0) exceptions.push('failures_without_regression_case');
  if ((openIncidents?.n ?? 0) > 0) exceptions.push('open_incidents');
  return {
    audit_chain_ok: chain ? chain.ok : null,
    calibration_drift: drift,
    failures_without_case_over_7d: orphanFailures,
    lowered_autonomy: lowered,
    open_incidents: openIncidents?.n ?? 0,
    exceptions,
    clean: exceptions.length === 0,
  };
}
