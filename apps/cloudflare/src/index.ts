import { HttpError, requireApiKey, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso, verifyAuditChain } from './db.js';
import { fetchBzp, fetchEli, fetchGdelt, fetchHackerNews, fetchKrs, fetchNbp, type Env } from './providers.js';
import { runDueChecks, runWatchCheck, type WatchRow } from './watch.js';

/**
 * RADAR — Cloudflare edition slice (Stage CF-1).
 *
 * The monitoring heart of RADAR as a single Worker:
 *  - scheduled() (Cron Trigger): due WATCH checks -> snapshot/diff/alert;
 *  - fetch(): a small HTTP API authorized by Stage 8 API keys.
 *
 * There are NO user sessions in this slice (named degradation): key
 * creation/revocation is out of band (wrangler d1 / the main stack's
 * integration admin), exactly as documented in
 * docs/CLOUDFLARE_ARCHITECTURE.md. Errors use the main stack's shape:
 * { error: { code, message } }.
 */

export type { Env };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return json({ error: { code: e.code, message: e.message } }, e.status);
  const message = e instanceof Error ? e.message : String(e);
  return json({ error: { code: 'internal_error', message } }, 500);
}

const WATCH_TYPES = ['url', 'rss', 'krs', 'eli', 'bzp', 'gdelt', 'nbp', 'hackernews'] as const;

function watchDto(w: WatchRow & Record<string, unknown>): Record<string, unknown> {
  return {
    id: w.id,
    type: w.type,
    target_ref: w.target_ref,
    title: w.title,
    schedule_minutes: w.schedule_minutes,
    significance_threshold: w.significance_threshold,
    status: w.status,
    last_run_at: w.last_run_at ?? null,
    next_run_at: w.next_run_at,
    last_hash: w.last_hash ?? null,
    last_error: w.last_error ?? null,
    created_at: w.created_at,
  };
}

async function loadWatch(db: D1Database, orgId: string, id: string): Promise<WatchRow & Record<string, unknown>> {
  const row = await db
    .prepare('SELECT * FROM watch_targets WHERE organization_id = ? AND id = ?')
    .bind(orgId, id)
    .first<WatchRow & Record<string, unknown>>();
  if (!row) throw new HttpError(404, 'not_found', 'Watch target not found');
  return row;
}

/** Lightweight live probe per source, used by POST /v1/sources/:id/verify.
 * Each probe is one real request against the provider's public API. */
async function probeSource(env: Env, sourceId: string): Promise<void> {
  switch (sourceId) {
    case 'krs':
      await fetchKrs(env, '0000028860'); // ORLEN S.A. — the Stage 5 live-check fixture
      return;
    case 'eli':
      await fetchEli(env, 'kodeks');
      return;
    case 'bzp':
      await fetchBzp(env, '');
      return;
    case 'gdelt':
      await fetchGdelt(env, 'Poland');
      return;
    case 'nbp':
      await fetchNbp(env, 'EUR');
      return;
    case 'hackernews':
      await fetchHackerNews(env, '');
      return;
    default:
      throw new HttpError(400, 'no_probe', `Source '${sourceId}' has no standalone probe; it is verified by watch runs`);
  }
}

async function handleFetch(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/$/, '') || '/';
  const method = req.method;
  const db = env.DB;

  try {
    // ---------------------------------------------------------- health
    if (path === '/healthz' && method === 'GET') {
      return json({ status: 'ok', runtime: 'cloudflare-workers', version: env.APP_VERSION ?? '0.1.0-cf1' });
    }
    if (path === '/readyz' && method === 'GET') {
      try {
        const one = await db.prepare('SELECT 1 AS one').first<{ one: number }>();
        const tables = await db
          .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('watch_targets','snapshots','alerts','api_keys','audit_logs','sources')")
          .first<{ n: number }>();
        const ready = one?.one === 1 && (tables?.n ?? 0) === 6;
        return json(
          { status: ready ? 'ready' : 'not_ready', db: one?.one === 1, schema_tables: tables?.n ?? 0 },
          ready ? 200 : 503,
        );
      } catch (e) {
        return json({ status: 'not_ready', db: false, error: e instanceof Error ? e.message : String(e) }, 503);
      }
    }

    // ---------------------------------------------------------- sources
    if (path === '/v1/sources' && method === 'GET') {
      await requireApiKey(db, req, 'sources:read');
      const { results } = await db.prepare('SELECT * FROM sources ORDER BY id ASC').all<Record<string, unknown>>();
      return json({ items: results });
    }
    const verifyMatch = /^\/v1\/sources\/([a-z0-9-]+)\/verify$/.exec(path);
    if (verifyMatch && method === 'POST') {
      const key = await requireApiKey(db, req, 'sources:write');
      const sourceId = verifyMatch[1]!;
      const source = await db.prepare('SELECT id FROM sources WHERE id = ?').bind(sourceId).first();
      if (!source) throw new HttpError(404, 'not_found', 'Source not found');
      const started = Date.now();
      try {
        await probeSource(env, sourceId);
        await db
          .prepare('UPDATE sources SET last_checked_at = ?, last_status = ?, last_latency_ms = ?, last_error = NULL WHERE id = ?')
          .bind(nowIso(), 'connected', Date.now() - started, sourceId)
          .run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'source.verify',
          entityType: 'source',
          entityId: sourceId,
          metadata: { ok: true },
        });
        return json({ id: sourceId, ok: true, latency_ms: Date.now() - started });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await db
          .prepare('UPDATE sources SET last_checked_at = ?, last_status = ?, last_latency_ms = NULL, last_error = ? WHERE id = ?')
          .bind(nowIso(), 'error', message.slice(0, 500), sourceId)
          .run();
        return json({ id: sourceId, ok: false, error: message }, 502);
      }
    }

    // ---------------------------------------------------------- watch CRUD
    if (path === '/v1/watch' && method === 'GET') {
      const key = await requireApiKey(db, req, 'watch:read');
      const { results } = await db
        .prepare('SELECT * FROM watch_targets WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(key.organizationId)
        .all<WatchRow & Record<string, unknown>>();
      return json({ items: results.map(watchDto) });
    }
    if (path === '/v1/watch' && method === 'POST') {
      const key = await requireApiKey(db, req, 'watch:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const type = String(body['type'] ?? '');
      const targetRef = String(body['target_ref'] ?? '').trim();
      if (!WATCH_TYPES.includes(type as (typeof WATCH_TYPES)[number])) {
        throw new HttpError(400, 'invalid_type', `type must be one of: ${WATCH_TYPES.join(', ')}`);
      }
      if (!targetRef) throw new HttpError(400, 'invalid_target', 'target_ref is required');
      const scheduleMinutes = Math.max(5, Math.floor(Number(body['schedule_minutes'] ?? 60)) || 60);
      const thresholdRaw = Number(body['significance_threshold'] ?? 0);
      const threshold = Number.isFinite(thresholdRaw) ? Math.min(1, Math.max(0, thresholdRaw)) : 0;
      const id = newId();
      const now = nowIso();
      await db
        .prepare(
          `INSERT INTO watch_targets (id, organization_id, type, target_ref, title, schedule_minutes, significance_threshold, status, next_run_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .bind(id, key.organizationId, type, targetRef, String(body['title'] ?? ''), scheduleMinutes, threshold, now, now)
        .run();
      await appendAudit(db, {
        organizationId: key.organizationId,
        actorType: 'api_key',
        action: 'watch.create',
        entityType: 'watch',
        entityId: id,
        metadata: { type, target_ref: targetRef },
      });
      const created = await loadWatch(db, key.organizationId, id);
      return json(watchDto(created), 201);
    }
    const watchMatch = /^\/v1\/watch\/([0-9a-f-]{36})(?:\/(pause|resume|check|snapshots))?$/.exec(path);
    if (watchMatch) {
      const id = watchMatch[1]!;
      const action = watchMatch[2];
      if (method === 'GET' && !action) {
        const key = await requireApiKey(db, req, 'watch:read');
        return json(watchDto(await loadWatch(db, key.organizationId, id)));
      }
      if (method === 'GET' && action === 'snapshots') {
        const key = await requireApiKey(db, req, 'watch:read');
        await loadWatch(db, key.organizationId, id);
        const { results } = await db
          .prepare('SELECT id, content_hash, summary, fetched_at FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 100')
          .bind(id)
          .all<Record<string, unknown>>();
        return json({ items: results });
      }
      if (method === 'POST' && (action === 'pause' || action === 'resume')) {
        const key = await requireApiKey(db, req, 'watch:write');
        await loadWatch(db, key.organizationId, id);
        const status = action === 'pause' ? 'paused' : 'active';
        await db
          .prepare('UPDATE watch_targets SET status = ?, next_run_at = ? WHERE id = ?')
          .bind(status, action === 'resume' ? nowIso() : (await loadWatch(db, key.organizationId, id)).next_run_at, id)
          .run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: `watch.${action}`,
          entityType: 'watch',
          entityId: id,
          metadata: {},
        });
        return json(watchDto(await loadWatch(db, key.organizationId, id)));
      }
      if (method === 'POST' && action === 'check') {
        const key = await requireApiKey(db, req, 'watch:write');
        await loadWatch(db, key.organizationId, id);
        const result = await runWatchCheck(env, id);
        return json(result, result.status === 'error' ? 502 : 200);
      }
      if (method === 'DELETE' && !action) {
        const key = await requireApiKey(db, req, 'watch:write');
        await loadWatch(db, key.organizationId, id);
        await db.prepare('DELETE FROM watch_targets WHERE id = ?').bind(id).run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'watch.delete',
          entityType: 'watch',
          entityId: id,
          metadata: {},
        });
        return json({ deleted: true });
      }
    }

    // ---------------------------------------------------------- alerts
    if (path === '/v1/alerts' && method === 'GET') {
      const key = await requireApiKey(db, req, 'alerts:read');
      const { results } = await db
        .prepare(
          `SELECT a.id, a.watch_id, a.change_type, a.diff, a.status, a.created_at, w.type AS watch_type, w.target_ref
             FROM alerts a JOIN watch_targets w ON w.id = a.watch_id
            WHERE a.organization_id = ? ORDER BY a.created_at DESC LIMIT 100`,
        )
        .bind(key.organizationId)
        .all<Record<string, unknown>>();
      return json({
        items: results.map((r) => ({ ...r, diff: JSON.parse(String(r['diff'] ?? '{}')) })),
      });
    }

    // ---------------------------------------------------------- audit
    if (path === '/v1/audit/verify' && method === 'GET') {
      await requireApiKey(db, req, 'audit:read');
      const verification = await verifyAuditChain(db);
      return json(verification, verification.ok ? 200 : 409);
    }

    throw new HttpError(404, 'not_found', `No route for ${method} ${path}`);
  } catch (e) {
    return errorResponse(e);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return handleFetch(req, env);
  },

  /** Cron Trigger entry point (wrangler.toml [triggers]): run due WATCH
   * checks. Errors are logged, never thrown into the scheduler. */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const summary = await runDueChecks(env);
        console.log(`radar-cf cron: processed=${summary.processed} alerts=${summary.alerts} errors=${summary.errors}`);
        if (summary.processed > 0) {
          await appendAudit(env.DB, {
            actorType: 'system',
            action: 'cron.watch_checks',
            entityType: 'cron',
            entityId: 'watch',
            metadata: { ...summary },
          }).catch((e: unknown) => console.error('radar-cf cron audit failed:', e instanceof Error ? e.message : String(e)));
        }
      })(),
    );
  },
};
