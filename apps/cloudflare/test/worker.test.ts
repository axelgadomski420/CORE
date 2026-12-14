import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runDueChecks } from '../src/watch.js';
import { assertPublicUrl } from '../src/providers.js';
import type { Env } from '../src/providers.js';

/**
 * Miniflare tests for the RADAR Cloudflare slice, on the Miniflare v5
 * API (miniflare@5.20261208.1, verified against the package's own type
 * definitions and the official Workers testing docs):
 *
 *  - v5 replaced the flat v4 options (`scriptPath`, `modules`,
 *    `d1Databases`, `bindings`) with a config-based shape:
 *    `new Miniflare({ workers: [{ config: { name, compatibilityDate,
 *    triggers, env, manifest } }] })`, where `env` values are typed
 *    binding objects (`{ type: 'd1', id }`, `{ type: 'text', value }`)
 *    and the Worker's code is supplied as a manifest whose modules
 *    carry their `contents` inline (built here with esbuild into
 *    `.test-dist`, exactly as before).
 *  - `mf.getD1Database('DB')` returns the real Miniflare D1 database
 *    behind the binding; migrations 0001+0002 are applied through its
 *    `exec()` API.
 *  - There is no `mf.dispatchScheduled()` in v5: scheduled events are
 *    dispatched through the Fetcher returned by `mf.getWorker()` —
 *    `worker.scheduled({ cron })` — or over HTTP at
 *    `/cdn-cgi/local/scheduled?cron=...`. The suite exercises the
 *    `getWorker().scheduled()` API (see the "scheduled handler"
 *    describe block); the pre-existing cron scenario keeps calling
 *    `runDueChecks` directly, as it did under the old harness.
 *  - Resource persistence is pointed at a fresh temp directory per run
 *    so a re-run never collides with the UNIQUE key_hash of a previous
 *    run's seeded keys.
 *
 * All provider traffic goes to a local HTTP fixture server (RSS feed,
 * HTML page, KRS extract) whose content the tests mutate to exercise
 * snapshot/diff/alert/dedupe. No real external calls, no Cloudflare
 * account.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let feedItems = ['Alpha', 'Beta'];
let pageText = 'First version of the watched page';
let krsName = 'FIXTURE SPOLKA Z O O';
let server: Server;
let fixtureBase = '';

function feedXml(): string {
  const items = feedItems
    .map(
      (title, i) => `<item><title>${title}</title><link>http://fixture.local/news/${i}</link><guid>news-${i}</guid></item>`,
    )
    .join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture</title>${items}</channel></rss>`;
}

function krsJson(): string {
  return JSON.stringify({
    odpis: {
      naglowekA: { dataRejestracjiWKRS: '2001-01-15' },
      dane: {
        dzial1: {
          danePodmiotu: {
            nazwa: krsName,
            formaPrawna: 'SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ',
            identyfikatory: { nip: '1234567883', regon: '123456785' },
          },
          siedzibaIAdres: { adres: { ulica: 'ul. Testowa', nrDomu: '1', kodPocztowy: '00-001', miejscowosc: 'Warszawa' } },
        },
      },
    },
  });
}

let mf: Miniflare;
let db: D1Database;
let persistDir = '';

const KEY_A = 'rdr_aaaa0001.secret-a-0123456789abcdef0123456789';
const KEY_B = 'rdr_bbbb0002.secret-b-0123456789abcdef0123456789';
const KEY_READONLY = 'rdr_cccc0003.secret-c-0123456789abcdef0123456789';
const KEY_REVOKED = 'rdr_dddd0004.secret-d-0123456789abcdef0123456789';
const ALL_SCOPES = ['sources:read', 'sources:write', 'watch:read', 'watch:write', 'alerts:read', 'audit:read'];

async function seedKey(raw: string, org: string, scopes: string[], revoked = false): Promise<void> {
  const prefix = /^rdr_([0-9a-f]{8})\./.exec(raw)![0].slice(0, -1);
  const hash = createHash('sha256').update(raw).digest('hex');
  await db
    .prepare(
      `INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, revoked_at, created_at)
       VALUES (?, ?, 'test', ?, ?, ?, 600, ?, '2026-12-14T00:00:00.000Z')`,
    )
    .bind(crypto.randomUUID(), org, prefix, hash, JSON.stringify(scopes), revoked ? '2026-12-14T00:00:00.000Z' : null)
    .run();
}

/**
 * Split a .sql migration file into individual statements. Aware of
 * '...' string literals (with '' escaping — seeded source notes contain
 * semicolons), -- line comments and block comments, none of which may
 * terminate a statement.
 */
function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

async function api(path: string, key: string | null, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(init.headers as Record<string, string>) };
  if (key) headers['authorization'] = `Bearer ${key}`;
  const res = await mf.dispatchFetch(`http://radar.local${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/feed.xml') {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end(feedXml());
    } else if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head><title>Fixture Page</title></head><body><p>${pageText}</p></body></html>`);
    } else if (req.url?.startsWith('/krsapi/OdpisAktualny/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(krsJson());
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture server has no port');
  fixtureBase = `http://127.0.0.1:${address.port}`;

  const outdir = join(appDir, '.test-dist');
  buildSync({
    entryPoints: [join(appDir, 'src/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    outfile: join(outdir, 'worker.mjs'),
    logLevel: 'silent',
  });

  // Miniflare v5 native options: one entry per Worker under `workers`,
  // each a `{ config, dev }` pair. `config` is the build-output Worker
  // config: camelCase fields, typed `env` binding objects, and a
  // manifest whose module entries carry their contents inline.
  persistDir = mkdtempSync(join(tmpdir(), 'radar-cf-miniflare-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'radar-cf',
          compatibilityDate: '2025-09-01',
          triggers: [{ type: 'scheduled', schedule: '*/15 * * * *' }],
          env: {
            DB: { type: 'd1', id: 'radar-cf-test' },
            ALLOW_PRIVATE_TARGETS: { type: 'text', value: 'true' },
            KRS_BASE_URL: { type: 'text', value: `${fixtureBase}/krsapi` },
            APP_VERSION: { type: 'text', value: 'test' },
          },
          manifest: {
            mainModule: 'worker.mjs',
            modulesRoot: outdir,
            modules: {
              'worker.mjs': { type: 'esm', contents: readFileSync(join(outdir, 'worker.mjs'), 'utf8') },
            },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    // D1's exec() runs the string line-by-line, which cannot digest the
    // multi-line migration files (production applies them with
    // `wrangler d1 migrations apply` instead). Split each file into
    // individual statements — respecting '...' literals (with ''
    // escaping, and semicolons inside seeded text) and -- comments —
    // and run them one by one.
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
  await seedKey(KEY_A, 'org-a', ALL_SCOPES);
  await seedKey(KEY_B, 'org-b', ALL_SCOPES);
  await seedKey(KEY_READONLY, 'org-a', ['watch:read']);
  await seedKey(KEY_REVOKED, 'org-a', ALL_SCOPES, true);
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

describe('health', () => {
  it('healthz and readyz respond without auth', async () => {
    const health = await api('/healthz', null);
    expect(health.status).toBe(200);
    expect(health.body['status']).toBe('ok');
    const ready = await api('/readyz', null);
    expect(ready.status).toBe(200);
    expect(ready.body['status']).toBe('ready');
  });
});

describe('api key auth', () => {
  it('rejects missing, malformed, unknown and revoked keys', async () => {
    expect((await api('/v1/sources', null)).status).toBe(401);
    expect((await api('/v1/sources', 'not-a-key')).status).toBe(401);
    expect((await api('/v1/sources', 'rdr_eeee0005.unknown-secret')).status).toBe(401);
    expect((await api('/v1/sources', KEY_REVOKED)).status).toBe(401);
  });

  it('enforces scopes', async () => {
    const res = await api('/v1/sources', KEY_READONLY);
    expect(res.status).toBe(403);
    expect((res.body['error'] as Record<string, unknown>)['code']).toBe('insufficient_scope');
  });

  it('lists seeded sources for a valid key', async () => {
    const res = await api('/v1/sources', KEY_A);
    expect(res.status).toBe(200);
    const items = res.body['items'] as Record<string, unknown>[];
    expect(items.length).toBeGreaterThanOrEqual(5);
    expect(items.find((s) => s['id'] === 'krs')?.['status']).toBe('connected');
  });
});

describe('watch lifecycle (RSS fixture)', () => {
  let watchId = '';

  it('creates a watch target', async () => {
    const res = await api('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'Fixture feed' }),
    });
    expect(res.status).toBe(201);
    watchId = String(res.body['id']);
    expect(watchId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('isolates targets per organization (cross-key)', async () => {
    const other = await api(`/v1/watch/${watchId}`, KEY_B);
    expect(other.status).toBe(404);
    const listB = await api('/v1/watch', KEY_B);
    expect((listB.body['items'] as unknown[]).length).toBe(0);
    const listA = await api('/v1/watch', KEY_A);
    expect((listA.body['items'] as unknown[]).length).toBe(1);
  });

  it('baseline snapshot does not alert; unchanged re-check does not alert', async () => {
    const first = await api(`/v1/watch/${watchId}/check`, KEY_A, { method: 'POST' });
    expect(first.status).toBe(200);
    expect(first.body['status']).toBe('baseline');
    const second = await api(`/v1/watch/${watchId}/check`, KEY_A, { method: 'POST' });
    expect(second.body['status']).toBe('unchanged');
    const alerts = await api('/v1/alerts', KEY_A);
    expect((alerts.body['items'] as unknown[]).length).toBe(0);
  });

  it('detects a feed change and raises exactly one alert; dedupe blocks repeats of the same transition', async () => {
    feedItems = ['Alpha', 'Beta', 'Gamma'];
    const changed = await api(`/v1/watch/${watchId}/check`, KEY_A, { method: 'POST' });
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
    let alerts = await api('/v1/alerts', KEY_A);
    expect((alerts.body['items'] as unknown[]).length).toBe(1);

    // v2 -> v1: a new transition, a second alert.
    feedItems = ['Alpha', 'Beta'];
    const back = await api(`/v1/watch/${watchId}/check`, KEY_A, { method: 'POST' });
    expect(back.body['status']).toBe('changed');
    expect(back.body['alert_id']).toBeTruthy();
    alerts = await api('/v1/alerts', KEY_A);
    expect((alerts.body['items'] as unknown[]).length).toBe(2);

    // v1 -> v2 again: the SAME (prev,new) pair as the first transition —
    // the dedupe key collides and no third alert is created.
    feedItems = ['Alpha', 'Beta', 'Gamma'];
    const again = await api(`/v1/watch/${watchId}/check`, KEY_A, { method: 'POST' });
    expect(again.body['status']).toBe('changed');
    expect(again.body['alert_id']).toBeFalsy();
    alerts = await api('/v1/alerts', KEY_A);
    expect((alerts.body['items'] as unknown[]).length).toBe(2);
  });
});

describe('watch lifecycle (URL + KRS fixtures)', () => {
  it('alerts on HTML page change', async () => {
    const created = await api('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'url', target_ref: `${fixtureBase}/page` }),
    });
    const id = String(created.body['id']);
    const baseline = await api(`/v1/watch/${id}/check`, KEY_A, { method: 'POST' });
    expect(baseline.body['status']).toBe('baseline');
    pageText = 'Second version — something important changed';
    const changed = await api(`/v1/watch/${id}/check`, KEY_A, { method: 'POST' });
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
  });

  it('alerts on KRS structured change with a structured diff', async () => {
    const created = await api('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'krs', target_ref: '0000028860' }),
    });
    const id = String(created.body['id']);
    const baseline = await api(`/v1/watch/${id}/check`, KEY_A, { method: 'POST' });
    expect(baseline.body['status']).toBe('baseline');
    krsName = 'FIXTURE RENAMED SPOLKA Z O O';
    const changed = await api(`/v1/watch/${id}/check`, KEY_A, { method: 'POST' });
    expect(changed.body['status']).toBe('changed');
    const alerts = await api('/v1/alerts', KEY_A);
    const krsAlert = (alerts.body['items'] as Record<string, unknown>[]).find((a) => a['watch_id'] === id);
    expect(krsAlert).toBeTruthy();
    expect((krsAlert!['diff'] as Record<string, unknown>)['kind']).toBe('structured');
  });
});

describe('cron path (runDueChecks — the scheduled() body)', () => {
  it('processes due targets and skips paused ones', async () => {
    const created = await api('/v1/watch', KEY_B, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'Cron feed' }),
    });
    const id = String(created.body['id']);
    const env = { DB: db, ALLOW_PRIVATE_TARGETS: 'true', KRS_BASE_URL: `${fixtureBase}/krsapi` } as unknown as Env;
    const first = await runDueChecks(env);
    expect(first.processed).toBeGreaterThanOrEqual(1);
    const afterFirst = await api(`/v1/watch/${id}`, KEY_B);
    expect(afterFirst.body['last_hash']).toBeTruthy();
    expect(afterFirst.body['last_error']).toBeNull();

    // Pause it: even when forced due, the cron path must skip it.
    await api(`/v1/watch/${id}/pause`, KEY_B, { method: 'POST' });
    await db.prepare("UPDATE watch_targets SET next_run_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(id).run();
    const second = await runDueChecks(env);
    const still = await api(`/v1/watch/${id}`, KEY_B);
    expect(still.body['last_hash']).toBe(afterFirst.body['last_hash']);
    void second;
  });
});

describe('scheduled handler (real dispatch through the Miniflare v5 API)', () => {
  it('processes due targets when a cron event is dispatched via getWorker().scheduled()', async () => {
    const created = await api('/v1/watch', KEY_B, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'Scheduled feed' }),
    });
    const id = String(created.body['id']);
    // Force the target due; the Worker's own scheduled() handler must
    // pick it up through its real env bindings (fixture KRS base URL is
    // irrelevant for RSS, ALLOW_PRIVATE_TARGETS=true lets the Worker
    // fetch the loopback fixture server).
    await db.prepare("UPDATE watch_targets SET next_run_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(id).run();
    const worker = await mf.getWorker();
    const result = await worker.scheduled({ cron: '*/15 * * * *' });
    expect(result.outcome).toBe('ok');
    const after = await api(`/v1/watch/${id}`, KEY_B);
    expect(after.body['last_hash']).toBeTruthy();
    expect(after.body['last_error']).toBeNull();
  });
});

describe('audit hash chain', () => {
  it('verifies after real operations and detects tampering at the exact seq', async () => {
    const okRes = await api('/v1/audit/verify', KEY_A);
    expect(okRes.status).toBe(200);
    expect(okRes.body['ok']).toBe(true);
    expect(Number(okRes.body['entries'])).toBeGreaterThan(0);

    const row = await db.prepare('SELECT seq, metadata FROM audit_logs ORDER BY seq ASC LIMIT 1').first<{ seq: number; metadata: string }>();
    expect(row).toBeTruthy();
    await db.prepare('UPDATE audit_logs SET metadata = ? WHERE seq = ?').bind('{"tampered":true}', row!.seq).run();
    const badRes = await api('/v1/audit/verify', KEY_A);
    expect(badRes.status).toBe(409);
    expect(badRes.body['ok']).toBe(false);
    expect(badRes.body['broken_at_seq']).toBe(row!.seq);
    await db.prepare('UPDATE audit_logs SET metadata = ? WHERE seq = ?').bind(row!.metadata, row!.seq).run();
    const healed = await api('/v1/audit/verify', KEY_A);
    expect(healed.body['ok']).toBe(true);
  });
});

describe('SSRF guard (URL rules — Workers has no DNS API)', () => {
  const env = { ALLOW_PRIVATE_TARGETS: 'false' } as unknown as Env;
  it('blocks private/loopback/link-local literals, internal hosts and bad schemes', () => {
    for (const url of [
      'http://127.0.0.1/admin',
      'http://10.0.0.5/',
      'http://172.16.0.9/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/',
      'https://localhost:8443/',
      'https://service.internal/',
      'ftp://example.com/file',
      'https://example.com:8080/non-default-port',
    ]) {
      expect(() => assertPublicUrl(url, env), url).toThrow();
    }
  });
  it('allows ordinary public URLs', () => {
    expect(assertPublicUrl('https://example.com/feed.xml', env).hostname).toBe('example.com');
    expect(assertPublicUrl('http://news.example.org/rss', env).hostname).toBe('news.example.org');
  });
});
