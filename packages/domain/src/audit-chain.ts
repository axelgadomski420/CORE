import { createHash } from 'node:crypto';

/**
 * Audit hash chain (post-Stage-8 audit, finding G9 / pattern S13).
 *
 * Every audit entry written after migration 0010 commits to the hash of
 * the previous entry: entry_hash = sha256(prev_hash || '|' || canonical),
 * where `canonical` is the field serialization produced by
 * auditCanonicalBody(). The insert is a SINGLE statement that locks the
 * audit_chain_head row FOR UPDATE, so concurrent writers serialize on it
 * and the chain cannot fork — regardless of whether the caller is the
 * API (pool or in-transaction client) or the worker engine.
 *
 * Verification recomputes the chain from the stored columns; the
 * canonical form is built from JSON-normalized values with recursively
 * sorted object keys, so a row read back from jsonb canonicalizes to
 * exactly the string that was hashed at insert time.
 */

export const AUDIT_CHAIN_GENESIS_SEED = 'radar:audit-chain:genesis:v1';
export const AUDIT_CHAIN_GENESIS_HASH = createHash('sha256').update(AUDIT_CHAIN_GENESIS_SEED).digest('hex');

export interface AuditChainFields {
  organizationId?: string | null;
  userId?: string | null;
  actorType: string;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown> | null;
  ipHash?: string | null;
}

/** JSON-normalize (exactly what a jsonb round-trip preserves) and then
 * stringify with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  const normalized: unknown = JSON.parse(JSON.stringify(value ?? null));
  return stableStringify(normalized);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(',')}}`;
}

/** The canonical body hashed into the chain (prev_hash is prepended by
 * the SQL statement, not included here). */
export function auditCanonicalBody(fields: AuditChainFields): string {
  return [
    fields.organizationId ?? '',
    fields.userId ?? '',
    fields.actorType,
    fields.action,
    fields.entityType ?? '',
    fields.entityId ?? '',
    canonicalJson(fields.metadata ?? {}),
    fields.ipHash ?? '',
  ].join('|');
}

export function auditEntryHash(prevHash: string, fields: AuditChainFields): string {
  return createHash('sha256').update(`${prevHash}|${auditCanonicalBody(fields)}`).digest('hex');
}

/**
 * The chained insert. $1..$8 are the audit columns, $9 the canonical
 * body. digest() is pgcrypto's (migration 0001). The `upd` CTE always
 * executes (data-modifying CTE), advancing the head to the new entry's
 * hash inside the same statement/transaction as the insert.
 */
export const AUDIT_CHAIN_INSERT_SQL = `
WITH prev AS (
  SELECT last_hash FROM audit_chain_head WHERE id = 1 FOR UPDATE
),
calc AS (
  SELECT prev.last_hash AS prev_hash,
         encode(digest(prev.last_hash || '|' || $9, 'sha256'), 'hex') AS entry_hash
    FROM prev
),
upd AS (
  UPDATE audit_chain_head AS h
     SET last_hash = c.entry_hash, updated_at = now()
    FROM calc AS c
   WHERE h.id = 1
  RETURNING h.id
)
INSERT INTO audit_logs (organization_id, user_id, actor_type, action, entity_type, entity_id, metadata, ip_hash, prev_hash, entry_hash)
SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8, c.prev_hash, c.entry_hash
  FROM calc AS c`;

export function buildChainedAuditInsert(fields: AuditChainFields): { text: string; values: unknown[] } {
  return {
    text: AUDIT_CHAIN_INSERT_SQL,
    values: [
      fields.organizationId ?? null,
      fields.userId ?? null,
      fields.actorType,
      fields.action,
      fields.entityType ?? '',
      fields.entityId ?? null,
      JSON.stringify(fields.metadata ?? {}),
      fields.ipHash ?? null,
      auditCanonicalBody(fields),
    ],
  };
}
