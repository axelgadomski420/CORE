import type { Env } from './providers.js';
import { advanceMission } from './missions.js';

/**
 * Step-executor abstraction (Stage CF-2).
 *
 * The engine (src/missions.ts) is executor-agnostic: `advanceMission`
 * performs one step attempt and checkpoints it in D1. Executors only
 * decide WHO drives the loop:
 *
 *  - `WorkflowMissionExecutor` (production): creates a real Cloudflare
 *    Workflow instance per mission (instance id = mission id). The
 *    Workflow (src/workflow.ts) calls advanceMission inside `step.do`,
 *    so one engine advance == one Workflow step — which is exactly
 *    what the D1 step budget counts. Approval decisions resume the
 *    instance via `sendEvent`; per the official Workflows docs, an
 *    event sent before the instance reaches `waitForEvent` is
 *    buffered and delivered when it gets there, so the API never has
 *    to race the instance.
 *
 *  - `InProcessMissionExecutor` (fallback): the same loop in the
 *    request's waitUntil. Used ONLY when the MISSIONS_WORKFLOW binding
 *    is absent (unit-style contexts, hand-built envs in tests). It is
 *    a named fallback, not a silent degradation: wrangler.toml always
 *    binds the Workflow in production, and the selected executor kind
 *    is reported on mission creation responses.
 *
 * Either way the steps executed and the D1 writes are identical.
 */

export interface MissionExecutor {
  readonly kind: 'workflow' | 'in-process';
  start(env: Env, missionId: string, waitUntil?: (promise: Promise<unknown>) => void): Promise<void>;
  resume(
    env: Env,
    missionId: string,
    decision: 'approved' | 'rejected',
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<{ resumed: boolean; error?: string }>;
}

const MAX_DRIVER_ITERATIONS = 1000;

export async function driveMissionInProcess(env: Env, missionId: string): Promise<string> {
  let outcome = 'advanced';
  for (let i = 0; i < MAX_DRIVER_ITERATIONS && outcome === 'advanced'; i++) {
    outcome = await advanceMission(env, missionId);
  }
  return outcome;
}

class WorkflowMissionExecutor implements MissionExecutor {
  readonly kind = 'workflow' as const;

  async start(env: Env, missionId: string): Promise<void> {
    await env.MISSIONS_WORKFLOW!.create({ id: missionId, params: { missionId } });
  }

  async resume(env: Env, missionId: string, decision: 'approved' | 'rejected'): Promise<{ resumed: boolean; error?: string }> {
    try {
      const instance = await env.MISSIONS_WORKFLOW!.get(missionId);
      await instance.sendEvent({ type: 'approval-decision', payload: { decision, mission_id: missionId } });
      return { resumed: true };
    } catch (e) {
      // The decision itself is already recorded in D1 (the source of
      // truth) — a failed wake-up never loses it; any later advance
      // (a retried resume, an operator action) observes it. Surface
      // the failure instead of hiding it.
      return { resumed: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

class InProcessMissionExecutor implements MissionExecutor {
  readonly kind = 'in-process' as const;

  async start(env: Env, missionId: string, waitUntil?: (promise: Promise<unknown>) => void): Promise<void> {
    const drive = driveMissionInProcess(env, missionId).then(() => undefined);
    if (waitUntil) waitUntil(drive);
    else await drive;
  }

  async resume(
    env: Env,
    missionId: string,
    _decision: 'approved' | 'rejected',
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<{ resumed: boolean; error?: string }> {
    const drive = driveMissionInProcess(env, missionId).then(() => undefined);
    if (waitUntil) waitUntil(drive);
    else await drive;
    return { resumed: true };
  }
}

export const workflowExecutor = new WorkflowMissionExecutor();
export const inProcessExecutor = new InProcessMissionExecutor();

export function selectExecutor(env: Env): MissionExecutor {
  return env.MISSIONS_WORKFLOW ? workflowExecutor : inProcessExecutor;
}

export interface ExecutorStartResult {
  kind: 'workflow' | 'in-process';
  started: boolean;
  error?: string;
}

/**
 * Start a mission's executor without letting a platform start failure
 * rewrite history: by the time this is called the mission (and, for
 * Brain tasks, the task + frozen forecast) is already committed in
 * D1, so throwing here turned a successful creation into a 500 whose
 * idempotent replay then returned the very record the caller was told
 * had failed (observed live on POST /v1/brain/tasks). The failure is
 * returned, never swallowed — callers record it in the audit log and
 * surface it in the response; the mission stays `queued` and a later
 * reconcile/requeue can start it again.
 */
export async function startMissionExecutor(
  env: Env,
  missionId: string,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<ExecutorStartResult> {
  const executor = selectExecutor(env);
  try {
    await executor.start(env, missionId, waitUntil);
    return { kind: executor.kind, started: true };
  } catch (e) {
    return {
      kind: executor.kind,
      started: false,
      error: (e instanceof Error ? e.message : String(e)).slice(0, 500),
    };
  }
}
