import { createHash } from 'node:crypto';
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

/** Append-only audit (SECURITY.md §2, DATABASE.md §2.7). Metadata must never contain secrets. */
export async function writeAudit(db: pg.Pool | pg.PoolClient, entry: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (organization_id, user_id, actor_type, action, entity_type, entity_id, metadata, ip_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      entry.organizationId ?? null,
      entry.userId ?? null,
      entry.actorType ?? 'user',
      entry.action,
      entry.entityType ?? '',
      entry.entityId ?? null,
      JSON.stringify(entry.metadata ?? {}),
      entry.ipHash ?? null,
    ],
  );
}
