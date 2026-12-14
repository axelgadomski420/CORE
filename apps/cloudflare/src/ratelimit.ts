import { DurableObject } from 'cloudflare:workers';
import type { Env } from './providers.js';

/**
 * Per-API-key rate limiter as a Durable Object (Stage CF-2).
 *
 * Why a DO: the CF-1 counter was per-isolate in-memory — every new
 * isolate restarted the budget, so it was a soft guard only (named as
 * such). A Durable Object is the platform-correct counter: one object
 * per API key (`idFromName(keyId)`), single-threaded, so the
 * increment-and-check below is atomic under any amount of parallel
 * requests — no locks, no races. On the Free plan only SQLite-backed
 * DOs exist, which is what wrangler.toml declares
 * (`new_sqlite_classes`); the window counters live in the object's own
 * SQLite storage, not in D1.
 *
 * Window semantics match the main stack: a fixed 60-second window,
 * `limit` requests per window (per-key limit from the api_keys row,
 * 600/min by default), over-limit requests still count (same behaviour
 * as the in-process counter they replace). `nowMs` is a parameter —
 * not read from the clock inside — so tests can inject time and prove
 * the window reset deterministically.
 */

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  window_start: number;
  reset_at: number;
  retry_after_seconds: number;
}

export const RATE_LIMIT_WINDOW_MS = 60_000;

export class RateLimiter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS windows (window_start INTEGER PRIMARY KEY, count INTEGER NOT NULL)',
      );
    });
  }

  async consume(limit: number, nowMs: number): Promise<RateLimitResult> {
    const windowStart = Math.floor(nowMs / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    const rows = this.ctx.storage.sql
      .exec<{ count: number }>(
        `INSERT INTO windows (window_start, count) VALUES (?, 1)
         ON CONFLICT (window_start) DO UPDATE SET count = count + 1
         RETURNING count`,
        windowStart,
      )
      .toArray();
    const count = rows[0]?.count ?? 1;
    // Only the current window is ever consulted again; drop older rows
    // so the object's storage stays at one row per key in practice.
    this.ctx.storage.sql.exec('DELETE FROM windows WHERE window_start < ?', windowStart);
    const resetAt = windowStart + RATE_LIMIT_WINDOW_MS;
    return {
      allowed: count <= limit,
      count,
      limit,
      window_start: windowStart,
      reset_at: resetAt,
      retry_after_seconds: Math.max(1, Math.ceil((resetAt - nowMs) / 1000)),
    };
  }
}
