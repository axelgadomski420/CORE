import { appendAudit, newId, nowIso } from './db.js';
import { GovernorDeferredError } from './governor.js';
import {
  fetchBzp,
  fetchDaneGovPl,
  fetchEli,
  fetchEurLex,
  fetchGdelt,
  fetchGithub,
  fetchHackerNews,
  fetchKrs,
  fetchNbp,
  fetchRss,
  fetchSejm,
  fetchWebPage,
  fetchWikidata,
  fetchWikipedia,
  ProviderError,
  withHealth,
  type Env,
  type WatchContent,
} from './providers.js';
import { notifyWatchAlert } from './pushqueue.js';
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
  /** 'skipped' (CF-4): the check deliberately did not run — a hard
   * provider budget was exhausted. Distinct from 'error' (the check
   * ran and failed) and never reported as success; always audited. */
  status: 'baseline' | 'changed' | 'unchanged' | 'error' | 'skipped';
  alert_id?: string;
  error?: string;
  /** When a skipped/rate-limited check may retry, when known. */
  retry_at?: string;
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
    // CF-4 adapters. Health source ids match the registry rows seeded
    // in 0002 and promoted to watch types by migration 0005. A GitHub
    // budget refusal records health 'error' with the budget message —
    // the registry must show why checks are being skipped.
    case 'sejm': {
      const r = await withHealth(env.DB, 'sejm', async () => {
        const value = await fetchSejm(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'dane-gov-pl': {
      const r = await withHealth(env.DB, 'dane-gov-pl', async () => {
        const value = await fetchDaneGovPl(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'github': {
      const r = await withHealth(env.DB, 'github', async () => {
        const value = await fetchGithub(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    // CF-5 adapters. Health source ids match the registry rows:
    // 'wikidata'/'wikipedia' are the row ids; the EUR-Lex registry
    // row is 'eur-lex-cellar' while the watch type is 'eur-lex'.
    case 'wikidata': {
      const r = await withHealth(env.DB, 'wikidata', async () => {
        const value = await fetchWikidata(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'wikipedia': {
      const r = await withHealth(env.DB, 'wikipedia', async () => {
        const value = await fetchWikipedia(env, watch.target_ref);
        return { value, latencyMs: value.latencyMs };
      });
      return r;
    }
    case 'eur-lex': {
      const r = await withHealth(env.DB, 'eur-lex-cellar', async () => {
        const value = await fetchEurLex(env, watch.target_ref);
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
          // CF-3/CF-6: Web Push fan-out for the new alert. The claim
          // inside pushqueue.ts makes this at-most-once across cron runs,
          // Workflow replays and manual checks; best-effort — a push
          // failure never fails the watch check itself.
          await notifyWatchAlert(env, inserted.id).catch((e: unknown) =>
            console.error('radar-cf push (watch alert) failed:', e instanceof Error ? e.message : String(e)),
          );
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
    const code = e instanceof ProviderError ? e.code : e instanceof GovernorDeferredError ? e.code : undefined;
    const retryAt = e instanceof ProviderError ? e.retryAt : undefined;
    // A budget/rate-limit refusal must not be retried on the normal
    // schedule into the same exhausted window: next run is the later
    // of the schedule and the known reset instant.
    const effectiveNextRun = retryAt && retryAt > nextRun ? retryAt : nextRun;
    await db
      .prepare('UPDATE watch_targets SET last_run_at = ?, last_error = ?, next_run_at = ? WHERE id = ?')
      .bind(nowIso(), message.slice(0, 1000), effectiveNextRun, watchId)
      .run();
    if (code === 'budget_exhausted' || code === 'd1_write_budget_exhausted') {
      // CF-4: a skipped check is an auditable event, not a silent
      // no-op — the owner must be able to see that monitoring paused
      // itself to protect the upstream quota, and when it resumes.
      // CF-12: the same applies when the D1 write governor defers
      // the snapshot write at 100% of the daily write pool — the
      // cycle skips, the target reschedules, nothing is lost.
      await appendAudit(db, {
        organizationId: watch.organization_id,
        actorType: 'system',
        action: 'watch.check_skipped',
        entityType: 'watch',
        entityId: watchId,
        metadata: { type: watch.type, target_ref: watch.target_ref, reason: code, retry_at: retryAt ?? null },
      }).catch((auditError: unknown) =>
        console.error('radar-cf audit (watch.check_skipped) failed:', auditError instanceof Error ? auditError.message : String(auditError)),
      );
      return { status: 'skipped', error: message, retry_at: retryAt };
    }
    return { status: 'error', error: message, ...(retryAt ? { retry_at: retryAt } : {}) };
  }
}

/** Estimated upstream fetches one check of this type performs. The
 * composite adapters are the reason a bare target count is not a
 * budget: GitHub without a #feed suffix makes 3 requests per check
 * and Sejm makes 2 — 20 such targets in one cron invocation would be
 * 40-60 fetches against the Free plan's 50 subrequests per invocation
 * (CF audit, area 6; the pre-audit comment here claimed 20 targets
 * "stay well inside" 50, which is only true for 1-fetch types). */
export function watchFetchCost(row: { type: string; target_ref: string }): number {
  if (row.type === 'github') return row.target_ref.includes('#') ? 1 : 3;
  if (row.type === 'sejm') return 2;
  return 1;
}

/** Fetch budget for one cron invocation: 40 of the Free plan's 50
 * subrequests, leaving headroom for the invocation's own non-fetch
 * calls and redirect hops. */
export const CRON_FETCH_BUDGET = 40;

/** Cron entry point: process due active targets, bounded per run by
 * BOTH the target cap and the fetch budget above. Targets that do
 * not fit are NOT silently dropped (CF audit, area 9): they are
 * counted in `due`/`deferred` and flow into the cron audit entry the
 * scheduled handler writes, so an overloaded edition is visible. */
export async function runDueChecks(
  env: Env,
  limit = 20,
): Promise<{ processed: number; alerts: number; errors: number; skipped: number; due: number; deferred: number }> {
  const now = nowIso();
  const dueRow = await env.DB
    .prepare("SELECT COUNT(*) AS n FROM watch_targets WHERE status = 'active' AND next_run_at <= ?")
    .bind(now)
    .first<{ n: number }>();
  const due = dueRow?.n ?? 0;
  const { results } = await env.DB
    .prepare("SELECT id, type, target_ref FROM watch_targets WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?")
    .bind(now, limit)
    .all<{ id: string; type: string; target_ref: string }>();
  let alerts = 0;
  let errors = 0;
  let skipped = 0;
  let processed = 0;
  let fetchSpent = 0;
  for (const row of results) {
    const cost = watchFetchCost(row);
    // Always process at least one target per run, even if its own
    // cost exceeds the budget — otherwise a costly type could starve.
    if (processed > 0 && fetchSpent + cost > CRON_FETCH_BUDGET) break;
    fetchSpent += cost;
    const result = await runWatchCheck(env, row.id);
    processed += 1;
    if (result.alert_id) alerts += 1;
    if (result.status === 'error') errors += 1;
    if (result.status === 'skipped') skipped += 1;
  }
  return { processed, alerts, errors, skipped, due, deferred: Math.max(0, due - processed) };
}
