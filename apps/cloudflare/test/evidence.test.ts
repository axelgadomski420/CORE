import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiKeyContext } from '../src/auth.js';
import { findIntegrationForApp } from '../src/core.js';
import { gatherEvidence, screenEvidenceQuery } from '../src/evidence.js';
import { driveMissionInProcess } from '../src/executor.js';
import { createMissionRecord } from '../src/missions.js';
import { activatePreset } from '../src/presets.js';
import type { Env } from '../src/providers.js';

/**
 * DOWODY (2026-12-16) — the evidence integrations: Tavily search
 * and Firecrawl extraction as registry presets (migration 0035),
 * the EVIDENCE mission step and the honest-degradation contract.
 * Light harness like CF-26/CF-27: real D1 from Miniflare, all
 * migrations, modules called directly, provider HTTP replaced by
 * a local fixture server (the egress gateway allows private
 * targets only under ALLOW_PRIVATE_TARGETS, exactly as the main
 * worker suite does).
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';
let server: Server | undefined;
let fixtureBase = '';
let searchCalls = 0;
let scrapeCalls = 0;
let searchMode: 'ok' | 'fail' = 'ok';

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
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/search') {
        searchCalls++;
        if (searchMode === 'fail') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'fixture failure' }));
          return;
        }
        const parsed = JSON.parse(body) as { query?: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            query: parsed.query ?? '',
            answer: 'Syntetyzowana odpowiedź dostawcy do zapytania testowego.',
            results: [
              {
                title: 'Źródło testowe A',
                url: 'https://example.com/a',
                score: 0.91,
                content: 'Treść źródła A: stawki i zasady opisane w dokumencie testowym.',
              },
              {
                title: 'Źródło testowe B',
                url: 'https://example.com/b',
                score: 0.72,
                content: 'Treść źródła B: uzupełnienie kontekstu do zapytania testowego.',
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/v2/scrape') {
        scrapeCalls++;
        const parsed = JSON.parse(body) as { url?: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              markdown: `# Pełna treść strony\n\nEkstrakcja markdown dla ${parsed.url ?? ''} — treść testowa do cytowania.`,
              metadata: { sourceURL: parsed.url ?? '', title: 'Tytuł strony testowej' },
            },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture server did not bind');
  fixtureBase = `http://127.0.0.1:${address.port}`;

  persistDir = mkdtempSync(join(tmpdir(), 'core-evidence-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'evidence-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'evidence-test' } },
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
  server?.close();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

function makeEnv(extra: Record<string, unknown> = {}): Env {
  return {
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    ...extra,
  } as unknown as Env;
}


const keyForOrg = (org: string): ApiKeyContext => ({
  keyId: 'key-evidence-test',
  organizationId: org,
  scopes: ['*'],
  keyName: 'evidence-test',
  applicationId: null,
});

async function activateSearch(orgId: string, opts: { endpoint?: string; secretName?: string | null } = {}) {
  return activatePreset(makeEnv(), keyForOrg(orgId), 'evidence_tavily', {
    ...(opts.endpoint !== undefined ? { endpoint_url: opts.endpoint } : {}),
    ...(opts.secretName !== null ? { auth_secret_name: opts.secretName ?? 'TAVILY_API_KEY' } : {}),
  });
}

async function activateExtract(orgId: string, opts: { endpoint?: string } = {}) {
  return activatePreset(makeEnv(), keyForOrg(orgId), 'evidence_firecrawl', {
    ...(opts.endpoint !== undefined ? { endpoint_url: opts.endpoint } : {}),
    auth_secret_name: 'FIRECRAWL_API_KEY',
  });
}

describe('DOWODY presets (migration 0035)', () => {
  it('seeds both evidence presets and the evidence-brief template', async () => {
    const presets = await db
      .prepare("SELECT preset_key, tool_name, config_json FROM core_presets WHERE preset_key LIKE 'evidence_%' ORDER BY preset_key")
      .all<{ preset_key: string; tool_name: string; config_json: string }>();
    expect(presets.results.map((p) => p.preset_key)).toEqual(['evidence_firecrawl', 'evidence_tavily']);
    const tavily = presets.results.find((p) => p.preset_key === 'evidence_tavily')!;
    expect(tavily.tool_name).toBe('evidence_search');
    expect(JSON.parse(tavily.config_json)['endpoint_url']).toBe('https://api.tavily.com/search');
    const firecrawl = presets.results.find((p) => p.preset_key === 'evidence_firecrawl')!;
    expect(firecrawl.tool_name).toBe('evidence_extract');
    // v2 only: the v1 scrape path was retired by the provider (HTTP 410).
    expect(JSON.parse(firecrawl.config_json)['endpoint_url']).toBe('https://api.firecrawl.dev/v2/scrape');
    const template = await db.prepare("SELECT definition FROM workflow_templates WHERE key = 'evidence-brief'").first<{ definition: string }>();
    expect(template).not.toBeNull();
    const def = JSON.parse(template!.definition) as { steps: { agent_id: string }[] };
    expect(def.steps.map((s) => s.agent_id)).toEqual(['PLANNER', 'EVIDENCE', 'VERIFY', 'REPORT']);
  });

  it('activation without a secret name stays unconfigured and is not callable', async () => {
    const org = 'org-ev-noconfig';
    const { integration } = await activateSearch(org, { secretName: null });
    expect(integration.status).toBe('unconfigured');
    // The default endpoint comes from the preset config (fixed-endpoint service).
    expect(integration.endpoint_url).toBe('https://api.tavily.com/search');
    expect(await findIntegrationForApp(db, org, '', 'evidence_search')).toBeNull();
    const pkg = await gatherEvidence(makeEnv(), { organizationId: org, actorId: 'test', queries: ['dowolne zapytanie testowe'] });
    expect(pkg.degraded).toBe(true);
    expect(pkg.missing).toContain('integration:evidence_search');
    expect(pkg.sources).toEqual([]);
  });

  it('activation with a secret name but no Worker secret degrades honestly', async () => {
    const org = 'org-ev-nosecret';
    const { integration } = await activateSearch(org, { endpoint: `${fixtureBase}/search` });
    expect(integration.status).toBe('active');
    const before = searchCalls;
    const pkg = await gatherEvidence(makeEnv(), { organizationId: org, actorId: 'test', queries: ['zapytanie bez sekretu workera'] });
    expect(pkg.degraded).toBe(true);
    expect(pkg.missing).toContain('worker_secret:TAVILY_API_KEY');
    expect(pkg.sources).toEqual([]);
    expect(searchCalls).toBe(before); // the provider was never called
  });
});

describe('DOWODY gather (fixture provider)', () => {
  it('returns an evidence package with citations and extraction', async () => {
    const org = 'org-ev-ok';
    await activateSearch(org, { endpoint: `${fixtureBase}/search` });
    await activateExtract(org, { endpoint: `${fixtureBase}/v2/scrape` });
    const env = makeEnv({ TAVILY_API_KEY: 'tvly-test-key', FIRECRAWL_API_KEY: 'fc-test-key' });
    const pkg = await gatherEvidence(env, {
      organizationId: org,
      actorId: 'test',
      queries: ['stawki testowe w dokumentach'],
      extractTop: 1,
    });
    expect(pkg.degraded).toBe(false);
    expect(pkg.sources).toHaveLength(2);
    expect(pkg.citations[0]).toContain('https://example.com/a');
    expect(pkg.answer).toContain('Syntetyzowana odpowiedź');
    expect(pkg.sources[0]!.extracted_markdown).toContain('Pełna treść strony');
    expect(pkg.credits.search_used).toBe(1);
    expect(pkg.credits.extract_used).toBe(1);
    // The ledger holds the shaped excerpt (citations), not raw provider JSON.
    const call = await db
      .prepare("SELECT response_excerpt FROM core_tool_calls WHERE organization_id = ? AND tool_name = 'evidence_search' AND status = 'completed'")
      .bind(org)
      .first<{ response_excerpt: string }>();
    expect(call).not.toBeNull();
    expect(JSON.parse(call!.response_excerpt)['format']).toBe('evidence_search');
  });

  it('screens personal data out of queries before anything leaves', async () => {
    expect(screenEvidenceQuery('zwykłe zapytanie o stawki')).toEqual({ ok: true, reasons: [] });
    expect(screenEvidenceQuery('dane osoby 44051401359 proszę').ok).toBe(false);
    expect(screenEvidenceQuery('napisz na jan.przyklad@example.com w sprawie').ok).toBe(false);
    expect(screenEvidenceQuery('zadzwoń 601 202 303 w sprawie').ok).toBe(false);
    const org = 'org-ev-screen';
    await activateSearch(org, { endpoint: `${fixtureBase}/search` });
    const env = makeEnv({ TAVILY_API_KEY: 'tvly-test-key' });
    const before = searchCalls;
    const pkg = await gatherEvidence(env, {
      organizationId: org,
      actorId: 'test',
      queries: ['sprawdź osobę 44051401359 w rejestrze'],
    });
    expect(pkg.blocked_queries).toHaveLength(1);
    expect(pkg.sources).toEqual([]);
    expect(searchCalls).toBe(before); // nothing was sent to the provider
    // The blocked query text (with the PESEL-like number) is never echoed.
    expect(JSON.stringify(pkg)).not.toContain('44051401359');
  });

  it('enforces the free-tier monthly credit cap from the ledger', async () => {
    const org = 'org-ev-quota';
    const { integration } = await activateSearch(org, { endpoint: `${fixtureBase}/search` });
    await db
      .prepare('UPDATE core_integrations SET config_json = ? WHERE id = ?')
      .bind(JSON.stringify({ provider: 'tavily', evidence: true, monthly_credit_cap: 1 }), integration.id)
      .run();
    const env = makeEnv({ TAVILY_API_KEY: 'tvly-test-key' });
    const first = await gatherEvidence(env, { organizationId: org, actorId: 'test', queries: ['pierwsze zapytanie'] });
    expect(first.degraded).toBe(false);
    const before = searchCalls;
    const second = await gatherEvidence(env, { organizationId: org, actorId: 'test', queries: ['drugie zapytanie'] });
    expect(second.degraded).toBe(true);
    expect(second.missing).toContain('free_quota_exhausted:tavily');
    expect(searchCalls).toBe(before);
  });

  it('provider 5xx degrades the package; the circuit breaker then stops further calls', { timeout: 30_000 }, async () => {
    const org = 'org-ev-fail';
    await activateSearch(org, { endpoint: `${fixtureBase}/search` });
    const env = makeEnv({ TAVILY_API_KEY: 'tvly-test-key' });
    searchMode = 'fail';
    try {
      const first = await gatherEvidence(env, { organizationId: org, actorId: 'test', queries: ['zapytanie przy awarii'] });
      expect(first.degraded).toBe(true);
      expect(first.errors[0]).toMatchObject({ provider: 'tavily', http_status: 500 });
      expect(first.sources).toEqual([]);
      // Drive the breaker to its threshold (5 infrastructure failures).
      for (let i = 0; i < 4; i++) {
        await gatherEvidence(env, { organizationId: org, actorId: 'test', queries: [`zapytanie przy awarii ${i}`] });
      }
      const callsAtOpen = searchCalls;
      const blocked = await gatherEvidence(env, { organizationId: org, actorId: 'test', queries: ['zapytanie przy otwartym breakerze'] });
      expect(blocked.degraded).toBe(true);
      expect(blocked.errors.some((e) => e.code === 'circuit_open')).toBe(true);
      expect(searchCalls).toBe(callsAtOpen); // the open breaker short-circuits before any HTTP call
    } finally {
      searchMode = 'ok';
    }
  }, 30_000);
});

describe('DOWODY mission step', () => {

  it('evidence-brief mission completes with sources when integrations are configured', { timeout: 30_000 }, async () => {
    const org = 'org-ev-mission';
    await activateSearch(org, { endpoint: `${fixtureBase}/search` });
    await activateExtract(org, { endpoint: `${fixtureBase}/v2/scrape` });
    const env = makeEnv({ TAVILY_API_KEY: 'tvly-test-key', FIRECRAWL_API_KEY: 'fc-test-key' });
    const { mission } = await createMissionRecord(env, keyForOrg(org), {
      templateKey: 'evidence-brief',
      goal: 'Zbierz dowody o stawkach testowych',
      input: { evidence_query: 'stawki testowe w dokumentach' },
    });
    const outcome = await driveMissionInProcess(env, mission.id);
    expect(outcome).not.toBe('advanced');
    const row = await db.prepare('SELECT status FROM missions WHERE id = ?').bind(mission.id).first<{ status: string }>();
    expect(row?.status).toBe('done');
    const step = await db
      .prepare("SELECT output FROM mission_steps WHERE mission_id = ? AND agent_id = 'EVIDENCE'")
      .bind(mission.id)
      .first<{ output: string }>();
    const output = JSON.parse(step!.output) as { degraded: boolean; sources_count: number; evidence: { citations: string[] } };
    expect(output.degraded).toBe(false);
    expect(output.sources_count).toBe(2);
    expect(output.evidence.citations[0]).toContain('https://example.com/a');
  }, 30_000);

  it('evidence-brief mission completes degraded (never fails) without integrations', { timeout: 30_000 }, async () => {
    const org = 'org-ev-mission-bare';
    const env = makeEnv();
    const { mission } = await createMissionRecord(env, keyForOrg(org), {
      templateKey: 'evidence-brief',
      goal: 'Zbierz dowody bez skonfigurowanych integracji',
      input: {},
    });
    await driveMissionInProcess(env, mission.id);
    const row = await db.prepare('SELECT status FROM missions WHERE id = ?').bind(mission.id).first<{ status: string }>();
    expect(row?.status).toBe('done');
    const step = await db
      .prepare("SELECT output FROM mission_steps WHERE mission_id = ? AND agent_id = 'EVIDENCE'")
      .bind(mission.id)
      .first<{ output: string }>();
    const output = JSON.parse(step!.output) as { degraded: boolean; evidence: { missing: string[] } };
    expect(output.degraded).toBe(true);
    expect(output.evidence.missing).toContain('integration:evidence_search');
  }, 30_000);
});
