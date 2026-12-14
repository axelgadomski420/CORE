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
 */
export async function appendAudit(db: D1Database, fields: AuditChainFields): Promise<{ seq: number; entryHash: string }> {
  const genesis = await auditGenesisHash();
  for (let attempt = 0; attempt < 4; attempt++) {
    const head = await db.prepare('SELECT last_hash FROM audit_chain_head WHERE id = 1').first<{ last_hash: string }>();
    const prevHash = head?.last_hash ?? genesis;
    const entryHash = await auditEntryHash(prevHash, fields);
    try {
      const inserted = await db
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
        )
        .first<{ seq: number }>();
      if (!inserted) throw new Error('audit insert returned no row');
      await db
        .prepare(
          `INSERT INTO audit_chain_head (id, last_hash, updated_at) VALUES (1, ?, ?)
           ON CONFLICT (id) DO UPDATE SET last_hash = excluded.last_hash, updated_at = excluded.updated_at`,
        )
        .bind(entryHash, nowIso())
        .run();
      return { seq: inserted.seq, entryHash };
    } catch (e) {
      // Unique-constraint race on prev_hash/entry_hash: another writer
      // advanced the head first — retry against the new head.
      if (attempt < 3 && /UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))) continue;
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
}

/** Recompute the whole chain from stored columns (same rules as the
 * main stack's verifyAuditChain). */
export async function verifyAuditChain(db: D1Database): Promise<ChainVerification> {
  const genesis = await auditGenesisHash();
  const { results } = await db
    .prepare(
      `SELECT seq, organization_id, actor_type, action, entity_type, entity_id, metadata, prev_hash, entry_hash
         FROM audit_logs ORDER BY seq ASC`,
    )
    .all<Record<string, unknown>>();
  let prev = genesis;
  let chained = 0;
  let legacy = 0;
  let brokenAt: number | null = null;
  for (const row of results) {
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
  const headMatches = chained === 0 ? head === null || head.last_hash === genesis : head?.last_hash === prev;
  return {
    ok: brokenAt === null && headMatches,
    entries: chained,
    legacy_entries: legacy,
    broken_at_seq: brokenAt,
    head_matches: headMatches,
  };
}
