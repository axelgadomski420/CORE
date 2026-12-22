import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkFreeQuota, freeQuotaStatus, recordFreeQuotaUsage, FREE_QUOTA_LIMITS } from '../src/free-quota.js';
import { callChatCompletion, systemEgressContext } from '../src/egress.js';
import type { Env } from '../src/providers.js';

/**
 * HARD STOP (wymóg właściciela 2026-12-16): the deterministic
 * free-quota guard. Simulated exhaustion must block the NEXT call
 * BEFORE the network — proven at the egress choke point with a
 * fetch spy — and the block must be a cut-off until the window
 * resets (quota_free_exhausted), never a paid fallback.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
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

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-free-quota-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'free-quota-harness',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'free-quota-test' },
          },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: {
              'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' },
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
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

describe('free-quota hard stop', () => {
  it('an unguarded provider is always allowed; a guarded one starts allowed', async () => {
    expect((await checkFreeQuota(db, 'workers-ai')).allowed).toBe(true);
    expect((await checkFreeQuota(db, 'nvidia')).allowed).toBe(true);
  });

  it('RPM exhaustion cuts the provider off until the minute resets — with the state row to prove it', { timeout: 30_000 }, async () => {
    const rpm = FREE_QUOTA_LIMITS['nvidia']!.rpm!;
    // Pinned clock (2026-12-22): the loop previously ran on the real
    // wall clock, so under parallel load it could straddle a minute
    // boundary — the minute window split and the cap never landed in
    // one window (flaky failure in the full suite, green in
    // isolation). Every record and check now shares one fixed
    // instant inside a single minute window.
    const t0 = new Date('2026-12-16T10:00:00.000Z');
    for (let i = 0; i < rpm; i++) await recordFreeQuotaUsage(db, 'nvidia', 10, t0);
    const decision = await checkFreeQuota(db, 'nvidia', t0);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('quota_free_exhausted');
    expect(decision.blockedUntil).toBeTruthy();
    const status = await freeQuotaStatus(db, t0);
    const nvidia = status.find((s) => s.provider === 'nvidia')!;
    expect(nvidia.block_reason).toBe('quota_free_exhausted');
    expect(nvidia.calls_last_minute).toBe(rpm);
    // The block is a state, not a recomputation: a second check
    // reads the same cut-off.
    const again = await checkFreeQuota(db, 'nvidia', t0);
    expect(again.allowed).toBe(false);
    expect(again.blockedUntil).toBe(decision.blockedUntil);
  });

  it('RPD exhaustion (Gemini day window, Pacific) cuts off until the next day', async () => {
    // Seed the day window directly at the cap (recording 1000
    // calls one by one would test the loop, not the guard).
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const dayKey = `${get('year')}-${get('month')}-${get('day')}`;
    await db
      .prepare('INSERT INTO provider_quota_windows (provider, window_kind, window_key, calls, tokens_in, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind('gemini', 'day', dayKey, FREE_QUOTA_LIMITS['gemini']!.rpd!, 0, now.toISOString())
      .run();
    const decision = await checkFreeQuota(db, 'gemini', now);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('quota_free_exhausted');
    expect(new Date(decision.blockedUntil!).getTime()).toBeGreaterThan(now.getTime());
  });

  it('per-model cap: Gemini 4 Hydrogen stops at its own 20 RPD while the provider window still has room', { timeout: 30_000 }, async () => {
    // Isolate from the provider-level RPD test above: clear the
    // gemini provider scope (its block + windows), keep model
    // scopes untouched.
    await db.prepare("DELETE FROM provider_quota_state WHERE provider = 'gemini'").run();
    await db.prepare("DELETE FROM provider_quota_windows WHERE provider = 'gemini'").run();
    const now = new Date();
    // Spread over the last ~25 minutes: the model DAY window
    // fills to its 20 RPD cap without tripping the provider's
    // 15 RPM minute ceiling (which would be a different, also
    // correct, block — but not the one under test).
    for (let i = 0; i < 20; i++) await recordFreeQuotaUsage(db, 'gemini', 10, new Date(now.getTime() - (20 - i) * 70_000), 'gemini-4-hydrogen');
    const head = await checkFreeQuota(db, 'gemini', now, 'gemini-4-hydrogen');
    expect(head.allowed).toBe(false);
    expect(head.reason).toBe('quota_free_exhausted');
    // The Flash line rides the provider scope only — unaffected.
    const flash = await checkFreeQuota(db, 'gemini', now, 'gemini-3.8-flash');
    expect(flash.allowed).toBe(true);
  });

  it('Groq pacing: a call inside the spacing window is refused as pacing, then allowed after it', async () => {
    const t0 = new Date('2026-12-16T10:00:00.000Z');
    await recordFreeQuotaUsage(db, 'groq', 100, t0);
    const inside = await checkFreeQuota(db, 'groq', new Date(t0.getTime() + 500));
    expect(inside.allowed).toBe(false);
    expect(inside.reason).toBe('quota_pacing');
    expect(inside.retryAfterMs).toBe(FREE_QUOTA_LIMITS['groq']!.minIntervalMs - 500);
    const after = await checkFreeQuota(db, 'groq', new Date(t0.getTime() + FREE_QUOTA_LIMITS['groq']!.minIntervalMs + 1));
    expect(after.allowed).toBe(true);
  });

  it('egress: an exhausted provider is blocked BEFORE the network (fetch never fires)', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const env = { DB: db, GROQ_API_KEY: ['test', 'key'].join('-') } as unknown as Env;
      // Exhaust Groq's minute window directly at the cap.
      const rpm = FREE_QUOTA_LIMITS['groq']!.rpm!;
      await db.prepare('DELETE FROM provider_quota_windows WHERE provider = ?').bind('groq').run();
      await db.prepare('DELETE FROM provider_quota_state WHERE provider = ?').bind('groq').run();
      const now = new Date();
      const minuteKey = now.toISOString().slice(0, 16);
      await db
        .prepare('INSERT INTO provider_quota_windows (provider, window_kind, window_key, calls, tokens_in, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind('groq', 'minute', minuteKey, rpm, 0, now.toISOString())
        .run();
      await expect(
        callChatCompletion(env, systemEgressContext('free-quota-test'), {
          providerId: 'groq',
          modelId: 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: 'test' }],
        }),
      ).rejects.toMatchObject({ code: 'quota_free_exhausted' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
