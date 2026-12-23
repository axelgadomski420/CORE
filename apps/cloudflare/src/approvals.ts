import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, nowIso } from './db.js';
import { emitCoreEvent, executeToolCallNow, loadIntegration, type CoreToolCallRow } from './core.js';
import { decideApproval, loadMission, loadSteps, rejectPlannedMission } from './missions.js';
import { executeNumberOrder, rejectNumberOrder } from './numbers.js';
import { DEPLOY_EXECUTION_MODE, discardCloudflareWorkerDeploy, markCloudflareDeployApproved } from './cloudflare-deploy.js';
import { startPlannedMission } from './strategies.js';
import { selectExecutor } from './executor.js';
import type { Env } from './providers.js';

/**
 * CF-9 / CORE PWA — the unified pending-approvals surface
 * (owner's CORE PWA master prompt §5: a queue of actions waiting
 * for confirmation, with Zatwierdź / Odrzuć).
 *
 * Two kinds of pending actions, ONE list:
 *  1. integration_call — rows in pending_approvals, created by
 *     invokeIntegration when the integration was registered with
 *     requires_approval = 1 (migration 0013). The tool call parks in
 *     'awaiting_approval'; resolving is the ONLY way it can move.
 *  2. mission_step — read-through from mission_steps in
 *     'waiting_approval' (the CF-2 gate). These are NOT duplicated
 *     into pending_approvals: the mission engine owns them, and
 *     resolving delegates to decideApproval, so the CF-7 GUARDIAN
 *     verdict and the one-time PCAFE execution token apply exactly
 *     as on the mission route.
 *
 * Rejection NEVER executes: a rejected integration call settles as
 * 'blocked' (approval_rejected) and a rejected mission step ends
 * the mission through the engine's existing rejection path.
 */

export interface PendingApprovalDto {
  id: string;
  kind: 'integration_call' | 'mission_step' | 'number_order' | 'mission_plan' | 'cloudflare_deploy';
  title: string;
  detail: Record<string, unknown>;
  status: string;
  created_at: string;
  integration_id?: string;
  tool_call_id?: string;
  order_id?: string;
  mission_id?: string;
  step_id?: string;
  step_key?: string;
}

interface PendingApprovalRow {
  id: string;
  organization_id: string;
  kind: string;
  title: string;
  detail_json: string;
  integration_id: string | null;
  tool_call_id: string | null;
  status: string;
  decision: string | null;
  decided_at: string | null;
  decided_by_key_id: string | null;
  execution_json: string | null;
  created_at: string;
  updated_at: string;
}

export function pendingApprovalDto(r: PendingApprovalRow): Record<string, unknown> {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    detail: JSON.parse(r.detail_json) as Record<string, unknown>,
    status: r.status,
    decision: r.decision,
    decided_at: r.decided_at,
    execution: r.execution_json ? (JSON.parse(r.execution_json) as unknown) : null,
    integration_id: r.integration_id,
    tool_call_id: r.tool_call_id,
    created_at: r.created_at,
  };
}

/** The unified pending list for one organization: stored
 * integration approvals (status 'pending') + mission steps parked
 * in waiting_approval, newest first. */
export async function listPendingApprovals(db: D1Database, organizationId: string): Promise<PendingApprovalDto[]> {
  const items: PendingApprovalDto[] = [];
  const { results: rows } = await db
    .prepare("SELECT * FROM pending_approvals WHERE organization_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 100")
    .bind(organizationId)
    .all<PendingApprovalRow>();
  for (const row of rows) {
    const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
    items.push({
      id: row.id,
      kind: row.kind === 'number_order' ? 'number_order' : row.kind === 'mission_plan' ? 'mission_plan' : row.kind === 'cloudflare_deploy' ? 'cloudflare_deploy' : 'integration_call',
      title: row.title,
      detail,
      status: row.status,
      created_at: row.created_at,
      integration_id: row.integration_id ?? undefined,
      tool_call_id: row.tool_call_id ?? undefined,
      order_id: typeof detail['order_id'] === 'string' ? detail['order_id'] : undefined,
      mission_id: typeof detail['mission_id'] === 'string' ? detail['mission_id'] : undefined,
    });
  }
  const { results: steps } = await db
    .prepare(
      `SELECT s.id, s.mission_id, s.step_key, s.kind AS step_kind, s.title, s.created_at, m.title AS mission_title, m.goal AS mission_goal
         FROM mission_steps s JOIN missions m ON m.id = s.mission_id
        WHERE s.organization_id = ? AND s.status = 'waiting_approval' AND s.decision IS NULL
        ORDER BY s.created_at DESC LIMIT 100`,
    )
    .bind(organizationId)
    .all<{ id: string; mission_id: string; step_key: string; step_kind: string; title: string; created_at: string; mission_title: string; mission_goal: string }>();
  for (const step of steps) {
    items.push({
      id: step.id,
      kind: 'mission_step',
      title: `Krok misji "${step.title}" czeka na zatwierdzenie`,
      detail: { mission_title: step.mission_title, mission_goal: step.mission_goal, step_kind: step.step_kind, step_key: step.step_key },
      status: 'pending',
      created_at: step.created_at,
      mission_id: step.mission_id,
      step_id: step.id,
      step_key: step.step_key,
    });
  }
  items.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return items;
}

async function settleToolCallBlocked(db: D1Database, toolCallId: string, errorCode: string): Promise<void> {
  await db
    .prepare("UPDATE core_tool_calls SET status = 'blocked', error_code = ?, updated_at = ? WHERE id = ?")
    .bind(errorCode, nowIso(), toolCallId)
    .run();
}

/** Resolve one pending approval. `id` is either a pending_approvals
 * row id (integration_call) or a mission step id (mission_step) —
 * the caller learns the kind from the list; the resolver verifies
 * it against the database either way. Mission resolutions require
 * the missions:approve scope on the key (checked by the route via
 * a second requireApiKey call before delegating here for that
 * kind — see src/index.ts). */
export async function resolveApproval(
  env: Env,
  key: ApiKeyContext,
  id: string,
  decision: 'approved' | 'rejected',
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const row = await db
    .prepare('SELECT * FROM pending_approvals WHERE organization_id = ? AND id = ?')
    .bind(key.organizationId, id)
    .first<PendingApprovalRow>();
  if (row) {
    if (row.status !== 'pending') {
      throw new HttpError(409, 'already_decided', `Approval already resolved with status '${row.status}'`);
    }
    const now = nowIso();
    if (decision === 'rejected') {
      await db
        .prepare("UPDATE pending_approvals SET status = 'rejected', decision = 'rejected', decided_at = ?, decided_by_key_id = ?, updated_at = ? WHERE id = ?")
        .bind(now, key.keyId, now, row.id)
        .run();
      if (row.tool_call_id) await settleToolCallBlocked(db, row.tool_call_id, 'approval_rejected');
      if (row.kind === 'number_order') {
        // CF-15: a rejected number order closes without executing —
        // no provider call, no spend.
        const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
        if (typeof detail['order_id'] === 'string') await rejectNumberOrder(db, detail['order_id']);
      }
      if (row.kind === 'mission_plan') {
        // CF-24: a rejected plan ends the mission through the
        // engine's finalize path (reason 'plan_rejected'); nothing
        // about the mission ever ran.
        const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
        if (typeof detail['mission_id'] === 'string') await rejectPlannedMission(env, detail['mission_id']);
      }
      if (row.kind === 'cloudflare_deploy') {
        // CF-34: a rejected deploy NEVER executes — the parked
        // package is discarded and its script text wiped.
        await discardCloudflareWorkerDeploy(db, row.id);
      }
      await appendAudit(db, {
        organizationId: key.organizationId,
        actorType: 'api_key',
        action: 'core.approval_rejected',
        entityType: 'pending_approval',
        entityId: row.id,
        metadata: { kind: row.kind, tool_call_id: row.tool_call_id, executed: false },
      });
      const updated = await db.prepare('SELECT * FROM pending_approvals WHERE id = ?').bind(row.id).first<PendingApprovalRow>();
      return { ...pendingApprovalDto(updated!), executed: false };
    }
    // Approved: record the decision FIRST (a lost wake-up can never
    // lose it), then execute through the existing paths.
    await db
      .prepare("UPDATE pending_approvals SET status = 'approved', decision = 'approved', decided_at = ?, decided_by_key_id = ?, updated_at = ? WHERE id = ?")
      .bind(now, key.keyId, now, row.id)
      .run();
    await appendAudit(db, {
      organizationId: key.organizationId,
      actorType: 'api_key',
      action: 'core.approval_approved',
      entityType: 'pending_approval',
      entityId: row.id,
      metadata: { kind: row.kind, tool_call_id: row.tool_call_id },
    });
    if (row.kind === 'number_order') {
      // CF-15: an approved number order executes exactly once
      // through the numbers engine (its conditional claim makes an
      // approval + queue redelivery safe). The engine settles the
      // order row for every domain outcome.
      const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
      const orderId = typeof detail['order_id'] === 'string' ? detail['order_id'] : null;
      if (!orderId) {
        throw new HttpError(500, 'internal_error', 'number_order approval row is missing its order reference');
      }
      let execution: Record<string, unknown>;
      let finalStatus: 'executed' | 'failed' | 'approved';
      try {
        const settled = await executeNumberOrder(env, orderId, key.keyId);
        execution = { mode: 'sync', order_status: settled.status, number: settled.number, error: settled.error };
        finalStatus = settled.status === 'done' ? 'executed' : 'failed';
      } catch (e) {
        execution = { mode: 'sync', error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
        finalStatus = 'failed';
      }
      await db
        .prepare('UPDATE pending_approvals SET status = ?, execution_json = ?, updated_at = ? WHERE id = ?')
        .bind(finalStatus, JSON.stringify(execution), nowIso(), row.id)
        .run();
      const updated = await db.prepare('SELECT * FROM pending_approvals WHERE id = ?').bind(row.id).first<PendingApprovalRow>();
      return { ...pendingApprovalDto(updated!), executed: finalStatus === 'executed', execution };
    }
    if (row.kind === 'mission_plan') {
      // CF-24: an approved plan starts the mission through the
      // strategy layer (which re-checks a possible off-peak
      // deferral frozen into the plan before starting the
      // executor). The decision above is already recorded, so a
      // lost wake-up can never lose it — the mission stays queued
      // and reconcilable.
      const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
      const missionId = typeof detail['mission_id'] === 'string' ? detail['mission_id'] : null;
      if (!missionId) {
        throw new HttpError(500, 'internal_error', 'mission_plan approval row is missing its mission reference');
      }
      const started = await startPlannedMission(env, key.organizationId, missionId, waitUntil);
      const execution = { mode: 'mission_start', started: started.started, deferred_until: started.deferred_until };
      await db
        .prepare('UPDATE pending_approvals SET status = ?, execution_json = ?, updated_at = ? WHERE id = ?')
        .bind(started.started ? 'executed' : 'approved', JSON.stringify(execution), nowIso(), row.id)
        .run();
      const updated = await db.prepare('SELECT * FROM pending_approvals WHERE id = ?').bind(row.id).first<PendingApprovalRow>();
      return { ...pendingApprovalDto(updated!), executed: started.started, execution };
    }
    if (row.kind === 'cloudflare_deploy') {
      // CF-34, mode "CORE decyduje — Muse wykonuje" (CORE
      // decides — Muse executes): the owner's approval does
      // NOT deploy anything inside the Worker, because CORE
      // holds no Cloudflare token (the owner's vault is
      // one-way; owner correction 2026-12-23). Approval marks
      // the parked package 'approved' and hands it to Muse's
      // environment, which performs the deploy with the
      // owner's vault credentials and writes the outcome back
      // (scripts/execute_approved_deploys.py). The resolution
      // therefore reports executed: false — the deploy is
      // queued for the executor, not done.
      const handed = await markCloudflareDeployApproved(db, { organizationId: key.organizationId, approvalId: row.id });
      const execution: Record<string, unknown> = {
        mode: DEPLOY_EXECUTION_MODE,
        stage: handed.handed_off ? 'awaiting_execution' : 'handoff_failed',
        executor: 'scripts/execute_approved_deploys.py',
        script_name: handed.script_name,
        ...(handed.error_code ? { error_code: handed.error_code } : {}),
      };
      const finalStatus: 'executed' | 'failed' | 'approved' = handed.handed_off ? 'approved' : 'failed';
      await db
        .prepare('UPDATE pending_approvals SET status = ?, execution_json = ?, updated_at = ? WHERE id = ?')
        .bind(finalStatus, JSON.stringify(execution), nowIso(), row.id)
        .run();
      const updated = await db.prepare('SELECT * FROM pending_approvals WHERE id = ?').bind(row.id).first<PendingApprovalRow>();
      return { ...pendingApprovalDto(updated!), executed: false, execution };
    }
    if (!row.tool_call_id || !row.integration_id) {
      throw new HttpError(500, 'internal_error', 'pending approval row is missing its tool call reference');
    }
    const integration = await loadIntegration(db, key.organizationId, row.integration_id);
    let execution: Record<string, unknown>;
    let finalStatus: 'executed' | 'failed' | 'approved';
    if (integration.async_queue_after === 1) {
      // Approved + async: hand the parked call to the queue exactly
      // as invokeIntegration would have without the gate.
      await db
        .prepare("UPDATE core_tool_calls SET status = 'queued', updated_at = ? WHERE id = ?")
        .bind(nowIso(), row.tool_call_id)
        .run();
      await emitCoreEvent(env, { kind: 'integration_call', organization_id: key.organizationId, tool_call_id: row.tool_call_id });
      execution = { mode: 'queued' };
      finalStatus = 'approved';
    } else {
      try {
        const settled: CoreToolCallRow = await executeToolCallNow(env, {
          organizationId: key.organizationId,
          applicationId: null,
          toolCallId: row.tool_call_id,
          actorId: key.keyId,
        });
        execution = { mode: 'sync', tool_call_status: settled.status, http_status: settled.http_status, latency_ms: settled.latency_ms };
        finalStatus = settled.status === 'completed' ? 'executed' : 'failed';
      } catch (e) {
        execution = { mode: 'sync', error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
        finalStatus = 'failed';
      }
    }
    await db
      .prepare('UPDATE pending_approvals SET status = ?, execution_json = ?, updated_at = ? WHERE id = ?')
      .bind(finalStatus, JSON.stringify(execution), nowIso(), row.id)
      .run();
    const updated = await db.prepare('SELECT * FROM pending_approvals WHERE id = ?').bind(row.id).first<PendingApprovalRow>();
    return { ...pendingApprovalDto(updated!), executed: finalStatus === 'executed' || execution['mode'] === 'queued', execution };
  }

  // ---- mission_step (read-through; the engine owns the state)
  const step = await db
    .prepare('SELECT id, mission_id, step_key, status, decision FROM mission_steps WHERE organization_id = ? AND id = ?')
    .bind(key.organizationId, id)
    .first<{ id: string; mission_id: string; step_key: string; status: string; decision: string | null }>();
  if (!step) throw new HttpError(404, 'not_found', 'Pending approval not found');
  if (step.status !== 'waiting_approval' || step.decision !== null) {
    throw new HttpError(409, 'already_decided', 'This mission step is no longer waiting for approval');
  }
  // decideApproval runs the CF-7 GUARDIAN gate for external_draft
  // steps and issues the one-time execution token on approval —
  // the exact gate of the mission route, not a parallel one.
  const result = await decideApproval(env, key, step.mission_id, decision, step.step_key);
  const executor = selectExecutor(env);
  const resume = await executor.resume(env, step.mission_id, decision, waitUntil);
  const mission = await loadMission(db, key.organizationId, step.mission_id);
  const steps = await loadSteps(db, step.mission_id);
  const dto: Record<string, unknown> = {
    id: step.id,
    kind: 'mission_step',
    status: decision,
    executed: decision === 'approved',
    mission_id: step.mission_id,
    mission_status: mission.status,
    steps: steps.length,
    resume: { executor: executor.kind, resumed: resume.resumed, ...(resume.error ? { error: resume.error } : {}) },
  };
  if (result.executionToken) {
    dto['execution_token'] = {
      token: result.executionToken.token,
      token_id: result.executionToken.token_id,
      package_hash: result.executionToken.package_hash,
      expires_at: result.executionToken.expires_at,
    };
  }
  return dto;
}
