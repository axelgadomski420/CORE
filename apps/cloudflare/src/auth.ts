import type { Env } from './providers.js';
import type { RateLimitResult } from './ratelimit.js';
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
 * Rate limiting (Stage CF-2): counted by a SQLite-backed Durable
 * Object, one object per API key (src/ratelimit.ts) — atomic under
 * parallel requests, unlike the CF-1 per-isolate counter. The
 * per-isolate counter remains ONLY as a named fallback for contexts
 * where the RATE_LIMITER binding is absent (hand-built envs in unit
 * tests); production wrangler.toml always binds the DO, and the
 * fallback's 429 message says it is the fallback, so the degradation
 * is never silent.
 */

export interface ApiKeyContext {
  keyId: string;
  organizationId: string;
  scopes: string[];
  keyName: string;
  /** CF-8: the Brain application this key acts for (migration 0009).
   * Null only for a key row written before the column existed and
   * not yet lazily attached by src/brain.ts. */
  applicationId: string | null;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public headers?: Record<string, string>,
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
  application_id?: string | null;
}

const buckets = new Map<string, { count: number; resetAt: number }>();

/** CF-1 per-isolate counter — FALLBACK ONLY, used when the
 * RATE_LIMITER Durable Object binding is absent (unit-test envs).
 * Production always binds the DO (wrangler.toml); this path is named
 * in its error message so it can never pass for the real counter. */
function consumeRateLimitPerIsolateFallback(keyId: string, limitPerMinute: number): void {
  const now = Date.now();
  let bucket = buckets.get(keyId);
  if (!bucket || bucket.resetAt < now) {
    bucket = { count: 0, resetAt: now + 60_000 };
    buckets.set(keyId, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limitPerMinute) {
    throw new HttpError(429, 'rate_limited', 'API key rate limit exceeded (per-isolate FALLBACK counter — RATE_LIMITER binding missing)', {
      'retry-after': String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))),
    });
  }
}

async function consumeRateLimit(env: Env, keyId: string, limitPerMinute: number): Promise<void> {
  if (env.RATE_LIMITER) {
    const stub = env.RATE_LIMITER.getByName(keyId) as unknown as {
      consume(limit: number, nowMs: number): Promise<RateLimitResult>;
    };
    const result = await stub.consume(limitPerMinute, Date.now());
    if (!result.allowed) {
      throw new HttpError(429, 'rate_limited', 'API key rate limit exceeded (Durable Object counter)', {
        'retry-after': String(result.retry_after_seconds),
      });
    }
    return;
  }
  consumeRateLimitPerIsolateFallback(keyId, limitPerMinute);
}

export async function requireApiKey(env: Env, req: Request, requiredScope: string): Promise<ApiKeyContext> {
  const db = env.DB;
  const header = req.headers.get('authorization');
  if (!header || !header.startsWith('Bearer ')) {
    throw new HttpError(401, 'unauthorized', 'API key required (Authorization: Bearer <key>)');
  }
  const raw = header.slice('Bearer '.length).trim();
  // CF-21: an ecosystem session token (`eco_…`, src/accounts.ts) is a
  // first-class credential: it resolves to the account's personal key
  // row and from there behaves exactly like that key — same scopes,
  // same rate limiter, same last_used bookkeeping. The owner's rdr_
  // keys and the admin gate are untouched (ecosystem keys never carry
  // the 'admin' scope). Imported lazily to keep the module graph
  // acyclic (accounts.ts builds on this module's HttpError).
  if (raw.startsWith('eco_')) {
    const { resolveSessionAccount, sessionKeyContext } = await import('./accounts.js');
    const account = await resolveSessionAccount(env, raw);
    if (!account) throw new HttpError(401, 'unauthorized', 'Sesja ekosystemu wygasła albo nie istnieje — zaloguj się ponownie.');
    const ctx = await sessionKeyContext(env, account);
    if (!ctx) throw new HttpError(401, 'unauthorized', 'Konto ekosystemu nie ma aktywnego klucza osobistego.');
    await consumeRateLimit(env, ctx.keyId, 600);
    if (!ctx.scopes.includes(requiredScope)) {
      throw new HttpError(403, 'insufficient_scope', `API key lacks the required scope '${requiredScope}'`);
    }
    await db
      .prepare('UPDATE api_keys SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?')
      .bind(new Date().toISOString(), ctx.keyId)
      .run();
    return ctx;
  }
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
  await consumeRateLimit(env, row.id, row.rate_limit_per_minute);
  const scopes = JSON.parse(row.scopes) as string[];
  if (!scopes.includes(requiredScope)) {
    throw new HttpError(403, 'insufficient_scope', `API key lacks the required scope '${requiredScope}'`);
  }
  await db
    .prepare('UPDATE api_keys SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?')
    .bind(new Date().toISOString(), row.id)
    .run();
  return { keyId: row.id, organizationId: row.organization_id, scopes, keyName: row.name, applicationId: row.application_id ?? null };
}
