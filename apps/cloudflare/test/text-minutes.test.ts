import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiKeyContext } from '../src/auth.js';
import {
  buyCoreAgent,
  createCoreSession,
  endCoreSession,
  getCoreBalance,
  minutesGateApplies,
  requireTurnMinutes,
} from '../src/core.js';
import { modelParseStatus } from '../src/intent.js';
import type { Env } from '../src/providers.js';

/**
 * Owner decision 2026-12-16 — two changes, one seam each:
 * (1) TEXT chat sits OUTSIDE the minute pools: the gate and the
 *     charge apply to VOICE/telephony only (minutesGateApplies +
 *     requireTurnMinutes + endCoreSession in src/core.ts, wired
 *     through the DO and the D1 fallback in src/index.ts).
 * (2) The intent model parse counts a configured provider as
 *     ready: production reports configured providers as
 *     'unverified_live', so the old 'ready'-only filter kept
 *     parseByModel permanently dead (src/intent.ts).
 * Light harness like CF-26/CF-27: real D1 from Miniflare, all
 * migrations, modules called directly. The HTTP-level pool
 * regression lives in test/worker.test.ts (CF-11/CF-12).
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
  persistDir = mkdtempSync(join(tmpdir(), 'core-text-minutes-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'text-minutes-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'text-minutes-test' } },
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

const env = (): Env => ({ DB: db }) as unknown as Env;
const keyFor = (organizationId: string): ApiKeyContext => ({
  keyId: `key-${organizationId}`,
  organizationId,
  scopes: ['core:read', 'core:write'],
  keyName: 'text-minutes-test',
  applicationId: 'app-test',
});

async function ledgerRows(sessionId: string): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare('SELECT pool, call_type, minutes FROM core_minutes_ledger WHERE session_id = ? ORDER BY pool')
    .bind(sessionId)
    .all<Record<string, unknown>>();
  return results;
}

const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();

describe('text chat outside the minute pools (owner decision 2026-12-16)', () => {
  it('the predicate: voice is gated, text is not', () => {
    expect(minutesGateApplies('voice')).toBe(true);
    expect(minutesGateApplies('text')).toBe(false);
  });

  it('an organization with NO pools: text turns pass ungated, voice turns are a hard 402 in both pools', async () => {
    const org = 'org-nopool';
    const balance = await requireTurnMinutes(db, org, 'text', 'landline');
    expect(balance.pools.landline.remaining).toBe(0);
    expect(balance.pools.mobile.remaining).toBe(0);
    await expect(requireTurnMinutes(db, org, 'voice', 'landline')).rejects.toMatchObject({ status: 402, code: 'minutes_exhausted' });
    await expect(requireTurnMinutes(db, org, 'voice', 'mobile')).rejects.toMatchObject({ status: 402, code: 'minutes_exhausted' });
  });

  it('buying an agent opens the voice gate with the 60+60 pools', async () => {
    const org = 'org-pools';
    await buyCoreAgent(env(), keyFor(org), { label: 'Agent test' });
    const balance = await requireTurnMinutes(db, org, 'voice', 'mobile');
    expect(balance.pools.mobile.remaining).toBe(60);
    expect(balance.pools.landline.remaining).toBe(60);
  });

  it('a TEXT session settles at 0 minutes and writes no ledger rows, even with pools available', async () => {
    const org = 'org-pools';
    const session = await createCoreSession(db, { organizationId: org, applicationId: 'app-test', apiKeyId: 'key-org-pools', mode: 'text' });
    const { chargedMinutes } = await endCoreSession(env(), { ...session, started_at: minutesAgo(5) });
    expect(chargedMinutes).toBe(0);
    expect(await ledgerRows(session.id)).toEqual([]);
    const balance = await getCoreBalance(db, org);
    expect(balance.minutes_used_total).toBe(0);
  });

  it('a VOICE session still charges its call-type pool (regression)', async () => {
    const org = 'org-pools';
    const session = await createCoreSession(db, { organizationId: org, applicationId: 'app-test', apiKeyId: 'key-org-pools', mode: 'voice', callType: 'mobile' });
    const { chargedMinutes } = await endCoreSession(env(), { ...session, started_at: minutesAgo(5) });
    expect(chargedMinutes).toBeGreaterThanOrEqual(5);
    const rows = await ledgerRows(session.id);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ pool: 'agent', call_type: 'mobile', minutes: chargedMinutes });
    const balance = await getCoreBalance(db, org);
    expect(balance.pools.mobile.agent_used).toBe(chargedMinutes);
    expect(balance.pools.landline.used_total).toBe(0);
  });
});

describe('intent model parse readiness (fix 2026-12-16)', () => {
  it('no provider configured = unconfigured, nobody ready', () => {
    const st = modelParseStatus({} as Env);
    expect(st.status).toBe('unconfigured');
    expect(st.providers_ready).toEqual([]);
  });

  it("a configured provider reported 'unverified_live' counts as ready (the production shape)", () => {
    const st = modelParseStatus({ GROQ_API_KEY: 'test-key' } as unknown as Env);
    expect(st.status).toBe('ready');
    expect(st.providers_ready).toContain('groq');
  });

  it('the Workers AI binding alone makes the parse ready (the production floor)', () => {
    const st = modelParseStatus({ AI: {} } as unknown as Env);
    expect(st.status).toBe('ready');
    expect(st.providers_ready).toContain('workers-ai');
  });

  it("test mode still reports 'ready', exactly as before", () => {
    const st = modelParseStatus({ CF_TEST_MODE: '1' } as unknown as Env);
    expect(st.status).toBe('ready');
    expect(st.providers_ready.length).toBeGreaterThan(0);
  });
});
