import {
  createDecipheriv,
  createECDH,
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify as cryptoVerify,
} from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runDueChecks, runWatchCheck } from '../src/watch.js';
import { notifyMissionTerminal, notifyWatchAlert } from '../src/pushqueue.js';
import {
  assertPublicUrl,
  fetchDaneGovPl,
  fetchEurLex,
  fetchGithub,
  fetchSejm,
  fetchWikidata,
  fetchWikipedia,
  ProviderError,
  reserveProviderBudget,
  validateWatchTarget,
} from '../src/providers.js';
import type { Env } from '../src/providers.js';
import { createMissionRecord, loadSteps } from '../src/missions.js';
import { driveMissionInProcess, selectExecutor } from '../src/executor.js';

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

// CF-4 fixture state (Sejm / dane.gov.pl / GitHub). Shapes mirror the
// live responses verified 2026-12-14; tests mutate these to exercise
// snapshot/diff/alert/dedupe and the GitHub budget guard.
let sejmVotingsNum71 = 2;
let sejmAgendaPoint = 'Pkt. 1 Fixture agenda point';
let sejmVotingYes = 231;
let daneDatasetModified = '2026-12-01T10:00:00Z';
let daneQueryVersion = 1;
let githubReleaseTag = 'v1.0.0';
let githubCommitSha = 'aaaaaaa1111111111111111111111111111111';
let githubIssueTitle = 'Fixture issue one';
let githubUpstreamRateLimited = false;
let githubRequestCount = 0;
let githubLastAuthorization: string | undefined;

// CF-5 fixture state (Wikidata / Wikipedia / EUR-Lex). Shapes mirror
// the live APIs verified 2026-12-14: wbgetentities entities/claims,
// MediaWiki formatversion=2 pages/revisions, SPARQL results JSON.
let wikidataLabelPl = 'Fixture Miasto';
let wikidataPopulation = '+573000';
let wikidataExtraClaim = false;
let wikiRevid = 800001;
let wikiComment = 'fixture edit one';
let wikiExtract = 'Fixture lead version one.';
let eurlexEif = '2018-05-25';

function wikidataEntityJson(id: string): string {
  const claims: Record<string, unknown> = {
    P31: [
      {
        mainsnak: {
          snaktype: 'value',
          property: 'P31',
          datavalue: { value: { 'entity-type': 'item', 'numeric-id': 515, id: 'Q515' }, type: 'wikibase-entityid' },
          datatype: 'wikibase-item',
        },
        type: 'statement',
        rank: 'normal',
        id: `${id.toLowerCase()}$p31`,
      },
    ],
    P1082: [
      {
        mainsnak: {
          snaktype: 'value',
          property: 'P1082',
          datavalue: { value: { amount: wikidataPopulation, unit: '1' }, type: 'quantity' },
          datatype: 'quantity',
        },
        type: 'statement',
        rank: 'normal',
        id: `${id.toLowerCase()}$p1082`,
      },
    ],
  };
  if (wikidataExtraClaim) {
    claims['P17'] = [
      {
        mainsnak: {
          snaktype: 'value',
          property: 'P17',
          datavalue: { value: { 'entity-type': 'item', 'numeric-id': 36, id: 'Q36' }, type: 'wikibase-entityid' },
          datatype: 'wikibase-item',
        },
        type: 'statement',
        rank: 'normal',
        id: `${id.toLowerCase()}$p17`,
      },
    ];
  }
  return JSON.stringify({
    entities: {
      [id]: {
        type: 'item',
        id,
        labels: {
          pl: { language: 'pl', value: wikidataLabelPl },
          en: { language: 'en', value: 'Fixture City' },
        },
        descriptions: {
          pl: { language: 'pl', value: 'fikcyjne miasto testowe' },
          en: { language: 'en', value: 'fixture test city' },
        },
        claims,
        sitelinks: {
          plwiki: { site: 'plwiki', title: 'Fixture Miasto', badges: [] },
          enwiki: { site: 'enwiki', title: 'Fixture City', badges: [] },
        },
      },
    },
    success: 1,
  });
}
let server: Server;
let fixtureBase = '';

// CF-3 fake push service state: requests to /push/* on the fixture
// server are captured here (headers + raw body) and answered with
// pushResponseStatus, so tests can play a healthy push service, then
// a 410-gone one.
let pushResponseStatus = 201;
/** Per-path status overrides for the fake push service (CF-6: a 410
 * subset inside a healthy fan-out). Keyed by the exact request path. */
const pushStatusByPath = new Map<string, number>();
const pushRequests: { url: string; headers: Record<string, string | string[] | undefined>; body: Buffer }[] = [];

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
const KEY_LIMITED = 'rdr_ffff0006.secret-f-0123456789abcdef0123456789';
const ALL_SCOPES = [
  'sources:read',
  'sources:write',
  'watch:read',
  'watch:write',
  'alerts:read',
  'audit:read',
  'missions:read',
  'missions:write',
  'missions:approve',
  'push:read',
  'push:write',
];

async function seedKey(raw: string, org: string, scopes: string[], revoked = false, rateLimitPerMinute = 600): Promise<void> {
  const prefix = /^rdr_([0-9a-f]{8})\./.exec(raw)![0].slice(0, -1);
  const hash = createHash('sha256').update(raw).digest('hex');
  await db
    .prepare(
      `INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, revoked_at, created_at)
       VALUES (?, ?, 'test', ?, ?, ?, ?, ?, '2026-12-14T00:00:00.000Z')`,
    )
    .bind(crypto.randomUUID(), org, prefix, hash, JSON.stringify(scopes), rateLimitPerMinute, revoked ? '2026-12-14T00:00:00.000Z' : null)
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
    if (req.url?.startsWith('/push/')) {
      // CF-3 fake push service: capture the raw request, answer with
      // the status the current test selected.
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        pushRequests.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(pushStatusByPath.get(req.url ?? '') ?? pushResponseStatus);
        res.end();
      });
    } else if (req.url === '/feed.xml') {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end(feedXml());
    } else if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head><title>Fixture Page</title></head><body><p>${pageText}</p></body></html>`);
    } else if (req.url?.startsWith('/krsapi/OdpisAktualny/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(krsJson());
    } else if (req.url?.startsWith('/gdelt/doc')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          articles: [
            { url: 'http://fixture.local/news/1', title: 'Fixture article one' },
            { url: 'http://fixture.local/news/2', title: 'Fixture article two' },
          ],
        }),
      );
    } else if (req.url?.startsWith('/hn/search')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hits: [{ objectID: '101', title: 'Fixture HN story', points: 42 }] }));
    } else if (req.url?.startsWith('/nbp/exchangerates/tables/A')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            table: 'A',
            no: '1/A/NBP/2026',
            effectiveDate: '2026-12-14',
            rates: [
              { currency: 'dolar amerykański', code: 'USD', mid: 4.0 },
              { currency: 'euro', code: 'EUR', mid: 4.3 },
            ],
          },
        ]),
      );
    } else if (req.url?.startsWith('/wikidata/')) {
      // CF-5 fixture: wbgetentities. Unknown fixture QID Q404 answers
      // exactly like the live API — HTTP 200 with a "missing" marker.
      const ids = new URL(req.url, 'http://fixture.local').searchParams.get('ids') ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      if (ids === 'Q404') {
        res.end(JSON.stringify({ entities: { Q404: { id: 'Q404', missing: '' } }, success: 1 }));
      } else {
        res.end(wikidataEntityJson(ids));
      }
    } else if (req.url?.startsWith('/wikipedia/')) {
      // CF-5 fixture: MediaWiki action API (formatversion=2).
      const u = new URL(req.url, 'http://fixture.local');
      const titles = u.searchParams.get('titles') ?? '';
      const prop = u.searchParams.get('prop') ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      if (titles.toLowerCase().includes('missing')) {
        res.end(JSON.stringify({ batchcomplete: true, query: { pages: [{ ns: 0, title: titles, missing: true }] } }));
      } else {
        const page: Record<string, unknown> = {
          pageid: 4242,
          ns: 0,
          title: titles,
          revisions: [
            {
              revid: wikiRevid,
              parentid: wikiRevid - 10,
              user: 'FixtureEditor',
              timestamp: '2026-12-14T10:00:00Z',
              size: 12345,
              comment: wikiComment,
            },
          ],
          categories: [
            { ns: 14, title: 'Kategoria:Fixture' },
            { ns: 14, title: 'Kategoria:Miasta' },
          ],
        };
        if (prop.includes('extracts')) page['extract'] = wikiExtract;
        res.end(JSON.stringify({ batchcomplete: true, query: { pages: [page] } }));
      }
    } else if (req.url?.startsWith('/eurlex/')) {
      // CF-5 fixture: CELLAR SPARQL results JSON. Query text selects
      // the behaviour: HANG = slow endpoint (adapter timeout must
      // fire), BOOM = HTTP 500, anything else = one data row.
      const q = new URL(req.url, 'http://fixture.local').searchParams.get('query') ?? '';
      if (q.includes('HANG')) {
        setTimeout(() => {
          try {
            res.writeHead(200, { 'content-type': 'application/sparql-results+json' });
            res.end(JSON.stringify({ head: { vars: [] }, results: { bindings: [] } }));
          } catch {
            /* client already aborted (adapter timeout) */
          }
        }, 5000);
      } else if (q.includes('BOOM')) {
        res.writeHead(500);
        res.end('fixture boom');
      } else {
        res.writeHead(200, { 'content-type': 'application/sparql-results+json' });
        res.end(
          JSON.stringify({
            head: { vars: ['work', 'eif'] },
            results: {
              bindings: [
                {
                  work: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/fixture-work' },
                  eif: { type: 'literal', datatype: 'http://www.w3.org/2001/XMLSchema#date', value: eurlexEif },
                },
              ],
            },
          }),
        );
      }
    } else if (req.url?.startsWith('/sejm/') || req.url?.startsWith('/dane/') || req.url?.startsWith('/github/')) {
      // CF-4 fixtures. Response shapes copy the live APIs (verified
      // 2026-12-14): Sejm votings index/proceeding/votings, dane.gov.pl
      // JSON:API datasets, GitHub REST with x-ratelimit-* headers.
      const path = new URL(req.url, 'http://fixture.local').pathname;
      const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (path === '/sejm/term10/votings') {
        json(200, [
          { date: '2026-11-20', proceeding: 70, votingsNum: 12 },
          { date: '2026-12-04', proceeding: 71, votingsNum: sejmVotingsNum71 },
        ]);
      } else if (path === '/sejm/term99/votings') {
        json(200, []);
      } else if (path === '/sejm/term10/proceedings/71') {
        json(200, {
          number: 71,
          title: '71. Posiedzenie Sejmu RP w dniu 4 grudnia 2026 r.',
          dates: ['2026-12-04'],
          current: false,
          agenda: `<div><p>${sejmAgendaPoint}</p></div>`,
        });
      } else if (path === '/sejm/term10/proceedings/999') {
        res.writeHead(404);
        res.end();
      } else if (path === '/sejm/term10/votings/71') {
        json(200, [
          {
            votingNumber: 1, date: '2026-12-04T10:09:28', topic: 'głosowanie nad całością projektu.',
            description: 'całość projektu ustawy', yes: sejmVotingYes, no: 195, abstain: 6, totalVoted: 432,
          },
          {
            votingNumber: 2, date: '2026-12-04T10:15:00', topic: 'głosowanie nad poprawką.',
            description: 'poprawka nr 1', yes: 100, no: 300, abstain: 10, totalVoted: 410,
          },
        ]);
      } else if (path === '/dane/1.4/datasets') {
        json(200, {
          meta: { count: 2 },
          data: [
            {
              id: '313', type: 'dataset',
              attributes: { title: 'Jakość <mark>powietrza</mark> w Polsce - API', modified: daneDatasetModified, slug: 'jakosc-powietrza' },
              relationships: { resources: { meta: { count: 15 } } },
            },
            {
              id: '900', type: 'dataset',
              attributes: {
                title: daneQueryVersion === 1 ? 'Monitoring powietrza — raport' : 'Monitoring powietrza — raport zaktualizowany',
                modified: '2026-11-15T09:00:00Z', slug: 'monitoring-powietrza',
              },
              relationships: { resources: { meta: { count: 3 } } },
            },
          ],
        });
      } else if (path === '/dane/1.4/datasets/313' || path === '/dane/1.4/datasets/1') {
        json(200, {
          data: {
            id: path.split('/').pop(), type: 'dataset',
            attributes: {
              title: 'Jakość powietrza w Polsce - API', slug: 'jakosc-powietrza-w-polsce-api',
              modified: daneDatasetModified, resource_modified: daneDatasetModified,
              formats: ['json'], downloads_count: 999,
            },
            relationships: { resources: { meta: { count: 15 } } },
          },
        });
      } else if (path.startsWith('/dane/1.4/datasets/')) {
        json(404, { errors: [{ status: '404 Not Found', detail: 'The requested resource could not be found' }] });
      } else if (path.startsWith('/github/repos/')) {
        githubRequestCount += 1;
        githubLastAuthorization = req.headers['authorization'];
        const rateHeaders = {
          'x-ratelimit-limit': '60',
          'x-ratelimit-remaining': githubUpstreamRateLimited ? '0' : '41',
          'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1800),
        };
        if (githubUpstreamRateLimited) {
          json(403, { message: 'API rate limit exceeded' }, rateHeaders);
        } else if (/^\/github\/repos\/[^/]+\/[^/]+$/.test(path)) {
          json(200, {
            full_name: path.replace('/github/repos/', ''), description: 'Fixture repository', default_branch: 'main',
            pushed_at: '2026-12-14T20:00:00Z', open_issues_count: 1, archived: false, stargazers_count: 7,
          }, rateHeaders);
        } else if (path === '/github/repos/fixture/repo/releases') {
          json(200, [{ tag_name: githubReleaseTag, name: `Release ${githubReleaseTag}`, published_at: '2026-12-10T12:00:00Z', prerelease: false, draft: false }], rateHeaders);
        } else if (path === '/github/repos/fixture/repo/commits') {
          json(200, [{
            sha: githubCommitSha,
            commit: { message: 'feat: fixture commit\n\nbody', author: { name: 'Fixture', email: 'fixture@example.invalid', date: '2026-12-14T20:00:00Z' } },
          }], rateHeaders);
        } else if (path === '/github/repos/fixture/repo/issues') {
          json(200, [
            { number: 5, title: githubIssueTitle, state: 'open', updated_at: '2026-12-14T18:00:00Z' },
            // A pull request in the issues feed — the adapter must filter it out.
            { number: 6, title: 'Fixture PR', state: 'open', updated_at: '2026-12-14T19:00:00Z', pull_request: { url: 'http://fixture.local/pr/6' } },
          ], rateHeaders);
        } else {
          json(404, { message: 'Not Found' }, rateHeaders);
        }
      } else {
        res.writeHead(404);
        res.end('not found');
      }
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
    external: ['cloudflare:workers'],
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
            // CF-2 bindings: the rate-limit Durable Object and the
            // missions Workflow, bound to this Worker's own exports
            // (config.exports below) — the real platform objects, not
            // stubs: Miniflare v5 ships the Workflows engine and
            // SQLite-backed DOs, verified against the package types.
            RATE_LIMITER: { type: 'durable-object', worker: 'radar-cf', exportName: 'RateLimiter' },
            MISSIONS_WORKFLOW: { type: 'workflow', name: 'radar-missions', worker: 'radar-cf', exportName: 'MissionWorkflow' },
            ALLOW_PRIVATE_TARGETS: { type: 'text', value: 'true' },
            KRS_BASE_URL: { type: 'text', value: `${fixtureBase}/krsapi` },
            GDELT_BASE_URL: { type: 'text', value: `${fixtureBase}/gdelt` },
            HN_BASE_URL: { type: 'text', value: `${fixtureBase}/hn` },
            NBP_BASE_URL: { type: 'text', value: `${fixtureBase}/nbp` },
            SEJM_BASE_URL: { type: 'text', value: `${fixtureBase}/sejm` },
            DANE_GOV_PL_BASE_URL: { type: 'text', value: `${fixtureBase}/dane` },
            GITHUB_BASE_URL: { type: 'text', value: `${fixtureBase}/github` },
            WIKIDATA_BASE_URL: { type: 'text', value: `${fixtureBase}/wikidata` },
            WIKIPEDIA_API_URL: { type: 'text', value: `${fixtureBase}/wikipedia/{lang}` },
            EURLEX_BASE_URL: { type: 'text', value: `${fixtureBase}/eurlex/sparql` },
            // Low daily step budget so the suite exercises real
            // accounting; the exhaustion test drives the counter to
            // the limit directly (see the step-budget describe).
            WORKFLOW_STEPS_DAILY_LIMIT: { type: 'text', value: '50' },
            APP_VERSION: { type: 'text', value: 'test' },
          },
          exports: {
            RateLimiter: { type: 'durable-object', storage: 'sqlite' },
            MissionWorkflow: { type: 'workflow', name: 'radar-missions' },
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
  await seedKey(KEY_LIMITED, 'org-a', ['watch:read'], false, 5);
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

// ============================================================ CF-2
// Missions as Workflows + Durable Object rate limiting. The missions
// below run on the REAL Workflow binding (Miniflare v5 ships the
// Workflows engine — the suite asserts `executor: 'workflow'` on
// creation and resumes approvals via sendEvent). Tests poll the
// mission state in D1 through the API, exactly like a client would.

interface MissionBody extends Record<string, unknown> {
  steps?: Record<string, unknown>[];
}

async function waitForMission(
  id: string,
  key: string,
  statuses: string[],
  timeoutMs = 45_000,
): Promise<MissionBody> {
  const started = Date.now();
  let last: MissionBody = {};
  while (Date.now() - started < timeoutMs) {
    const res = await api(`/v1/missions/${id}`, key);
    expect(res.status).toBe(200);
    last = res.body as MissionBody;
    if (statuses.includes(String(last['status']))) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`mission ${id} did not reach [${statuses.join(', ')}] in ${timeoutMs} ms; last status: ${String(last['status'])}`);
}

function stepOf(mission: MissionBody, stepKey: string): Record<string, unknown> {
  const step = (mission['steps'] ?? []).find((s) => s['step_key'] === stepKey);
  expect(step, `step ${stepKey}`).toBeTruthy();
  return step!;
}

const APPROVAL_TEMPLATE = {
  intent: 'outreach_test',
  steps: [
    { key: 'plan', agent_id: 'PLANNER', kind: 'local', title: 'Plan', requires_approval: false, input: {}, depends_on: [], retry: { max_attempts: 3, backoff_ms: 50 } },
    { key: 'send', agent_id: 'COMMS', kind: 'external_draft', title: 'Draft external message', requires_approval: true, input: { action: 'send_email', channel: 'email' }, depends_on: ['plan'], retry: { max_attempts: 1, backoff_ms: 0 } },
    { key: 'report', agent_id: 'REPORT', kind: 'local', title: 'Report', requires_approval: false, input: {}, depends_on: ['send'], retry: { max_attempts: 3, backoff_ms: 50 } },
  ],
};

describe('missions (CF-2, real Workflow executor)', () => {
  let researchId = '';

  it('runs a company-research mission from the seeded template to done, with step-budget accounting', async () => {
    const usageBefore = await api('/v1/usage/steps', KEY_A);
    expect(usageBefore.status).toBe(200);
    const created = await api('/v1/missions', KEY_A, {
      method: 'POST',
      headers: { 'idempotency-key': 'mission-test-0001' },
      body: JSON.stringify({ template_key: 'company-research', goal: '0000028860', title: 'Fixture research' }),
    });
    expect(created.status).toBe(201);
    expect(created.body['executor']).toBe('workflow');
    expect(created.body['status']).toBe('queued');
    expect((created.body['steps'] as unknown[]).length).toBe(8);
    researchId = String(created.body['id']);

    const done = await waitForMission(researchId, KEY_A, ['done', 'failed', 'blocked']);
    expect(done['status']).toBe('done');
    for (const step of done['steps'] ?? []) expect(step['status'], String(step['step_key'])).toBe('done');
    const business = stepOf(done, 'business');
    expect((business['output'] as Record<string, unknown>)['name']).toBe(krsName);
    const report = stepOf(done, 'report');
    expect(((report['output'] as Record<string, unknown>)['report'] as Record<string, unknown>)['goal']).toBe('0000028860');

    // Budget: exactly the 8 first attempts were consumed and the
    // reservation was fully released at completion.
    const usageAfter = await api('/v1/usage/steps', KEY_A);
    expect(Number(usageAfter.body['consumed']) - Number(usageBefore.body['consumed'])).toBe(8);
    expect(Number(usageAfter.body['reserved'])).toBe(Number(usageBefore.body['reserved']));
  }, 60_000);

  it('replays the stored response for a repeated Idempotency-Key and requires the header', async () => {
    const replay = await api('/v1/missions', KEY_A, {
      method: 'POST',
      headers: { 'idempotency-key': 'mission-test-0001' },
      body: JSON.stringify({ template_key: 'company-research', goal: '0000028860', title: 'Fixture research' }),
    });
    expect(replay.status).toBe(201);
    expect(replay.body['id']).toBe(researchId);
    const list = await api('/v1/missions', KEY_A);
    const mine = (list.body['items'] as Record<string, unknown>[]).filter((m) => m['id'] === researchId);
    expect(mine.length).toBe(1);

    const missing = await api('/v1/missions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ template_key: 'company-research', goal: '0000028860' }),
    });
    expect(missing.status).toBe(400);
    expect((missing.body['error'] as Record<string, unknown>)['code']).toBe('invalid_idempotency_key');
  });

  it('isolates missions per organization and enforces missions scopes', async () => {
    expect((await api(`/v1/missions/${researchId}`, KEY_B)).status).toBe(404);
    const forbidden = await api('/v1/missions', KEY_READONLY, {
      method: 'POST',
      headers: { 'idempotency-key': 'readonly-mission-1' },
      body: JSON.stringify({ template_key: 'market-scan', goal: 'x' }),
    });
    expect(forbidden.status).toBe(403);
    expect((forbidden.body['error'] as Record<string, unknown>)['code']).toBe('insufficient_scope');
  });

  it('runs a market-scan mission for the other organization (same idempotency value, different key namespace)', async () => {
    const created = await api('/v1/missions', KEY_B, {
      method: 'POST',
      headers: { 'idempotency-key': 'mission-test-0001' },
      body: JSON.stringify({ template_key: 'market-scan', goal: 'fixture energy market' }),
    });
    expect(created.status).toBe(201);
    expect(created.body['id']).not.toBe(researchId);
    const done = await waitForMission(String(created.body['id']), KEY_B, ['done', 'failed', 'blocked']);
    expect(done['status']).toBe('done');
    expect((done['steps'] ?? []).length).toBe(7);
    for (const step of done['steps'] ?? []) expect(step['status'], String(step['step_key'])).toBe('done');
  }, 60_000);
});

describe('mission approval gate (CF-2)', () => {
  let missionId = '';

  it('parks the external_draft step in waiting_approval and executes nothing', async () => {
    const created = await api('/v1/missions', KEY_A, {
      method: 'POST',
      headers: { 'idempotency-key': 'approval-test-0001' },
      body: JSON.stringify({ template: APPROVAL_TEMPLATE, goal: 'fixture outreach' }),
    });
    expect(created.status).toBe(201);
    missionId = String(created.body['id']);
    const waiting = await waitForMission(missionId, KEY_A, ['waiting_approval', 'done', 'failed']);
    expect(waiting['status']).toBe('waiting_approval');
    const send = stepOf(waiting, 'send');
    expect(send['status']).toBe('waiting_approval');
    expect(send['output']).toBeNull();
    expect(stepOf(waiting, 'report')['status']).toBe('queued');
    // Cross-key: org-b can neither see nor approve this mission.
    expect((await api(`/v1/missions/${missionId}`, KEY_B)).status).toBe(404);
    expect((await api(`/v1/missions/${missionId}/approve`, KEY_B, { method: 'POST', body: '{}' })).status).toBe(404);
  }, 60_000);

  it('approve resumes the mission; the draft step completes with sent=false', async () => {
    const approved = await api(`/v1/missions/${missionId}/approve`, KEY_A, { method: 'POST', body: '{}' });
    expect(approved.status).toBe(200);
    const resume = approved.body['resume'] as Record<string, unknown>;
    expect(resume['executor']).toBe('workflow');
    expect(resume['resumed']).toBe(true);
    const done = await waitForMission(missionId, KEY_A, ['done', 'failed']);
    expect(done['status']).toBe('done');
    const send = stepOf(done, 'send');
    expect(send['status']).toBe('done');
    expect(send['decision']).toBe('approved');
    const output = send['output'] as Record<string, unknown>;
    expect(output['drafted']).toBe(true);
    expect(output['sent']).toBe(false);
  }, 60_000);

  it('reject ends the mission without executing the gated step', async () => {
    const created = await api('/v1/missions', KEY_A, {
      method: 'POST',
      headers: { 'idempotency-key': 'approval-test-0002' },
      body: JSON.stringify({ template: APPROVAL_TEMPLATE, goal: 'fixture outreach 2' }),
    });
    const id = String(created.body['id']);
    const waiting = await waitForMission(id, KEY_A, ['waiting_approval', 'done', 'failed']);
    expect(waiting['status']).toBe('waiting_approval');
    const rejected = await api(`/v1/missions/${id}/reject`, KEY_A, { method: 'POST', body: '{}' });
    expect(rejected.status).toBe(200);
    const failed = await waitForMission(id, KEY_A, ['failed', 'done']);
    expect(failed['status']).toBe('failed');
    expect(failed['error']).toBe('approval_rejected');
    const send = stepOf(failed, 'send');
    expect(send['status']).toBe('blocked');
    expect(send['output']).toBeNull();
    expect(send['decision']).toBe('rejected');
    expect(stepOf(failed, 'report')['status']).toBe('blocked');
  }, 60_000);
});

describe('rate limiter Durable Object (CF-2)', () => {
  it('admits exactly the per-key limit under parallelism, then 429 with Retry-After', async () => {
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () =>
        mf.dispatchFetch('http://radar.local/v1/watch', { headers: { authorization: `Bearer ${KEY_LIMITED}` } }),
      ),
    );
    const statuses = attempts.map((r) => r.status);
    expect(statuses.filter((s) => s === 200).length).toBe(5);
    expect(statuses.filter((s) => s === 429).length).toBe(3);
    for (const res of attempts) {
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after'));
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(60);
        const body = (await res.json()) as Record<string, unknown>;
        expect((body['error'] as Record<string, unknown>)['code']).toBe('rate_limited');
      }
    }
  });

  it('resets the counter in a new window (time injected into the DO)', async () => {
    const ns = await mf.getDurableObjectNamespace('RATE_LIMITER');
    const stub = ns.getByName('window-reset-probe') as unknown as {
      consume(limit: number, nowMs: number): Promise<{ allowed: boolean; count: number; window_start: number; retry_after_seconds: number }>;
    };
    const t0 = 1_800_000_000_000;
    const first = await stub.consume(2, t0);
    expect(first.allowed).toBe(true);
    expect(first.count).toBe(1);
    const second = await stub.consume(2, t0 + 1_000);
    expect(second.allowed).toBe(true);
    expect(second.count).toBe(2);
    const third = await stub.consume(2, t0 + 2_000);
    expect(third.allowed).toBe(false);
    expect(third.count).toBe(3);
    expect(third.retry_after_seconds).toBeGreaterThanOrEqual(1);
    const nextWindow = await stub.consume(2, t0 + 61_000);
    expect(nextWindow.allowed).toBe(true);
    expect(nextWindow.count).toBe(1);
    expect(nextWindow.window_start).toBeGreaterThan(first.window_start);
  });

  it('a revoked key is rejected even though its DO counter would admit it', async () => {
    expect((await api('/v1/watch', KEY_REVOKED)).status).toBe(401);
  });
});

describe('in-process executor fallback (CF-2)', () => {
  it('drives the same engine to done when the Workflow binding is absent', async () => {
    const env = {
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      KRS_BASE_URL: `${fixtureBase}/krsapi`,
      GDELT_BASE_URL: `${fixtureBase}/gdelt`,
      HN_BASE_URL: `${fixtureBase}/hn`,
      NBP_BASE_URL: `${fixtureBase}/nbp`,
      WORKFLOW_STEPS_DAILY_LIMIT: '50',
    } as unknown as Env;
    expect(selectExecutor(env).kind).toBe('in-process');
    const { mission } = await createMissionRecord(
      env,
      { keyId: 'direct-test-key', organizationId: 'org-a', scopes: ALL_SCOPES, keyName: 'direct' },
      { templateKey: 'market-scan', goal: 'fixture market' },
    );
    const outcome = await driveMissionInProcess(env, mission.id);
    expect(outcome).toBe('done');
    const steps = await loadSteps(db, mission.id);
    expect(steps.length).toBe(7);
    for (const step of steps) expect(step.status, step.step_key).toBe('done');
  }, 60_000);
});

describe('step budget exhaustion (CF-2)', () => {
  it('refuses a new mission with step_budget_exhausted once the day budget is spent', async () => {
    // Drive today's counter to the suite's limit (50) directly — the
    // honest simulation of a day whose Workflow allowance is gone.
    const today = new Date().toISOString().slice(0, 10);
    await db.prepare('UPDATE step_budget_days SET consumed = 50 WHERE day = ?').bind(today).run();
    const usage = await api('/v1/usage/steps', KEY_A);
    expect(usage.body['limit']).toBe(50);
    expect(usage.body['available']).toBe(0);
    const refused = await api('/v1/missions', KEY_A, {
      method: 'POST',
      headers: { 'idempotency-key': 'budget-test-0001' },
      body: JSON.stringify({ template_key: 'company-research', goal: '0000028860' }),
    });
    expect(refused.status).toBe(429);
    expect((refused.body['error'] as Record<string, unknown>)['code']).toBe('step_budget_exhausted');
  });
});

// ============================================================ CF-3
// Web Push on WebCrypto. The suite runs a SECOND Miniflare instance
// whose env carries a test VAPID pair (generated below, never
// committed anywhere else) — the main instance deliberately has no
// VAPID env, which is what the unconfigured scenarios exercise.
//
// The decisive scenario is the watch-alert delivery: the fake push
// service (the fixture server's /push/* route) captures the raw
// request, and the test then
//   (a) verifies the VAPID JWT with node:crypto against the public
//       key from the `k=` parameter (ES256, P1363 signature), and
//   (b) DECRYPTS the body with an independent node:crypto
//       implementation of RFC 8291/8188 (ECDH + HMAC-based HKDF
//       written out step by step) and compares the recovered JSON
//       byte-for-byte with the expected payload.
// The decryptor used here was additionally cross-validated against
// the production `web-push` library's own output during development
// (a scratch check, not part of the suite): the library's ciphertext
// decrypts with this code, and this code decrypts the Worker's
// WebCrypto ciphertext — so agreement here is not two copies of the
// same implementation agreeing with themselves.

const vapidPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const vapidJwk = vapidPair.privateKey.export({ format: 'jwk' });
const VAPID_JWK_JSON = JSON.stringify({
  kty: vapidJwk.kty,
  crv: vapidJwk.crv,
  x: vapidJwk.x,
  y: vapidJwk.y,
  d: vapidJwk.d,
});
const VAPID_PUBLIC = Buffer.concat([
  Buffer.from([0x04]),
  Buffer.from(vapidJwk.x!, 'base64url'),
  Buffer.from(vapidJwk.y!, 'base64url'),
]).toString('base64url');
const VAPID_SUBJECT = 'mailto:radar-cf-test@localhost';

const uaEcdh = createECDH('prime256v1');
uaEcdh.generateKeys();
const UA_P256DH = uaEcdh.getPublicKey(null, 'uncompressed').toString('base64url');
const UA_AUTH_SECRET = randomBytes(16);
const UA_AUTH = UA_AUTH_SECRET.toString('base64url');

const KEY_PUSH_READ = 'rdr_11110007.secret-p-0123456789abcdef0123456789';

function hmacNode(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** Independent RFC 8291/8188 decryption (node:crypto only). Throws on
 * any protocol violation (GCM tag mismatch, bad padding delimiter). */
function decryptPushBody(body: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const uaPublic = uaEcdh.getPublicKey(null, 'uncompressed');
  const ecdhSecret = uaEcdh.computeSecret(asPublic);
  const prkKey = hmacNode(UA_AUTH_SECRET, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info'), Buffer.from([0x00]), uaPublic, asPublic]);
  const ikm = hmacNode(prkKey, Buffer.concat([keyInfo, Buffer.from([0x01])]));
  const prk = hmacNode(salt, ikm);
  const cek = hmacNode(
    prk,
    Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0x00, 0x01])]),
  ).subarray(0, 16);
  const nonce = hmacNode(
    prk,
    Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0x00, 0x01])]),
  ).subarray(0, 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end--;
  expect(end, 'record must contain a padding delimiter').toBeGreaterThan(0);
  expect(plain[end - 1], 'final record delimiter must be 0x02').toBe(0x02);
  return plain.subarray(0, end - 1).toString('utf8');
}

/** Verify the RFC 8292 Authorization header: shape, claims, and the
 * ES256 signature against the public key carried in `k=`. */
function verifyVapidAuthorization(authorization: string, expectedAud: string): void {
  const match = /^vapid t=([^,]+), k=(\S+)$/.exec(authorization);
  expect(match, 'Authorization must be `vapid t=<jwt>, k=<key>`').toBeTruthy();
  const jwt = match![1]!;
  const k = match![2]!;
  expect(k).toBe(VAPID_PUBLIC);
  const [h, c, s] = jwt.split('.') as [string, string, string];
  expect(JSON.parse(Buffer.from(h, 'base64url').toString('utf8'))).toEqual({ typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as Record<string, unknown>;
  expect(claims['aud']).toBe(expectedAud);
  expect(claims['sub']).toBe(VAPID_SUBJECT);
  const nowSec = Math.floor(Date.now() / 1000);
  expect(Number(claims['exp'])).toBeGreaterThan(nowSec);
  expect(Number(claims['exp'])).toBeLessThanOrEqual(nowSec + 24 * 3600);
  const point = Buffer.from(k, 'base64url');
  expect(point.length).toBe(65);
  expect(point[0]).toBe(0x04);
  const publicKey = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33, 65).toString('base64url'),
    },
  });
  const ok = cryptoVerify(
    'sha256',
    Buffer.from(`${h}.${c}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(s, 'base64url'),
  );
  expect(ok, 'VAPID JWT signature must verify').toBe(true);
}

let mfPush: Miniflare;
let dbPush: D1Database;
let persistPushDir = '';

async function apiPush(
  path: string,
  key: string | null,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(init.headers as Record<string, string>) };
  if (key) headers['authorization'] = `Bearer ${key}`;
  const res = await mfPush.dispatchFetch(`http://radar.local${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function seedKeyTo(target: D1Database, raw: string, org: string, scopes: string[]): Promise<void> {
  const prefix = /^rdr_([0-9a-f]{8})\./.exec(raw)![0].slice(0, -1);
  const hash = createHash('sha256').update(raw).digest('hex');
  await target
    .prepare(
      `INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, revoked_at, created_at)
       VALUES (?, ?, 'test', ?, ?, ?, 600, NULL, '2026-12-14T00:00:00.000Z')`,
    )
    .bind(crypto.randomUUID(), org, prefix, hash, JSON.stringify(scopes))
    .run();
}

describe('web push (CF-3, WebCrypto VAPID + aes128gcm)', () => {
  let subId = '';
  let alertId = '';
  let watchPushId = '';
  const endpoint = (): string => `${fixtureBase}/push/device-1`;
  const envPush = (): Env =>
    ({
      DB: dbPush,
      ALLOW_PRIVATE_TARGETS: 'true',
      KRS_BASE_URL: `${fixtureBase}/krsapi`,
      GDELT_BASE_URL: `${fixtureBase}/gdelt`,
      HN_BASE_URL: `${fixtureBase}/hn`,
      NBP_BASE_URL: `${fixtureBase}/nbp`,
      WORKFLOW_STEPS_DAILY_LIMIT: '50',
      VAPID_PUBLIC_KEY: VAPID_PUBLIC,
      VAPID_PRIVATE_KEY_JWK: VAPID_JWK_JSON,
      VAPID_SUBJECT,
    }) as unknown as Env;

  beforeAll(async () => {
    const outdir = join(appDir, '.test-dist');
    persistPushDir = mkdtempSync(join(tmpdir(), 'radar-cf-push-miniflare-'));
    mfPush = new Miniflare({
      workers: [
        {
          config: {
            name: 'radar-cf-push',
            compatibilityDate: '2025-09-01',
            env: {
              DB: { type: 'd1', id: 'radar-cf-push-test' },
              ALLOW_PRIVATE_TARGETS: { type: 'text', value: 'true' },
              KRS_BASE_URL: { type: 'text', value: `${fixtureBase}/krsapi` },
              GDELT_BASE_URL: { type: 'text', value: `${fixtureBase}/gdelt` },
              HN_BASE_URL: { type: 'text', value: `${fixtureBase}/hn` },
              NBP_BASE_URL: { type: 'text', value: `${fixtureBase}/nbp` },
              SEJM_BASE_URL: { type: 'text', value: `${fixtureBase}/sejm` },
              DANE_GOV_PL_BASE_URL: { type: 'text', value: `${fixtureBase}/dane` },
              GITHUB_BASE_URL: { type: 'text', value: `${fixtureBase}/github` },
              WORKFLOW_STEPS_DAILY_LIMIT: { type: 'text', value: '50' },
              APP_VERSION: { type: 'text', value: 'test' },
              VAPID_PUBLIC_KEY: { type: 'text', value: VAPID_PUBLIC },
              VAPID_PRIVATE_KEY_JWK: { type: 'text', value: VAPID_JWK_JSON },
              VAPID_SUBJECT: { type: 'text', value: VAPID_SUBJECT },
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
      resourcePersistencePath: persistPushDir,
      isolatedResourcePersistencePath: persistPushDir,
      enableDevRegistry: false,
      logRequests: false,
    });
    await mfPush.ready;
    dbPush = await mfPush.getD1Database('DB');
    const migrationsDir = join(appDir, 'migrations');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
      for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
        await dbPush.prepare(statement).run();
      }
    }
    await seedKeyTo(dbPush, KEY_A, 'org-a', ALL_SCOPES);
    await seedKeyTo(dbPush, KEY_PUSH_READ, 'org-a', ['push:read']);
  }, 120_000);

  afterAll(async () => {
    await mfPush?.dispose();
    if (persistPushDir) rmSync(persistPushDir, { recursive: true, force: true });
  });

  it('config: configured with the VAPID public key here; unconfigured + subscribe 503 on the no-VAPID worker', async () => {
    const cfg = await apiPush('/v1/push/config', KEY_A);
    expect(cfg.status).toBe(200);
    expect(cfg.body['configured']).toBe(true);
    expect(cfg.body['vapid_public_key']).toBe(VAPID_PUBLIC);

    // The main instance has no VAPID env at all (monolith parity).
    const cfgMain = await api('/v1/push/config', KEY_A);
    expect(cfgMain.status).toBe(200);
    expect(cfgMain.body['configured']).toBe(false);
    expect(cfgMain.body['vapid_public_key']).toBeNull();
    const refused = await api('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint(), keys: { p256dh: UA_P256DH, auth: UA_AUTH } }),
    });
    expect(refused.status).toBe(503);
    expect((refused.body['error'] as Record<string, unknown>)['code']).toBe('push_unconfigured');
    const listMain = await api('/v1/push/subscriptions', KEY_A);
    expect((listMain.body['items'] as unknown[]).length).toBe(0);
  });

  it('enforces push scopes (read-only key cannot subscribe)', async () => {
    expect((await apiPush('/v1/push/config', KEY_PUSH_READ)).status).toBe(200);
    const denied = await apiPush('/v1/push/subscriptions', KEY_PUSH_READ, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint(), keys: { p256dh: UA_P256DH, auth: UA_AUTH } }),
    });
    expect(denied.status).toBe(403);
    expect((denied.body['error'] as Record<string, unknown>)['code']).toBe('insufficient_scope');
  });

  it('subscribes, validates key material, and lists without exposing the full endpoint', async () => {
    const badPoint = await apiPush('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint(), keys: { p256dh: 'AAAA', auth: UA_AUTH } }),
    });
    expect(badPoint.status).toBe(400);
    expect((badPoint.body['error'] as Record<string, unknown>)['code']).toBe('invalid_subscription');
    const badAuth = await apiPush('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint(), keys: { p256dh: UA_P256DH, auth: 'AA' } }),
    });
    expect(badAuth.status).toBe(400);

    const res = await apiPush('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint(), keys: { p256dh: UA_P256DH, auth: UA_AUTH }, user_agent: 'vitest' }),
    });
    expect(res.status).toBe(201);
    expect(res.body['status']).toBe('subscribed');
    subId = String(res.body['id']);

    const list = await apiPush('/v1/push/subscriptions', KEY_A);
    const items = list.body['items'] as Record<string, unknown>[];
    expect(items.length).toBe(1);
    expect(items[0]!['endpoint_host']).toBe(new URL(fixtureBase).host);
    expect(JSON.stringify(list.body)).not.toContain('/push/device-1');
  });

  it('delivers an encrypted watch_alert: VAPID verifies, body decrypts to the exact payload, no plaintext on the wire', async () => {
    const created = await apiPush('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'Push feed' }),
    });
    expect(created.status).toBe(201);
    watchPushId = String(created.body['id']);
    const baseline = await apiPush(`/v1/watch/${watchPushId}/check`, KEY_A, { method: 'POST' });
    expect(baseline.body['status']).toBe('baseline');
    expect(pushRequests.length).toBe(0);

    feedItems = ['Alpha', 'Beta', 'Gamma', 'Delta-push'];
    const changed = await apiPush(`/v1/watch/${watchPushId}/check`, KEY_A, { method: 'POST' });
    expect(changed.body['status']).toBe('changed');
    alertId = String(changed.body['alert_id']);
    expect(alertId).toBeTruthy();

    expect(pushRequests.length).toBe(1);
    const wire = pushRequests[0]!;
    expect(String(wire.headers['content-encoding'])).toBe('aes128gcm');
    expect(String(wire.headers['ttl'])).toBe('3600');
    verifyVapidAuthorization(String(wire.headers['authorization']), new URL(fixtureBase).origin);
    // The header is 86 octets (16 salt + 4 rs + 1 idlen + 65 keyid)
    // and rs must be 4096 (RFC 8291 sections 4-5).
    expect(wire.body.readUInt32BE(16)).toBe(4096);
    expect(wire.body[20]).toBe(65);
    // No plaintext anywhere on the wire.
    const rawText = wire.body.toString('utf8');
    expect(rawText).not.toContain('RADAR WATCH');
    expect(rawText).not.toContain('monitored source changed');
    // The decisive check: independent decryption recovers the payload.
    const plain = decryptPushBody(wire.body);
    expect(plain).toBe(
      JSON.stringify({
        title: 'RADAR WATCH',
        body: 'A monitored source changed. Open RADAR for details.',
        type: 'watch_alert',
        url: '/',
      }),
    );
  });

  it('claim-then-send: the same alert never delivers twice, even across repeated cron-style runs', async () => {
    const again = await notifyWatchAlert(envPush(), alertId);
    expect(again).toBeNull();
    // A cron-style re-run over the same target: content is unchanged
    // since the last snapshot, so no new alert and no new push.
    await dbPush.prepare("UPDATE watch_targets SET next_run_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(watchPushId).run();
    const summary = await runDueChecks(envPush());
    expect(summary.processed).toBeGreaterThanOrEqual(1);
    expect(summary.alerts).toBe(0);
    expect(pushRequests.length).toBe(1);
  });

  it('mission approval and terminal events deliver their exact payload types, each claimed once', async () => {
    const env = envPush();
    const keyCtx = { keyId: 'push-test-key', organizationId: 'org-a', scopes: ALL_SCOPES, keyName: 'push-test' };

    const approval = await createMissionRecord(env, keyCtx, { templateDef: APPROVAL_TEMPLATE, goal: 'push outreach' });
    const parked = await driveMissionInProcess(env, approval.mission.id);
    expect(parked).toBe('waiting_approval');
    expect(pushRequests.length).toBe(2);
    expect(decryptPushBody(pushRequests[1]!.body)).toBe(
      JSON.stringify({
        title: 'RADAR NEXUS',
        body: 'An approval is waiting for your decision in RADAR.',
        type: 'approval_required',
        url: '/',
      }),
    );

    const scan = await createMissionRecord(env, keyCtx, { templateKey: 'market-scan', goal: 'push market' });
    const done = await driveMissionInProcess(env, scan.mission.id);
    expect(done).toBe('done');
    expect(pushRequests.length).toBe(3);
    expect(decryptPushBody(pushRequests[2]!.body)).toBe(
      JSON.stringify({
        title: 'RADAR NEXUS',
        body: 'A mission has completed. Open RADAR for the report.',
        type: 'mission_completed',
        url: '/',
      }),
    );
    // Terminal claim: a replayed finalize notifies nothing more.
    const replay = await notifyMissionTerminal(env, scan.mission.id);
    expect(replay).toBeNull();
    expect(pushRequests.length).toBe(3);
  }, 60_000);

  it('410 from the push service removes the subscription', async () => {
    pushResponseStatus = 410;
    try {
      feedItems = ['Alpha', 'Beta', 'Gamma', 'Delta-push', 'Epsilon-410'];
      const changed = await apiPush(`/v1/watch/${watchPushId}/check`, KEY_A, { method: 'POST' });
      expect(changed.body['status']).toBe('changed');
      expect(changed.body['alert_id']).toBeTruthy();
      expect(pushRequests.length).toBe(4);
      const list = await apiPush('/v1/push/subscriptions', KEY_A);
      expect((list.body['items'] as unknown[]).length).toBe(0);
    } finally {
      pushResponseStatus = 201;
    }
  });

  it('deletes a subscription by id (404 on repeat) and by endpoint via unsubscribe', async () => {
    const res = await apiPush('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint(), keys: { p256dh: UA_P256DH, auth: UA_AUTH } }),
    });
    expect(res.status).toBe(201);
    const id2 = String(res.body['id']);
    const del = await apiPush(`/v1/push/subscriptions/${id2}`, KEY_A, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(del.body['deleted']).toBe(true);
    const delAgain = await apiPush(`/v1/push/subscriptions/${id2}`, KEY_A, { method: 'DELETE' });
    expect(delAgain.status).toBe(404);

    const res2 = await apiPush('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint(), keys: { p256dh: UA_P256DH, auth: UA_AUTH } }),
    });
    expect(res2.status).toBe(201);
    const unsub = await apiPush('/v1/push/unsubscribe', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: endpoint() }),
    });
    expect(unsub.body['deleted']).toBe(true);
    const list = await apiPush('/v1/push/subscriptions', KEY_A);
    expect((list.body['items'] as unknown[]).length).toBe(0);
    expect(subId).toBeTruthy();
  });
});

// ============================================================ CF-4
// Watch adapters for the registry-only sources (Sejm, dane.gov.pl,
// GitHub) + the GitHub hourly budget guard. Fixture shapes copy the
// live APIs verified 2026-12-14; assertions run against the real
// adapter code through the HTTP API and, where the API cannot express
// it (token env, upstream errors), direct adapter calls with a
// hand-built env against the same fixture server and D1.

describe('watch adapters CF-4 (Sejm / dane.gov.pl / GitHub)', () => {
  const envCf4 = (extra: Record<string, unknown> = {}): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      SEJM_BASE_URL: `${fixtureBase}/sejm`,
      DANE_GOV_PL_BASE_URL: `${fixtureBase}/dane`,
      GITHUB_BASE_URL: `${fixtureBase}/github`,
      KRS_BASE_URL: `${fixtureBase}/krsapi`,
      GDELT_BASE_URL: `${fixtureBase}/gdelt`,
      HN_BASE_URL: `${fixtureBase}/hn`,
      NBP_BASE_URL: `${fixtureBase}/nbp`,
      ...extra,
    }) as unknown as Env;

  async function createWatch(type: string, targetRef: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await api('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type, target_ref: targetRef, title: `CF-4 ${type}`, ...extra }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return String(res.body['id']);
  }

  async function checkWatch(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
    return api(`/v1/watch/${id}/check`, KEY_A, { method: 'POST' });
  }

  async function alertsFor(id: string): Promise<Record<string, unknown>[]> {
    const res = await api('/v1/alerts', KEY_A);
    return (res.body['items'] as Record<string, unknown>[]).filter((a) => a['watch_id'] === id);
  }

  async function budgetUsed(): Promise<number> {
    const windowStart = new Date();
    windowStart.setUTCMinutes(0, 0, 0);
    const row = await db
      .prepare('SELECT used FROM provider_budget_hours WHERE provider = ? AND window_start = ?')
      .bind('github', windowStart.toISOString())
      .first<{ used: number }>();
    return row?.used ?? 0;
  }

  it('validates and normalizes CF-4 targets at creation; rejects malformed ones with 400', async () => {
    // Unit-level grammar (same function the API and adapters share).
    expect(validateWatchTarget('sejm', ' 10/71 ')).toBe('10/71');
    expect(validateWatchTarget('dane-gov-pl', '313')).toBe('dataset:313');
    expect(validateWatchTarget('github', 'https://github.com/fixture/repo.git')).toBe('fixture/repo');
    expect(validateWatchTarget('github', 'fixture/repo#releases')).toBe('fixture/repo#releases');
    for (const [type, target] of [
      ['sejm', 'term10'],
      ['sejm', '10/'],
      ['sejm', '0'],
      ['dane-gov-pl', 'x'],
      ['github', 'just-owner'],
      ['github', 'owner/repo#stars'],
      ['github', '../etc'],
      ['github', '-bad/repo'],
    ] as const) {
      expect(() => validateWatchTarget(type, target), `${type}:${target}`).toThrow(ProviderError);
      const res = await api('/v1/watch', KEY_A, { method: 'POST', body: JSON.stringify({ type, target_ref: target }) });
      expect(res.status, `${type}:${target}`).toBe(400);
      expect((res.body['error'] as Record<string, unknown>)['code']).toBe('invalid_target');
    }
    // GitHub schedule floor protects the shared 60/h budget.
    const tooFast = await api('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'github', target_ref: 'fixture/repo', schedule_minutes: 5 }),
    });
    expect(tooFast.status).toBe(400);
    expect((tooFast.body['error'] as Record<string, unknown>)['code']).toBe('invalid_schedule');
  });

  it('sejm term watch: baseline, change alerts once, dedupe blocks the repeated transition', async () => {
    const id = await createWatch('sejm', '10');
    expect((await checkWatch(id)).body['status']).toBe('baseline');
    expect((await checkWatch(id)).body['status']).toBe('unchanged');
    expect(await alertsFor(id)).toHaveLength(0);

    sejmVotingsNum71 = 3; // a new voting appears in the index
    const changed = await checkWatch(id);
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
    expect(await alertsFor(id)).toHaveLength(1);

    sejmVotingsNum71 = 2;
    expect((await checkWatch(id)).body['alert_id']).toBeTruthy();
    sejmVotingsNum71 = 3; // same (prev,new) pair as the first alert
    const again = await checkWatch(id);
    expect(again.body['status']).toBe('changed');
    expect(again.body['alert_id']).toBeFalsy();
    expect(await alertsFor(id)).toHaveLength(2);

    const snapshot = await db
      .prepare('SELECT content, summary FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(id)
      .first<{ content: string; summary: string }>();
    expect(snapshot!.content).toContain('latest_proceeding=71');
    expect(snapshot!.content).toContain('sitting 2026-12-04 | proceeding=71 | votings=3');
    expect(JSON.parse(snapshot!.summary)['latest_proceeding']).toBe(71);
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });
  });

  it('sejm proceeding watch: voting counts are content; unknown term/proceeding are honest errors', async () => {
    const id = await createWatch('sejm', '10/71');
    expect((await checkWatch(id)).body['status']).toBe('baseline');
    sejmVotingYes = 232;
    const changed = await checkWatch(id);
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
    const snapshot = await db
      .prepare('SELECT content FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(id)
      .first<{ content: string }>();
    expect(snapshot!.content).toContain('voting 1 |');
    expect(snapshot!.content).toContain('yes=232');
    sejmVotingYes = 231;
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });

    // Live behaviour: unknown term -> 200 [], unknown proceeding -> 404.
    await expect(fetchSejm(envCf4(), '99')).rejects.toMatchObject({ code: 'not_found' });
    await expect(fetchSejm(envCf4(), '10/999')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('dane.gov.pl dataset watch: structured diff; query watch: title change alerts; 404 is not_found', async () => {
    const datasetId = await createWatch('dane-gov-pl', '313'); // normalized to dataset:313
    const created = await api(`/v1/watch/${datasetId}`, KEY_A);
    expect(created.body['target_ref']).toBe('dataset:313');
    expect((await checkWatch(datasetId)).body['status']).toBe('baseline');
    daneDatasetModified = '2026-12-14T08:00:00Z';
    const changed = await checkWatch(datasetId);
    expect(changed.body['alert_id']).toBeTruthy();
    const [alert] = await alertsFor(datasetId);
    expect((alert!['diff'] as Record<string, unknown>)['kind']).toBe('structured');
    await api(`/v1/watch/${datasetId}/pause`, KEY_A, { method: 'POST' });

    const queryId = await createWatch('dane-gov-pl', 'powietrze');
    expect((await checkWatch(queryId)).body['status']).toBe('baseline');
    const snapshot = await db
      .prepare('SELECT content FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(queryId)
      .first<{ content: string }>();
    // <mark> highlight tags from search results are stripped.
    expect(snapshot!.content).toContain('Jakość powietrza w Polsce');
    expect(snapshot!.content).not.toContain('<mark>');
    daneQueryVersion = 2;
    expect((await checkWatch(queryId)).body['alert_id']).toBeTruthy();
    daneQueryVersion = 1;
    await api(`/v1/watch/${queryId}/pause`, KEY_A, { method: 'POST' });

    await expect(fetchDaneGovPl(envCf4(), 'dataset:99999999')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('github composite watch: releases+commits+issues, PRs filtered, no author e-mail stored, budget charged per request', async () => {
    const before = await budgetUsed();
    const id = await createWatch('github', 'fixture/repo');
    expect((await checkWatch(id)).body['status']).toBe('baseline');
    expect(await budgetUsed()).toBe(before + 3); // 3 feeds = 3 requests, reserved up front

    const snapshot = await db
      .prepare('SELECT content, summary FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(id)
      .first<{ content: string; summary: string }>();
    expect(snapshot!.content).toContain('release v1.0.0');
    expect(snapshot!.content).toContain('commit aaaaaaa');
    expect(snapshot!.content).toContain('issue #5');
    expect(snapshot!.content).not.toContain('Fixture PR');
    expect(snapshot!.content).not.toContain('fixture@example.invalid');
    const summary = JSON.parse(snapshot!.summary) as Record<string, unknown>;
    expect(summary['budget_limit']).toBe(50); // unauthenticated guard under GitHub's 60/h
    expect(summary['upstream_remaining']).toBe(41);

    githubReleaseTag = 'v1.1.0';
    const changed = await checkWatch(id);
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
    expect(await budgetUsed()).toBe(before + 6);
    githubReleaseTag = 'v1.0.0';
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });
  });

  it('github budget exhaustion: check skipped with 429, zero upstream spend, audit entry, retry at window reset', async () => {
    const id = await createWatch('github', 'fixture/repo#releases');
    expect((await checkWatch(id)).body['status']).toBe('baseline');

    // Drive the current hour window to the guard limit.
    const windowStart = new Date();
    windowStart.setUTCMinutes(0, 0, 0);
    const usedBefore = await budgetUsed();
    await db
      .prepare('UPDATE provider_budget_hours SET used = 50 WHERE provider = ? AND window_start = ?')
      .bind('github', windowStart.toISOString())
      .run();
    const upstreamBefore = githubRequestCount;
    try {
      const skipped = await checkWatch(id);
      expect(skipped.status).toBe(429);
      expect(skipped.body['status']).toBe('skipped');
      expect(String(skipped.body['error'])).toContain('budget exhausted');
      expect(skipped.body['retry_at']).toBe(new Date(windowStart.getTime() + 3600_000).toISOString());
      expect(githubRequestCount).toBe(upstreamBefore); // nothing spent upstream

      const watch = await api(`/v1/watch/${id}`, KEY_A);
      expect(String(watch.body['last_error'])).toContain('budget exhausted');
      expect(String(watch.body['next_run_at']) >= String(skipped.body['retry_at'])).toBe(true);

      const audit = await db
        .prepare("SELECT metadata FROM audit_logs WHERE action = 'watch.check_skipped' AND entity_id = ? ORDER BY seq DESC LIMIT 1")
        .bind(id)
        .first<{ metadata: string }>();
      expect(audit).toBeTruthy();
      expect(JSON.parse(audit!.metadata)['reason']).toBe('budget_exhausted');

      // Cron path counts it as skipped, not as an error or a success.
      await db.prepare("UPDATE watch_targets SET next_run_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(id).run();
      const cron = await runDueChecks(envCf4());
      expect(cron.skipped).toBeGreaterThanOrEqual(1);
      expect(githubRequestCount).toBe(upstreamBefore);
    } finally {
      await db
        .prepare('UPDATE provider_budget_hours SET used = ? WHERE provider = ? AND window_start = ?')
        .bind(usedBefore, 'github', windowStart.toISOString())
        .run();
      await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });
    }
  });

  it('github upstream rate limit (403 + remaining 0) surfaces as rate_limited with retry_at; unknown repo is not_found', async () => {
    githubUpstreamRateLimited = true;
    try {
      const err = await fetchGithub(envCf4(), 'fixture/repo#repo').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).code).toBe('rate_limited');
      expect((err as ProviderError).retryAt).toBeTruthy();
    } finally {
      githubUpstreamRateLimited = false;
    }
    await expect(fetchGithub(envCf4(), 'fixture/nope#releases')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('github token env: Authorization sent, budget ceiling raised; reserve is atomic under parallelism', async () => {
    const result = await fetchGithub(envCf4({ GITHUB_TOKEN: 'fixture-token-not-a-secret' }), 'fixture/repo#repo');
    expect(githubLastAuthorization).toBe('Bearer fixture-token-not-a-secret');
    expect(result.summary['authenticated']).toBe(true);
    expect(result.summary['budget_limit']).toBe(4500);
    expect(result.content).toContain('repo_meta');

    // Parallel reservations against a fresh provider bucket: exactly
    // the limit is admitted, the rest refused — no double-spend.
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => reserveProviderBudget(envCf4(), 'fixture-budget', 1, 5)),
    );
    expect(attempts.filter((a) => a.ok)).toHaveLength(5);
    expect(attempts.filter((a) => !a.ok)).toHaveLength(3);
    await db.prepare("DELETE FROM provider_budget_hours WHERE provider = 'fixture-budget'").run();
  });

  it('source registry + verify probes cover the three CF-4 sources', async () => {
    const sources = await api('/v1/sources', KEY_A);
    const items = sources.body['items'] as Record<string, unknown>[];
    for (const id of ['sejm', 'dane-gov-pl', 'github']) {
      const row = items.find((s) => s['id'] === id);
      expect(row, id).toBeTruthy();
      expect(row!['watch_type']).toBe(id);
      expect(row!['status']).toBe('connected');
    }
    for (const id of ['sejm', 'dane-gov-pl', 'github']) {
      const probe = await api(`/v1/sources/${id}/verify`, KEY_A, { method: 'POST' });
      expect(probe.status, `${id}: ${JSON.stringify(probe.body)}`).toBe(200);
      expect(probe.body['ok']).toBe(true);
    }
  });

  it('migration 0005 re-applied over live data preserves snapshots and alerts (D1 CASCADE trap)', async () => {
    const countsBefore = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM watch_targets) AS watches,
                (SELECT COUNT(*) FROM snapshots) AS snapshots,
                (SELECT COUNT(*) FROM alerts) AS alerts`,
      )
      .first<{ watches: number; snapshots: number; alerts: number }>();
    expect(countsBefore!.snapshots).toBeGreaterThan(0);
    expect(countsBefore!.alerts).toBeGreaterThan(0);

    const sql = readFileSync(join(appDir, 'migrations', '0005_cf4_watch_adapters.sql'), 'utf8');
    for (const statement of splitSqlStatements(sql)) {
      await db.prepare(statement).run();
    }
    const countsAfter = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM watch_targets) AS watches,
                (SELECT COUNT(*) FROM snapshots) AS snapshots,
                (SELECT COUNT(*) FROM alerts) AS alerts`,
      )
      .first<{ watches: number; snapshots: number; alerts: number }>();
    expect(countsAfter).toEqual(countsBefore);

    // The expanded CHECK is live and the audit chain still verifies.
    const id = await createWatch('sejm', '10/71');
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });
    const verify = await api('/v1/audit/verify', KEY_A);
    expect(verify.status).toBe(200);
    expect(verify.body['ok']).toBe(true);
  });
});

// ------------------------------------------------------------ CF-5
// Wikidata / Wikipedia / EUR-Lex watch adapters. Fixture shapes copy
// the live APIs verified 2026-12-14 (wbgetentities, MediaWiki
// formatversion=2, SPARQL results JSON); EUR-Lex's live quirks that
// shaped the adapter (SPARQL false negatives, 52-57 s filter scans,
// 62 MB CELLAR object) are documented in providers.ts and cannot be
// fixture-tested — what IS tested here is the adapter contract:
// canonical snapshots, structured diffs, honest errors, timeouts.

const SPARQL_FIXTURE_QUERY = [
  'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>',
  'SELECT ?work ?eif WHERE {',
  '  <http://publications.europa.eu/resource/cellar/fixture-work> cdm:resource_legal_date_entry-into-force ?eif .',
  '  BIND(<http://publications.europa.eu/resource/cellar/fixture-work> AS ?work)',
  '} LIMIT 10',
].join('\n');

describe('watch adapters CF-5 (Wikidata / Wikipedia / EUR-Lex)', () => {
  beforeAll(async () => {
    // The CF-4 block's last test re-applies migration 0005 over live
    // data, which rebuilds watch_targets with the CF-4-era CHECK
    // constraint. Re-applying 0006 (idempotent by design, like 0005)
    // restores the final schema before any CF-5 watch is created.
    const sql = readFileSync(join(appDir, 'migrations', '0006_cf5_watch_adapters.sql'), 'utf8');
    for (const statement of splitSqlStatements(sql)) {
      await db.prepare(statement).run();
    }
  });

  const envCf5 = (extra: Record<string, unknown> = {}): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      WIKIDATA_BASE_URL: `${fixtureBase}/wikidata`,
      WIKIPEDIA_API_URL: `${fixtureBase}/wikipedia/{lang}`,
      EURLEX_BASE_URL: `${fixtureBase}/eurlex/sparql`,
      SEJM_BASE_URL: `${fixtureBase}/sejm`,
      DANE_GOV_PL_BASE_URL: `${fixtureBase}/dane`,
      GITHUB_BASE_URL: `${fixtureBase}/github`,
      KRS_BASE_URL: `${fixtureBase}/krsapi`,
      GDELT_BASE_URL: `${fixtureBase}/gdelt`,
      HN_BASE_URL: `${fixtureBase}/hn`,
      NBP_BASE_URL: `${fixtureBase}/nbp`,
      ...extra,
    }) as unknown as Env;

  async function createWatch(type: string, targetRef: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await api('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type, target_ref: targetRef, title: `CF-5 ${type}`, ...extra }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return String(res.body['id']);
  }

  async function checkWatch(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
    return api(`/v1/watch/${id}/check`, KEY_A, { method: 'POST' });
  }

  async function alertsFor(id: string): Promise<Record<string, unknown>[]> {
    const res = await api('/v1/alerts', KEY_A);
    return (res.body['items'] as Record<string, unknown>[]).filter((a) => a['watch_id'] === id);
  }

  async function sourceRow(id: string): Promise<Record<string, unknown>> {
    const row = await db.prepare('SELECT * FROM sources WHERE id = ?').bind(id).first<Record<string, unknown>>();
    expect(row, id).toBeTruthy();
    return row!;
  }

  it('validates and normalizes CF-5 targets at creation; rejects malformed ones with 400', async () => {
    expect(validateWatchTarget('wikidata', ' Q270 ')).toBe('Q270');
    expect(validateWatchTarget('wikidata', 'Q270#P31,P625,P31')).toBe('Q270#P31,P625');
    expect(validateWatchTarget('wikipedia', 'Warszawa')).toBe('pl:Warszawa');
    expect(validateWatchTarget('wikipedia', 'en:Warsaw#content')).toBe('en:Warsaw#content');
    expect(validateWatchTarget('eur-lex', SPARQL_FIXTURE_QUERY)).toBe(SPARQL_FIXTURE_QUERY);
    for (const [type, target] of [
      ['wikidata', 'X270'],
      ['wikidata', 'Q0'],
      ['wikidata', 'Q270#X31'],
      ['wikidata', 'Q270#P0'],
      ['wikipedia', 'pl:'],
      ['wikipedia', 'Bad [Title]'],
      ['wikipedia', 'pl:Warszawa#full'],
      ['eur-lex', 'SELECT ?s WHERE { ?s ?p ?o }'],
      ['eur-lex', 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5000'],
      ['eur-lex', 'DELETE WHERE { ?s ?p ?o }'],
      ['eur-lex', 'SELECT ?s WHERE { SERVICE <https://example.org/sparql> { ?s ?p ?o } } LIMIT 5'],
    ] as const) {
      expect(() => validateWatchTarget(type, target), `${type}:${target.slice(0, 40)}`).toThrow(ProviderError);
      const res = await api('/v1/watch', KEY_A, { method: 'POST', body: JSON.stringify({ type, target_ref: target }) });
      expect(res.status, `${type}:${target.slice(0, 40)}`).toBe(400);
      expect((res.body['error'] as Record<string, unknown>)['code']).toBe('invalid_target');
    }
  });

  it('wikidata watch: canonical snapshot, claim change = 1 structured alert, dedupe on repeated transition, label + claim-add changes alert', async () => {
    const id = await createWatch('wikidata', 'Q123');
    expect((await checkWatch(id)).body['status']).toBe('baseline');
    expect((await checkWatch(id)).body['status']).toBe('unchanged');
    expect(await alertsFor(id)).toHaveLength(0);

    const snapshot = await db
      .prepare('SELECT content, summary FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(id)
      .first<{ content: string; summary: string }>();
    const record = JSON.parse(snapshot!.content) as Record<string, unknown>;
    expect(record['entity']).toBe('Q123');
    expect(record['label_pl']).toBe('Fixture Miasto');
    expect(record['claim_P31']).toEqual(['Q515']);
    expect(record['claim_P1082']).toEqual(['+573000']);
    expect(record['sitelinks_count']).toBe(2);
    expect(JSON.parse(snapshot!.summary)['claims']).toBe(2);

    wikidataPopulation = '+574000';
    const changed = await checkWatch(id);
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
    const [alert] = await alertsFor(id);
    const diff = alert!['diff'] as { kind: string; changed_fields: { field: string }[] };
    expect(diff.kind).toBe('structured');
    expect(diff.changed_fields.map((f) => f.field)).toContain('claim_P1082');
    expect(await alertsFor(id)).toHaveLength(1);

    // Same (prev,new) transition again -> changed, but dedupe blocks
    // a second alert for the identical pair.
    wikidataPopulation = '+573000';
    expect((await checkWatch(id)).body['alert_id']).toBeTruthy();
    wikidataPopulation = '+574000';
    const again = await checkWatch(id);
    expect(again.body['status']).toBe('changed');
    expect(again.body['alert_id']).toBeFalsy();
    expect(await alertsFor(id)).toHaveLength(2);
    wikidataPopulation = '+573000';
    expect((await checkWatch(id)).body['status']).toBe('changed');

    // Label change and claim addition are first-class diff fields.
    wikidataLabelPl = 'Fixture Miasto Nowe';
    const labelChange = await checkWatch(id);
    expect(labelChange.body['alert_id']).toBeTruthy();
    const [labelAlert] = await alertsFor(id); // alerts list is newest-first
    expect((labelAlert!['diff'] as { changed_fields: { field: string }[] }).changed_fields.map((f) => f.field)).toContain('label_pl');
    wikidataExtraClaim = true;
    const claimAdd = await checkWatch(id);
    expect(claimAdd.body['alert_id']).toBeTruthy();
    wikidataExtraClaim = false;
    wikidataLabelPl = 'Fixture Miasto';
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });

    // Property-filtered target: only the listed property is snapshotted.
    const filtered = await fetchWikidata(envCf5(), 'Q123#P31');
    const filteredRecord = JSON.parse(filtered.content) as Record<string, unknown>;
    expect(filteredRecord['claim_P31']).toEqual(['Q515']);
    expect(filteredRecord['claim_P1082']).toBeUndefined();
    expect(filtered.summary['claims']).toBe(1);
  });

  it('wikidata missing entity: honest error, health recorded as error, no false alert', async () => {
    const id = await createWatch('wikidata', 'Q404');
    const failed = await checkWatch(id);
    expect(failed.status).toBe(502);
    expect(failed.body['status']).toBe('error');
    expect(String(failed.body['error'])).toContain('not found');
    expect(await alertsFor(id)).toHaveLength(0);
    const source = await sourceRow('wikidata');
    expect(source['last_status']).toBe('error');
    expect(String(source['last_error'])).toContain('not found');
    const watch = await api(`/v1/watch/${id}`, KEY_A);
    expect(String(watch.body['last_error'])).toContain('not found');
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });
    await expect(fetchWikidata(envCf5(), 'Q404')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('wikipedia revisions mode: new revision alerts; extract-only change does not; content mode: extract change alerts', async () => {
    const id = await createWatch('wikipedia', 'Warszawa');
    const created = await api(`/v1/watch/${id}`, KEY_A);
    expect(created.body['target_ref']).toBe('pl:Warszawa');
    expect((await checkWatch(id)).body['status']).toBe('baseline');

    wikiRevid = 800002;
    wikiComment = 'fixture edit two';
    const changed = await checkWatch(id);
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
    const snapshot = await db
      .prepare('SELECT content FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(id)
      .first<{ content: string }>();
    const record = JSON.parse(snapshot!.content) as Record<string, unknown>;
    expect(record['revision_id']).toBe(800002);
    expect(record['comment']).toBe('fixture edit two');
    expect(record['extract_hash']).toBeUndefined();

    // Revisions mode excludes the extract: a text-only change is not
    // a signal here.
    wikiExtract = 'Fixture lead version two.';
    expect((await checkWatch(id)).body['status']).toBe('unchanged');
    expect(await alertsFor(id)).toHaveLength(1);
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });

    // Content mode hashes the lead: the same extract change alerts.
    const contentId = await createWatch('wikipedia', 'pl:Warszawa#content');
    expect((await checkWatch(contentId)).body['status']).toBe('baseline');
    wikiExtract = 'Fixture lead version three.';
    const contentChanged = await checkWatch(contentId);
    expect(contentChanged.body['status']).toBe('changed');
    expect(contentChanged.body['alert_id']).toBeTruthy();
    wikiExtract = 'Fixture lead version one.';
    wikiRevid = 800001;
    wikiComment = 'fixture edit one';
    await api(`/v1/watch/${contentId}/pause`, KEY_A, { method: 'POST' });

    await expect(fetchWikipedia(envCf5(), 'pl:Missing Article')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('eur-lex watch: SPARQL rows snapshot, value change alerts; upstream 500 and slow endpoint are honest errors without false alerts', async () => {
    const id = await createWatch('eur-lex', SPARQL_FIXTURE_QUERY);
    expect((await checkWatch(id)).body['status']).toBe('baseline');
    expect((await checkWatch(id)).body['status']).toBe('unchanged');
    eurlexEif = '2018-05-26';
    const changed = await checkWatch(id);
    expect(changed.body['status']).toBe('changed');
    expect(changed.body['alert_id']).toBeTruthy();
    expect(await alertsFor(id)).toHaveLength(1);
    const snapshot = await db
      .prepare('SELECT content, summary FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1')
      .bind(id)
      .first<{ content: string; summary: string }>();
    expect(snapshot!.content).toContain('eif=2018-05-26');
    expect(JSON.parse(snapshot!.summary)['rows']).toBe(1);
    eurlexEif = '2018-05-25';
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });

    // Upstream 500: check errors, health shows it, nothing alerts.
    const boomId = await createWatch('eur-lex', SPARQL_FIXTURE_QUERY.replace('fixture-work', 'fixture-work BOOM'));
    const boom = await checkWatch(boomId);
    expect(boom.status).toBe(502);
    expect(boom.body['status']).toBe('error');
    expect(await alertsFor(boomId)).toHaveLength(0);
    const source = await sourceRow('eur-lex-cellar');
    expect(source['last_status']).toBe('error');
    await api(`/v1/watch/${boomId}/pause`, KEY_A, { method: 'POST' });

    // Slow endpoint class: the adapter timeout fires as a named
    // 'timeout' error instead of hanging the check.
    const slowQuery = SPARQL_FIXTURE_QUERY.replace('fixture-work', 'fixture-work HANG');
    await expect(fetchEurLex(envCf5({ EURLEX_TIMEOUT_MS: '1500' }), slowQuery)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('wikidata alert delivers exactly one Web Push across replayed notification attempts (CF-3 claim-then-send)', async () => {
    pushResponseStatus = 201;
    const envPushCf5 = envCf5({
      VAPID_PUBLIC_KEY: VAPID_PUBLIC,
      VAPID_PRIVATE_KEY_JWK: VAPID_JWK_JSON,
      VAPID_SUBJECT,
    });
    await db
      .prepare(
        `INSERT INTO push_subscriptions (id, organization_id, api_key_id, endpoint, p256dh_key, auth_key, user_agent, created_at, updated_at)
         VALUES (?, 'org-a', NULL, ?, ?, ?, 'cf5-test', ?, ?)`,
      )
      .bind(crypto.randomUUID(), `${fixtureBase}/push/cf5-device`, UA_P256DH, UA_AUTH, new Date().toISOString(), new Date().toISOString())
      .run();
    try {
      const id = await createWatch('wikidata', 'Q123');
      const baseline = await runWatchCheck(envPushCf5, id);
      expect(baseline.status).toBe('baseline');
      const before = pushRequests.length;
      wikidataPopulation = '+575000';
      const changed = await runWatchCheck(envPushCf5, id);
      expect(changed.status).toBe('changed');
      expect(changed.alert_id).toBeTruthy();
      expect(pushRequests.length).toBe(before + 1);
      // Replay of the same alert's notification (cron re-run, Workflow
      // replay) must not deliver again: the claim marker is consumed.
      await notifyWatchAlert(envPushCf5, changed.alert_id!);
      expect(pushRequests.length).toBe(before + 1);
      wikidataPopulation = '+573000';
      await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });
    } finally {
      await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(`${fixtureBase}/push/cf5-device`).run();
    }
  });

  it('source registry + verify probes cover the three CF-5 sources (EUR-Lex honestly unstable)', async () => {
    const sources = await api('/v1/sources', KEY_A);
    const items = sources.body['items'] as Record<string, unknown>[];
    const expectations: Record<string, { watch_type: string; status: string }> = {
      wikidata: { watch_type: 'wikidata', status: 'connected' },
      wikipedia: { watch_type: 'wikipedia', status: 'connected' },
      'eur-lex-cellar': { watch_type: 'eur-lex', status: 'unstable' },
    };
    for (const [id, expected] of Object.entries(expectations)) {
      const row = items.find((s) => s['id'] === id);
      expect(row, id).toBeTruthy();
      expect(row!['watch_type'], id).toBe(expected.watch_type);
      expect(row!['status'], id).toBe(expected.status);
    }
    for (const id of ['wikidata', 'wikipedia', 'eur-lex-cellar']) {
      const probe = await api(`/v1/sources/${id}/verify`, KEY_A, { method: 'POST' });
      expect(probe.status, `${id}: ${JSON.stringify(probe.body)}`).toBe(200);
      expect(probe.body['ok']).toBe(true);
    }
  });

  it('migration 0006 re-applied over live data preserves snapshots and alerts (D1 CASCADE trap)', async () => {
    const countsBefore = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM watch_targets) AS watches,
                (SELECT COUNT(*) FROM snapshots) AS snapshots,
                (SELECT COUNT(*) FROM alerts) AS alerts`,
      )
      .first<{ watches: number; snapshots: number; alerts: number }>();
    expect(countsBefore!.snapshots).toBeGreaterThan(0);
    expect(countsBefore!.alerts).toBeGreaterThan(0);

    const sql = readFileSync(join(appDir, 'migrations', '0006_cf5_watch_adapters.sql'), 'utf8');
    for (const statement of splitSqlStatements(sql)) {
      await db.prepare(statement).run();
    }
    const countsAfter = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM watch_targets) AS watches,
                (SELECT COUNT(*) FROM snapshots) AS snapshots,
                (SELECT COUNT(*) FROM alerts) AS alerts`,
      )
      .first<{ watches: number; snapshots: number; alerts: number }>();
    expect(countsAfter).toEqual(countsBefore);

    const id = await createWatch('wikidata', 'Q270');
    await api(`/v1/watch/${id}/pause`, KEY_A, { method: 'POST' });
    const verify = await api('/v1/audit/verify', KEY_A);
    expect(verify.status).toBe(200);
    expect(verify.body['ok']).toBe(true);
  });
});

// ============================================================ CF-6
// Web Push fan-out via Cloudflare Queues. A THIRD Miniflare instance
// binds the REAL queue: the producer binding (env PUSH_QUEUE,
// { type: 'queue' }) and the consumer trigger ({ type: 'queue' } in
// the worker config's triggers — the Miniflare v5 shape verified
// against the installed package's type definitions). Messages the
// producer sends are delivered by Miniflare's queue service to the
// same Worker's queue() handler; the tests poll D1 / the fake push
// service until the asynchronous fan-out settles, instead of calling
// the consumer handler directly. (Direct handler invocation exists as
// an exported function — handlePushQueueBatch — but this suite does
// not need the fallback.)
//
// A FOURTH instance without the queue binding (VAPID configured)
// covers the sync-fallback scenarios — the CF-3 instance cannot be
// reused across describe blocks (its afterAll disposes it).
//
// The queue instance's daily queue-operation budget is 600 ops (= 200
// messages at 3 ops each) so the scenarios can do exact accounting:
//   fan-out of 60 subs        -> 180 ops reserved
//   second alert, 60 subs     -> 180 ops (55 sent + 5 gone)
//   third alert, 55 subs      -> 165 ops (all dead after retries)
//   total                     -> 525 of 600
// The budget-exhaustion scenario then drives the counter to 591,
// leaving 9 ops (3 messages) — too few for org-b's 5 subscriptions.

let mfQueue: Miniflare;
let dbQueue: D1Database;
let persistQueueDir = '';

/** A fourth instance WITHOUT the queue binding (VAPID configured):
 * the sync-fallback context. The CF-3 instance (mfPush) cannot be
 * reused here — its describe block disposes it in afterAll. */
let mfFallback: Miniflare;
let dbFallback: D1Database;
let persistFallbackDir = '';

async function apiFallback(
  path: string,
  key: string | null,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(init.headers as Record<string, string>) };
  if (key) headers['authorization'] = `Bearer ${key}`;
  const res = await mfFallback.dispatchFetch(`http://radar.local${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function apiQueue(
  path: string,
  key: string | null,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(init.headers as Record<string, string>) };
  if (key) headers['authorization'] = `Bearer ${key}`;
  const res = await mfQueue.dispatchFetch(`http://radar.local${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function waitForCount(fn: () => Promise<number>, target: number, timeoutMs: number, label: string): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (last < target && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    last = await fn();
  }
  expect(last, `${label}: expected ${target}, got ${last} after ${timeoutMs}ms`).toBe(target);
  return last;
}

async function deliveryStatusCounts(eventId: string): Promise<Record<string, number>> {
  const { results } = await dbQueue
    .prepare('SELECT status, COUNT(*) AS n FROM push_deliveries WHERE event_id = ? GROUP BY status')
    .bind(eventId)
    .all<{ status: string; n: number }>();
  const out: Record<string, number> = {};
  for (const r of results) out[r.status] = r.n;
  return out;
}

describe('web push fan-out via Queues (CF-6)', () => {
  let watchQueueId = '';
  let alert1 = '';
  let alert2 = '';
  let alert3 = '';

  const envQueue = (): Env =>
    ({
      DB: dbQueue,
      ALLOW_PRIVATE_TARGETS: 'true',
      VAPID_PUBLIC_KEY: VAPID_PUBLIC,
      VAPID_PRIVATE_KEY_JWK: VAPID_JWK_JSON,
      VAPID_SUBJECT,
    }) as unknown as Env;

  async function subscribeN(key: string, prefix: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const res = await apiQueue('/v1/push/subscriptions', key, {
        method: 'POST',
        body: JSON.stringify({
          endpoint: `${fixtureBase}/push/${prefix}-${i}`,
          keys: { p256dh: UA_P256DH, auth: UA_AUTH },
          user_agent: 'vitest-cf6',
        }),
      });
      expect(res.status, `subscribe ${prefix}-${i}`).toBe(201);
    }
  }

  async function changeFeedAndCheck(key: string, watchId: string, item: string): Promise<string> {
    feedItems = [...feedItems, item];
    const changed = await apiQueue(`/v1/watch/${watchId}/check`, key, { method: 'POST' });
    expect(changed.body['status']).toBe('changed');
    const id = String(changed.body['alert_id']);
    expect(id).toBeTruthy();
    return id;
  }

  beforeAll(async () => {
    const outdir = join(appDir, '.test-dist');
    persistQueueDir = mkdtempSync(join(tmpdir(), 'radar-cf-queue-miniflare-'));
    mfQueue = new Miniflare({
      workers: [
        {
          config: {
            name: 'radar-cf-queue',
            compatibilityDate: '2025-09-01',
            triggers: [
              { type: 'scheduled', schedule: '*/15 * * * *' },
              // The real consumer: Miniflare's queue service delivers
              // batches to this Worker's queue() export. retryDelay is
              // 1 (second) so the dead-letter scenario stays fast;
              // production wrangler.toml uses 60.
              {
                type: 'queue',
                name: 'radar-push',
                maxBatchSize: 10,
                maxBatchTimeout: 1,
                maxConcurrency: 5,
                maxRetries: 3,
                retryDelay: 1,
                deadLetterQueue: 'radar-push-dlq',
              },
            ],
            env: {
              DB: { type: 'd1', id: 'radar-cf-queue-test' },
              PUSH_QUEUE: { type: 'queue', name: 'radar-push' },
              ALLOW_PRIVATE_TARGETS: { type: 'text', value: 'true' },
              KRS_BASE_URL: { type: 'text', value: `${fixtureBase}/krsapi` },
              GDELT_BASE_URL: { type: 'text', value: `${fixtureBase}/gdelt` },
              HN_BASE_URL: { type: 'text', value: `${fixtureBase}/hn` },
              NBP_BASE_URL: { type: 'text', value: `${fixtureBase}/nbp` },
              WORKFLOW_STEPS_DAILY_LIMIT: { type: 'text', value: '50' },
              PUSH_QUEUE_OPS_DAILY_LIMIT: { type: 'text', value: '600' },
              APP_VERSION: { type: 'text', value: 'test' },
              VAPID_PUBLIC_KEY: { type: 'text', value: VAPID_PUBLIC },
              VAPID_PRIVATE_KEY_JWK: { type: 'text', value: VAPID_JWK_JSON },
              VAPID_SUBJECT: { type: 'text', value: VAPID_SUBJECT },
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
      resourcePersistencePath: persistQueueDir,
      isolatedResourcePersistencePath: persistQueueDir,
      enableDevRegistry: false,
      logRequests: false,
    });
    await mfQueue.ready;
    dbQueue = await mfQueue.getD1Database('DB');
    const migrationsDir = join(appDir, 'migrations');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
      for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
        await dbQueue.prepare(statement).run();
      }
    }
    await seedKeyTo(dbQueue, KEY_A, 'org-a', ALL_SCOPES);
    await seedKeyTo(dbQueue, KEY_B, 'org-b', ALL_SCOPES);

    persistFallbackDir = mkdtempSync(join(tmpdir(), 'radar-cf-fallback-miniflare-'));
    mfFallback = new Miniflare({
      workers: [
        {
          config: {
            name: 'radar-cf-fallback',
            compatibilityDate: '2025-09-01',
            env: {
              DB: { type: 'd1', id: 'radar-cf-fallback-test' },
              ALLOW_PRIVATE_TARGETS: { type: 'text', value: 'true' },
              KRS_BASE_URL: { type: 'text', value: `${fixtureBase}/krsapi` },
              GDELT_BASE_URL: { type: 'text', value: `${fixtureBase}/gdelt` },
              HN_BASE_URL: { type: 'text', value: `${fixtureBase}/hn` },
              NBP_BASE_URL: { type: 'text', value: `${fixtureBase}/nbp` },
              WORKFLOW_STEPS_DAILY_LIMIT: { type: 'text', value: '50' },
              APP_VERSION: { type: 'text', value: 'test' },
              VAPID_PUBLIC_KEY: { type: 'text', value: VAPID_PUBLIC },
              VAPID_PRIVATE_KEY_JWK: { type: 'text', value: VAPID_JWK_JSON },
              VAPID_SUBJECT: { type: 'text', value: VAPID_SUBJECT },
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
      resourcePersistencePath: persistFallbackDir,
      isolatedResourcePersistencePath: persistFallbackDir,
      enableDevRegistry: false,
      logRequests: false,
    });
    await mfFallback.ready;
    dbFallback = await mfFallback.getD1Database('DB');
    const migrationsDir2 = join(appDir, 'migrations');
    for (const file of readdirSync(migrationsDir2).filter((f) => f.endsWith('.sql')).sort()) {
      for (const statement of splitSqlStatements(readFileSync(join(migrationsDir2, file), 'utf8'))) {
        await dbFallback.prepare(statement).run();
      }
    }
    await seedKeyTo(dbFallback, KEY_A, 'org-a', ALL_SCOPES);
  }, 120_000);

  afterAll(async () => {
    await mfQueue?.dispose();
    await mfFallback?.dispose();
    if (persistQueueDir) rmSync(persistQueueDir, { recursive: true, force: true });
    if (persistFallbackDir) rmSync(persistFallbackDir, { recursive: true, force: true });
  });

  it('config reports fanout_mode=queue with the operation budget; the no-binding instance stays sync_fallback', async () => {
    const cfg = await apiQueue('/v1/push/config', KEY_A);
    expect(cfg.status).toBe(200);
    expect(cfg.body['fanout_mode']).toBe('queue');
    const budget = cfg.body['queue_budget'] as Record<string, unknown>;
    expect(budget['limit']).toBe(600);
    expect(budget['ops_reserved']).toBe(0);
    expect(budget['ops_available']).toBe(600);

    const cfgFallback = await apiFallback('/v1/push/config', KEY_A);
    expect(cfgFallback.body['fanout_mode']).toBe('sync_fallback');
    expect(cfgFallback.body['queue_budget']).toBeNull();
  });

  it('fan-out beyond the old 40 cap: 60 subscriptions -> 60 queued deliveries, all sent, one decrypts exactly', async () => {
    await subscribeN(KEY_A, 'q', 60);
    feedItems = ['Alpha', 'Beta'];
    const created = await apiQueue('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'CF-6 feed' }),
    });
    expect(created.status).toBe(201);
    watchQueueId = String(created.body['id']);
    const baseline = await apiQueue(`/v1/watch/${watchQueueId}/check`, KEY_A, { method: 'POST' });
    expect(baseline.body['status']).toBe('baseline');

    const requestsBefore = pushRequests.filter((r) => r.url.startsWith('/push/q-')).length;
    expect(requestsBefore).toBe(0);
    alert1 = await changeFeedAndCheck(KEY_A, watchQueueId, 'Cf6-one');

    // 60 delivery rows exist synchronously (producer), all settle to
    // sent asynchronously through the REAL queue binding + consumer.
    const rows = await dbQueue.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?').bind(alert1).first<{ n: number }>();
    expect(rows!.n).toBe(60);
    await waitForCount(
      async () => (await deliveryStatusCounts(alert1))['sent'] ?? 0,
      60,
      90_000,
      'alert1 sent deliveries',
    );
    await waitForCount(
      async () => pushRequests.filter((r) => r.url.startsWith('/push/q-')).length,
      60,
      30_000,
      'alert1 push requests',
    );
    // One captured delivery decrypts to the exact CF-3 payload.
    const wire = pushRequests.filter((r) => r.url.startsWith('/push/q-'))[0]!;
    expect(decryptPushBody(wire.body)).toBe(
      JSON.stringify({
        title: 'RADAR WATCH',
        body: 'A monitored source changed. Open RADAR for details.',
        type: 'watch_alert',
        url: '/',
      }),
    );
    // The deliveries endpoint shows the settled fan-out (own org).
    const list = await apiQueue('/v1/push/deliveries?limit=200', KEY_A);
    const items = (list.body['items'] as Record<string, unknown>[]).filter((d) => d['event_id'] === alert1);
    expect(items.length).toBe(60);
    expect(items.every((d) => d['status'] === 'sent' && d['response_code'] === 201)).toBe(true);
    // Budget accounting: 60 messages x 3 ops reserved.
    const cfg = await apiQueue('/v1/push/config', KEY_A);
    expect((cfg.body['queue_budget'] as Record<string, unknown>)['ops_reserved']).toBe(180);
  }, 180_000);

  it('duplicate event fans out nothing twice (claim still rules in queue mode)', async () => {
    const again = await notifyWatchAlert(envQueue(), alert1);
    expect(again).toBeNull();
    const rows = await dbQueue.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?').bind(alert1).first<{ n: number }>();
    expect(rows!.n).toBe(60);
    expect(pushRequests.filter((r) => r.url.startsWith('/push/q-')).length).toBe(60);
  });

  it('410 for a subset removes only those subscriptions; the other 55 deliver', async () => {
    for (let i = 0; i < 5; i++) pushStatusByPath.set(`/push/q-${i}`, 410);
    try {
      alert2 = await changeFeedAndCheck(KEY_A, watchQueueId, 'Cf6-two');
      await waitForCount(
        async () => (await deliveryStatusCounts(alert2))['sent'] ?? 0,
        55,
        90_000,
        'alert2 sent deliveries',
      );
      await waitForCount(
        async () => (await deliveryStatusCounts(alert2))['gone'] ?? 0,
        5,
        30_000,
        'alert2 gone deliveries',
      );
      const list = await apiQueue('/v1/push/subscriptions', KEY_A);
      expect((list.body['items'] as unknown[]).length).toBe(55);
      const cfg = await apiQueue('/v1/push/config', KEY_A);
      expect((cfg.body['queue_budget'] as Record<string, unknown>)['ops_reserved']).toBe(360);
    } finally {
      pushStatusByPath.clear();
    }
  }, 180_000);

  it('push service 500: queue retries exhaust into dead with attempts recorded, nothing marked sent', async () => {
    pushResponseStatus = 500;
    try {
      alert3 = await changeFeedAndCheck(KEY_A, watchQueueId, 'Cf6-three');
      await waitForCount(
        async () => (await deliveryStatusCounts(alert3))['dead'] ?? 0,
        55,
        150_000,
        'alert3 dead deliveries',
      );
      const counts = await deliveryStatusCounts(alert3);
      expect(counts['sent'] ?? 0).toBe(0);
      const row = await dbQueue
        .prepare('SELECT attempts, response_code FROM push_deliveries WHERE event_id = ? LIMIT 1')
        .bind(alert3)
        .first<{ attempts: number; response_code: number }>();
      expect(row!.attempts).toBe(3);
      expect(row!.response_code).toBe(500);
      const deadAudit = await dbQueue
        .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'push.delivery_dead'")
        .first<{ n: number }>();
      expect(deadAudit!.n).toBe(55);
      const cfg = await apiQueue('/v1/push/config', KEY_A);
      expect((cfg.body['queue_budget'] as Record<string, unknown>)['ops_reserved']).toBe(525);
    } finally {
      pushResponseStatus = 201;
    }
  }, 240_000);

  it('operation budget exhaustion: budget_skipped rows, zero queue messages, counter on the event, org isolation', async () => {
    // Drive today's counter to 591 of 600: 9 ops = 3 messages remain,
    // too few for org-b's 5 subscriptions (15 ops).
    const today = new Date().toISOString().slice(0, 10);
    await dbQueue.prepare('UPDATE queue_budget_days SET ops_reserved = 591 WHERE day = ?').bind(today).run();

    await subscribeN(KEY_B, 'b', 5);
    const created = await apiQueue('/v1/watch', KEY_B, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'CF-6 org-b feed' }),
    });
    expect(created.status).toBe(201);
    const watchB = String(created.body['id']);
    const baseline = await apiQueue(`/v1/watch/${watchB}/check`, KEY_B, { method: 'POST' });
    expect(baseline.body['status']).toBe('baseline');
    const alertB = await changeFeedAndCheck(KEY_B, watchB, 'Cf6-four');

    // The producer settled synchronously: 5 budget_skipped rows, the
    // counter on the alert itself, and an audit entry — no message
    // was enqueued, so nothing can arrive asynchronously either.
    const counts = await deliveryStatusCounts(alertB);
    expect(counts).toEqual({ budget_skipped: 5 });
    const alertRow = await dbQueue
      .prepare('SELECT push_deliveries_skipped FROM alerts WHERE id = ?')
      .bind(alertB)
      .first<{ push_deliveries_skipped: number }>();
    expect(alertRow!.push_deliveries_skipped).toBe(5);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(pushRequests.filter((r) => r.url.startsWith('/push/b-')).length).toBe(0);
    const fanoutAudit = await dbQueue
      .prepare("SELECT metadata FROM audit_logs WHERE action = 'push.fanout' AND organization_id = 'org-b' ORDER BY seq DESC LIMIT 1")
      .first<{ metadata: string }>();
    expect(fanoutAudit).toBeTruthy();
    expect(JSON.parse(fanoutAudit!.metadata)['status']).toBe('budget_skipped');

    // Deliveries endpoint: org-b sees its skipped rows; org-a does not.
    const listB = await apiQueue('/v1/push/deliveries?limit=50', KEY_B);
    const itemsB = listB.body['items'] as Record<string, unknown>[];
    expect(itemsB.length).toBe(5);
    expect(itemsB.every((d) => d['status'] === 'budget_skipped')).toBe(true);
    const listA = await apiQueue('/v1/push/deliveries?limit=200', KEY_A);
    expect((listA.body['items'] as Record<string, unknown>[]).some((d) => d['event_id'] === alertB)).toBe(false);
  }, 120_000);

  it('sync fallback (no queue binding) still delivers synchronously and reports itself in the audit', async () => {
    const sub = await apiFallback('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: `${fixtureBase}/push/fallback-1`, keys: { p256dh: UA_P256DH, auth: UA_AUTH } }),
    });
    expect(sub.status).toBe(201);
    const created = await apiFallback('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'CF-6 fallback feed' }),
    });
    expect(created.status).toBe(201);
    const watchId = String(created.body['id']);
    const baseline = await apiFallback(`/v1/watch/${watchId}/check`, KEY_A, { method: 'POST' });
    expect(baseline.body['status']).toBe('baseline');
    feedItems = [...feedItems, 'Cf6-fallback'];
    const changed = await apiFallback(`/v1/watch/${watchId}/check`, KEY_A, { method: 'POST' });
    expect(changed.body['status']).toBe('changed');
    const alertId = String(changed.body['alert_id']);
    // Synchronous: the request is already captured, no polling.
    const wires = pushRequests.filter((r) => r.url === '/push/fallback-1');
    expect(wires.length).toBe(1);
    expect(decryptPushBody(wires[0]!.body)).toContain('watch_alert');
    // Fallback writes no queue delivery rows, but the fan-out audit
    // entry names the mode honestly.
    const rows = await dbFallback.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?').bind(alertId).first<{ n: number }>();
    expect(rows!.n).toBe(0);
    const audit = await dbFallback
      .prepare("SELECT metadata FROM audit_logs WHERE action = 'push.fanout' ORDER BY seq DESC LIMIT 1")
      .first<{ metadata: string }>();
    expect(JSON.parse(audit!.metadata)['fanout_mode']).toBe('sync_fallback');
  }, 60_000);
});
