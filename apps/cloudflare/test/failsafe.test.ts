import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BREAKER_FAILURE_THRESHOLD,
  BREAKER_OPEN_MS,
  breakerFailure,
  breakerGate,
  breakerSuccess,
  cacheKeyFor,
  cacheLookup,
  cacheStore,
  computeBrainMode,
  getCircuit,
  listBrainModeEvents,
  recordBrainModeIfChanged,
  rulesReply,
  runFailsafeWatchdog,
  setCircuitManual,
  storeOutboxEntries,
  updateOutboxDispatch,
  type ProviderStatusLike,
} from '../src/failsafe.js';
import { setKillSwitch } from '../src/reliability.js';

/**
 * CF-27 — the failsafe layer (src/failsafe.ts): circuit breakers,
 * the brain ladder, the rules responder, the response cache, the
 * app outbox and the watchdog. Light harness like CF-26/UI-UNIF:
 * real D1 from Miniflare, all migrations, modules called directly.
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-failsafe-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'failsafe-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'failsafe-test' } },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: { 'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' } },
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
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

async function backdateOpenedAt(circuitKey: string, msAgo: number): Promise<void> {
  const past = new Date(Date.now() - msAgo).toISOString();
  await db.prepare('UPDATE circuit_breakers SET opened_at = ? WHERE circuit_key = ?').bind(past, circuitKey).run();
}

const CHAIN = ['groq', 'mistral', 'gemini', 'workers-ai', 'nvidia', 'openrouter'] as const;
const providers = (map: Record<string, string>): ProviderStatusLike[] =>
  Object.entries(map).map(([provider, status]) => ({ provider, status }));

describe('CF-27 circuit breakers', () => {
  it('opens after the failure threshold, refuses calls, probes after the window, closes on probe success', async () => {
    const key = 'provider:groq';
    expect(await breakerGate(db, key)).toMatchObject({ allowed: true, state: 'closed' });
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD - 1; i++) {
      await breakerFailure(db, key, `HTTP 500 attempt ${i}`);
    }
    expect((await getCircuit(db, key))?.state).toBe('closed');
    expect((await breakerGate(db, key)).allowed).toBe(true);
    await breakerFailure(db, key, 'HTTP 500 final');
    const opened = await getCircuit(db, key);
    expect(opened?.state).toBe('open');
    expect(opened?.total_opens).toBe(1);
    expect((await breakerGate(db, key)).allowed).toBe(false);
    // The window passes: the next call is the half-open probe.
    await backdateOpenedAt(key, BREAKER_OPEN_MS + 1_000);
    const probe = await breakerGate(db, key);
    expect(probe).toMatchObject({ allowed: true, probe: true, state: 'half_open' });
    await breakerSuccess(db, key);
    const closed = await getCircuit(db, key);
    expect(closed?.state).toBe('closed');
    expect(closed?.consecutive_failures).toBe(0);
  });

  it('a failed half-open probe reopens the circuit immediately', async () => {
    const key = 'provider:mistral';
    await setCircuitManual(db, { circuitKey: key, action: 'open', by: 'test' });
    await backdateOpenedAt(key, BREAKER_OPEN_MS + 1_000);
    expect((await breakerGate(db, key)).probe).toBe(true);
    await breakerFailure(db, key, 'probe failed: timeout');
    const row = await getCircuit(db, key);
    expect(row?.state).toBe('open');
    expect((await breakerGate(db, key)).allowed).toBe(false);
  });

  it('manual open/close is recorded with its state', async () => {
    const key = 'integration:int-1';
    await setCircuitManual(db, { circuitKey: key, action: 'open', by: 'test', reason: 'drill' });
    expect((await getCircuit(db, key))?.state).toBe('open');
    await setCircuitManual(db, { circuitKey: key, action: 'close', by: 'test' });
    const row = await getCircuit(db, key);
    expect(row?.state).toBe('closed');
    expect(row?.consecutive_failures).toBe(0);
  });
});

describe('CF-27 the brain ladder', () => {
  it('full when the primary serves; degraded when the primary circuit is open but a fallback serves', async () => {
    const org = 'org-ladder';
    const both = providers({ groq: 'ready', 'workers-ai': 'unverified_live', mistral: 'unconfigured' });
    const full = await computeBrainMode(db, org, both, CHAIN);
    expect(full.mode).toBe('full');
    expect(full.primary_provider).toBe('groq');
    await setCircuitManual(db, { circuitKey: 'provider:groq', action: 'open', by: 'test' });
    const degraded = await computeBrainMode(db, org, both, CHAIN);
    expect(degraded.mode).toBe('degraded');
    expect(degraded.serving_providers).toEqual(['workers-ai']);
    expect(degraded.reasons.join(' ')).toContain('circuit_open:groq');
    await setCircuitManual(db, { circuitKey: 'provider:groq', action: 'close', by: 'test' });
  });

  it('rules_only when nothing is configured or every circuit is open', async () => {
    const org = 'org-rules';
    const none = await computeBrainMode(db, org, providers({ groq: 'unconfigured' }), CHAIN);
    expect(none.mode).toBe('rules_only');
    expect(none.reasons).toContain('no_provider_configured');
    await setCircuitManual(db, { circuitKey: 'provider:workers-ai', action: 'open', by: 'test' });
    const allOpen = await computeBrainMode(db, org, providers({ 'workers-ai': 'ready' }), CHAIN);
    expect(allOpen.mode).toBe('rules_only');
    expect(allOpen.reasons.join(' ')).toContain('all_providers_circuit_open');
    await setCircuitManual(db, { circuitKey: 'provider:workers-ai', action: 'close', by: 'test' });
  });

  it('off when the owner kill switch is engaged, and the transition history records changes only', async () => {
    const org = 'org-off';
    const ps = providers({ 'workers-ai': 'ready' });
    const before = await computeBrainMode(db, org, ps, CHAIN);
    expect(before.mode).toBe('full');
    expect(await recordBrainModeIfChanged(db, org, before, 'test')).toBe(true);
    expect(await recordBrainModeIfChanged(db, org, before, 'test')).toBe(false);
    await setKillSwitch(db, { orgId: org, scope: 'global', engaged: true, by: 'test' });
    const off = await computeBrainMode(db, org, ps, CHAIN);
    expect(off.mode).toBe('off');
    expect(off.kill_switch).toBe(true);
    expect(await recordBrainModeIfChanged(db, org, off, 'test')).toBe(true);
    await setKillSwitch(db, { orgId: org, scope: 'global', engaged: false, by: 'test' });
    const events = await listBrainModeEvents(db, org);
    expect(events.map((e) => e['to_mode'])).toEqual(['off', 'full']);
  });
});

describe('CF-27 rules responder and cache rung', () => {
  it('rules replies name the mode and match the closed pattern set', () => {
    const greeting = rulesReply('Cześć!');
    expect(greeting.matched_rule).toBe('greeting');
    expect(greeting.text).toContain('trybie regułowym');
    expect(rulesReply('Która jest godzina?').matched_rule).toBe('clock');
    expect(rulesReply('Co umiesz?').matched_rule).toBe('capabilities');
    const unknown = rulesReply('Napisz esej o renesansie');
    expect(unknown.matched_rule).toBe('fallback_honest_refusal');
    expect(unknown.text).toContain('reguły nie obsłużą');
  });

  it('cache keys normalize case and punctuation; answers roundtrip per organization', async () => {
    const a = await cacheKeyFor('Jaka jest pogoda?');
    const b = await cacheKeyFor('jaka  jest pogoda');
    expect(a).toBe(b);
    await cacheStore(db, 'org-cache', a, 'Słonecznie, 20 stopni.', 'workers-ai', '@cf/meta/llama');
    const hit = await cacheLookup(db, 'org-cache', a);
    expect(hit?.answer_text).toContain('Słonecznie');
    expect(await cacheLookup(db, 'org-other', a)).toBeNull();
  });
});

describe('CF-27 the app outbox', () => {
  it('stores entries once: a repeated client_id is a duplicate and dispatch state is tracked', async () => {
    const input = {
      orgId: 'org-outbox',
      applicationId: 'app-1',
      appName: 'saldo',
      entries: [
        { client_id: 'a-1', action: 'task', payload: { template_key: 'x' } },
        { client_id: 'a-2', action: 'note', payload: { text: 'hi' } },
      ],
    };
    const first = await storeOutboxEntries(db, input);
    expect(first.map((e) => e.duplicate)).toEqual([false, false]);
    const second = await storeOutboxEntries(db, input);
    expect(second.map((e) => e.duplicate)).toEqual([true, true]);
    expect(second[0]?.id).toBe(first[0]?.id);
    await updateOutboxDispatch(db, first[0]!.id, 'dispatched', 'task-123');
    const row = await db.prepare('SELECT dispatch_status, dispatch_ref FROM app_outbox WHERE id = ?').bind(first[0]!.id).first<{ dispatch_status: string; dispatch_ref: string }>();
    expect(row?.dispatch_status).toBe('dispatched');
    expect(row?.dispatch_ref).toBe('task-123');
    const count = await db.prepare('SELECT COUNT(*) AS n FROM app_outbox WHERE org_id = ?').bind('org-outbox').first<{ n: number }>();
    expect(count?.n).toBe(2);
  });
});

describe('CF-27 the watchdog', () => {
  it('records mode transitions for known organizations and alerts once per stuck-open episode', async () => {
    await db
      .prepare('INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind('key-wd', 'org-watchdog', 'wd', 'rdr_wd', 'hash-wd', '[]', new Date().toISOString())
      .run();
    const ps = providers({ 'workers-ai': 'ready' });
    const first = await runFailsafeWatchdog(db, ps, CHAIN);
    expect(first.organizations).toBeGreaterThanOrEqual(1);
    expect(first.transitions).toBeGreaterThanOrEqual(1);
    const second = await runFailsafeWatchdog(db, ps, CHAIN);
    expect(second.transitions).toBe(0);
    // A circuit stuck open past the alert threshold alerts once.
    await setCircuitManual(db, { circuitKey: 'provider:nvidia', action: 'open', by: 'test' });
    await backdateOpenedAt('provider:nvidia', 20 * 60_000);
    const alertRun = await runFailsafeWatchdog(db, ps, CHAIN);
    expect(alertRun.stuck_alerts).toBe(1);
    const again = await runFailsafeWatchdog(db, ps, CHAIN);
    expect(again.stuck_alerts).toBe(0);
    await setCircuitManual(db, { circuitKey: 'provider:nvidia', action: 'close', by: 'test' });
  });
});
