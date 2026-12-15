import { appendAudit, newId, nowIso } from './db.js';
import { auditEntryHash, auditGenesisHash, type AuditChainFields } from './util.js';
import type { Env } from './providers.js';

/**
 * CF-12 — retention, executed as a DREAMS section (the nightly
 * cycle that already consolidates this database; gaps audit P1-6:
 * "no retention exists" — ~100 watch targets reach the 500 MB
 * per-database cap in about a year, and transcripts/audit grew
 * without bound).
 *
 * What is pruned, and the safety shape of each:
 *  - Watch snapshots older than the window, EXCEPT the newest
 *    snapshot of every target (the diff baseline is never deleted
 *    — a target whose only snapshot is old keeps it).
 *  - core_turns of ENDED sessions older than the window (open
 *    sessions are never touched; the session row and its charge
 *    stay — only the transcript text goes).
 *  - The audit chain is NEVER cut in the middle. Only a PREFIX
 *    whose entries are all older than the window is pruned, and
 *    only after the prefix is re-verified link by link from
 *    genesis (or from the previous segment's head). The verified
 *    head hash is stored in audit_archive_segments BEFORE the
 *    rows are deleted, and verifyAuditChain starts from that
 *    segment afterwards — the proof survives the prune, the
 *    content does not need to.
 *
 * The window is configuration (RETENTION_DAYS, default 90) — the
 * owner's period decision, changeable without a code change.
 * Every prune reports its counts into the dream run's section
 * result and appends one audit entry (written AFTER the audit
 * prune, so the entry itself is never inside a pruned prefix of
 * the same run).
 */

export const RETENTION_DAYS_DEFAULT = 90;

export function retentionDays(env: Env): number {
  const n = Number(env.RETENTION_DAYS);
  return Number.isFinite(n) && n >= 7 && n <= 3650 ? Math.floor(n) : RETENTION_DAYS_DEFAULT;
}

export interface RetentionResult {
  status: 'ok';
  window_days: number;
  cutoff: string;
  snapshots_deleted: number;
  core_turns_deleted: number;
  audit: {
    candidate_prefix_to_seq: number | null;
    pruned_entries: number;
    segment_id: string | null;
    verified: boolean;
    skipped_reason?: string;
  };
}

async function pruneSnapshots(db: D1Database, cutoff: string): Promise<number> {
  const res = await db
    .prepare(
      `DELETE FROM snapshots
        WHERE fetched_at < ?
          AND EXISTS (
            SELECT 1 FROM snapshots newer
             WHERE newer.watch_id = snapshots.watch_id
               AND (newer.fetched_at > snapshots.fetched_at
                    OR (newer.fetched_at = snapshots.fetched_at AND newer.id > snapshots.id))
          )`,
    )
    .bind(cutoff)
    .run();
  return res.meta.changes ?? 0;
}

async function pruneCoreTurns(db: D1Database, cutoff: string): Promise<number> {
  const res = await db
    .prepare(
      `DELETE FROM core_turns
        WHERE created_at < ?
          AND session_id IN (SELECT id FROM core_sessions WHERE status = 'ended')`,
    )
    .bind(cutoff)
    .run();
  return res.meta.changes ?? 0;
}

interface AuditRow {
  seq: number;
  organization_id: string | null;
  actor_type: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  metadata: string;
  prev_hash: string | null;
  entry_hash: string | null;
  created_at: string;
}

/** Verify and prune the eligible audit prefix. Returns what
 * happened; a prefix that fails verification is left fully intact
 * and reported (skipped_reason 'prefix_verification_failed') —
 * retention never deletes evidence it could not verify. */
async function pruneAuditPrefix(
  db: D1Database,
  cutoff: string,
): Promise<RetentionResult['audit']> {
  // The eligible prefix: every entry strictly before the first
  // entry that is NOT older than the window (the chain is one
  // global sequence; created_at is monotonic in practice, and the
  // MIN() boundary makes the rule exact even if it were not).
  const boundary = await db
    .prepare('SELECT MIN(seq) AS seq FROM audit_logs WHERE created_at >= ?')
    .bind(cutoff)
    .first<{ seq: number | null }>();
  const firstKeptSeq = boundary?.seq ?? null;
  const last = await db
    .prepare('SELECT MAX(seq) AS seq FROM audit_logs')
    .first<{ seq: number | null }>();
  const candidateTo = firstKeptSeq !== null ? firstKeptSeq - 1 : (last?.seq ?? 0);
  if (candidateTo <= 0) {
    return { candidate_prefix_to_seq: null, pruned_entries: 0, segment_id: null, verified: true, skipped_reason: 'no_eligible_prefix' };
  }
  const prevSegment = await db
    .prepare('SELECT to_seq, head_hash FROM audit_archive_segments ORDER BY to_seq DESC LIMIT 1')
    .first<{ to_seq: number; head_hash: string }>();
  const fromSeq = (prevSegment?.to_seq ?? 0) + 1;
  if (candidateTo < fromSeq) {
    return { candidate_prefix_to_seq: null, pruned_entries: 0, segment_id: null, verified: true, skipped_reason: 'prefix_already_archived' };
  }
  const { results } = await db
    .prepare(
      `SELECT seq, organization_id, actor_type, action, entity_type, entity_id, metadata, prev_hash, entry_hash, created_at
         FROM audit_logs WHERE seq >= ? AND seq <= ? ORDER BY seq ASC`,
    )
    .bind(fromSeq, candidateTo)
    .all<AuditRow>();
  // Verify the segment link by link. Legacy rows (null hashes,
  // pre-chain entries from the monolith era) may only sit BEFORE
  // the first chained row — the same rule verifyAuditChain uses.
  let prev = prevSegment ? prevSegment.head_hash : await auditGenesisHash();
  let chainedSeen = 0;
  for (const row of results) {
    if (row.prev_hash === null || row.entry_hash === null) {
      if (chainedSeen > 0) {
        return { candidate_prefix_to_seq: candidateTo, pruned_entries: 0, segment_id: null, verified: false, skipped_reason: 'prefix_verification_failed' };
      }
      continue;
    }
    chainedSeen++;
    if (row.prev_hash !== prev) {
      return { candidate_prefix_to_seq: candidateTo, pruned_entries: 0, segment_id: null, verified: false, skipped_reason: 'prefix_verification_failed' };
    }
    const fields: AuditChainFields = {
      organizationId: row.organization_id,
      actorType: row.actor_type,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      metadata: JSON.parse(row.metadata ?? '{}') as Record<string, unknown>,
    };
    const expected = await auditEntryHash(prev, fields);
    if (expected !== row.entry_hash) {
      return { candidate_prefix_to_seq: candidateTo, pruned_entries: 0, segment_id: null, verified: false, skipped_reason: 'prefix_verification_failed' };
    }
    prev = row.entry_hash;
  }
  if (chainedSeen === 0 && !prevSegment) {
    // Only legacy rows in the prefix: there is no hash head to
    // retain as proof, so there is nothing safe to prune against.
    return { candidate_prefix_to_seq: candidateTo, pruned_entries: 0, segment_id: null, verified: false, skipped_reason: 'legacy_only_prefix' };
  }
  const segmentId = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO audit_archive_segments (id, from_seq, to_seq, entries, head_hash, verified_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(segmentId, fromSeq, candidateTo, results.length, prev, now, now)
    .run();
  const deleted = await db.prepare('DELETE FROM audit_logs WHERE seq >= ? AND seq <= ?').bind(fromSeq, candidateTo).run();
  return {
    candidate_prefix_to_seq: candidateTo,
    pruned_entries: deleted.meta.changes ?? 0,
    segment_id: segmentId,
    verified: true,
  };
}

/** Run one retention pass (the DREAMS 'retention' section body).
 * The audit entry summarizing the pass is appended LAST, after
 * the audit prune, so it can never be inside its own prefix. */
export async function runRetention(env: Env, organizationId: string | null, now: Date = new Date()): Promise<RetentionResult> {
  const db = env.DB;
  const days = retentionDays(env);
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const snapshotsDeleted = await pruneSnapshots(db, cutoff);
  const turnsDeleted = await pruneCoreTurns(db, cutoff);
  const audit = await pruneAuditPrefix(db, cutoff);
  const result: RetentionResult = {
    status: 'ok',
    window_days: days,
    cutoff,
    snapshots_deleted: snapshotsDeleted,
    core_turns_deleted: turnsDeleted,
    audit,
  };
  await appendAudit(db, {
    organizationId,
    actorType: 'system',
    action: 'retention.pruned',
    entityType: 'retention',
    entityId: null,
    metadata: {
      window_days: days,
      cutoff,
      snapshots_deleted: snapshotsDeleted,
      core_turns_deleted: turnsDeleted,
      audit_pruned_entries: audit.pruned_entries,
      audit_segment_id: audit.segment_id,
      audit_verified: audit.verified,
    },
  }).catch(() => undefined);
  return result;
}
