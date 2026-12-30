import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { buildSync } from 'esbuild';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * 0.71.0 PANEL ADMINA (polecenie właściciela 2026-12-30
 * 09:05–09:09): prawdziwe zużycie API + konsola mainstream.
 * Ten plik dowodzi:
 *  - bramki endpointów /v1/admin/{api-usage,overview,users,calls}
 *    (401 bez sesji, 403 użytkownik i owner bez step-upu,
 *    200 owner po step-upie);
 *  - agregacji okresów dziś/7/30 z provider_quota_windows
 *    i procentu dziennego limitu strażnika (groq: sufit RPM,
 *    gemini: kapa RPD) — te same liczby, które widzi budżet;
 *  - licznika per model (0053): przed pierwszym zapisem panel
 *    uczciwie mówi „brak danych per model" (models_since null),
 *    po zapisie pokazuje modele, błędy i 429 z czasem;
 *  - zapisu per model w bramce wyjściowej (sukces z usage,
 *    odmowa 429 dostawcy);
 *  - użytkowników (maskowanie numeru, paginacja, wyszukiwarka)
 *    i połączeń (filtry dziś/persona/nieodebrane, przekierowanie);
 *  - narzędzi czatu ownera: oferta istnieje tylko dla sesji
 *    z odblokowanym panelem, handler odmawia bez niej, a liczby
 *    zgadzają się z endpointem panelu.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare;
let db: D1Database;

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

async function applyMigrations(database: D1Database): Promise<void> {
  const files = readdirSync(join(appDir, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    const sql = readFileSync(join(appDir, 'migrations', f), 'utf8');
    for (const stmt of splitSqlStatements(sql)) {
      if (/^--\s*probe:/i.test(stmt)) continue;
      await database.prepare(stmt).run();
    }
  }
}

interface Res {
  status: number;
  body: Record<string, unknown>;
  setCookie: string | null;
}

async function req(path: string, opts: { cookie?: string; method?: string; body?: unknown } = {}): Promise<Res> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers['cookie'] = opts.cookie;
  const res = await mf.dispatchFetch(`http://core.local${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, setCookie: res.headers.get('set-cookie') };
}

async function register(email: string, phone: string): Promise<void> {
  const r = await req('/v1/ecosystem/register', {
    method: 'POST',
    body: {
      email, password: 'HasloTestowe123', subject_type: 'osoba_prywatna',
      display_name: 'Konto ' + email, nip: null, phone, address: null, pesel: null, representative: null,
      consents: { regulamin: true, prywatnosc: true, odstepienie: true, klauzula_ai: true, marketing: false },
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

async function login(email: string): Promise<string> {
  const r = await req('/v1/ecosystem/login', { method: 'POST', body: { email, password: 'HasloTestowe123' } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.setCookie).toContain('axui_session=');
  return r.setCookie!.split(';')[0]!;
}

let ownerPlainCookie = '';
let ownerAdminCookie = '';
let userCookie = '';
let ownerOrgId = '';
let ownerAccountId = '';

beforeAll(async () => {
  const outdir = mkdtempSync(join(tmpdir(), 'core-admin-build-'));
  buildSync({
    entryPoints: [join(appDir, 'src/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    external: ['cloudflare:workers'],
    outfile: join(outdir, 'worker.mjs'),
    logLevel: 'silent',
  });
  const persistDir = mkdtempSync(join(tmpdir(), 'core-admin-miniflare-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'radar-cf',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'core-admin-panel-test' },
            RATE_LIMITER: { type: 'durable-object', worker: 'radar-cf', exportName: 'RateLimiter' },
            CORE_BRAIN: { type: 'durable-object', worker: 'radar-cf', exportName: 'CoreBrainDO' },
            CALL_SIGNALING: { type: 'durable-object', worker: 'radar-cf', exportName: 'CallSignalingDO' },
            ADMIN_EMAIL: { type: 'text', value: 'admin@example.test' },
            APP_VERSION: { type: 'text', value: '0.71.0-test' },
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
  db = await mf.getD1Database('DB');
  await applyMigrations(db);

  await register('admin@example.test', '+48511777001');
  await register('user@example.pl', '+48511777002');
  await register('free@example.pl', '+48511777003');
  // Owner i zwykły użytkownik: konta PEŁNE (konto wstępne nie ma
  // kontekstu klucza — CF-30 — więc na /v1/* dostaje 401 z samego
  // requireBrain; 403 admin_required dowodzi się na koncie pełnym).
  // Trzecie konto zostaje wstępne: pokrywa etap 'free' na liście.
  await db.prepare("UPDATE ecosystem_accounts SET registration_stage = 'full' WHERE email IN ('admin@example.test', 'user@example.pl')").run();
  ownerPlainCookie = await login('admin@example.test');
  ownerAdminCookie = await login('admin@example.test');
  const step = await req('/v1/ecosystem/admin/stepup', { cookie: ownerAdminCookie, method: 'POST', body: { password: 'HasloTestowe123' } });
  expect(step.status, JSON.stringify(step.body)).toBe(200);
  userCookie = await login('user@example.pl');
  const owner = await db.prepare("SELECT id, organization_id FROM ecosystem_accounts WHERE email = 'admin@example.test'").first<{ id: string; organization_id: string }>();
  ownerAccountId = owner!.id;
  ownerOrgId = owner!.organization_id;
}, 240_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await mf?.dispose();
});

function utcDay(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 24 * 3600_000).toISOString().slice(0, 10);
}

async function seedWindow(provider: string, dayKey: string, calls: number, tokensIn: number): Promise<void> {
  await db
    .prepare("INSERT INTO provider_quota_windows (provider, window_kind, window_key, calls, tokens_in, updated_at) VALUES (?, 'day', ?, ?, ?, ?) ON CONFLICT (provider, window_kind, window_key) DO UPDATE SET calls = calls + excluded.calls, tokens_in = tokens_in + excluded.tokens_in")
    .bind(provider, dayKey, calls, tokensIn, new Date().toISOString())
    .run();
}

describe('0.71.0 panel admina — bramki endpointów', () => {
  it('bez sesji 401, użytkownik 403, owner bez step-upu 403, owner po step-upie 200', async () => {
    for (const path of ['/v1/admin/api-usage', '/v1/admin/overview', '/v1/admin/users', '/v1/admin/calls']) {
      const anon = await req(path);
      expect(anon.status, path).toBe(401);
      const user = await req(path, { cookie: userCookie });
      expect(user.status, path).toBe(403);
      const plain = await req(path, { cookie: ownerPlainCookie });
      expect(plain.status, path).toBe(403);
    }
    const ok = await req('/v1/admin/api-usage', { cookie: ownerAdminCookie });
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body['providers'])).toBe(true);
    const sms = ok.body['sms'] as { limit_per_day: number; sent_last_24h: number };
    expect(sms.limit_per_day).toBe(10);
    const phones = ok.body['phones'] as { accounts_with_number: number };
    expect(phones.accounts_with_number).toBe(3);
  }, 60_000);
});

describe('0.71.0 panel admina — agregacje zużycia', () => {
  it('okresy dziś/7/30 i procent limitu: groq sufit RPM, gemini kapa RPD', async () => {
    await seedWindow('groq', utcDay(0), 100, 5000);
    await seedWindow('groq', utcDay(-3), 50, 2000);
    await seedWindow('groq', utcDay(-10), 25, 1000);
    await seedWindow('groq', utcDay(-40), 999, 9999);
    // Gemini liczy dzień w America/Los_Angeles.
    const laToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await seedWindow('gemini', laToday, 250, 3000);

    const res = await req('/v1/admin/api-usage', { cookie: ownerAdminCookie });
    expect(res.status).toBe(200);
    const providers = res.body['providers'] as Record<string, unknown>[];
    const groq = providers.find((p) => p['provider'] === 'groq')!;
    const groqPeriods = groq['periods'] as Record<string, { calls: number; tokens_in: number; percent_of_daily_limit?: number }>;
    expect(groqPeriods['today']!.calls).toBe(100);
    expect(groqPeriods['today']!.tokens_in).toBe(5000);
    expect(groqPeriods['days7']!.calls).toBe(150);
    expect(groqPeriods['days30']!.calls).toBe(175);
    // groq: brak kapy RPD → sufit strażnika min(30 RPM, tempo
    // 1200 ms) × 1440 = 43 200/dobę; 100/43 200 ≈ 0,2%.
    expect(groq['daily_limit_requests']).toBe(43200);
    expect(groq['daily_limit_basis']).toBe('rpm_ceiling');
    expect(groqPeriods['today']!.percent_of_daily_limit).toBe(0.2);
    const gemini = providers.find((p) => p['provider'] === 'gemini')!;
    const geminiPeriods = gemini['periods'] as Record<string, { percent_of_daily_limit?: number }>;
    expect(gemini['daily_limit_requests']).toBe(1000);
    expect(gemini['daily_limit_basis']).toBe('rpd_cap');
    expect(geminiPeriods['today']!.percent_of_daily_limit).toBe(25);
    // Przed pierwszym zapisem licznika per model panel mówi
    // wprost: brak danych per model.
    expect(res.body['models_since']).toBeNull();
    expect(groq['models_available']).toBe(false);
  }, 60_000);

  it('licznik per model: zapis akumuluje, 429 niesie czas, raport pokazuje modele', async () => {
    const { recordProviderModelUsage } = await import('../src/api-usage.js');
    const now = new Date();
    await recordProviderModelUsage(db, { provider: 'groq', model: 'openai/gpt-oss-120b', tokensIn: 100, tokensOut: 50, outcome: 'ok', now });
    await recordProviderModelUsage(db, { provider: 'groq', model: 'openai/gpt-oss-120b', tokensIn: 23, tokensOut: 7, outcome: 'ok', now });
    await recordProviderModelUsage(db, { provider: 'groq', model: 'openai/gpt-oss-120b', outcome: 'rate_limited', now });
    await recordProviderModelUsage(db, { provider: 'groq', model: 'openai/gpt-oss-120b', outcome: 'error', now });

    const row = await db
      .prepare("SELECT * FROM provider_model_usage_daily WHERE provider = 'groq' AND model = 'openai/gpt-oss-120b' AND day = ?")
      .bind(utcDay(0))
      .first<{ calls: number; tokens_in: number; tokens_out: number; errors: number; rate_limited: number; last_rate_limited_at: string | null }>();
    expect(row!.calls).toBe(2);
    expect(row!.tokens_in).toBe(123);
    expect(row!.tokens_out).toBe(57);
    expect(row!.errors).toBe(2);
    expect(row!.rate_limited).toBe(1);
    expect(row!.last_rate_limited_at).not.toBeNull();

    const res = await req('/v1/admin/api-usage', { cookie: ownerAdminCookie });
    expect(res.body['models_since']).toBe(utcDay(0));
    expect(res.body['last_rate_limited_at']).not.toBeNull();
    const providers = res.body['providers'] as Record<string, unknown>[];
    const groq = providers.find((p) => p['provider'] === 'groq')!;
    expect(groq['models_available']).toBe(true);
    expect(groq['last_rate_limited_at']).not.toBeNull();
    const models = groq['models'] as Record<string, unknown>[];
    const gpt = models.find((m) => m['model'] === 'openai/gpt-oss-120b')!;
    const periods = gpt['periods'] as Record<string, { calls: number; tokens_in: number; tokens_out: number; errors: number; rate_limited: number }>;
    expect(periods['today']!.calls).toBe(2);
    expect(periods['today']!.tokens_in).toBe(123);
    expect(periods['today']!.rate_limited).toBe(1);
    const totals = res.body['totals'] as Record<string, { rate_limited: number; errors: number }>;
    expect(totals['today']!.rate_limited).toBe(1);
    expect(totals['today']!.errors).toBe(2);
  }, 60_000);

  it('bramka wyjściowa zapisuje per model: sukces z usage i odmowa 429 dostawcy', async () => {
    const { callChatCompletion, systemEgressContext } = await import('../src/egress.js');
    const nowIso = new Date().toISOString();
    await db
      .prepare("INSERT INTO model_policy_decisions (id, organization_id, provider, model, data_class, decision, reason, created_at, expires_at) VALUES ('pd-admin-1', 'org-egress-test', 'groq', 'openai/gpt-oss-20b', 'internal', 'approved', '', ?, ?)")
      .bind(nowIso, new Date(Date.now() + 3600_000).toISOString())
      .run();
    const env = { DB: db, GROQ_API_KEY: 'test-key' } as unknown as import('../src/providers.js').Env;
    const ctx = systemEgressContext('admin-panel-test', { organizationId: 'org-egress-test' });
    const request = {
      providerId: 'groq',
      modelId: 'openai/gpt-oss-20b',
      messages: [{ role: 'user' as const, content: 'ping' }],
      policyDecisionId: 'pd-admin-1',
    };
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }], usage: { prompt_tokens: 11, completion_tokens: 7 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const okRes = await callChatCompletion(env, ctx, request);
    expect(okRes.text).toBe('pong');
    // Tempo strażnika groq (1200 ms) — wyczyść stan tempa,
    // żeby druga próba doszła do sieci, jak po odczekaniu.
    await db.prepare("DELETE FROM provider_quota_state WHERE provider = 'groq'").run();
    vi.stubGlobal('fetch', async () => new Response('rate limited', { status: 429 }));
    await expect(callChatCompletion(env, ctx, request)).rejects.toMatchObject({ code: 'http_error', httpStatus: 429 });
    vi.unstubAllGlobals();

    const row = await db
      .prepare("SELECT * FROM provider_model_usage_daily WHERE provider = 'groq' AND model = 'openai/gpt-oss-20b' AND day = ?")
      .bind(utcDay(0))
      .first<{ calls: number; tokens_in: number; tokens_out: number; errors: number; rate_limited: number; last_rate_limited_at: string | null }>();
    expect(row!.calls).toBe(1);
    expect(row!.tokens_in).toBe(11);
    expect(row!.tokens_out).toBe(7);
    expect(row!.errors).toBe(1);
    expect(row!.rate_limited).toBe(1);
    expect(row!.last_rate_limited_at).not.toBeNull();
  }, 60_000);
});

describe('0.71.0 panel admina — użytkownicy i połączenia', () => {
  it('użytkownicy: maskowanie numeru, etap, wyszukiwarka, paginacja serwerowa', async () => {
    const res = await req('/v1/admin/users?page=1&page_size=25', { cookie: ownerAdminCookie });
    expect(res.status).toBe(200);
    expect(res.body['total']).toBe(3);
    const items = res.body['items'] as Record<string, unknown>[];
    const user = items.find((i) => i['email'] === 'user@example.pl')!;
    expect(user['phone_masked']).toBe('•••002');
    expect(user['phone_status']).toBe('declared');
    expect(user['stage']).toBe('full');
    const freeAcc = items.find((i) => i['email'] === 'free@example.pl')!;
    expect(freeAcc['stage']).toBe('free');
    expect(String(user['email'])).not.toContain('511777002');
    const search = await req('/v1/admin/users?q=' + encodeURIComponent('user@example'), { cookie: ownerAdminCookie });
    expect(search.body['total']).toBe(1);
    const paged = await req('/v1/admin/users?page=1&page_size=1', { cookie: ownerAdminCookie });
    expect((paged.body['items'] as unknown[]).length).toBe(1);
    expect(paged.body['total']).toBe(3);
  }, 60_000);

  it('połączenia: filtry okresu, persony i nieodebranych; znacznik przekierowania', async () => {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 10 * 24 * 3600_000).toISOString();
    const ins = async (id: string, persona: string, status: string, createdAt: string, duration: number | null, transferredTo: string | null) => {
      await db
        .prepare('INSERT INTO call_log (id, account_id, persona, direction, kind, status, duration_s, transferred_to, created_at, answered_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, ownerAccountId, persona, 'out', 'call', status, duration, transferredTo, createdAt, status === 'completed' ? createdAt : null, status === 'completed' ? createdAt : null)
        .run();
    };
    await ins('call-admin-1', 'core', 'completed', now, 65, 'halo');
    await ins('call-admin-2', 'halo', 'missed', now, null, null);
    await ins('call-admin-3', 'core', 'completed', old, 30, null);

    const today = await req('/v1/admin/calls?period=today', { cookie: ownerAdminCookie });
    expect(today.body['total']).toBe(2);
    const items = today.body['items'] as Record<string, unknown>[];
    expect(items.find((i) => i['id'] === 'call-admin-1')!['transferred_to']).toBe('halo');
    const missed = await req('/v1/admin/calls?period=today&missed=1', { cookie: ownerAdminCookie });
    expect(missed.body['total']).toBe(1);
    const halo = await req('/v1/admin/calls?period=today&persona=halo', { cookie: ownerAdminCookie });
    expect(halo.body['total']).toBe(1);
    const week = await req('/v1/admin/calls?period=7d', { cookie: ownerAdminCookie });
    expect(week.body['total']).toBe(2);
  }, 60_000);

  it('przegląd: liczniki kont i rozmów, serie 14 dni, zaparkowane paczki', async () => {
    const now = new Date().toISOString();
    await db
      .prepare("INSERT INTO cloudflare_deploy_packages (id, approval_id, organization_id, script_name, script_text, content_sha256, byte_size, status, created_at, updated_at) VALUES ('pkg-admin-1', 'appr-admin-1', ?, 'worker-x', 'x', 'sha', 1, 'pending', ?, ?)")
      .bind(ownerOrgId, now, now)
      .run();
    const res = await req('/v1/admin/overview', { cookie: ownerAdminCookie });
    expect(res.status).toBe(200);
    const accounts = res.body['accounts'] as { total: number; new_today: number; full: number; free: number };
    expect(accounts.total).toBe(3);
    expect(accounts.new_today).toBe(3);
    expect(accounts.full).toBe(2);
    expect(accounts.free).toBe(1);
    const calls = res.body['calls'] as { today: number; missed_today: number; voice_seconds_today: number };
    expect(calls.today).toBe(2);
    expect(calls.missed_today).toBe(1);
    expect(calls.voice_seconds_today).toBe(65);
    const series = res.body['series14'] as { day: string; api_calls: number; registrations: number }[];
    expect(series.length).toBe(14);
    expect(series[13]!.day).toBe(utcDay(0));
    expect(series[13]!.registrations).toBe(3);
    // >= 100: zasiane okno groq (100) + zapis udanego wywołania
    // z testu bramki wyjściowej; okno gemini liczy dzień w strefie
    // Los Angeles, więc może wpaść w dziś albo wczoraj UTC.
    expect(series[13]!.api_calls).toBeGreaterThanOrEqual(100);
    const packages = res.body['deploy_packages_pending'] as { count: number };
    expect(packages.count).toBe(1);
    expect(Array.isArray(res.body['integrations'])).toBe(true);
  }, 60_000);
});

describe('0.71.0 panel admina — narzędzia czatu ownera', () => {
  it('oferta tylko dla sesji admina; handler odmawia bez niej; liczby zgodne z panelem', async () => {
    const { buildCoreTools, executeCoreToolCall } = await import('../src/core.js');
    const env = { DB: db } as unknown as import('../src/providers.js').Env;
    const plainTools = await buildCoreTools(db, ownerOrgId, 'core', 'admin@example.test');
    expect(plainTools.map((t) => t.name)).not.toContain('core_admin_api_usage');
    const adminTools = await buildCoreTools(db, ownerOrgId, 'core', 'admin@example.test', { isAdmin: true });
    expect(adminTools.map((t) => t.name)).toContain('core_admin_api_usage');
    expect(adminTools.map((t) => t.name)).toContain('core_admin_today');

    const call = { name: 'core_admin_api_usage', arguments: JSON.stringify({ period: 'today', provider: 'groq' }) };
    const refused = await executeCoreToolCall(env, { organizationId: ownerOrgId, applicationId: 'core', actorId: 'test-actor', sessionId: 'sess-admin-1', call });
    expect(refused.status).toBe('admin_required');
    const allowed = await executeCoreToolCall(env, { organizationId: ownerOrgId, applicationId: 'core', actorId: 'test-actor', sessionId: 'sess-admin-1', call, adminSession: { isAdmin: true } });
    expect(allowed.status).toBe('completed');
    const content = JSON.parse(allowed.content) as { providers: { provider: string; calls: number }[] };
    expect(content.providers.length).toBe(1);
    expect(content.providers[0]!.provider).toBe('groq');
    // Ta sama liczba co endpoint panelu w tej samej chwili —
    // panel i czat czytają jeden agregat (src/api-usage.ts).
    const panel = await req('/v1/admin/api-usage', { cookie: ownerAdminCookie });
    const panelProviders = panel.body['providers'] as Record<string, unknown>[];
    const panelGroq = panelProviders.find((p) => p['provider'] === 'groq')!;
    const panelToday = (panelGroq['periods'] as Record<string, { calls: number }>)['today']!;
    expect(content.providers[0]!.calls).toBe(panelToday.calls);
    expect(content.providers[0]!.calls).toBeGreaterThanOrEqual(100);
  }, 60_000);
});
