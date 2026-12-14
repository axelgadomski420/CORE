import { createHash } from 'node:crypto';
import {
  AUDIT_CHAIN_GENESIS_HASH,
  auditEntryHash,
  buildChainedAuditInsert,
  type AuditChainFields,
} from '@radar/domain';
import type pg from 'pg';

export function hashIp(ip: string | undefined, secret: string): string | null {
  if (!ip) return null;
  return createHash('sha256').update(`${secret}:${ip}`).digest('hex');
}

export interface AuditEntry {
  organizationId?: string | null;
  userId?: string | null;
  actorType?: 'user' | 'agent' | 'system';
  action: string;
  entityType?: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  ipHash?: string | null;
}

/**
 * Append-only audit (SECURITY.md §2, DATABASE.md §2.7). Metadata must
 * never contain secrets. Since migration 0010 every entry is also
 * hash-chained (see @radar/domain audit-chain): the insert is a single
 * statement that locks the chain head, so this works unchanged for a
 * pool, a bare client and an in-transaction client.
 */
export async function writeAudit(db: pg.Pool | pg.PoolClient, entry: AuditEntry): Promise<void> {
  const { text, values } = buildChainedAuditInsert({
    organizationId: entry.organizationId ?? null,
    userId: entry.userId ?? null,
    actorType: entry.actorType ?? 'user',
    action: entry.action,
    entityType: entry.entityType ?? '',
    entityId: entry.entityId ?? null,
    metadata: entry.metadata ?? {},
    ipHash: entry.ipHash ?? null,
  });
  const result = await db.query(text, values);
  if (result.rowCount === 0) {
    // The chained insert produced no row: the chain head is missing
    // (migration 0010 not applied). Fail loudly instead of silently
    // dropping an audit entry.
    throw new Error('audit insert produced no row — audit_chain_head missing (migration 0010 not applied?)');
  }
}

export interface AuditChainVerification {
  ok: boolean;
  chained_entries: number;
  /** Rows written before migration 0010 (prev/entry hash NULL) that sit
   * before the first chained row: not verifiable, reported honestly. */
  legacy_entries: number;
  /** Unchained rows AFTER the chain started: a writer bypassed the
   * chained insert. Any such row fails verification. */
  unchained_after_chain_start: number;
  head_matches: boolean;
  broken_at_seq: number | null;
  reason: string | null;
}

interface AuditChainRow {
  seq: string;
  organization_id: string | null;
  user_id: string | null;
  actor_type: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  metadata: Record<string, unknown>;
  ip_hash: string | null;
  prev_hash: string | null;
  entry_hash: string | null;
}

/** Recompute the whole audit hash chain from the stored columns. */
export async function verifyAuditChain(db: pg.Pool | pg.PoolClient): Promise<AuditChainVerification> {
  const rows = await db.query<AuditChainRow>(
    `SELECT seq, organization_id, user_id, actor_type, action, entity_type, entity_id,
            metadata, ip_hash, prev_hash, entry_hash
       FROM audit_logs ORDER BY seq ASC`,
  );
  const head = await db.query<{ last_hash: string }>('SELECT last_hash FROM audit_chain_head WHERE id = 1');
  const headHash = head.rows[0]?.last_hash ?? null;

  let legacy = 0;
  let unchainedAfter = 0;
  let chained = 0;
  let expectedPrev: string = AUDIT_CHAIN_GENESIS_HASH;
  let brokenAt: number | null = null;
  let reason: string | null = null;

  for (const row of rows.rows) {
    const seq = Number(row.seq);
    if (row.entry_hash === null || row.prev_hash === null) {
      if (chained === 0 && brokenAt === null) legacy += 1;
      else {
        unchainedAfter += 1;
        if (brokenAt === null) {
          brokenAt = seq;
          reason = 'unchained audit row after the chain started (writer bypassed the chained insert)';
        }
      }
      continue;
    }
    chained += 1;
    if (brokenAt !== null) continue;
    if (row.prev_hash !== expectedPrev) {
      brokenAt = seq;
      reason = 'prev_hash does not match the previous entry hash (chain fork or deleted/reordered rows)';
      continue;
    }
    const fields: AuditChainFields = {
      organizationId: row.organization_id,
      userId: row.user_id,
      actorType: row.actor_type,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      metadata: row.metadata ?? {},
      ipHash: row.ip_hash,
    };
    if (auditEntryHash(row.prev_hash, fields) !== row.entry_hash) {
      brokenAt = seq;
      reason = 'entry_hash does not recompute from the stored fields (row content was modified after insert)';
      continue;
    }
    expectedPrev = row.entry_hash;
  }

  const headMatches = headHash !== null && headHash === expectedPrev;
  if (brokenAt === null && !headMatches) {
    reason = 'audit_chain_head does not match the last chained entry (tip advanced without an entry, or entries were removed)';
  }
  return {
    ok: brokenAt === null && headMatches && unchainedAfter === 0,
    chained_entries: chained,
    legacy_entries: legacy,
    unchained_after_chain_start: unchainedAfter,
    head_matches: headMatches,
    broken_at_seq: brokenAt,
    reason,
  };
}
