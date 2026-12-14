import { createHash } from 'node:crypto';
import { agentRegistry } from './contracts.js';
import { missionPlanSchema, type MissionPlan, type PlanStep } from './planner.js';

/**
 * NEXUS mission execution engine (ARCHITECTURE §5). Runs on the worker's
 * PostgreSQL job queue ('mission.run' jobs) and is deliberately honest:
 *  - 'local' steps run deterministic code (PLANNER/SECURITY/VERIFY/CRITIC/
 *    MEMORY skeletons) and record an agent_run;
 *  - 'provider' steps (SEARCH/WEB/BUSINESS/... — adapters arrive in
 *    Phase 4+) end `blocked` with reason `no_provider`; nothing is faked;
 *  - 'external_draft' steps run only after a human approval and produce a
 *    draft marked sent:false — Phase 3 sends nothing anywhere;
 *  - between steps the engine re-checks cancellation, the organization
 *    kill switch / autonomy level and the mission budget.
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
}

export async function getOrgSettings(db: SqlExecutor, organizationId: string): Promise<OrgSettings> {
  const rows = await db.query<OrgSettings>(
    'SELECT autonomy_level, kill_switch FROM organization_settings WHERE organization_id = $1',
    [organizationId],
  );
  return rows.rows[0] ?? { autonomy_level: 2, kill_switch: false };
}

export async function executionBlocked(db: SqlExecutor, organizationId: string): Promise<string | null> {
  const settings = await getOrgSettings(db, organizationId);
  if (settings.kill_switch) return 'kill_switch';
  if (settings.autonomy_level <= 0) return 'autonomy_level_0';
  return null;
}

interface MissionRow {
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
}

interface TaskRow {
  id: string;
  agent_id: string;
  status: string;
  input: Record<string, unknown> & { kind?: string; key?: string; title?: string; requires_approval?: boolean };
  output: Record<string, unknown> | null;
}

export interface MissionRunResult {
  mission_id: string;
  status: string;
  steps_executed: number;
  steps_blocked: number;
  reason?: string;
}

async function setMissionStatus(db: SqlExecutor, missionId: string, status: string, extra = ''): Promise<void> {
  await db.query(`UPDATE missions SET status = $2 ${extra} WHERE id = $1`, [missionId, status]);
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
}

/** Deterministic local step implementations. Each returns the step output;
 * outputs are validated for shape by the caller (plain JSON objects). */
function runLocalStep(
  step: PlanStep,
  mission: MissionRow,
  priorOutputs: { agent_id: string; status: string; output: Record<string, unknown> | null; blocked_reason: string | null }[],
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
      return {
        summary: 'VERIFY skeleton: deterministic shape validation of prior step outputs.',
        checked_outputs: checked.length,
        invalid_outputs: invalid.length,
        claims_checked: 0,
        note: 'No sources exist before Phase 4 providers, so no claim could be verified against a source. Nothing is labelled verified.',
        verification_status: 'unverified',
      };
    }
    case 'CRITIC': {
      const blocked = priorOutputs.filter((o) => o.status === 'blocked');
      const failed = priorOutputs.filter((o) => o.status === 'failed');
      const warnings: string[] = [];
      if (blocked.length > 0) warnings.push(`${blocked.length} step(s) blocked: provider adapters are not implemented yet (Phase 4+).`);
      if (failed.length > 0) warnings.push(`${failed.length} step(s) failed.`);
      warnings.push('No external sources were fetched in Phase 3, so the report contains no citations.');
      return {
        summary: 'Deterministic critique of the mission result.',
        blocked_steps: blocked.map((o) => o.agent_id),
        failed_steps: failed.map((o) => o.agent_id),
        warnings,
      };
    }
    case 'MEMORY':
      return {
        summary: 'Mission report stored on the mission record (mission memory).',
        stored: true,
        location: 'missions.report',
        note: 'Typed RADAR KNOWLEDGE with provenance arrives in Phase 5.',
      };
    default:
      return { summary: `Local step executed by ${step.agent_id}.` };
  }
}

export function buildReport(
  mission: MissionRow,
  steps: { agent_id: string; kind: string; status: string; blocked_reason: string | null; output: Record<string, unknown> | null }[],
): Record<string, unknown> {
  const blocked = steps.filter((s) => s.status === 'blocked');
  const failed = steps.filter((s) => s.status === 'failed');
  const critic = steps.find((s) => s.agent_id === 'CRITIC');
  return {
    version: 1,
    outcome: failed.length > 0 ? 'failed' : blocked.length > 0 ? 'partial' : 'complete',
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
    citations: [],
    cost: { spent: mission.cost_spent, budget: mission.budget_amount, currency: mission.budget_currency ?? 'USD' },
    generated_at: new Date().toISOString(),
    notes: [
      'Phase 3: provider-dependent steps are blocked (no_provider) — no external data was fetched and no result was fabricated.',
      'Model calls, when a provider is configured, are accounted in model_calls without prompt content.',
    ],
  };
}

/**
 * Execute (or resume) a mission's remaining steps. Safe to call repeatedly:
 * terminal steps are never re-run, and the function returns as soon as the
 * mission must wait (approval, pause, budget, cancellation).
 */
export async function runMission(db: SqlExecutor, missionId: string): Promise<MissionRunResult> {
  const load = async (): Promise<MissionRow | null> => {
    const rows = await db.query<MissionRow>('SELECT * FROM missions WHERE id = $1', [missionId]);
    const row = rows.rows[0] ?? null;
    if (row && row.plan && typeof row.plan === 'string') row.plan = JSON.parse(row.plan) as MissionPlan;
    return row;
  };

  let mission = await load();
  if (!mission) return { mission_id: missionId, status: 'missing', steps_executed: 0, steps_blocked: 0 };
  if (['completed', 'failed', 'cancelled', 'budget_exceeded'].includes(mission.status)) {
    return { mission_id: missionId, status: mission.status, steps_executed: 0, steps_blocked: 0 };
  }
  const plan = mission.plan ? missionPlanSchema.parse(mission.plan) : null;
  if (!plan) {
    await setMissionStatus(db, missionId, 'failed', ", finished_at = now()");
    return { mission_id: missionId, status: 'failed', steps_executed: 0, steps_blocked: 0, reason: 'missing_plan' };
  }

  const blockedReason = await executionBlocked(db, mission.organization_id);
  if (blockedReason) {
    await setMissionStatus(db, missionId, 'paused');
    return { mission_id: missionId, status: 'paused', steps_executed: 0, steps_blocked: 0, reason: blockedReason };
  }
  const settings = await getOrgSettings(db, mission.organization_id);
  if (settings.autonomy_level === 1 && mission.status !== 'planned') {
    await setMissionStatus(db, missionId, 'paused');
    return { mission_id: missionId, status: 'paused', steps_executed: 0, steps_blocked: 0, reason: 'autonomy_level_1_planning_only' };
  }

  if (mission.status !== 'running') await setMissionStatus(db, missionId, 'running', ", started_at = COALESCE(started_at, now())");

  let executed = 0;
  let blockedCount = 0;

  for (;;) {
    mission = await load();
    if (!mission) break;
    if (mission.status === 'cancelled' || mission.cancel_requested_at) {
      await db.query(
        `UPDATE tasks SET status = 'cancelled', finished_at = now() WHERE mission_id = $1 AND status IN ('queued','awaiting_approval')`,
        [missionId],
      );
      if (mission.status !== 'cancelled') await setMissionStatus(db, missionId, 'cancelled', ', finished_at = now()');
      return { mission_id: missionId, status: 'cancelled', steps_executed: executed, steps_blocked: blockedCount };
    }
    const stop = await executionBlocked(db, mission.organization_id);
    if (stop) {
      await setMissionStatus(db, missionId, 'paused');
      return { mission_id: missionId, status: 'paused', steps_executed: executed, steps_blocked: blockedCount, reason: stop };
    }
    if (mission.budget_amount !== null && Number(mission.cost_spent) >= Number(mission.budget_amount)) {
      await setMissionStatus(db, missionId, 'budget_exceeded', ', finished_at = now()');
      return { mission_id: missionId, status: 'budget_exceeded', steps_executed: executed, steps_blocked: blockedCount, reason: 'mission_budget_exhausted' };
    }

    // Resolve gated tasks whose approval was decided out of band: an
    // approved gate re-queues, a rejected/expired gate skips the step.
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

    const taskRows = await db.query<TaskRow>(
      `SELECT id, agent_id, status, input, output FROM tasks
        WHERE mission_id = $1 AND status = 'queued' ORDER BY step_order ASC, created_at ASC LIMIT 1`,
      [missionId],
    );
    const task = taskRows.rows[0];
    if (!task) break; // nothing left to run

    const step: PlanStep = {
      key: String(task.input.key ?? task.id),
      agent_id: task.agent_id,
      kind: (task.input.kind as PlanStep['kind']) ?? 'provider',
      title: String(task.input.title ?? ''),
      requires_approval: task.input.requires_approval === true,
      input: (task.input.context as Record<string, unknown>) ?? {},
    };

    // Approval gate: a step that requires approval never runs without an
    // approved approval record. The mission waits in awaiting_approval.
    if (step.requires_approval) {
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
            JSON.stringify({ agent_id: task.agent_id, title: step.title, goal: mission.goal, sends_data: false, note: 'Phase 3 prepares a draft only; nothing is sent.' }),
          ],
        );
        await db.query(`UPDATE tasks SET status = 'awaiting_approval' WHERE id = $1`, [task.id]);
        await setMissionStatus(db, missionId, 'awaiting_approval');
        return { mission_id: missionId, status: 'awaiting_approval', steps_executed: executed, steps_blocked: blockedCount, reason: 'approval_required' };
      }
      if (approval.status === 'pending') {
        await setMissionStatus(db, missionId, 'awaiting_approval');
        return { mission_id: missionId, status: 'awaiting_approval', steps_executed: executed, steps_blocked: blockedCount, reason: 'approval_pending' };
      }
      if (approval.status === 'rejected' || approval.status === 'expired') {
        await finishTask(db, task, 'skipped', { summary: `Step skipped: approval ${approval.status} by a user. Nothing was sent.` }, null);
        executed += 1;
        continue;
      }
      // approved -> fall through and execute the draft step
    }

    await db.query(`UPDATE tasks SET status = 'running', attempt = attempt + 1, started_at = now() WHERE id = $1`, [task.id]);
    const startedAt = Date.now();
    try {
      if (step.kind === 'provider') {
        const contract = agentRegistry.get(task.agent_id as never);
        const reason = `no_provider: agent ${task.agent_id} needs a provider adapter from Phase ${contract.providerPhase ?? 4}; none is configured in Phase 3`;
        const output = { summary: `Step blocked: ${reason}.`, blocked: true, reason_code: 'no_provider' };
        await recordRun(db, task, 'blocked', output, reason, startedAt);
        await finishTask(db, task, 'blocked', output, reason, 'no_provider');
        blockedCount += 1;
      } else if (step.kind === 'external_draft') {
        const output = {
          summary: 'External action prepared as a DRAFT after user approval. Nothing was sent, published or executed.',
          draft: true,
          sent: false,
          channel: 'external',
          body: `Draft prepared for mission goal: ${mission.goal}`,
        };
        await recordRun(db, task, 'succeeded', output, null, startedAt);
        await finishTask(db, task, 'succeeded', output, null);
      } else {
        const prior = await db.query<{ agent_id: string; status: string; output: Record<string, unknown> | null; blocked_reason: string | null }>(
          `SELECT agent_id, status, output, blocked_reason FROM tasks WHERE mission_id = $1 AND status IN ('succeeded','blocked','failed','skipped') ORDER BY step_order ASC`,
          [missionId],
        );
        const output = runLocalStep(step, mission, prior.rows);
        const validated = typeof output === 'object' && output !== null;
        if (!validated) throw new Error('local step produced a non-object output');
        await recordRun(db, task, 'succeeded', output, null, startedAt);
        await finishTask(db, task, 'succeeded', output, null);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await recordRun(db, task, 'failed', {}, message, startedAt).catch(() => undefined);
      await finishTask(db, task, 'failed', null, message);
      await setMissionStatus(db, missionId, 'failed', ', finished_at = now()');
      return { mission_id: missionId, status: 'failed', steps_executed: executed, steps_blocked: blockedCount, reason: message };
    }
    executed += 1;
  }

  // All steps terminal: validating -> report -> completed.
  mission = await load();
  if (!mission) return { mission_id: missionId, status: 'missing', steps_executed: executed, steps_blocked: blockedCount };
  if (mission.status === 'cancelled') {
    return { mission_id: missionId, status: 'cancelled', steps_executed: executed, steps_blocked: blockedCount };
  }
  await setMissionStatus(db, missionId, 'verifying');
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
  const failedSteps = allSteps.rows.filter((s) => s.status === 'failed');
  await db.query(`UPDATE missions SET report = $2 WHERE id = $1`, [missionId, JSON.stringify(report)]);
  if (failedSteps.length > 0) {
    await setMissionStatus(db, missionId, 'failed', ', finished_at = now()');
    return { mission_id: missionId, status: 'failed', steps_executed: executed, steps_blocked: blockedCount };
  }
  await setMissionStatus(db, missionId, 'completed', ', finished_at = now()');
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
                              tokens_in, tokens_out, cost_amount, currency, latency_ms, status, error_code, selection_reason, prompt_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'USD',$12,$13,$14,$15,$16)`,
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
    ],
  );
  if (entry.status === 'succeeded' && entry.missionId && entry.costAmount > 0) {
    await db.query(`UPDATE missions SET cost_spent = cost_spent + $2 WHERE id = $1`, [entry.missionId, entry.costAmount]);
  }
}

export function hashPrompt(messages: { content: string }[]): string {
  return createHash('sha256').update(messages.map((m) => m.content).join('\n')).digest('hex');
}
