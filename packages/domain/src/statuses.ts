/** Statuses defined by the blueprint (ARCHITECTURE §5, DATABASE, CONNECTORS). */

export const MISSION_STATUSES = [
  'draft',
  'planned',
  'awaiting_approval',
  'running',
  'paused',
  'verifying',
  'completed',
  'failed',
  'cancelled',
  'budget_exceeded',
] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

/**
 * Phase 3 NEXUS lifecycle (ARCHITECTURE §5):
 * draft -> planned (plan approved) -> running <-> awaiting_approval / paused
 * -> verifying -> completed | failed | cancelled | budget_exceeded.
 * Cancellation is cooperative and possible from every non-terminal status.
 */
export const MISSION_TRANSITIONS: Record<string, readonly string[]> = {
  draft: ['planned', 'cancelled', 'failed'],
  planned: ['running', 'awaiting_approval', 'cancelled', 'paused', 'failed'],
  awaiting_approval: ['running', 'planned', 'cancelled', 'paused'],
  running: ['awaiting_approval', 'paused', 'verifying', 'completed', 'failed', 'cancelled', 'budget_exceeded'],
  paused: ['running', 'planned', 'cancelled'],
  verifying: ['completed', 'failed', 'cancelled', 'paused'],
  // Terminal statuses have no outgoing transitions in the normal lifecycle.
  // Replay is the single exception and is only allowed through
  // assertMissionReplay(), which records a new mission_run.
  completed: [],
  failed: [],
  cancelled: [],
  budget_exceeded: ['planned'],
};

/** Statuses from which a replay (new run from a checkpoint) may start. */
export const MISSION_REPLAYABLE_STATUSES = ['completed', 'failed', 'cancelled', 'budget_exceeded', 'paused'] as const;

export class IllegalTransitionError extends Error {
  readonly code = 'illegal_transition';
  constructor(
    public readonly entity: 'mission' | 'task' | 'failure',
    public readonly from: string,
    public readonly to: string,
  ) {
    super(`Illegal ${entity} transition: ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

/**
 * The single enforcement point for the mission state machine (Core Engine,
 * RADAR_AUTONOMY_AUDIT §7.1). The engine and the API must route every status
 * change through assertMissionTransition()/transitionMissionStatus(); an
 * illegal transition is an error, never a silent write.
 */
export function assertMissionTransition(from: string, to: string): void {
  if (from === to) return;
  const allowed = MISSION_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) throw new IllegalTransitionError('mission', from, to);
}

/** Replay is a new run, not a lifecycle transition: it is allowed only from
 * a replayable status and always lands on 'running' with a mission_runs row. */
export function assertMissionReplay(from: string): void {
  if (!(MISSION_REPLAYABLE_STATUSES as readonly string[]).includes(from)) {
    throw new IllegalTransitionError('mission', from, 'running(replay)');
  }
}

/** @deprecated Phase 2 name kept for compatibility; use MISSION_TRANSITIONS. */
export const PHASE2_MISSION_TRANSITIONS = MISSION_TRANSITIONS;

export const TASK_STATUSES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
  'awaiting_approval',
  'skipped',
  // Dead-letter: the step exhausted its retry policy (or hit a non-retryable
  // error). Terminal; the reason lives in tasks.error and the audit trail.
  'dead',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Task (step) state machine — enforced via assertTaskTransition(). */
export const TASK_TRANSITIONS: Record<string, readonly string[]> = {
  queued: ['running', 'awaiting_approval', 'skipped', 'cancelled', 'blocked'],
  awaiting_approval: ['queued', 'skipped', 'cancelled'],
  running: ['succeeded', 'failed', 'blocked', 'dead', 'queued', 'cancelled'],
  // failed is the in-attempt outcome; the engine either re-queues the task
  // (retry policy) or moves it to the dead-letter state.
  failed: ['queued', 'dead'],
  succeeded: [],
  blocked: [],
  skipped: [],
  cancelled: [],
  dead: [],
};

export function assertTaskTransition(from: string, to: string): void {
  if (from === to) return;
  const allowed = TASK_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) throw new IllegalTransitionError('task', from, to);
}

/** Terminal task statuses: a step in one of these is never re-executed
 * within the same run (checkpoint idempotency by step_key). */
export const TASK_TERMINAL_STATUSES = ['succeeded', 'blocked', 'skipped', 'cancelled', 'dead'] as const;

export function isTaskTerminal(status: string): boolean {
  return (TASK_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'dead', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const CONNECTOR_STATUSES = [
  'connected',
  'manual_capture',
  'notification_only',
  'reauthorization_required',
  'permission_denied',
  'unsupported',
  'temporarily_unavailable',
  'disabled',
] as const;
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number];

export const SEARCH_STATUSES = ['recorded', 'queued', 'running', 'completed', 'failed'] as const;
export type SearchStatus = (typeof SEARCH_STATUSES)[number];

/** Agent step kinds (Phase 3): local deterministic work, provider-dependent
 * work (adapters arrive in Phase 4), approval-gated external drafts. */
export const TASK_KINDS = ['local', 'provider', 'external_draft'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** Why a provider-dependent step cannot run yet. Never a fake success. */
export const BLOCKED_NO_PROVIDER = 'no_provider';

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const EXPERIMENT_STATUSES = ['proposed', 'approved', 'rejected', 'applied', 'rolled_back'] as const;
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];

/**
 * Organization autonomy levels 0-5 (Phase 3 scope): 0 = all agent execution
 * off (same effect as the kill switch), 1 = planning only, 2 = research
 * autonomy (default; local + provider steps), 3-5 = reserved higher research
 * autonomy. At EVERY level external actions require an approval — no level
 * lets an agent publish, send, buy or change user data on its own
 * (BLUEPRINT §1, SECURITY §7).
 */
export const AUTONOMY_LEVELS = [0, 1, 2, 3, 4, 5] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

/**
 * NEXUS LEARNING cycle (Learning Engine, master prompt §6 steps 1-15):
 * a failure record moves through explicit states; every transition is
 * enforced here (single enforcement point, same pattern as missions) and
 * audited by the caller. `resolved -> monitored` is post-deployment
 * observation; a recurrence reopens the record (`monitored|resolved ->
 * detected`). Verification failure loops back to a new solution.
 */
export const FAILURE_CYCLE_STATES = [
  'detected',
  'classified',
  'reproduced',
  'root_cause',
  'hypotheses',
  'solution_proposed',
  'verified',
  'regression_created',
  'resolved',
  'monitored',
] as const;
export type FailureCycleState = (typeof FAILURE_CYCLE_STATES)[number];

export const FAILURE_TRANSITIONS: Record<string, readonly string[]> = {
  detected: ['classified'],
  classified: ['reproduced', 'root_cause'],
  reproduced: ['root_cause'],
  root_cause: ['hypotheses'],
  hypotheses: ['solution_proposed', 'root_cause'],
  solution_proposed: ['verified'],
  verified: ['regression_created', 'solution_proposed'],
  regression_created: ['resolved'],
  resolved: ['monitored', 'detected'],
  monitored: ['detected'],
};

export function assertFailureTransition(from: string, to: string): void {
  if (from === to) return;
  const allowed = FAILURE_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) throw new IllegalTransitionError('failure', from, to);
}

/** Root-cause confidence lifecycle of a failure record. */
export const ROOT_CAUSE_STATUSES = ['unknown', 'hypothesis', 'confirmed'] as const;
export type RootCauseStatus = (typeof ROOT_CAUSE_STATUSES)[number];

/**
 * Layered memory (master prompt §6): every memory record belongs to exactly
 * one layer. All layers except `global_engineering` are organization-scoped;
 * `global_engineering` holds ONLY anonymized records (no organization_id, no
 * user content) and is written exclusively through a user approval.
 */
export const MEMORY_LAYERS = [
  'agent',
  'task',
  'workflow',
  'project',
  'global_engineering',
  'failure',
  'strategy',
  'user_feedback',
] as const;
export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export function roleAtLeast(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}
