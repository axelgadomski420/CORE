import { appendAudit, nowIso } from './db.js';
import { todayKey } from './missions.js';
import type { Env } from './providers.js';

/**
 * CF-12 — the global D1 write governor (gaps audit 2026-12-15,
 * P1-5: "there is no global governor, each slice budgets only
 * itself" — the 100k rows-written/day Free-plan pool is shared by
 * snapshots, the audit chain (2 rows per entry), mission steps,
 * push deliveries and CORE turns, so one hot slice could starve
 * all the others and the failure would surface in a random module).
 *
 * Design (honest estimation, named as such):
 *  - The governor wraps the D1 binding at every entry point the
 *    Worker controls (fetch, queue, scheduled in src/index.ts; the
 *    CoreBrainDO via its constructor env). Every prepared statement
 *    whose SQL is a write (INSERT/UPDATE/DELETE/REPLACE/DDL) counts
 *    1 per execution; a batch counts its write statements. Reads
 *    are not counted (the read pool is 5M/day, a different budget).
 *  - Counting is buffered per isolate: statements accumulate in a
 *    module-level pending counter and flush to
 *    d1_write_budget_days every FLUSH_EVERY writes (one counter
 *    UPDATE per flush, so the bookkeeping itself costs ~1 row per
 *    FLUSH_EVERY application writes instead of doubling them). An
 *    isolate restart can lose at most FLUSH_EVERY-1 unflushed
 *    writes — the counter is an ESTIMATE with a named error bound,
 *    not a billing ledger. The minute ledger and the audit chain
 *    remain the exact records; the governor only protects the
 *    shared platform pool.
 *  - The governor's own bookkeeping (counter UPDATE, threshold
 *    audit entries) runs on the RAW binding and is excluded from
 *    the count, so the wrapper can never recurse into itself.
 *  - Thresholds: crossing 70% and 90% of the daily limit appends
 *    ONE audit entry per threshold per day (stamped on the counter
 *    row) and Mission Control surfaces the live level.
 *  - At 100% the degradation is per-slice and named, never silent
 *    data loss: writes to DEFERRABLE tables (watch `snapshots` —
 *    a skipped watch cycle is retried by the next cron) are refused
 *    with GovernorDeferredError BEFORE execution; the watch cron
 *    turns that into an audited skip. Everything else — the audit
 *    chain, the minute ledger, packs, approvals, mission state —
 *    is NEVER refused by the governor: correctness of money and
 *    evidence outranks the estimate, and the platform's own hard
 *    limit remains the last line, exactly as documented.
 */

export const D1_WRITE_DAILY_LIMIT_DEFAULT = 90_000;
const FLUSH_EVERY = 10;
/** Tables whose writes may be deferred at 100%: a lost snapshot is
 * re-fetched by the next watch cycle; nothing else qualifies. */
const DEFERRABLE_TABLES = new Set(['snapshots']);
const WRITE_RE = /^\s*(?:--[^\n]*\n\s*)*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;
const TABLE_RE = /(?:\bINTO\b|\bUPDATE\b|\bFROM\b)\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i;

export class GovernorDeferredError extends Error {
  readonly code = 'd1_write_budget_exhausted';
  constructor(message: string) {
    super(message);
    this.name = 'GovernorDeferredError';
  }
}

export function writeDailyLimit(env: Env): number {
  const n = Number(env.D1_WRITES_DAILY_LIMIT);
  return Number.isFinite(n) && n >= 100 ? Math.floor(n) : D1_WRITE_DAILY_LIMIT_DEFAULT;
}

export function isWriteSql(sql: string): boolean {
  return WRITE_RE.test(sql);
}

export function writeTargetTable(sql: string): string | null {
  if (!isWriteSql(sql)) return null;
  const m = TABLE_RE.exec(sql);
  return m ? m[1]!.toLowerCase() : null;
}

// ------------------------------------------------------------ counter (raw db only)
let pendingWrites = 0;
let pendingDay = todayKey();
let cachedLevel: { day: string; fraction: number; at: number } | null = null;

async function flushWrites(raw: D1Database, env: Env): Promise<void> {
  if (pendingWrites <= 0) return;
  const day = pendingDay;
  const n = pendingWrites;
  pendingWrites = 0;
  await raw
    .prepare(
      `INSERT INTO d1_write_budget_days (day, writes, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (day) DO UPDATE SET writes = writes + excluded.writes, updated_at = excluded.updated_at`,
    )
    .bind(day, n, nowIso())
    .run();
  // Threshold stamps: exactly one audit entry per threshold per day.
  const limit = writeDailyLimit(env);
  const row = await raw.prepare('SELECT writes, alert70_at, alert90_at FROM d1_write_budget_days WHERE day = ?').bind(day).first<{ writes: number; alert70_at: string | null; alert90_at: string | null }>();
  if (!row) return;
  cachedLevel = { day, fraction: row.writes / limit, at: Date.now() };
  for (const [fraction, column] of [[0.7, 'alert70_at'], [0.9, 'alert90_at']] as const) {
    if (row.writes >= Math.floor(limit * fraction) && row[column] === null) {
      await raw.prepare(`UPDATE d1_write_budget_days SET ${column} = ? WHERE day = ?`).bind(nowIso(), day).run();
      await appendAudit(raw, {
        organizationId: null,
        actorType: 'system',
        action: 'governor.write_threshold',
        entityType: 'd1_write_budget',
        entityId: day,
        metadata: { day, writes: row.writes, limit, threshold: fraction },
      }).catch(() => undefined);
    }
  }
}

/** Count application writes (buffered; flushes every FLUSH_EVERY).
 * `raw` MUST be the unwrapped binding — the governor never counts
 * through itself. */
export async function recordWrites(raw: D1Database, env: Env, n: number): Promise<void> {
  if (n <= 0) return;
  const day = todayKey();
  if (day !== pendingDay) {
    await flushWrites(raw, env).catch(() => undefined);
    pendingDay = day;
  }
  pendingWrites += n;
  if (pendingWrites >= FLUSH_EVERY) {
    await flushWrites(raw, env).catch(() => undefined);
  }
}

/** Flush the buffered count now (cron/queue ends, tests). */
export async function flushWriteCounter(raw: D1Database, env: Env): Promise<void> {
  await flushWrites(raw, env);
}

export interface WriteBudget {
  day: string;
  writes: number;
  pending: number;
  limit: number;
  fraction: number;
  level: 'ok' | 'warn_70' | 'alert_90' | 'exhausted';
  alert70_at: string | null;
  alert90_at: string | null;
}

export async function getWriteBudget(raw: D1Database, env: Env): Promise<WriteBudget> {
  const day = todayKey();
  const limit = writeDailyLimit(env);
  const row = await raw
    .prepare('SELECT writes, alert70_at, alert90_at FROM d1_write_budget_days WHERE day = ?')
    .bind(day)
    .first<{ writes: number; alert70_at: string | null; alert90_at: string | null }>()
    .catch(() => null);
  const writes = (row?.writes ?? 0) + (pendingDay === day ? pendingWrites : 0);
  const fraction = limit > 0 ? writes / limit : 0;
  return {
    day,
    writes,
    pending: pendingDay === day ? pendingWrites : 0,
    limit,
    fraction: Math.round(fraction * 10000) / 10000,
    level: fraction >= 1 ? 'exhausted' : fraction >= 0.9 ? 'alert_90' : fraction >= 0.7 ? 'warn_70' : 'ok',
    alert70_at: row?.alert70_at ?? null,
    alert90_at: row?.alert90_at ?? null,
  };
}

/** Is the pool exhausted for DEFERRABLE writes? Cached for 15 s per
 * isolate so the hot path costs no extra read per statement; the
 * cache is a latency optimisation on an estimate, not a gate for
 * anything correctness-bearing. */
async function deferrableBlocked(raw: D1Database, env: Env): Promise<boolean> {
  const day = todayKey();
  if (cachedLevel && cachedLevel.day === day && Date.now() - cachedLevel.at < 15_000) {
    return cachedLevel.fraction >= 1;
  }
  const budget = await getWriteBudget(raw, env);
  cachedLevel = { day, fraction: budget.fraction, at: Date.now() };
  return budget.fraction >= 1;
}

// ------------------------------------------------------------ the wrapper
interface StmtLike {
  bind(...values: unknown[]): StmtLike;
  run(): Promise<unknown>;
  first<T = Record<string, unknown>>(col?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  raw<T = unknown>(options?: Record<string, unknown>): Promise<T[]>;
  _sql: string;
  _bound: D1PreparedStatement;
}

function wrapStatement(raw: D1Database, env: Env, stmt: D1PreparedStatement, sql: string): StmtLike {
  const wrapped: StmtLike = {
    _sql: sql,
    _bound: stmt,
    bind(...values: unknown[]) {
      return wrapStatement(raw, env, stmt.bind(...values), sql);
    },
    async run() {
      if (isWriteSql(sql)) {
        const table = writeTargetTable(sql);
        if (table && DEFERRABLE_TABLES.has(table) && (await deferrableBlocked(raw, env))) {
          throw new GovernorDeferredError(
            `D1 write budget exhausted for today; the write to '${table}' is deferred (the owning slice retries later — watch cycles skip with an audit entry)`,
          );
        }
        const out = await stmt.run();
        await recordWrites(raw, env, 1);
        return out;
      }
      return stmt.run();
    },
    async first<T = Record<string, unknown>>(col?: string) {
      // UPDATE ... RETURNING via first() is a write too.
      const write = isWriteSql(sql);
      const out = col !== undefined ? await stmt.first<T>(col) : await stmt.first<T>();
      if (write) await recordWrites(raw, env, 1);
      return out;
    },
    async all<T = Record<string, unknown>>() {
      const write = isWriteSql(sql);
      const out = await stmt.all<T>();
      if (write) await recordWrites(raw, env, 1);
      return out;
    },
    async raw<T = unknown>(options?: Record<string, unknown>) {
      return stmt.raw(options as never) as Promise<T[]>;
    },
  };
  return wrapped;
}

/** Wrap a D1 binding with the write governor. The returned object
 * implements the D1Database surface this codebase uses
 * (prepare/batch/exec/dump-with no-op semantics for dump, which the
 * app never calls). withSession is not used anywhere in the app and
 * throws loudly rather than silently bypassing the governor. */
export function wrapD1Database(raw: D1Database, env: Env): D1Database {
  const wrapped = {
    prepare(sql: string) {
      return wrapStatement(raw, env, raw.prepare(sql), sql);
    },
    async batch(statements: D1PreparedStatement[]) {
      let writes = 0;
      for (const s of statements as unknown as StmtLike[]) {
        if (s && typeof s._sql === 'string' && isWriteSql(s._sql)) {
          const table = writeTargetTable(s._sql);
          if (table && DEFERRABLE_TABLES.has(table) && (await deferrableBlocked(raw, env))) {
            throw new GovernorDeferredError(
              `D1 write budget exhausted for today; a batched write to '${table}' is deferred (the owning slice retries later)`,
            );
          }
          writes++;
        }
      }
      const bound = statements.map((s) => (s as unknown as StmtLike)._bound ?? s);
      const out = await raw.batch(bound as D1PreparedStatement[]);
      if (writes > 0) await recordWrites(raw, env, writes);
      return out;
    },
    async exec(sql: string) {
      const out = await raw.exec(sql);
      const count = sql.split(';').filter((part) => isWriteSql(part)).length;
      if (count > 0) await recordWrites(raw, env, count);
      return out;
    },
    async dump() {
      return raw.dump();
    },
    withSession() {
      throw new Error('governor: D1 sessions are not used in this edition; withSession would bypass write accounting');
    },
  };
  return wrapped as unknown as D1Database;
}

/** Wrap an Env's DB binding (entry points: fetch/queue/scheduled,
 * the CoreBrainDO constructor). Idempotent per object: wrapping an
 * already-wrapped binding returns it unchanged. */
const wrappedMarker = new WeakSet<object>();
export function wrapEnvDb(env: Env): Env {
  if (!env.DB || wrappedMarker.has(env.DB as unknown as object)) return env;
  const wrappedDb = wrapD1Database(env.DB, env);
  wrappedMarker.add(wrappedDb as unknown as object);
  return { ...env, DB: wrappedDb };
}
