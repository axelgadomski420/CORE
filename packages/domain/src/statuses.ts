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
 * Phase 2 skeleton: a mission may only be created (draft), queued for the
 * future NEXUS runtime (still draft — the worker does not plan or run it),
 * and cancelled. Planning/execution arrive in Phase 3.
 */
export const PHASE2_MISSION_TRANSITIONS: Record<string, readonly string[]> = {
  draft: ['cancelled'],
  planned: ['cancelled'],
  awaiting_approval: ['cancelled'],
  running: ['cancelled'],
  paused: ['cancelled'],
  verifying: ['cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
  budget_exceeded: [],
};

export const TASK_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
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

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export function roleAtLeast(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}
