import { auditEntryHash, auditGenesisHash, type AuditChainFields } from './util.js';

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}

/**
 * Audit hash chain on D1 — same algorithm and canonicalization as the
 * PostgreSQL chain (migration 0010, @radar/domain audit-chain.ts):
 *   entry_hash = sha256(prev_hash || '|' || canonical body)
 *
 * Difference (named): PostgreSQL serializes writers by locking the head
 * row FOR UPDATE inside the insert statement. D1 has no such lock; this
 * implementation relies on D1's serialized writes plus
 * UNIQUE(prev_hash)/UNIQUE(entry_hash) constraints and a bounded retry —
 * if two writers race on the same head, one insert fails on the unique
 * constraint and retries against the new head instead of forking.
 *
 * Atomicity (CF audit, area 3): the entry INSERT and the head UPSERT
 * run as ONE db.batch() — a single D1 transaction. The pre-audit code
 * issued them as two statements; a writer dying between them left a
 * chained row whose prev_hash the head still pointed at, so every
 * later append computed the same prev_hash, collided on UNIQUE and
 * exhausted its retries — the chain wedged permanently and verify
 * reported head_matches=false. With the batch, head and tip row can
 * never diverge.
 */
// CF audit (area 3): the retry budget must cover a thundering herd,
// not just a pair of writers. The whole-edition audit test drove 40
// parallel appends and the tail writers starved at 10 attempts
// (honest UNIQUE rejections — the chain never forked and never lost
// a committed entry, but callers like the queue consumer would turn
// the throw into a redelivery). 30 attempts with decorrelated
// jittered backoff absorbs realistic bursts: cron + requests +
// workflow steps + the queue consumer (which itself now processes
// at most AUDIT_WRITER_CONCURRENCY messages at once).
// CF-11 re-tune: with 40 truly parallel writers the worst case is
// ~40 lost rounds for the last writer, so 30 attempts is marginal
// by construction — the audit test began starving tail writers
// again under full-suite load (never a fork, never a lost committed
// entry; the writers simply exhausted retries). 80 attempts with a
// wider backoff cap covers the herd with margin; the success path
// (first attempt) is unchanged.
const APPEND_AUDIT_MAX_ATTEMPTS = 80;

export async function appendAudit(db: D1Database, fields: AuditChainFields): Promise<{ seq: number; entryHash: string }> {
  const genesis = await auditGenesisHash();
  for (let attempt = 0; attempt < APPEND_AUDIT_MAX_ATTEMPTS; attempt++) {
    const head = await db.prepare('SELECT last_hash FROM audit_chain_head WHERE id = 1').first<{ last_hash: string }>();
    const prevHash = head?.last_hash ?? genesis;
    const entryHash = await auditEntryHash(prevHash, fields);
    try {
      const [inserted] = await db.batch([
        db
          .prepare(
            `INSERT INTO audit_logs (organization_id, actor_type, action, entity_type, entity_id, metadata, prev_hash, entry_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
          )
          .bind(
            fields.organizationId ?? null,
            fields.actorType,
            fields.action,
            fields.entityType ?? null,
            fields.entityId ?? null,
            JSON.stringify(fields.metadata ?? {}),
            prevHash,
            entryHash,
            nowIso(),
          ),
        db
          .prepare(
            `INSERT INTO audit_chain_head (id, last_hash, updated_at) VALUES (1, ?, ?)
             ON CONFLICT (id) DO UPDATE SET last_hash = excluded.last_hash, updated_at = excluded.updated_at`,
          )
          .bind(entryHash, nowIso()),
      ]);
      const seq = (inserted?.results?.[0] as { seq?: number } | undefined)?.seq;
      if (typeof seq !== 'number') throw new Error('audit insert returned no row');
      return { seq, entryHash };
    } catch (e) {
      // Unique-constraint race on prev_hash/entry_hash: another writer
      // advanced the head first — retry against the new head after a
      // jittered pause, so a herd of writers decorrelates instead of
      // re-colliding in lockstep rounds.
      if (attempt < APPEND_AUDIT_MAX_ATTEMPTS - 1 && /UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))) {
        const backoffMs = Math.min(10 * (attempt + 1), 150) + Math.floor(Math.random() * 20);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }
      throw e;
    }
  }
  throw new Error('appendAudit: exhausted retries');
}

export interface ChainVerification {
  ok: boolean;
  entries: number;
  legacy_entries: number;
  broken_at_seq: number | null;
  head_matches: boolean;
  /** CF-12: entries pruned into verified archive segments
   * (src/governor retention in DREAMS) — they are no longer rows,
   * but their head hash anchors the remaining chain. */
  archived_entries: number;
  archive_segments: number;
}

/** Recompute the whole chain from stored columns (same rules as the
 * main stack's verifyAuditChain). CF-12: when retention has pruned
 * a verified prefix into audit_archive_segments, verification
 * starts from the newest segment's head hash instead of genesis —
 * the segment row is the retained proof that the prefix verified
 * before it was deleted (see src/retention.ts). */
export async function verifyAuditChain(db: D1Database): Promise<ChainVerification> {
  const genesis = await auditGenesisHash();
  const segment = await db
    .prepare('SELECT to_seq, entries, head_hash FROM audit_archive_segments ORDER BY to_seq DESC LIMIT 1')
    .first<{ to_seq: number; entries: number; head_hash: string }>()
    .catch(() => null);
  const { results: segmentRows } = await db
    .prepare('SELECT COALESCE(SUM(entries), 0) AS entries, COUNT(*) AS n FROM audit_archive_segments')
    .all<{ entries: number; n: number }>()
    .catch(() => ({ results: [] as { entries: number; n: number }[] }));
  const archivedEntries = segmentRows[0]?.entries ?? 0;
  const archiveSegments = segmentRows[0]?.n ?? 0;
  const { results } = await db
    .prepare(
      `SELECT seq, organization_id, actor_type, action, entity_type, entity_id, metadata, prev_hash, entry_hash
         FROM audit_logs ORDER BY seq ASC`,
    )
    .all<Record<string, unknown>>();
  let prev = segment ? segment.head_hash : genesis;
  let chained = 0;
  let legacy = 0;
  let brokenAt: number | null = null;
  for (const row of results) {
    if (segment && Number(row['seq']) <= segment.to_seq) {
      // A row at or below the archived prefix should not exist;
      // if it does, the prune and the segment disagree — that is
      // a break, reported at that seq.
      if (brokenAt === null) brokenAt = Number(row['seq']);
      continue;
    }
    if (row['prev_hash'] === null || row['entry_hash'] === null) {
      legacy += 1;
      if (chained > 0 && brokenAt === null) brokenAt = Number(row['seq']);
      continue;
    }
    chained += 1;
    if (brokenAt !== null) continue;
    if (row['prev_hash'] !== prev) {
      brokenAt = Number(row['seq']);
      continue;
    }
    const fields: AuditChainFields = {
      organizationId: (row['organization_id'] as string | null) ?? null,
      actorType: String(row['actor_type']),
      action: String(row['action']),
      entityType: (row['entity_type'] as string | null) ?? null,
      entityId: (row['entity_id'] as string | null) ?? null,
      metadata: JSON.parse(String(row['metadata'] ?? '{}')) as Record<string, unknown>,
    };
    const expected = await auditEntryHash(prev, fields);
    if (expected !== row['entry_hash']) {
      brokenAt = Number(row['seq']);
      continue;
    }
    prev = String(row['entry_hash']);
  }
  const head = await db.prepare('SELECT last_hash FROM audit_chain_head WHERE id = 1').first<{ last_hash: string }>();
  const headMatches = chained === 0 ? head === null || head.last_hash === genesis || (segment !== null && head.last_hash === segment.head_hash) : head?.last_hash === prev;
  return {
    ok: brokenAt === null && headMatches,
    entries: chained,
    legacy_entries: legacy,
    broken_at_seq: brokenAt,
    head_matches: headMatches,
    archived_entries: archivedEntries,
    archive_segments: archiveSegments,
  };
}
