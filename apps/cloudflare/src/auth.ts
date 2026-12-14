import { sha256Hex, timingSafeEqualHex } from './util.js';

/**
 * API-key auth for the Cloudflare slice — a port of the Stage 8 pattern
 * (apps/api/src/modules/integrations/service.ts):
 *  - raw key format `rdr_<8 hex>.<32-byte base64url secret>`, shown once
 *    at creation (creation itself is out of band in this slice — there
 *    are no user sessions here; see CLOUDFLARE_ARCHITECTURE.md);
 *  - only the SHA-256 hash (WebCrypto) and the non-secret prefix are
 *    stored; candidates are compared in constant time;
 *  - revoked/expired keys are rejected on every call;
 *  - scopes are per-resource read/write strings (e.g. `watch:read`).
 *
 * Rate limiting difference (named): the main stack counts in-process;
 * here the counter is per-isolate in-memory — a soft guard only. The
 * platform-correct free answer is a Durable Object counter (SQLite DO
 * is available on the Free plan); it is documented in the architecture
 * doc and intentionally not part of this slice.
 */

export interface ApiKeyContext {
  keyId: string;
  organizationId: string;
  scopes: string[];
  keyName: string;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function apiKeyPrefix(raw: string): string | null {
  const match = /^rdr_([0-9a-f]{8})\./.exec(raw);
  return match ? `rdr_${match[1]}` : null;
}

interface KeyRow {
  id: string;
  organization_id: string;
  name: string;
  key_hash: string;
  scopes: string;
  rate_limit_per_minute: number;
  expires_at: string | null;
  revoked_at: string | null;
}

const buckets = new Map<string, { count: number; resetAt: number }>();

function consumeRateLimit(keyId: string, limitPerMinute: number): void {
  const now = Date.now();
  let bucket = buckets.get(keyId);
  if (!bucket || bucket.resetAt < now) {
    bucket = { count: 0, resetAt: now + 60_000 };
    buckets.set(keyId, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limitPerMinute) {
    throw new HttpError(429, 'rate_limited', 'API key rate limit exceeded (per-isolate counter)');
  }
}

export async function requireApiKey(db: D1Database, req: Request, requiredScope: string): Promise<ApiKeyContext> {
  const header = req.headers.get('authorization');
  if (!header || !header.startsWith('Bearer ')) {
    throw new HttpError(401, 'unauthorized', 'API key required (Authorization: Bearer <key>)');
  }
  const raw = header.slice('Bearer '.length).trim();
  const prefix = apiKeyPrefix(raw);
  if (!prefix) throw new HttpError(401, 'unauthorized', 'Invalid API key format');
  const { results } = await db
    .prepare('SELECT * FROM api_keys WHERE key_prefix = ?')
    .bind(prefix)
    .all<KeyRow>();
  const presented = await sha256Hex(raw);
  const row = results.find((r) => timingSafeEqualHex(r.key_hash, presented));
  if (!row) throw new HttpError(401, 'unauthorized', 'Invalid API key');
  if (row.revoked_at) throw new HttpError(401, 'unauthorized', 'API key has been revoked');
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    throw new HttpError(401, 'unauthorized', 'API key has expired');
  }
  consumeRateLimit(row.id, row.rate_limit_per_minute);
  const scopes = JSON.parse(row.scopes) as string[];
  if (!scopes.includes(requiredScope)) {
    throw new HttpError(403, 'insufficient_scope', `API key lacks the required scope '${requiredScope}'`);
  }
  await db
    .prepare('UPDATE api_keys SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?')
    .bind(new Date().toISOString(), row.id)
    .run();
  return { keyId: row.id, organizationId: row.organization_id, scopes, keyName: row.name };
}
