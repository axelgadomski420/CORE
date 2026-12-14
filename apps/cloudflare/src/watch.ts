import { appendAudit, newId, nowIso } from './db.js';
import {
  fetchBzp,
  fetchEli,
  fetchGdelt,
  fetchHackerNews,
  fetchKrs,
  fetchNbp,
  fetchRss,
  fetchWebPage,
  withHealth,
  type Env,
  type WatchContent,
} from './providers.js';
import { lineDiff, sha256Hex, structuredDiff } from './util.js';

/**
 * RADAR WATCH on Cloudflare — port of apps/worker/src/watch.ts (Stage 5):
 * fetch -> hash -> snapshot -> diff -> deduplicated alert. Same rules:
 * the baseline snapshot never alerts; an alert fires only when the
 * change ratio reaches the target's significance threshold; the dedupe
 * key is sha256(watchId:prevHash:newHash) and alerts are unique on
 * (watch_id, dedupe_key).
 *
 * Difference (named): the PG worker is a long-running loop fed by a job
 * queue; here a Cron Trigger (every 15 min) invokes runDueChecks, which
 * processes due targets inline, bounded per invocation to respect the
 * Free-plan subrequest (50) and CPU limits.
 */

export interface WatchRow {
  id: string;
  organization_id: string;
  type: string;
  target_ref: string;
  title: string;
  schedule_minutes: number;
  significance_threshold: number;
  status: string;
  last_hash: string | null;
}

export interface WatchCheckResult {
  status: 'baseline' | 'changed' | 'unchanged' | 'error';
  alert_id?: string;
  error?: string;
}

async function fetchWatchContent(env: Env, watch: WatchRow): Promise<WatchContent & { latencyMs?: number }> {
  switch (watch.type) {
    case 'url':
      return withHealth(env.DB, 'web-fetch', async () => {
        const started = Date.now();
        const value = await fetchWebPage(env, watch.target_ref);
        return { value, latencyMs: Date.now() - started };
      });
    case 'rss':
      return withHealth(env.DB, 'rss', async () => {
        const started = Date.now();
        const value = await fetchRss(env, watch.target_ref);
        return { value, latencyMs: Date.now() - started };
      });
    case 'krs':
      return withHealth(env.DB, 'krs', async () => {
        const started = Date.now();
        const value = await fetchKrs(env, watch.target_ref);
        return { value, latencyMs: Date.now() - started };
      });
    case 'eli': {
      const r = await withHealth(env.DB, 'eli', async () => {
        const value = await fetchEli(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'bzp': {
      const r = await withHealth(env.DB, 'bzp', async () => {
        const value = await fetchBzp(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'gdelt': {
      const r = await withHealth(env.DB, 'gdelt', async () => {
        const value = await fetchGdelt(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'nbp': {
      const r = await withHealth(env.DB, 'nbp', async () => {
        const value = await fetchNbp(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'hackernews': {
      const r = await withHealth(env.DB, 'hackernews', async () => {
        const value = await fetchHackerNews(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    default:
      throw new Error(`unknown watch type: ${watch.type}`);
  }
}

export async function runWatchCheck(env: Env, watchId: string): Promise<WatchCheckResult> {
  const db = env.DB;
  const watch = await db.prepare('SELECT * FROM watch_targets WHERE id = ?').bind(watchId).first<WatchRow>();
  if (!watch) throw new Error(`watch ${watchId} not found`);
  const nextRun = new Date(Date.now() + watch.schedule_minutes * 60_000).toISOString();
  try {
    const { content, summary } = await fetchWatchContent(env, watch);
    const hash = await sha256Hex(content);
    const prev = await db
      .prepare('SELECT content, content_hash FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(watchId)
      .first<{ content: string; content_hash: string }>();
    await db
      .prepare('INSERT INTO snapshots (id, watch_id, organization_id, content_hash, summary, content, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), watchId, watch.organization_id, hash, JSON.stringify(summary).slice(0, 1000), content.slice(0, 200_000), nowIso())
      .run();
    let result: WatchCheckResult = { status: prev ? 'unchanged' : 'baseline' };
    if (prev && prev.content_hash !== hash) {
      const structured = structuredDiff(prev.content ?? '', content);
      const diff = structured ?? lineDiff(prev.content ?? '', content);
      if (diff.ratio >= Number(watch.significance_threshold)) {
        const dedupeKey = await sha256Hex(`${watchId}:${prev.content_hash}:${hash}`);
        const alertId = newId();
        const inserted = await db
          .prepare(
            `INSERT INTO alerts (id, watch_id, organization_id, dedupe_key, change_type, diff, created_at)
             VALUES (?, ?, ?, ?, 'content_changed', ?, ?) ON CONFLICT (watch_id, dedupe_key) DO NOTHING RETURNING id`,
          )
          .bind(
            alertId,
            watchId,
            watch.organization_id,
            dedupeKey,
            JSON.stringify(structured ? { kind: 'structured', ...structured } : { kind: 'text', ...diff }),
            nowIso(),
          )
          .first<{ id: string }>();
        result = { status: 'changed', alert_id: inserted?.id };
        if (inserted) {
          await appendAudit(db, {
            organizationId: watch.organization_id,
            actorType: 'system',
            action: 'watch.alert',
            entityType: 'alert',
            entityId: inserted.id,
            metadata: { watch_id: watchId, dedupe_key: dedupeKey },
          });
        }
      } else {
        result = { status: 'changed' };
      }
    }
    await db
      .prepare('UPDATE watch_targets SET last_run_at = ?, last_hash = ?, last_error = NULL, next_run_at = ? WHERE id = ?')
      .bind(nowIso(), hash, nextRun, watchId)
      .run();
    return result;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db
      .prepare('UPDATE watch_targets SET last_run_at = ?, last_error = ?, next_run_at = ? WHERE id = ?')
      .bind(nowIso(), message.slice(0, 1000), nextRun, watchId)
      .run();
    return { status: 'error', error: message };
  }
}

/** Cron entry point: process due active targets, bounded per run. Each
 * check costs ~1 subrequest (+ D1 calls); 20 targets stay well inside
 * the Free plan's 50 subrequests per invocation. */
export async function runDueChecks(env: Env, limit = 20): Promise<{ processed: number; alerts: number; errors: number }> {
  const { results } = await env.DB
    .prepare("SELECT id FROM watch_targets WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?")
    .bind(nowIso(), limit)
    .all<{ id: string }>();
  let alerts = 0;
  let errors = 0;
  for (const row of results) {
    const result = await runWatchCheck(env, row.id);
    if (result.alert_id) alerts += 1;
    if (result.status === 'error') errors += 1;
  }
  return { processed: results.length, alerts, errors };
}
