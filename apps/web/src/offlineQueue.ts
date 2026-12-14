import { api } from './api.js';

/**
 * Offline action queue (DESIGN_SYSTEM §5, ADR-7): when the browser is
 * offline, searches and mission creations are stored locally and flushed
 * in the foreground when connectivity returns. Nothing is ever reported
 * as done while queued — the UI shows the queue count and sync status.
 *
 * Storage: localStorage `radar-offline-queue-v2`. The Phase 2 format
 * (`radar-offline-queue`, a plain string array of search queries) is
 * migrated on first read.
 */
export interface QueuedAction {
  kind: 'search' | 'mission';
  payload: { query?: string; goal?: string; template_key?: string };
  idempotencyKey: string;
  queuedAt: string;
}

const KEY = 'radar-offline-queue-v2';
const LEGACY_KEY = 'radar-offline-queue';
const STATUS_KEY = 'radar-offline-sync-status';

export interface SyncStatus {
  pending: number;
  lastFlushAt: string | null;
  lastResult: string | null;
}

function newIdempotencyKey(): string {
  return `web-offline-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function readQueue(storage: Storage = localStorage): QueuedAction[] {
  try {
    const raw = storage.getItem(KEY);
    if (raw) return JSON.parse(raw) as QueuedAction[];
    const legacy = storage.getItem(LEGACY_KEY);
    if (legacy) {
      const queries = JSON.parse(legacy) as string[];
      const migrated: QueuedAction[] = queries.map((query) => ({
        kind: 'search',
        payload: { query },
        idempotencyKey: newIdempotencyKey(),
        queuedAt: new Date().toISOString(),
      }));
      writeQueue(migrated, storage);
      storage.removeItem(LEGACY_KEY);
      return migrated;
    }
    return [];
  } catch {
    return [];
  }
}

export function writeQueue(items: QueuedAction[], storage: Storage = localStorage): void {
  try {
    storage.setItem(KEY, JSON.stringify(items));
  } catch {
    /* storage full/blocked: queue stays in memory for the caller */
  }
}

export function enqueue(action: Omit<QueuedAction, 'idempotencyKey' | 'queuedAt'>, storage: Storage = localStorage): QueuedAction[] {
  const next = [
    ...readQueue(storage),
    { ...action, idempotencyKey: newIdempotencyKey(), queuedAt: new Date().toISOString() },
  ];
  writeQueue(next, storage);
  return next;
}

export function readSyncStatus(storage: Storage = localStorage): SyncStatus {
  try {
    const raw = storage.getItem(STATUS_KEY);
    if (raw) return JSON.parse(raw) as SyncStatus;
  } catch {
    /* fall through */
  }
  return { pending: readQueue(storage).length, lastFlushAt: null, lastResult: null };
}

function writeSyncStatus(status: SyncStatus, storage: Storage): void {
  try {
    storage.setItem(STATUS_KEY, JSON.stringify(status));
  } catch {
    /* ignore */
  }
}

/**
 * Flush the queue sequentially. Actions that fail stay queued (reported in
 * the returned status) — they are never silently dropped or marked done.
 */
export async function flushQueue(storage: Storage = localStorage): Promise<SyncStatus> {
  const items = readQueue(storage);
  if (items.length === 0) {
    const status: SyncStatus = { pending: 0, lastFlushAt: new Date().toISOString(), lastResult: 'empty' };
    writeSyncStatus(status, storage);
    return status;
  }
  const remaining: QueuedAction[] = [];
  let sent = 0;
  for (const item of items) {
    try {
      if (item.kind === 'search') {
        await api('/v1/search', { method: 'POST', body: JSON.stringify({ query: item.payload.query }) });
      } else {
        await api('/v1/missions', {
          method: 'POST',
          headers: { 'Idempotency-Key': item.idempotencyKey },
          body: JSON.stringify({
            goal: item.payload.goal,
            ...(item.payload.template_key ? { template_key: item.payload.template_key } : {}),
          }),
        });
      }
      sent += 1;
    } catch {
      remaining.push(item);
    }
  }
  writeQueue(remaining, storage);
  const status: SyncStatus = {
    pending: remaining.length,
    lastFlushAt: new Date().toISOString(),
    lastResult: remaining.length === 0 ? `sent:${sent}` : `sent:${sent},failed:${remaining.length}`,
  };
  writeSyncStatus(status, storage);
  return status;
}
