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
  draft: ['planned', 'cancelled'],
  planned: ['running', 'awaiting_approval', 'cancelled'],
  awaiting_approval: ['running', 'planned', 'cancelled', 'paused'],
  running: ['awaiting_approval', 'paused', 'verifying', 'completed', 'failed', 'cancelled', 'budget_exceeded'],
  paused: ['running', 'planned', 'cancelled'],
  verifying: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
  budget_exceeded: ['planned'],
};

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
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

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

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export function roleAtLeast(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}
