import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * CF-35c: integracja sygnalizacji połączeń na prawdziwym Workerze
 * (Miniflare, jak worker.test.ts, ale z bindingiem CALL_SIGNALING,
 * którego główna suita nie miała — dlatego wady 0.70.2 przeszły
 * testy jednostkowe i wyszły dopiero w żywej przeglądarce).
 *
 * Pokrywa przyczyny trzech wad z weryfikacji 2026-12-30:
 *  1. handshake WS /v1/calls/ws MUSI zwrócić 101 (wcześniej 500
 *     przez rekonstrukcję odpowiedzi w otoczce nagłówków
 *     bezpieczeństwa) — inaczej klient nie rejestruje obecności
 *     i połączenie testowe przy otwartej aplikacji jest „missed";
 *  2. rozmowa rozpoczęta przez /v1/calls/start MUSI dać się
 *     przekierować do HALO w trakcie trwania (stan w storage DO,
 *     nie w pamięci instancji);
 *  3. historia MUSI pokazać rzeczywisty czas trwania rozmowy
 *     i status completed po 'bye'.
 */

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Ten sam podział plików migracji co worker.test.ts (świadomy
 * literałów i ciał triggerów BEGIN...END). */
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
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) { current += ch; continue; }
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

interface WsMsg { type?: string; call_id?: string; persona?: string; kind?: string }

let mf: Miniflare;
let persistDir = '';
let outdir = '';
let cookie = '';

const BASE = 'http://calls.local';

async function api(path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await mf.dispatchFetch(BASE + path, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function openSocket(): Promise<{ ws: WebSocket; messages: WsMsg[] }> {
  const res = await mf.dispatchFetch(BASE + '/v1/calls/ws', { headers: { upgrade: 'websocket', ...(cookie ? { cookie } : {}) } });
  expect(res.status, 'handshake WS ma zwrócić 101').toBe(101);
  const ws = (res as { webSocket?: WebSocket }).webSocket;
  expect(ws, 'odpowiedź 101 ma nieść webSocket').toBeTruthy();
  ws!.accept();
  const messages: WsMsg[] = [];
  ws!.addEventListener('message', (ev: MessageEvent) => {
    try { messages.push(JSON.parse(String(ev.data)) as WsMsg); } catch { /* ignore */ }
  });
  return { ws: ws!, messages };
}

async function waitFor(messages: WsMsg[], type: string, timeoutMs = 5000): Promise<WsMsg> {
  const started = Date.now();
  for (;;) {
    const hit = messages.find((m) => m.type === type);
    if (hit) return hit;
    if (Date.now() - started > timeoutMs) throw new Error(`brak wiadomości WS ${type} w ${timeoutMs} ms (dostano: ${JSON.stringify(messages)})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  outdir = mkdtempSync(join(tmpdir(), 'core-calls-build-'));
  buildSync({
    entryPoints: [join(appDir, 'src/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    external: ['cloudflare:workers'],
    outfile: join(outdir, 'worker.mjs'),
    logLevel: 'silent',
  });
  persistDir = mkdtempSync(join(tmpdir(), 'core-calls-miniflare-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'radar-cf',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'core-calls-test' },
            RATE_LIMITER: { type: 'durable-object', worker: 'radar-cf', exportName: 'RateLimiter' },
            CORE_BRAIN: { type: 'durable-object', worker: 'radar-cf', exportName: 'CoreBrainDO' },
            CALL_SIGNALING: { type: 'durable-object', worker: 'radar-cf', exportName: 'CallSignalingDO' },
            ADMIN_EMAIL: { type: 'text', value: 'admin@example.test' },
            APP_VERSION: { type: 'text', value: 'test-calls' },
            APPLINK_SECRET: { type: 'text', value: 'test-applink-secret' },
          },
          exports: {
            RateLimiter: { type: 'durable-object', storage: 'sqlite' },
            CoreBrainDO: { type: 'durable-object', storage: 'sqlite' },
            CallSignalingDO: { type: 'durable-object', storage: 'sqlite' },
          },
          manifest: {
            mainModule: 'worker.mjs',
            modulesRoot: outdir,
            modules: { 'worker.mjs': { type: 'esm', contents: readFileSync(join(outdir, 'worker.mjs'), 'utf8') } },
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
  const db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
  const reg = await mf.dispatchFetch(BASE + '/v1/ecosystem/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'calls@example.pl', password: 'CallsTest!2026', subject_type: 'osoba_prywatna',
      display_name: 'Calls', nip: null, phone: '+48511000222', address: null, pesel: null, representative: null,
      consents: { regulamin: true, prywatnosc: true, odstepienie: true, klauzula_ai: true, marketing: false },
    }),
  });
  expect(reg.status).toBe(201);
  cookie = (reg.headers.get('set-cookie') ?? '').split(';')[0]!;
  expect(cookie).toContain('axui_session=');
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
  if (outdir) rmSync(outdir, { recursive: true, force: true });
});

describe('sygnalizacja połączeń CORE (CF-35c)', () => {
  it('połączenie testowe dzwoni w otwartej aplikacji, a odebranie oznacza numer jako reachable', async () => {
    const { ws, messages } = await openSocket();
    const tc = await api('/v1/phone/test-call', { method: 'POST', body: {} });
    expect(tc.status).toBe(200);
    expect(tc.body['status']).toBe('ringing');
    const incoming = await waitFor(messages, 'incoming_call');
    expect(incoming.kind).toBe('test');
    ws.send(JSON.stringify({ type: 'accept', call_id: incoming.call_id }));
    await waitFor(messages, 'accepted');
    const me = await api('/v1/phone/me');
    expect((me.body['phone'] as { status?: string } | null)?.status).toBe('reachable');
    ws.send(JSON.stringify({ type: 'bye', call_id: incoming.call_id }));
    await sleep(300);
    ws.close();
  }, 30_000);

  it('rozmowa z /v1/calls/start daje się przekierować do HALO, a historia ma rzeczywisty czas trwania', async () => {
    const { ws, messages } = await openSocket();
    const start = await api('/v1/calls/start', { method: 'POST', body: { persona: 'core' } });
    expect(start.status).toBe(200);
    expect(start.body['status']).toBe('active');
    const callId = String(start.body['call_id']);
    await sleep(2200);
    const transfer = await api('/v1/calls/transfer', { method: 'POST', body: {} });
    expect(transfer.status, 'transfer aktywnej rozmowy nie może zwrócić 409').toBe(200);
    expect(transfer.body['status']).toBe('transferred');
    const transferred = await waitFor(messages, 'transferred');
    expect(transferred.call_id).toBe(callId);
    ws.send(JSON.stringify({ type: 'bye', call_id: callId }));
    await sleep(400);
    const hist = await api('/v1/calls/history?limit=10');
    const calls = hist.body['calls'] as Array<Record<string, unknown>>;
    const row = calls.find((c) => c['id'] === callId);
    expect(row, 'historia zawiera rozmowę').toBeTruthy();
    expect(row!['status']).toBe('completed');
    expect(row!['transferred_to']).toBe('halo');
    expect(typeof row!['duration_s']).toBe('number');
    expect(row!['duration_s'] as number).toBeGreaterThanOrEqual(2);
    ws.close();
  }, 30_000);

  it('połączenie przychodzące trafia do każdej otwartej zakładki konta', async () => {
    const tabA = await openSocket();
    const tabB = await openSocket();
    const tc = await api('/v1/phone/test-call', { method: 'POST', body: {} });
    expect(tc.body['status']).toBe('ringing');
    const inA = await waitFor(tabA.messages, 'incoming_call');
    const inB = await waitFor(tabB.messages, 'incoming_call');
    expect(inA.call_id).toBe(inB.call_id);
    // Odrzucenie z drugiej zakładki kończy dzwonienie dla konta.
    tabB.ws.send(JSON.stringify({ type: 'reject', call_id: inB.call_id }));
    await sleep(400);
    const hist = await api('/v1/calls/history?limit=5');
    const calls = hist.body['calls'] as Array<Record<string, unknown>>;
    const row = calls.find((c) => c['id'] === inA.call_id);
    expect(row!['status']).toBe('rejected');
    tabA.ws.close();
    tabB.ws.close();
  }, 30_000);
});
