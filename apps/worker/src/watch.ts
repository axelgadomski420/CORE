import { createHash } from 'node:crypto';
import { createProviders, envFromProcess, parseFeed, sha256, type Provider } from '@radar/providers';
import type pg from 'pg';

/**
 * RADAR WATCH execution (Stage 5): fetch -> hash -> snapshot -> diff ->
 * deduplicated alert. Keyless providers only, so a check costs 0. The
 * baseline snapshot never alerts; an alert fires only when the change
 * ratio reaches the watch's significance threshold.
 */

interface WatchRow {
  id: string;
  organization_id: string;
  type: string;
  target_ref: string;
  schedule_minutes: number;
  significance_threshold: string;
  last_hash: string | null;
}

export interface WatchCheckResult {
  status: 'baseline' | 'changed' | 'unchanged' | 'error';
  alert_id?: string;
  error?: string;
}

function lineDiff(previous: string, next: string): { added: string[]; removed: string[]; ratio: number } {
  const prevLines = previous.split('\n').filter((l) => l.trim() !== '');
  const nextLines = next.split('\n').filter((l) => l.trim() !== '');
  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);
  const added = nextLines.filter((l) => !prevSet.has(l));
  const removed = prevLines.filter((l) => !nextSet.has(l));
  const total = Math.max(prevLines.length, nextLines.length, 1);
  return { added: added.slice(0, 50), removed: removed.slice(0, 50), ratio: (added.length + removed.length) / (2 * total) };
}

function structuredDiff(previous: string, next: string): { changed_fields: { field: string; before: unknown; after: unknown }[]; ratio: number } | null {
  try {
    const a = JSON.parse(previous) as Record<string, unknown>;
    const b = JSON.parse(next) as Record<string, unknown>;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return null;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const changed: { field: string; before: unknown; after: unknown }[] = [];
    for (const key of keys) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        changed.push({ field: key, before: a[key] ?? null, after: b[key] ?? null });
      }
    }
    return { changed_fields: changed, ratio: keys.size ? changed.length / keys.size : 0 };
  } catch {
    return null;
  }
}

async function fetchWatchContent(providers: Provider[], watch: WatchRow): Promise<{ content: string; summary: Record<string, unknown> }> {
  if (watch.type === 'url') {
    const fetcher = providers.find((p) => p.definition.id === 'web-fetch');
    if (!fetcher?.fetch) throw new Error('web-fetch provider unavailable');
    const page = await fetcher.fetch(watch.target_ref);
    return { content: `${page.title}\n${page.text}`, summary: { title: page.title, url: page.url } };
  }
  if (watch.type === 'rss') {
    const rss = providers.find((p) => p.definition.id === 'rss');
    if (!rss?.fetch) throw new Error('rss provider unavailable');
    const feed = await rss.fetch(watch.target_ref);
    const items = parseFeed(feed.text);
    const content = items.map((i) => `${i.guid ?? i.link} | ${i.title}`).join('\n');
    return { content, summary: { items: items.length, latest: items.slice(0, 5).map((i) => i.title) } };
  }
  // registry_nip: target_ref is 'krs:<number>', 'nip:<number>' or a bare
  // 10-digit number (KRS tried first, Biała Lista as fallback).
  const ref = watch.target_ref.trim();
  const digits = ref.replace(/\D/g, '');
  const byKrs = async (): Promise<Record<string, unknown>> => {
    const krs = providers.find((p) => p.definition.id === 'krs');
    if (!krs) throw new Error('krs provider unavailable');
    const results = await krs.search({ query: digits, krs: digits, limit: 1 });
    const structured = results[0]?.structured ?? null;
    if (!structured) throw new Error(`KRS returned no record for ${digits}`);
    return structured;
  };
  const byNip = async (): Promise<Record<string, unknown>> => {
    const biala = providers.find((p) => p.definition.id === 'biala-lista');
    if (!biala) throw new Error('biala-lista provider unavailable');
    const results = await biala.search({ query: digits, nip: digits, limit: 1 });
    const structured = results[0]?.structured ?? null;
    if (!structured) throw new Error(`Biała Lista returned no record for NIP ${digits}`);
    return structured;
  };
  let structured: Record<string, unknown>;
  if (/^nip:/i.test(ref)) structured = await byNip();
  else if (/^krs:/i.test(ref)) structured = await byKrs();
  else {
    try {
      structured = await byKrs();
    } catch {
      structured = await byNip();
    }
  }
  return { content: JSON.stringify(structured, Object.keys(structured).sort()), summary: structured };
}

export async function runWatchCheck(
  db: pg.Pool,
  watchId: string,
  providers: Provider[] = createProviders(envFromProcess()),
): Promise<WatchCheckResult> {
  const rows = await db.query<WatchRow>('SELECT * FROM watches WHERE id = $1', [watchId]);
  const watch = rows.rows[0];
  if (!watch) throw new Error(`watch ${watchId} not found`);
  try {
    const { content, summary } = await fetchWatchContent(providers, watch);
    const hash = sha256(content);
    const previous = await db.query<{ content: string | null; content_hash: string }>(
      `SELECT payload->>'content' AS content, content_hash FROM watch_snapshots
        WHERE watch_id = $1 ORDER BY fetched_at DESC LIMIT 1`,
      [watchId],
    );
    const prev = previous.rows[0];
    await db.query(
      'INSERT INTO watch_snapshots (organization_id, watch_id, content_hash, summary, payload) VALUES ($1,$2,$3,$4,$5)',
      [
        watch.organization_id,
        watchId,
        hash,
        JSON.stringify(summary).slice(0, 1000),
        JSON.stringify({ content: content.slice(0, 200_000), summary }),
      ],
    );
    let result: WatchCheckResult = { status: prev ? 'unchanged' : 'baseline' };
    if (prev && prev.content_hash !== hash) {
      const structured = structuredDiff(prev.content ?? '', content);
      const diff = structured ?? lineDiff(prev.content ?? '', content);
      const ratio = diff.ratio;
      if (ratio >= Number(watch.significance_threshold)) {
        const dedupeKey = createHash('sha256').update(`${watchId}:${prev.content_hash}:${hash}`).digest('hex');
        const alert = await db.query<{ id: string }>(
          `INSERT INTO alerts (organization_id, watch_id, dedupe_key, change_type, diff)
           VALUES ($1,$2,$3,'content_changed',$4) ON CONFLICT (watch_id, dedupe_key) DO NOTHING RETURNING id`,
          [
            watch.organization_id,
            watchId,
            dedupeKey,
            JSON.stringify(structured ? { kind: 'structured', ...structured } : { kind: 'text', ...diff }),
          ],
        );
        result = { status: 'changed', alert_id: alert.rows[0]?.id };
      } else {
        result = { status: 'changed' };
      }
    }
    await db.query(
      `UPDATE watches SET last_run_at = now(), last_hash = $2, last_error = NULL,
              next_run_at = now() + ($3 || ' minutes')::interval WHERE id = $1`,
      [watchId, hash, String(watch.schedule_minutes)],
    );
    return result;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db.query(
      `UPDATE watches SET last_run_at = now(), last_error = $2,
              next_run_at = now() + ($3 || ' minutes')::interval WHERE id = $1`,
      [watchId, message.slice(0, 1000), String(watch.schedule_minutes)],
    );
    return { status: 'error', error: message };
  }
}

/** Enqueue checks for due active watches (called from the worker loop). */
export async function enqueueDueWatches(db: pg.Pool): Promise<number> {
  const due = await db.query<{ id: string; organization_id: string; next_run_at: Date }>(
    `SELECT id, organization_id, next_run_at FROM watches
      WHERE status = 'active' AND next_run_at <= now() ORDER BY next_run_at ASC LIMIT 50`,
  );
  let enqueued = 0;
  for (const watch of due.rows) {
    const inserted = await db.query(
      `INSERT INTO jobs (type, payload, organization_id, idempotency_key)
       VALUES ('watch.check', $1, $2, $3) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [
        JSON.stringify({ watch_id: watch.id }),
        watch.organization_id,
        `watch-due:${watch.id}:${watch.next_run_at.toISOString()}`,
      ],
    );
    if (inserted.rows[0]) enqueued += 1;
  }
  return enqueued;
}
