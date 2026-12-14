import { timingSafeEqual } from 'node:crypto';
import type { ApiScope } from '@radar/contracts';
import { ApiError, apiKeyPrefix, err, hashToken } from '@radar/domain';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '../../db/pool.js';

/**
 * Stage 8 integration auth: API keys are a SEPARATE auth path from user
 * sessions. A key belongs to one integration app in one organization, its
 * secret is stored only as a SHA-256 hash (session-token pattern), and it
 * may call ONLY /v1/integration/* — sensitive surfaces (organization
 * settings, model policies, budgets, approvals, key management) have no
 * scope at all and are additionally fenced by the guard below.
 */

export interface ApiKeyContext {
  keyId: string;
  appId: string;
  organizationId: string;
  scopes: string[];
  createdBy: string;
  keyName: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    apiKey?: ApiKeyContext;
  }
}

export function isApiKeyRequest(req: FastifyRequest): boolean {
  const auth = req.headers.authorization;
  return typeof auth === 'string' && auth.startsWith('Bearer rdr_');
}

/**
 * Fence: any request carrying an API key outside /v1/integration/* is
 * rejected with 403 — including session routes, management routes
 * (/v1/integrations/*) and every sensitive surface. Registered globally;
 * session-cookie requests are unaffected.
 */
export function registerApiKeyGuard(app: FastifyInstance): void {
  app.addHook('preHandler', async (req) => {
    if (!isApiKeyRequest(req)) return;
    const path = req.url.split('?')[0]!;
    if (path.startsWith('/v1/integration/')) return;
    throw new ApiError(
      'api_key_surface_forbidden',
      'API keys may only call /v1/integration/* endpoints; this surface is not available to API keys',
      403,
    );
  });
}

interface Bucket {
  count: number;
  resetAt: number;
}
const keyBuckets = new Map<string, Bucket>();

function consumeKeyRateLimit(keyId: string, limitPerMinute: number): void {
  const now = Date.now();
  let bucket = keyBuckets.get(keyId);
  if (!bucket || bucket.resetAt < now) {
    bucket = { count: 0, resetAt: now + 60_000 };
    keyBuckets.set(keyId, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limitPerMinute) throw err.rateLimited('API key rate limit exceeded');
}

interface KeyRow {
  id: string;
  app_id: string;
  organization_id: string;
  name: string;
  key_hash: string;
  scopes: string[];
  rate_limit_per_minute: number;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_by: string;
  app_status: string;
}

/** Authenticate the Bearer API key and enforce the required scope. */
export function requireApiKey(db: Db, requiredScope: ApiScope) {
  return async (req: FastifyRequest): Promise<void> => {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw err.unauthorized('API key required (Authorization: Bearer <key>)');
    }
    const raw = header.slice('Bearer '.length).trim();
    const prefix = apiKeyPrefix(raw);
    if (!prefix) throw err.unauthorized('Invalid API key format');
    const rows = await db.query<KeyRow>(
      `SELECT k.id, k.app_id, k.organization_id, k.name, k.key_hash, k.scopes,
              k.rate_limit_per_minute, k.expires_at, k.revoked_at, k.created_by,
              a.status AS app_status
         FROM api_keys k
         JOIN integration_apps a
           ON a.id = k.app_id AND a.organization_id = k.organization_id
        WHERE k.key_prefix = $1`,
      [prefix],
    );
    const presented = Buffer.from(hashToken(raw), 'hex');
    const row = rows.rows.find((r) => {
      const stored = Buffer.from(r.key_hash, 'hex');
      return stored.length === presented.length && timingSafeEqual(stored, presented);
    });
    if (!row) throw err.unauthorized('Invalid API key');
    if (row.revoked_at) throw err.unauthorized('API key has been revoked');
    if (row.expires_at && row.expires_at.getTime() < Date.now()) throw err.unauthorized('API key has expired');
    if (row.app_status !== 'active') throw err.unauthorized('Integration app is disabled');
    consumeKeyRateLimit(row.id, row.rate_limit_per_minute);
    if (!row.scopes.includes(requiredScope)) {
      throw new ApiError('insufficient_scope', `API key lacks the required scope '${requiredScope}'`, 403, {
        required_scope: requiredScope,
        granted_scopes: row.scopes,
      });
    }
    req.apiKey = {
      keyId: row.id,
      appId: row.app_id,
      organizationId: row.organization_id,
      scopes: row.scopes,
      createdBy: row.created_by,
      keyName: row.name,
    };
    // Usage audit: last use + counter on the key row itself (never the
    // secret). Fire-and-forget: a bookkeeping failure must not fail the
    // caller's request.
    void db
      .query('UPDATE api_keys SET last_used_at = now(), usage_count = usage_count + 1 WHERE id = $1', [row.id])
      .catch(() => undefined);
  };
}
