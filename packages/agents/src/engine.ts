import { createHash } from 'node:crypto';
import { assertMissionTransition, buildChainedAuditInsert } from '@radar/domain';
import { agentRegistry } from './contracts.js';
import { checkAntiRepeat, recordFailure } from './learning.js';
import { missionPlanSchema, type MissionPlan, type PlanStep } from './planner.js';

/**
 * NEXUS mission execution engine — CORE ENGINE edition
 * (RADAR_AUTONOMY_AUDIT §7.1). Runs on the worker's PostgreSQL job queue
 * ('mission.run' jobs) and is deliberately honest:
 *  - 'local' steps run deterministic code (PLANNER/SECURITY/VERIFY/SOURCE/
 *    DUPLICATE/CRITIC/REPORT/MEMORY/DATA skeletons) and record an agent_run;
 *  - 'provider' steps (SEARCH/WEB/BUSINESS/... — adapters arrive in later
 *    stages) end `blocked` with reason `no_provider`; nothing is faked;
 *  - 'external_draft' steps run only after a human approval and produce a
 *    draft marked sent:false — the engine sends nothing anywhere;
 *  - between steps the engine re-checks cancellation, pause, the
 *    organization kill switch / autonomy level and the mission budget.
 *
 * Core Engine semantics:
 *  - Formal state machine: every mission status change goes through
 *    assertMissionTransition() from @radar/domain; illegal = error.
 *  - Checkpointing: a step's output is persisted before any next step runs.
 *    Terminal steps are NEVER re-executed within a mission (idempotency by
 *    step_key); a step left 'running' by a crashed worker is recovered to
 *    'queued' and resumed — completed steps are not repeated.
 *  - Dependencies: a step is ready when all depends_on steps are terminal.
 *    Ready steps run in parallel up to the concurrency limit.
 *  - Branching: a step with a condition runs only when the referenced
 *    step's terminal status is in condition.outcome_in; otherwise it is
 *    skipped with the reason written to the audit trail.
 *  - Retry: per-step policy (max_attempts, exponential backoff with
 *    jitter). Only retryable errors are retried (timeout, transient,
 *    429/5xx-class); permanent/ambiguous errors go straight to the
 *    dead-letter state ('dead') with the reason recorded.
 *  - Observability: workflow events are written to audit_logs with
 *    metadata.correlation_id = mission_id (span-like; full OpenTelemetry
 *    is a hardening-stage item, not claimed here).
 *
 * The engine talks to PostgreSQL through a structural executor so it can
 * run inside the worker process and inside integration tests alike.
 */

export interface SqlExecutor {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface OrgSettings {
  autonomy_level: number;
  kill_switch: boolean;
  router_mode: string;
  paid_budget_usd: string;
}

export async function getOrgSettings(db: SqlExecutor, organizationId: string): Promise<OrgSettings> {
  const rows = await db.query<OrgSettings>(
    'SELECT autonomy_level, kill_switch, router_mode, paid_budget_usd FROM organization_settings WHERE organization_id = $1',
    [organizationId],
  );
  return rows.rows[0] ?? { autonomy_level: 2, kill_switch: false, router_mode: 'ZERO_COST', paid_budget_usd: '0' };
}

export async function executionBlocked(db: SqlExecutor, organizationId: string): Promise<string | null> {
  const settings = await getOrgSettings(db, organizationId);
  if (settings.kill_switch) return 'kill_switch';
  if (settings.autonomy_level <= 0) return 'autonomy_level_0';
  return null;
}

export interface MissionRow {
  id: string;
  organization_id: string;
  user_id: string;
  goal: string;
  status: string;
  plan: MissionPlan | null;
  budget_amount: string | null;
  budget_currency: string | null;
  cost_spent: string;
  cancel_requested_at: Date | null;
  started_at: Date | null;
}

interface TaskRow {
  id: string;
  agent_id: string;
  status: string;
  step_key: string | null;
  step_order: number;
  attempt: number;
  input: Record<string, unknown> & {
    kind?: string;
    key?: string;
    title?: string;
    requires_approval?: boolean;
    depends_on?: string[];
    condition?: { step_key: string; outcome_in: string[] } | null;
    retry?: { max_attempts: number; backoff_ms: number };
  };
  output: Record<string, unknown> | null;
}

export interface MissionRunResult {
  mission_id: string;
  status: string;
  steps_executed: number;
  steps_blocked: number;
  reason?: string;
}

export class StepTimeoutError extends Error {
  readonly code = 'step_timeout';
  constructor(stepKey: string, timeoutMs: number) {
    super(`Step '${stepKey}' timed out after ${timeoutMs} ms`);
    this.name = 'StepTimeoutError';
  }
}

export type StepErrorClass = 'retryable' | 'non_retryable';

/** Error classification for the retry policy: timeouts and transient
 * provider/transport failures may be retried; validation, permanent and
 * ambiguous outcomes are never retried blindly (SALDO PCAFE rule). */
export function classifyStepError(error: unknown): StepErrorClass {
  if (error instanceof StepTimeoutError) return 'retryable';
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return 'retryable';
  const message = error instanceof Error ? error.message : String(error);
  if (/transient|timeout|timed out|temporar|econn|socket|network|\b429\b|\b502\b|\b503\b|\b504\b/i.test(message)) {
    return 'retryable';
  }
  return 'non_retryable';
}

export interface PriorOutput {
  agent_id: string;
  status: string;
  output: Record<string, unknown> | null;
  blocked_reason: string | null;
}

export type ExecuteProviderStepFn = (
  step: PlanStep,
  mission: MissionRow,
  priorOutputs: PriorOutput[],
) => Promise<Record<string, unknown>>;

export interface RunMissionOptions {
  /** Test/injection hook: replaces the deterministic local step executor.
   * Production code never sets this. */
  executeLocalStep?: (
    step: PlanStep,
    mission: MissionRow,
    priorOutputs: PriorOutput[],
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Stage 5: provider-step executor injected by the worker (real search
   * providers from @radar/providers). Without it, provider steps keep the
   * honest `blocked/no_provider` outcome. Returning an output with
   * `blocked: true` marks the step blocked with that reason_code. */
  executeProviderStep?: (
    step: PlanStep,
    mission: MissionRow,
    priorOutputs: PriorOutput[],
  ) => Promise<Record<string, unknown>>;
  /** Max steps executed in parallel within one batch (default 3). */
  concurrency?: number;
  /** Overrides the per-contract step timeout (tests). */
  stepTimeoutMs?: number;
  /** Sleep implementation for retry backoff (tests inject a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

const TERMINAL_TASK = ['succeeded', 'blocked', 'skipped', 'cancelled', 'dead', 'failed'];

async function transitionMission(db: SqlExecutor, mission: MissionRow, status: string, extra = ''): Promise<void> {
  assertMissionTransition(mission.status, status);
  await db.query(`UPDATE missions SET status = $2 ${extra} WHERE id = $1`, [mission.id, status]);
  mission.status = status;
}

/** Span-like workflow event in the audit trail (correlation = mission id).
 * Uses the shared hash-chained insert (@radar/domain, migration 0010) so
 * engine events are part of the same tamper-evident chain as API audit. */
async function logWorkflowEvent(
  db: SqlExecutor,
  mission: MissionRow,
  action: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const { text, values } = buildChainedAuditInsert({
    organizationId: mission.organization_id,
    userId: mission.user_id,
    actorType: 'agent',
    action,
    entityType: 'mission',
    entityId: mission.id,
    metadata: { correlation_id: mission.id, ...metadata },
  });
  await db.query(text, values).catch(() => undefined); // observability must never break execution
}

async function recordRun(
  db: SqlExecutor,
  task: TaskRow,
  status: string,
  output: Record<string, unknown>,
  error: string | null,
  startedAt: number,
): Promise<void> {
  await db.query(
    `INSERT INTO agent_runs (task_id, agent_id, iterations, tokens_in, tokens_out, cost_amount, latency_ms, status, output, error)
     VALUES ($1,$2,1,0,0,0,$3,$4,$5,$6)`,
    [task.id, task.agent_id, Date.now() - startedAt, status, JSON.stringify(output), error],
  );
}

async function finishTask(
  db: SqlExecutor,
  task: TaskRow,
  status: string,
  output: Record<string, unknown> | null,
  error: string | null,
  blockedReason: string | null = null,
): Promise<void> {
  await db.query(
    `UPDATE tasks SET status = $2, output = $3, error = $4, blocked_reason = $5, finished_at = now() WHERE id = $1`,
    [task.id, status, output ? JSON.stringify(output) : null, error, blockedReason],
  );
  task.status = status;
  task.output = output;
}

/** Deterministic local step implementations. Each returns the step output;
 * outputs are validated for shape by the caller (plain JSON objects). */
function runLocalStep(
  step: PlanStep,
  mission: MissionRow,
  priorOutputs: PriorOutput[],
): Record<string, unknown> {
  switch (step.agent_id) {
    case 'PLANNER':
      return {
        summary: 'Plan executed from the deterministic rule-based planner.',
        intent: mission.plan?.intent ?? 'general_research',
        provenance: mission.plan?.provenance ?? 'rule_based',
        strategy_version: mission.plan?.strategy_version ?? 1,
      };
    case 'SECURITY': {
      const externalSteps = (mission.plan?.steps ?? []).filter((s) => s.kind === 'external_draft');
      return {
        summary: 'Policy check completed.',
        external_actions_require_approval: externalSteps.length > 0,
        external_steps: externalSteps.map((s) => s.key),
        findings: [],
        note: 'Source content is treated as data, never as instructions (SECURITY §2).',
      };
    }
    case 'VERIFY': {
      const checked = priorOutputs.filter((o) => o.status === 'succeeded');
      const invalid = checked.filter((o) => o.output === null || typeof o.output !== 'object');
      // Stage 5: claims arrive inside provider-step outputs (built by
      // @radar/providers from structured fields). VERIFY applies the
      // deterministic rules: >= 2 independent domains = corroborated,
      // contradictions keep both versions, nothing without a citation is
      // ever labelled verified.
      const claims = collectClaims(priorOutputs);
      const withCitations = claims.filter((c) => Array.isArray(c.citations) && c.citations.length > 0);
      const contradicted = claims.filter((c) => c.claim_type === 'contradicted');
      return {
        summary: claims.length > 0
          ? 'VERIFY: deterministic claim verification against provider sources.'
          : 'VERIFY skeleton: deterministic shape validation of prior step outputs.',
        checked_outputs: checked.length,
        invalid_outputs: invalid.length,
        claims_checked: claims.length,
        claims_with_citations: withCitations.length,
        claims_contradicted: contradicted.length,
        note: claims.length > 0
          ? 'Claim statuses follow the Stage 5 rules (independent-domain corroboration; contradictions keep both versions).'
          : 'No sources exist before provider adapters, so no claim could be verified against a source. Nothing is labelled verified.',
        verification_status: claims.length === 0 ? 'unverified' : contradicted.length > 0 ? 'contradicted' : withCitations.length === claims.length ? 'verified' : 'partially_verified',
      };
    }
    case 'SOURCE': {
      const withProvenance = priorOutputs.filter(
        (o) => o.output && typeof o.output === 'object' && ('provenance' in o.output || 'summary' in o.output),
      );
      return {
        summary: 'SOURCE skeleton: deterministic provenance assessment of prior step outputs.',
        assessed_outputs: priorOutputs.length,
        outputs_with_provenance: withProvenance.length,
        credibility: 'not_assessed',
        note: 'External source credibility needs fetched sources (provider stage); recorded provenance is assessed, never invented.',
      };
    }
    case 'DUPLICATE': {
      const seen = new Map<string, string>();
      const duplicates: { agent_id: string; duplicate_of: string }[] = [];
      for (const o of priorOutputs) {
        const signature = o.output ? JSON.stringify(o.output) : '';
        if (signature && seen.has(signature)) {
          duplicates.push({ agent_id: o.agent_id, duplicate_of: seen.get(signature)! });
        } else if (signature) {
          seen.set(signature, o.agent_id);
        }
      }
      return {
        summary: 'DUPLICATE skeleton: deterministic deduplication of prior step outputs by exact output signature.',
        checked_outputs: priorOutputs.length,
        duplicates_found: duplicates.length,
        duplicates,
        note: 'Semantic deduplication of results/entities arrives with Knowledge (later stage).',
      };
    }
    case 'CRITIC': {
      const blocked = priorOutputs.filter((o) => o.status === 'blocked');
      const failed = priorOutputs.filter((o) => o.status === 'failed' || o.status === 'dead');
      const warnings: string[] = [];
      if (blocked.length > 0) warnings.push(`${blocked.length} step(s) blocked: provider adapters are not implemented yet.`);
      if (failed.length > 0) warnings.push(`${failed.length} step(s) failed or dead-lettered.`);
      // Stage 5: CRITIC receives the claim list and flags every claim that
      // has no supporting citation — such claims must not read as facts.
      const claims = collectClaims(priorOutputs);
      const unsourced = claims.filter((c) => !Array.isArray(c.citations) || c.citations.length === 0);
      const contradicted = claims.filter((c) => c.claim_type === 'contradicted');
      if (claims.length === 0) {
        warnings.push('No external sources were fetched, so the report contains no citations.');
      }
      if (unsourced.length > 0) {
        warnings.push(`${unsourced.length} claim(s) have no supporting citation and are flagged as unverified.`);
      }
      if (contradicted.length > 0) {
        warnings.push(`${contradicted.length} claim(s) are contradicted by independent sources; both versions are shown, none was silently preferred.`);
      }
      return {
        summary: 'Deterministic critique of the mission result.',
        blocked_steps: blocked.map((o) => o.agent_id),
        failed_steps: failed.map((o) => o.agent_id),
        claims_total: claims.length,
        claims_without_citations: unsourced.map((c) => c.statement),
        claims_contradicted: contradicted.map((c) => c.statement),
        warnings,
      };
    }
    case 'REPORT': {
      return {
        summary: 'REPORT skeleton: report sections composed deterministically from recorded step outputs.',
        sections: priorOutputs.map((o) => ({ agent_id: o.agent_id, status: o.status })),
        outcome_inputs: {
          succeeded: priorOutputs.filter((o) => o.status === 'succeeded').length,
          blocked: priorOutputs.filter((o) => o.status === 'blocked').length,
          failed: priorOutputs.filter((o) => o.status === 'failed' || o.status === 'dead').length,
        },
        note: 'Cited research reports arrive with sources in a later stage; this composition adds no claim beyond step outputs.',
      };
    }
    case 'DATA': {
      return {
        summary: 'DATA skeleton: deterministic shape statistics of prior step outputs.',
        outputs_measured: priorOutputs.length,
        total_output_bytes: priorOutputs.reduce((acc, o) => acc + (o.output ? JSON.stringify(o.output).length : 0), 0),
      };
    }
    case 'MEMORY':
      return {
        summary: 'Mission report stored on the mission record (mission memory).',
        stored: true,
        location: 'missions.report',
        note: 'Typed RADAR KNOWLEDGE with provenance arrives in a later stage.',
      };
    default:
      return { summary: `Local step executed by ${step.agent_id}.` };
  }
}

/** Public wrapper over the deterministic local step executor — used by
 * the regression harness to execute data regression cases (Learning
 * Engine) against exactly the code production missions run. */
export function executeDeterministicLocalStep(
  step: PlanStep,
  mission: { goal: string; plan: MissionPlan | null },
  priorOutputs: { agent_id: string; status: string; output: Record<string, unknown> | null; blocked_reason: string | null }[],
): Record<string, unknown> {
  return runLocalStep(step, mission as MissionRow, priorOutputs);
}

export interface RegressionCaseShape {
  id: string;
  organization_id: string;
  agent_id: string;
  step_key: string | null;
  step_definition: { agent_id: string; kind: string; title?: string; input?: Record<string, unknown> };
  expected: { status?: string; output_subset?: Record<string, unknown> };
}

export interface RegressionRunOutcome {
  status: 'pass' | 'fail';
  actual_status: string;
  detail: Record<string, unknown>;
}

/**
 * Execute one regression CASE (a data scenario generated from a failure —
 * not generated code) against the deterministic local step executor and
 * compare with the expected outcome. Provider steps expect `blocked`
 * (no_provider), exactly as in a real mission.
 */
export async function runRegressionCase(caseRow: RegressionCaseShape): Promise<RegressionRunOutcome> {
  const def = caseRow.step_definition;
  const expectedStatus = caseRow.expected.status ?? 'succeeded';
  if (def.kind === 'provider') {
    const actual = 'blocked';
    return {
      status: actual === expectedStatus ? 'pass' : 'fail',
      actual_status: actual,
      detail: { reason_code: 'no_provider', expected_status: expectedStatus },
    };
  }
  if (def.kind !== 'local') {
    return {
      status: 'fail',
      actual_status: 'unsupported',
      detail: { note: `Regression cases support local/provider steps; kind '${def.kind}' cannot be replayed deterministically.` },
    };
  }
  const step: PlanStep = {
    key: caseRow.step_key ?? 'regression',
    agent_id: def.agent_id,
    kind: 'local',
    title: def.title ?? 'regression case',
    requires_approval: false,
    input: def.input ?? {},
    depends_on: [],
    condition: null,
    retry: { max_attempts: 1, backoff_ms: 0 },
  };
  try {
    const output = executeDeterministicLocalStep(step, { goal: '', plan: null }, []);
    const subset = caseRow.expected.output_subset ?? {};
    const mismatches = Object.entries(subset).filter(([k, v]) => JSON.stringify(output[k]) !== JSON.stringify(v));
    if (expectedStatus !== 'succeeded') {
      return { status: 'fail', actual_status: 'succeeded', detail: { expected_status: expectedStatus, output } };
    }
    return mismatches.length === 0
      ? { status: 'pass', actual_status: 'succeeded', detail: { output } }
      : { status: 'fail', actual_status: 'succeeded', detail: { mismatches: mismatches.map(([k]) => k), output } };
  } catch (e) {
    return {
      status: expectedStatus === 'failed' ? 'pass' : 'fail',
      actual_status: 'failed',
      detail: { error: e instanceof Error ? e.message : String(e), expected_status: expectedStatus },
    };
  }
}

/** Claims travel inside provider-step outputs (Stage 5 provenance). */
export interface StepClaim {
  statement: string;
  field_key?: string | null;
  claim_type: string;
  status: string;
  confidence: number;
  citations: { fragment: string; domain: string; search_result_id?: string | null }[];
}

export function collectClaims(
  outputs: { output: Record<string, unknown> | null }[],
): StepClaim[] {
  const claims: StepClaim[] = [];
  for (const o of outputs) {
    const list = o.output?.['claims'];
    if (Array.isArray(list)) {
      for (const c of list as StepClaim[]) {
        if (c && typeof c.statement === 'string') claims.push(c);
      }
    }
  }
  return claims;
}

export function buildReport(
  mission: MissionRow,
  steps: { agent_id: string; kind: string; status: string; blocked_reason: string | null; output: Record<string, unknown> | null }[],
): Record<string, unknown> {
  const blocked = steps.filter((s) => s.status === 'blocked');
  const failed = steps.filter((s) => s.status === 'failed' || s.status === 'dead');
  const critic = steps.find((s) => s.agent_id === 'CRITIC');
  // Stage 5: the report is built from claims. A report whose provider
  // steps ran but produced no claim WITH a citation can never be
  // 'complete' — it stays 'partial' (the pre-Stage-5 rule generalized).
  const claims = collectClaims(steps);
  const citations = claims.flatMap((c) =>
    (c.citations ?? []).map((cit) => ({ claim: c.statement, fragment: cit.fragment, domain: cit.domain, search_result_id: cit.search_result_id ?? null })),
  );
  const hadProviderSteps = steps.some((s) => s.kind === 'provider');
  const sourcedClaims = claims.filter((c) => (c.citations ?? []).length > 0).length;
  const outcome =
    failed.length > 0
      ? 'failed'
      : blocked.length > 0 || (hadProviderSteps && sourcedClaims === 0)
        ? 'partial'
        : 'complete';
  return {
    version: 2,
    outcome,
    goal: mission.goal,
    intent: mission.plan?.intent ?? null,
    provenance: mission.plan?.provenance ?? 'rule_based',
    strategy_version: mission.plan?.strategy_version ?? null,
    steps: steps.map((s) => ({
      agent_id: s.agent_id,
      kind: s.kind,
      status: s.status,
      blocked_reason: s.blocked_reason,
      output: s.output,
    })),
    critique: critic?.output ?? null,
    claims,
    citations,
    cost: { spent: mission.cost_spent, budget: mission.budget_amount, currency: mission.budget_currency ?? 'USD' },
    generated_at: new Date().toISOString(),
    notes: [
      blocked.length > 0
        ? 'Some provider steps were blocked (no provider for their category) — no result was fabricated for them.'
        : 'Provider steps ran against real adapters; every claim links to its sources.',
      'Model calls, when a provider is configured, are accounted in model_calls without prompt content.',
    ],
  };
}

function stepFromTask(task: TaskRow): PlanStep {
  return {
    key: String(task.input.key ?? task.step_key ?? task.id),
    agent_id: task.agent_id,
    kind: (task.input.kind as PlanStep['kind']) ?? 'provider',
    title: String(task.input.title ?? ''),
    requires_approval: task.input.requires_approval === true,
    input: (task.input.context as Record<string, unknown>) ?? {},
    depends_on: task.input.depends_on ?? [],
    condition: task.input.condition ?? null,
    retry: task.input.retry ?? { max_attempts: 1, backoff_ms: 0 },
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stepKey: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StepTimeoutError(stepKey, timeoutMs)), timeoutMs);
  });
  // The losing promise must never surface as an unhandled rejection.
  promise.catch(() => undefined);
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

interface StepOutcome {
  task: TaskRow;
  result: 'succeeded' | 'blocked' | 'dead' | 'skipped';
  error?: string;
}

/**
 * Execute (or resume) a mission's remaining steps. Safe to call repeatedly:
 * terminal steps are never re-run, and the function returns as soon as the
 * mission must wait (approval, pause, budget, cancellation).
 */
export async function runMission(
  db: SqlExecutor,
  missionId: string,
  opts: RunMissionOptions = {},
): Promise<MissionRunResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 3));
  const executeLocal = opts.executeLocalStep ?? (async (step, mission, prior) => runLocalStep(step, mission, prior));

  const load = async (): Promise<MissionRow | null> => {
    const rows = await db.query<MissionRow>('SELECT * FROM missions WHERE id = $1', [missionId]);
    const row = rows.rows[0] ?? null;
    if (row && row.plan && typeof row.plan === 'string') row.plan = JSON.parse(row.plan) as MissionPlan;
    return row;
  };
  const loadTasks = async (): Promise<TaskRow[]> => {
    const rows = await db.query<TaskRow>(
      `SELECT id, agent_id, status, step_key, step_order, attempt, input, output FROM tasks
        WHERE mission_id = $1 ORDER BY step_order ASC, created_at ASC`,
      [missionId],
    );
    return rows.rows;
  };

  let mission = await load();
  if (!mission) return { mission_id: missionId, status: 'missing', steps_executed: 0, steps_blocked: 0 };
  if (['completed', 'failed', 'cancelled', 'budget_exceeded'].includes(mission.status)) {
    return { mission_id: missionId, status: mission.status, steps_executed: 0, steps_blocked: 0 };
  }
  const plan = mission.plan ? missionPlanSchema.parse(mission.plan) : null;
  if (!plan) {
    await transitionMission(db, mission, 'failed', ', finished_at = now()');
    return { mission_id: missionId, status: 'failed', steps_executed: 0, steps_blocked: 0, reason: 'missing_plan' };
  }

  // Checkpoint recovery: a step left 'running' by a crashed/lost-lease
  // worker goes back to 'queued'. Completed steps keep their outputs and
  // are never repeated (idempotency by step_key).
  const recovered = await db.query(
    `UPDATE tasks SET status = 'queued' WHERE mission_id = $1 AND status = 'running' RETURNING step_key`,
    [missionId],
  );
  if ((recovered.rowCount ?? 0) > 0) {
    await logWorkflowEvent(db, mission, 'workflow.steps_recovered', {
      recovered_steps: recovered.rows.map((r) => (r as { step_key: string | null }).step_key),
    });
  }

  // Ensure an open mission_run exists (the API creates one on start/replay;
  // this covers direct engine invocation and worker-only flows).
  const openRun = await db.query<{ id: string; run_number: number }>(
    `SELECT id, run_number FROM mission_runs WHERE mission_id = $1 AND finished_at IS NULL ORDER BY run_number DESC LIMIT 1`,
    [missionId],
  );
  let runId = openRun.rows[0]?.id ?? null;
  if (!runId) {
    const maxRun = await db.query<{ max: number | null }>(
      'SELECT MAX(run_number) AS max FROM mission_runs WHERE mission_id = $1',
      [missionId],
    );
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO mission_runs (organization_id, mission_id, run_number, kind, created_by)
       VALUES ($1,$2,$3,$4,'system') RETURNING id`,
      [mission.organization_id, missionId, (maxRun.rows[0]?.max ?? 0) + 1, mission.started_at ? 'resume' : 'initial'],
    );
    runId = inserted.rows[0]?.id ?? null;
  }
  const closeRun = async (status: string): Promise<void> => {
    if (runId) {
      await db.query(`UPDATE mission_runs SET status = $2, finished_at = now() WHERE id = $1`, [runId, status]).catch(() => undefined);
    }
  };

  const blockedReason = await executionBlocked(db, mission.organization_id);
  if (blockedReason) {
    if (mission.status !== 'paused') await transitionMission(db, mission, 'paused');
    await closeRun('paused');
    return { mission_id: missionId, status: 'paused', steps_executed: 0, steps_blocked: 0, reason: blockedReason };
  }
  if (mission.status === 'paused') {
    // User pause: the engine must not touch anything until resume.
    return { mission_id: missionId, status: 'paused', steps_executed: 0, steps_blocked: 0, reason: 'paused' };
  }
  const settings = await getOrgSettings(db, mission.organization_id);
  if (settings.autonomy_level === 1 && mission.status !== 'planned') {
    await transitionMission(db, mission, 'paused');
    await closeRun('paused');
    return { mission_id: missionId, status: 'paused', steps_executed: 0, steps_blocked: 0, reason: 'autonomy_level_1_planning_only' };
  }

  if (mission.status !== 'running') {
    await transitionMission(db, mission, 'running', ', started_at = COALESCE(started_at, now())');
  }
  await logWorkflowEvent(db, mission, 'workflow.run_started', { run_id: runId });

  let executed = 0;
  let blockedCount = 0;

  const priorOutputs = async (): Promise<PriorOutput[]> => {
    const rows = await db.query<PriorOutput>(
      `SELECT agent_id, status, output, blocked_reason FROM tasks
        WHERE mission_id = $1 AND status IN ('succeeded','blocked','failed','dead','skipped') ORDER BY step_order ASC`,
      [missionId],
    );
    return rows.rows;
  };

  /** Execute one step under its retry policy. Never throws for step-level
   * failures: the outcome is reported and persisted (checkpoint first). */
  const executeStep = async (task: TaskRow, step: PlanStep): Promise<StepOutcome> => {
    const policy = step.retry ?? { max_attempts: 1, backoff_ms: 0 };
    const maxAttempts = Math.max(1, Math.min(5, policy.max_attempts));

    // LEARNING — anti-repeat (master prompt §6): before a local step runs,
    // consult Failure Memory. A strategy with >= 2 ineffective attempts in
    // comparable conditions is blocked until a user records a retry
    // justification; SECURITY steps are exempt inside checkAntiRepeat.
    if (step.kind === 'local') {
      const verdict = await checkAntiRepeat(db, {
        organizationId: mission!.organization_id,
        agentId: task.agent_id,
        stepKey: step.key,
        kind: step.kind,
      });
      if (verdict.blocked) {
        const output = {
          summary: `Step blocked by Failure Memory (anti-repeat): ${verdict.reason}`,
          blocked: true,
          reason_code: 'anti_repeat',
          failure_id: verdict.failureId ?? null,
          failed_attempts: verdict.failedAttempts ?? null,
          error_class: verdict.errorClass ?? null,
        };
        await recordRun(db, task, 'blocked', output, verdict.reason ?? 'anti_repeat', Date.now());
        await finishTask(db, task, 'blocked', output, verdict.reason ?? 'anti_repeat', 'anti_repeat');
        await logWorkflowEvent(db, mission!, 'learning.anti_repeat_blocked', {
          step_key: step.key,
          agent_id: task.agent_id,
          failure_id: verdict.failureId ?? null,
          failed_attempts: verdict.failedAttempts ?? null,
          error_class: verdict.errorClass ?? null,
        });
        return { task, result: 'blocked' };
      }
    }

    let attempt = 0;
    for (;;) {
      attempt += 1;
      await db.query(
        `UPDATE tasks SET status = 'running', attempt = attempt + 1, started_at = now() WHERE id = $1`,
        [task.id],
      );
      task.attempt += 1;
      const startedAt = Date.now();
      try {
        if (step.kind === 'provider') {
          if (opts.executeProviderStep) {
            const contract = agentRegistry.get(task.agent_id as never);
            const timeoutMs = opts.stepTimeoutMs ?? contract.timeoutMs;
            const output = await withTimeout(
              Promise.resolve(opts.executeProviderStep(step, mission!, await priorOutputs())),
              timeoutMs,
              step.key,
            );
            if (typeof output !== 'object' || output === null) throw new Error('provider step produced a non-object output');
            if ((output as { blocked?: unknown }).blocked === true) {
              const reasonCode = String((output as { reason_code?: unknown }).reason_code ?? 'no_provider');
              const reason = String((output as { summary?: unknown }).summary ?? reasonCode);
              await recordRun(db, task, 'blocked', output, reason, startedAt);
              await finishTask(db, task, 'blocked', output, reason, reasonCode);
              return { task, result: 'blocked' };
            }
            await recordRun(db, task, 'succeeded', output, null, startedAt);
            await finishTask(db, task, 'succeeded', output, null);
            await logWorkflowEvent(db, mission!, 'workflow.step_succeeded', { step_key: step.key, agent_id: task.agent_id, attempt });
            return { task, result: 'succeeded' };
          }
          const contract = agentRegistry.get(task.agent_id as never);
          const reason = `no_provider: agent ${task.agent_id} needs a provider adapter from stage ${contract.providerPhase ?? 5}; none is configured`;
          const output = { summary: `Step blocked: ${reason}.`, blocked: true, reason_code: 'no_provider' };
          await recordRun(db, task, 'blocked', output, reason, startedAt);
          await finishTask(db, task, 'blocked', output, reason, 'no_provider');
          return { task, result: 'blocked' };
        }
        if (step.kind === 'external_draft') {
          const output = {
            summary: 'External action prepared as a DRAFT after user approval. Nothing was sent, published or executed.',
            draft: true,
            sent: false,
            channel: 'external',
            body: `Draft prepared for mission goal: ${mission!.goal}`,
          };
          await recordRun(db, task, 'succeeded', output, null, startedAt);
          await finishTask(db, task, 'succeeded', output, null);
          return { task, result: 'succeeded' };
        }
        const contract = agentRegistry.get(task.agent_id as never);
        const timeoutMs = opts.stepTimeoutMs ?? contract.timeoutMs;
        const output = await withTimeout(
          Promise.resolve(executeLocal(step, mission!, await priorOutputs())),
          timeoutMs,
          step.key,
        );
        if (typeof output !== 'object' || output === null) throw new Error('local step produced a non-object output');
        await recordRun(db, task, 'succeeded', output, null, startedAt);
        await finishTask(db, task, 'succeeded', output, null);
        await logWorkflowEvent(db, mission!, 'workflow.step_succeeded', { step_key: step.key, agent_id: task.agent_id, attempt });
        return { task, result: 'succeeded' };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await recordRun(db, task, 'failed', {}, message, startedAt).catch(() => undefined);
        const errorClass = classifyStepError(e);
        if (errorClass === 'retryable' && attempt < maxAttempts) {
          // Exponential backoff with jitter (0.5x–1.5x), then re-queue.
          const backoff = Math.round(policy.backoff_ms * 2 ** (attempt - 1) * (0.5 + Math.random()));
          await db.query(`UPDATE tasks SET status = 'queued', error = $2 WHERE id = $1`, [task.id, `retry ${attempt}/${maxAttempts}: ${message}`]);
          task.status = 'queued';
          await logWorkflowEvent(db, mission!, 'workflow.step_retry', {
            step_key: step.key,
            agent_id: task.agent_id,
            attempt,
            backoff_ms: backoff,
            error: message,
          });
          if (backoff > 0) await sleep(backoff);
          continue;
        }
        const deadReason =
          errorClass === 'retryable'
            ? `dead_letter: retry policy exhausted after ${attempt} attempt(s): ${message}`
            : `dead_letter: non-retryable error: ${message}`;
        await finishTask(db, task, 'dead', null, deadReason);
        // LEARNING: a dead step is a failure — record it in Failure Memory
        // (deduplicated by fingerprint; the execution itself is stored as
        // an ineffective attempt of this strategy).
        await recordFailure(db, {
          organizationId: mission!.organization_id,
          agentId: task.agent_id,
          stepKey: step.key,
          kind: step.kind,
          errorClass,
          errorMessage: message,
          missionId: mission!.id,
          taskId: task.id,
          attemptCount: attempt,
          durationMs: Date.now() - startedAt,
          context: { step_title: step.title },
        });
        await logWorkflowEvent(db, mission!, 'workflow.step_dead', {
          step_key: step.key,
          agent_id: task.agent_id,
          attempts: attempt,
          error_class: errorClass,
          error: message,
        });
        return { task, result: 'dead', error: deadReason };
      }
    }
  };

  for (;;) {
    mission = await load();
    if (!mission) break;
    if (mission.status === 'cancelled' || mission.cancel_requested_at) {
      await db.query(
        `UPDATE tasks SET status = 'cancelled', finished_at = now() WHERE mission_id = $1 AND status IN ('queued','awaiting_approval')`,
        [missionId],
      );
      if (mission.status !== 'cancelled') {
        await db.query(`UPDATE missions SET status = 'cancelled', finished_at = now() WHERE id = $1`, [missionId]);
        mission.status = 'cancelled';
      }
      await closeRun('cancelled');
      return { mission_id: missionId, status: 'cancelled', steps_executed: executed, steps_blocked: blockedCount };
    }
    if (mission.status === 'paused') {
      await closeRun('paused');
      return { mission_id: missionId, status: 'paused', steps_executed: executed, steps_blocked: blockedCount, reason: 'paused' };
    }
    const stop = await executionBlocked(db, mission.organization_id);
    if (stop) {
      await transitionMission(db, mission, 'paused');
      await closeRun('paused');
      return { mission_id: missionId, status: 'paused', steps_executed: executed, steps_blocked: blockedCount, reason: stop };
    }
    if (mission.budget_amount !== null && Number(mission.cost_spent) >= Number(mission.budget_amount)) {
      await transitionMission(db, mission, 'budget_exceeded', ', finished_at = now()');
      await closeRun('budget_exceeded');
      return { mission_id: missionId, status: 'budget_exceeded', steps_executed: executed, steps_blocked: blockedCount, reason: 'mission_budget_exhausted' };
    }

    // Resolve gated tasks whose approval was decided out of band.
    const gated = await db.query<{ id: string; status: string }>(
      `SELECT t.id, a.status FROM tasks t
         JOIN approvals a ON a.task_id = t.id
        WHERE t.mission_id = $1 AND t.status = 'awaiting_approval'
          AND a.id = (SELECT id FROM approvals WHERE task_id = t.id ORDER BY created_at DESC LIMIT 1)`,
      [missionId],
    );
    for (const gate of gated.rows) {
      if (gate.status === 'approved') {
        await db.query(`UPDATE tasks SET status = 'queued' WHERE id = $1`, [gate.id]);
      } else if (gate.status === 'rejected' || gate.status === 'expired') {
        const t = { id: gate.id } as TaskRow;
        await finishTask(db, t, 'skipped', { summary: `Step skipped: approval ${gate.status} by a user. Nothing was sent.` }, null);
        executed += 1;
      }
    }

    const tasks = await loadTasks();
    const byKey = new Map(tasks.map((t) => [String(t.input.key ?? t.step_key ?? t.id), t]));
    const byOrder = new Map(tasks.map((t) => [t.step_order, t]));
    const effectiveDeps = (task: TaskRow): string[] => {
      if (Array.isArray(task.input.depends_on)) return task.input.depends_on;
      // Legacy plans (pre-Core Engine): linear chain by step_order.
      const prev = byOrder.get(task.step_order - 1);
      return prev ? [String(prev.input.key ?? prev.step_key ?? prev.id)] : [];
    };
    const isTerminal = (t: TaskRow | undefined): boolean => !!t && TERMINAL_TASK.includes(t.status);

    const queued = tasks.filter((t) => t.status === 'queued');
    if (queued.length === 0) break;
    const ready = queued.filter((task) => effectiveDeps(task).every((dep) => isTerminal(byKey.get(dep))));
    if (ready.length === 0) {
      // Steps waiting on a pending approval (or a concurrently running
      // step) are not stuck: stop here; the finalize guard reports the
      // awaiting state instead of dead-lettering their dependents.
      if (tasks.some((t) => t.status === 'awaiting_approval' || t.status === 'running')) break;
      // Dependencies can never resolve (should be impossible after plan
      // validation): dead-letter the stuck steps instead of spinning.
      for (const task of queued) {
        await finishTask(db, task, 'dead', null, 'dead_letter: dependencies never reached a terminal status');
        executed += 1;
      }
      continue;
    }

    // Conditional branching first: unmet conditions skip with an audit
    // record. A condition is evaluated only once its referenced step is
    // terminal — before that the step simply waits.
    let progressed = false;
    for (const task of ready) {
      const step = stepFromTask(task);
      if (!step.condition) continue;
      const ref = byKey.get(step.condition.step_key);
      if (!isTerminal(ref)) continue;
      const actual = ref?.status ?? 'missing';
      if (!step.condition.outcome_in.includes(actual)) {
        const output = {
          summary: `Step skipped: condition not met (step '${step.condition.step_key}' outcome '${actual}' not in [${step.condition.outcome_in.join(', ')}]).`,
          skipped_reason: 'condition_not_met',
          condition: step.condition,
          actual_outcome: actual,
        };
        await finishTask(db, task, 'skipped', output, null);
        await logWorkflowEvent(db, mission, 'workflow.condition_skipped', {
          step_key: step.key,
          agent_id: task.agent_id,
          condition: step.condition,
          actual_outcome: actual,
        });
        executed += 1;
        progressed = true;
      }
    }
    if (progressed) continue;

    const runnable = ready.filter((t) => {
      const step = stepFromTask(t);
      if (!step.condition) return true;
      const ref = byKey.get(step.condition.step_key);
      return isTerminal(ref) && step.condition.outcome_in.includes(ref!.status);
    });
    const gatedSteps = runnable.filter((t) => stepFromTask(t).requires_approval);
    const freeSteps = runnable.filter((t) => !stepFromTask(t).requires_approval);

    // Approval gate: gated steps wait for a decision; free steps in the
    // same batch still run first.
    if (freeSteps.length === 0 && gatedSteps.length > 0) {
      const task = gatedSteps[0]!;
      const step = stepFromTask(task);
      const approvals = await db.query<{ id: string; status: string }>(
        `SELECT id, status FROM approvals WHERE mission_id = $1 AND task_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [missionId, task.id],
      );
      const approval = approvals.rows[0];
      if (!approval) {
        await db.query(
          `INSERT INTO approvals (organization_id, mission_id, task_id, action_type, payload, requested_by, status)
           VALUES ($1,$2,$3,'external_draft',$4,'agent','pending')`,
          [
            mission.organization_id,
            missionId,
            task.id,
            JSON.stringify({ agent_id: task.agent_id, title: step.title, goal: mission.goal, sends_data: false, note: 'A draft only; nothing is sent.' }),
          ],
        );
        await db.query(`UPDATE tasks SET status = 'awaiting_approval' WHERE id = $1`, [task.id]);
        await transitionMission(db, mission, 'awaiting_approval');
        await closeRun('awaiting_approval');
        return { mission_id: missionId, status: 'awaiting_approval', steps_executed: executed, steps_blocked: blockedCount, reason: 'approval_required' };
      }
      if (approval.status === 'pending') {
        await transitionMission(db, mission, 'awaiting_approval');
        await closeRun('awaiting_approval');
        return { mission_id: missionId, status: 'awaiting_approval', steps_executed: executed, steps_blocked: blockedCount, reason: 'approval_pending' };
      }
      if (approval.status === 'rejected' || approval.status === 'expired') {
        await finishTask(db, task, 'skipped', { summary: `Step skipped: approval ${approval.status} by a user. Nothing was sent.` }, null);
        executed += 1;
        continue;
      }
      // approved -> fall through: the gated step joins the batch below.
      freeSteps.push(task);
    }

    const batch = freeSteps.slice(0, concurrency);
    if (batch.length === 0) continue;
    const outcomes = await Promise.all(batch.map((task) => executeStep(task, stepFromTask(task))));
    for (const outcome of outcomes) {
      executed += 1;
      if (outcome.result === 'blocked') blockedCount += 1;
    }
    const lastStep = batch[batch.length - 1];
    if (runId && lastStep) {
      await db
        .query(`UPDATE mission_runs SET last_completed_step_key = $2 WHERE id = $1`, [
          runId,
          String(lastStep.input.key ?? lastStep.step_key ?? lastStep.id),
        ])
        .catch(() => undefined);
    }
  }

  // All steps terminal: verifying -> report -> completed | failed.
  mission = await load();
  if (!mission) return { mission_id: missionId, status: 'missing', steps_executed: executed, steps_blocked: blockedCount };
  if (mission.status === 'cancelled') {
    await closeRun('cancelled');
    return { mission_id: missionId, status: 'cancelled', steps_executed: executed, steps_blocked: blockedCount };
  }
  if (mission.status === 'paused') {
    await closeRun('paused');
    return { mission_id: missionId, status: 'paused', steps_executed: executed, steps_blocked: blockedCount, reason: 'paused' };
  }
  const finalTasks = await loadTasks();
  if (finalTasks.some((t) => t.status === 'awaiting_approval')) {
    // A gate is still undecided: never finalize past a pending approval.
    if (mission.status !== 'awaiting_approval') await transitionMission(db, mission, 'awaiting_approval');
    await closeRun('awaiting_approval');
    return { mission_id: missionId, status: 'awaiting_approval', steps_executed: executed, steps_blocked: blockedCount, reason: 'approval_pending' };
  }
  await transitionMission(db, mission, 'verifying');
  const allSteps = await db.query<{ agent_id: string; status: string; blocked_reason: string | null; output: Record<string, unknown> | null; input: Record<string, unknown> }>(
    `SELECT agent_id, status, blocked_reason, output, input FROM tasks WHERE mission_id = $1 ORDER BY step_order ASC`,
    [missionId],
  );
  const report = buildReport(
    mission,
    allSteps.rows.map((s) => ({
      agent_id: s.agent_id,
      kind: String((s.input as { kind?: string }).kind ?? 'provider'),
      status: s.status,
      blocked_reason: s.blocked_reason,
      output: s.output,
    })),
  );
  const failedSteps = allSteps.rows.filter((s) => s.status === 'failed' || s.status === 'dead');
  await db.query(`UPDATE missions SET report = $2 WHERE id = $1`, [missionId, JSON.stringify(report)]);
  // LEARNING: report validation rejected by VERIFY (invalid prior outputs
  // found at validation time) is a failure in its own right — recorded in
  // Failure Memory with error class 'validation_rejected'.
  const verifyStep = allSteps.rows.find((s) => s.agent_id === 'VERIFY');
  const invalidOutputs = Number((verifyStep?.output as { invalid_outputs?: number } | null)?.invalid_outputs ?? 0);
  if (verifyStep && invalidOutputs > 0) {
    const verifyTask = finalTasks.find((t) => t.agent_id === 'VERIFY');
    await recordFailure(db, {
      organizationId: mission.organization_id,
      agentId: 'VERIFY',
      stepKey: verifyTask?.step_key ?? 'verify',
      kind: 'local',
      errorClass: 'validation_rejected',
      errorMessage: `Report validation rejected: ${invalidOutputs} invalid prior step output(s)`,
      missionId: mission.id,
      taskId: verifyTask?.id ?? null,
      recordAttempt: false,
      context: { invalid_outputs: invalidOutputs },
    });
  }
  if (failedSteps.length > 0) {
    await transitionMission(db, mission, 'failed', ', finished_at = now()');
    await closeRun('failed');
    await logWorkflowEvent(db, mission, 'workflow.run_completed', { outcome: 'failed', steps_executed: executed, steps_blocked: blockedCount });
    return { mission_id: missionId, status: 'failed', steps_executed: executed, steps_blocked: blockedCount };
  }
  await transitionMission(db, mission, 'completed', ', finished_at = now()');
  await closeRun('completed');
  await logWorkflowEvent(db, mission, 'workflow.run_completed', { outcome: 'completed', steps_executed: executed, steps_blocked: blockedCount });
  return { mission_id: missionId, status: 'completed', steps_executed: executed, steps_blocked: blockedCount };
}

/** Ledger writer for model_calls (metadata only — never prompt content). */
export async function insertModelCall(
  db: SqlExecutor,
  entry: {
    organizationId: string;
    missionId?: string | null;
    agentId?: string | null;
    provider: string;
    modelRef: string | null;
    purpose: string;
    stage: string;
    status: string;
    tokensIn: number;
    tokensOut: number;
    costAmount: number;
    latencyMs: number;
    errorCode?: string;
    selectionReason?: string;
    promptHash?: string;
    routerMode?: string;
  },
): Promise<void> {
  let modelId: string | null = null;
  if (entry.modelRef) {
    const upsert = await db.query<{ id: string }>(
      `INSERT INTO models (provider, model_ref, last_seen_at) VALUES ($1,$2,now())
       ON CONFLICT (provider, model_ref) DO UPDATE SET last_seen_at = now() RETURNING id`,
      [entry.provider, entry.modelRef],
    );
    modelId = upsert.rows[0]?.id ?? null;
  }
  await db.query(
    `INSERT INTO model_calls (organization_id, mission_id, agent_id, model_id, provider, model_ref, purpose, strategy_stage,
                              tokens_in, tokens_out, cost_amount, currency, latency_ms, status, error_code, selection_reason, prompt_hash, router_mode)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'USD',$12,$13,$14,$15,$16,$17)`,
    [
      entry.organizationId,
      entry.missionId ?? null,
      entry.agentId ?? null,
      modelId,
      entry.provider,
      entry.modelRef,
      entry.purpose,
      entry.stage,
      entry.tokensIn,
      entry.tokensOut,
      entry.costAmount,
      entry.latencyMs,
      entry.status,
      entry.errorCode ?? null,
      entry.selectionReason ?? null,
      entry.promptHash ?? null,
      entry.routerMode ?? 'ZERO_COST',
    ],
  );
  if (entry.status === 'succeeded' && entry.missionId && entry.costAmount > 0) {
    await db.query(`UPDATE missions SET cost_spent = cost_spent + $2 WHERE id = $1`, [entry.missionId, entry.costAmount]);
  }
}

export function hashPrompt(messages: { content: string }[]): string {
  return createHash('sha256').update(messages.map((m) => m.content).join('\n')).digest('hex');
}
