import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXPURR_DAILY_LIMIT, expurrLimitState, warsawDayKey } from '../src/expurr.js';

/**
 * 0.74.0-expurr-stream — POST /v1/core/expurr/chat/stream:
 * streamingowy wariant czatu Expurra pod kontrakt klienta Purre
 * (pakiet purre-expurr-streaming). Harness jak ocr.test.ts:
 * prawdziwy bundle Workera w Miniflare, wszystkie migracje
 * (w tym 0055), klucz API w D1, CF_TEST_MODE=1 (fejk czatu
 * emituje odpowiedź w trzech deltach — zdarzenia token są
 * prawdziwymi zdarzeniami strumienia, nie symulacją).
 *
 * Dowody, które ten plik zostawia:
 *  - kontrakt SSE: token* -> done z conversation_id,
 *    answer_message_id, response (tekst kanoniczny), expurr_limit
 *    i memory_saved=false; nagłówek x-accel-buffering: no;
 *  - limit dzienny w CORE: naliczenie raz przy done (used rośnie
 *    o 1 na pytanie), 6. pytanie tego samego user_key = JSON 429
 *    EXPURR_DAILY_LIMIT PRZED strumieniem; PRO bez limitu;
 *    izolacja liczników per user_key; ciągłość conversation_id;
 *  - auth i walidacja przed strumieniem jako JSON: brak klucza
 *    401, pusty prompt 400, nieistniejąca rozmowa 404.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

const KEY = 'rdr_cccc0003.secret-c-0123456789abcdef0123456789';
const ALL_SCOPES = [
  'sources:read', 'sources:write', 'watch:read', 'watch:write',
  'alerts:read', 'audit:read', 'missions:read', 'missions:write',
  'missions:approve', 'push:read', 'push:write', 'agents:read',
  'learning:read', 'learning:write', 'ai:read', 'admin',
  'core:read', 'core:write',
];

let mf: Miniflare;
let db: D1Database;
let persistDir = '';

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
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") { current += next; i++; } else inString = false;
      }
      continue;
    }
    if (ch === '-' && next === '-') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inString = true; current += ch; continue; }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

async function seedKey(raw: string, org: string): Promise<void> {
  const prefix = /^rdr_([0-9a-f]{8})\./.exec(raw)![0].slice(0, -1);
  const hash = createHash('sha256').update(raw).digest('hex');
  await db
    .prepare(
      `INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, revoked_at, created_at)
       VALUES (?, ?, 'expurr-stream-test', ?, ?, ?, 600, NULL, '2026-12-30T00:00:00.000Z')`,
    )
    .bind(crypto.randomUUID(), org, prefix, hash, JSON.stringify(ALL_SCOPES))
    .run();
}

beforeAll(async () => {
  const outdir = join(appDir, '.test-dist');
  buildSync({
    entryPoints: [join(appDir, 'src/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    external: ['cloudflare:workers'],
    outfile: join(outdir, 'worker.mjs'),
    logLevel: 'silent',
  });

  persistDir = mkdtempSync(join(tmpdir(), 'core-expurr-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'core-expurr',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'core-expurr-test' },
            RATE_LIMITER: { type: 'durable-object', worker: 'core-expurr', exportName: 'RateLimiter' },
            MISSIONS_WORKFLOW: { type: 'workflow', name: 'core-missions', worker: 'core-expurr', exportName: 'MissionWorkflow' },
            CORE_BRAIN: { type: 'durable-object', worker: 'core-expurr', exportName: 'CoreBrainDO' },
            CORE_EVENTS_QUEUE: { type: 'queue', name: 'core-events-queue' },
            CF_TEST_MODE: { type: 'text', value: '1' },
            PEOPLE_HMAC_KEY: { type: 'text', value: 'test-people-hmac-key-exp-0123456789' },
            ADMIN_EMAIL: { type: 'text', value: 'admin@example.test' },
            APP_VERSION: { type: 'text', value: 'test-expurr' },
          },
          exports: {
            RateLimiter: { type: 'durable-object', storage: 'sqlite' },
            MissionWorkflow: { type: 'workflow', name: 'core-missions' },
            CoreBrainDO: { type: 'durable-object', storage: 'sqlite' },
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
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
  await seedKey(KEY, 'org-exp');
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(raw: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let ev = '';
    let dataText = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataText += line.slice(5).trim();
    }
    if (!ev) continue;
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(dataText) as Record<string, unknown>;
    } catch {
      data = { _raw: dataText };
    }
    events.push({ event: ev, data });
  }
  return events;
}

async function postStream(
  payload: Record<string, unknown>,
  withKey = true,
): Promise<{ status: number; contentType: string; accel: string | null; raw: string; events: SseEvent[]; json: Record<string, unknown> | null }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream' };
  if (withKey) headers['authorization'] = `Bearer ${KEY}`;
  const res = await mf.dispatchFetch('http://radar.local/v1/core/expurr/chat/stream', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  let json: Record<string, unknown> | null = null;
  if (!contentType.includes('text/event-stream')) {
    try {
      json = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: res.status, contentType, accel: res.headers.get('x-accel-buffering'), raw, events: parseSse(raw), json };
}

describe('0.74.0 Expurr limit (jednostkowo)', () => {
  it('dzień warszawski ma kształt YYYY-MM-DD, a stan startowy nie blokuje', async () => {
    expect(warsawDayKey(new Date('2026-12-30T10:00:00Z'))).toBe('2026-12-30');
    expect(warsawDayKey(new Date('2026-12-30T23:30:00Z'))).toBe('2026-12-31');
    const scope = { organizationId: 'org-exp', applicationId: 'app-x', userKey: 'unit-user' };
    const state = await expurrLimitState(db, scope, false);
    expect(state).toMatchObject({ pro: false, limit: EXPURR_DAILY_LIMIT, used: 0, remaining: EXPURR_DAILY_LIMIT, blocked: false });
    const proState = await expurrLimitState(db, scope, true);
    expect(proState).toMatchObject({ pro: true, limit: null, remaining: null, blocked: false });
  });
});

describe('0.74.0 Expurr streaming przez API', () => {
  it('bez klucza aplikacji: JSON 401 przed strumieniem', async () => {
    const res = await postStream({ prompt: 'Cześć' }, false);
    expect(res.status).toBe(401);
    expect(res.contentType).not.toContain('text/event-stream');
    expect(res.json).not.toBeNull();
  });

  it('pusty prompt: JSON 400 przed strumieniem', async () => {
    const res = await postStream({ prompt: '   ' });
    expect(res.status).toBe(400);
    expect((res.json?.['error'] as { message?: string })?.message ?? '').toContain('prompt');
  });

  it('nieistniejące conversation_id: JSON 404 przed strumieniem', async () => {
    const res = await postStream({ prompt: 'Cześć', conversation_id: '00000000-0000-4000-8000-000000000000', user_key: 'ghost-user' });
    expect(res.status).toBe(404);
    expect(res.contentType).not.toContain('text/event-stream');
  });

  it('strumień: token* -> done z polami kontraktu, limit naliczony raz', async () => {
    const res = await postStream({ prompt: 'Jak dbać o szczeniaka?', user_key: 'user-a' });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/event-stream');
    expect(res.accel).toBe('no');
    const tokens = res.events.filter((e) => e.event === 'token');
    expect(tokens.length).toBeGreaterThanOrEqual(1);
    expect(tokens.map((t) => String(t.data['text'] ?? '')).join('')).toContain('core-fake:');
    const done = res.events.find((e) => e.event === 'done');
    expect(done).toBeDefined();
    expect(String(done!.data['conversation_id'])).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof done!.data['answer_message_id']).toBe('string');
    expect(String(done!.data['answer_message_id']).length).toBeGreaterThan(0);
    expect(String(done!.data['response'])).toContain('core-fake:');
    expect(done!.data['memory_saved']).toBe(false);
    expect(done!.data['expurr_limit']).toMatchObject({ pro: false, limit: 5, used: 1, remaining: 4 });
  });

  it('ciągłość rozmowy: conversation_id wraca, limit rośnie o dokładnie 1', async () => {
    const first = await postStream({ prompt: 'Pierwsze pytanie', user_key: 'user-b' });
    const done1 = first.events.find((e) => e.event === 'done');
    const conversationId = String(done1!.data['conversation_id']);
    const second = await postStream({ prompt: 'Drugie pytanie', user_key: 'user-b', conversation_id: conversationId });
    const done2 = second.events.find((e) => e.event === 'done');
    expect(done2).toBeDefined();
    expect(done2!.data['conversation_id']).toBe(conversationId);
    expect(done2!.data['expurr_limit']).toMatchObject({ used: 2, remaining: 3 });
  });

  it('limit: 6. pytanie tego samego user_key to JSON 429 EXPURR_DAILY_LIMIT przed strumieniem', async () => {
    for (let i = 1; i <= EXPURR_DAILY_LIMIT; i++) {
      const res = await postStream({ prompt: `Pytanie ${i}`, user_key: 'limit-user' });
      const done = res.events.find((e) => e.event === 'done');
      expect(done, `pytanie ${i} ma dojść do done`).toBeDefined();
      expect(done!.data['expurr_limit']).toMatchObject({ used: i, remaining: EXPURR_DAILY_LIMIT - i });
    }
    const sixth = await postStream({ prompt: 'Pytanie 6', user_key: 'limit-user' });
    expect(sixth.status).toBe(429);
    expect(sixth.contentType).not.toContain('text/event-stream');
    expect((sixth.json?.['error'] as { code?: string })?.code).toBe('EXPURR_DAILY_LIMIT');
    expect(sixth.json?.['code']).toBe('EXPURR_DAILY_LIMIT');
    expect(sixth.json?.['expurr_limit']).toMatchObject({ pro: false, limit: 5, used: 5, remaining: 0 });
    expect((sixth.json?.['error'] as { message?: string })?.message ?? '').toContain('5 darmowych pytań');
  });

  it('PRO: brak limitu, stan { pro: true, limit: null, remaining: null }', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await postStream({ prompt: `Pytanie PRO ${i}`, user_key: 'pro-user', pro: true });
      const done = res.events.find((e) => e.event === 'done');
      expect(done).toBeDefined();
      expect(done!.data['expurr_limit']).toMatchObject({ pro: true, limit: null, remaining: null });
    }
  });

  it('izolacja: inny user_key ma własny licznik mimo wyczerpanego limitu sąsiada', async () => {
    const res = await postStream({ prompt: 'Czyjeś pierwsze pytanie', user_key: 'fresh-user' });
    const done = res.events.find((e) => e.event === 'done');
    expect(done).toBeDefined();
    expect(done!.data['expurr_limit']).toMatchObject({ used: 1, remaining: 4 });
  });
});
