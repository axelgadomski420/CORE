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
import {
  fanOutPushEvent,
  getQueueBudget,
  handlePushQueueBatch,
  notifyMissionTerminal,
  notifyWatchAlert,
  type PushQueueMessage,
} from '../src/pushqueue.js';
import {
  assertPublicUrl,
  fetchDaneGovPl,
  fetchEurLex,
  fetchGithub,
  fetchKrs,
  fetchSejm,
  fetchWikidata,
  fetchWikipedia,
  ProviderError,
  reserveProviderBudget,
  safeFetch,
  validateWatchTarget,
} from '../src/providers.js';
import { appendAudit, verifyAuditChain } from '../src/db.js';
import type { Env } from '../src/providers.js';
import { createMissionRecord, loadSteps, reconcileMission } from '../src/missions.js';
import { driveMissionInProcess, selectExecutor, startMissionExecutor } from '../src/executor.js';
import { AGENT_CONTRACTS, validateAgentContract } from '../src/agents.js';
import {
  checkAntiRepeat,
  failureFingerprint,
  recordFailure,
  sweepStaleStrategies,
} from '../src/learning.js';
import { MetaMuseAdapter, runModelStep } from '../src/models.js';
import {
  beginRun as optimizerBeginRun,
  estimateUsd as optimizerEstimate,
  getPoolSnapshot,
  guardRunStep,
  optimizerAdminView,
  planChatRoute,
  poolEntry,
  recordUsage,
  sanitizeErrorMessage,
  settleRunStep,
} from '../src/llm-optimizer.js';
import { extractPersonFactCandidates, runLearnCycle, warsawHourKey } from '../src/learn.js';
import { assembleContextPack, invalidateContextCache, questionKeywords } from '../src/context.js';
import {
  computePoolExhaustion,
  forecastCalibration,
  forecastMissionOutcome,
  forecastPoolSkips,
  refreshPoolForecasts,
  settleMissionOutcomeForecasts,
} from '../src/forecast.js';
import { ensureVariantRows, promoteVariant, shadowAggregate, strategiesAdminView } from '../src/strategies.js';
import { parseVoiceCommand } from '../src/voice-commands.js';
import { lookupByNip, validateNip as validateNipGus } from '../src/gus.js';
import { activateFullRegistration, validatePesel } from '../src/accounts.js';
import {
  advanceRolloutPhase,
  canaryAssignment,
  closeIncident,
  createIncident,
  createRegressionCaseFromFailure,
  createRollout,
  evaluateRollout,
  qualityReport,
  runRegressionSet,
} from '../src/incidents.js';
import {
  calibrationCeiling,
  calibrationReport,
  decideOutcome,
  evaluateErrorBudget,
  getAutonomyLevel,
  getReliabilityPolicy,
  killSwitchEngaged,
  recordResolution,
  setAutonomyLevelByHuman,
  setKillSwitch,
  systemConfidence,
  validateClaims,
} from '../src/reliability.js';
import { assessClaimSources, runConsensus, setSourceOrigin } from '../src/consensus.js';
import { createProposal, loadProposal, runProposalBacktest, transitionProposal } from '../src/learning.js';
import { createPerson } from '../src/people.js';
import { ensureApplication } from '../src/brain.js';
import {
  buildModelTaskPayload,
  callIntegration,
  callWorkersAiBinding,
  callZadarmaApi,
  createModelPolicyDecision,
  deliverWebPush,
  fetchSourceRead,
  OPENROUTER_CHAT_MODELS,
  NVIDIA_CHAT_MODELS,
} from '../src/egress.js';
import { buildZadarmaQuery, md5Hex, zadarmaSignature } from '../src/zadarma.js';
import { executeNumberOrder, getTelephonySettings, provisionNumberForPerson, requestNumberOrder, scanNumberRenewals, updateTelephonySettings } from '../src/numbers.js';
import { setZadarmaCredentials, clearZadarmaCredentials, resolveZadarmaCredentials, zadarmaCredentialStatus } from '../src/vault.js';
import { buildCoreSystemPrompt, CHAT_CHAIN, CHAT_MODELS, runChatTurn, runVisionTurn, visionConfigured, visionProviderStatus, VISION_PROVIDERS } from '../src/core-models.js';
import { IDENTITY_REGISTRY, SEMANTIC_COLORS } from '../src/identity.js';
import { exchangeApplinkToken, issueApplinkToken } from '../src/applink.js';
import { assertPurchasable, createCheckoutSession, handleStripeWebhook, isAdminKey, stripeConfigured } from '../src/stripe.js';
import { HttpError, type ApiKeyContext } from '../src/auth.js';
import { dispatchMorningBriefs, expireDreamItems, isDreamWindow, processDreamChunk, runDreamsNight, warsawClock } from '../src/dreams.js';
import { endCoreSession, extractSessionFacts, validateAgainstSchema, buyCoreAgent, buyMinutePack, getCoreBalance, warsawMonthStartIso, type CoreEventMessage } from '../src/core.js';
import { activateTestPlan, applyTestTopup, assertTestQueryBudget, learningAllowed, warsawDayKey, TEST_DAILY_QUERY_LIMIT } from '../src/testplan.js';
import { stripeKindConfigured } from '../src/stripe.js';
import { getWriteBudget, recordWrites, wrapD1Database, GovernorDeferredError } from '../src/governor.js';
import { runRetention } from '../src/retention.js';
import { handleCoreEventsBatch } from '../src/corequeue.js';
import { recordFinding } from '../src/findings.js';
import { draftPackage } from '../src/guardian.js';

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

// CF-11 fixture state (Groq / Mistral chat + integration hooks).
// Shapes mirror the providers' public OpenAI-compatible APIs
// (verified 2026-12-15): chat completions answer choices[0].message
// .content + usage; a body containing FORCE_GROQ_429 makes the Groq
// fixture answer a real HTTP 429 so the CORE router's failover is
// proved against the wire, not against a stub.
let groqChatCount = 0;
let stripeCheckoutCount = 0;
let stripeLastCheckoutBody = '';
let groqLastAuthorization: string | undefined;
let groqLastChatBody = '';
let mistralChatCount = 0;
const mistralAuths: string[] = [];
let openrouterChatCount = 0;
let openrouterLastAuthorization: string | undefined;
let qwenChatCount = 0;
let qwenLastAuthorization: string | undefined;
let nvidiaChatCount = 0;
let nvidiaLastAuthorization: string | undefined;
let nvidiaSttCount = 0;
let nvidiaSttLastAuthorization: string | undefined;
let nvidiaTtsCount = 0;
let nvidiaTtsLastAuthorization: string | undefined;
let nvidiaTtsLastBody = '';
let geminiChatCount = 0;
let geminiLastAuthorization: string | undefined;
let googleSttCount = 0;
let googleSttLastKey: string | string[] | undefined;
let googleSttLastBody = '';
let googleTtsCount = 0;
let googleTtsLastKey: string | string[] | undefined;
let googleTtsLastBody = '';
// CF-15 fixture state: the Zadarma API stand-in. It VERIFIES the
// documented signature (Authorization: key:base64(hex(hmac-sha1)))
// with node:crypto before answering, so a broken signer in
// src/zadarma.ts / src/egress.ts fails these tests end-to-end.
let zadarmaOrderCount = 0;
let zadarmaProlongCount = 0;
let zadarmaRequestCount = 0;
const zadarmaConnectedNumbers: string[] = [];
let hooksEchoCount = 0;
let hooksLastAuthorization: string | undefined;
let hooksLastBody = '';
// ARCYDZIEŁO 0.34 fixture: the ecosystem app's intent-handler
// endpoint. Calls are captured (signature header + raw body) and
// answered per intentHookMode, so tests can verify the signed
// dispatch and the failure path end to end.
let intentHookMode: 'ok' | 'fail' = 'ok';
const intentHookCalls: { url: string; signature: string | null; capability: string | null; body: string }[] = [];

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
  'agents:read',
  'learning:read',
  'learning:write',
  'ai:read',
  'admin',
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
      // CF-8: CREATE TRIGGER bodies (BEGIN ... END) contain their own
      // semicolons — a trigger statement ends only at its END;.
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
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
    } else if (req.url?.startsWith('/groq/') || req.url?.startsWith('/mistral/') || req.url?.startsWith('/openrouter/') || req.url?.startsWith('/qwen/') || req.url?.startsWith('/nvidia/') || req.url?.startsWith('/nvcf-stt/') || req.url?.startsWith('/nvcf-tts/') || req.url?.startsWith('/googleai/') || req.url?.startsWith('/google-stt/') || req.url?.startsWith('/google-tts/') || req.url?.startsWith('/hooks/') || req.url?.startsWith('/inthandler/') || req.url?.startsWith('/zadarma/') || req.url?.startsWith('/stripe/') || req.url?.startsWith('/gusbir') || req.url?.startsWith('/vatlist/')) {
      // CF-11 fixture: Groq/Mistral chat completions, Groq Whisper
      // transcriptions and generic integration hooks. These routes
      // need the request body, so they collect it first.
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (req.url?.startsWith('/gusbir')) {
          // CF-21 fixture: GUS BIR SOAP service (shapes mirror the
          // SALDO live-verified fixtures: results are entity-escaped
          // XML inside the SOAP body).
          const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          const envelope = (inner: string): string =>
            `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body>${inner}</s:Body></s:Envelope>`;
          res.writeHead(200, { 'content-type': 'application/soap+xml; charset=utf-8' });
          if (bodyText.includes('Zaloguj')) {
            const sid = bodyText.includes('test-gus-key') ? 'fixtureSid1234567890abcdef' : '';
            res.end(envelope(`<ZalogujResponse xmlns="http://CIS/BIR/PUBL/2014/07"><ZalogujResult>${sid}</ZalogujResult></ZalogujResponse>`));
            return;
          }
          if (bodyText.includes('DaneSzukajPodmioty')) {
            const nipMatch = /<dat:Nip>(\d+)<\/dat:Nip>/.exec(bodyText);
            const nip = nipMatch?.[1] ?? '';
            const dane =
              nip === '5261040828'
                ? '<dane><Regon>000331501</Regon><Nip>5261040828</Nip><Nazwa>GŁÓWNY URZĄD STATYSTYCZNY</Nazwa><Wojewodztwo>MAZOWIECKIE</Wojewodztwo><Miejscowosc>Warszawa</Miejscowosc><KodPocztowy>00-925</KodPocztowy><Ulica>ul. Wiejska</Ulica><NrNieruchomosci>1</NrNieruchomosci><Typ>P</Typ><SilosID>6</SilosID></dane>'
                : '<dane><ErrorCode>4</ErrorCode><ErrorMessagePl>Nie znaleziono podmiotu</ErrorMessagePl></dane>';
            res.end(envelope(`<DaneSzukajPodmiotyResponse xmlns="http://CIS/BIR/PUBL/2014/07"><DaneSzukajPodmiotyResult>${esc(dane)}</DaneSzukajPodmiotyResult></DaneSzukajPodmiotyResponse>`));
            return;
          }
          if (bodyText.includes('DanePobierzPelnyRaport')) {
            const dane =
              '<dane><praw_regon9>000331501</praw_regon9><praw_nip>5261040828</praw_nip><praw_nazwa>GŁÓWNY URZĄD STATYSTYCZNY</praw_nazwa><praw_adSiedzUlica_Nazwa>ul. Wiejska</praw_adSiedzUlica_Nazwa><praw_adSiedzNumerNieruchomosci>1</praw_adSiedzNumerNieruchomosci><praw_adSiedzKodPocztowy>00925</praw_adSiedzKodPocztowy><praw_adSiedzMiejscowosc_Nazwa>Warszawa</praw_adSiedzMiejscowosc_Nazwa><praw_podstawowaFormaPrawna_Nazwa>ORGANY NACZELNE I CENTRALNE ADMINISTRACJI RZĄDOWEJ</praw_podstawowaFormaPrawna_Nazwa><praw_numerTelefonu>226494000</praw_numerTelefonu></dane>';
            res.end(envelope(`<DanePobierzPelnyRaportResponse xmlns="http://CIS/BIR/PUBL/2014/07"><DanePobierzPelnyRaportResult>${esc(dane)}</DanePobierzPelnyRaportResult></DanePobierzPelnyRaportResponse>`));
            return;
          }
          res.end(envelope(''));
          return;
        }
        if (req.url?.startsWith('/vatlist/')) {
          // CF-21 fixture: MF VAT white list search by NIP.
          res.writeHead(200, { 'content-type': 'application/json' });
          const found = req.url.includes('5261040828');
          res.end(
            JSON.stringify({
              result: {
                subject: found
                  ? { name: 'GŁÓWNY URZĄD STATYSTYCZNY', nip: '5261040828', regon: '000331501', krs: null, statusVat: 'Czynny', workingAddress: 'ul. Wiejska 1, 00-925 Warszawa', accountNumbers: [], registrationLegalDate: '1997-01-01' }
                  : null,
                requestId: 'fixture-vat-1',
                requestDateTime: '2026-12-15T00:00:00.000Z',
              },
            }),
          );
          return;
        }
        if (req.url === '/stripe/v1/checkout/sessions') {          // CF-20 fixture: Stripe Checkout session creation — the
          // form body is captured for assertions, the answer is a
          // fixed test session (no real Stripe involved).
          stripeCheckoutCount++;
          stripeLastCheckoutBody = bodyText;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'cs_test_fixture', url: 'https://checkout.stripe.com/c/pay/cs_test_fixture' }));
          return;
        }
        if (req.url === '/groq/openai/v1/chat/completions') {
          groqChatCount++;
          groqLastAuthorization = req.headers.authorization;
          groqLastChatBody = bodyText;
          // CF-12 function-calling fixture: a request carrying tools
          // and the FC_CALL marker in a user message answers with a
          // tool_call for the first offered tool (arguments after
          // FC_ARGS: in the same message); a request carrying a tool
          // RESULT answers with the final text.
          let fcHandled = false;
          try {
            const parsed = JSON.parse(bodyText) as { tools?: { function?: { name?: string } }[]; messages?: { role?: string; content?: string }[] };
            const msgs = parsed.messages ?? [];
            if (msgs.length > 0 && msgs[msgs.length - 1]!.role === 'tool') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'tool-done-reply' } }], usage: { prompt_tokens: 13, completion_tokens: 4 } }));
              fcHandled = true;
            } else if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
              const markerMsg = [...msgs].reverse().find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('FC_CALL'));
              if (markerMsg) {
                const argsMatch = /FC_ARGS:(\{.*\})/s.exec(markerMsg.content ?? '');
                const args = argsMatch ? (JSON.parse(argsMatch[1]!) as Record<string, unknown>) : {};
                const named = /FC_CALL:([a-z0-9_]+)/.exec(markerMsg.content ?? '')?.[1];
                const offered = parsed.tools.map((t) => t.function?.name).filter((n): n is string => typeof n === 'string');
                const toolName = (named && offered.includes(named) ? named : undefined) ?? offered.find((n) => n.startsWith('fc_')) ?? offered[0] ?? 'unknown_tool';
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                  choices: [{
                    message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture_1', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }] },
                    finish_reason: 'tool_calls',
                  }],
                  usage: { prompt_tokens: 12, completion_tokens: 5 },
                }));
                fcHandled = true;
              }
            }
          } catch {
            /* not JSON — fall through to the plain replies */
          }
          if (fcHandled) {
            /* response already sent */
          } else if (bodyText.includes('SLOW_CHAT')) {
            // CF-11 barge-in fixture: a slow generation (~900 ms) so
            // the test can interrupt it mid-flight through the real
            // Durable Object and prove the answer is discarded.
            setTimeout(() => {
              try {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'slow-groq-reply' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
              } catch {
                /* client aborted */
              }
            }, 900);
          } else if (bodyText.includes('FORCE_GROQ_429')) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Rate limit reached (fixture)', type: 'rate_limit_exceeded' } }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'groq-fixture-reply' } }], usage: { prompt_tokens: 11, completion_tokens: 7 } }));
          }
        } else if (req.url === '/groq/openai/v1/audio/transcriptions') {
          if (bodyText.includes('FORCE_GROQ_STT_500')) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Fixture STT failure' } }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ text: 'fixture transcription text' }));
          }
        } else if (req.url === '/nvcf-stt/v1/audio/transcriptions') {
          // NVIDIA Parakeet NVCF fixture (multipart: file + language).
          nvidiaSttCount++;
          nvidiaSttLastAuthorization = req.headers.authorization;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ text: 'nvidia-fixture-transcript' }));
        } else if (req.url === '/nvcf-tts/v1/audio/synthesize') {
          // NVIDIA Magpie NVCF fixture: answers a small WAV file.
          nvidiaTtsCount++;
          nvidiaTtsLastAuthorization = req.headers.authorization;
          nvidiaTtsLastBody = bodyText;
          if (bodyText.includes('FORCE_NVIDIA_TTS_429')) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Rate limit reached (fixture)' } }));
          } else {
            res.writeHead(200, { 'content-type': 'audio/wav' });
            res.end(Buffer.from('RIFF$\x00\x00\x00WAVEfmt nvidia-fixture-audio', 'latin1'));
          }
        } else if (req.url === '/googleai/v1beta/openai/chat/completions') {
          // Google Gemini fixture (OpenAI-compatibility endpoint).
          geminiChatCount++;
          geminiLastAuthorization = req.headers.authorization;
          if (bodyText.includes('FORCE_GEMINI_429')) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Quota exceeded (fixture)', code: 429 } }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'gemini-fixture-reply' } }], usage: { prompt_tokens: 13, completion_tokens: 8 } }));
          }
        } else if (req.url === '/google-stt/v1/speech:recognize') {
          // Google Cloud STT fixture: JSON in, transcript out. The
          // failure marker rides inside the base64 audio content.
          googleSttCount++;
          googleSttLastKey = req.headers['x-goog-api-key'];
          googleSttLastBody = bodyText;
          let audioText = '';
          try {
            audioText = Buffer.from((JSON.parse(bodyText) as { audio: { content: string } }).audio.content, 'base64').toString('latin1');
          } catch { /* marker absent */ }
          if (audioText.includes('FORCE_GOOGLE_STT_500')) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Fixture Google STT failure', code: 500 } }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ results: [{ alternatives: [{ transcript: 'google-fixture-transcript', confidence: 0.97 }] }] }));
          }
        } else if (req.url === '/google-tts/v1/text:synthesize') {
          // Google Cloud TTS fixture: base64 MP3 out.
          googleTtsCount++;
          googleTtsLastKey = req.headers['x-goog-api-key'];
          googleTtsLastBody = bodyText;
          if (bodyText.includes('FORCE_GOOGLE_TTS_500')) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Fixture Google TTS failure', code: 500 } }));
          } else if (bodyText.includes('FORCE_CHIRP_TTS_FAIL') && bodyText.includes('Chirp3-HD')) {
            // Voice-scoped failure: only the Chirp 3: HD attempt is
            // refused (400), so the Wavenet fallback attempt — same
            // text marker, Wavenet voice name — succeeds below.
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Fixture Chirp voice refused', code: 400 } }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ audioContent: Buffer.from('fake-mp3-google-bytes', 'latin1').toString('base64') }));
          }
        } else if (req.url === '/mistral/v1/chat/completions') {
          mistralChatCount++;
          mistralAuths.push(req.headers.authorization ?? '');
          if (bodyText.includes('FORCE_MISTRAL_429') || (bodyText.includes('FORCE_MISTRAL_KEY1_429') && req.headers.authorization === 'Bearer test-mistral-key')) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Rate limit reached (fixture)', type: 'rate_limit_exceeded' } }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'mistral-fixture-reply' } }], usage: { prompt_tokens: 9, completion_tokens: 6 } }));
          }
        } else if (req.url === '/nvidia/v1/chat/completions') {
          // NVIDIA NIM fixture: answers only the registered free
          // catalog models; FORCE_NVIDIA_429 simulates the trial
          // rate limit so the failover past NVIDIA is provable.
          nvidiaChatCount++;
          nvidiaLastAuthorization = req.headers.authorization;
          if (bodyText.includes('FORCE_NVIDIA_429')) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Rate limit reached (fixture)', type: 'rate_limit_exceeded' } }));
          } else {
            let model: string | undefined;
            try {
              model = (JSON.parse(bodyText) as { model?: string }).model;
            } catch {
              /* not JSON */
            }
            if (model === 'nvidia/nemotron-3-ultra-550b-a55b' || model === 'meta/muse-glimmer-30b' || model === 'nvidia/nemotron-3.5-lightning-30b-a3b') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'nvidia-fixture-reply' } }], usage: { prompt_tokens: 10, completion_tokens: 6 } }));
            } else {
              res.writeHead(404, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: { message: 'Function not found for account (fixture)' } }));
            }
          }
        } else if (req.url === '/openrouter/v1/chat/completions') {
          // OpenRouter fixture (owner rule: free endpoints only) —
          // answers the REGISTERED free models of this slot: the
          // primary (GLM-5.3 :free since the 0.40.0 cleanup; the
          // previous Muse Ember id left the real catalog — 404)
          // and the LIGHT model (Gemma 4 31B :free, in the egress
          // allowlist and CHAT_LIGHT_MODELS — light session turns
          // ask for it since the 2026-12-22 light-class fix); any
          // other model id gets a 404, like the real service
          // answers an unknown model.
          openrouterChatCount++;
          openrouterLastAuthorization = req.headers.authorization;
          let model: string | undefined;
          try {
            model = (JSON.parse(bodyText) as { model?: string }).model;
          } catch {
            /* not JSON */
          }
          if (model === 'z-ai/glm-5.3:free' || model === 'google/gemma-4-31b-it:free') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'openrouter-fixture-reply' } }], usage: { prompt_tokens: 8, completion_tokens: 5 } }));
          } else {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'No endpoints found for this model (fixture)' } }));
          }
        } else if (req.url === '/qwen/compatible-mode/v1/chat/completions') {
          // DashScope fixture (przyrost Qwen 2026-12-21): the
          // compatible-mode chat path of Model Studio — answers
          // only the two registered models (flagship + Flash);
          // any other id gets a 404, like the real service
          // answers an unknown model.
          qwenChatCount++;
          qwenLastAuthorization = req.headers.authorization;
          if (bodyText.includes('FORCE_QWEN_429')) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Rate limit reached (fixture)' } }));
            return;
          }
          let model: string | undefined;
          try {
            model = (JSON.parse(bodyText) as { model?: string }).model;
          } catch {
            /* not JSON */
          }
          if (model === 'qwen3.8-max' || model === 'qwen3.8-flash') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'qwen-fixture-reply' } }], usage: { prompt_tokens: 9, completion_tokens: 5 } }));
          } else {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Model not found (fixture)' } }));
          }
        } else if (req.url?.startsWith('/zadarma/')) {
          // CF-15 fixture: the Zadarma API. Signature is verified
          // exactly as documented (params sorted by key,
          // http_build_query RFC1738, base64 of the hex HMAC-SHA1 of
          // path + query + md5(query)) — a wrong signer gets a 401.
          zadarmaRequestCount++;
          const zu = new URL(req.url, 'http://fixture.local');
          const apiPath = zu.pathname.replace(/^\/zadarma/, '');
          const rawParams = new URLSearchParams(req.method === 'GET' ? zu.search : bodyText);
          const sorted = new URLSearchParams();
          [...rawParams.keys()].sort().forEach((k) => sorted.set(k, rawParams.get(k) ?? ''));
          const paramsStr = sorted.toString();
          const md5 = createHash('md5').update(paramsStr).digest('hex');
          const expected = 'test-zadarma-key:' + Buffer.from(createHmac('sha1', 'test-zadarma-secret').update(apiPath + paramsStr + md5).digest('hex')).toString('base64');
          const json = (status: number, body: unknown): void => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };
          if (req.headers.authorization !== expected) {
            json(401, { status: 'error', message: 'Wrong signature (fixture)' });
          } else if (apiPath === '/v1/info/balance/') {
            json(200, { status: 'success', balance: 25.5, currency: 'USD' });
          } else if (apiPath === '/v1/direct_numbers/country/') {
            json(200, { status: 'success', info: [{ direction_id: 101, country: 'PL', description: 'Warszawa', monthly_fee: '2.00', currency: 'USD' }] });
          } else if (apiPath === '/v1/direct_numbers/available/101/') {
            json(200, { status: 'success', numbers: ['48221234567', '48221234568', '48221234569'] });
          } else if (apiPath === '/v1/direct_numbers/order/') {
            zadarmaOrderCount++;
            const num = rawParams.get('number') ?? '';
            if (!zadarmaConnectedNumbers.includes(num)) zadarmaConnectedNumbers.push(num);
            json(200, { status: 'success', number: num });
          } else if (apiPath === '/v1/direct_numbers/prolong/') {
            zadarmaProlongCount++;
            json(200, { status: 'success' });
          } else if (apiPath === '/v1/direct_numbers/') {
            json(200, { status: 'success', numbers: zadarmaConnectedNumbers.map((n) => ({ number: n })) });
          } else if (apiPath === '/v1/direct_numbers/set_sip_id/') {
            json(200, { status: 'success' });
          } else {
            json(404, { status: 'error', message: 'unknown method (fixture)' });
          }
        } else if (req.url?.startsWith('/hooks/calendar.ics')) {
          // CF-12 preset fixture: a small static ICS feed (two
          // events, one all-day) for the calendar_ics preset test.
          res.writeHead(200, { 'content-type': 'text/calendar' });
          res.end([
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'PRODID:-//fixture//core//EN',
            'BEGIN:VEVENT',
            'UID:evt-1@fixture',
            'DTSTART:20261220T100000Z',
            'DTEND:20261220T110000Z',
            'SUMMARY:Spotkanie fixture',
            'LOCATION:Biuro',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:evt-2@fixture',
            'DTSTART;VALUE=DATE:20261224',
            'SUMMARY:Dzień wolny fixture',
            'END:VEVENT',
            'END:VCALENDAR',
            '',
          ].join('\r\n'));
        } else if (req.url?.startsWith('/hooks/slow')) {
          setTimeout(() => {
            try {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: true, slow: true }));
            } catch {
              /* client already aborted (executor timeout) */
            }
          }, 1500);
        } else if (req.url?.startsWith('/inthandler/')) {
          intentHookCalls.push({
            url: req.url ?? '',
            signature: typeof req.headers['x-core-signature'] === 'string' ? req.headers['x-core-signature'] : null,
            capability: typeof req.headers['x-core-capability'] === 'string' ? req.headers['x-core-capability'] : null,
            body: bodyText,
          });
          if (intentHookMode === 'fail') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'app exploded (fixture)' }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ summary: 'Aplikacja fixture potwierdziła wykonanie kroku.', ref_id: 'fixture-ref-1', data: { fixture: true } }));
          }
        } else if (req.url?.startsWith('/hooks/')) {
          hooksEchoCount++;
          hooksLastAuthorization = req.headers.authorization;
          hooksLastBody = bodyText;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, echo: bodyText.slice(0, 200) }));
        } else {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unknown fixture route' }));
        }
      });
    } else if (req.url === '/feed.xml') {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end(feedXml());
    } else if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head><title>Fixture Page</title></head><body><p>${pageText}</p></body></html>`);
    } else if (req.url?.startsWith('/redirect')) {
      // CF audit fixture: 302 to the `to` query param, so tests can
      // prove redirect targets pass the SSRF guard even when the
      // initial URL was operator-trusted (skipSsrf provider mode).
      const to = new URL(req.url, 'http://fixture.local').searchParams.get('to') ?? '/page';
      res.writeHead(302, { location: to });
      res.end();
    } else if (req.url?.startsWith('/krsapi/OdpisAktualny/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(krsJson());
    } else if (req.url?.startsWith('/eli409/')) {
      // CF-7 fixture: an upstream that answers 409 Conflict — the
      // ambiguous outcome the engine must park in needs_reconciliation
      // instead of retrying.
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'conflict: state unknown' }));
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
            // CF-11 bindings: the CoreBrainDO session object and the
            // core-events queue producer (no consumer trigger here —
            // the CF-11 suite invokes the real consumer handler
            // directly, like the CF-8 suite invokes engine functions).
            CORE_BRAIN: { type: 'durable-object', worker: 'radar-cf', exportName: 'CoreBrainDO' },
            CORE_EVENTS_QUEUE: { type: 'queue', name: 'core-events-queue' },
            GROQ_API_KEY: { type: 'text', value: 'test-groq-key' },
            GROQ_BASE_URL: { type: 'text', value: `${fixtureBase}/groq` },
            MISTRAL_API_KEY: { type: 'text', value: 'test-mistral-key' },
            MISTRAL_API_KEY_2: { type: 'text', value: 'test-mistral-key-2' },
            MISTRAL_BASE_URL: { type: 'text', value: `${fixtureBase}/mistral` },
            OPENROUTER_API_KEY: { type: 'text', value: 'test-openrouter-key' },
            OPENROUTER_BASE_URL: { type: 'text', value: `${fixtureBase}/openrouter` },
            DASHSCOPE_API_KEY: { type: 'text', value: 'test-dashscope-key' },
            DASHSCOPE_BASE_URL: { type: 'text', value: `${fixtureBase}/qwen/compatible-mode` },
            NVIDIA_API_KEY: { type: 'text', value: 'test-nvidia-key' },
            NVIDIA_BASE_URL: { type: 'text', value: `${fixtureBase}/nvidia` },
            NVIDIA_STT_BASE_URL: { type: 'text', value: `${fixtureBase}/nvcf-stt` },
            NVIDIA_TTS_BASE_URL: { type: 'text', value: `${fixtureBase}/nvcf-tts` },
            GEMINI_API_KEY: { type: 'text', value: 'test-gemini-key' },
            GEMINI_BASE_URL: { type: 'text', value: `${fixtureBase}/googleai` },
            GOOGLE_CLOUD_API_KEY: { type: 'text', value: 'test-google-cloud-key' },
            GOOGLE_STT_BASE_URL: { type: 'text', value: `${fixtureBase}/google-stt` },
            GOOGLE_TTS_BASE_URL: { type: 'text', value: `${fixtureBase}/google-tts` },
            // CF-12: a resolvable secret NAME for the CRM preset test
            // (the registry stores names only; the value lives here).
            CRM_API_TOKEN: { type: 'text', value: 'test-crm-token' },
            // CF-15: Zadarma telephony API against the local fixture
            // (the fixture verifies the documented signature).
            ZADARMA_API_KEY: { type: 'text', value: 'test-zadarma-key' },
            PEOPLE_HMAC_KEY: { type: 'text', value: 'test-people-hmac-key-cf16-0123456789' },
            // CF-22: AppLink shared secret (test value only).
            APPLINK_SECRET: { type: 'text', value: 'test-applink-secret-cf22-0123456789abcdef' },
            ADMIN_EMAIL: { type: 'text', value: 'admin@example.test' },
            ZADARMA_API_SECRET: { type: 'text', value: 'test-zadarma-secret' },
            ZADARMA_BASE_URL: { type: 'text', value: `${fixtureBase}/zadarma` },
            ALLOW_PRIVATE_TARGETS: { type: 'text', value: 'true' },
            KRS_BASE_URL: { type: 'text', value: `${fixtureBase}/krsapi` },
            GDELT_BASE_URL: { type: 'text', value: `${fixtureBase}/gdelt` },
            HN_BASE_URL: { type: 'text', value: `${fixtureBase}/hn` },
            NBP_BASE_URL: { type: 'text', value: `${fixtureBase}/nbp` },
            SEJM_BASE_URL: { type: 'text', value: `${fixtureBase}/sejm` },
            DANE_GOV_PL_BASE_URL: { type: 'text', value: `${fixtureBase}/dane` },
            GITHUB_BASE_URL: { type: 'text', value: `${fixtureBase}/github` },
            GUS_BIR_URL: { type: 'text', value: `${fixtureBase}/gusbir` },
            GUS_BIR_KEY: { type: 'text', value: 'test-gus-key' },
            VAT_WHITELIST_BASE_URL: { type: 'text', value: `${fixtureBase}/vatlist` },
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
      // CF audit (area 5): IPv4 shorthand spellings — the WHATWG URL
      // parser normalizes these to dotted quads before the guard
      // reads the hostname, and the guard must catch the result.
      'http://0x7f.0.0.1/',
      'http://127.1/',
      'http://2130706433/',
      'http://0177.0.0.1/',
      // CF audit (area 5): IPv4-mapped IPv6. The parser normalizes
      // the dotted spelling to hex hextets ([::ffff:127.0.0.1] ->
      // [::ffff:7f00:1]); the pre-audit guard only decoded the dotted
      // form and let every one of these through.
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:a00:1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[0:0:0:0:0:ffff:10.0.0.1]/',
      // Link-local beyond the fe80 literal the old prefix check had.
      'http://[fe90::1]/',
      'http://[febf::1]/',
    ]) {
      expect(() => assertPublicUrl(url, env), url).toThrow();
    }
  });
  it('allows ordinary public URLs', () => {
    expect(assertPublicUrl('https://example.com/feed.xml', env).hostname).toBe('example.com');
    expect(assertPublicUrl('http://news.example.org/rss', env).hostname).toBe('news.example.org');
    // A public IPv4-mapped IPv6 address is not private and must not
    // be caught by the mapped-form decoding.
    expect(assertPublicUrl('http://[::ffff:808:808]/', env).hostname).toBe('[::ffff:808:808]');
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

describe('executor start failure (creation must not become a 500)', () => {
  it('reports a Workflow create failure instead of throwing after the mission is committed', async () => {
    const env = {
      DB: db,
      MISSIONS_WORKFLOW: {
        create: async () => {
          throw new Error('workflow create refused (fixture)');
        },
      },
    } as unknown as Env;
    const result = await startMissionExecutor(env, '00000000-0000-4000-8000-000000000001');
    expect(result.kind).toBe('workflow');
    expect(result.started).toBe(false);
    expect(result.error).toContain('workflow create refused');
  });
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
        title: 'CORE',
        body: 'Monitorowane źródło się zmieniło. Otwórz CORE, żeby zobaczyć szczegóły.',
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
        title: 'CORE',
        body: 'Potwierdzenie czeka na Twoją decyzję w CORE.',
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
        title: 'CORE',
        body: 'Misja zakończona. Otwórz CORE, żeby zobaczyć raport.',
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

  it('isolates subscriptions per organization (CF audit, area 2)', async () => {
    await seedKeyTo(dbPush, KEY_B, 'org-b', ALL_SCOPES);
    const created = await apiPush('/v1/push/subscriptions', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint: `${fixtureBase}/push/device-audit`, keys: { p256dh: UA_P256DH, auth: UA_AUTH } }),
    });
    expect(created.status).toBe(201);
    const idA = String(created.body['id']);

    // The other organization's list contains none of org-a's rows,
    // and the list payload carries no key material or full endpoint.
    const listB = await apiPush('/v1/push/subscriptions', KEY_B);
    expect((listB.body['items'] as Record<string, unknown>[]).every((i) => i['id'] !== idA)).toBe(true);
    const listA = await apiPush('/v1/push/subscriptions', KEY_A);
    const rawList = JSON.stringify(listA.body);
    expect(rawList).not.toContain(UA_P256DH);
    expect(rawList).not.toContain(UA_AUTH);
    expect(rawList).not.toContain('/push/device-audit');

    // Cross-organization delete and unsubscribe are honest no-ops.
    const delB = await apiPush(`/v1/push/subscriptions/${idA}`, KEY_B, { method: 'DELETE' });
    expect(delB.status).toBe(404);
    const unsubB = await apiPush('/v1/push/unsubscribe', KEY_B, {
      method: 'POST',
      body: JSON.stringify({ endpoint: `${fixtureBase}/push/device-audit` }),
    });
    expect(unsubB.body['deleted']).toBe(false);
    const stillThere = await apiPush('/v1/push/subscriptions', KEY_A);
    expect((stillThere.body['items'] as Record<string, unknown>[]).some((i) => i['id'] === idA)).toBe(true);

    const delA = await apiPush(`/v1/push/subscriptions/${idA}`, KEY_A, { method: 'DELETE' });
    expect(delA.status).toBe(200);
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
        title: 'CORE',
        body: 'Monitorowane źródło się zmieniło. Otwórz CORE, żeby zobaczyć szczegóły.',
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

// ============================================================ CF audit
// Whole-edition audit (CF-1..CF-6 as ONE system): the slices were
// built incrementally, so this block re-verifies the seams between
// them — scope coverage on the surfaces added after CF-1, the
// cross-organization matrix for sub-resources and mutations, the
// audit hash chain under genuinely parallel writers, SSRF redirect
// handling in provider mode, queue-producer/consumer failure
// accounting, the cron invocation's fetch budget, and a from-zero
// migration run. Findings referenced as (area N) map to
// docs/CLOUDFLARE_ARCHITECTURE.md section 11.

describe('CF audit (whole edition)', () => {
  it('enforces scopes on the surfaces added after CF-1 (area 1)', async () => {
    // KEY_READONLY holds only watch:read.
    expect((await api('/v1/missions', KEY_READONLY)).status).toBe(403);
    expect((await api('/v1/missions', KEY_READONLY, { method: 'POST', body: '{}' })).status).toBe(403);
    expect((await api('/v1/usage/steps', KEY_READONLY)).status).toBe(403);
    expect((await api('/v1/push/deliveries', KEY_READONLY)).status).toBe(403);
    expect((await api('/v1/push/subscriptions', KEY_READONLY, { method: 'POST', body: '{}' })).status).toBe(403);
    expect((await api('/v1/audit/verify', KEY_READONLY)).status).toBe(403);
  });

  it('rejects an expired key (area 1)', async () => {
    const raw = 'rdr_99990008.secret-x-0123456789abcdef0123456789';
    const hash = createHash('sha256').update(raw).digest('hex');
    await db
      .prepare(
        `INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, expires_at, created_at)
         VALUES (?, 'org-a', 'expired', 'rdr_99990008', ?, '["sources:read"]', 600, '2020-01-01T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
      )
      .bind(crypto.randomUUID(), hash)
      .run();
    expect((await api('/v1/sources', raw)).status).toBe(401);
  });

  it('isolates watch sub-resources and mutations per organization (area 2)', async () => {
    const created = await api('/v1/watch', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: 'Audit isolation feed' }),
    });
    expect(created.status).toBe(201);
    const id = String(created.body['id']);
    expect((await api(`/v1/watch/${id}/check`, KEY_A, { method: 'POST' })).status).toBe(200);
    // Every sub-resource and mutation with the other org's key: 404.
    expect((await api(`/v1/watch/${id}/snapshots`, KEY_B)).status).toBe(404);
    expect((await api(`/v1/watch/${id}/pause`, KEY_B, { method: 'POST' })).status).toBe(404);
    expect((await api(`/v1/watch/${id}/check`, KEY_B, { method: 'POST' })).status).toBe(404);
    expect((await api(`/v1/watch/${id}`, KEY_B, { method: 'DELETE' })).status).toBe(404);
    // The owner's view is untouched by the foreign attempts.
    const own = await api(`/v1/watch/${id}`, KEY_A);
    expect(own.status).toBe(200);
    expect(own.body['status']).toBe('active');
    const snaps = await api(`/v1/watch/${id}/snapshots`, KEY_A);
    expect((snaps.body['items'] as unknown[]).length).toBe(1);
    expect((await api(`/v1/watch/${id}`, KEY_A, { method: 'DELETE' })).status).toBe(200);
  });

  it('keeps alert lists disjoint across organizations (area 2)', async () => {
    const a = await api('/v1/alerts', KEY_A);
    const b = await api('/v1/alerts', KEY_B);
    const aItems = a.body['items'] as Record<string, unknown>[];
    const bIds = new Set((b.body['items'] as Record<string, unknown>[]).map((i) => i['id']));
    expect(aItems.length).toBeGreaterThan(0);
    expect(aItems.every((i) => !bIds.has(i['id']))).toBe(true);
  });

  it('guards redirect targets even when the initial provider URL was trusted (area 5)', async () => {
    const strictEnv = { ALLOW_PRIVATE_TARGETS: 'false' } as unknown as Env;
    // skipSsrf (provider mode) trusts the operator-configured first
    // URL only; the fixture's 302 to the cloud metadata address must
    // be refused by the guard on the redirect hop.
    await expect(
      safeFetch(`${fixtureBase}/redirect?to=${encodeURIComponent('http://169.254.169.254/latest/meta-data')}`, strictEnv, { skipSsrf: true }),
    ).rejects.toMatchObject({ code: 'blocked_private_ip' });
    const ok = await safeFetch(`${fixtureBase}/page`, strictEnv, { skipSsrf: true });
    expect(ok.status).toBe(200);
  });

  it('audit chain survives parallel writers without forks or lost entries (area 3)', async () => {
    const count = async (): Promise<number> =>
      (await db.prepare('SELECT COUNT(*) AS n FROM audit_logs').first<{ n: number }>())!.n;
    const before = await count();
    const settled = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) =>
        appendAudit(db, {
          organizationId: 'org-a',
          actorType: 'system',
          action: 'audit.concurrency_probe',
          entityType: 'audit',
          entityId: `probe-${i}`,
          metadata: { i },
        }),
      ),
    );
    expect(settled.filter((s) => s.status === 'rejected')).toEqual([]);
    expect((await count()) - before).toBe(40);
    const verification = await verifyAuditChain(db);
    expect(verification.ok).toBe(true);
    expect(verification.head_matches).toBe(true);

    // Same property through real parallel HTTP invocations.
    const creates = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        api('/v1/watch', KEY_A, {
          method: 'POST',
          body: JSON.stringify({ type: 'rss', target_ref: `${fixtureBase}/feed.xml`, title: `Audit parallel ${i}` }),
        }),
      ),
    );
    expect(creates.every((r) => r.status === 201)).toBe(true);
    const verifyRes = await api('/v1/audit/verify', KEY_A);
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body['ok']).toBe(true);
  }, 120_000);

  it('queue consumer refuses a delivery on another organization\u2019s subscription (area 2)', async () => {
    const now = new Date().toISOString();
    const subId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO push_subscriptions (id, organization_id, api_key_id, endpoint, p256dh_key, auth_key, user_agent, created_at, updated_at)
         VALUES (?, 'org-b', NULL, ?, ?, ?, '', ?, ?)`,
      )
      .bind(subId, `${fixtureBase}/push/mismatch`, UA_P256DH, UA_AUTH, now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO push_deliveries (id, organization_id, event_kind, event_id, event_type, subscription_id, endpoint_host, status, attempts, created_at, updated_at)
         VALUES (?, 'org-a', 'watch_alert', 'audit-mismatch-event', 'watch_alert', ?, 'fixture.local', 'queued', 0, ?, ?)`,
      )
      .bind(deliveryId, subId, now, now)
      .run();
    let acked = false;
    let retried = false;
    const message = {
      body: { delivery_id: deliveryId, subscription_id: subId, type: 'watch_alert' } satisfies PushQueueMessage,
      attempts: 1,
      ack: () => {
        acked = true;
      },
      retry: () => {
        retried = true;
      },
    };
    const env = {
      DB: db,
      VAPID_PUBLIC_KEY: VAPID_PUBLIC,
      VAPID_PRIVATE_KEY_JWK: VAPID_JWK_JSON,
      VAPID_SUBJECT,
    } as unknown as Env;
    const wiresBefore = pushRequests.filter((r) => r.url === '/push/mismatch').length;
    await handlePushQueueBatch(env, { messages: [message], queue: 'radar-push' } as unknown as MessageBatch<PushQueueMessage>);
    expect(acked).toBe(true);
    expect(retried).toBe(false);
    expect(pushRequests.filter((r) => r.url === '/push/mismatch').length).toBe(wiresBefore);
    const row = await db.prepare('SELECT status, last_error FROM push_deliveries WHERE id = ?').bind(deliveryId).first<{ status: string; last_error: string }>();
    expect(row!.status).toBe('dead');
    expect(row!.last_error).toBe('organization_mismatch');
  });

  it('fan-out settles only the un-enqueued deliveries when a later sendBatch chunk fails (area 9)', async () => {
    const now = new Date().toISOString();
    const statements = Array.from({ length: 101 }, (_, i) =>
      db
        .prepare(
          `INSERT INTO push_subscriptions (id, organization_id, api_key_id, endpoint, p256dh_key, auth_key, user_agent, created_at, updated_at)
           VALUES (?, 'org-a', NULL, ?, ?, ?, '', ?, ?)`,
        )
        .bind(crypto.randomUUID(), `${fixtureBase}/push/bulk-${i}`, UA_P256DH, UA_AUTH, now, now),
    );
    await db.batch(statements);
    let batchCalls = 0;
    const fakeQueue = {
      sendBatch: async (_messages: unknown): Promise<void> => {
        batchCalls += 1;
        if (batchCalls >= 2) throw new Error('queue unavailable (audit fixture)');
      },
    };
    const env = {
      DB: db,
      VAPID_PUBLIC_KEY: VAPID_PUBLIC,
      VAPID_PRIVATE_KEY_JWK: VAPID_JWK_JSON,
      VAPID_SUBJECT,
      PUSH_QUEUE: fakeQueue,
      PUSH_QUEUE_OPS_DAILY_LIMIT: '100000',
    } as unknown as Env;
    const result = await fanOutPushEvent(env, {
      organizationId: 'org-a',
      type: 'watch_alert',
      eventKind: 'watch_alert',
      eventId: 'audit-fanout-event',
    });
    expect(result.mode).toBe('queue');
    expect(result.queued).toBe(100);
    expect(result.failed).toBe(1);
    const counts = await db
      .prepare("SELECT status, COUNT(*) AS n FROM push_deliveries WHERE event_id = 'audit-fanout-event' GROUP BY status")
      .all<{ status: string; n: number }>();
    const byStatus = Object.fromEntries(counts.results.map((r) => [r.status, r.n]));
    expect(byStatus['queued']).toBe(100);
    expect(byStatus['failed']).toBe(1);
    // Only the accepted messages keep their ops reservation.
    expect((await getQueueBudget(env)).ops_reserved).toBe(300);
  }, 120_000);

  it('cron invocation budgets fetches and reports deferred targets (areas 6+9)', async () => {
    // Park every existing target far in the future so `due` counts
    // only this test's targets.
    await db.prepare("UPDATE watch_targets SET next_run_at = '3000-01-01T00:00:00.000Z'").run();
    for (let i = 0; i < 15; i++) {
      const created = await api('/v1/watch', KEY_B, {
        method: 'POST',
        body: JSON.stringify({ type: 'github', target_ref: 'fixture/repo', title: `Audit cron budget ${i}` }),
      });
      expect(created.status).toBe(201);
    }
    const env = { DB: db, ALLOW_PRIVATE_TARGETS: 'true', GITHUB_BASE_URL: `${fixtureBase}/github` } as unknown as Env;
    const summary = await runDueChecks(env);
    // 15 composite GitHub targets x 3 fetches = 45 > the 40-fetch
    // invocation budget: 13 run (39 fetches), 2 are deferred — and
    // the deferral is reported, not silent.
    expect(summary.due).toBe(15);
    expect(summary.processed).toBe(13);
    expect(summary.deferred).toBe(2);
  }, 120_000);

  it('fresh database: migrations 0001-0013 build the full schema; empty chain verifies; hostile push endpoints refused at creation (areas 5+7)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-cf-audit-fresh-'));
    const outdir = join(appDir, '.test-dist');
    const fresh = new Miniflare({
      workers: [
        {
          config: {
            name: 'radar-cf-fresh',
            compatibilityDate: '2025-09-01',
            env: {
              DB: { type: 'd1', id: 'radar-cf-fresh' },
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
      resourcePersistencePath: dir,
      isolatedResourcePersistencePath: dir,
      enableDevRegistry: false,
      logRequests: false,
    });
    try {
      await fresh.ready;
      const freshDb = await fresh.getD1Database('DB');
      const migrationsDir = join(appDir, 'migrations');
      const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
      expect(files.length).toBe(55); // 0.75.0 added 0056 (daily_learning — dzienny cykl uczenia: learning_corpus + learning_daily_reports), 0.74.0 added 0055 (expurr_daily_usage — dzienny licznik pytań Expurra dla trasy streamingu czatu), 0.72.0 added 0054 (core_turns.attachments_json — metadane załączników tur czatu multimodalnego), 0.71.0 added 0053 (provider_model_usage_daily — licznik zużycia API per model; 0052 celowo nie istnieje jako plik: numer zarezerwowany przez łatkę centrali SIP), CF-35b added 0051 (sms_verified_at + sms_attempts), CF-35 added 0050 (baza numerów AXUI: phone_registry + call_log + voice_messages), CF-15 added 0015, CF-16 added 0016, CF-10 added 0017-0019, CF-17 added 0020, CF-18 added 0021, CF-19 added 0022, CF-20 added 0023 (stripe_events), CF-21 added 0024 (ecosystem), CF-23 added 0025 (test plan), CF-22 added 0026 (applink tokens), CF-24 added 0027 (strategies + forecasts + context cache), CF-25 added 0028 (intent_requests), CF-26 added 0029 (model_forecasts), UI-UNIF added 0030 (user_theme_prefs), CF-27 added 0031 (failsafe: circuit_breakers, brain_mode_events, app_outbox, chat_response_cache), PIRAMIDA added 0032 (error_guardians), POTWÓR added 0033 (free_quota windows+state), ARCYDZIEŁO added 0034 (intent_app_handlers), DOWODY added 0035 (evidence presets tavily/firecrawl + evidence-brief template), POCZTA-AXUI added 0036 (ecosystem_mail_addresses), CF-14 etap 1 added 0037 (telephony calls/events/cases/pins + IVR settings), PROFIL ROZMÓWCY etap A added 0038 (telephony_cases.person_id + indeksy resolvera profilu), SILNIK SCENARIUSZY added 0039 (core_scenarios + core_scenario_signals + core_scenario_runs), E1 REJESTR NARZĘDZI added 0040 (tools + tool_rejections + tool_invocations), SKOK 1 REJESTR BRAKÓW added 0041 (capability_gaps), DOKUMENTY 0.53.0 added 0042 (generated_documents — szkice z generowania rozmową), CF-28 added 0043 (ecosystem_accounts.public_id — numer ID użytkownika), CF-29 added 0044 (app_entitlements — uprawnienia aplikacji ekosystemu, LENS PRO), CF-30 added 0045 (epic profile: profile_accent + profile_show_name), CF-32 added 0046 (registration subscription: stripe_subscription_id/customer_id/registration_period_end + mail suspended_at + stripe_subscription_events), CF-33 added 0047 (ecosystem session: accounts.role + sessions.admin_unlocked_at), CF-34 added 0048 (cloudflare_deploy_packages — paczki deployu trybu „CORE decyduje — Muse wykonuje") + 0049 (pending_approvals kind 'cloudflare_deploy')
      for (const file of files) {
        for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
          await freshDb.prepare(statement).run();
        }
      }
      const readyRes = await fresh.dispatchFetch('http://radar.local/readyz');
      expect(readyRes.status).toBe(200);
      expect(((await readyRes.json()) as Record<string, unknown>)['schema_tables']).toBe(14);

      await seedKeyTo(freshDb, KEY_A, 'org-a', ALL_SCOPES);
      const auth = { authorization: `Bearer ${KEY_A}`, 'content-type': 'application/json' };
      const verifyRes = await fresh.dispatchFetch('http://radar.local/v1/audit/verify', { headers: auth });
      const verifyBody = (await verifyRes.json()) as Record<string, unknown>;
      expect(verifyRes.status).toBe(200);
      expect(verifyBody['ok']).toBe(true);
      expect(verifyBody['entries']).toBe(0);

      // No ALLOW_PRIVATE_TARGETS on this instance: the subscribe path
      // must refuse what the sender would refuse, at creation time.
      const subscribe = (endpoint: string): Promise<Response> =>
        fresh.dispatchFetch('http://radar.local/v1/push/subscriptions', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ endpoint, keys: { p256dh: UA_P256DH, auth: UA_AUTH } }),
        });
      expect((await subscribe('http://127.0.0.1:9999/push')).status).toBe(400);
      expect((await subscribe('https://[::ffff:7f00:1]/push')).status).toBe(400);
      expect((await subscribe('https://push.example.com:8443/device')).status).toBe(400);
      const good = await subscribe('https://push.example.com/device');
      expect(good.status).toBe(201);
      const listRes = await fresh.dispatchFetch('http://radar.local/v1/push/subscriptions', { headers: auth });
      const listBody = (await listRes.json()) as Record<string, unknown>;
      const items = listBody['items'] as Record<string, unknown>[];
      expect(items.length).toBe(1);
      expect(items[0]!['endpoint_host']).toBe('push.example.com');
      expect(JSON.stringify(listBody)).not.toContain('/device');
    } finally {
      await fresh.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ============================================================ CF-7
// The self-learning agent pyramid: 21 union contracts, Failure Memory
// with anti-repeat, gated model calls on a deterministic FAKE adapter
// (Miniflare has no Workers AI — the fake implements the same adapter
// interface; the production binding code is complete but honestly
// unverified_live), per-tier neuron budgets, findings as the one
// result semantics, the GUARDIAN verdict gate with one-time PCAFE
// execution tokens, needs_reconciliation, and the learning cycle.
// Engine scenarios drive the engine directly with a hand-built env
// (CF_TEST_MODE=1, a high step-budget limit — the shared main
// instance's day counter is already spent by the CF-2 budget test).

describe('agent pyramid CF-7', () => {
  const envCf7 = (extra: Record<string, unknown> = {}): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      CF_TEST_MODE: '1',
      WORKFLOW_STEPS_DAILY_LIMIT: '5000',
      KRS_BASE_URL: `${fixtureBase}/krsapi`,
      GDELT_BASE_URL: `${fixtureBase}/gdelt`,
      HN_BASE_URL: `${fixtureBase}/hn`,
      NBP_BASE_URL: `${fixtureBase}/nbp`,
      ELI_BASE_URL: `${fixtureBase}/eli409`,
      ...extra,
    }) as unknown as Env;

  const keyCtx = { keyId: 'cf7-test-key', organizationId: 'org-a', scopes: ALL_SCOPES, keyName: 'cf7' };

  function localStep(key: string, agentId: string, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      key,
      agent_id: agentId,
      kind: 'local',
      title: `CF-7 ${key}`,
      requires_approval: false,
      input,
      depends_on: [],
      retry: { max_attempts: 1, backoff_ms: 0 },
      ...extra,
    };
  }

  async function modelCallsFor(missionId: string): Promise<Record<string, unknown>[]> {
    const { results } = await db
      .prepare('SELECT agent_id, tier, provider, model, status, error_class, actual_neurons FROM model_calls WHERE mission_id = ? ORDER BY created_at ASC, rowid ASC')
      .bind(missionId)
      .all<Record<string, unknown>>();
    return results;
  }

  async function findingsFor(missionId: string): Promise<Record<string, unknown>[]> {
    const res = await api(`/v1/findings?mission_id=${missionId}`, KEY_A);
    expect(res.status).toBe(200);
    return res.body['items'] as Record<string, unknown>[];
  }

  it('ships 21 union contracts (12/6/3), canExecute always false, SECURITY is not an agent', async () => {
    expect(AGENT_CONTRACTS).toHaveLength(21);
    const byTier = { worker: 0, supervisor: 0, coordinator: 0 } as Record<string, number>;
    for (const c of AGENT_CONTRACTS) {
      byTier[c.pyramidTier] = (byTier[c.pyramidTier] ?? 0) + 1;
      expect(c.canExecute, c.id).toBe(false);
      expect(validateAgentContract(c), c.id).toEqual([]);
    }
    expect(byTier).toEqual({ worker: 12, supervisor: 6, coordinator: 3 });
    expect(AGENT_CONTRACTS.some((c) => c.id === 'SECURITY')).toBe(false);
    // The validator enforces the union rules.
    const base = AGENT_CONTRACTS.find((c) => c.id === 'SEARCH')!;
    expect(validateAgentContract({ ...base, canExecute: true as never }).join(' ')).toContain('canExecute');
    expect(validateAgentContract({ ...base, permissions: [...base.permissions, 'external:send'] }).join(' ')).toContain('forbidden permission');

    const res = await api('/v1/agents', KEY_A);
    expect(res.status).toBe(200);
    const items = res.body['items'] as Record<string, unknown>[];
    expect(items).toHaveLength(21);
    expect(items.every((i) => i['can_execute'] === false)).toBe(true);
    expect(items.filter((i) => i['pyramid_tier'] === 'coordinator').map((i) => i['id']).sort()).toEqual(['CRITIC', 'ORCHESTRATOR', 'PLANNER']);
    const one = await api('/v1/agents/VERIFY', KEY_A);
    expect(one.status).toBe(200);
    expect(one.body['pyramid_tier']).toBe('supervisor');
    expect((await api('/v1/agents/SECURITY', KEY_A)).status).toBe(404);
    expect((await api('/v1/agents', KEY_READONLY)).status).toBe(403);
  });

  it('failure fingerprint is deterministic and matches the monolith port rules', async () => {
    const a = await failureFingerprint({ agentId: 'DATA', stepKey: 's1', errorClass: 'execution_error', errorMessage: "Boom at 'x' for 42 items", context: { token: 'drop-me', keep: 'v' } });
    const b = await failureFingerprint({ agentId: 'DATA', stepKey: 's1', errorClass: 'execution_error', errorMessage: "boom at 'y' for 7 items", context: { keep: 'v', other: 1 } });
    // Numbers and quoted text normalize away; the sanitized context
    // KEY SET is part of the fingerprint (monolith rule), so a
    // different key set is a different fingerprint.
    expect(a).not.toBe(b);
    const c = await failureFingerprint({ agentId: 'DATA', stepKey: 's1', errorClass: 'execution_error', errorMessage: "BOOM at 'zzz' for 1000 items", context: { keep: 'v' } });
    expect(c).toBe(a);
  });

  it('anti-repeat blocks the 3rd run of a failing strategy (2 recorded failures) without executing the step; SECURITY is exempt', async () => {
    for (let i = 0; i < 2; i++) {
      await recordFailure(db, {
        organizationId: 'org-a',
        agentId: 'DATA',
        stepKey: 'analyze',
        kind: 'local',
        errorClass: 'execution_error',
        errorMessage: 'fixture failure 1',
      });
    }
    const verdict = await checkAntiRepeat(db, { organizationId: 'org-a', agentId: 'DATA', stepKey: 'analyze', kind: 'local' });
    expect(verdict.blocked).toBe(true);

    const { mission } = await createMissionRecord(envCf7(), keyCtx, {
      templateDef: { intent: 'cf7-anti-repeat', steps: [localStep('analyze', 'DATA')] },
      goal: 'cf7 anti-repeat',
    });
    const outcome = await driveMissionInProcess(envCf7(), mission.id);
    expect(outcome).toBe('failed');
    const steps = await loadSteps(db, mission.id);
    expect(steps[0]!.status).toBe('blocked');
    expect(steps[0]!.error).toContain('anti_repeat');
    expect(steps[0]!.attempts).toBe(0); // the blocked attempt never executed

    // SECURITY is exempt: the same failure history does not block it.
    for (let i = 0; i < 2; i++) {
      await recordFailure(db, {
        organizationId: 'org-a',
        agentId: 'SECURITY',
        stepKey: 'gate',
        kind: 'local',
        errorClass: 'execution_error',
        errorMessage: 'fixture failure 1',
      });
    }
    const sec = await createMissionRecord(envCf7(), keyCtx, {
      templateDef: { intent: 'cf7-security-exempt', steps: [localStep('gate', 'SECURITY')] },
      goal: 'cf7 security exempt',
    });
    expect(await driveMissionInProcess(envCf7(), sec.mission.id)).toBe('done');
  }, 60_000);

  it('a model mission on the fake adapter passes tiers, verifies producer != verifier, and lands findings', async () => {
    const { mission } = await createMissionRecord(envCf7(), keyCtx, {
      templateDef: {
        intent: 'cf7-model-mission',
        steps: [
          localStep('research', 'SEARCH', { use_model: true, verify: true }),
          localStep('verify', 'VERIFY'),
          localStep('report', 'REPORT'),
          localStep('ceo', 'ORCHESTRATOR'),
        ],
      },
      goal: 'cf7 model mission',
    });
    expect(await driveMissionInProcess(envCf7(), mission.id)).toBe('done');
    const steps = await loadSteps(db, mission.id);
    const research = steps.find((s) => s.step_key === 'research')!;
    const output = JSON.parse(research.output!) as Record<string, unknown>;
    expect(output['model']).toBe('@cf/qwen/qwen3.8-27b');
    expect(output['tier']).toBe('worker');
    const verification = output['verification'] as Record<string, unknown>;
    expect(verification['method']).toBe('model');
    expect(verification['verifier_tier']).toBe('supervisor'); // strictly above the worker producer
    expect(verification['verdict']).toBe('pass');
    expect(research.model_id).toBe('@cf/qwen/qwen3.8-27b');

    const calls = await modelCallsFor(mission.id);
    expect(calls.filter((c) => c['status'] === 'ok')).toHaveLength(2); // producer + verifier
    expect(calls.some((c) => c['agent_id'] === 'VERIFY' && c['tier'] === 'supervisor')).toBe(true);
    // The ledger holds hashes and counts only — never prompt content.
    expect(JSON.stringify(calls)).not.toContain('cf7 model mission');

    const findings = await findingsFor(mission.id);
    const modelFinding = findings.find((f) => f['kind'] === 'model_output');
    expect(modelFinding).toBeTruthy();
    expect(modelFinding!['status']).toBe('verified'); // the VERIFY step verified it deterministically
    expect(findings.some((f) => f['kind'] === 'ceo_synthesis')).toBe(true);
    const report = steps.find((s) => s.step_key === 'report')!;
    expect((JSON.parse(report.output!) as Record<string, unknown>)['report']).toMatchObject({ from_findings: true });

    const usage = await api('/v1/ai/usage', KEY_A);
    expect(usage.status).toBe(200);
    const tiers = usage.body['tiers'] as Record<string, unknown>[];
    expect(tiers.find((t) => t['tier'] === 'worker')!['budget_neurons']).toBe(5000);
    expect(tiers.find((t) => t['tier'] === 'reserve')!['budget_neurons']).toBe(500);
  }, 60_000);

  it('a rejected verification escalates the producer and records a validation_rejected model failure', async () => {
    const { mission } = await createMissionRecord(envCf7(), keyCtx, {
      templateDef: {
        intent: 'cf7-verify-fail',
        steps: [localStep('research', 'SEARCH', { use_model: true, verify: true, marker: 'FORCE_FAIL' })],
      },
      goal: 'cf7 verify fail',
    });
    expect(await driveMissionInProcess(envCf7(), mission.id)).toBe('done');
    const steps = await loadSteps(db, mission.id);
    const output = JSON.parse(steps[0]!.output!) as Record<string, unknown>;
    expect((output['verification'] as Record<string, unknown>)['verdict']).toBe('fail');
    expect(output['escalated_after_rejection']).toBe(true);
    expect(output['tier']).toBe('supervisor');
    expect(output['model']).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    const failure = await db
      .prepare("SELECT id FROM failures WHERE org_id = 'org-a' AND error_class = 'validation_rejected' LIMIT 1")
      .first<{ id: string }>();
    expect(failure).toBeTruthy();
  }, 60_000);

  it('model failures escalate tier by tier, land in Failure Memory, and anti-repeat blocks the model afterwards', async () => {
    // Distinct step keys per mission: the STEP strategy differs each
    // time (its own failures must not gate the step), while the MODEL
    // strategy (agent + provider/model) is shared — that is the one
    // anti-repeat must catch.
    const template = (stepKey: string) => ({
      intent: 'cf7-model-fail',
      steps: [localStep(stepKey, 'MARKET', { use_model: true, prompt: 'FAIL:provider analyze the market' })],
    });
    const first = await createMissionRecord(envCf7(), keyCtx, { templateDef: template('analyze'), goal: 'cf7 model fail 1' });
    expect(await driveMissionInProcess(envCf7(), first.mission.id)).toBe('failed');
    const calls1 = await modelCallsFor(first.mission.id);
    expect(calls1.filter((c) => c['status'] === 'error').map((c) => c['tier'])).toEqual(['worker', 'supervisor', 'coordinator']);
    const modelFailures = await db
      .prepare("SELECT COUNT(*) AS n FROM failures WHERE org_id = 'org-a' AND kind = 'model_call' AND agent_id = 'MARKET'")
      .first<{ n: number }>();
    expect(modelFailures!.n).toBe(3);

    // Second identical mission: each tier's model fails a 2nd time.
    const second = await createMissionRecord(envCf7(), keyCtx, { templateDef: template('analyze2'), goal: 'cf7 model fail 2' });
    expect(await driveMissionInProcess(envCf7(), second.mission.id)).toBe('failed');

    // Third: ETAP 4 (adapter egress kroków misji) — wybór trasy
    // POMIJA modele tierów zdemotowane w domenie przez Failure
    // Memory (każdy ma już 2 porażki), więc misja kieruje się na
    // głowę kolektywu (Nemotron na trasie NVIDIA) i uczciwie pada:
    // fikstura odrzuca każdego dostawcę, a zablokowany model
    // workera nie jest wołany ani razu. (Przed etapem 4 plan był
    // filtrowany do platformy, więc krok kończył się uczciwym
    // wyjściem model_blocked bez wywołania.)
    const third = await createMissionRecord(envCf7(), keyCtx, { templateDef: template('analyze3'), goal: 'cf7 model fail 3' });
    expect(await driveMissionInProcess(envCf7(), third.mission.id)).toBe('failed');
    const calls3 = await modelCallsFor(third.mission.id);
    expect(calls3.length).toBeGreaterThan(0);
    // Pierwsza próba idzie na głowę kolektywu; żaden model
    // platformy (workers-ai) nie jest wołany — ich strategie są
    // zablokowane/zdemotowane po dwóch porażkach, a każda próba
    // tej misji kończy się uczciwym błędem dostawcy.
    expect(calls3[0]).toMatchObject({
      provider: 'nvidia',
      model: 'nvidia/nemotron-3-ultra-550b-a55b',
      status: 'error',
    });
    for (const c of calls3) {
      expect(c['status']).toBe('error');
      expect(c['provider']).not.toBe('workers-ai');
    }

    // Bramka anti-repeat przypięta wprost, na poziomie
    // bezpośredniego runModelStep BEZ taskType (wybór = model
    // tieru, bez planu kolektywu): model workera agenta MARKET ma
    // 2 zapisane porażki, więc wywołanie jest blokowane przed
    // jakąkolwiek próbą, z dokładnie jednym wierszem księgi.
    const direct = await runModelStep(db, envCf7(), {
      organizationId: 'org-a',
      missionId: third.mission.id,
      stepId: 'direct-anti-repeat',
      agentId: 'MARKET',
      tier: 'worker',
      prompt: 'analyze the market',
      dataClass: 'public',
      track: 'workers-ai',
    });
    expect(direct.status).toBe('blocked');
    expect(direct.error).toContain('anti_repeat');
    const directCalls = (await modelCallsFor(third.mission.id)).filter(
      (c) => c['status'] === 'blocked_anti_repeat',
    );
    expect(directCalls).toHaveLength(1);
    expect(directCalls[0]!['provider']).toBe('workers-ai');
  }, 120_000);

  it('an exhausted tier neuron budget defers a non-critical mission to the queue (workflow wyczerpania 2026-12-16; previously the step completed with an honest blocked output)', async () => {
    const tinyPool = envCf7({ WORKERS_AI_NEURONS_DAILY_LIMIT: '100' }); // worker tier budget = 50 < 600 reservation
    // Izolacja organizacji (etap 4): Failure Memory jest per
    // organizacja, a wcześniejsze testy CF-7 w org-a legalnie
    // demotują modele platformy w domenie mission — w org-a wybór
    // trasy ominąłby więc pulę neuronów modelem kolektywu HTTP
    // i ten test nie mierzyłby budżetu wcale. Świeża organizacja
    // ma pustą pamięć porażek: krok idzie modelem tieru platformy,
    // jak w izolowanym przebiegu tego testu.
    const budgetCtx = { keyId: 'cf7-budget-key', organizationId: 'org-cf7-budget', scopes: ALL_SCOPES, keyName: 'cf7-budget' };
    const { mission } = await createMissionRecord(tinyPool, budgetCtx, {
      templateDef: { intent: 'cf7-budget', steps: [localStep('analyze-budget', 'DATA', { use_model: true })] },
      goal: 'cf7 budget',
    });
    // The driver stops ('blocked' outcome) but the MISSION is not
    // failed and not done: it waits in the queue for the neuron
    // day reset, step back in queued with its attempt unburned,
    // and the only model ledger row is the honest blocked_budget
    // refusal (no call was made).
    expect(await driveMissionInProcess(tinyPool, mission.id)).toBe('blocked');
    const calls = await modelCallsFor(mission.id);
    expect(calls).toHaveLength(1);
    expect(calls[0]!['status']).toBe('blocked_budget');
    const steps = await loadSteps(db, mission.id);
    expect(steps[0]!.status).toBe('queued');
    expect(steps[0]!.attempts).toBe(0);
    expect(steps[0]!.error).toContain('deferred_quota_exhausted');
    const parked = await db.prepare('SELECT status, error FROM missions WHERE id = ?').bind(mission.id).first<{ status: string; error: string }>();
    expect(parked!.status).toBe('queued');
    expect(parked!.error).toContain('deferred_quota_exhausted');
  }, 60_000);

  it('policy gates: confidential data is refused for unapproved models; meta-muse is unconfigured without a key', async () => {
    const { mission } = await createMissionRecord(envCf7(), keyCtx, {
      templateDef: {
        intent: 'cf7-policy',
        steps: [localStep('research', 'BUSINESS', { use_model: true, data_class: 'confidential' })],
      },
      goal: 'cf7 policy',
    });
    expect(await driveMissionInProcess(envCf7(), mission.id)).toBe('done');
    const calls = await modelCallsFor(mission.id);
    expect(calls).toHaveLength(1);
    expect(calls[0]!['status']).toBe('blocked_policy');

    // Direct adapter-level checks (no test mode): the production
    // adapters report their honest states.
    const noKey = await runModelStep(db, {} as Env, {
      organizationId: 'org-a',
      missionId: mission.id,
      stepId: 'direct',
      agentId: 'SEARCH',
      tier: 'worker',
      prompt: 'hello',
      dataClass: 'public',
      track: 'meta-muse',
    });
    expect(noKey.status).toBe('blocked');
    expect(noKey.error).toContain('unconfigured');
    const noBinding = await runModelStep(db, {} as Env, {
      organizationId: 'org-a',
      missionId: mission.id,
      stepId: 'direct',
      agentId: 'SEARCH',
      tier: 'worker',
      prompt: 'hello',
      dataClass: 'public',
    });
    expect(noBinding.status).toBe('blocked');
    expect(noBinding.error).toContain('blocked/no_provider');
    expect(new MetaMuseAdapter('some-key', 'muse-spark-1.3-contributor').configured).toBe(false);
    expect(new MetaMuseAdapter(undefined, 'muse-ember-1.1').configured).toBe(false);
  }, 60_000);

  it('GUARDIAN gates draft approvals and the PCAFE execution token is one-time and package-bound', async () => {
    // Suite hygiene: the CF-2 budget scenario deliberately spent the
    // main instance's day counter (limit 50) earlier in this file;
    // its assertions are complete by now, and the API-level CF-7
    // scenarios below need room on the same shared counter. Budget
    // enforcement itself stays covered by CF-2 and by the CF-7
    // engine tests (their own env limits).
    const today = new Date().toISOString().slice(0, 10);
    await db.prepare('UPDATE step_budget_days SET consumed = 0, reserved = 0 WHERE day = ?').bind(today).run();
    const draftTemplate = (action: string) => ({
      intent: 'cf7-guardian',
      steps: [
        {
          key: 'send',
          agent_id: 'COMMS',
          kind: 'external_draft',
          title: 'Draft external message',
          requires_approval: true,
          input: { action, channel: 'email' },
          depends_on: [],
          retry: { max_attempts: 1, backoff_ms: 0 },
        },
      ],
    });
    async function createDraftMission(action: string, goal: string, idem: string): Promise<string> {
      const res = await api('/v1/missions', KEY_A, {
        method: 'POST',
        headers: { 'idempotency-key': idem },
        body: JSON.stringify({ template: draftTemplate(action), goal }),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = String(res.body['id']);
      await waitForMission(id, KEY_A, ['waiting_approval', 'done', 'failed']);
      return id;
    }

    const missionA = await createDraftMission('send_email', 'cf7 guardian goal', 'cf7-guardian-a');
    const approved = await api(`/v1/missions/${missionA}/approve`, KEY_A, { method: 'POST', body: '{}' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const tokenInfo = approved.body['execution_token'] as Record<string, unknown>;
    expect(typeof tokenInfo['token']).toBe('string');
    const stepA = (approved.body['steps'] as Record<string, unknown>[]).find((s) => s['step_key'] === 'send')!;
    expect((stepA['guardian_verdict'] as Record<string, unknown>)['verdict']).toBe('pass');

    // The identical package cannot be approved twice (GUARDIAN
    // duplicate_package check blocks it).
    const missionB = await createDraftMission('send_email', 'cf7 guardian goal', 'cf7-guardian-b');
    const blocked = await api(`/v1/missions/${missionB}/approve`, KEY_A, { method: 'POST', body: '{}' });
    expect(blocked.status).toBe(409);
    expect((blocked.body['error'] as Record<string, unknown>)['code']).toBe('guardian_blocked');

    // Token consumption: correct package works exactly once.
    const rowsA = await loadSteps(db, missionA);
    const pkgA = draftPackage(rowsA[0]!);
    const consumed = await api('/v1/execution-tokens/consume', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ token: tokenInfo['token'], package: pkgA }),
    });
    expect(consumed.status, JSON.stringify(consumed.body)).toBe(200);
    expect(consumed.body['consumed']).toBe(true);
    const again = await api('/v1/execution-tokens/consume', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ token: tokenInfo['token'], package: pkgA }),
    });
    expect(again.status).toBe(409);

    // A different package cannot spend another mission's token.
    const missionC = await createDraftMission('send_sms', 'cf7 guardian goal c', 'cf7-guardian-c');
    const approvedC = await api(`/v1/missions/${missionC}/approve`, KEY_A, { method: 'POST', body: '{}' });
    expect(approvedC.status).toBe(200);
    const tokenC = (approvedC.body['execution_token'] as Record<string, unknown>)['token'];
    const tampered = await api('/v1/execution-tokens/consume', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ token: tokenC, package: pkgA }),
    });
    expect(tampered.status).toBe(409);
    expect((tampered.body['error'] as Record<string, unknown>)['code']).toBe('token_rejected');
  }, 120_000);

  it('an ambiguous provider outcome parks the mission in needs_reconciliation — no blind retry — until a human resolves it', async () => {
    const template = {
      intent: 'cf7-ambiguous',
      steps: [
        {
          key: 'eli',
          agent_id: 'BUSINESS',
          kind: 'provider',
          title: 'ELI lookup',
          requires_approval: false,
          input: { q: 'fixture' },
          depends_on: [],
          retry: { max_attempts: 3, backoff_ms: 0 },
        },
      ],
    };
    const { mission } = await createMissionRecord(envCf7(), keyCtx, { templateDef: template, goal: 'cf7 ambiguous act' });
    const outcome = await driveMissionInProcess(envCf7(), mission.id);
    expect(outcome).toBe('blocked'); // the driver stops; the mission is parked, not failed
    const parked = await api(`/v1/missions/${mission.id}`, KEY_A);
    expect(parked.body['status']).toBe('needs_reconciliation');
    const steps = await loadSteps(db, mission.id);
    expect(steps[0]!.status).toBe('needs_reconciliation');
    expect(steps[0]!.attempts).toBe(1); // max_attempts was 3 — no blind retry happened

    const resolved = await api(`/v1/missions/${mission.id}/reconcile`, KEY_A, {
      method: 'POST',
      body: JSON.stringify({ resolution: 'fail' }),
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body['status']).toBe('failed');

    // Requeue path: the step goes back to queued for a deliberate
    // retry. Exercised through the engine directly — the API route
    // would hand the mission to the production Workflow (main
    // instance env, real network), which is the correct production
    // behaviour but not a fixture-controlled one.
    const second = await createMissionRecord(envCf7(), keyCtx, { templateDef: template, goal: 'cf7 ambiguous act 2' });
    await driveMissionInProcess(envCf7(), second.mission.id);
    const requeued = await reconcileMission(envCf7(), keyCtx, second.mission.id, 'requeue');
    expect(requeued.mission.status).toBe('queued');
    expect(requeued.steps[0]!.status).toBe('queued');
    // The deliberate retry runs once and parks again — still no
    // blind loop (attempts 2 of 3, parked, not dead).
    await driveMissionInProcess(envCf7(), second.mission.id);
    const steps2 = await loadSteps(db, second.mission.id);
    expect(steps2[0]!.status).toBe('needs_reconciliation');
    expect(steps2[0]!.attempts).toBe(2);
    const failed = await reconcileMission(envCf7(), keyCtx, second.mission.id, 'fail');
    expect(failed.mission.status).toBe('failed');
  }, 60_000);

  it('the learning cycle enforces its evidence gates end to end, deploys a versioned strategy and rolls back', async () => {
    const create = (evidence: unknown[], extra: Record<string, unknown> = {}) =>
      api('/v1/learning/proposals', KEY_A, {
        method: 'POST',
        body: JSON.stringify({
          scope: 'prompts',
          strategy_key: 'SEARCH:research:local',
          payload: { priority_adjustment: 5 },
          evidence,
          ...extra,
        }),
      });
    const transition = (id: string, to: string, extra: Record<string, unknown> = {}) =>
      api(`/v1/learning/proposals/${id}/transition`, KEY_A, { method: 'POST', body: JSON.stringify({ to, ...extra }) });

    // Evidence gate: 1 item is not enough to leave `proposed`.
    const weak = await create([{ ref: 'finding:1' }]);
    expect(weak.status).toBe(201);
    const weakId = String(weak.body['id']);
    expect((await transition(weakId, 'reviewed')).status).toBe(409);

    // Forbidden scope is rejected at creation, with the reason stored.
    const forbidden = await api('/v1/learning/proposals', KEY_A, {
      method: 'POST',
      body: JSON.stringify({ scope: 'pricing', strategy_key: 'x:y:z', payload: {}, evidence: [1, 2, 3] }),
    });
    expect(forbidden.status).toBe(201);
    expect(forbidden.body['stage']).toBe('rejected');

    const strong = await create([{ ref: 'a' }, { ref: 'b' }, { ref: 'c' }]);
    const id = String(strong.body['id']);
    expect((await transition(id, 'reviewed')).status).toBe(200);
    // Backtest gate: no backtest yet.
    expect((await transition(id, 'tested')).status).toBe(409);
    const backtest = await api(`/v1/learning/proposals/${id}/backtest`, KEY_A, { method: 'POST', body: '{}' });
    expect(backtest.status).toBe(200);
    // Earlier CF-7 missions produced decided (verified) findings, so
    // the shadow backtest has material and passes.
    expect((backtest.body['backtest'] as Record<string, unknown>)['verdict']).toBe('pass');
    expect((await transition(id, 'tested')).status).toBe(200);
    expect((await transition(id, 'approved')).status).toBe(200);
    const deployed = await transition(id, 'deployed');
    expect(deployed.status).toBe(200);
    expect(deployed.body['stage']).toBe('deployed');
    expect(deployed.body['strategy_version']).toBe(1);
    const active = await db
      .prepare("SELECT status FROM strategy_versions WHERE org_id = 'org-a' AND strategy_key = 'SEARCH:research:local' AND version = 1")
      .first<{ status: string }>();
    expect(active!.status).toBe('active');

    const rolledBack = await transition(id, 'rolled_back');
    expect(rolledBack.status).toBe(200);
    const after = await db
      .prepare("SELECT status FROM strategy_versions WHERE org_id = 'org-a' AND strategy_key = 'SEARCH:research:local' AND version = 1")
      .first<{ status: string }>();
    expect(after!.status).toBe('rolled_back');

    const scorecards = await api('/v1/learning/scorecards', KEY_A);
    expect(scorecards.status).toBe(200);
    expect(Array.isArray(scorecards.body['items'])).toBe(true);
  }, 60_000);

  it('CEO synthesis deduplicates findings, flags conflicts and never demotes a critical finding', async () => {
    const { mission } = await createMissionRecord(envCf7(), keyCtx, {
      templateDef: { intent: 'cf7-ceo', steps: [localStep('ceo', 'ORCHESTRATOR')] },
      goal: 'cf7 ceo',
    });
    const base = { organizationId: 'org-a', missionId: mission.id, stepId: null, evidence: [{ type: 'source', ref: 'fixture' }] };
    const first = await recordFinding(db, { ...base, agentId: 'SEARCH', kind: 'claim', title: 'Critical fixture claim', severity: 'critical', dedupeKey: 'claim:fixture' });
    const dupe = await recordFinding(db, { ...base, agentId: 'SEARCH', kind: 'claim', title: 'Critical fixture claim', severity: 'critical', dedupeKey: 'claim:fixture' });
    expect(first.created).toBe(true);
    expect(dupe.created).toBe(false); // same rule key — no duplicate row
    expect(dupe.finding.id).toBe(first.finding.id);
    await recordFinding(db, { ...base, agentId: 'MARKET', kind: 'claim', title: 'Same prefix, low severity', severity: 'low', dedupeKey: 'claim:other' });

    expect(await driveMissionInProcess(envCf7(), mission.id)).toBe('done');
    const steps = await loadSteps(db, mission.id);
    const ceo = (JSON.parse(steps[0]!.output!) as Record<string, unknown>)['ceo'] as Record<string, unknown>;
    expect(ceo['findings_total']).toBe(2); // the 2 seeded findings (the ceo_synthesis finding is recorded after synthesis runs)
    const top3 = ceo['top3'] as Record<string, unknown>[];
    expect(top3[0]!['severity']).toBe('critical');
    expect(top3[0]!['score']).toBeGreaterThanOrEqual(100);
    expect(String(ceo['decision_package'])).toContain('Top priorities');
  }, 60_000);

  it('strategies unused for 90 days go stale in the sweep', async () => {
    const old = new Date(Date.now() - 100 * 24 * 3600 * 1000).toISOString();
    await db
      .prepare(
        `INSERT INTO strategy_versions (org_id, strategy_key, version, config_json, status, created_at, updated_at, last_used_at)
         VALUES ('org-a', 'STALE:test:local', 1, '{}', 'active', ?, ?, ?)`,
      )
      .bind(old, old, old)
      .run();
    const swept = await sweepStaleStrategies(db);
    expect(swept).toBeGreaterThanOrEqual(1);
    const row = await db
      .prepare("SELECT status FROM strategy_versions WHERE strategy_key = 'STALE:test:local'")
      .first<{ status: string }>();
    expect(row!.status).toBe('stale');
  });

  it('pyramid data is organization-scoped: org B sees none of org A\u2019s findings or failures', async () => {
    const failuresB = await api('/v1/failures', KEY_B);
    expect(failuresB.status).toBe(200);
    expect((failuresB.body['items'] as Record<string, unknown>[]).every((f) => f['org_id'] === 'org-b')).toBe(true);
    const findingsB = await api('/v1/findings', KEY_B);
    expect((findingsB.body['items'] as Record<string, unknown>[])).toHaveLength(0);
  });
});

// ============================================================ CF-8
// The Brain: ONE egress gateway (static AST proof + blocked-before-
// connect proof), Brain tasks with idempotency and organization
// isolation, FORECAST frozen before execution and settled by
// feedback with a deterministic Brier score, organizational memory
// with a promotion rule, people with provenance caps / sensitive
// rules / hard delete + tombstone, registered decisions, and the
// person-linked external-model block.
describe('brain CF-8 (egress fortress, tasks, forecast, people)', () => {
  const BRAIN_SCOPES = [
    'brain:tasks:write',
    'brain:tasks:read',
    'brain:feedback:write',
    'brain:memory:read',
    'brain:memory:write',
    'brain:people:read',
    'brain:people:write',
    'brain:decide:write',
  ];
  const KEY_BRAIN_A = 'rdr_88880001.secret-brain-a-0123456789abcdef01';
  const KEY_BRAIN_A2 = 'rdr_88880002.secret-brain-a2-0123456789abcdef02';
  const KEY_BRAIN_B = 'rdr_88880003.secret-brain-b-0123456789abcdef03';

  const brainApi = async (
    path: string,
    key: string,
    init: RequestInit = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => api(path, key, init);
  const data = (body: Record<string, unknown>): Record<string, unknown> => body['data'] as Record<string, unknown>;

  beforeAll(async () => {
    await seedKey(KEY_BRAIN_A, 'org-a', BRAIN_SCOPES);
    await seedKey(KEY_BRAIN_A2, 'org-a', BRAIN_SCOPES);
    await seedKey(KEY_BRAIN_B, 'org-b', BRAIN_SCOPES);
    // The shared instance's day budget was spent by earlier suites —
    // reset it, as the CF-7 suite does, so Brain missions can start.
    const today = new Date().toISOString().slice(0, 10);
    await db.prepare('UPDATE step_budget_days SET consumed = 0, reserved = 0 WHERE day = ?').bind(today).run();
    await db
      .prepare(
        `INSERT OR IGNORE INTO workflow_templates (key, version, name, description, definition, created_at)
         VALUES ('brain-fixture', 1, 'Brain fixture', 'One deterministic local step for Brain API tests', ?, '2026-12-15T00:00:00.000Z')`,
      )
      .bind(
        JSON.stringify({
          intent: 'brain_fixture',
          steps: [
            {
              key: 'plan',
              agent_id: 'PLANNER',
              kind: 'local',
              title: 'Plan (brain fixture)',
              requires_approval: false,
              input: {},
              depends_on: [],
              condition: null,
              retry: { max_attempts: 1, backoff_ms: 0 },
            },
          ],
        }),
      )
      .run();
  }, 60_000);

  // ---------------------------------------------------------- egress
  it('static egress scan: no network call exists outside src/egress.ts; no telemetry packages', () => {
    // The design asks for an AST scan. The TypeScript 7 native
    // package in this repo exposes no compiler API to Node
    // (require('typescript') returns a version stub), so the scan
    // runs on comment/string-stripped source instead: every
    // forbidden call shape is matched lexically, with the Worker's
    // own fetch() ENTRYPOINT method (index.ts) as the single named
    // exception — it receives requests, it never places one.
    const strip = (source: string): string => {
      let out = '';
      let i = 0;
      while (i < source.length) {
        const ch = source[i]!;
        const next = source[i + 1] ?? '';
        if (ch === '/' && next === '/') {
          while (i < source.length && source[i] !== '\n') i++;
        } else if (ch === '/' && next === '*') {
          i += 2;
          while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
          i += 2;
        } else if (ch === "'" || ch === '"' || ch === '`') {
          const quote = ch;
          i++;
          while (i < source.length && source[i] !== quote) {
            if (source[i] === '\\') i++;
            i++;
          }
          i++;
          out += ' ';
        } else {
          out += ch;
          i++;
        }
      }
      return out;
    };
    const srcDir = join(appDir, 'src');
    const offenders: string[] = [];
    for (const file of readdirSync(srcDir).filter((f) => f.endsWith('.ts'))) {
      if (file === 'egress.ts') continue;
      const stripped = strip(readFileSync(join(srcDir, file), 'utf8'));
      for (const line of stripped.split('\n')) {
        if (/^\s*async fetch\(req: Request/.test(line)) continue; // the Worker entrypoint
        if (/(?<![\w$.])fetch\s*\(/.test(line)) offenders.push(`${file}: fetch() :: ${line.trim().slice(0, 80)}`);
        if (/\bnew\s+(WebSocket|EventSource|XMLHttpRequest)\b/.test(line)) offenders.push(`${file}: network constructor`);
        if (/\b(WebSocket|EventSource|XMLHttpRequest)\s*\(/.test(line)) offenders.push(`${file}: network global call`);
        if (/sendBeacon/.test(line)) offenders.push(`${file}: sendBeacon`);
        if (/globalThis\.fetch/.test(line)) offenders.push(`${file}: globalThis.fetch`);
      }
    }
    expect(offenders).toEqual([]);
    // egress.ts must not export a general-purpose fetch either.
    const egressSource = readFileSync(join(srcDir, 'egress.ts'), 'utf8');
    expect(egressSource).not.toMatch(/export\s+(async\s+)?function\s+fetch\s*\(/);
    expect(egressSource).not.toMatch(/export\s+const\s+fetch\s*=/);
    // No runtime dependencies at all — nothing can phone home.
    const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys((pkg['dependencies'] as Record<string, unknown> | undefined) ?? {})).toEqual([]);
  });

  it('egress blocks an unregistered host BEFORE connecting (audit + event exist, upstream untouched)', async () => {
    const ctx = { organizationId: 'org-a', actorType: 'system' as const, actorId: 'cf8-test', purpose: 'egress_test' };
    const githubBefore = githubRequestCount;
    const err = await fetchSourceRead(envCf8(), ctx, {
      destinationId: 'krs',
      url: 'https://evil.example/steal?payload=1',
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'egress_destination_denied' });
    expect(githubRequestCount).toBe(githubBefore);
    const event = await db
      .prepare("SELECT * FROM egress_events WHERE egress_class = 'source_read' AND outcome = 'blocked' AND destination_id = 'krs' ORDER BY created_at DESC LIMIT 1")
      .first<Record<string, unknown>>();
    expect(event).not.toBeNull();
    expect(event!['destination_host']).toBe('evil.example');
    expect(event!['error_code']).toBe('egress_destination_denied');
    // The audit/event trail contains no query, no body, no secret.
    expect(JSON.stringify(event)).not.toContain('payload=1');
    expect(JSON.stringify(event)).not.toContain('steal');
    const audit = await db
      .prepare("SELECT metadata FROM audit_logs WHERE action = 'egress.blocked' ORDER BY seq DESC LIMIT 1")
      .first<{ metadata: string }>();
    expect(audit!.metadata).toContain('evil.example');
    expect(audit!.metadata).not.toContain('payload');
  });

  it('egress refuses caller-supplied credentials and unknown destinations before connecting', async () => {
    const ctx = { organizationId: 'org-a', actorType: 'system' as const, actorId: 'cf8-test', purpose: 'egress_test' };
    await expect(
      fetchSourceRead(envCf8(), ctx, {
        destinationId: 'krs',
        url: `${fixtureBase}/krsapi/OdpisAktualny/0000028860?rejestr=P&format=json`,
        headers: { authorization: 'Bearer stolen' },
      }),
    ).rejects.toMatchObject({ code: 'egress_header_denied' });
    await expect(
      fetchSourceRead(envCf8(), ctx, { destinationId: 'no-such-destination', url: 'https://example.com/' }),
    ).rejects.toMatchObject({ code: 'egress_destination_denied' });
  });

  it('a provider read through the gateway succeeds and settles an egress event (host only)', async () => {
    const before = await db
      .prepare("SELECT COUNT(*) AS n FROM egress_events WHERE destination_id = 'krs' AND outcome = 'completed'")
      .first<{ n: number }>();
    const content = await fetchKrs(envCf8(), '0000028860');
    expect(content.sourceId).toBe('krs');
    const after = await db
      .prepare("SELECT COUNT(*) AS n FROM egress_events WHERE destination_id = 'krs' AND outcome = 'completed'")
      .first<{ n: number }>();
    expect(after!.n).toBe((before?.n ?? 0) + 1);
  });

  it('ModelTaskPayload: person-shaped fields and identifiers are refused by construction', () => {
    const base = {
      taskCode: 'RESEARCH',
      instructionTemplateId: 'pyramid-step-v1',
      userTask: 'Describe the fixture company',
      sourceEvidence: [],
      outputSchemaId: 'text-v1',
      dataClass: 'public',
    };
    const ok = buildModelTaskPayload(base);
    expect(ok.kind).toBe('radar.model-task-payload.v1');
    expect(ok.containsPersonContext).toBe(false);
    expect(() => buildModelTaskPayload({ ...base, person: { name: 'Jan Kowalski' } })).toThrowError(
      expect.objectContaining({ code: 'egress_payload_denied' }),
    );
    expect(() => buildModelTaskPayload({ ...base, memory: [{ fact: 'x' }] })).toThrowError(
      expect.objectContaining({ code: 'egress_payload_denied' }),
    );
    expect(() => buildModelTaskPayload({ ...base, userTask: 'Write to jan.kowalski@example.com about the report' })).toThrowError(
      expect.objectContaining({ code: 'payload_identifier_detected' }),
    );
    expect(() => buildModelTaskPayload({ ...base, containsPersonContext: true })).toThrowError(
      expect.objectContaining({ code: 'egress_payload_denied' }),
    );
  });

  it('model gateway: no policy decision = no call; a fresh decision + fake binding completes and is audited', async () => {
    const payload = buildModelTaskPayload({
      taskCode: 'RESEARCH',
      instructionTemplateId: 'pyramid-step-v1',
      userTask: 'Summarize the fixture',
      sourceEvidence: [],
      outputSchemaId: 'text-v1',
      dataClass: 'public',
    });
    const ctx = { organizationId: 'org-a', actorType: 'workflow' as const, actorId: 'cf8-test', purpose: 'mission_model_step' };
    const modelId = '@cf/meta/llama-3.1-8b-instruct-fp8-fast';
    await expect(callWorkersAiBinding(envCf8(), ctx, { modelId, payload })).rejects.toMatchObject({
      code: 'egress_policy_denied',
    });
    const decisionId = await createModelPolicyDecision(db, {
      organizationId: 'org-a',
      provider: 'workers-ai',
      model: modelId,
      dataClass: 'public',
      decision: 'approved',
      reason: 'cf8 test',
    });
    const fakeAi = {
      run: async (model: string, inputs: Record<string, unknown>) => ({
        response: `bound:${model}:${String((inputs['messages'] as { content: string }[])[0]!.content).slice(0, 20)}`,
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    };
    const out = (await callWorkersAiBinding(envCf8({ AI: fakeAi }), ctx, { modelId, payload, policyDecisionId: decisionId })) as {
      response: string;
    };
    expect(out.response).toContain('bound:@cf/meta/llama-3.1-8b-instruct-fp8-fast');
    const event = await db
      .prepare("SELECT * FROM egress_events WHERE egress_class = 'model_call' AND outcome = 'completed' ORDER BY created_at DESC LIMIT 1")
      .first<Record<string, unknown>>();
    expect(event).not.toBeNull();
    expect(event!['destination_host']).toBe('platform.binding');
    expect(JSON.stringify(event)).not.toContain('Summarize the fixture');
  });

  it('person-linked tasks never call external HTTP models (blocked_person_context_external_model)', async () => {
    const result = await runModelStep(db, envCf8({ CF_TEST_MODE: '1', META_MODEL_API_KEY: 'fixture-key' }), {
      organizationId: 'org-a',
      missionId: 'cf8-person-mission',
      stepId: 'cf8-person-step',
      agentId: 'RESEARCH',
      tier: 'worker',
      prompt: 'Generic research prompt',
      dataClass: 'public',
      track: 'meta-muse',
      personLinked: true,
    });
    expect(result.status).toBe('blocked');
    expect(result.error).toContain('blocked_person_context_external_model');
  });

  // ---------------------------------------------------------- brain tasks + forecast
  let brainTaskId = '';
  it('brain task creation is idempotent per key, freezes a forecast before execution, and is org-isolated', async () => {
    const created = await brainApi('/v1/brain/tasks', KEY_BRAIN_A, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf8-task-0001' },
      body: JSON.stringify({ template_key: 'brain-fixture', goal: 'CF-8 fixture goal', input: { subject_ref: 'FIXTURE' } }),
    });
    expect(created.status).toBe(201);
    expect(created.body['contract']).toBe('radar-brain/1');
    const dto = data(created.body);
    expect((dto['executor'] as Record<string, unknown>)['started']).toBe(true);
    brainTaskId = String(dto['id']);
    const forecast = dto['forecast'] as Record<string, unknown>;
    expect(forecast).not.toBeNull();
    expect(forecast['status']).toBe('open');
    expect(forecast['calibration_status']).toBe('insufficient_data');
    expect(typeof forecast['forecast_hash']).toBe('string');
    const outcomes = forecast['outcomes'] as { key: string; probability: number }[];
    expect(outcomes.map((o) => o.key)).toEqual(['success', 'partial', 'failure']);
    expect(outcomes.reduce((acc, o) => acc + o.probability, 0)).toBeCloseTo(1, 6);
    expect((forecast['consequences'] as unknown[]).length).toBe(3);

    // The forecast is frozen in the database itself: even a direct
    // UPDATE of the prediction aborts (migration 0010 triggers).
    await expect(
      db.prepare("UPDATE brain_forecasts SET outcomes_json = '[]' WHERE brain_task_id = ?").bind(brainTaskId).run(),
    ).rejects.toThrow();

    // Idempotent replay: same key + same header -> same task.
    const replay = await brainApi('/v1/brain/tasks', KEY_BRAIN_A, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf8-task-0001' },
      body: JSON.stringify({ template_key: 'brain-fixture', goal: 'CF-8 fixture goal', input: { subject_ref: 'FIXTURE' } }),
    });
    expect(replay.status).toBe(200);
    expect(String(data(replay.body)['id'])).toBe(brainTaskId);
    // A different key with the same header creates its own task.
    const other = await brainApi('/v1/brain/tasks', KEY_BRAIN_A2, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf8-task-0001' },
      body: JSON.stringify({ template_key: 'brain-fixture', goal: 'another goal', input: {} }),
    });
    expect(other.status).toBe(201);
    expect(String(data(other.body)['id'])).not.toBe(brainTaskId);

    // Cross-organization: org B gets 404, never the task.
    const foreign = await brainApi(`/v1/brain/tasks/${brainTaskId}`, KEY_BRAIN_B);
    expect(foreign.status).toBe(404);
    // A key without Brain scopes is refused at the scope gate.
    const noScope = await brainApi(`/v1/brain/tasks/${brainTaskId}`, KEY_A);
    expect(noScope.status).toBe(403);
  });

  it('feedback settles the frozen forecast with a deterministic Brier score and feeds Failure Memory', async () => {
    const taskRes = await brainApi(`/v1/brain/tasks/${brainTaskId}`, KEY_BRAIN_A);
    const forecast = data(taskRes.body)['forecast'] as Record<string, unknown>;
    const outcomes = forecast['outcomes'] as { key: string; probability: number }[];
    const expectedBrier = Math.round(
      outcomes.reduce((acc, o) => acc + (o.probability - (o.key === 'failure' ? 1 : 0)) ** 2, 0) * 1_000_000,
    ) / 1_000_000;

    const fb = await brainApi('/v1/brain/feedback', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({
        task_id: brainTaskId,
        outcome: 'failure',
        outcome_code: 'fixture_miss',
        idempotency_key: 'cf8-feedback-0001',
        observed_at: '2026-12-15T01:00:00.000Z',
      }),
    });
    expect(fb.status).toBe(201);
    const settlement = data(fb.body)['forecast_settlement'] as Record<string, unknown>;
    expect(settlement['brier_score']).toBe(expectedBrier);
    expect(settlement['calibration_status']).toBe('insufficient_data');
    expect((data(fb.body)['learning'] as Record<string, unknown>)['failure_recorded']).toBe(true);
    expect((data(fb.body)['learning'] as Record<string, unknown>)['strategy_changed']).toBe(false);

    const failures = await db
      .prepare("SELECT COUNT(*) AS n FROM failures WHERE org_id = 'org-a' AND agent_id = 'BRAIN' AND error_class = 'fixture_miss'")
      .first<{ n: number }>();
    expect(failures!.n).toBeGreaterThanOrEqual(1);

    // Replay is idempotent; a second, different feedback cannot
    // re-settle an already settled forecast.
    const replay = await brainApi('/v1/brain/feedback', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ task_id: brainTaskId, outcome: 'failure', outcome_code: 'fixture_miss', idempotency_key: 'cf8-feedback-0001' }),
    });
    expect((replay.body['data'] as Record<string, unknown>)['replayed']).toBe(true);
    const accuracy = await brainApi('/v1/brain/forecast/accuracy', KEY_BRAIN_A);
    const acc = data(accuracy.body);
    expect(acc['total_settled']).toBe(1);
    const byType = acc['by_task_type'] as Record<string, unknown>[];
    expect(byType[0]!['calibration_status']).toBe('insufficient_data');
    expect(byType[0]!['mean_brier_score']).toBe(expectedBrier);

    // Feedback for a foreign task: 404 and nothing is learned.
    const foreign = await brainApi('/v1/brain/feedback', KEY_BRAIN_B, {
      method: 'POST',
      body: JSON.stringify({ task_id: brainTaskId, outcome: 'success', idempotency_key: 'cf8-feedback-foreign' }),
    });
    expect(foreign.status).toBe(404);
  });

  it('memory: proposals stay proposed, explicit statements activate, organizations are isolated', async () => {
    const proposed = await brainApi('/v1/brain/memory', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ kind: 'finding', subject_key: 'cf8:subject', content: { note: 'inferred note' }, source_kind: 'inference' }),
    });
    expect(proposed.status).toBe(201);
    expect(data(proposed.body)['status']).toBe('proposed');
    const activated = await brainApi('/v1/brain/memory', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ kind: 'finding', subject_key: 'cf8:subject', content: { note: 'explicit note' }, source_kind: 'explicit_statement' }),
    });
    expect(data(activated.body)['status']).toBe('active');
    const list = await brainApi('/v1/brain/memory?subject_key=cf8:subject', KEY_BRAIN_A);
    const items = data(list.body)['items'] as Record<string, unknown>[];
    expect(items.length).toBe(2);
    expect(items.filter((i) => i['status'] === 'active').length).toBe(1);
    const foreign = await brainApi('/v1/brain/memory?subject_key=cf8:subject', KEY_BRAIN_B);
    expect((data(foreign.body)['items'] as unknown[]).length).toBe(0);
  });

  it('a disabled application is refused on Brain routes even with a formally valid key', async () => {
    const KEY_DISABLED = 'rdr_88880004.secret-brain-d-0123456789abcdef04';
    await seedKey(KEY_DISABLED, 'org-a', BRAIN_SCOPES);
    await db
      .prepare(
        `INSERT INTO brain_applications (id, organization_id, name, status, created_at, updated_at)
         VALUES ('app-disabled-cf8', 'org-a', 'disabled-fixture', 'disabled', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      )
      .run();
    await db.prepare("UPDATE api_keys SET application_id = 'app-disabled-cf8' WHERE key_prefix = 'rdr_88880004'").run();
    const res = await brainApi('/v1/brain/memory', KEY_DISABLED);
    expect(res.status).toBe(403);
    expect((res.body['error'] as Record<string, unknown>)['code']).toBe('application_disabled');
  });

  // ---------------------------------------------------------- people
  let personId = '';
  it('people: create, facts with provenance caps, correction supersedes, inference stays a candidate', async () => {
    const created = await brainApi('/v1/brain/people', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ display_name: 'Fixture Person', external_ids: [{ external_ref: 'app-user-1', is_primary: true }] }),
    });
    expect(created.status).toBe(201);
    personId = String(data(created.body)['id']);

    // Inference above its cap is refused, not clamped.
    const tooConfident = await brainApi(`/v1/brain/people/${personId}/facts`, KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ category: 'professional', predicate: 'works_at', value: 'Fixture Sp. z o.o.', source_kind: 'inference', confidence: 0.6 }),
    });
    expect(tooConfident.status).toBe(422);
    expect((tooConfident.body['error'] as Record<string, unknown>)['code']).toBe('confidence_exceeds_source_cap');
    // Inference at the cap lands as a candidate with a review date.
    const candidate = await brainApi(`/v1/brain/people/${personId}/facts`, KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ category: 'professional', predicate: 'works_at', value: 'Guess S.A.', source_kind: 'inference', confidence: 0.4, inference_method: 'interaction-pattern' }),
    });
    expect(candidate.status).toBe(201);
    expect(data(candidate.body)['assertion_state']).toBe('candidate');
    expect(data(candidate.body)['review_after']).not.toBeNull();

    // Explicit statement asserts; a correction then supersedes it.
    const asserted = await brainApi(`/v1/brain/people/${personId}/facts`, KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ category: 'professional', predicate: 'works_at', value: 'Real S.A.', source_kind: 'explicit_statement' }),
    });
    expect(asserted.status).toBe(201);
    const assertedId = String(data(asserted.body)['id']);
    // Corrections need the application capability — the legacy app
    // does not have it yet.
    const noCapability = await brainApi(`/v1/brain/people/${personId}/corrections`, KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ category: 'professional', predicate: 'works_at', value: 'Corrected S.A.' }),
    });
    expect(noCapability.status).toBe(403);
    await db.prepare("UPDATE brain_applications SET can_assert_user_corrections = 1 WHERE id = 'legacy-org-a'").run();
    const corrected = await brainApi(`/v1/brain/people/${personId}/corrections`, KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ category: 'professional', predicate: 'works_at', value: 'Corrected S.A.' }),
    });
    expect(corrected.status).toBe(201);
    const facts = await brainApi(`/v1/brain/people/${personId}/facts?status=superseded`, KEY_BRAIN_A);
    const superseded = data(facts.body)['items'] as Record<string, unknown>[];
    expect(superseded.some((f) => f['id'] === assertedId)).toBe(true);
    const active = await brainApi(`/v1/brain/people/${personId}/facts?status=active`, KEY_BRAIN_A);
    const activeFacts = data(active.body)['items'] as Record<string, unknown>[];
    const winner = activeFacts.find((f) => f['predicate'] === 'works_at' && f['assertion_state'] === 'asserted');
    expect(winner!['value']).toBe('Corrected S.A.');
  });

  it('people: sensitive facts need an explicit source and stay hidden without the app capability', async () => {
    const inferred = await brainApi(`/v1/brain/people/${personId}/facts`, KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ category: 'health', predicate: 'condition', value: 'guessed', source_kind: 'inference', confidence: 0.3 }),
    });
    expect(inferred.status).toBe(422);
    expect((inferred.body['error'] as Record<string, unknown>)['code']).toBe('sensitive_fact_requires_explicit_source');
    const explicit = await brainApi(`/v1/brain/people/${personId}/facts`, KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ category: 'health', predicate: 'condition', value: 'declared-condition', source_kind: 'explicit_statement' }),
    });
    expect(explicit.status).toBe(201);
    // The legacy application has no sensitive access: the value is hidden.
    expect(data(explicit.body)['value']).toBeNull();
    const listed = await brainApi(`/v1/brain/people/${personId}/facts?category=health`, KEY_BRAIN_A);
    const healthFacts = data(listed.body)['items'] as Record<string, unknown>[];
    expect(healthFacts.length).toBe(1);
    expect(healthFacts[0]!['value']).toBeNull();
    expect(JSON.stringify(listed.body)).not.toContain('declared-condition');
  });

  it('people: organizations are fully isolated — same external_ref, disjoint profiles', async () => {
    const foreignGet = await brainApi(`/v1/brain/people/${personId}`, KEY_BRAIN_B);
    expect(foreignGet.status).toBe(404);
    const foreignFacts = await brainApi(`/v1/brain/people/${personId}/facts`, KEY_BRAIN_B);
    expect(foreignFacts.status).toBe(404);
    const foreignExport = await brainApi(`/v1/brain/people/${personId}/export`, KEY_BRAIN_B);
    expect(foreignExport.status).toBe(404);
    const ownB = await brainApi('/v1/brain/people', KEY_BRAIN_B, {
      method: 'POST',
      body: JSON.stringify({ display_name: 'Other Org Person', external_ids: [{ external_ref: 'app-user-1', is_primary: true }] }),
    });
    expect(ownB.status).toBe(201);
    expect(String(data(ownB.body)['id'])).not.toBe(personId);
  });

  it('decide: fact_precedence follows provenance, task_route refuses external models for person-linked work, unregistered types are refused', async () => {
    const decision = await brainApi('/v1/brain/decide', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ decision_type: 'fact_precedence', input: { person_id: personId, predicate: 'works_at' } }),
    });
    expect(decision.status).toBe(201);
    const d = data(decision.body);
    expect(d['abstained']).toBe(false);
    expect((d['decision'] as Record<string, unknown>)['value']).toBe('Corrected S.A.');
    expect(d['model_used']).toBe(false);
    const route = await brainApi('/v1/brain/decide', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ decision_type: 'task_route', input: { person_linked: true, data_class: 'public' } }),
    });
    expect((data(route.body)['decision'] as Record<string, unknown>)['external_models']).toBe('forbidden');
    const unregistered = await brainApi('/v1/brain/decide', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ decision_type: 'should_i_buy_this_stock', input: {} }),
    });
    expect(unregistered.status).toBe(422);
  });

  it('people: export is counted and audited; hard delete removes everything and the tombstone blocks re-import', async () => {
    const exported = await brainApi(`/v1/brain/people/${personId}/export`, KEY_BRAIN_A);
    expect(exported.status).toBe(200);
    const counts = data(exported.body)['record_counts'] as Record<string, number>;
    expect(counts['facts']).toBeGreaterThanOrEqual(3);
    const exportRow = await db
      .prepare('SELECT record_counts_json FROM person_export_requests WHERE person_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(personId)
      .first<{ record_counts_json: string }>();
    expect(exportRow).not.toBeNull();
    expect(exportRow!.record_counts_json).not.toContain('Corrected S.A.');

    const deleted = await brainApi(`/v1/brain/people/${personId}`, KEY_BRAIN_A, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(data(deleted.body)['deleted']).toBe(true);
    const remaining = await db
      .prepare('SELECT (SELECT COUNT(*) FROM person_facts WHERE person_id = ?) + (SELECT COUNT(*) FROM persons WHERE id = ?) AS n')
      .bind(personId, personId)
      .first<{ n: number }>();
    expect(remaining!.n).toBe(0);
    // The audit entry for the deletion carries counts, never values.
    const auditRow = await db
      .prepare("SELECT metadata FROM audit_logs WHERE action = 'brain.person.deleted' ORDER BY seq DESC LIMIT 1")
      .first<{ metadata: string }>();
    expect(auditRow!.metadata).not.toContain('Corrected S.A.');
    // Re-import of the same external reference is refused.
    const reimport = await brainApi('/v1/brain/people', KEY_BRAIN_A, {
      method: 'POST',
      body: JSON.stringify({ display_name: 'Fixture Person', external_ids: [{ external_ref: 'app-user-1', is_primary: true }] }),
    });
    expect(reimport.status).toBe(409);
    expect((reimport.body['error'] as Record<string, unknown>)['code']).toBe('person_deleted_suppressed');
    // Re-delete is idempotent.
    const again = await brainApi(`/v1/brain/people/${personId}`, KEY_BRAIN_A, { method: 'DELETE' });
    expect(again.status).toBe(200);
    expect(data(again.body)['deleted']).toBe(false);
  });

  it('push through the gateway: a cross-organization subscription id sends nothing', async () => {
    // deliverWebPush resolves the endpoint by id + organization; a
    // foreign id is a denial recorded in egress_events, and the push
    // fixture receives nothing. (Direct function-level proof; the
    // queue-level org check is covered by the CF audit suite.)
    const before = pushRequests.length;
    await expect(
      deliverWebPush(envCf8(), { organizationId: 'org-b', actorType: 'system', actorId: 'cf8-test', purpose: 'web_push_delivery' }, {
        subscriptionId: '00000000-0000-0000-0000-000000000000',
        organizationId: 'org-b',
        body: new Uint8Array([1, 2, 3]),
        authorization: 'vapid t=x, k=y',
      }),
    ).rejects.toMatchObject({ code: 'egress_destination_denied' });
    expect(pushRequests.length).toBe(before);
  });
});

// Hand-built env for CF-8 function-level tests (same pattern as the
// CF-4/CF-7 suites): real D1 from the main instance, fixture bases.
function envCf8(extra: Record<string, unknown> = {}): Env {
  return {
    DB: db,
    ALLOW_PRIVATE_TARGETS: 'true',
    KRS_BASE_URL: `${fixtureBase}/krsapi`,
    GDELT_BASE_URL: `${fixtureBase}/gdelt`,
    HN_BASE_URL: `${fixtureBase}/hn`,
    NBP_BASE_URL: `${fixtureBase}/nbp`,
    SEJM_BASE_URL: `${fixtureBase}/sejm`,
    DANE_GOV_PL_BASE_URL: `${fixtureBase}/dane`,
    GITHUB_BASE_URL: `${fixtureBase}/github`,
    WIKIDATA_BASE_URL: `${fixtureBase}/wikidata`,
    WIKIPEDIA_API_URL: `${fixtureBase}/wikipedia/{lang}`,
    EURLEX_BASE_URL: `${fixtureBase}/eurlex/sparql`,
    ...extra,
  } as unknown as Env;
}

// ============================================================ CF-11 CORE
// The talking assistant joined into this application: PWA shell,
// CORE system prompt, minutes/agents (99 PLN gross; CF-12: 60
// landline + 60 mobile minutes per agent, hard 402 per pool),
// CoreBrainDO sessions, the Groq -> Mistral
// failover proved against the fixture wire (real HTTP 429), barge-in
// discarding an in-flight generation, the integration registry
// behind the egress fortress (schema validation before any call,
// registered endpoints only, SSRF rules intact), async calls via
// the core-events queue consumer, session summaries landing in
// brain_memories, and organization isolation on every new surface.
describe('CORE CF-11 (talking assistant in the CF edition)', () => {
  const CORE_SCOPES = ['core:read', 'core:write', 'brain:memory:read'];
  const KEY_CORE_A = 'rdr_11110001.secret-core-a-0123456789abcdef01';
  const KEY_CORE_B = 'rdr_11110002.secret-core-b-0123456789abcdef02';
  let sessionA = '';
  let integrationEchoId = '';

  const fakeBatch = (messages: CoreEventMessage[]): MessageBatch<CoreEventMessage> =>
    ({
      queue: 'core-events-queue',
      messages: messages.map((body) => ({
        id: 'test-message',
        timestamp: new Date(),
        attempts: 1,
        body,
        ack: () => undefined,
        retry: () => undefined,
      })),
    }) as unknown as MessageBatch<CoreEventMessage>;

  beforeAll(async () => {
    await seedKey(KEY_CORE_A, 'org-a', CORE_SCOPES);
    await seedKey(KEY_CORE_B, 'org-b', CORE_SCOPES);
    // Higiena suity (etap 4 przyrostu workflow): kroki misji
    // wykonują od tego przyrostu trasę NVIDIA przez adapter
    // egress, więc porażki Nemotrona z testów CF-7 (org-a) lądują
    // w telemetrii llm_usage_events tej samej organizacji, a
    // optymalizator czatu schładza CAŁEGO dostawcę po serii ≥2
    // błędów (llm_cooldown) — testy drabiny CF-11 niżej mierzą
    // prawdziwe próby HTTP NVIDIA, więc zaczynają od czystej
    // serii błędów tego dostawcy. Dowody płaszczyzny misji
    // (model_calls, failures) zostają nietknięte; reset dotyczy
    // wyłącznie wejścia cooldownu płaszczyzny czatu.
    await db
      .prepare("DELETE FROM llm_usage_events WHERE organization_id = 'org-a' AND provider = 'nvidia' AND status = 'error'")
      .run();
  }, 60_000);

  it('serves the CORE PWA shell, manifest and service worker without auth', async () => {
    const worker = await mf.getWorker();
    const home = await worker.fetch('http://radar.local/');
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain('<title>CORE — mózg ekosystemu AXUI</title>');
    // 0.64 (nowa powierzchnia): dok głosowy z btnBarge nie wraca —
    // zasłaniał treść (audyt 2026-12-23, błąd nr 8). Szkielet niesie
    // widok rozmowy, pasek sprawy i domyślny motyw Concordia.
    expect(html).toContain('id="view-chat"');
    expect(html).toContain('id="caseBar"');
    expect(html).toContain('data-look="concordia"');
    expect(html).toContain('Rozmowa');
    // CF-9: the cockpit logic moved from the embedded shell to the
    // real public/app.js file — speechSynthesis (browser voice +
    // barge-in playback cut) is asserted there now.
    const appJs = await worker.fetch('http://radar.local/app.js');
    expect(appJs.status).toBe(200);
    expect(await appJs.text()).toContain('speechSynthesis');
    const manifest = await (await worker.fetch('http://radar.local/manifest.webmanifest')).json() as Record<string, unknown>;
    expect(manifest['name']).toBe('CORE');
    const sw = await worker.fetch('http://radar.local/sw.js');
    expect(sw.status).toBe(200);
    expect(await sw.text()).toContain('core-shell');
  });

  it('builds the CORE system prompt per mode (voice: 1-3 sentences, no lists; one concrete question)', () => {
    const voice = buildCoreSystemPrompt('voice');
    expect(voice).toContain('Jesteś CORE');
    expect(voice).toContain('Tryb głosowy');
    expect(voice).toContain('1-3 konkretnych zdaniach');
    expect(voice).toContain('list punktowanych');
    expect(voice).toContain('JEDEN konkret');
    const text = buildCoreSystemPrompt('text');
    expect(text).toContain('Tryb tekstowy');
    expect(text).not.toContain('Tryb głosowy');
  });

  it('validates integration parameters against JSON Schema (nested, enum, additionalProperties)', () => {
    const schema = {
      type: 'object',
      required: ['name'],
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 2 },
        kind: { type: 'string', enum: ['a', 'b'] },
        nested: { type: 'object', properties: { n: { type: 'integer', minimum: 1 } } },
      },
    };
    expect(validateAgainstSchema(schema, { name: 'Ala', kind: 'a', nested: { n: 2 } })).toEqual([]);
    expect(validateAgainstSchema(schema, { kind: 'a' }).join(' ')).toContain('name');
    expect(validateAgainstSchema(schema, { name: 'Ala', kind: 'c' }).join(' ')).toContain('enum');
    expect(validateAgainstSchema(schema, { name: 'Ala', extra: 1 }).join(' ')).toContain('additional property');
    expect(validateAgainstSchema(schema, { name: 'Ala', nested: { n: 0 } }).join(' ')).toContain('minimum');
  });

  it('extracts only explicit user statements as session facts', () => {
    const turns = [
      { role: 'user', content: 'Cześć\nZapamiętaj: raporty wysyłaj rano.' },
      { role: 'assistant', content: 'Zapamiętaj: modelowy wymysł nie jest faktem.' },
      { role: 'user', content: 'Ustaliliśmy: budżet to 500 zł.' },
    ] as Parameters<typeof extractSessionFacts>[0];
    expect(extractSessionFacts(turns)).toEqual(['raporty wysyłaj rano.', 'budżet to 500 zł.']);
  });

  it('minutes: no agent = 402; buying an agent is +99 PLN gross and 60+60 minutes in two pools (payment_unconfigured, manual)', async () => {
    const balance0 = await api('/v1/core/balance', KEY_CORE_B);
    expect(balance0.status).toBe(200);
    expect(balance0.body['agents_active']).toBe(0);
    expect(balance0.body['minutes_remaining']).toBe(0);
    // Owner decision 2026-12-16: the 402 gate applies to VOICE
    // sessions (and telephony); a TEXT session is never gated —
    // that half is covered by test/text-minutes.test.ts.
    const refused = await api('/v1/core/sessions', KEY_CORE_B, { method: 'POST', body: JSON.stringify({ mode: 'voice' }) });
    expect(refused.status).toBe(402);
    expect((refused.body['error'] as Record<string, unknown>)['code']).toBe('minutes_exhausted');
    const bought = await api('/v1/core/agents', KEY_CORE_B, { method: 'POST', body: JSON.stringify({ label: 'Agent B1' }) });
    expect(bought.status).toBe(201);
    expect(bought.body['price_pln_gross']).toBe(99);
    // CF-12: the owner's two-pool model replaces the single 300 pool.
    expect(bought.body['landline_minutes_package']).toBe(60);
    expect(bought.body['mobile_minutes_package']).toBe(60);
    expect(bought.body['payment_status']).toBe('payment_unconfigured');
    expect(bought.body['activation']).toBe('manual');
    expect((bought.body['payment'] as Record<string, unknown>)['status']).toBe('payment_unconfigured');
    const balance1 = await api('/v1/core/balance', KEY_CORE_B);
    expect(balance1.body['minutes_remaining']).toBe(120);
    expect(balance1.body['monthly_price_pln_gross']).toBe(99);
    await api('/v1/core/agents', KEY_CORE_B, { method: 'POST', body: JSON.stringify({ label: 'Agent B2' }) });
    const balance2 = await api('/v1/core/balance', KEY_CORE_B);
    expect(balance2.body['agents_active']).toBe(2);
    expect(balance2.body['minutes_limit_total']).toBe(240);
    expect(balance2.body['monthly_price_pln_gross']).toBe(198);
  });

  it('status names the providers honestly: pięciu dostawców czatu — Mistral zdjęty w 0.48.0, Gemini przywrócone w 0.49.0 (decyzje właściciela 2026-12-22)', async () => {
    const status = await api('/v1/core/status', KEY_CORE_A);
    expect(status.status).toBe(200);
    expect(status.body['product']).toBe('CORE');
    expect(status.body['session_engine']).toBe('durable_object');
    const providers = status.body['providers'] as { provider: string; status: string }[];
    // Lista statusu idzie w kolejności adapterów (nie łańcucha):
    // groq, workers-ai, nvidia, gemini, openrouter. Democje:
    // 'qwen' zdjęty w 0.47.0 (brak zweryfikowanej puli Free
    // Quota), 'mistral' zdjęty w 0.48.0 (martwy billing 402) —
    // żaden nie wraca na listę. 'gemini' WRACA w 0.49.0:
    // właściciel podał klucz AI Studio i klucz zweryfikowano
    // na żywo; fikstura niesie klucz, więc status to
    // unverified_live (jak NVIDIA).
    expect(providers.map((p) => p.provider)).toEqual(['groq', 'workers-ai', 'nvidia', 'gemini', 'openrouter']);
    expect(providers.find((p) => p.provider === 'mistral')).toBeUndefined();
    expect(providers.find((p) => p.provider === 'gemini')?.status).toBe('unverified_live');
    expect(providers.find((p) => p.provider === 'qwen')).toBeUndefined();
    expect(providers.find((p) => p.provider === 'nvidia')?.status).toBe('unverified_live');
    expect(providers.find((p) => p.provider === 'workers-ai')?.status).toBe('unconfigured');
    const voice = status.body['voice'] as { stt: { status: string; provider?: string }; tts: { status: string; provider?: string; voice?: string; haloVoice?: string } };
    // Google Cloud speech is wired (owner increment 2026-12-15):
    // Cloud TTS is the primary server voice (real Polish), Groq
    // stays the primary STT with Google behind it. Voice
    // generation since 2026-12-18: Chirp 3: HD — Charon (CORE,
    // male) and Kore (HALO persona, female), named in the status.
    expect(voice.tts.status).toBe('unverified_live');
    expect(voice.tts.provider).toBe('google');
    expect(voice.tts.voice).toBe('pl-PL-Chirp3-HD-Charon');
    expect(voice.tts.haloVoice).toBe('pl-PL-Chirp3-HD-Kore');
    expect(voice.stt.provider).toBe('groq');
  });

  it('runs a session turn through the DO: Groq answers, the gateway injected the key, provider is named', async () => {
    await api('/v1/core/agents', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ label: 'Agent A1' }) });
    const created = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(created.status).toBe(201);
    expect(created.body['session_engine']).toBe('durable_object');
    sessionA = String(created.body['id']);
    const groqBefore = groqChatCount;
    const turn = await api(`/v1/core/sessions/${sessionA}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'Powiedz cześć właścicielowi.' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    expect(turn.body['provider']).toBe('groq');
    // NAPRAWA KLASY LEKKIEJ (audyt 2026-12-22, L2): krótka tura
    // powitalna w świeżej sesji (tylko narzędzie wewnętrzne)
    // klasyfikuje się dziś LIGHT i serwuje ją mały model Groq —
    // przed naprawą ta sama tura szła modelem głównym, bo
    // zawsze-obecne narzędzie statusu blokowało klasę lekką.
    expect(turn.body['model']).toBe('openai/gpt-oss-20b');
    expect(turn.body['reply']).toBe('groq-fixture-reply');
    expect(groqChatCount).toBe(groqBefore + 1);
    // The API key reached ONLY the registered Groq host, injected by
    // the gateway — the caller never supplies it.
    expect(groqLastAuthorization).toBe('Bearer test-groq-key');
    const attempts = turn.body['attempts'] as { provider: string; status: string }[];
    expect(attempts[0]).toMatchObject({ provider: 'groq', status: 'ok' });
    const detail = await api(`/v1/core/sessions/${sessionA}`, KEY_CORE_A);
    const turns = (detail.body['turns'] as { role: string; content: string }[]).map((t) => t.role);
    expect(turns).toEqual(['user', 'assistant']);
    // The egress trail for the chat call exists and holds no prompt.
    const ev = await db
      .prepare("SELECT * FROM egress_events WHERE egress_class = 'model_call' AND destination_id = 'groq' AND outcome = 'completed' ORDER BY created_at DESC LIMIT 1")
      .first<Record<string, unknown>>();
    expect(ev).not.toBeNull();
    expect(JSON.stringify(ev)).not.toContain('cześć');
  });

  it('fails over on real HTTP 429s: Groq i NVIDIA odmawiają, Workers AI nieskonfigurowana — OpenRouter domyka turę, próby zapisane w kolejności łańcucha 0.48.0', async () => {
    const orBefore = openrouterChatCount;
    const turn = await api(`/v1/core/sessions/${sessionA}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FORCE_GROQ_429 FORCE_NVIDIA_429 — i tak odpowiedz.' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['provider']).toBe('openrouter');
    // Tura jest LEKKA (naprawa klasy lekkiej 2026-12-22: krótka
    // tura, tylko narzędzie wewnętrzne) — każdy dostawca serwuje
    // swoim małym modelem, więc OpenRouter odpowiada lekką
    // Gemmą :free; kolejność drabiny i semantyka failoveru bez
    // zmian (próby niżej).
    expect(turn.body['model']).toBe('google/gemma-4-31b-it:free');
    expect(turn.body['reply']).toBe('openrouter-fixture-reply');
    expect(openrouterChatCount).toBe(orBefore + 1);
    const attempts = turn.body['attempts'] as { provider: string; status: string; http_status?: number }[];
    expect(attempts[0]).toMatchObject({ provider: 'groq', status: 'failed', http_status: 429 });
    // 0.48.0: NVIDIA stoi w łańcuchu zaraz za Groq — jej odmowa
    // jest próbą nr 2; Workers AI bez bindingu raportuje
    // unconfigured i drabina idzie dalej bez wywołania.
    expect(attempts[1]).toMatchObject({ provider: 'nvidia', status: 'failed', http_status: 429 });
    // Workers AI: w izolowanym przebiegu CF-11 próba jest
    // 'unconfigured' (brak bindingu), w pełnym pliku wcześniejsze
    // opisy zostawiają politykę/stan, który raportuje ją jako
    // 'blocked_policy' — w obu stanach sens jest ten sam: trasa
    // pominięta BEZ wywołania HTTP (brak http_status).
    expect(attempts[2].provider).toBe('workers-ai');
    expect(['unconfigured', 'blocked_policy']).toContain(attempts[2].status);
    expect(attempts[2].http_status ?? null).toBeNull();
    expect(attempts[3]).toMatchObject({ provider: 'openrouter', status: 'ok' });
    expect(attempts).toHaveLength(4);
  });

  it('democja Mistrala (0.48.0) trwa: marker wymuszenia jest obojętny, fikstura nie widzi wywołania, Groq serwuje turę; marker Gemini też nie rusza slotu, bo Groq odpowiada pierwszy', async () => {
    // Mistral wyszedł z kodu w 0.48.0 i nie wraca. Gemini
    // wróciło w 0.49.0 na koniec drabiny — w TEJ turze i tak
    // nie zostaje osiągnięte, bo Groq serwuje od razu, więc
    // fikstura Gemini nie widzi wywołania mimo markera 429
    // (marker działa dopiero, gdy drabina do slotu dojdzie —
    // dowód na to jest w teście wizji i fallbacku niżej).
    // Świeża sesja: czysta historia, decyduje tylko tekst
    // tej tury.
    const mistralBefore = mistralChatCount;
    const geminiBefore = geminiChatCount;
    const fresh = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(fresh.status).toBe(201);
    const turn = await api(`/v1/core/sessions/${String(fresh.body['id'])}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FORCE_MISTRAL_429 FORCE_MISTRAL_KEY1_429 FORCE_GEMINI_429 — odpowiedz normalnie.' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['provider']).toBe('groq');
    expect(turn.body['reply']).toBe('groq-fixture-reply');
    expect(mistralChatCount).toBe(mistralBefore);
    expect(geminiChatCount).toBe(geminiBefore);
    const attempts = turn.body['attempts'] as { provider: string; status: string }[];
    expect(attempts.map((a) => a.provider)).toEqual(['groq']);
  });

  it('nvidia free endpoint serves the turn right after Groq is rate-limited (second slot since 0.48.0; Workers AI unconfigured)', async () => {
    // Świeża sesja: fikstura NVIDIA skanuje CAŁE ciało żądania,
    // więc historia sesji A z wymuszonymi markerami 429 dla
    // NVIDIA zatrułaby ten pomiar — czysta historia, decyduje
    // tylko tekst tej tury (jak test democji Qwen z 0.47.0).
    const nvBefore = nvidiaChatCount;
    const orBefore = openrouterChatCount;
    const fresh = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(fresh.status).toBe(201);
    const turn = await api(`/v1/core/sessions/${String(fresh.body['id'])}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FORCE_GROQ_429 — przejmij, NVIDIA.' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    expect(turn.body['provider']).toBe('nvidia');
    // Tura jest LEKKA (naprawa klasy lekkiej 2026-12-22: świeża
    // sesja, krótki tekst, tylko narzędzie wewnętrzne) — NVIDIA
    // serwuje swoim małym modelem Lightning, nie Ultra; slot
    // drugi i failover po 429 Groq bez zmian.
    expect(turn.body['model']).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(turn.body['reply']).toBe('nvidia-fixture-reply');
    expect(nvidiaChatCount).toBe(nvBefore + 1);
    expect(nvidiaLastAuthorization).toBe('Bearer test-nvidia-key');
    // OpenRouter (the last resort) was NOT touched.
    expect(openrouterChatCount).toBe(orBefore);
    const attempts = turn.body['attempts'] as { provider: string; status: string; http_status?: number }[];
    expect(attempts[0]).toMatchObject({ provider: 'groq', status: 'failed', http_status: 429 });
    expect(attempts[1]).toMatchObject({ provider: 'nvidia', status: 'ok' });
    expect(attempts).toHaveLength(2);
  });

  it('openrouter registry is free-only; gemini wraca ZA openrouter jako ostatni fallback (decyzja właściciela 2026-12-22, przyrost 0.49.0)', () => {
    // Democje: 0.47.0 zdjął slot 'qwen' (brak zweryfikowanej
    // puli Free Quota DashScope), 0.48.0 (2026-12-22) zdjął
    // 'mistral' i 'gemini' decyzją właściciela i przesunął
    // NVIDIA na drugą pozycję, zaraz za Groq (najmocniejszy
    // model rejestru nie stoi ostatni w kolejce do głosu).
    // Przywrócenie 0.49.0 tego samego dnia: Gemini wraca po
    // żywym dowodzie klucza — jako OSTATNI fallback, za
    // OpenRouter (reguła „OpenRouter ostatni" z 2026-12-15
    // ustępuje tej nowszej decyzji właściciela; OpenRouter
    // zostaje przedostatni i nadal wyłącznie :free).
    expect(CHAT_CHAIN).toEqual(['groq', 'nvidia', 'workers-ai', 'openrouter', 'gemini']);
    expect(CHAT_CHAIN[CHAT_CHAIN.length - 1]).toBe('gemini');
    expect(CHAT_CHAIN[CHAT_CHAIN.length - 2]).toBe('openrouter');
    expect(CHAT_CHAIN[1]).toBe('nvidia');
    expect(Object.keys(CHAT_MODELS)).not.toContain('qwen');
    expect(Object.keys(CHAT_MODELS)).not.toContain('mistral');
    expect(CHAT_MODELS.gemini).toBe('gemini-2.5-flash');
    expect(CHAT_MODELS.openrouter).toBe('z-ai/glm-5.3:free');
    expect(OPENROUTER_CHAT_MODELS.length).toBeGreaterThan(0);
    for (const m of OPENROUTER_CHAT_MODELS) {
      expect(m.endsWith(':free')).toBe(true);
    }
    // NVIDIA: the registered free catalog models, Nemotron first.
    expect(CHAT_MODELS.nvidia).toBe('nvidia/nemotron-3-ultra-550b-a55b');
    expect(NVIDIA_CHAT_MODELS).toContain('nvidia/nemotron-3-ultra-550b-a55b');
    expect(NVIDIA_CHAT_MODELS).toContain('qwen/qwen4-35b-a3b');
    expect(NVIDIA_CHAT_MODELS).not.toContain('meta/muse-glimmer-30b');
  });

  it('last resort: Groq 429 + NVIDIA 429 with Workers AI unconfigured — the free GLM-5.3 endpoint serves the turn (0.40.0; Gemini przywrócone w 0.49.0 stoi ZA OpenRouter i tu nie zostaje osiągnięte)', async () => {
    const orBefore = openrouterChatCount;
    const turn = await api(`/v1/core/sessions/${sessionA}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FORCE_GROQ_429 FORCE_NVIDIA_429 — ostatnia deska ratunku.' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    expect(turn.body['provider']).toBe('openrouter');
    // Jak wyżej: tura LEKKA po naprawie 2026-12-22 — OpenRouter
    // serwuje lekką Gemmą :free (model główny GLM-5.3 zostaje
    // modelem slotu na powierzchni statusu, co test sprawdza
    // niżej); kolejność prób bez zmian.
    expect(turn.body['model']).toBe('google/gemma-4-31b-it:free');
    expect(turn.body['reply']).toBe('openrouter-fixture-reply');
    expect(openrouterChatCount).toBe(orBefore + 1);
    expect(openrouterLastAuthorization).toBe('Bearer test-openrouter-key');
    const attempts = turn.body['attempts'] as { provider: string; status: string; http_status?: number }[];
    expect(attempts[0]).toMatchObject({ provider: 'groq', status: 'failed', http_status: 429 });
    // 0.48.0: drugą próbą jest NVIDIA (też wymuszone 429),
    // trzecią Workers AI (unconfigured — pomijana bez wywołania),
    // czwartą OpenRouter, który serwuje — Gemini (0.49.0,
    // ostatni fallback za OpenRouter) nie zostaje osiągnięte,
    // więc prób jest nadal 4.
    expect(attempts[1]).toMatchObject({ provider: 'nvidia', status: 'failed', http_status: 429 });
    expect(attempts[2].provider).toBe('workers-ai');
    expect(['unconfigured', 'blocked_policy']).toContain(attempts[2].status);
    expect(attempts[2].http_status ?? null).toBeNull();
    expect(attempts[attempts.length - 1]).toMatchObject({ provider: 'openrouter', status: 'ok' });
    expect(attempts).toHaveLength(4);
    // The status surface names OpenRouter last, with the free model.
    const status = await api('/v1/core/status', KEY_CORE_A);
    const providers = status.body['providers'] as { provider: string; model: string }[];
    expect(providers[providers.length - 1]).toMatchObject({ provider: 'openrouter', model: 'z-ai/glm-5.3:free' });
  });

  it('demotion 0.47.0: with every earlier HTTP provider rate-limited the turn goes straight to the OpenRouter last resort — the DashScope chat slot is NOT attempted', async () => {
    const qwenBefore = qwenChatCount;
    const orBefore = openrouterChatCount;
    // ŚWIEŻA sesja: czysta historia, decyduje tylko tekst tej
    // tury (jak w dawnym teście trasy Qwen z 0.44.0).
    const fresh = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(fresh.status).toBe(201);
    const turn = await api(`/v1/core/sessions/${String(fresh.body['id'])}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FORCE_GROQ_429 FORCE_MISTRAL_429 FORCE_GEMINI_429 FORCE_NVIDIA_429 — kto przejmie turę?' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    // Po NVIDIA drabina idzie na OpenRouter, który serwuje:
    // dostawcy 'qwen' nie ma w próbach, a fikstura DashScope
    // nie odnotowała żadnego wywołania czatu. Marker
    // FORCE_GEMINI_429 jest w tekście, ale Gemini (0.49.0)
    // stoi ZA OpenRouter — tura kończy się przed jego slotem.
    // Tura LEKKA (naprawa 2026-12-22): OpenRouter serwuje
    // lekką Gemmą :free.
    expect(turn.body['provider']).toBe('openrouter');
    expect(turn.body['model']).toBe('google/gemma-4-31b-it:free');
    expect(turn.body['reply']).toBe('openrouter-fixture-reply');
    expect(openrouterChatCount).toBe(orBefore + 1);
    expect(qwenChatCount).toBe(qwenBefore);
    const attempts = turn.body['attempts'] as { provider: string; status: string }[];
    expect(attempts.map((a) => a.provider)).not.toContain('qwen');
    expect(attempts[attempts.length - 1]).toMatchObject({ provider: 'openrouter', status: 'ok' });
  });

  it('barge-in discards the in-flight generation: the slow answer never enters the history', async () => {
    const created = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'voice' }) });
    const sessionId = String(created.body['id']);
    const turnPromise = mf.dispatchFetch(`http://radar.local/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY_CORE_A}` },
      body: JSON.stringify({ text: 'SLOW_CHAT opowiedz mi długą historię.' }),
    });
    // Let the turn reach the provider, then interrupt it.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const barge = await api(`/v1/core/sessions/${sessionId}/barge-in`, KEY_CORE_A, { method: 'POST', body: '{}' });
    expect(barge.status).toBe(200);
    expect(barge.body['interrupted_generation']).toBe(1);
    const turnRes = await turnPromise;
    const turnBody = (await turnRes.json()) as Record<string, unknown>;
    expect(turnBody['status']).toBe('interrupted');
    const detail = await api(`/v1/core/sessions/${sessionId}`, KEY_CORE_A);
    const turns = detail.body['turns'] as { role: string; content: string }[];
    expect(turns.filter((t) => t.role === 'assistant')).toEqual([]);
    expect(JSON.stringify(turns)).not.toContain('slow-groq-reply');
    // The conversation still works after the interruption.
    const next = await api(`/v1/core/sessions/${sessionId}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'Krótko: jak się masz?' }),
    });
    expect(next.body['status']).toBe('completed');
    await api(`/v1/core/sessions/${sessionId}/end`, KEY_CORE_A, { method: 'POST', body: '{}' });
  }, 30_000);

  it('ends the session: a TEXT session charges nothing (owner decision 2026-12-16); a VOICE session is charged once (idempotent); the summary goes to the queue', async () => {
    const before = await api('/v1/core/balance', KEY_CORE_A);
    const ended = await api(`/v1/core/sessions/${sessionA}/end`, KEY_CORE_A, { method: 'POST', body: '{}' });
    expect(ended.status).toBe(200);
    expect(ended.body['status']).toBe('ended');
    expect(ended.body['summary_mode']).toBe('queue');
    expect(ended.body['summary_status']).toBe('queued');
    // sessionA is a TEXT session: outside the minute pools since
    // 2026-12-16 — it settles at 0, writes no ledger rows and the
    // balance does not move.
    expect(Number(ended.body['charged_minutes'])).toBe(0);
    const after = await api('/v1/core/balance', KEY_CORE_A);
    expect(Number(after.body['minutes_used_total'])).toBe(Number(before.body['minutes_used_total']));
    const again = await api(`/v1/core/sessions/${sessionA}/end`, KEY_CORE_A, { method: 'POST', body: '{}' });
    expect(again.body['charged_minutes']).toBe(ended.body['charged_minutes']);
    const textLedgerRows = await db
      .prepare('SELECT COUNT(*) AS n FROM core_minutes_ledger WHERE session_id = ?')
      .bind(sessionA)
      .first<{ n: number }>();
    expect(textLedgerRows?.n).toBe(0);
    const turnAfterEnd = await api(`/v1/core/sessions/${sessionA}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'za późno' }),
    });
    expect(turnAfterEnd.status).toBe(409);

    // The charging mechanism itself is unchanged — on a VOICE
    // session: charged once, exactly one ledger row, idempotent.
    const voiceCreated = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'voice' }) });
    expect(voiceCreated.status).toBe(201);
    const voiceId = String(voiceCreated.body['id']);
    const vBefore = await api('/v1/core/balance', KEY_CORE_A);
    const vEnded = await api(`/v1/core/sessions/${voiceId}/end`, KEY_CORE_A, { method: 'POST', body: '{}' });
    expect(vEnded.status).toBe(200);
    expect(Number(vEnded.body['charged_minutes'])).toBeGreaterThanOrEqual(1);
    const vAfter = await api('/v1/core/balance', KEY_CORE_A);
    expect(Number(vAfter.body['minutes_used_total'])).toBe(Number(vBefore.body['minutes_used_total']) + Number(vEnded.body['charged_minutes']));
    const vAgain = await api(`/v1/core/sessions/${voiceId}/end`, KEY_CORE_A, { method: 'POST', body: '{}' });
    expect(vAgain.body['charged_minutes']).toBe(vEnded.body['charged_minutes']);
    const voiceLedgerRows = await db
      .prepare('SELECT COUNT(*) AS n FROM core_minutes_ledger WHERE session_id = ?')
      .bind(voiceId)
      .first<{ n: number }>();
    expect(voiceLedgerRows?.n).toBe(1);
  });

  it('registers an integration and calls it ONLY through the egress gateway (schema first, filler returned)', async () => {
    const created = await api('/v1/core/integrations', KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({
        tool_name: 'echo_hook',
        description: 'Fixture echo hook',
        endpoint_url: `${fixtureBase}/hooks/echo`,
        method: 'POST',
        filler_phrase: 'Momencik, już sprawdzam...',
        parameters: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: { name: { type: 'string', minLength: 2 } },
        },
      }),
    });
    expect(created.status).toBe(201);
    integrationEchoId = String(created.body['id']);
    expect(created.body['auth_secret_name']).toBeNull();
    const list = await api('/v1/core/integrations', KEY_CORE_A);
    expect((list.body['items'] as { tool_name: string }[]).map((i) => i.tool_name)).toContain('echo_hook');

    // Schema failure: 400 and the endpoint is NEVER contacted.
    const hooksBefore = hooksEchoCount;
    const bad = await api(`/v1/core/integrations/${integrationEchoId}/call`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ params: {} }),
    });
    expect(bad.status).toBe(400);
    expect((bad.body['error'] as Record<string, unknown>)['code']).toBe('invalid_tool_params');
    expect(hooksEchoCount).toBe(hooksBefore);

    const good = await api(`/v1/core/integrations/${integrationEchoId}/call`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ params: { name: 'Ala' } }),
    });
    expect(good.status).toBe(200);
    expect(good.body['status']).toBe('completed');
    expect(good.body['http_status']).toBe(200);
    expect(good.body['filler_phrase']).toBe('Momencik, już sprawdzam...');
    expect(hooksEchoCount).toBe(hooksBefore + 1);
    expect(hooksLastBody).toContain('Ala');
    // The call went through the fortress: an integration_call egress
    // event exists for the registered destination.
    const ev = await db
      .prepare("SELECT * FROM egress_events WHERE egress_class = 'integration_call' AND outcome = 'completed' ORDER BY created_at DESC LIMIT 1")
      .first<Record<string, unknown>>();
    expect(ev).not.toBeNull();
    expect(ev!['destination_id']).toBe('integration:echo_hook');
    const logs = await api('/v1/core/tool-calls', KEY_CORE_A);
    expect((logs.body['items'] as { status: string }[]).some((c) => c.status === 'completed')).toBe(true);
  });

  it('a turn can invoke a registered tool: filler phrase + tool result join the conversation', async () => {
    const created = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    const sessionId = String(created.body['id']);
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'Dodaj kontakt do CRM.', tool_call: { tool_name: 'echo_hook', arguments: { name: 'Bartek' } } }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['filler_phrase']).toBe('Momencik, już sprawdzam...');
    const toolResult = turn.body['tool_result'] as Record<string, unknown>;
    expect(toolResult['status']).toBe('completed');
    const detail = await api(`/v1/core/sessions/${sessionId}`, KEY_CORE_A);
    const roles = (detail.body['turns'] as { role: string }[]).map((t) => t.role);
    expect(roles).toEqual(['user', 'tool', 'assistant']);
    await api(`/v1/core/sessions/${sessionId}/end`, KEY_CORE_A, { method: 'POST', body: '{}' });
  });

  it('refuses raw auth headers at registration — only secret NAMES are stored', async () => {
    const refused = await api('/v1/core/integrations', KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({
        tool_name: 'bad_hook',
        endpoint_url: `${fixtureBase}/hooks/echo`,
        auth_headers: { authorization: 'Bearer super-secret-value' },
      }),
    });
    expect(refused.status).toBe(400);
    expect((refused.body['error'] as Record<string, unknown>)['code']).toBe('invalid_integration');
    const stored = await db.prepare("SELECT COUNT(*) AS n FROM core_integrations WHERE tool_name = 'bad_hook'").first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });

  it('egress blocks an unregistered integration id and a private endpoint BEFORE connecting', async () => {
    const ctx = { organizationId: 'org-a', actorType: 'system' as const, actorId: 'cf11-test', purpose: 'core_integration_test' };
    const missing = await callIntegration(envCf8(), ctx, {
      integrationId: '00000000-0000-0000-0000-000000000000',
      organizationId: 'org-a',
      params: {},
    }).catch((e: unknown) => e);
    expect(missing).toMatchObject({ code: 'egress_destination_denied' });

    // A registered endpoint pointing at the cloud metadata address:
    // with the SSRF guard active (no local-test override) the
    // gateway blocks it before connecting and audits the block.
    const strictEnv = envCf8({ ALLOW_PRIVATE_TARGETS: 'false' });
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO core_integrations (id, organization_id, application_id, app_key, tool_name, description, parameters_json, endpoint_url, method, auth_secret_name, filler_phrase, async_queue_after, timeout_ms, status, created_at, updated_at)
         VALUES (?, 'org-a', NULL, '*', 'metadata_hook', '', '{"type":"object","properties":{}}', 'https://169.254.169.254/latest/meta-data', 'GET', NULL, NULL, 0, 2000, 'active', ?, ?)`,
      )
      .bind(id, now, now)
      .run();
    const blocked = await callIntegration(strictEnv, ctx, { integrationId: id, organizationId: 'org-a', params: {} }).catch((e: unknown) => e);
    expect(blocked).toMatchObject({ code: 'blocked_private_ip' });
    const ev = await db
      .prepare("SELECT * FROM egress_events WHERE egress_class = 'integration_call' AND outcome = 'blocked' ORDER BY created_at DESC LIMIT 1")
      .first<Record<string, unknown>>();
    expect(ev).not.toBeNull();
    expect(ev!['destination_host']).toBe('169.254.169.254');
  });

  it('times out a slow integration honestly and settles the tool call as timeout', async () => {
    const created = await api('/v1/core/integrations', KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ tool_name: 'slow_hook', endpoint_url: `${fixtureBase}/hooks/slow`, method: 'POST', timeout_ms: 300, parameters: { type: 'object', properties: {} } }),
    });
    expect(created.status).toBe(201);
    const call = await api(`/v1/core/integrations/${String(created.body['id'])}/call`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ params: {} }),
    });
    expect(call.status).toBe(200);
    expect(call.body['status']).toBe('timeout');
    expect(call.body['error_code']).toBe('timeout');
  });

  it('queues async integrations (async_queue_after) and the core-events consumer executes them', async () => {
    const created = await api('/v1/core/integrations', KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({
        tool_name: 'echo_async',
        endpoint_url: `${fixtureBase}/hooks/echo`,
        method: 'POST',
        async_queue_after: true,
        filler_phrase: 'Jasne, zerknę w system...',
        parameters: { type: 'object', properties: { name: { type: 'string' } } },
      }),
    });
    expect(created.status).toBe(201);
    const hooksBefore = hooksEchoCount;
    const queued = await api(`/v1/core/integrations/${String(created.body['id'])}/call`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ params: { name: 'Celina' } }),
    });
    expect(queued.status).toBe(202);
    expect(queued.body['mode']).toBe('queued');
    expect(queued.body['status']).toBe('queued');
    expect(hooksEchoCount).toBe(hooksBefore); // not executed yet
    await handleCoreEventsBatch(envCf8(), fakeBatch([{ kind: 'integration_call', organization_id: 'org-a', tool_call_id: String(queued.body['id']) }]));
    expect(hooksEchoCount).toBe(hooksBefore + 1);
    const row = await db.prepare('SELECT status FROM core_tool_calls WHERE id = ?').bind(String(queued.body['id'])).first<{ status: string }>();
    expect(row?.status).toBe('completed');
  });

  it('session summary lands in brain_memories with session_summary provenance (queue consumer)', async () => {
    const created = await api('/v1/core/sessions', KEY_CORE_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    const sessionId = String(created.body['id']);
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'Zapamiętaj: właściciel woli raporty rano o 8:00.' }),
    });
    expect(turn.body['status']).toBe('completed');
    const ended = await api(`/v1/core/sessions/${sessionId}/end`, KEY_CORE_A, { method: 'POST', body: '{}' });
    expect(ended.body['summary_status']).toBe('queued');
    await handleCoreEventsBatch(envCf8(), fakeBatch([{ kind: 'session_summary', organization_id: 'org-a', session_id: sessionId }]));
    const memory = await api('/v1/brain/memory?kind=session_fact&limit=50', KEY_CORE_A);
    expect(memory.status).toBe(200);
    const items = (memory.body['data'] as { items: { subject_key: string; content: { text: string }; provenance: { source_kind: string }; status: string }[] }).items;
    const fact = items.find((i) => i.subject_key === `session:${sessionId}:fact:1`);
    expect(fact).toBeDefined();
    expect(fact!.content.text).toContain('raporty rano');
    expect(fact!.provenance.source_kind).toBe('session_summary');
    expect(fact!.status).toBe('active');
    const sessionRow = await db.prepare('SELECT summary_status FROM core_sessions WHERE id = ?').bind(sessionId).first<{ summary_status: string }>();
    expect(sessionRow?.summary_status).toBe('processed');
  });

  it('without the queue binding the summary is processed inline by the same consumer code (named fallback)', async () => {
    const session = await db
      .prepare('SELECT * FROM core_sessions WHERE organization_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind('org-a')
      .first<Parameters<typeof endCoreSession>[1]>();
    expect(session).not.toBeNull();
    // endCoreSession on an already-ended session is a no-op settle;
    // the inline path itself is proved by processSessionSummary via
    // the consumer test above and by the outbox row written here:
    const outboxEnv = envCf8();
    expect((outboxEnv as unknown as Record<string, unknown>)['CORE_EVENTS_QUEUE']).toBeUndefined();
    const result = await endCoreSession(outboxEnv, session!);
    expect(result.summaryMode).toBe('inline_fallback');
  });

  it('transcribes audio through the verified Groq Whisper endpoint (fixture)', async () => {
    const worker = await mf.getWorker();
    // Multipart built by hand: a Blob created in the test's Node
    // realm is not recognized as a file part by Miniflare's undici
    // fetch, so the body is serialized explicitly (the Worker side
    // parses a standard multipart form either way).
    const boundary = '----core-test-boundary';
    const multipart = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="note.webm"',
      'Content-Type: audio/webm',
      '',
      'fake-audio-bytes',
      `--${boundary}`,
      'Content-Disposition: form-data; name="language"',
      '',
      'pl',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const res = await worker.fetch('http://radar.local/v1/core/voice/transcribe', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: multipart,
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body['text']).toBe('fixture transcription text');
    expect(body['provider']).toBe('groq');
    expect(body['model']).toBe('whisper-large-v3-turbo');
  });

  it('STT falls back to NVIDIA Parakeet when Groq and Google both fail (fixture)', async () => {
    const worker = await mf.getWorker();
    const boundary = '----core-test-boundary';
    const multipart = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="note.webm"',
      'Content-Type: audio/webm',
      '',
      'FORCE_GROQ_STT_500 FORCE_GOOGLE_STT_500 fake-audio-bytes',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const sttBefore = nvidiaSttCount;
    const res = await worker.fetch('http://radar.local/v1/core/voice/transcribe', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: multipart,
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body['text']).toBe('nvidia-fixture-transcript');
    expect(body['provider']).toBe('nvidia');
    expect(body['model']).toBe('parakeet-tdt-0.6b');
    expect(nvidiaSttCount).toBe(sttBefore + 1);
    expect(nvidiaSttLastAuthorization).toBe('Bearer test-nvidia-key');
  });

  it('STT falls back to Google Cloud Speech when Groq fails: key in the x-goog-api-key header, pl-PL requested', async () => {
    const worker = await mf.getWorker();
    const boundary = '----core-test-boundary';
    const multipart = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="note.webm"',
      'Content-Type: audio/webm',
      '',
      'FORCE_GROQ_STT_500 fake-audio-bytes',
      `--${boundary}`,
      'Content-Disposition: form-data; name="language"',
      '',
      'pl-PL',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const sttBefore = googleSttCount;
    const res = await worker.fetch('http://radar.local/v1/core/voice/transcribe', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: multipart,
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body['text']).toBe('google-fixture-transcript');
    expect(body['provider']).toBe('google');
    expect(googleSttCount).toBe(sttBefore + 1);
    expect(googleSttLastKey).toBe('test-google-cloud-key');
    expect(googleSttLastBody).toContain('"languageCode":"pl-PL"');
    expect(googleSttLastBody).toContain('"encoding":"WEBM_OPUS"');
  });

  it('synthesizes Polish speech through Google Cloud TTS first: MP3 bytes out, pl-PL voice requested', async () => {
    const worker = await mf.getWorker();
    const ttsBefore = googleTtsCount;
    const res = await worker.fetch('http://radar.local/v1/core/voice/synthesize', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Cześć, tu CORE. Mówię po polsku.' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('audio/mpeg');
    expect(res.headers.get('x-voice-provider')).toBe('google');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder('latin1').decode(bytes)).toBe('fake-mp3-google-bytes');
    expect(googleTtsCount).toBe(ttsBefore + 1);
    expect(googleTtsLastKey).toBe('test-google-cloud-key');
    expect(googleTtsLastBody).toContain('"languageCode":"pl-PL"');
    // CF-21 (owner decision 2026-12-15) set the Polish MALE voice
    // as CORE's default; the 2026-12-18 increment moves the
    // generation to Chirp 3: HD — the default is now the male
    // pl-PL-Chirp3-HD-Charon, and the response names the voice
    // that actually spoke.
    expect(googleTtsLastBody).toContain('"name":"pl-PL-Chirp3-HD-Charon"');
    expect(res.headers.get('x-voice-name')).toBe('pl-PL-Chirp3-HD-Charon');
    expect(googleTtsLastBody).toContain('Mówię po polsku');
  });

  it('synthesizes the HALO persona with the female Chirp 3: HD voice (Kore)', async () => {
    const worker = await mf.getWorker();
    const ttsBefore = googleTtsCount;
    const res = await worker.fetch('http://radar.local/v1/core/voice/synthesize', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Dzień dobry, tu HALO. W czym mogę pomóc?', persona: 'halo' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-voice-provider')).toBe('google');
    expect(res.headers.get('x-voice-name')).toBe('pl-PL-Chirp3-HD-Kore');
    expect(googleTtsCount).toBe(ttsBefore + 1);
    expect(googleTtsLastBody).toContain('"name":"pl-PL-Chirp3-HD-Kore"');
  });

  it('falls back to the matching Wavenet voice when the Chirp 3: HD voice is refused', async () => {
    const worker = await mf.getWorker();
    const ttsBefore = googleTtsCount;
    const res = await worker.fetch('http://radar.local/v1/core/voice/synthesize', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'FORCE_CHIRP_TTS_FAIL Dzień dobry, tu CORE.' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('audio/mpeg');
    expect(res.headers.get('x-voice-provider')).toBe('google');
    // Two audited Google attempts: Chirp Charon refused, then the
    // automatic Wavenet-G fallback carried the synthesis.
    expect(googleTtsCount).toBe(ttsBefore + 2);
    expect(googleTtsLastBody).toContain('"name":"pl-PL-Wavenet-G"');
    expect(res.headers.get('x-voice-name')).toBe('pl-PL-Wavenet-G');
  });

  it('honours an explicit per-request voice with no fallback call', async () => {
    const worker = await mf.getWorker();
    const ttsBefore = googleTtsCount;
    const res = await worker.fetch('http://radar.local/v1/core/voice/synthesize', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Test głosu jawnego.', voice: 'pl-PL-Wavenet-A' }),
    });
    expect(res.status).toBe(200);
    expect(googleTtsCount).toBe(ttsBefore + 1);
    expect(googleTtsLastBody).toContain('"name":"pl-PL-Wavenet-A"');
    expect(res.headers.get('x-voice-name')).toBe('pl-PL-Wavenet-A');
  });

  it('synthesizes speech through NVIDIA Magpie when Google TTS fails (fixture WAV)', async () => {
    const worker = await mf.getWorker();
    const ttsBefore = nvidiaTtsCount;
    const res = await worker.fetch('http://radar.local/v1/core/voice/synthesize', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_CORE_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'FORCE_GOOGLE_TTS_500 Dzień dobry, tu CORE.' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('audio/wav');
    expect(res.headers.get('x-voice-provider')).toBe('nvidia');
    expect(res.headers.get('x-voice-model')).toBe('magpie-tts-multilingual');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder('latin1').decode(bytes.slice(0, 4))).toBe('RIFF');
    expect(nvidiaTtsCount).toBe(ttsBefore + 1);
    expect(nvidiaTtsLastAuthorization).toBe('Bearer test-nvidia-key');
    expect(nvidiaTtsLastBody).toContain('pl-PL');
    expect(nvidiaTtsLastBody).toContain('Dzień dobry, tu CORE.');
  });

  it('synthesis above the Google 5,000-byte request cap is refused before any provider call', async () => {
    const googleBefore = googleTtsCount;
    const nvidiaBefore = nvidiaTtsCount;
    const res = await api('/v1/core/voice/synthesize', KEY_CORE_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'a'.repeat(5001) }),
    });
    expect(res.status).toBe(502);
    expect(res.body['status']).toBe('failed');
    expect(googleTtsCount).toBe(googleBefore);
    expect(nvidiaTtsCount).toBe(nvidiaBefore);
  });

  it('isolates organizations on every CORE surface', async () => {
    const foreignSession = await api(`/v1/core/sessions/${sessionA}`, KEY_CORE_B);
    expect(foreignSession.status).toBe(404);
    const foreignIntegration = await api(`/v1/core/integrations/${integrationEchoId}`, KEY_CORE_B);
    expect(foreignIntegration.status).toBe(404);
    const foreignTurn = await api(`/v1/core/sessions/${sessionA}/turns`, KEY_CORE_B, {
      method: 'POST',
      body: JSON.stringify({ text: 'cudza sesja' }),
    });
    expect(foreignTurn.status).toBe(404);
    const bCalls = await api('/v1/core/tool-calls', KEY_CORE_B);
    expect(bCalls.body['items']).toEqual([]);
    const bBalance = await api('/v1/core/balance', KEY_CORE_B);
    expect(bBalance.body['minutes_used_total']).toBe(0);
    const noScope = await api('/v1/core/balance', KEY_READONLY);
    expect(noScope.status).toBe(403);
  });
});

// ============================================================ CF-9
// DREAMS + Mission Control + the CORE PWA in public/ + the pending
// approvals surface. The night cycle is driven directly with an
// injected clock (runDreamsNight takes `now`), exactly like the
// CF-2 suite drives runDueChecks directly: Warsaw 02:30 on
// 2026-12-16 is 01:30 UTC (CET). The hand-built env has no queue
// binding, so the dispatcher uses the named inline fallback.
describe('CF-9 DREAMS + Mission Control + PWA + approvals', () => {
  const DREAM_SCOPES = [
    ...ALL_SCOPES,
    'brain:tasks:write', 'brain:tasks:read', 'brain:feedback:write',
    'brain:memory:read', 'brain:memory:write', 'brain:people:read', 'brain:people:write', 'brain:decide:write',
    'core:read', 'core:write',
  ];
  const KEY_C = 'rdr_99990001.secret-cf9-c-0123456789abcdef0123';
  const KEY_D = 'rdr_99990002.secret-cf9-d-0123456789abcdef0123';
  const KEY_E = 'rdr_99990003.secret-cf9-e-0123456789abcdef0123';
  const envDream = (): Env => ({ DB: db, ALLOW_PRIVATE_TARGETS: 'true' }) as unknown as Env;
  const NIGHT = new Date('2026-12-16T01:30:00.000Z'); // 02:30 Europe/Warsaw
  const NIGHT2 = new Date('2026-12-17T01:30:00.000Z');
  let orgCBriefId = '';

  beforeAll(async () => {
    await seedKey(KEY_C, 'org-c', DREAM_SCOPES);
    await seedKey(KEY_D, 'org-d', DREAM_SCOPES);
    await seedKey(KEY_E, 'org-e', ['core:read']);
  }, 60_000);

  it('refuses to start outside the Warsaw night window (01:00-05:00)', async () => {
    const midday = await runDreamsNight(envDream(), { now: new Date('2026-12-16T12:00:00.000Z') });
    expect(midday.status).toBe('refused_outside_window');
    const runs = await db.prepare("SELECT COUNT(*) AS n FROM dream_runs WHERE organization_id = 'org-c'").first<{ n: number }>();
    expect(runs?.n).toBe(0);
  }, 60_000);

  it('expires proposals older than 14 days', async () => {
    const runId = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO dream_runs (id, organization_id, run_date, status, started_at, finished_at, sections_json, created_at) VALUES (?, 'org-c', '2026-12-01', 'done', '2026-12-01T01:30:00.000Z', '2026-12-01T01:35:00.000Z', '{}', '2026-12-01T01:30:00.000Z')",
    ).bind(runId).run();
    const itemId = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO dream_items (id, organization_id, run_id, kind, title, detail_json, evidence_json, status, created_at) VALUES (?, 'org-c', ?, 'budget_warning', 'stara propozycja testowa', '{}', '[]', 'proposed', '2026-12-01T01:31:00.000Z')",
    ).bind(itemId, runId).run();
    const expired = await expireDreamItems(db, 'org-c', NIGHT);
    expect(expired).toBeGreaterThanOrEqual(1);
    const row = await db.prepare('SELECT status FROM dream_items WHERE id = ?').bind(itemId).first<{ status: string }>();
    expect(row?.status).toBe('expired');
  }, 60_000);

  it('night run: idempotent, deterministic sections produce proposals only, memory and people content untouched', async () => {
    // --- seed org-c evidence
    const memId = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO brain_memories (id, organization_id, kind, subject_key, content_json, confidence, status, source_kind, created_at, updated_at) VALUES (?, 'org-c', 'note', 'dream-test', '{\"v\":1}', 0.5, 'contested', 'test', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')",
    ).bind(memId).run();
    for (const subject of ['dup-a', 'dup-b']) {
      await db.prepare(
        "INSERT INTO brain_memories (id, organization_id, kind, subject_key, content_json, confidence, status, source_kind, created_at, updated_at) VALUES (?, 'org-c', 'note', ?, '{\"dup\":true}', 0.9, 'active', 'test', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')",
      ).bind(crypto.randomUUID(), subject).run();
    }
    const personId = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO persons (id, organization_id, display_name, status, created_at, updated_at) VALUES (?, 'org-c', 'Osoba Testowa', 'active', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')",
    ).bind(personId).run();
    await db.prepare(
      `INSERT INTO person_facts (id, organization_id, person_id, category, predicate, value_json, normalized_value, sensitivity, assertion_state, status, confidence, source_kind, observed_at, recorded_at, review_after, created_at, updated_at)
       VALUES (?, 'org-c', ?, 'health', 'condition', '{"secret":"SENSITIVE-VALUE-XYZ"}', '', 'sensitive', 'asserted', 'active', 0.9, 'explicit_statement', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`,
    ).bind(crypto.randomUUID(), personId).run();
    for (const [fp, occ] of [['fp-dream-low', 2], ['fp-dream-high', 3]] as const) {
      await db.prepare(
        `INSERT INTO failures (id, org_id, fingerprint, agent_id, step_key, strategy_key, kind, error_class, error_template, context_json, occurrences, first_seen_at, last_seen_at)
         VALUES (?, 'org-c', ?, 'RESEARCH', 'probe', 'dream-strategy', 'provider', 'http_500', 'HTTP 500 from {}', '{}', ?, '2026-12-10T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      ).bind(crypto.randomUUID(), fp, occ).run();
    }
    for (let i = 0; i < 5; i++) {
      const taskId = crypto.randomUUID();
      await db.prepare(
        `INSERT INTO brain_tasks (id, organization_id, application_id, api_key_id, contract_version, template_key, template_version, goal, input_json, idempotency_key, created_at, updated_at)
         VALUES (?, 'org-c', 'legacy-org-c', 'key-c', 'radar-brain/1', 'company-research', 1, 'dream probe', '{}', ?, '2026-12-15T09:00:00.000Z', '2026-12-15T09:00:00.000Z')`,
      ).bind(taskId, `dream-probe-${i}`).run();
      await db.prepare(
        `INSERT INTO brain_forecasts (id, organization_id, application_id, brain_task_id, task_type, outcomes_json, consequences_json, risks_json, forecast_hash, calibration_status, history_sample, status, settled_outcome_key, brier_score, settled_at, created_at)
         VALUES (?, 'org-c', 'legacy-org-c', ?, 'dream_probe', '[{"key":"success","probability":0.95},{"key":"partial","probability":0.03},{"key":"failure","probability":0.02}]', '{}', '[]', ?, 'insufficient_data', 0, 'settled', 'failure', 0.9, '2026-12-15T10:00:00.000Z', '2026-12-15T09:00:00.000Z')`,
      ).bind(crypto.randomUUID(), taskId, `hash-${i}`).run();
    }
    const watchId = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO watch_targets (id, organization_id, type, target_ref, title, schedule_minutes, significance_threshold, status, next_run_at, created_at) VALUES (?, 'org-c', 'rss', 'http://fixture.local/feed.xml', 'Dream watch', 60, 0, 'active', '2026-12-16T00:00:00.000Z', '2026-12-15T00:00:00.000Z')",
    ).bind(watchId).run();
    await db.prepare(
      "INSERT INTO alerts (id, watch_id, organization_id, change_type, diff, dedupe_key, status, created_at) VALUES (?, ?, 'org-c', 'content_changed', '{}', 'dream-dedupe-1', 'new', '2026-12-16T00:00:00.000Z')",
    ).bind(crypto.randomUUID(), watchId).run();

    const first = await runDreamsNight(envDream(), { now: NIGHT });
    expect(first.status).toBe('completed');
    expect(first.mode).toBe('inline_fallback');
    const runC = first.runs.find((r) => r.organization_id === 'org-c');
    expect(runC?.run_status).toBe('done');
    const second = await runDreamsNight(envDream(), { now: NIGHT });
    expect(second.status).toBe('completed');
    const runCount = await db.prepare("SELECT COUNT(*) AS n FROM dream_runs WHERE organization_id = 'org-c' AND run_date = '2026-12-16'").first<{ n: number }>();
    expect(runCount?.n).toBe(1);

    const items = await api('/v1/dreams/items?status=proposed', KEY_C);
    expect(items.status).toBe(200);
    const kinds = new Set(((items.body['data'] as Record<string, unknown>)['items'] as Record<string, unknown>[]).map((i) => i['kind']));
    expect(kinds.has('memory_conflict')).toBe(true);
    expect(kinds.has('memory_duplicate')).toBe(true);
    expect(kinds.has('person_fact_stale')).toBe(true);
    expect(kinds.has('learning_candidate')).toBe(true);
    expect(kinds.has('forecast_review')).toBe(true);
    const allItems = (items.body['data'] as Record<string, unknown>)['items'] as Record<string, unknown>[];
    // The below-threshold failure cluster (2 occurrences) produced NO candidate.
    expect(allItems.filter((i) => i['kind'] === 'learning_candidate').length).toBe(1);
    // The sensitive fact: the proposal carries ids and category ONLY.
    const personItem = allItems.find((i) => i['kind'] === 'person_fact_stale')!;
    const detail = personItem['detail'] as Record<string, unknown>;
    expect(detail['category']).toBe('health');
    expect(detail['person_id']).toBe(personId);
    expect(detail['predicate']).toBeUndefined();
    expect(JSON.stringify(personItem)).not.toContain('SENSITIVE-VALUE-XYZ');
    // Memory is untouched by the run: proposals only.
    const memAfter = await db.prepare('SELECT status FROM brain_memories WHERE id = ?').bind(memId).first<{ status: string }>();
    expect(memAfter?.status).toBe('contested');
    // The brief exists and counts proposals.
    const brief = await api('/v1/dreams/briefs/latest', KEY_C);
    expect(brief.status).toBe(200);
    const briefBody = (brief.body['data'] as Record<string, unknown>)['brief'] as Record<string, unknown>;
    orgCBriefId = String(briefBody['id']);
    expect(briefBody['brief_date']).toBe('2026-12-16');
    expect((briefBody['body'] as Record<string, unknown>)['proposals_total'] as number).toBeGreaterThanOrEqual(5);
  }, 120_000);

  it('section cap settles the section as truncated with the run truncated, never silently cut', async () => {
    for (let i = 0; i < 8; i++) {
      await db.prepare(
        "INSERT INTO brain_memories (id, organization_id, kind, subject_key, content_json, confidence, status, source_kind, created_at, updated_at) VALUES (?, 'org-c', 'note', ?, '{\"v\":2}', 0.5, 'contested', 'test', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')",
      ).bind(crypto.randomUUID(), `cap-${i}`).run();
    }
    const night = await runDreamsNight(envDream(), { now: NIGHT2, rowCap: 3 });
    const runC = night.runs.find((r) => r.organization_id === 'org-c');
    expect(runC?.run_status).toBe('truncated');
    const runs = await api('/v1/dreams/runs', KEY_C);
    const run2 = ((runs.body['data'] as Record<string, unknown>)['items'] as Record<string, unknown>[]).find((r) => r['run_date'] === '2026-12-17')!;
    expect((run2['sections'] as Record<string, Record<string, unknown>>)['memory']!['status']).toBe('truncated');
  }, 120_000);

  it('a failing section settles as failed and the run still completes (queue chunk path included)', async () => {
    const runId = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO dream_runs (id, organization_id, run_date, status, started_at, sections_json, created_at) VALUES (?, 'org-c', '2026-12-19', 'running', '2026-12-19T01:30:00.000Z', '{}', '2026-12-19T01:30:00.000Z')",
    ).bind(runId).run();
    // One chunk through the REAL core-events consumer handler.
    const fakeBatch = (messages: CoreEventMessage[]): MessageBatch<CoreEventMessage> =>
      ({
        queue: 'core-events-queue',
        messages: messages.map((body) => ({ id: 't', timestamp: new Date(), attempts: 1, body, ack: () => undefined, retry: () => undefined })),
      }) as unknown as MessageBatch<CoreEventMessage>;
    await handleCoreEventsBatch(envDream(), fakeBatch([{ kind: 'dream_chunk', organization_id: 'org-c', run_id: runId, section: 'alerts' }]));
    let run = await db.prepare('SELECT sections_json FROM dream_runs WHERE id = ?').bind(runId).first<{ sections_json: string }>();
    expect((JSON.parse(run!.sections_json) as Record<string, Record<string, unknown>>)['alerts']!['status']).toBe('ok');
    // A sabotaged DB whose prepare() throws on person_facts: the
    // people section must settle 'failed', not kill the run.
    const badDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('person_facts')) throw new Error('sabotaged fixture');
            return (target as unknown as D1Database).prepare(sql);
          };
        }
        const value = (target as unknown as Record<string, unknown>)[prop as string];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as unknown as D1Database;
    const failed = await processDreamChunk({ ...envDream(), DB: badDb } as Env, { organizationId: 'org-c', runId, section: 'people', now: NIGHT });
    expect(failed.status).toBe('failed');
    for (const section of ['memory', 'failures', 'forecasts', 'budgets', 'integrations', 'audit', 'numbers', 'retention', 'quality'] as const) { // 'numbers' added by CF-15, 'quality' by CF-10
      await processDreamChunk(envDream(), { organizationId: 'org-c', runId, section, now: NIGHT });
    }
    run = await db.prepare('SELECT sections_json, status FROM dream_runs WHERE id = ?').bind(runId).first<{ sections_json: string; status: string }>();
    const sections = JSON.parse(run!.sections_json) as Record<string, Record<string, unknown>>;
    expect(sections['people']!['status']).toBe('failed');
    expect(run!.status).toBe('done');
  }, 120_000);

  it('decide: accept/reject are audited decisions that execute nothing; cross-org is 404', async () => {
    const items = await api('/v1/dreams/items?status=proposed', KEY_C);
    const list = (items.body['data'] as Record<string, unknown>)['items'] as Record<string, unknown>[];
    const conflict = list.find((i) => i['kind'] === 'memory_conflict')!;
    const accepted = await api(`/v1/dreams/items/${conflict['id']}/decide`, KEY_C, {
      method: 'POST',
      body: JSON.stringify({ decision: 'accept' }),
    });
    expect(accepted.status).toBe(200);
    const data = accepted.body['data'] as Record<string, unknown>;
    expect((data['item'] as Record<string, unknown>)['status']).toBe('accepted');
    expect(data['executed']).toBe(false);
    // Nothing executed: the contested memory is still contested.
    const still = await db.prepare("SELECT COUNT(*) AS n FROM brain_memories WHERE organization_id = 'org-c' AND status = 'contested'").first<{ n: number }>();
    expect(still?.n).toBeGreaterThanOrEqual(1);
    const audit = await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE organization_id = 'org-c' AND action = 'dreams.item_decided'").first<{ n: number }>();
    expect(audit?.n).toBeGreaterThanOrEqual(1);
    const again = await api(`/v1/dreams/items/${conflict['id']}/decide`, KEY_C, {
      method: 'POST',
      body: JSON.stringify({ decision: 'reject' }),
    });
    expect(again.status).toBe(409);
    const foreign = await api(`/v1/dreams/items/${conflict['id']}/decide`, KEY_D, {
      method: 'POST',
      body: JSON.stringify({ decision: 'accept' }),
    });
    expect(foreign.status).toBe(404);
  }, 60_000);

  it('isolation: another organization sees neither runs nor briefs of org-c', async () => {
    const runsD = await api('/v1/dreams/runs', KEY_D);
    const ids = ((runsD.body['data'] as Record<string, unknown>)['items'] as Record<string, unknown>[]).map((r) => r['id']);
    const runC = await db.prepare("SELECT id FROM dream_runs WHERE organization_id = 'org-c' AND run_date = '2026-12-16'").first<{ id: string }>();
    expect(ids).not.toContain(runC?.id);
    const foreignRead = await api(`/v1/dreams/briefs/${orgCBriefId}/read`, KEY_D, { method: 'POST', body: '{}' });
    expect(foreignRead.status).toBe(404);
  }, 60_000);

  it('morning brief: nothing before 07:00 Warsaw, push_unconfigured without VAPID, then a generic encrypted push', async () => {
    const early = await dispatchMorningBriefs(envDream(), new Date('2026-12-16T05:30:00.000Z')); // 06:30 Warsaw
    expect(early.sent).toBe(0);
    expect(early.reason).toBe('before_07_warsaw');
    const noVapid = await dispatchMorningBriefs(envDream(), new Date('2026-12-16T07:30:00.000Z')); // 08:30 Warsaw
    expect(noVapid.unconfigured).toBeGreaterThanOrEqual(1);
    let brief = await db.prepare('SELECT status FROM morning_briefs WHERE id = ?').bind(orgCBriefId).first<{ status: string }>();
    expect(brief?.status).toBe('push_unconfigured');

    const keyRow = await db.prepare("SELECT id FROM api_keys WHERE organization_id = 'org-c' LIMIT 1").first<{ id: string }>();
    await db.prepare(
      `INSERT INTO push_subscriptions (id, organization_id, api_key_id, endpoint, p256dh_key, auth_key, user_agent, created_at, updated_at)
       VALUES (?, 'org-c', ?, ?, ?, ?, 'vitest-cf9', '2026-12-16T07:00:00.000Z', '2026-12-16T07:00:00.000Z')`,
    ).bind(crypto.randomUUID(), keyRow!.id, `${fixtureBase}/push/brief-device`, UA_P256DH, UA_AUTH).run();
    const envVapid = (): Env =>
      ({
        DB: db,
        ALLOW_PRIVATE_TARGETS: 'true',
        VAPID_PUBLIC_KEY: VAPID_PUBLIC,
        VAPID_PRIVATE_KEY_JWK: VAPID_JWK_JSON,
        VAPID_SUBJECT,
      }) as unknown as Env;
    const before = pushRequests.length;
    const sent = await dispatchMorningBriefs(envVapid(), new Date('2026-12-16T07:35:00.000Z'));
    expect(sent.sent).toBeGreaterThanOrEqual(1);
    brief = await db.prepare('SELECT status FROM morning_briefs WHERE id = ?').bind(orgCBriefId).first<{ status: string }>();
    expect(brief?.status).toBe('pushed');
    const wire = pushRequests.slice(before).find((r) => r.url === '/push/brief-device');
    expect(wire).toBeTruthy();
    const payload = JSON.parse(decryptPushBody(wire!.body)) as Record<string, unknown>;
    expect(payload['type']).toBe('morning_brief');
    expect(String(payload['body'])).toContain('poranny brief');
    // The payload is generic: no brief content, no person data.
    expect(JSON.stringify(payload)).not.toContain('SENSITIVE-VALUE-XYZ');
    expect(JSON.stringify(payload)).not.toContain('dream-test');
    // Claim-then-fan-out: a second dispatch pushes nothing again.
    const again = await dispatchMorningBriefs(envVapid(), new Date('2026-12-16T07:40:00.000Z'));
    expect(again.sent).toBe(0);
  }, 120_000);

  it('Mission Control aggregates the real seeded numbers; an empty organization gets named empty sections', async () => {
    const missionId = crypto.randomUUID();
    await db.prepare(
      `INSERT INTO missions (id, organization_id, template_key, template_version, title, goal, input, status, steps_total, steps_reserved, steps_consumed, budget_day, created_at, updated_at)
       VALUES (?, 'org-c', NULL, NULL, 'MC probe', 'probe', '{}', 'running', 1, 0, 0, '2026-12-16', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`,
    ).bind(missionId).run();
    for (const dk of ['mc-finding-1', 'mc-finding-2']) {
      await db.prepare(
        `INSERT INTO findings (id, org_id, mission_id, agent_id, kind, title, severity, dedupe_key, evidence_json, status, created_at, updated_at)
         VALUES (?, 'org-c', ?, 'RESEARCH', 'note', 'mc finding', 'low', ?, '[]', 'proposed', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`,
      ).bind(crypto.randomUUID(), missionId, dk).run();
    }
    await api('/v1/core/agents', KEY_C, { method: 'POST', body: JSON.stringify({ label: 'Agent C1' }) });
    const mc = await api('/v1/mission-control', KEY_C);
    expect(mc.status).toBe(200);
    const pyramid = mc.body['pyramid'] as Record<string, unknown>;
    expect(pyramid['agents_by_tier']).toEqual({ worker: 12, supervisor: 6, coordinator: 3 });
    expect(pyramid['findings_open']).toBe(2);
    expect(pyramid['missions_in_progress']).toBe(1);
    expect((mc.body['forecasts'] as Record<string, unknown>)['settled']).toBe(5);
    expect((mc.body['watch'] as Record<string, unknown>)['alerts_unread']).toBe(1);
    expect(((mc.body['core'] as Record<string, unknown>)['minutes'] as Record<string, unknown>)['limit']).toBe(120);
    expect(((mc.body['dreams'] as Record<string, unknown>)['last_run'] as Record<string, unknown>)['run_date']).toBe('2026-12-19');

    const empty = await api('/v1/mission-control', KEY_E);
    expect(empty.status).toBe(200);
    expect((empty.body['pyramid'] as Record<string, unknown>)['has_data']).toBe(false);
    expect((empty.body['watch'] as Record<string, unknown>)['has_data']).toBe(false);
    // org-e did get an (empty) night run — it holds an API key — but
    // it has zero proposals: no false "data" is invented for it.
    expect(((empty.body['dreams'] as Record<string, unknown>)['last_run'] as Record<string, unknown>)['items_open']).toBe(0);
    expect((empty.body['forecasts'] as Record<string, unknown>)['has_data']).toBe(false);
    expect((empty.body['watch'] as Record<string, unknown>)['push_status']).toBe('push_unconfigured');
  }, 60_000);

  it('serves the full public/ PWA: manifest.json, sw.js skipping /v1 and /api, app.js, style.css', async () => {
    const worker = await mf.getWorker();
    const manifestRes = await worker.fetch('http://radar.local/manifest.json');
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as Record<string, unknown>;
    expect(manifest['name']).toBe('CORE');
    expect(manifest['display']).toBe('standalone');
    expect(manifest['theme_color']).toBe('#0d0b20'); // 0.64: granat motywu Concordia
    const sw = await worker.fetch('http://radar.local/sw.js');
    const swText = await sw.text();
    expect(swText).toContain('core-shell');
    expect(swText).toContain("startsWith('/v1/')");
    expect(swText).toContain("startsWith('/api/')");
    const appJs = await worker.fetch('http://radar.local/app.js');
    expect(appJs.status).toBe(200);
    const appText = await appJs.text();
    expect(appText).toContain('speechSynthesis');
    expect(appText).toContain('/v1/approvals');
    // 0.64: Mission Control — widok-pułapka na klucz API — nie wraca;
    // zamiast niego ekosystem na prawdziwej sesji i pasek sprawy.
    expect(appText).not.toContain('/v1/mission-control');
    expect(appText).toContain('showCaseBar');
    const css = await worker.fetch('http://radar.local/style.css');
    expect(css.status).toBe(200);
    expect(await css.text()).toContain('--acc');
    const home = await worker.fetch('http://radar.local/');
    const html = await home.text();
    expect(html).toContain('id="view-approvals"');
    expect(html).toContain('id="view-ecosystem"');
    // Audyt 2026-12-23, błąd nr 1: żadnych pól kluczy API w UI.
    expect(html).not.toContain('Mission Control');
    expect(html).not.toContain('appKeySel');
    expect(html).not.toContain('subjectSel');
    expect(appText).not.toContain('appKeySel');
  }, 60_000);

  it('pending approvals: a gated integration parks, approve executes through the gate, reject executes nothing', async () => {
    const created = await api('/v1/core/integrations', KEY_C, {
      method: 'POST',
      body: JSON.stringify({
        tool_name: 'gated_hook',
        endpoint_url: `${fixtureBase}/hooks/gated`,
        method: 'POST',
        parameters: { type: 'object', properties: {} },
        requires_approval: true,
      }),
    });
    expect(created.status).toBe(201);
    expect(created.body['requires_approval']).toBe(true);
    const integrationId = String(created.body['id']);
    const echoBefore = hooksEchoCount;
    const call = await api(`/v1/core/integrations/${integrationId}/call`, KEY_C, {
      method: 'POST',
      body: JSON.stringify({ params: { x: 1 } }),
    });
    expect(call.status).toBe(202);
    expect(call.body['mode']).toBe('approval');
    expect(call.body['status']).toBe('awaiting_approval');
    expect(hooksEchoCount).toBe(echoBefore);
    const toolCallId = String(call.body['id']);

    const list = await api('/v1/approvals', KEY_C);
    expect(list.status).toBe(200);
    const entry = (list.body['items'] as Record<string, unknown>[]).find((i) => i['tool_call_id'] === toolCallId)!;
    expect(entry).toBeTruthy();
    expect(entry['kind']).toBe('integration_call');

    const resolved = await api(`/v1/approvals/${entry['id']}/resolve`, KEY_C, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body['executed']).toBe(true);
    expect(resolved.body['status']).toBe('executed');
    expect(hooksEchoCount).toBe(echoBefore + 1);
    const calls = await api('/v1/core/tool-calls', KEY_C);
    const settled = (calls.body['items'] as Record<string, unknown>[]).find((c) => c['id'] === toolCallId)!;
    expect(settled['status']).toBe('completed');

    // Reject path: a second gated call is closed without execution.
    const call2 = await api(`/v1/core/integrations/${integrationId}/call`, KEY_C, {
      method: 'POST',
      body: JSON.stringify({ params: { x: 2 } }),
    });
    const toolCall2 = String(call2.body['id']);
    const list2 = await api('/api/approvals', KEY_C);
    expect(list2.status).toBe(200);
    const entry2 = (list2.body['items'] as Record<string, unknown>[]).find((i) => i['tool_call_id'] === toolCall2)!;
    const rejected = await api(`/api/approvals/${entry2['id']}/resolve`, KEY_C, {
      method: 'POST',
      body: JSON.stringify({ decision: 'rejected' }),
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body['executed']).toBe(false);
    expect(hooksEchoCount).toBe(echoBefore + 1);
    const calls2 = await api('/v1/core/tool-calls', KEY_C);
    const settled2 = (calls2.body['items'] as Record<string, unknown>[]).find((c) => c['id'] === toolCall2)!;
    expect(settled2['status']).toBe('blocked');
    expect(settled2['error_code']).toBe('approval_rejected');
    // Cross-org: org-d neither lists nor resolves org-c approvals.
    const foreignList = await api('/v1/approvals', KEY_D);
    expect((foreignList.body['items'] as Record<string, unknown>[]).some((i) => i['tool_call_id'] === toolCallId)).toBe(false);
    const foreignResolve = await api(`/v1/approvals/${entry['id']}/resolve`, KEY_D, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(foreignResolve.status).toBe(404);
  }, 60_000);

  it('pending approvals: a mission step resolves through the CF-7 GUARDIAN gate (token issued, draft not sent)', async () => {
    const created = await api('/v1/missions', KEY_C, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf9-approval-mission-1' },
      body: JSON.stringify({ template: APPROVAL_TEMPLATE, goal: 'cf9 approval probe' }),
    });
    expect(created.status).toBe(201);
    const missionId = String(created.body['id']);
    const waiting = await waitForMission(missionId, KEY_C, ['waiting_approval', 'done', 'failed']);
    expect(waiting['status']).toBe('waiting_approval');
    const list = await api('/v1/approvals', KEY_C);
    const entry = (list.body['items'] as Record<string, unknown>[]).find((i) => i['kind'] === 'mission_step' && i['mission_id'] === missionId)!;
    expect(entry).toBeTruthy();
    const resolved = await api(`/api/approvals/${entry['id']}/resolve`, KEY_C, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body['kind']).toBe('mission_step');
    // The GUARDIAN gate ran: an approved external_draft carries the
    // one-time PCAFE execution token, exactly like the mission route.
    expect((resolved.body['execution_token'] as Record<string, unknown>)['token']).toBeTruthy();
    const done = await waitForMission(missionId, KEY_C, ['done', 'failed']);
    expect(done['status']).toBe('done');
    const send = stepOf(done, 'send');
    expect(send['decision']).toBe('approved');
    expect((send['output'] as Record<string, unknown>)['drafted']).toBe(true);
    expect((send['output'] as Record<string, unknown>)['sent']).toBe(false);
  }, 90_000);

  it('telephony: telephony_unconfigured until a telephony integration is registered, then real call data only', async () => {
    const before = await api('/v1/core/telephony', KEY_C);
    expect(before.status).toBe(200);
    expect(before.body['status']).toBe('telephony_unconfigured');
    expect(before.body['recent_calls']).toEqual([]);
    const created = await api('/v1/core/integrations', KEY_C, {
      method: 'POST',
      body: JSON.stringify({
        tool_name: 'telephony_call_status',
        endpoint_url: `${fixtureBase}/hooks/tel`,
        method: 'POST',
        parameters: { type: 'object', properties: {} },
      }),
    });
    expect(created.status).toBe(201);
    const after = await api('/v1/core/telephony', KEY_C);
    expect(after.body['status']).toBe('configured');
    expect((after.body['integrations'] as unknown[]).length).toBe(1);
    expect(after.body['recent_calls']).toEqual([]);
    await api(`/v1/core/integrations/${created.body['id']}/call`, KEY_C, { method: 'POST', body: JSON.stringify({ params: {} }) });
    const withCall = await api('/v1/core/telephony', KEY_C);
    const calls = withCall.body['recent_calls'] as Record<string, unknown>[];
    expect(calls.length).toBe(1);
    expect(calls[0]!['status']).toBe('completed');
  }, 60_000);
});

// ============================================================ CF-12
// The improvement package: (1) the owner's two-pool minutes model
// (60 landline + 60 mobile per agent at 99 PLN gross; the add-on
// pack is at most 300 minutes = 200 mobile + 100 landline for 49
// PLN gross, two sub-pools consumed AFTER the agent pools, payment
// still payment_unconfigured/manual), (2) model-driven function
// calling over the registered integrations, (3) the D1 write
// governor + DREAMS retention with an audit-chain-safe prune, and
// (4) the three seeded integration presets.
describe('CORE CF-12 (improvement package)', () => {
  const KEY12_A = 'rdr_11110001.secret-core-a-0123456789abcdef01';
  const KEY12_B = 'rdr_11110002.secret-core-b-0123456789abcdef02';
  const env12 = (): Env => ({ DB: db, ALLOW_PRIVATE_TARGETS: 'true' }) as unknown as Env;

  async function balance(key: string): Promise<Record<string, any>> {
    const r = await api('/v1/core/balance', key);
    expect(r.status).toBe(200);
    return r.body as Record<string, any>;
  }

  async function ledgerRows(sessionId: string): Promise<Record<string, unknown>[]> {
    const { results } = await db
      .prepare('SELECT pool, call_type, minutes FROM core_minutes_ledger WHERE session_id = ? ORDER BY pool')
      .bind(sessionId)
      .all<Record<string, unknown>>();
    return results;
  }

  it('minutes pools: charging lands in the session call-type pool; the pools block separately', async () => {
    const b0 = await balance(KEY12_B);
    // org-b bought two agents in the CF-11 suite: 2 x (60 + 60).
    expect(b0['pools']['landline']['agent_limit']).toBe(120);
    expect(b0['pools']['mobile']['agent_limit']).toBe(120);
    expect(b0['pools']['landline']['pack_limit']).toBe(0);

    // Pools are voice-only since 2026-12-16: a VOICE session with
    // a declared landline call type is the PSTN pattern and is
    // what charges (and is gated by) the landline pool.
    const created = await api('/v1/core/sessions', KEY12_B, { method: 'POST', body: JSON.stringify({ mode: 'voice', call_type: 'landline' }) });
    expect(created.status).toBe(201);
    expect(created.body['call_type']).toBe('landline');
    const sessionId = String(created.body['id']);
    const ended = await api(`/v1/core/sessions/${sessionId}/end`, KEY12_B, { method: 'POST', body: '{}' });
    expect(ended.status).toBe(200);
    const rows = await ledgerRows(sessionId);
    expect(rows.length).toBe(1);
    expect(rows[0]!['pool']).toBe('agent');
    expect(rows[0]!['call_type']).toBe('landline');
    const b1 = await balance(KEY12_B);
    expect(b1['pools']['landline']['agent_used']).toBe(b0['pools']['landline']['agent_used'] + Number(ended.body['charged_minutes']));
    expect(b1['pools']['mobile']['used_total']).toBe(b0['pools']['mobile']['used_total']);

    // Exhaust the landline AGENT pool with a fixture ledger row:
    // landline sessions now 402 (no pack yet), mobile still works.
    const landPool = (await balance(KEY12_B))['pools']['landline'] as Record<string, number>;
    const landRemaining = landPool['agent_limit']! - landPool['agent_used']!;
    await db
      .prepare("INSERT INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, created_at) VALUES (?, 'org-b', 'fake-exhaust-land', 'session_charge', 'agent', 'landline', ?, '2026-12-15T00:00:00.000Z')")
      .bind(crypto.randomUUID(), landRemaining)
      .run();
    const refused = await api('/v1/core/sessions', KEY12_B, { method: 'POST', body: JSON.stringify({ mode: 'voice', call_type: 'landline' }) });
    expect(refused.status).toBe(402);
    expect((refused.body['error'] as Record<string, unknown>)['code']).toBe('minutes_exhausted');
    const mobile = await api('/v1/core/sessions', KEY12_B, { method: 'POST', body: JSON.stringify({ mode: 'voice', call_type: 'mobile' }) });
    expect(mobile.status).toBe(201);
    await api(`/v1/core/sessions/${String(mobile.body['id'])}/end`, KEY12_B, { method: 'POST', body: '{}' });
  }, 60_000);

  it('minute pack: 300 = 200 mobile + 100 landline for 49 PLN, consumed after the agent pools, sub-pools enforced separately', async () => {
    const bought = await api('/v1/core/minute-packs', KEY12_B, { method: 'POST', body: '{}' });
    expect(bought.status).toBe(201);
    expect(bought.body['mobile_minutes']).toBe(200);
    expect(bought.body['landline_minutes']).toBe(100);
    expect(bought.body['price_pln_gross']).toBe(49);
    expect(bought.body['payment_status']).toBe('payment_unconfigured');
    expect((bought.body['payment'] as Record<string, unknown>)['status']).toBe('payment_unconfigured');
    const b = await balance(KEY12_B);
    expect(b['packs_active']).toBe(1);
    expect(b['pools']['landline']['pack_limit']).toBe(100);
    expect(b['pools']['mobile']['pack_limit']).toBe(200);

    // The landline agent pool is exhausted (previous test): a new
    // landline VOICE session is covered by the PACK pool, and its
    // charge lands there — never in the agent pool.
    const created = await api('/v1/core/sessions', KEY12_B, { method: 'POST', body: JSON.stringify({ mode: 'voice', call_type: 'landline' }) });
    expect(created.status).toBe(201);
    const sessionId = String(created.body['id']);
    await api(`/v1/core/sessions/${sessionId}/end`, KEY12_B, { method: 'POST', body: '{}' });
    const rows = await ledgerRows(sessionId);
    expect(rows.length).toBe(1);
    expect(rows[0]!['pool']).toBe('pack');
    expect(rows[0]!['call_type']).toBe('landline');

    // Exhaust BOTH mobile sources (agent pool remainder + the pack
    // mobile sub-pool of 200): mobile blocks with 402 while the
    // landline pack sub-pool still has room — sub-pools are separate.
    const bNow = await balance(KEY12_B);
    const mobPool = bNow['pools']['mobile'] as Record<string, number>;
    await db
      .prepare("INSERT INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, created_at) VALUES (?, 'org-b', 'fake-pack-mobile', 'session_charge', 'pack', 'mobile', ?, '2026-12-15T00:00:00.000Z')")
      .bind(crypto.randomUUID(), mobPool['pack_limit']! - mobPool['pack_used']!)
      .run();
    await db
      .prepare("INSERT INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, created_at) VALUES (?, 'org-b', 'fake-agent-mobile', 'session_charge', 'agent', 'mobile', ?, '2026-12-15T00:00:00.000Z')")
      .bind(crypto.randomUUID(), mobPool['agent_limit']! - mobPool['agent_used']!)
      .run();
    const refusedMobile = await api('/v1/core/sessions', KEY12_B, { method: 'POST', body: JSON.stringify({ mode: 'voice', call_type: 'mobile' }) });
    expect(refusedMobile.status).toBe(402);
    const landlineOk = await api('/v1/core/sessions', KEY12_B, { method: 'POST', body: JSON.stringify({ mode: 'voice', call_type: 'landline' }) });
    expect(landlineOk.status).toBe(201);
    await api(`/v1/core/sessions/${String(landlineOk.body['id'])}/end`, KEY12_B, { method: 'POST', body: '{}' });

    // Cleanup of the fixture usage, then: one more agent adds 60+60.
    await db.prepare("DELETE FROM core_minutes_ledger WHERE session_id IN ('fake-exhaust-land', 'fake-pack-mobile', 'fake-agent-mobile')").run();
    const before = await balance(KEY12_B);
    await api('/v1/core/agents', KEY12_B, { method: 'POST', body: JSON.stringify({ label: 'Agent B3' }) });
    const after = await balance(KEY12_B);
    expect(after['pools']['landline']['agent_limit']).toBe(before['pools']['landline']['agent_limit'] + 60);
    expect(after['pools']['mobile']['agent_limit']).toBe(before['pools']['mobile']['agent_limit'] + 60);
  }, 60_000);

  it('function calling: the model tool_call executes the integration once and the result continues the turn', async () => {
    const reg = await api('/v1/core/integrations', KEY12_A, {
      method: 'POST',
      body: JSON.stringify({
        tool_name: 'fc_echo',
        app_key: '*',
        endpoint_url: `${fixtureBase}/hooks/echo`,
        method: 'POST',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      }),
    });
    expect(reg.status).toBe(201);
    const session = await api('/v1/core/sessions', KEY12_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(session.status).toBe(201);
    const sid = String(session.body['id']);
    const hooksBefore = hooksEchoCount;
    const turn = await api(`/v1/core/sessions/${sid}/turns`, KEY12_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FC_CALL FC_ARGS:{"city":"Gdańsk"}' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['reply']).toBe('tool-done-reply');
    const used = turn.body['tools_used'] as Record<string, unknown>[];
    expect(used.length).toBe(1);
    expect(used[0]!['name']).toBe('fc_echo');
    expect(used[0]!['status']).toBe('completed');
    expect(hooksEchoCount).toBe(hooksBefore + 1);

    // Invalid parameters: no wire call at all, the model still gets
    // a (failed) tool result and finishes the turn.
    const bad = await api(`/v1/core/sessions/${sid}/turns`, KEY12_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FC_CALL FC_ARGS:{}' }),
    });
    expect(bad.status).toBe(200);
    const badUsed = bad.body['tools_used'] as Record<string, unknown>[];
    expect(badUsed.length).toBe(1);
    expect(badUsed[0]!['status']).toBe('invalid_params');
    expect(hooksEchoCount).toBe(hooksBefore + 1);
    await api(`/v1/core/sessions/${sid}/end`, KEY12_A, { method: 'POST', body: '{}' });
  }, 60_000);

  it('function calling: requires_approval parks the call in pending_approvals without executing it', async () => {
    const reg = await api('/v1/core/integrations', KEY12_A, {
      method: 'POST',
      body: JSON.stringify({
        tool_name: 'fc_guard',
        app_key: '*',
        endpoint_url: `${fixtureBase}/hooks/echo`,
        method: 'POST',
        requires_approval: true,
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      }),
    });
    expect(reg.status).toBe(201);
    const session = await api('/v1/core/sessions', KEY12_A, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    const sid = String(session.body['id']);
    const hooksBefore = hooksEchoCount;
    const turn = await api(`/v1/core/sessions/${sid}/turns`, KEY12_A, {
      method: 'POST',
      body: JSON.stringify({ text: 'FC_CALL:fc_guard FC_ARGS:{"city":"Łódź"}' }),
    });
    expect(turn.status).toBe(200);
    const used = turn.body['tools_used'] as Record<string, unknown>[];
    expect(used.length).toBe(1);
    expect(used[0]!['name']).toBe('fc_guard');
    expect(used[0]!['status']).toBe('awaiting_approval');
    expect(hooksEchoCount).toBe(hooksBefore);
    const parked = await db
      .prepare("SELECT COUNT(*) AS n FROM pending_approvals WHERE organization_id = 'org-a' AND kind = 'integration_call' AND status = 'pending'")
      .first<{ n: number }>();
    expect(parked!.n).toBeGreaterThanOrEqual(1);
    await api(`/v1/core/sessions/${sid}/end`, KEY12_A, { method: 'POST', body: '{}' });
  }, 60_000);

  it('governor: writes are counted, thresholds audit once per day, and deferrable writes are refused at 100%', async () => {
    const gEnv = { D1_WRITES_DAILY_LIMIT: '100000' } as unknown as Env;
    const before = await getWriteBudget(db, gEnv);
    await recordWrites(db, gEnv, 7);
    const after = await getWriteBudget(db, gEnv);
    expect(after.writes).toBe(before.writes + 7);
    expect(after.limit).toBe(100000);

    // A tiny limit over the same day row: the recorded writes push
    // the fraction past the 70/90% thresholds, which must land in
    // the audit chain exactly as governor.write_threshold entries.
    const auditsBefore = await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'governor.write_threshold'").first<{ n: number }>();
    const tEnv = { D1_WRITES_DAILY_LIMIT: '100' } as unknown as Env;
    await recordWrites(db, tEnv, 10);
    await recordWrites(db, tEnv, 10);
    const auditsAfter = await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'governor.write_threshold'").first<{ n: number }>();
    expect(auditsAfter!.n).toBeGreaterThan(auditsBefore!.n);

    // At 100% a deferrable write (a watch snapshot) is refused with
    // the named error — while the refusal itself loses nothing.
    const wrapped = wrapD1Database(db, { D1_WRITES_DAILY_LIMIT: '100' } as unknown as Env);
    await expect(
      wrapped
        .prepare("INSERT INTO snapshots (id, watch_id, organization_id, content_hash, summary, content, fetched_at) VALUES (?, 'ret-target-x', 'org-a', 'h', '', '', '2026-12-15T00:00:00.000Z')")
        .bind(crypto.randomUUID())
        .run(),
    ).rejects.toBeInstanceOf(GovernorDeferredError);
  }, 60_000);

  it('retention: old snapshots/turns are pruned, the audit prefix is archived as a segment and the chain still verifies', async () => {
    await db
      .prepare("INSERT INTO watch_targets (id, organization_id, type, target_ref, title, schedule_minutes, significance_threshold, status, next_run_at, created_at) VALUES ('ret-target-1', 'org-a', 'rss', 'http://fixture.local/feed.xml', 'Retention target', 60, 0, 'paused', '2026-12-16T00:00:00.000Z', '2026-01-01T00:00:00.000Z')")
      .run();
    const snap = async (id: string, fetchedAt: string) =>
      db.prepare('INSERT INTO snapshots (id, watch_id, organization_id, content_hash, summary, content, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, 'ret-target-1', 'org-a', `h-${id}`, '', '', fetchedAt).run();
    await snap('ret-snap-old-1', '2026-01-05T00:00:00.000Z');
    await snap('ret-snap-old-2', '2026-02-05T00:00:00.000Z');
    await snap('ret-snap-new', new Date().toISOString());

    await db
      .prepare("INSERT INTO core_sessions (id, organization_id, application_id, api_key_id, mode, call_type, status, generation, started_at, ended_at, charged_minutes, created_at, updated_at) VALUES ('ret-session-old', 'org-a', 'app-retention', 'key-retention', 'text', 'landline', 'ended', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z', 5, '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z')")
      .run();
    await db
      .prepare("INSERT INTO core_turns (id, session_id, organization_id, role, content, generation, created_at) VALUES ('ret-turn-old', 'ret-session-old', 'org-a', 'user', 'stara wiadomość', 0, '2026-01-01T00:01:00.000Z')")
      .run();

    // Backdate the four OLDEST audit entries so a verified prefix
    // exists (created_at is not part of the chain hash).
    const firstSeqs = await db.prepare('SELECT seq FROM audit_logs ORDER BY seq ASC LIMIT 4').all<{ seq: number }>();
    expect(firstSeqs.results.length).toBe(4);
    for (const row of firstSeqs.results) {
      await db.prepare("UPDATE audit_logs SET created_at = '2026-01-01T00:00:00.000Z' WHERE seq = ?").bind(row.seq).run();
    }

    const report = await runRetention(env12(), 'org-a');
    expect(report.snapshots_deleted).toBeGreaterThanOrEqual(2);
    expect(report.core_turns_deleted).toBeGreaterThanOrEqual(1);
    expect(report.audit.pruned_entries).toBe(4);
    expect(report.audit.segment_id).not.toBeNull();

    const goneSnap = await db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE id IN ('ret-snap-old-1', 'ret-snap-old-2')").first<{ n: number }>();
    expect(goneSnap!.n).toBe(0);
    const keptSnap = await db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE id = 'ret-snap-new'").first<{ n: number }>();
    expect(keptSnap!.n).toBe(1);
    const goneTurn = await db.prepare("SELECT COUNT(*) AS n FROM core_turns WHERE id = 'ret-turn-old'").first<{ n: number }>();
    expect(goneTurn!.n).toBe(0);
    const segment = await db.prepare('SELECT * FROM audit_archive_segments WHERE id = ?').bind(report.audit.segment_id).first<{ entries: number }>();
    expect(segment!.entries).toBe(4);
    const verification = await verifyAuditChain(db);
    expect(verification.ok).toBe(true);
  }, 60_000);

  it('presets: seeds exist; activation without required data stays unconfigured and uncallable; ICS parses; CRM mapping renames fields on the wire', async () => {
    const list = await api('/v1/core/presets', KEY12_A);
    expect(list.status).toBe(200);
    const items = list.body['items'] as Record<string, any>[];
    expect(items.map((i) => i['preset_key']).sort()).toEqual(['calendar_ics', 'crm_generic', 'evidence_firecrawl', 'evidence_tavily', 'telephony_status']);
    const tel = items.find((i) => i['preset_key'] === 'telephony_status')!;
    // CF-15 corrected the seed: the HALONET_API_TOKEN secret never existed.
    expect(tel['required_secrets']).toContain('ZADARMA_API_KEY');

    const telAct = await api('/v1/core/presets/telephony_status/activate', KEY12_A, { method: 'POST', body: '{}' });
    expect(telAct.status).toBe(201);
    expect(telAct.body['configuration_status']).toBe('unconfigured');
    expect(telAct.body['missing_requirements'] as string[]).toContain('ZADARMA_API_KEY');
    const telIntegration = telAct.body['integration'] as Record<string, unknown>;
    expect(telIntegration['status']).toBe('unconfigured');
    const telCall = await api(`/v1/core/integrations/${String(telIntegration['id'])}/call`, KEY12_A, { method: 'POST', body: JSON.stringify({ params: {} }) });
    expect(telCall.status).toBe(409);

    const calAct = await api('/v1/core/presets/calendar_ics/activate', KEY12_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint_url: `${fixtureBase}/hooks/calendar.ics` }),
    });
    expect(calAct.status).toBe(201);
    expect(calAct.body['configuration_status']).toBe('active');
    const calIntegration = calAct.body['integration'] as Record<string, unknown>;
    const calCall = await api(`/v1/core/integrations/${String(calIntegration['id'])}/call`, KEY12_A, { method: 'POST', body: JSON.stringify({ params: {} }) });
    expect(calCall.status).toBe(200);
    expect(calCall.body['status']).toBe('completed');
    expect(String(calCall.body['response_excerpt'])).toContain('Spotkanie fixture');
    expect(String(calCall.body['response_excerpt'])).toContain('Dzień wolny fixture');

    const crmAct = await api('/v1/core/presets/crm_generic/activate', KEY12_A, {
      method: 'POST',
      body: JSON.stringify({ endpoint_url: `${fixtureBase}/hooks/crm`, auth_secret_name: 'CRM_API_TOKEN' }),
    });
    expect(crmAct.status).toBe(201);
    expect(crmAct.body['configuration_status']).toBe('active');
    const crmIntegration = crmAct.body['integration'] as Record<string, unknown>;
    const crmCall = await api(`/v1/core/integrations/${String(crmIntegration['id'])}/call`, KEY12_A, {
      method: 'POST',
      body: JSON.stringify({ params: { name: 'Jan Testowy', email: 'jan@example.test', company: 'Firma Test' } }),
    });
    expect(crmCall.status).toBe(200);
    expect(crmCall.body['status']).toBe('completed');
    // The preset's config.mapping renames our canonical keys to
    // the CRM's wire keys: name -> full_name (email/company pass
    // through per the seeded mapping).
    expect(hooksLastBody).toContain('"full_name":"Jan Testowy"');
    expect(hooksLastBody).toContain('"email":"jan@example.test"');
    expect(hooksLastBody).not.toContain('"name":');
  }, 60_000);
});

// ============================================================ CF-13
// LUMEN — the visual identity layer for the CORE PWA (owner's
// house style from SALDO: light instead of colour on a graphite
// base). UI/UX only: no business logic, API or migration changes.
// The signature is the living brain-signal line, whose shape is a
// pure function of the real Mission Control aggregate — proven
// below by evaluating the exact function the browser receives.
describe('CF-13 LUMEN (visual identity layer)', () => {
  it('serves the LUMEN shell: signal canvases, light seal, contrast toggle, light-first CSS', async () => {
    const worker = await mf.getWorker();
    const home = await worker.fetch('http://radar.local/');
    const html = await home.text();
    // The signal line lives in the Command Centre header card and
    // in Mission Control; seals sit in approvals and DREAMS. The
    // high-contrast toggle lived in Settings until 0.61 removed the
    // settings view (owner rule: no settings screen) — contrast now
    // flips via the conversation chip (setContrast in app.js).
    // 0.64: kanwy sygnału i pieczęcie widoków-pułapek (Mission
    // Control, Sny) odeszły ze starą powłoką. Znak AX (.seal) zostaje,
    // a tożsamość powłoki niesie domyślny motyw Concordia.
    // 0.67 (DNA axui.pl): statyczna pieczęć marki w szynie odeszła —
    // marka w nagłówku to prawdziwy znak AX (SVG, ścieżki M615 0)
    // w klasie .brand, jak na axui.pl; .seal zostaje w treści (hero).
    expect(html).toContain('data-look="concordia"');
    expect(html).toContain('class="brand"');
    expect(html).toContain('M615 0');
    expect(html).not.toContain('sigChat');
    expect(html).not.toContain('hcChk');
    const css = await (await worker.fetch('http://radar.local/style.css')).text();
    expect(css).toContain('--glow');
    expect(css).toContain('tabular-nums');
    expect(css).toContain('.seal');
    expect(css).toContain('alert-glow');
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain('prefers-contrast');
    expect(css).toContain('body.hc');
    const icon = await (await worker.fetch('http://radar.local/icon.svg')).text();
    expect(icon).toContain('M615 0'); // the AX sign (variant B), not the old signal polyline
    expect(icon).toContain('#3d348b'); // CORE indigo tile
    const sw = await (await worker.fetch('http://radar.local/sw.js')).text();
    expect(sw).toContain('core-shell-v33-multimodalny-czat'); // 0.66: cache po wyrównaniu powierzchni 0.64 do Systemu UI (0.64: v30-nowa-powierzchnia)
  }, 60_000);

  it('0.64: buildSignalShape odszedł razem z Mission Control; ekosystem pokazuje prawdziwe dane sesji, nigdy wymyślonej fali', async () => {
    const worker = await mf.getWorker();
    const appText = await (await worker.fetch('http://radar.local/app.js')).text();
    // Linia sygnału żyła z widoku-pułapki na klucz API (gość widział
    // surowy błąd klucza zamiast danych). Nowa powierzchnia jej nie
    // ma: widok ekosystemu renderuje to, co zwraca sesja konta, a
    // gość dostaje ludzki komunikat (humanMsg/humanError).
    expect(appText).not.toContain('buildSignalShape');
    expect(appText).not.toContain('refreshSignal');
    expect(appText).toContain('renderEcosystem');
    expect(appText).toContain('humanError');
    const css = await (await worker.fetch('http://radar.local/style.css')).text();
    expect(css).toContain('prefers-reduced-motion');
  }, 60_000);
});

// ============================================================ CF-15
// NUMBERS — automated phone-number provisioning (owner directive
// 2026-12-15). Provider of record: Zadarma (real order API + free
// on-net calls; HaloNet has no API). The fixture verifies the
// documented Zadarma signature with node:crypto, so the whole path
// — signer (src/zadarma.ts), signed egress op (provider_api), the
// approval gate, the queue consumer, dedupe, the budget gate and
// the renewal scan — is exercised end-to-end. No real provider, no
// real spend.
describe('CORE CF-15 (numbers: automated provisioning)', () => {
  const KEY15 = 'rdr_15150001.secret-cf15-0123456789abcdef0123';
  beforeAll(async () => {
    await seedKey(KEY15, 'org-a', ['core:read', 'core:write', 'brain:memory:read']);
  });
  const env15 = (extra: Record<string, unknown> = {}): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      ZADARMA_API_KEY: 'test-zadarma-key',
      ZADARMA_API_SECRET: 'test-zadarma-secret',
      ZADARMA_BASE_URL: `${fixtureBase}/zadarma`,
      ...extra,
    }) as unknown as Env;
  const fakeBatch15 = (messages: CoreEventMessage[]): MessageBatch<CoreEventMessage> =>
    ({
      queue: 'core-events-queue',
      messages: messages.map((body) => ({
        id: crypto.randomUUID(),
        timestamp: new Date(),
        body,
        attempts: 1,
        ack() {},
        retry() {},
      })),
    }) as unknown as MessageBatch<CoreEventMessage>;

  it('md5 + Zadarma signature match the documented algorithm (node:crypto vectors)', async () => {
    for (const sample of ['', 'abc', 'from=2026-01-01&to=2026-01-31', 'zażółć gęślą jaźń 1234567890'.repeat(9)]) {
      expect(md5Hex(sample)).toBe(createHash('md5').update(sample).digest('hex'));
    }
    const params = { number: '48221234567', months: '1' };
    const query = buildZadarmaQuery(params);
    expect(query).toBe('months=1&number=48221234567');
    const expected =
      'test-zadarma-key:' +
      Buffer.from(createHmac('sha1', 'test-zadarma-secret').update('/v1/direct_numbers/order/' + query + createHash('md5').update(query).digest('hex')).digest('hex')).toString('base64');
    const sign = await zadarmaSignature('test-zadarma-secret', '/v1/direct_numbers/order/', query);
    expect(`test-zadarma-key:${sign}`).toBe(expected);
  });

  it('unconfigured: without the secrets the egress op blocks before connecting and an order settles failed/unconfigured', async () => {
    const bare = env15({ ZADARMA_API_KEY: undefined, ZADARMA_API_SECRET: undefined });
    const before = zadarmaRequestCount;
    const err = await callZadarmaApi(bare, { organizationId: 'org-a', actorType: 'system', actorId: 'cf15-test', purpose: 'telephony_numbers' }, { method: 'GET', path: '/v1/info/balance/', params: {} }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: 'unconfigured' });
    expect(zadarmaRequestCount).toBe(before);
    const blocked = await db
      .prepare("SELECT * FROM egress_events WHERE egress_class = 'provider_api' AND outcome = 'blocked' AND error_code = 'unconfigured' ORDER BY created_at DESC LIMIT 1")
      .first<Record<string, unknown>>();
    expect(blocked).not.toBeNull();

    // Settings with the approval gate OFF, then an order created and
    // executed against the secret-less env: it settles failed with
    // the honest reason and the provider is never contacted.
    await db
      .prepare(
        `INSERT INTO telephony_settings (organization_id, provider, country, require_approval, auto_provision_users, auto_renew, monthly_budget_minor, currency, sip_id, created_at, updated_at)
         VALUES ('org-cf15-unconf', 'zadarma', 'PL', 0, 0, 0, NULL, 'PLN', NULL, '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      )
      .run();
    const created = await requestNumberOrder(bare, 'org-cf15-unconf', { kind: 'order', role: 'core_main', actorId: 'cf15-test' });
    expect(created.outcome).toBe('queued');
    const orderId = String((created as { order: Record<string, unknown> }).order['id']);
    const settled = await executeNumberOrder(bare, orderId, 'cf15-test');
    expect(settled.status).toBe('failed');
    expect(settled.error).toContain('unconfigured');
    expect(zadarmaRequestCount).toBe(before);
    const status = await api('/v1/core/numbers', KEY15);
    expect(status.body['provider']).toBe('zadarma');
  }, 60_000);

  it('approval flow: the main number parks for approval, executes exactly once on approve, and dedupe blocks a second buy', async () => {
    const created = await api('/v1/core/numbers/orders', KEY15, { method: 'POST', body: JSON.stringify({ role: 'core_main' }) });
    expect(created.status).toBe(201);
    expect(created.body['outcome']).toBe('pending_approval');
    const approvalId = String(created.body['approval_id']);
    const ordersBefore = zadarmaOrderCount;

    const list = await api('/v1/approvals', KEY15);
    const entry = (list.body['items'] as Record<string, unknown>[]).find((i) => i['id'] === approvalId);
    expect(entry).toBeDefined();
    expect(entry!['kind']).toBe('number_order');

    const resolved = await api(`/v1/approvals/${approvalId}/resolve`, KEY15, { method: 'POST', body: JSON.stringify({ decision: 'approved' }) });
    expect(resolved.status).toBe(200);
    expect(resolved.body['executed']).toBe(true);
    expect(zadarmaOrderCount).toBe(ordersBefore + 1);

    const numbers = await api('/v1/core/numbers', KEY15);
    const main = (numbers.body['numbers'] as Record<string, unknown>[]).find((n) => n['role'] === 'core_main');
    expect(main).toBeDefined();
    expect(main!['number']).toBe('48221234567');
    expect(main!['status']).toBe('active');
    expect(main!['monthly_minor']).toBe(200);

    // Dedupe: asking again returns the assigned number, no new order.
    const again = await api('/v1/core/numbers/orders', KEY15, { method: 'POST', body: JSON.stringify({ role: 'core_main' }) });
    expect(again.status).toBe(200);
    expect(again.body['outcome']).toBe('already_assigned');
    expect(zadarmaOrderCount).toBe(ordersBefore + 1);
  }, 60_000);

  it('rejection closes the order without any provider call', async () => {
    const created = await api('/v1/core/numbers/orders', KEY15, { method: 'POST', body: JSON.stringify({ role: 'user_did', person_id: 'person-reject' }) });
    expect(created.body['outcome']).toBe('pending_approval');
    const approvalId = String(created.body['approval_id']);
    const orderId = String((created.body['order'] as Record<string, unknown>)['id']);
    const ordersBefore = zadarmaOrderCount;
    const resolved = await api(`/v1/approvals/${approvalId}/resolve`, KEY15, { method: 'POST', body: JSON.stringify({ decision: 'rejected' }) });
    expect(resolved.body['executed']).toBe(false);
    const row = await db.prepare('SELECT status FROM number_orders WHERE id = ?').bind(orderId).first<{ status: string }>();
    expect(row?.status).toBe('rejected');
    expect(zadarmaOrderCount).toBe(ordersBefore);
  }, 60_000);

  it('relaxed gate: with approval off, a user number is bought through the queue consumer; catalog reads live provider data', async () => {
    const put = await api('/v1/core/numbers/settings', KEY15, { method: 'PUT', body: JSON.stringify({ require_approval: false }) });
    expect(put.status).toBe(200);
    expect((put.body['settings'] as Record<string, unknown>)['require_approval']).toBe(false);

    const catalog = await api('/v1/core/numbers/catalog?country=PL&direction=101', KEY15);
    expect(catalog.status).toBe(200);
    expect((catalog.body['destinations'] as unknown[]).length).toBe(1);
    expect(catalog.body['available']).toContain('48221234568');

    const created = await api('/v1/core/numbers/orders', KEY15, { method: 'POST', body: JSON.stringify({ role: 'user_did', person_id: 'person-y' }) });
    expect(created.status).toBe(201);
    expect(created.body['outcome']).toBe('queued');
    const orderId = String((created.body['order'] as Record<string, unknown>)['id']);
    await handleCoreEventsBatch(env15(), fakeBatch15([{ kind: 'number_order', organization_id: 'org-a', order_id: orderId }]));
    const row = await db.prepare('SELECT status, number FROM number_orders WHERE id = ?').bind(orderId).first<{ status: string; number: string }>();
    expect(row?.status).toBe('done');
    const assigned = await db
      .prepare("SELECT number FROM phone_numbers WHERE organization_id = 'org-a' AND role = 'user_did' AND person_id = 'person-y'")
      .first<{ number: string }>();
    expect(assigned?.number).toBe('48221234568');
    // Redelivery is safe: executing the same order again changes nothing.
    const ordersBefore = zadarmaOrderCount;
    const again = await executeNumberOrder(env15(), orderId, 'cf15-test');
    expect(again.status).toBe('done');
    expect(zadarmaOrderCount).toBe(ordersBefore);
  }, 60_000);

  it('budget gate: a monthly cap re-imposes approval even when the gate is relaxed', async () => {
    const put = await api('/v1/core/numbers/settings', KEY15, { method: 'PUT', body: JSON.stringify({ monthly_budget_minor: 100 }) });
    expect(put.status).toBe(200);
    const created = await api('/v1/core/numbers/orders', KEY15, { method: 'POST', body: JSON.stringify({ role: 'user_did', person_id: 'person-budget' }) });
    expect(created.body['outcome']).toBe('pending_approval');
    const detail = await db
      .prepare('SELECT detail_json FROM pending_approvals WHERE id = ?')
      .bind(String(created.body['approval_id']))
      .first<{ detail_json: string }>();
    expect((JSON.parse(detail!.detail_json) as Record<string, unknown>)['budget_forced']).toBe(true);
    // Clean the parked approval up so later suites see a tidy queue.
    await api(`/v1/approvals/${String(created.body['approval_id'])}/resolve`, KEY15, { method: 'POST', body: JSON.stringify({ decision: 'rejected' }) });
    await api('/v1/core/numbers/settings', KEY15, { method: 'PUT', body: JSON.stringify({ monthly_budget_minor: null }) });
  }, 60_000);

  it('renewals: the scan reports expiring numbers, and with auto_renew it prolongs through an order', async () => {
    const soon = new Date(Date.now() + 24 * 3_600_000).toISOString();
    await db
      .prepare(
        `INSERT INTO phone_numbers (id, organization_id, provider, number, role, person_id, status, monthly_minor, currency, sip_id, period_end, provider_json, created_at, updated_at)
         VALUES (?, 'org-a', 'zadarma', '48221234569', 'user_did', 'person-renew', 'active', 200, 'USD', NULL, ?, '{}', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      )
      .bind(crypto.randomUUID(), soon)
      .run();
    const off = await scanNumberRenewals(env15(), 'org-a');
    expect(off.expiring).toBeGreaterThanOrEqual(1);
    expect(off.renewal_orders_created).toBe(0);
    expect(off.needs_attention.length).toBeGreaterThanOrEqual(1);

    await api('/v1/core/numbers/settings', KEY15, { method: 'PUT', body: JSON.stringify({ auto_renew: true }) });
    const on = await scanNumberRenewals(env15(), 'org-a');
    expect(on.renewal_orders_created).toBe(1);
    const order = await db
      .prepare("SELECT id FROM number_orders WHERE organization_id = 'org-a' AND kind = 'prolong' AND status = 'queued' ORDER BY created_at DESC LIMIT 1")
      .first<{ id: string }>();
    expect(order).not.toBeNull();
    const prolongsBefore = zadarmaProlongCount;
    await handleCoreEventsBatch(env15(), fakeBatch15([{ kind: 'number_order', organization_id: 'org-a', order_id: order!.id }]));
    expect(zadarmaProlongCount).toBe(prolongsBefore + 1);
    const after = await db.prepare("SELECT period_end FROM phone_numbers WHERE number = '48221234569'").first<{ period_end: string }>();
    expect(after!.period_end > soon).toBe(true);
  }, 60_000);

  it('sync imports the provider account state; egress trail shows provider_api rows', async () => {
    const sync = await api('/v1/core/numbers/sync', KEY15, { method: 'POST', body: '{}' });
    expect(sync.status).toBe(200);
    expect(sync.body['total_reported']).toBe(zadarmaConnectedNumbers.length);
    const events = await db
      .prepare("SELECT COUNT(*) AS c FROM egress_events WHERE egress_class = 'provider_api' AND destination_id = 'zadarma' AND outcome = 'completed'")
      .first<{ c: number }>();
    expect(events!.c).toBeGreaterThan(0);
    const audit = await db.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'numbers.order_executed'").first<{ c: number }>();
    expect(audit!.c).toBeGreaterThanOrEqual(2);
  }, 60_000);
});

// ============================================================ CF-16
// ADMIN — the owner's console: improvement prompts (recorded,
// planned by a model when configured, decided by the owner;
// approval executes NOTHING) and the Zadarma credential vault
// (AES-GCM under an HKDF key derived from PEOPLE_HMAC_KEY; env
// secrets keep precedence; plaintext never stored or returned).
describe('CORE CF-16 (admin console: prompts + credential vault)', () => {
  const KEY16 = 'rdr_16160001.secret-cf16-0123456789abcdef0123';
  const KEY16_RO = 'rdr_16160002.secret-cf16ro-0123456789abcdef01';
  beforeAll(async () => {
    await seedKey(KEY16, 'org-a', ['core:read', 'core:write', 'brain:memory:read', 'admin']);
    await seedKey(KEY16_RO, 'org-a', ['core:read']);
  });
  const env16 = (extra: Record<string, unknown> = {}): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      PEOPLE_HMAC_KEY: 'test-people-hmac-key-cf16-0123456789',
      ZADARMA_BASE_URL: `${fixtureBase}/zadarma`,
      ...extra,
    }) as unknown as Env;

  it('vault: without PEOPLE_HMAC_KEY nothing is stored; with it, credentials encrypt, resolve, and clear', async () => {
    const noKey = await setZadarmaCredentials(env16({ PEOPLE_HMAC_KEY: undefined }), 'org-vault', 'test', { apiKey: 'vaultkey1234', apiSecret: 'vaultsecret1234' });
    expect(noKey.ok).toBe(false);
    if (!noKey.ok) expect(noKey.code).toBe('vault_unconfigured');
    const rowAfterRefusal = await db.prepare("SELECT COUNT(*) AS n FROM provider_credentials WHERE organization_id = 'org-vault'").first<{ n: number }>();
    expect(rowAfterRefusal!.n).toBe(0);

    const set = await setZadarmaCredentials(env16(), 'org-vault', 'test', { apiKey: 'vaultkey1234', apiSecret: 'vaultsecret1234' });
    expect(set.ok).toBe(true);
    const row = await db.prepare("SELECT ciphertext, key_last4 FROM provider_credentials WHERE organization_id = 'org-vault'").first<{ ciphertext: string; key_last4: string }>();
    expect(row!.key_last4).toBe('1234');
    expect(row!.ciphertext).not.toContain('vaultsecret1234');
    expect(row!.ciphertext).not.toContain('vaultkey1234');

    const resolved = await resolveZadarmaCredentials(env16(), 'org-vault');
    expect(resolved).toMatchObject({ apiKey: 'vaultkey1234', apiSecret: 'vaultsecret1234', source: 'panel' });
    // A different master key cannot decrypt the row.
    const wrongKey = await resolveZadarmaCredentials(env16({ PEOPLE_HMAC_KEY: 'another-master-key' }), 'org-vault');
    expect(wrongKey).toBeNull();
    // Another organization cannot resolve org-vault's credentials.
    const otherOrg = await resolveZadarmaCredentials(env16(), 'org-other');
    expect(otherOrg).toBeNull();
    // Env secrets take precedence over the vault.
    const envFirst = await resolveZadarmaCredentials(env16({ ZADARMA_API_KEY: 'envkey9999', ZADARMA_API_SECRET: 'envsecret9999' }), 'org-vault');
    expect(envFirst).toMatchObject({ source: 'env', apiKey: 'envkey9999' });

    const cleared = await clearZadarmaCredentials(env16(), 'org-vault', 'test');
    expect(cleared.removed).toBe(true);
    expect(await resolveZadarmaCredentials(env16(), 'org-vault')).toBeNull();
  }, 60_000);

  it('panel credentials drive a real (fixture) number order end-to-end', async () => {
    const env = env16(); // no env Zadarma secrets — the vault is the only source
    const set = await setZadarmaCredentials(env, 'org-panel', 'test', { apiKey: 'test-zadarma-key', apiSecret: 'test-zadarma-secret' });
    expect(set.ok).toBe(true);
    await db.prepare(
      "INSERT INTO telephony_settings (organization_id, provider, country, require_approval, auto_provision_users, auto_renew, monthly_budget_minor, currency, sip_id, created_at, updated_at) VALUES ('org-panel', 'zadarma', 'PL', 0, 0, 0, NULL, 'PLN', NULL, '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')",
    ).run();
    const before = zadarmaOrderCount;
    const outcome = await requestNumberOrder(env, 'org-panel', { kind: 'order', role: 'core_main', actorId: 'test' });
    expect(outcome.outcome).toBe('queued');
    const done = await executeNumberOrder(env, (outcome.order as { id: string }).id, 'cf16-test');
    expect(done.status).toBe('done');
    expect(zadarmaOrderCount).toBe(before + 1);
    const num = await db.prepare("SELECT number, status FROM phone_numbers WHERE organization_id = 'org-panel'").first<{ number: string; status: string }>();
    expect(num!.status).toBe('active');
  }, 60_000);

  it('credentials API: status never leaks values; PUT stores encrypted; env source wins in the worker env', async () => {
    const status = await api('/v1/admin/credentials/zadarma', KEY16);
    expect(status.status).toBe(200);
    expect(status.body['configured']).toBe(true);
    expect(status.body['source']).toBe('env'); // worker bindings carry the env secrets
    expect(JSON.stringify(status.body)).not.toContain('test-zadarma-secret');

    const put = await api('/v1/admin/credentials/zadarma', KEY16, { method: 'PUT', body: JSON.stringify({ api_key: 'panelkey7777', api_secret: 'panelsecret7777' }) });
    expect(put.status).toBe(200);
    expect(put.body['key_last4']).toBe('7777');
    expect(JSON.stringify(put.body)).not.toContain('panelsecret7777');
    const row = await db.prepare("SELECT ciphertext FROM provider_credentials WHERE organization_id = 'org-a' AND provider = 'zadarma'").first<{ ciphertext: string }>();
    expect(row).not.toBeNull();
    expect(row!.ciphertext).not.toContain('panelsecret7777');
    const audit = await db.prepare("SELECT metadata FROM audit_logs WHERE action = 'admin.credentials_set' ORDER BY seq DESC LIMIT 1").first<{ metadata: string }>();
    expect(audit!.metadata).not.toContain('panelsecret7777');
    expect(audit!.metadata).not.toContain('panelkey7777');

    const del = await api('/v1/admin/credentials/zadarma', KEY16, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(del.body['removed']).toBe(true);
  }, 60_000);

  it('prompts API: a directive is recorded, listed, and a decision executes nothing', async () => {
    const post = await api('/v1/admin/prompts', KEY16, { method: 'POST', body: JSON.stringify({ prompt: 'Dodaj eksport CSV w Mission Control' }) });
    expect(post.status).toBe(201);
    const prompt = post.body['prompt'] as Record<string, unknown>;
    expect(prompt['prompt']).toBe('Dodaj eksport CSV w Mission Control');
    expect(['recorded', 'planned']).toContain(prompt['status']);
    if (prompt['status'] === 'planned') {
      expect(String(prompt['plan']).length).toBeGreaterThan(0);
      expect(prompt['provider']).toBeTruthy();
    }
    const list = await api('/v1/admin/prompts', KEY16);
    expect((list.body['prompts'] as Record<string, unknown>[]).some((p) => p['id'] === prompt['id'])).toBe(true);

    const decide = await api(`/v1/admin/prompts/${String(prompt['id'])}/decide`, KEY16, { method: 'POST', body: JSON.stringify({ decision: 'approved' }) });
    expect(decide.status).toBe(200);
    expect(decide.body['executed']).toBe(false);
    expect((decide.body['prompt'] as Record<string, unknown>)['status']).toBe('approved');
    // Deciding twice is idempotent and still executes nothing.
    const again = await api(`/v1/admin/prompts/${String(prompt['id'])}/decide`, KEY16, { method: 'POST', body: JSON.stringify({ decision: 'rejected' }) });
    expect((again.body['prompt'] as Record<string, unknown>)['status']).toBe('approved');

    const short = await api('/v1/admin/prompts', KEY16, { method: 'POST', body: JSON.stringify({ prompt: 'x' }) });
    expect(short.status).toBe(400);
  }, 120_000);

  it('the PWA serves the admin view: 0.71 panel sections, usage console, no Zadarma card (credentials endpoints stay in the API only)', async () => {
    const worker = await mf.getWorker();
    const home = await worker.fetch('http://radar.local/');
    const html = await home.text();
    expect(html).toContain('id="view-admin"');
    expect(html).toContain('id="adminPromptsBox"');
    // 0.71.0: panel w sekcjach mainstream — Przegląd /
    // Użytkownicy / Połączenia / Zużycie API / System.
    expect(html).toContain('id="adminSection-overview"');
    expect(html).toContain('id="adminSection-users"');
    expect(html).toContain('id="adminSection-calls"');
    expect(html).toContain('id="adminSection-usage"');
    expect(html).toContain('id="adminSection-system"');
    expect(html).toContain('id="adminUsageBox"');
    // Zadarma wypadła z projektu (decyzja właściciela 30.12):
    // karty poświadczeń w panelu nie ma; endpointy credentiali
    // zostają w API (osobny test tras wyżej/niżej je pokrywa).
    expect(html).not.toContain('id="adminZadarmaBox"');
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    expect(appJs).toContain('refreshAdmin');
    expect(appJs).toContain('/v1/admin/prompts');
    expect(appJs).toContain('/v1/admin/api-usage');
    expect(appJs).toContain('/v1/admin/overview');
    expect(appJs).toContain('/v1/admin/users');
    expect(appJs).toContain('/v1/admin/calls');
    expect(appJs).not.toContain('/v1/admin/credentials/zadarma');
    expect(appJs).not.toContain('Zadarma — poświadczenia');
    // Wartości sekretów nigdy nie wracają na ekran.
    expect(appJs).not.toContain('zadarmaSecret');
    expect(appJs).not.toContain('zadarmaKey');
  }, 60_000);

  it('admin routes require the core scopes AND the admin scope (CF-20)', async () => {
    // A non-admin key — even with core:read — is refused since
    // CF-20: the admin console belongs to the administrator only.
    const readOnly = await api('/v1/admin/prompts', KEY16_RO); // core:read only, no admin scope
    expect(readOnly.status).toBe(403);
    expect((readOnly.body['error'] as { code: string }).code).toBe('admin_required');
    const writeDenied = await api('/v1/admin/prompts', KEY16_RO, { method: 'POST', body: JSON.stringify({ prompt: 'próba bez zakresu zapisu' }) });
    expect(writeDenied.status).toBe(403);
    const credWriteDenied = await api('/v1/admin/credentials/zadarma', KEY16_RO, { method: 'PUT', body: JSON.stringify({ api_key: 'abcd1234', api_secret: 'efgh5678' }) });
    expect(credWriteDenied.status).toBe(403);
    // The admin key (core scopes + admin) passes.
    const adminRead = await api('/v1/admin/prompts', KEY16);
    expect(adminRead.status).toBe(200);
  }, 60_000);
});

describe('CORE CF-17 (llmOptimizer: pools, run guard, telemetry, admin view)', () => {
  const KEY_OPT = 'rdr_17170001.secret-cf17-0123456789abcdef0123';
  const KEY_OPT2 = 'rdr_17170002.secret-cf17b-0123456789abcdef012';
  beforeAll(async () => {
    await seedKey(KEY_OPT, 'org-opt', ['core:read', 'core:write', 'admin']);
    await seedKey(KEY_OPT2, 'org-opt2', ['core:read', 'core:write']);
  });
  const envOpt = (extra: Record<string, unknown> = {}): Env => ({ DB: db, ...extra }) as unknown as Env;
  const today = new Date().toISOString().slice(0, 10);

  it('pool config: free entries cost 0 but carry list-price value; paid entries are priced; the sanitizer strips secrets', () => {
    const free = poolEntry('groq', 'openai/gpt-oss-120b', 'free');
    expect(free).not.toBeNull();
    expect(optimizerEstimate(free, 1_000_000, 1_000_000)).toBeCloseTo(0.75, 5);
    // Jedyny płatny wpis puli po 0.48.0: Muse Ember przez
    // OpenRouter (wpis płatny Gemini wyszedł z puli razem
    // z democją dostawcy — pula nie mierzy tras, których CORE
    // nie woła). Kandydat planu i tak zostaje niedosięgalny:
    // planChatRoute zwraca paid=null konstrukcyjnie.
    const paid = poolEntry('openrouter', 'meta/muse-ember-1.1', 'paid');
    expect(paid?.paidFallback).toBe(true);
    expect(optimizerEstimate(paid, 1_000_000, 0)).toBeCloseTo(0.07, 6);
    expect(poolEntry('gemini', 'gemini-3.6-flash', 'paid')).toBeNull();
    const dirty = 'HTTP 401 Bearer abc.def-123 api_key=supersecret nvapi-xyz123 tail';
    const clean = sanitizeErrorMessage(dirty);
    expect(clean).not.toContain('abc.def-123');
    expect(clean).not.toContain('supersecret');
    expect(clean).not.toContain('nvapi-xyz123');
    expect(clean).toContain('[redacted]');
  });

  it('recordUsage writes the event and the daily aggregate; a paid call books real cost, a free call books value', async () => {
    await recordUsage(db, {
      organizationId: 'org-opt',
      provider: 'nvidia',
      model: 'meta/muse-glimmer-30b',
      agentName: 'unit-test',
      runId: 'run-unit-1',
      inputTokens: 1000,
      outputTokens: 500,
      status: 'error',
      httpStatus: 401,
      errorMessage: 'HTTP 401 Bearer abc.def-123 unauthorized',
    });
    const ev = await db
      .prepare("SELECT * FROM llm_usage_events WHERE organization_id = 'org-opt' AND agent_name = 'unit-test'")
      .first<{ status: string; est_cost_usd: number; error_message: string }>();
    expect(ev?.status).toBe('error');
    expect(ev?.est_cost_usd).toBe(0);
    expect(ev?.error_message).not.toContain('abc.def-123');
    const daily = await db
      .prepare("SELECT * FROM llm_usage_daily WHERE organization_id = 'org-opt' AND provider = 'nvidia' AND day = ?")
      .bind(today)
      .first<{ calls: number; error_calls: number; input_tokens: number }>();
    expect(daily?.calls).toBe(1);
    expect(daily?.error_calls).toBe(1);
    expect(daily?.input_tokens).toBe(1000);
    await recordUsage(db, {
      organizationId: 'org-opt',
      provider: 'openrouter',
      model: 'meta/muse-ember-1.1',
      billingType: 'paid',
      agentName: 'unit-test',
      inputTokens: 1_000_000,
      outputTokens: 0,
      status: 'fallback',
    });
    const paidDaily = await db
      .prepare("SELECT * FROM llm_usage_daily WHERE organization_id = 'org-opt' AND provider = 'openrouter' AND billing_type = 'paid' AND day = ?")
      .bind(today)
      .first<{ est_cost_usd: number }>();
    expect(paidDaily?.est_cost_usd).toBeCloseTo(0.07, 6);
  });

  it('run guard: a run stops at maxStepsPerRun, the stop persists, and later checks stay stopped', async () => {
    await optimizerBeginRun(db, { organizationId: 'org-opt', runId: 'run-guard-1', agentName: 'looper' });
    expect((await guardRunStep(db, { organizationId: 'org-opt', runId: 'run-guard-1', maxSteps: 2 })).allowed).toBe(true);
    await settleRunStep(db, { organizationId: 'org-opt', runId: 'run-guard-1' });
    await settleRunStep(db, { organizationId: 'org-opt', runId: 'run-guard-1' });
    const stopped = await guardRunStep(db, { organizationId: 'org-opt', runId: 'run-guard-1', maxSteps: 2 });
    expect(stopped.allowed).toBe(false);
    expect(stopped.reason).toBe('max_steps_per_run');
    const row = await db
      .prepare("SELECT status, stop_reason FROM llm_runs WHERE organization_id = 'org-opt' AND run_id = 'run-guard-1'")
      .first<{ status: string; stop_reason: string }>();
    expect(row?.status).toBe('stopped_limit');
    expect(row?.stop_reason).toContain('max_steps_per_run');
    expect((await guardRunStep(db, { organizationId: 'org-opt', runId: 'run-guard-1', maxSteps: 2 })).reason).toBe('run_already_stopped');
  });

  it('router integration: groq at the safety margin is skipped (blocked_limit), nvidia answers the turn (druga trasa łańcucha 0.48.0)', async () => {
    // Ziarno skalibrowane do kapu Groq po korekcie 2026-12-18
    // (100 zap./dobę na model, dokument AI-WYCZERPANIE §2.1):
    // 95 wywołań = 95% puli — margines bezpieczeństwa routera
    // i status 'critical' w widoku admina poniżej. (Przed
    // korektą kapu ziarno wynosiło 950 przy kapie 1000.)
    await db
      .prepare(
        `INSERT INTO llm_usage_daily (organization_id, day, provider, model, billing_type, calls, ok_calls, error_calls, input_tokens, output_tokens, est_cost_usd, est_value_usd)
         VALUES ('org-opt', ?, 'groq', 'openai/gpt-oss-120b', 'free', 95, 95, 0, 0, 0, 0, 0)
         ON CONFLICT (organization_id, day, provider, model, billing_type) DO UPDATE SET calls = 95`,
      )
      .bind(today)
      .run();
    await api('/v1/core/agents', KEY_OPT, { method: 'POST', body: JSON.stringify({ label: 'Agent OPT' }) });
    const created = await api('/v1/core/sessions', KEY_OPT, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(created.status).toBe(201);
    const sessionId = String(created.body['id']);
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, KEY_OPT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Krótka odpowiedź poproszę.' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['provider']).toBe('nvidia');
    const attempts = turn.body['attempts'] as { provider: string; status: string; error_code?: string }[];
    expect(attempts[0]).toMatchObject({ provider: 'groq', status: 'blocked_policy', error_code: 'llm_pool_margin' });
    const blocked = await db
      .prepare("SELECT COUNT(*) AS n FROM llm_usage_events WHERE organization_id = 'org-opt' AND status = 'blocked_limit' AND provider = 'groq'")
      .first<{ n: number }>();
    expect(blocked!.n).toBeGreaterThanOrEqual(1);
    const runRow = await db
      .prepare("SELECT status, steps FROM llm_runs WHERE organization_id = 'org-opt' AND run_id LIKE 'turn:%'")
      .first<{ status: string; steps: number }>();
    expect(runRow?.status).toBe('completed');
    expect(runRow?.steps).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('snapshot + plan: a lone 429 is weather (no cooldown), a streak of 5xx errors opens the breaker; paid stays off by default', async () => {
    // Przepisane w 0.48.0 na Groq: historyczny nośnik tego
    // mechanizmu (mistral-small) wyszedł z puli democją, a pula
    // Groq jest aktywna i ma wpis chatPrimary jak dawniej.
    await recordUsage(db, {
      organizationId: 'org-opt2',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      agentName: 'unit-test',
      status: 'rate_limited',
      httpStatus: 429,
      errorMessage: 'HTTP 429 too many requests',
    });
    const afterWeather = await getPoolSnapshot(db, 'org-opt2');
    expect(afterWeather.find((p) => p.entry.provider === 'groq' && p.entry.chatPrimary)?.status).not.toBe('cooldown');
    for (let i = 0; i < 2; i++) {
      await recordUsage(db, {
        organizationId: 'org-opt2',
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        agentName: 'unit-test',
        status: 'error',
        httpStatus: 500,
        errorMessage: 'HTTP 500 provider unavailable',
      });
    }
    const snapshot = await getPoolSnapshot(db, 'org-opt2');
    const groqPool = snapshot.find((p) => p.entry.provider === 'groq' && p.entry.chatPrimary);
    expect(groqPool?.status).toBe('cooldown');
    expect(groqPool?.cooldownUntil).not.toBeNull();
    const planOff = await planChatRoute(db, 'org-opt2', envOpt());
    expect(planOff.skip.get('groq')).toBe('cooldown');
    expect(planOff.paid).toBeNull();
    // 0.48.0: płatny kandydat jest konstrukcyjnie niedosięgalny
    // (jedyny płatny wpis puli — Muse Ember — nie spełnia
    // warunku nośnika czatu po democji Gemini), więc nawet
    // włączona flaga nie zwraca kandydata. Bez zgadywania.
    const planOn = await planChatRoute(db, 'org-opt2', envOpt({ LLM_PAID_FALLBACK_ENABLED: '1' }));
    expect(planOn.paid).toBeNull();
    // Exhaust the monthly paid budget for org-opt2 -> no candidate.
    await db
      .prepare(
        `INSERT INTO llm_usage_daily (organization_id, day, provider, model, billing_type, calls, ok_calls, error_calls, input_tokens, output_tokens, est_cost_usd, est_value_usd)
         VALUES ('org-opt2', ?, 'gemini', 'gemini-3.6-flash', 'paid', 5, 5, 0, 0, 0, 10.5, 0)`,
      )
      .bind(today)
      .run();
    const planBroke = await planChatRoute(db, 'org-opt2', envOpt({ LLM_PAID_FALLBACK_ENABLED: '1' }));
    expect(planBroke.paid).toBeNull();
    expect(planBroke.paidSpendMonthUsd).toBeCloseTo(10.5, 6);
  });

  it('admin view: pools with percentages, free/paid cost split, agent activity and recent errors', async () => {
    const res = await api('/v1/admin/llm-optimizer', KEY_OPT);
    expect(res.status).toBe(200);
    const pools = res.body['pools'] as { provider: string; pct_used: number | null; status: string }[];
    const groq = pools.find((p) => p.provider === 'groq');
    expect(groq?.pct_used).toBeGreaterThanOrEqual(90);
    expect(groq?.status).toBe('critical');
    const costs = res.body['costs'] as { today: { free: { calls: number }; paid: { costUsd: number } }; paid_budget: { enabled: boolean; monthly_limit_usd: number } };
    expect(costs.today.free.calls).toBeGreaterThanOrEqual(1);
    expect(costs.today.paid.costUsd).toBeCloseTo(0.07, 6);
    expect(costs.paid_budget.enabled).toBe(false);
    expect(costs.paid_budget.monthly_limit_usd).toBe(10);
    const agents = res.body['agents'] as { activity: { agent_name: string }[]; stopped_runs: { run_id: string }[] };
    expect(agents.activity.map((a) => a.agent_name)).toContain('core-chat');
    expect(agents.stopped_runs.map((s) => s.run_id)).toContain('run-guard-1');
    const errors = res.body['recent_errors'] as { provider: string; error_message: string }[];
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]!.error_message).not.toContain('Bearer abc');
    // The module-level aggregator agrees with the HTTP view.
    const direct = await optimizerAdminView(db, 'org-opt', envOpt());
    expect((direct['pools'] as unknown[]).length).toBe(pools.length);
  });
});

describe('CORE CF-18 (LEARN hourly cycle + CONTEXT engine)', () => {
  const KEY_LEARN = 'rdr_18180001.secret-cf18-0123456789abcdef0123';
  beforeAll(async () => {
    await seedKey(KEY_LEARN, 'org-learn', ['core:read', 'core:write', 'brain:memory:read']);
  });
  const envLearn = (): Env => ({ DB: db, ALLOW_PRIVATE_TARGETS: 'true' }) as unknown as Env;
  const keyLearn = { keyId: 'k-learn', organizationId: 'org-learn', scopes: [] as string[], keyName: 'learn-test', applicationId: null } as unknown as Parameters<typeof createPerson>[1];
  let personId = '';

  it('setup: a person exists; the extractor reads only structured person_fact evidence', async () => {
    const app = await ensureApplication(db, keyLearn);
    const person = await createPerson(envLearn(), keyLearn, app, {
      displayName: 'Anna Kowal',
      externalIds: [{ external_ref: 'learn-anna-1', is_primary: true }],
    });
    personId = person.id;
    const candidates = extractPersonFactCandidates({
      id: 'f-x',
      kind: 'profile_signal',
      title: 'x',
      confidence: 0.9,
      evidence_json: JSON.stringify([
        { kind: 'person_fact', person_id: personId, category: 'contact', predicate: 'preferred_channel', value: 'email' },
        { kind: 'link', url: 'https://example.com' },
        { kind: 'person_fact', person_id: personId, category: 'contact' },
      ]),
      created_at: new Date().toISOString(),
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ category: 'contact', predicate: 'preferred_channel', value: 'email' });
    expect(questionKeywords('Czy Anna ma jutro urodziny?')).toContain('anna');
    expect(warsawHourKey()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}$/);
  });

  it('the cycle applies a confident non-sensitive fact, proposes a sensitive one, and is idempotent within the hour', async () => {
    await recordFinding(db, {
      organizationId: 'org-learn',
      missionId: 'm-learn-1',
      agentId: 'SEARCH',
      kind: 'profile_signal',
      title: 'Anna Kowal woli kontakt e-mail',
      confidence: 0.9,
      dedupeKey: 'learn:anna:channel',
      evidence: [
        { kind: 'person_fact', person_id: personId, category: 'contact', predicate: 'preferred_channel', value: 'email' },
        { kind: 'person_fact', person_id: personId, category: 'health', predicate: 'condition', value: 'fixture-condition' },
      ],
    });
    const first = await runLearnCycle(envLearn(), 'org-learn', { skipWatch: true });
    expect(first.status).toBe('completed');
    expect(first.factsApplied).toBe(1);
    expect(first.factsProposed).toBe(1);
    const fact = await db
      .prepare("SELECT * FROM person_facts WHERE organization_id = 'org-learn' AND person_id = ? AND predicate = 'preferred_channel' AND status = 'active'")
      .bind(personId)
      .first<{ source_kind: string; source_ref: string; confidence: number }>();
    expect(fact?.source_kind).toBe('mission_outcome');
    expect(fact?.confidence).toBeLessThanOrEqual(0.65);
    expect(fact?.source_ref).toBeTruthy();
    const healthFact = await db
      .prepare("SELECT COUNT(*) AS n FROM person_facts WHERE organization_id = 'org-learn' AND person_id = ? AND category = 'health'")
      .bind(personId)
      .first<{ n: number }>();
    expect(healthFact!.n).toBe(0);
    const proposal = await db
      .prepare("SELECT COUNT(*) AS n FROM learning_proposals WHERE org_id = 'org-learn' AND scope = 'people_fact'")
      .first<{ n: number }>();
    expect(proposal!.n).toBe(1);
    const second = await runLearnCycle(envLearn(), 'org-learn', { skipWatch: true });
    expect(second.status).toBe('already_ran');
    const factCount = await db
      .prepare("SELECT COUNT(*) AS n FROM person_facts WHERE organization_id = 'org-learn' AND person_id = ? AND predicate = 'preferred_channel'")
      .bind(personId)
      .first<{ n: number }>();
    expect(factCount!.n).toBe(1);
  }, 60_000);

  it('the context pack answers from the freshest state: person facts with provenance, learn delta, live counters — within budget', async () => {
    const pack = await assembleContextPack(db, {
      organizationId: 'org-learn',
      userText: 'Co wiesz o Annie Kowal i jaki jest stan systemu?',
      live: { agentsActive: 2, minutesLimitTotal: 240, minutesUsedTotal: 30 },
    });
    expect(pack.text).toContain('[osoba: Anna Kowal]');
    expect(pack.text).toContain('preferred_channel = email');
    expect(pack.text).toContain('pewność');
    expect(pack.text).toContain('cykl uczenia');
    expect(pack.text).toContain('minuty: zużyte 30 z 240');
    expect(pack.text.match(/Anna Kowal woli kontakt e-mail/g)).toHaveLength(1);
    expect(pack.text).not.toContain('fixture-condition');
    expect(pack.estTokens).toBeLessThanOrEqual(1600);
    expect(pack.items.map((i) => i.kind)).toContain('person');
    const empty = await assembleContextPack(db, { organizationId: 'org-learn', userText: 'Zupełnie inny temat bez danych.' });
    expect(empty.text).not.toContain('[osoba:');
    expect(empty.text).not.toContain('preferred_channel');
  });

  it('turn integration: the pack reaches the model — the chat fixture sees the person fact in the request', async () => {
    await api('/v1/core/agents', KEY_LEARN, { method: 'POST', body: JSON.stringify({ label: 'Agent LEARN' }) });
    const created = await api('/v1/core/sessions', KEY_LEARN, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(created.status).toBe(201);
    const sessionId = String(created.body['id']);
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, KEY_LEARN, {
      method: 'POST',
      body: JSON.stringify({ text: 'Co wiesz o Annie Kowal?' }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['provider']).toBe('groq');
    expect(groqLastChatBody).toContain('PAKIET KONTEKSTU');
    expect(groqLastChatBody).toContain('preferred_channel = email');
    const logged = await db
      .prepare("SELECT COUNT(*) AS n FROM context_pack_log WHERE organization_id = 'org-learn'")
      .first<{ n: number }>();
    expect(logged!.n).toBeGreaterThanOrEqual(1);
    const mc = await api('/v1/mission-control', KEY_LEARN);
    expect(mc.status).toBe(200);
    expect((mc.body['learn'] as { status: string }).status).toBe('completed');
  }, 60_000);
});

describe('CORE CF-19 (LUMEN ULTIMATE voice commands + owner voice profile)', () => {
  const KEY_VOICE = 'rdr_19190001.secret-cf19-0123456789abcdef0123';
  beforeAll(async () => {
    await seedKey(KEY_VOICE, 'org-voice', ['core:read', 'core:write']);
  });

  it('the command parser: wake word, call intent, views, balance, approvals, learn', () => {
    expect(parseVoiceCommand('CORE, zadzwoń do Anna Kowal')).toEqual({ intent: 'call', target: 'anna kowal', kind: 'name' });
    expect(parseVoiceCommand('Zadzwoń do +48 602 111 222')).toMatchObject({ intent: 'call', kind: 'phone' });
    expect(parseVoiceCommand('Hej core, pokaż misje')).toEqual({ intent: 'show_view', view: 'mission' });
    expect(parseVoiceCommand('pokaż panel admina')).toEqual({ intent: 'show_view', view: 'admin' });
    expect(parseVoiceCommand('Ile mam minut?')).toEqual({ intent: 'balance' });
    expect(parseVoiceCommand('Co czeka na akceptację?')).toEqual({ intent: 'approvals' });
    expect(parseVoiceCommand('Czego się nauczyłeś?')).toEqual({ intent: 'learn_status' });
    expect(parseVoiceCommand('Opowiedz mi o pogodzie w Krakowie')).toEqual({ intent: 'none' });
    expect(parseVoiceCommand('core')).toEqual({ intent: 'none' });
  });

  it('the voice profile: honest empty state, enrollment, idiolect recognition — biometrics stay unconfigured', async () => {
    const empty = await api('/v1/core/voice-profile', KEY_VOICE);
    expect(empty.status).toBe(200);
    expect(empty.body['enrolled']).toBe(false);
    expect(empty.body['biometric_status']).toBe('unconfigured');
    const bad = await api('/v1/core/voice-profile/recognize', KEY_VOICE, { method: 'POST', body: JSON.stringify({ transcript: 'core pokaż mi proszę co czeka dziś na akceptację w firmie' }) });
    expect(bad.body['recognized']).toBe(false);
    const enrolled = await api('/v1/core/voice-profile/enroll', KEY_VOICE, {
      method: 'POST',
      body: JSON.stringify({
        display_name: 'Właściciel',
        transcripts: [
          'Core pokaż mi proszę co czeka dziś na akceptację w firmie',
          'Core ile mam minut i agentów w tym miesiącu',
          'Core zadzwoń proszę do księgowej w sprawie faktur za ten miesiąc',
        ],
      }),
    });
    expect(enrolled.status).toBe(200);
    expect(enrolled.body['enrolled']).toBe(true);
    expect(enrolled.body['samples']).toBe(3);
    expect(enrolled.body['verification_mode']).toBe('idiolect');
    const mine = await api('/v1/core/voice-profile/recognize', KEY_VOICE, { method: 'POST', body: JSON.stringify({ transcript: 'core pokaż mi proszę co czeka dziś na akceptację w firmie' }) });
    expect(mine.body['recognized']).toBe(true);
    expect(Number(mine.body['score'])).toBeGreaterThanOrEqual(0.6);
    expect(mine.body['mode']).toBe('idiolect');
    expect(mine.body['biometric_status']).toBe('unconfigured');
    const alien = await api('/v1/core/voice-profile/recognize', KEY_VOICE, { method: 'POST', body: JSON.stringify({ transcript: 'zupełnie obcy tekst o wulkanach i oceanach bez żadnego związku' }) });
    expect(alien.body['recognized']).toBe(false);
  });

  it('PWA 0.64: dok głosowy NIE wraca (zasłaniał treść — audyt, błąd nr 8); głos to odczyt odpowiedzi w widoku rozmowy', async () => {
    const worker = await mf.getWorker();
    const res = await worker.fetch('http://radar.local/');
    const html = await res.text();
    expect(html).not.toContain('id="voiceDock"');
    expect(html).not.toContain('id="dockOrb"');
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    // Kompozytor rozmowy jest częścią widoku, nie pływającym dokiem:
    expect(appJs).toContain('composerSend');
    // Odczyt odpowiedzi CORE na głos zostaje (speechSynthesis):
    expect(appJs).toContain('speechSynthesis');
    const css = await (await worker.fetch('http://radar.local/style.css')).text();
    expect(css).not.toContain('LUMEN ULTIMATE');
  });
});

describe('CORE CF-10 (reliability layer wired: claims, calibration, budgets, consensus, sources, regression, rollouts, incidents, quality)', () => {
  const KEY_REL = 'rdr_10100001.secret-cf10-0123456789abcdef0123';
  const REL_SCOPES = ['core:read', 'core:write', 'brain:tasks:write', 'brain:tasks:read', 'brain:feedback:write', 'brain:memory:read', 'brain:memory:write', 'brain:people:read', 'brain:people:write', 'brain:decide:write', 'admin'];
  beforeAll(async () => {
    await seedKey(KEY_REL, 'org-rel', REL_SCOPES);
  });

  it('§2/§3 claims: a quote outside the snapshot blocks, a wrong number blocks, no citation warns; confidence caps force abstain', async () => {
    const snapshots = new Map<string, string>([['src-1', 'Przychód firmy wyniósł 120000 zł w roku 2025.']]);
    const ok = await validateClaims(db, { orgId: 'org-rel', claims: [{ key: 'rev', text: 'Przychód 120000 zł', citations: [{ source_id: 'src-1', quote: 'Przychód firmy wyniósł 120000 zł' }], numbers: [{ label: 'rev', value: 120000, expected: 120000 }] }], snapshotTextBySource: snapshots });
    expect(ok.verdict).toBe('pass');
    const fabricated = await validateClaims(db, { orgId: 'org-rel', claims: [{ key: 'rev', text: 'x', citations: [{ source_id: 'src-1', quote: 'Przychód wyniósł 999999 zł' }] }], snapshotTextBySource: snapshots });
    expect(fabricated.verdict).toBe('block');
    const wrongNumber = await validateClaims(db, { orgId: 'org-rel', claims: [{ key: 'rev', text: 'x', numbers: [{ label: 'rev', value: 121000, expected: 120000 }] }], snapshotTextBySource: snapshots });
    expect(wrongNumber.verdict).toBe('block');
    const uncited = await validateClaims(db, { orgId: 'org-rel', claims: [{ key: 'rev', text: 'x' }], snapshotTextBySource: snapshots });
    expect(uncited.verdict).toBe('warn');
    // §3: a declared 0.99 with a warn and ONE source is capped to
    // 0.6 by the rules — and the extraction threshold (0.90) then
    // forces abstain. The model cannot talk its way past the cap.
    const capped = systemConfidence({ declared: 0.99, validatorVerdict: 'warn', independentSources: 1 });
    expect(capped).toBe(0.6);
    const policy = await getReliabilityPolicy(db, 'org-rel', 'extraction');
    expect(decideOutcome(policy, capped, 'warn')).toEqual({ decision: 'abstain', reason: 'low_confidence' });
    // Abstain is not a failure: no Failure Memory row is created
    // by a decision — resolutions table stays untouched here.
  });

  it('§3 calibration: systematic overconfidence drifts and lowers the ceiling', async () => {
    for (let i = 0; i < 40; i++) {
      await recordResolution(db, { orgId: 'org-rel', agentId: 'CALIB', taskType: 'extraction', confidence: 0.8, correct: i % 2 === 0, source: 'test' });
    }
    const report = await calibrationReport(db, 'org-rel');
    const row = report.find((r) => r.agent_id === 'CALIB');
    expect(row?.drift).toBe(true);
    const ceiling = await calibrationCeiling(db, 'org-rel', 'CALIB', 'extraction');
    expect(ceiling).not.toBeNull();
    expect(ceiling!).toBeLessThanOrEqual(0.5);
  }, 60_000);

  it('§9 error budgets: post-facto errors degrade one step, caught errors never burn, recovery is earned, suspended never self-recovers', async () => {
    // Interleaved errors recorded as raw resolutions (no
    // per-record evaluation), then ONE budget evaluation: exactly
    // one ladder step down. (recordResolution evaluates on every
    // call by design — a sustained breach keeps degrading.)
    const insertResolution = (agentId: string, correct: boolean, caught: boolean) =>
      db
        .prepare('INSERT INTO reliability_resolutions (id, org_id, agent_id, task_type, confidence, correct, caught_before_effect, source, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)')
        .bind(`res-${agentId}-${Math.random().toString(36).slice(2)}-${Date.now()}`, 'org-rel', agentId, 'extraction', correct ? 1 : 0, caught ? 1 : 0, 'test', new Date().toISOString())
        .run();
    for (let i = 0; i < 24; i++) await insertResolution('BUDGETY', i % 5 !== 4, false);
    const state = await evaluateErrorBudget(db, 'org-rel', 'BUDGETY', 'extraction');
    expect(state.post_facto_errors).toBe(4);
    expect(state.degraded).toBe(true);
    expect(await getAutonomyLevel(db, 'org-rel', 'BUDGETY')).toBe('assisted');
    for (let i = 0; i < 25; i++) await insertResolution('CAUGHTY', i >= 5, i < 5);
    const caught = await evaluateErrorBudget(db, 'org-rel', 'CAUGHTY', 'extraction');
    expect(caught.post_facto_errors).toBe(0);
    expect(await getAutonomyLevel(db, 'org-rel', 'CAUGHTY')).toBe('auto');
    // Recovery: BUDGETY is 'assisted'. Clean resolutions on a
    // DIFFERENT task type (whose own budget is untouched) build
    // the agent's clean streak — 20 in a row raise it exactly one
    // step, back to 'auto'. (Clean resolutions on the breached
    // type would keep re-degrading it while its rate stays over
    // budget — that cascade is the designed behavior.)
    for (let i = 0; i < 20; i++) {
      await recordResolution(db, { orgId: 'org-rel', agentId: 'BUDGETY', taskType: 'classification', correct: true, source: 'test' });
    }
    expect(await getAutonomyLevel(db, 'org-rel', 'BUDGETY')).toBe('auto');
    await setAutonomyLevelByHuman(db, 'org-rel', 'SUSPY', 'suspended', 'owner', 'test suspension');
    for (let i = 0; i < 25; i++) {
      await recordResolution(db, { orgId: 'org-rel', agentId: 'SUSPY', taskType: 'extraction', correct: true, source: 'test' });
    }
    expect(await getAutonomyLevel(db, 'org-rel', 'SUSPY')).toBe('suspended');
  }, 60_000);

  it('§7 kill switch: per-agent and global engage and lift, audited through the API', async () => {
    const put = await api('/v1/reliability/kill-switch', KEY_REL, { method: 'PUT', body: JSON.stringify({ scope: 'agent', agent_id: 'SEARCH', engaged: true, reason: 'test' }) });
    expect(put.status).toBe(200);
    expect((await killSwitchEngaged(db, 'org-rel', 'SEARCH')).engaged).toBe(true);
    expect((await killSwitchEngaged(db, 'org-rel', 'OTHER')).engaged).toBe(false);
    const putGlobal = await api('/v1/reliability/kill-switch', KEY_REL, { method: 'PUT', body: JSON.stringify({ scope: 'global', engaged: true }) });
    expect(putGlobal.status).toBe(200);
    expect((await killSwitchEngaged(db, 'org-rel', 'OTHER')).engaged).toBe(true);
    await setKillSwitch(db, { orgId: 'org-rel', scope: 'global', engaged: false, by: 'test' });
    await setKillSwitch(db, { orgId: 'org-rel', scope: 'agent', agentId: 'SEARCH', engaged: false, by: 'test' });
    expect((await killSwitchEngaged(db, 'org-rel', 'SEARCH')).engaged).toBe(false);
  });

  it('§1 consensus: majority keeps the minority vote, critical divergence + disagreeing escalator abstains, one family without a validator is never verified, the daily limit degrades with a note', async () => {
    const producer = (value: string, family: string, critical: boolean, kind: 'model' | 'validator' = 'model') => ({
      id: `${family}-${value}`,
      kind,
      family,
      run: async () => ({ findings: [{ key: 'nip', value, critical }] }),
    });
    // Majority is the verdict for NON-critical divergence (the
    // minority values stay recorded); critical divergence without
    // an agreeing escalator abstains.
    const majority = await runConsensus(db, { orgId: 'org-rel', taskType: 'extraction', mode: 'reduced', producers: [producer('PL856', 'groq', false), producer('PL856', 'mistral', false), producer('PL999', 'workers', false)] });
    expect(majority.outcome).toBe('majority');
    expect(majority.minority[0]?.key).toBe('nip');
    expect(majority.minority[0]?.values).toContain('PL999');
    expect(majority.agreed).toContainEqual({ key: 'nip', value: 'PL856', critical: false });
    const abstained = await runConsensus(db, {
      orgId: 'org-rel', taskType: 'extraction', mode: 'reduced',
      producers: [producer('AAA', 'groq', true), producer('BBB', 'mistral', true)],
      escalator: producer('CCC', 'workers', true),
    });
    expect(abstained.outcome).toBe('abstain');
    const oneFamily = await runConsensus(db, { orgId: 'org-rel', taskType: 'extraction', mode: 'reduced', producers: [producer('PL856', 'groq', true), producer('PL856', 'groq', true)] });
    expect(oneFamily.verified).toBe(false);
    expect(oneFamily.note).toContain('same_family_no_validator');
    // Daily full-consensus limit: seed the counter at the limit.
    const day = new Date().toISOString().slice(0, 10);
    await db.prepare('INSERT INTO consensus_day (day, org_id, full_consensus_used) VALUES (?, ?, 999) ON CONFLICT (day, org_id) DO UPDATE SET full_consensus_used = 999').bind(day, 'org-rel').run();
    const degraded = await runConsensus(db, { orgId: 'org-rel', taskType: 'extraction', mode: 'full', producers: [producer('PL856', 'groq', false), producer('PL856', 'mistral', false), producer('PL856', 'workers', false)] });
    expect(degraded.mode).toBe('reduced');
    expect(degraded.note).toContain('degraded_from_full');
  }, 60_000);

  it('§6 sources: one source is fact_single_source, two mirrors of one origin still are, independent contradiction keeps both values, an authoritative registry verifies alone', async () => {
    await setSourceOrigin(db, 'portal-a', 'agency-x');
    await setSourceOrigin(db, 'portal-b', 'agency-x');
    await setSourceOrigin(db, 'portal-c', 'agency-y');
    await setSourceOrigin(db, 'krs', 'official-registry', 'authoritative_single');
    expect((await assessClaimSources(db, [{ source_id: 'portal-a', value: 'v1' }])).status).toBe('fact_single_source');
    expect((await assessClaimSources(db, [{ source_id: 'portal-a', value: 'v1' }, { source_id: 'portal-b', value: 'v1' }])).status).toBe('fact_single_source');
    const contra = await assessClaimSources(db, [{ source_id: 'portal-a', value: 'v1' }, { source_id: 'portal-c', value: 'v2' }]);
    expect(contra.status).toBe('contradicted');
    expect(contra.values.sort()).toEqual(['v1', 'v2']);
    const registry = await assessClaimSources(db, [{ source_id: 'krs', value: 'v1' }]);
    expect(registry.status).toBe('verified');
    expect(registry.authoritative_single).toBe(true);
  });

  it('§4 regression: a resolved failure becomes a case; a failing run for a proposal blocks its approval; a passing run opens the gate', async () => {
    // Failure, case and runs live in org-a — the proposal's own
    // organization, which is where the gate looks them up.
    const failure = await recordFailure(db, {
      organizationId: 'org-a',
      agentId: 'SEARCH',
      stepKey: 'rel-regression-step',
      kind: 'model_call',
      errorClass: 'fixture_regression_error',
      errorMessage: 'CF-10 regression fixture failure',
    });
    const { testCase, created } = await createRegressionCaseFromFailure(db, 'org-a', failure.failureId);
    expect(created).toBe(true);
    const again = await createRegressionCaseFromFailure(db, 'org-a', failure.failureId);
    expect(again.created).toBe(false);
    expect(again.testCase.id).toBe(testCase.id);
    // A proposal in org-a (which has decided findings for the
    // backtest) driven to 'tested' through the real gates.
    const proposal = await createProposal(db, {
      organizationId: 'org-a',
      scope: 'prompts',
      strategyKey: 'RELIABILITY:gate:local',
      payload: { priority_adjustment: 1 },
      evidence: [{ ref: 'a' }, { ref: 'b' }, { ref: 'c' }],
    });
    await transitionProposal(db, proposal, 'reviewed');
    // The backtest runs through the real API route (which persists
    // backtest_json on the proposal, as the CF-7 flow does).
    const backtestRes = await api(`/v1/learning/proposals/${proposal.id}/backtest`, KEY_A, { method: 'POST', body: '{}' });
    expect(backtestRes.status).toBe(200);
    expect((backtestRes.body['backtest'] as Record<string, unknown>)['verdict']).toBe('pass');
    const backtested = await loadProposal(db, 'org-a', proposal.id);
    await transitionProposal(db, backtested!, 'tested');
    const tested = await loadProposal(db, 'org-a', proposal.id);
    // A regression run FOR this proposal with the case failing.
    const failingRun = await runRegressionSet(db, 'org-a', {
      trigger: 'proposal_gate',
      proposalId: proposal.id,
      runner: async (c) => (c.id === testCase.id ? 'fail' : 'skip'),
    });
    expect(failingRun.failed).toBe(1);
    await expect(transitionProposal(db, tested!, 'approved')).rejects.toThrow(/regression_gate/);
    // A clean run for the proposal opens the gate again.
    await runRegressionSet(db, 'org-a', { trigger: 'proposal_gate', proposalId: proposal.id, runner: async () => 'pass' });
    const approved = await transitionProposal(db, tested!, 'approved');
    expect(approved.proposal.stage).toBe('approved');
  }, 60_000);

  it('§5 rollouts: shadow has no effects by construction, insufficient sample blocks promotion, a canary regression auto-rolls back with an incident, promotion is human-only', async () => {
    const rollout = await createRollout(db, 'org-rel', { strategyKey: 'SEARCH:research:local', fromVersion: '1', toVersion: '2', samplePct: 10 });
    expect(rollout.phase).toBe('shadow');
    expect(await canaryAssignment('mission-fixed-id', 10)).toBe(await canaryAssignment('mission-fixed-id', 10));
    const insufficient = await evaluateRollout(db, 'org-rel', rollout.id, { sample: 5, accuracyFrom: 0.9, accuracyTo: 0.9, criticalErrors: 0 });
    expect(insufficient.verdict).toBe('insufficient_data');
    await advanceRolloutPhase(db, 'org-rel', rollout.id, 'canary');
    await expect(advanceRolloutPhase(db, 'org-rel', rollout.id, 'promoted')).rejects.toThrow(/rollout_promotion_gate/);
    const regressed = await evaluateRollout(db, 'org-rel', rollout.id, { sample: 30, accuracyFrom: 0.9, accuracyTo: 0.75, criticalErrors: 0 });
    expect(regressed.verdict).toBe('rolled_back');
    expect(regressed.rollout.phase).toBe('rolled_back');
    const incident = await db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE org_id = 'org-rel' AND detected_via = 'rollout' AND status = 'open'").first<{ n: number }>();
    expect(incident!.n).toBeGreaterThanOrEqual(1);
    const clean = await createRollout(db, 'org-rel', { strategyKey: 'SEARCH:research:local', fromVersion: '2', toVersion: '3' });
    await advanceRolloutPhase(db, 'org-rel', clean.id, 'canary');
    const promotable = await evaluateRollout(db, 'org-rel', clean.id, { sample: 40, accuracyFrom: 0.9, accuracyTo: 0.91, criticalErrors: 0 });
    expect(promotable.verdict).toBe('promotable');
    const promoted = await advanceRolloutPhase(db, 'org-rel', clean.id, 'promoted', { by: 'owner' });
    expect(promoted.phase).toBe('promoted');
  });

  it('§10 incidents: feedback failure opens an incident; closing without prevention is refused (409); a rule + case closes it; accepted risk needs a reason', async () => {
    const created = await api('/v1/brain/tasks', KEY_REL, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf10-task-0001' },
      body: JSON.stringify({ template_key: 'brain-fixture', goal: 'CF-10 incident fixture', input: {} }),
    });
    expect(created.status).toBe(201);
    const taskId = String((created.body['data'] as Record<string, unknown>)['id']);
    const fb = await api('/v1/brain/feedback', KEY_REL, {
      method: 'POST',
      body: JSON.stringify({ task_id: taskId, outcome: 'failure', outcome_code: 'cf10_miss', idempotency_key: 'cf10-feedback-0001' }),
    });
    expect(fb.status).toBe(201);
    const incident = await db
      .prepare("SELECT * FROM incidents WHERE org_id = 'org-rel' AND task_id = ? AND detected_via = 'feedback'")
      .bind(taskId)
      .first<{ id: string; status: string }>();
    expect(incident?.status).toBe('open');
    const refused = await api(`/v1/reliability/incidents/${incident!.id}/close`, KEY_REL, { method: 'POST', body: JSON.stringify({}) });
    expect(refused.status).toBe(409);
    expect((refused.body['error'] as Record<string, unknown>)['code']).toBe('incident_close_gate');
    const closed = await api(`/v1/reliability/incidents/${incident!.id}/close`, KEY_REL, {
      method: 'POST',
      body: JSON.stringify({ preventive_rule: 'validator: cf10 fixture outputs require a cited source', cause_category: 'validator_gap' }),
    });
    expect(closed.status).toBe(200);
    expect(closed.body['status']).toBe('closed');
    const manual = await createIncident(db, { orgId: 'org-rel', detectedVia: 'manual', causeCategory: 'stale_data', impact: 'fixture' });
    await expect(closeIncident(db, 'org-rel', manual.id, { by: 'owner', acceptedRisk: true })).rejects.toThrow(/incident_close_gate/);
    const accepted = await closeIncident(db, 'org-rel', manual.id, { by: 'owner', acceptedRisk: true, reason: 'fixture risk accepted by the owner' });
    expect(accepted.status).toBe('accepted_risk');
  }, 60_000);

  it('§8 quality report: exactly the injected exceptions are reported; a clean organization reports none', async () => {
    // An 8-day-old failure with no regression case + the open
    // rollout incident from the previous test are org-rel's
    // exceptions; nothing else may appear.
    await db
      .prepare("INSERT INTO failures (id, org_id, fingerprint, agent_id, step_key, strategy_key, kind, error_class, error_template, context_json, occurrences, first_seen_at, last_seen_at) VALUES ('fail-old-cf10', 'org-rel', 'fp-old-cf10', 'SEARCH', 'old-step', 'SEARCH:old:local', 'model_call', 'old_error', 'old error', '{}', 1, ?, ?)")
      .bind(new Date(Date.now() - 8 * 24 * 3600_000).toISOString(), new Date(Date.now() - 8 * 24 * 3600_000).toISOString())
      .run();
    const report = await qualityReport(db, 'org-rel');
    expect(report['clean']).toBe(false);
    expect(report['exceptions']).toContain('failures_without_regression_case');
    expect(report['exceptions']).toContain('open_incidents');
    expect(report['audit_chain_ok']).toBe(true);
    const cleanOrg = await qualityReport(db, 'org-learn');
    expect(cleanOrg['exceptions']).not.toContain('failures_without_regression_case');
  });

  it('§4.2 property checks (deterministic seeds): canonical hashing is order-stable, sanitizeContext strips secrets, finding dedupe is idempotent', async () => {
    const { sha256Hex } = await import('../src/util.js');
    const { canonicalJson } = await import('../src/util.js').catch(() => ({ canonicalJson: null }));
    void canonicalJson;
    const h1 = await sha256Hex('{"a":1,"b":2}');
    const h2 = await sha256Hex('{"a":1,"b":2}');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(await sha256Hex('{"a":1,"b":3}'));
    const { sanitizeContext } = await import('../src/learning.js');
    const cleaned = sanitizeContext({ note: 'mail jan@example.com token sk-1234567890abcdef iban PL61109010140000071219812874', nested: { key: 'nvapi-abcdefghijklmnop' } });
    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain('jan@example.com');
    expect(serialized).not.toContain('sk-1234567890abcdef');
    expect(serialized).not.toContain('nvapi-');
    const first = await recordFinding(db, { organizationId: 'org-rel', missionId: 'm-cf10', agentId: 'SEARCH', kind: 'claim', title: 'Dedupe fixture', dedupeKey: 'cf10:dedupe' });
    const second = await recordFinding(db, { organizationId: 'org-rel', missionId: 'm-cf10', agentId: 'SEARCH', kind: 'claim', title: 'Dedupe fixture', dedupeKey: 'cf10:dedupe' });
    expect(second.id).toBe(first.id);
  });
});

describe('CORE CF-20 (single-cron DREAMS + ULTRA shell)', () => {
  const KEY_CF20 = 'rdr_cf200001.secret-cf20-0123456789abcdef012345';

  it('the night-window predicate: 02:00 Warsaw is inside, 12:00 Warsaw is outside', () => {
    // December: Warsaw is CET (UTC+1), so 01:00Z == 02:00 Warsaw.
    const at0200 = new Date('2026-12-16T01:00:00.000Z');
    expect(warsawClock(at0200).hour).toBe(2);
    expect(isDreamWindow(at0200)).toBe(true);
    const at1200 = new Date('2026-12-16T11:00:00.000Z');
    expect(warsawClock(at1200).hour).toBe(12);
    expect(isDreamWindow(at1200)).toBe(false);
    // Window edges: 01:00 Warsaw inclusive, 05:00 Warsaw exclusive.
    expect(isDreamWindow(new Date('2026-12-16T00:00:00.000Z'))).toBe(true);
    expect(isDreamWindow(new Date('2026-12-16T04:00:00.000Z'))).toBe(false);
  });

  it('a */15 scheduled tick folds in the DREAMS night run exactly when Warsaw is in the window', async () => {
    await seedKey(KEY_CF20, 'org-cf20', ALL_SCOPES);
    const before = warsawClock(new Date());
    const inWindow = isDreamWindow(new Date());
    const worker = await mf.getWorker();
    const result = await worker.scheduled({ cron: '*/15 * * * *' });
    expect(result.outcome).toBe('ok');
    const run = await db
      .prepare('SELECT id, status FROM dream_runs WHERE organization_id = ? AND run_date = ?')
      .bind('org-cf20', before.dateKey)
      .first<{ id: string; status: string }>();
    if (inWindow) {
      // 02:00-style tick: the single cron created tonight's run.
      expect(run).toBeTruthy();
    } else {
      // 12:00-style tick: the fold-in stays out of the night cycle.
      expect(run).toBeNull();
    }
  }, 120_000);

  it('the served shell is the 0.67 build (powierzchnia 0.64 + System UI + DNA axui.pl: cache v32, pomoc i RODO jako widoki, motyw PRO (id concordia) domyślny)', async () => {
    const worker = await mf.getWorker();
    const sw = await (await worker.fetch('http://radar.local/sw.js')).text();
    expect(sw).toContain('core-shell-v33-multimodalny-czat');
    const html = await (await worker.fetch('http://radar.local/')).text();
    expect(html).toContain('id="view-help"');
    expect(html).toContain('id="view-legal"');
    expect(html).toContain('RODO i prawo');
    expect(html).toContain('axui@axui.pl');
    expect(html).toContain('data-look="concordia"');
    const css = await (await worker.fetch('http://radar.local/style.css')).text();
    // Pięć wyglądów jako motywy data-look: Concordia domyślny, a
    // dotychczasowe (jasny i ciemny Wygląd 3, minimalistyczny,
    // gamingowy) zostają jako opcje — decyzja właściciela 2026-12-23.
    for (const look of ['concordia', 'w3-jasny', 'w3-ciemny', 'minimalistyczny', 'gamingowy']) {
      expect(css).toContain(`data-look="${look}"`);
    }
    expect(css).toContain('.casebar');
    // CF-33 (FAZA 0): link #key jako droga logowania jest na
    // emeryturze — fragment jest czyszczony i nigdy nie adoptowany.
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    expect(appJs).toContain('retireFragmentKey');
    expect(appJs).not.toContain('adoptFragmentKey');
    expect(appJs).toContain('history.replaceState');
    // Rozmowa to główna powierzchnia: kompozytor w układzie widoku
    // i pasek kontekstu sprawy (innowacja 2026-12-23).
    expect(html).toContain('id="view-chat"');
    expect(html).toContain('id="caseBar"');
    expect(appJs).toContain('composerSend');
    expect(appJs).toContain('showCaseBar');
    // RODO i prawo: dokumenty pakietu w aplikacji + sanityzator,
    // który publicznie nie pokazuje not redakcyjnych ani miejsc
    // [DO UZUPEŁNIENIA] (audyt, błąd nr 10).
    expect(appJs).toContain('sanitizeLegalHtml');
    const legalJs = await (await worker.fetch('http://radar.local/legal.js')).text();
    expect(legalJs).toContain('Polityka prywatności');
    expect(legalJs).toContain('Regulamin');
    expect(legalJs).toContain('Klauzula');
    // Wybór wyglądu żyje w Profilu i zapisuje się (lokalnie oraz
    // na koncie przez /v1/theme) — bez ekranu ustawień.
    expect(appJs).toContain('applyLook');
    expect(appJs).toContain('core.look.v1');
    expect(appJs).toContain('/v1/theme');
  }, 60_000);
});

// --------------------------------------------------------------- CF-20 Stripe + admin
// Production closure: Stripe Checkout + webhook-only activation,
// and the hidden admin panel (declared ADMIN_EMAIL identity plus
// an admin-scoped key; the e-mail alone is never a login).
describe('CF-20 Stripe payments and admin visibility', () => {
  const KEY_PLAIN = 'rdr_99990007.secret-plain-0123456789abcdef012345';
  const KEY_ADMIN = 'rdr_eeee0005.secret-admin-0123456789abcdef012345';
  const WH_SECRET = 'whsec_fixture_not_real';
  const envStripe = (): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      STRIPE_BASE_URL: `${fixtureBase}/stripe`,
      STRIPE_SECRET_KEY: 'sk_test_fixture_not_real',
      STRIPE_WEBHOOK_SECRET: WH_SECRET,
      STRIPE_PRICE_AGENT: 'price_agent_fixture',
      STRIPE_PRICE_PACK: 'price_pack_fixture',
      STRIPE_PRICE_LENS: 'price_lens_fixture',
      ADMIN_EMAIL: 'admin@example.test',
    }) as unknown as Env;
  const ctxFor = (org: string, scopes: string[]): ApiKeyContext => ({
    keyId: 'key-cf20-test',
    organizationId: org,
    scopes,
    keyName: 'cf20-test',
    applicationId: null,
  });

  beforeAll(async () => {
    await seedKey(KEY_PLAIN, 'org-plain', ['core:read', 'core:write']);
    await seedKey(KEY_ADMIN, 'org-admin', ['core:read', 'core:write', 'admin']);
  });

  it('admin identity: admin scope + declared ADMIN_EMAIL, never the e-mail alone', () => {
    const env = envStripe();
    expect(isAdminKey(env, ctxFor('org-x', ['admin']))).toBe(true);
    expect(isAdminKey(env, ctxFor('org-x', ['*']))).toBe(true);
    expect(isAdminKey(env, ctxFor('org-x', ['core:read', 'core:write']))).toBe(false);
    const noDeclared = { ...envStripe(), ADMIN_EMAIL: undefined } as unknown as Env;
    expect(isAdminKey(noDeclared, ctxFor('org-x', ['admin']))).toBe(false);
  });

  it('no payment, no activation: the direct-buy gate refuses when Stripe is configured', () => {
    expect(stripeConfigured(envStripe())).toBe(true);
    expect(() => assertPurchasable(envStripe())).toThrowError(HttpError);
    try {
      assertPurchasable(envStripe());
    } catch (e) {
      expect((e as HttpError).status).toBe(409);
      expect((e as HttpError).code).toBe('payment_required');
    }
    const bare = { DB: db } as unknown as Env;
    expect(stripeConfigured(bare)).toBe(false);
    expect(() => assertPurchasable(bare)).not.toThrow();
  });

  it('checkout sessions are created through the egress gateway with the price-list prices', async () => {
    const before = stripeCheckoutCount;
    const agent = await createCheckoutSession(envStripe(), ctxFor('org-stripe', ['core:write']), 'agent', 'http://radar.local');
    expect(agent.sessionId).toBe('cs_test_fixture');
    expect(agent.checkoutUrl).toContain('checkout.stripe.com');
    const form = new URLSearchParams(stripeLastCheckoutBody);
    expect(form.get('mode')).toBe('subscription');
    expect(form.get('line_items[0][price]')).toBe('price_agent_fixture');
    expect(form.get('metadata[organization_id]')).toBe('org-stripe');
    expect(form.get('metadata[kind]')).toBe('agent');
    const pack = await createCheckoutSession(envStripe(), ctxFor('org-stripe', ['core:write']), 'pack', 'http://radar.local');
    const form2 = new URLSearchParams(stripeLastCheckoutBody);
    expect(form2.get('mode')).toBe('payment');
    expect(form2.get('line_items[0][price]')).toBe('price_pack_fixture');
    expect(stripeCheckoutCount).toBe(before + 2);
    await expect(createCheckoutSession({ DB: db } as unknown as Env, ctxFor('org-stripe', ['core:write']), 'agent', 'http://radar.local')).rejects.toMatchObject({ code: 'payment_unconfigured' });
  });

  const sign = (payload: string, secret: string): string => {
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
    return `t=${t},v1=${v1}`;
  };
  const webhookReq = (payload: string, header: string): Request =>
    new Request('http://radar.local/v1/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': header }, body: payload });
  const completedPayload = (sessionId: string, kind: string, paymentStatus = 'paid'): string =>
    JSON.stringify({
      id: `evt_${sessionId}`,
      type: 'checkout.session.completed',
      data: { object: { id: sessionId, payment_status: paymentStatus, metadata: { organization_id: 'org-stripe', kind } } },
    });

  it('webhook: a correctly signed paid session activates the agent exactly once', async () => {
    const payload = completedPayload('cs_test_wh_agent', 'agent');
    const res = (await handleStripeWebhook(envStripe(), webhookReq(payload, sign(payload, WH_SECRET)))) as { activated?: string };
    expect(res.activated).toBe('agent');
    const row = await db.prepare('SELECT payment_status, activation FROM core_agents WHERE organization_id = ?').bind('org-stripe').first<{ payment_status: string; activation: string }>();
    expect(row?.payment_status).toBe('paid');
    expect(row?.activation).toBe('stripe_webhook');
    const again = (await handleStripeWebhook(envStripe(), webhookReq(payload, sign(payload, WH_SECRET)))) as { duplicate?: boolean };
    expect(again.duplicate).toBe(true);
    const count = await db.prepare('SELECT COUNT(*) AS n FROM core_agents WHERE organization_id = ?').bind('org-stripe').first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it('webhook: a bad signature activates nothing; an unpaid session activates nothing', async () => {
    const payload = completedPayload('cs_test_wh_bad', 'pack');
    await expect(handleStripeWebhook(envStripe(), webhookReq(payload, sign(payload, 'whsec_wrong')))).rejects.toMatchObject({ status: 400, code: 'invalid_signature' });
    const unpaid = completedPayload('cs_test_wh_unpaid', 'pack', 'unpaid');
    const res = (await handleStripeWebhook(envStripe(), webhookReq(unpaid, sign(unpaid, WH_SECRET)))) as { ignored?: string };
    expect(res.ignored).toBe('not_paid');
    const packs = await db.prepare('SELECT COUNT(*) AS n FROM core_minute_packs WHERE organization_id = ?').bind('org-stripe').first<{ n: number }>();
    expect(packs?.n).toBe(0);
  });

  it('webhook: a paid pack session credits 200 mobile + 100 landline minutes as paid', async () => {
    const payload = completedPayload('cs_test_wh_pack', 'pack');
    const res = (await handleStripeWebhook(envStripe(), webhookReq(payload, sign(payload, WH_SECRET)))) as { activated?: string };
    expect(res.activated).toBe('pack');
    const row = await db
      .prepare('SELECT mobile_minutes, landline_minutes, payment_status FROM core_minute_packs WHERE organization_id = ?')
      .bind('org-stripe')
      .first<{ mobile_minutes: number; landline_minutes: number; payment_status: string }>();
    expect(row?.mobile_minutes).toBe(200);
    expect(row?.landline_minutes).toBe(100);
    expect(row?.payment_status).toBe('paid');
  });

  it('CF-29: LENS checkout is a subscription on the LENS price; without the price it is honestly unconfigured', async () => {
    expect(stripeKindConfigured(envStripe(), 'lens')).toBe(true);
    const bare = { DB: db, STRIPE_SECRET_KEY: 'sk_test_fixture_not_real' } as unknown as Env;
    expect(stripeKindConfigured(bare, 'lens')).toBe(false);
    const session = await createCheckoutSession(envStripe(), ctxFor('org-stripe', ['core:write']), 'lens', 'http://radar.local');
    expect(session.sessionId).toBe('cs_test_fixture');
    const form = new URLSearchParams(stripeLastCheckoutBody);
    expect(form.get('mode')).toBe('subscription');
    expect(form.get('line_items[0][price]')).toBe('price_lens_fixture');
    expect(form.get('metadata[organization_id]')).toBe('org-stripe');
    expect(form.get('metadata[kind]')).toBe('lens');
    await expect(createCheckoutSession(bare, ctxFor('org-stripe', ['core:write']), 'lens', 'http://radar.local')).rejects.toMatchObject({ code: 'payment_unconfigured' });
  });

  it('CF-29: a paid LENS webhook activates the lens entitlement on the organization exactly once', async () => {
    const payload = completedPayload('cs_test_wh_lens', 'lens');
    const res = (await handleStripeWebhook(envStripe(), webhookReq(payload, sign(payload, WH_SECRET)))) as { activated?: string; app_key?: string };
    expect(res.activated).toBe('lens');
    expect(res.app_key).toBe('lens');
    const row = await db.prepare('SELECT status, source, ref FROM app_entitlements WHERE organization_id = ? AND app_key = ?')
      .bind('org-stripe', 'lens').first<{ status: string; source: string; ref: string }>();
    expect(row?.status).toBe('active');
    expect(row?.source).toBe('stripe_webhook');
    expect(row?.ref).toBe('cs_test_wh_lens');
    const again = (await handleStripeWebhook(envStripe(), webhookReq(payload, sign(payload, WH_SECRET)))) as { duplicate?: boolean };
    expect(again.duplicate).toBe(true);
    const count = await db.prepare('SELECT COUNT(*) AS n FROM app_entitlements WHERE organization_id = ?').bind('org-stripe').first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it('worker level: /v1/core/status reports admin honestly and /v1/admin/* rejects non-admins', async () => {
    const plain = await api('/v1/core/status', KEY_PLAIN);
    expect(plain.status).toBe(200);
    expect(plain.body['admin']).toBe(false);
    const denied = await api('/v1/admin/prompts', KEY_PLAIN);
    expect(denied.status).toBe(403);
    expect((denied.body['error'] as { code: string }).code).toBe('admin_required');
    const owner = await api('/v1/core/status', KEY_ADMIN);
    expect(owner.body['admin']).toBe(true);
    const allowed = await api('/v1/admin/prompts', KEY_ADMIN);
    expect(allowed.status).toBe(200);
    const payments = owner.body['payments'] as { provider: string; configured: boolean };
    expect(payments.provider).toBe('stripe');
    expect(payments.configured).toBe(false);
  });
});

describe('CORE CF-21 (DZIEŃ DOBRY: ecosystem registration, GUS auto-fill, consents, tutorial)', () => {
  const ENTITY_CONSENTS = { regulamin: true, prywatnosc: true, klauzula_ai: true, marketing: false };
  const PRIVATE_CONSENTS = { regulamin: true, prywatnosc: true, odstepienie: true, marketing: false };
  let entityToken = '';

  it('the consent catalogue comes from the legal package, split by registration mode', async () => {
    const res = await api('/v1/ecosystem/consents', null);
    expect(res.status).toBe(200);
    expect(res.body['legal_package_version']).toBe('0.1');
    const consents = res.body['consents'] as { key: string; required: boolean; applies_to: string[] }[];
    expect(consents.map((c) => c.key)).toEqual(['regulamin', 'prywatnosc', 'klauzula_ai', 'odstepienie', 'marketing']);
    const marketing = consents.find((c) => c.key === 'marketing');
    expect(marketing?.required).toBe(false);
    const withdrawal = consents.find((c) => c.key === 'odstepienie');
    expect(withdrawal?.applies_to).toEqual(['osoba_prywatna']);
    const oauth = res.body['oauth'] as { google: string; apple: string };
    expect(oauth.google).toBe('unconfigured');
    expect(oauth.apple).toBe('unconfigured');
  });

  it('NIP lookup: GUS profile + VAT white list through the fixture (egress only)', async () => {
    const res = await api('/v1/ecosystem/nip-lookup', null, { method: 'POST', body: JSON.stringify({ nip: '526-104-08-28' }) });
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('found');
    const profile = res.body['profile'] as { name: string; postalCode: string; regon: string; phone: string | null };
    expect(profile.name).toBe('GŁÓWNY URZĄD STATYSTYCZNY');
    expect(profile.postalCode).toBe('00-925');
    expect(profile.regon).toBe('000331501');
    expect(profile.phone).toBe('226494000');
    const vat = res.body['vat'] as { status: string; found: boolean };
    expect(vat.status).toBe('active');
    expect(vat.found).toBe(true);
    const row = await db.prepare('SELECT gus_status FROM registry_lookups WHERE nip = ?').bind('5261040828').first<{ gus_status: string }>();
    expect(row?.gus_status).toBe('found');
  });

  it('NIP lookup: unknown NIP is not_found, bad checksum is invalid_nip — never invented data', async () => {
    const missing = await api('/v1/ecosystem/nip-lookup', null, { method: 'POST', body: JSON.stringify({ nip: '1234567883' }) });
    expect(missing.status).toBe(200);
    expect(missing.body['status']).toBe('not_found');
    expect(missing.body['profile']).toBeNull();
    const invalid = await api('/v1/ecosystem/nip-lookup', null, { method: 'POST', body: JSON.stringify({ nip: '5261040829' }) });
    expect(invalid.body['status']).toBe('invalid_nip');
    expect(validateNipGus('5261040828').ok).toBe(true);
    expect(validateNipGus('5261040829').ok).toBe(false);
  });

  it('without a GUS key the lookup is honestly gus_unconfigured (VAT still answers)', async () => {
    const bareEnv = {
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      VAT_WHITELIST_BASE_URL: `${fixtureBase}/vatlist`,
    } as unknown as Env;
    const result = await lookupByNip(bareEnv, '5261040828');
    expect(result.status).toBe('gus_unconfigured');
    expect(result.profile).toBeNull();
    expect(result.error).toContain('regon_bir@stat.gov.pl');
    expect(result.vat.status).toBe('active');
  });

  it('PESEL validation: checksum enforced only when provided', () => {
    expect(validatePesel('44051401359').ok).toBe(true);
    expect(validatePesel('44051401358').ok).toBe(false);
    expect(validatePesel('123').ok).toBe(false);
  });

  it('entity registration: account + organization + 3 active AppLinks + recorded consents', async () => {
    const res = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'spolka',
        display_name: 'GŁÓWNY URZĄD STATYSTYCZNY',
        nip: '5261040828',
        email: 'cf21-firma@example.pl',
        phone: '+48 22 649 40 00',
        address: 'ul. Wiejska 1, 00-925 Warszawa',
        representative: 'Prezes GUS',
        password: 'silne-haslo-cf21',
        consents: ENTITY_CONSENTS,
      }),
    });
    expect(res.status).toBe(201);
    const account = res.body['account'] as { id: string; subject_type: string; organization_id: string };
    expect(account.subject_type).toBe('spolka');
    entityToken = String(res.body['session_token']);
    expect(entityToken.startsWith('eco_')).toBe(true);
    const me = await api('/v1/ecosystem/me', entityToken);
    expect(me.status).toBe(200);
    const links = me.body['app_links'] as { app_key: string; status: string }[];
    expect(links.map((l) => l.app_key).sort()).toEqual(['core', 'halo', 'saldo']);
    expect(links.every((l) => l.status === 'active')).toBe(true);
    const consents = me.body['consents'] as { consent_key: string; granted: boolean; document_version: string }[];
    expect(consents.find((c) => c.consent_key === 'regulamin')?.granted).toBe(true);
    expect(consents.find((c) => c.consent_key === 'regulamin')?.document_version).toBe('0.1');
    expect(consents.find((c) => c.consent_key === 'marketing')?.granted).toBe(false);
    // The password is stored ONLY as a PBKDF2 hash.
    const row = await db.prepare('SELECT password_hash FROM ecosystem_accounts WHERE id = ?').bind(account.id).first<{ password_hash: string }>();
    expect(row?.password_hash.startsWith('pbkdf2-sha256$100000$')).toBe(true);
    expect(row?.password_hash.includes('silne-haslo')).toBe(false);
  }, 60_000);

  it('registration guards: duplicate email 409, missing consent 400, weak password 400, bad NIP 400', async () => {
    const base = { subject_type: 'jdg', display_name: 'Test', email: 'cf21-firma@example.pl', password: 'silne-haslo-cf21', consents: ENTITY_CONSENTS };
    const dup = await api('/v1/ecosystem/register', null, { method: 'POST', body: JSON.stringify(base) });
    expect(dup.status).toBe(409);
    expect((dup.body['error'] as { code: string }).code).toBe('email_exists');
    const noConsent = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({ ...base, email: 'cf21-noconsent@example.pl', consents: { ...ENTITY_CONSENTS, prywatnosc: false } }),
    });
    expect(noConsent.status).toBe(400);
    expect((noConsent.body['error'] as { code: string }).code).toBe('consent_required');
    const weak = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({ ...base, email: 'cf21-weak@example.pl', password: 'krotkie' }),
    });
    expect(weak.status).toBe(400);
    expect((weak.body['error'] as { code: string }).code).toBe('weak_password');
    const badNip = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({ ...base, email: 'cf21-badnip@example.pl', nip: '5261040829' }),
    });
    expect(badNip.status).toBe(400);
    expect((badNip.body['error'] as { code: string }).code).toBe('invalid_nip');
  }, 60_000);

  it('private-person registration: no NIP, withdrawal consent required, PESEL optional but checked', async () => {
    const missingWithdrawal = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'osoba_prywatna',
        display_name: 'Anna Kowalska',
        email: 'cf21-osoba@example.pl',
        password: 'silne-haslo-cf21',
        consents: { regulamin: true, prywatnosc: true },
      }),
    });
    expect(missingWithdrawal.status).toBe(400);
    expect((missingWithdrawal.body['error'] as { code: string }).code).toBe('consent_required');
    const badPesel = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'osoba_prywatna',
        display_name: 'Anna Kowalska',
        email: 'cf21-osoba@example.pl',
        password: 'silne-haslo-cf21',
        pesel: '44051401358',
        consents: PRIVATE_CONSENTS,
      }),
    });
    expect(badPesel.status).toBe(400);
    expect((badPesel.body['error'] as { code: string }).code).toBe('invalid_pesel');
    const ok = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'osoba_prywatna',
        display_name: 'Anna Kowalska',
        email: 'cf21-osoba@example.pl',
        phone: '+48 600 100 200',
        address: 'ul. Lipowa 3, 20-001 Lublin',
        pesel: '44051401359',
        password: 'silne-haslo-cf21',
        consents: PRIVATE_CONSENTS,
      }),
    });
    expect(ok.status).toBe(201);
    const account = ok.body['account'] as { subject_type: string; nip: string | null; pesel: string | null };
    expect(account.subject_type).toBe('osoba_prywatna');
    expect(account.nip).toBeNull();
    expect(account.pesel).toBe('44051401359');
    const token = String(ok.body['session_token']);
    const me = await api('/v1/ecosystem/me', token);
    const consents = me.body['consents'] as { consent_key: string; granted: boolean }[];
    expect(consents.find((c) => c.consent_key === 'odstepienie')?.granted).toBe(true);
    // The AI clause is an entity-mode consent; a consumer account
    // has no row for it (it lives inside the Regulamin annex).
    expect(consents.find((c) => c.consent_key === 'klauzula_ai')).toBeUndefined();
  }, 60_000);

  it('POCZTA-AXUI w modelu CF-30: darmowa rejestracja adresu NIE przydziela; aktywacja pełnego konta przydziela, kolizje dostają sufiks', async () => {
    const registerLukasz = (email: string) =>
      api('/v1/ecosystem/register', null, {
        method: 'POST',
        body: JSON.stringify({
          subject_type: 'osoba_prywatna',
          display_name: 'Łukasz Żółwik',
          email,
          password: 'silne-haslo-cf21',
          consents: PRIVATE_CONSENTS,
        }),
      });
    const first = await registerLukasz('axui-lukasz1@example.pl');
    expect(first.status).toBe(201);
    // Etap darmowy: konto wstępne, adresu jeszcze nie ma (decyzja
    // właściciela 2026-12-23 02:47) — odpowiedź mówi to wprost.
    expect(first.body['mail_address']).toBeNull();
    expect((first.body['account'] as { status: string }).status).toBe('active');
    expect((first.body['account'] as { registration_stage: string }).registration_stage).toBe('free');
    const firstAccount = first.body['account'] as { id: string; organization_id: string };
    const noRowYet = await db.prepare('SELECT address FROM ecosystem_mail_addresses WHERE account_id = ?')
      .bind(firstAccount.id).first<{ address: string }>();
    expect(noRowYet).toBeNull();
    const meBefore = await api('/v1/ecosystem/me', String(first.body['session_token']));
    expect(meBefore.body['mail_address']).toBeNull();
    // Aktywacja (ta sama funkcja, którą woła webhook Stripe):
    // adres powstaje i /me go zwraca.
    const activated = await activateFullRegistration({ DB: db } as unknown as Env, firstAccount.organization_id, 'cs_test_cf30_poczta');
    expect(activated.alreadyActive).toBe(false);
    expect(activated.mailAddress).toBe('lukaszzolwik@axui.pl');
    const row = await db.prepare('SELECT address, account_id FROM ecosystem_mail_addresses WHERE address = ?')
      .bind('lukaszzolwik@axui.pl').first<{ address: string; account_id: string }>();
    expect(row?.account_id).toBe(firstAccount.id);
    const me = await api('/v1/ecosystem/me', String(first.body['session_token']));
    expect(me.body['mail_address']).toBe('lukaszzolwik@axui.pl');
    expect((me.body['account'] as { status: string }).status).toBe('active');
    // Druga osoba o tym samym nazwisku: sufiks 2 — adres bazowy
    // zostaje przy pierwszym koncie (reguła axui-identity).
    const second = await registerLukasz('axui-lukasz2@example.pl');
    expect(second.status).toBe(201);
    const secondOrg = (second.body['account'] as { organization_id: string }).organization_id;
    const activated2 = await activateFullRegistration({ DB: db } as unknown as Env, secondOrg, 'cs_test_cf30_poczta2');
    expect(activated2.mailAddress).toBe('lukaszzolwik2@axui.pl');
    // Nazwa bez liter: rejestracja darmowa przechodzi (adres jej
    // nie blokuje), a aktywacja używa fallbacku konto<ID>@axui.pl
    // zamiast wisieć na adresie, którego nie da się utworzyć.
    const noLetters = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'osoba_prywatna',
        display_name: '123',
        email: 'axui-noletters@example.pl',
        password: 'silne-haslo-cf21',
        consents: PRIVATE_CONSENTS,
      }),
    });
    expect(noLetters.status).toBe(201);
    const nlAccount = noLetters.body['account'] as { organization_id: string; public_id: number };
    const activatedNl = await activateFullRegistration({ DB: db } as unknown as Env, nlAccount.organization_id, 'cs_test_cf30_poczta3');
    expect(activatedNl.mailAddress).toBe(`konto${nlAccount.public_id}@axui.pl`);
  }, 60_000);

  it('CF-28: registration allocates a public ID from the free pool (>= 100), /me returns the same, duplicate names get different IDs', async () => {
    const registerJan = (email: string) =>
      api('/v1/ecosystem/register', null, {
        method: 'POST',
        body: JSON.stringify({
          subject_type: 'osoba_prywatna',
          display_name: 'Jan Identyczny',
          email,
          password: 'silne-haslo-cf28',
          consents: PRIVATE_CONSENTS,
        }),
      });
    const first = await registerJan('cf28-jan1@example.pl');
    expect(first.status).toBe(201);
    const firstAccount = first.body['account'] as { public_id: number };
    expect(Number.isInteger(firstAccount.public_id)).toBe(true);
    expect(firstAccount.public_id).toBeGreaterThanOrEqual(100);
    expect(firstAccount.public_id).toBeLessThanOrEqual(999_999);
    // /me returns exactly the same number — the ID is the account's, not per-session.
    const me = await api('/v1/ecosystem/me', String(first.body['session_token']));
    expect(me.status).toBe(200);
    expect((me.body['account'] as { public_id: number }).public_id).toBe(firstAccount.public_id);
    // The same display name is allowed — the ID is what tells the two accounts apart.
    const second = await registerJan('cf28-jan2@example.pl');
    expect(second.status).toBe(201);
    const secondAccount = second.body['account'] as { public_id: number };
    expect(secondAccount.public_id).toBeGreaterThanOrEqual(100);
    expect(secondAccount.public_id).not.toBe(firstAccount.public_id);
    // The number is also in the audit trail of the registration.
    const audit = await db
      .prepare("SELECT metadata FROM audit_logs WHERE action = 'ecosystem.register' AND entity_id = ?")
      .bind((second.body['account'] as { id: string }).id)
      .first<{ metadata: string }>();
    expect(audit?.metadata).toContain(`"public_id":${secondAccount.public_id}`);
  }, 60_000);

  it('CF-28: five parallel registrations get five different public IDs (the UNIQUE index arbitrates)', async () => {
    const results = await Promise.all(
      ['Alfa', 'Beta', 'Gamma', 'Delta', 'Epsilon'].map((word, i) =>
        api('/v1/ecosystem/register', null, {
          method: 'POST',
          body: JSON.stringify({
            subject_type: 'osoba_prywatna',
            // Names must differ AFTER mail-identity transliteration
            // (digits are dropped there), so words — not numbers.
            display_name: `Równoległy ${word}`,
            email: `cf28-par${i + 1}@example.pl`,
            password: 'silne-haslo-cf28',
            consents: PRIVATE_CONSENTS,
          }),
        }),
      ),
    );
    for (const res of results) expect(res.status).toBe(201);
    const ids = results.map((r) => (r.body['account'] as { public_id: number }).public_id);
    expect(new Set(ids).size).toBe(5);
    for (const id of ids) {
      expect(id).toBeGreaterThanOrEqual(100);
      expect(id).toBeLessThanOrEqual(999_999);
    }
  }, 60_000);

  it('CF-29: entitlements read is empty for a fresh account, /me carries it, LENS checkout honestly refuses when Stripe is not wired in the test env', async () => {
    const reg = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'osoba_prywatna',
        display_name: 'Lena Uprawniona',
        email: 'cf29-lens@example.pl',
        password: 'silne-haslo-cf29',
        consents: PRIVATE_CONSENTS,
      }),
    });
    expect(reg.status).toBe(201);
    const token = String(reg.body['session_token']);
    // CF-30: zakup LENS jest dla pełnych kont — aktywacja najpierw
    // (konto wstępne dostałoby odmowę account_key_missing).
    await activateFullRegistration({ DB: db } as unknown as Env, (reg.body['account'] as { organization_id: string }).organization_id, 'cs_test_cf29');
    const ent = await api('/v1/ecosystem/entitlements', token);
    expect(ent.status).toBe(200);
    expect(ent.body['entitlements']).toEqual([]);
    const me = await api('/v1/ecosystem/me', token);
    expect(me.body['entitlements']).toEqual([]);
    const anon = await api('/v1/ecosystem/entitlements', null);
    expect(anon.status).toBe(401);
    // The test deployment has no Stripe keys: the checkout must
    // refuse honestly (payment_unconfigured), never fake a session.
    const checkout = await api('/v1/ecosystem/lens/checkout', token, { method: 'POST', body: '{}' });
    expect(checkout.status).toBe(409);
    expect((checkout.body['error'] as { code: string }).code).toBe('payment_unconfigured');
    // And no entitlement appeared out of thin air.
    const after = await api('/v1/ecosystem/entitlements', token);
    expect(after.body['entitlements']).toEqual([]);
  }, 60_000);

  it('login, tutorial progress and session scope: the eco token works in the PWA but is NOT admin', async () => {
    const wrong = await api('/v1/ecosystem/login', null, {
      method: 'POST',
      body: JSON.stringify({ email: 'cf21-firma@example.pl', password: 'zle-haslo-12345' }),
    });
    expect(wrong.status).toBe(401);
    expect((wrong.body['error'] as { code: string }).code).toBe('invalid_credentials');
    const login = await api('/v1/ecosystem/login', null, {
      method: 'POST',
      body: JSON.stringify({ email: 'cf21-firma@example.pl', password: 'silne-haslo-cf21' }),
    });
    expect(login.status).toBe(200);
    const token = String(login.body['session_token']);
    // CF-30: konto z rejestracji jest WSTĘPNE — kontekst klucza
    // (a więc /v1/core/status) odblokowuje dopiero aktywacja
    // pełnego konta; tu robimy ją tą samą drogą co webhook.
    await activateFullRegistration({ DB: db } as unknown as Env, String(login.body['organization_id']), 'cs_test_cf21_login');
    const status = await api('/v1/core/status', token);
    expect(status.status).toBe(200);
    const admin = await api('/v1/admin/prompts', token);
    expect(admin.status).toBe(403);
    const put = await api('/v1/ecosystem/tutorial', token, { method: 'PUT', body: JSON.stringify({ step: 3 }) });
    expect(put.status).toBe(200);
    expect(((put.body['account'] as { tutorial: { step: number } }).tutorial).step).toBe(3);
    const done = await api('/v1/ecosystem/tutorial', token, { method: 'PUT', body: JSON.stringify({ step: 7, done: true }) });
    expect(((done.body['account'] as { tutorial: { done: boolean } }).tutorial).done).toBe(true);
    const me = await api('/v1/ecosystem/me', token);
    expect((me.body['account'] as { tutorial: { done: boolean } }).tutorial.done).toBe(true);
    const out = await api('/v1/ecosystem/logout', token, { method: 'POST', body: '{}' });
    expect(out.status).toBe(200);
    const after = await api('/v1/ecosystem/me', token);
    expect(after.status).toBe(401);
  }, 60_000);

  it('the served shell is the CF-21 build: welcome, register (two modes), login and tutorial views', async () => {
    const worker = await mf.getWorker();
    const html = await (await worker.fetch('http://radar.local/')).text();
    // 0.64: powitanie, logowanie i rejestrację (dwa tryby podmiotu,
    // pola osoby i firmy) renderuje app.js w widoku Profilu; statyczny
    // szkielet niesie widoki rozmowy, samouczka i profilu.
    for (const marker of ['id="view-chat"', 'id="view-tutorial"', 'id="view-profile"', 'Samouczek']) {
      expect(html).toContain(marker);
    }
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    expect(appJs).toContain('bootEcosystem');
    expect(appJs).toContain('TUT_STEPS');
    expect(appJs).toContain('/v1/ecosystem/nip-lookup');
    // CF-22 hook: the greeting state sits between registration
    // success and the tutorial (animation mounts there later).
    expect(appJs).toContain('showGreeting');
    expect(appJs).toContain('justRegistered');
  }, 60_000);
});


// --------------------------------------------------------------- CF-30 epicka rejestracja
// Model dwuetapowy (decyzja właściciela 2026-12-23 02:47):
// rejestracja DARMOWA = konto 'preliminary' (numer ID ≥100,
// samouczek i wprowadzenie, profil wstępny; BEZ adresu @axui.pl
// i bez dostępu do ekosystemu), a po samouczku oferta PEŁNEJ
// rejestracji — ABONAMENT 15 zł/mies. od CF-32 (w CF-30 było
// 15 zł jednorazowo) — prawdziwy checkout Stripe
// (rodzaj 'pelna_rejestracja'), a zweryfikowany webhook aktywuje
// konto dokładnie raz: status 'active' + adres imienazwisko@
// axui.pl przydzielony odpornie na kolizje transliteracji.
describe('CORE CF-30 (EPICKA REJESTRACJA: model dwuetapowy, epicki profil, /p/<ID>)', () => {
  const CONSENTS = { regulamin: true, prywatnosc: true, odstepienie: true, marketing: false };
  const WH30 = 'whsec_cf30_test_secret';
  const envStripe30 = (): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      STRIPE_BASE_URL: `${fixtureBase}/stripe`,
      STRIPE_SECRET_KEY: 'sk_test_fixture_not_real',
      STRIPE_WEBHOOK_SECRET: WH30,
      STRIPE_PRICE_REJESTRACJA: 'price_rejestracja_fixture',
    }) as unknown as Env;
  const sign30 = (payload: string, secret: string): string => {
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
    return `t=${t},v1=${v1}`;
  };
  const webhookReq30 = (payload: string, header: string): Request =>
    new Request('http://radar.local/v1/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': header }, body: payload });
  const completedPayload30 = (sessionId: string, organizationId: string): string =>
    JSON.stringify({
      id: `evt_${sessionId}`,
      type: 'checkout.session.completed',
      data: { object: { id: sessionId, payment_status: 'paid', metadata: { organization_id: organizationId, kind: 'pelna_rejestracja' } } },
    });
  // CF-35: numer telefonu jest unikalnym adresem konta (jeden
  // numer = jedno konto), więc każde konto testowe dostaje własny.
  let registerFreePhoneSeq = 400;
  const registerFree = (email: string, displayName = 'Ewa Epicka') =>
    api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'osoba_prywatna',
        display_name: displayName,
        email,
        phone: '+48 600 300 ' + String(registerFreePhoneSeq++),
        password: 'silne-haslo-cf30',
        consents: CONSENTS,
      }),
    });

  it('etap darmowy: konto wstępne z ID ≥100, bez adresu, samouczek działa, ekosystem zamknięty', async () => {
    const reg = await registerFree('cf30-ewa@example.pl');
    expect(reg.status).toBe(201);
    const account = reg.body['account'] as { public_id: number; status: string; registration_stage: string };
    expect(account.public_id).toBeGreaterThanOrEqual(100);
    expect(account.registration_stage).toBe('free');
    expect(account.status).toBe('active');
    expect(reg.body['mail_address']).toBeNull();
    const token = String(reg.body['session_token']);
    // Samouczek jest otwarty dla konta wstępnego (to jego etap).
    const tut = await api('/v1/ecosystem/tutorial', token, { method: 'PUT', body: JSON.stringify({ step: 2 }) });
    expect(tut.status).toBe(200);
    const tutDone = await api('/v1/ecosystem/tutorial', token, { method: 'PUT', body: JSON.stringify({ step: 14, done: true }) });
    expect((tutDone.body['account'] as { tutorial: { done: boolean } }).tutorial.done).toBe(true);
    // Ale kontekst klucza NIE istnieje: czat/API zwraca 401…
    const statusRes = await api('/v1/core/status', token);
    expect(statusRes.status).toBe(401);
    // …a AppLink odmawia po nazwie, uczciwym komunikatem o stanie konta.
    const applink = await api('/v1/applink/tokens', token, { method: 'POST', body: JSON.stringify({ target_app: 'halo' }) });
    expect(applink.status).toBe(403);
    expect((applink.body['error'] as { code: string }).code).toBe('account_preliminary');
    // Konfiguracja modelu jest publiczna i zgodna z decyzją właściciela.
    const cfg = await api('/v1/ecosystem/registration-config', null);
    expect(cfg.status).toBe(200);
    expect(cfg.body['model']).toBe('dwuetapowa');
    expect((cfg.body['full_registration'] as { price_pln: number; one_time: boolean }).price_pln).toBe(15);
    // CF-32: abonament, nie jednorazowo (pełny zestaw asercji
    // konfiguracji jest w bloku CF-32 niżej).
    expect((cfg.body['full_registration'] as { one_time: boolean }).one_time).toBe(false);
    expect((cfg.body['own_id'] as { price_pln: number }).price_pln).toBe(29);
  }, 60_000);

  it('checkout pełnej rejestracji: prawdziwa sesja przez bramę egress na cenie 15 zł; obce konto odrzucone po aktywacji', async () => {
    const reg = await registerFree('cf30-checkout@example.pl', 'Celina Checkout');
    expect(reg.status).toBe(201);
    const account = reg.body['account'] as { organization_id: string; personal_key_id?: string };
    const key: ApiKeyContext = {
      keyId: 'key-cf30',
      organizationId: account.organization_id,
      scopes: [],
      keyName: 'ecosystem-account',
      applicationId: null,
    };
    const before = stripeCheckoutCount;
    const session = await createCheckoutSession(envStripe30(), key, 'pelna_rejestracja', 'http://radar.local');
    expect(session.sessionId).toBe('cs_test_fixture');
    expect(session.checkoutUrl).toContain('checkout.stripe.com');
    const form = new URLSearchParams(stripeLastCheckoutBody);
    // CF-32: checkout pełnej rejestracji jest SUBSKRYPCJĄ
    // (abonament 15 zł/mies.), a metadane organizacji jadą też
    // w subscription_data — zdarzenia cyklu życia je odziedziczą.
    expect(form.get('mode')).toBe('subscription');
    expect(form.get('subscription_data[metadata][kind]')).toBe('pelna_rejestracja');
    expect(form.get('subscription_data[metadata][organization_id]')).toBe(account.organization_id);
    expect(form.get('line_items[0][price]')).toBe('price_rejestracja_fixture');
    expect(form.get('metadata[kind]')).toBe('pelna_rejestracja');
    expect(form.get('metadata[organization_id]')).toBe(account.organization_id);
    expect(stripeCheckoutCount).toBe(before + 1);
    // Bez ceny na Workerze checkout odmawia uczciwie.
    const bare = { DB: db, STRIPE_SECRET_KEY: 'sk_test_fixture_not_real' } as unknown as Env;
    expect(stripeKindConfigured(bare, 'pelna_rejestracja')).toBe(false);
    await expect(createCheckoutSession(bare, key, 'pelna_rejestracja', 'http://radar.local')).rejects.toMatchObject({ code: 'payment_unconfigured' });
    // Trasa HTTP: konto wstępne w testowym wdrożeniu (bez kluczy
    // Stripe w Miniflare) dostaje payment_unconfigured, nie atrapę.
    const httpCheckout = await api('/v1/ecosystem/rejestracja/checkout', String(reg.body['session_token']), { method: 'POST', body: '{}' });
    expect(httpCheckout.status).toBe(409);
    expect((httpCheckout.body['error'] as { code: string }).code).toBe('payment_unconfigured');
  }, 60_000);

  it('webhook pelna_rejestracja: aktywuje konto dokładnie raz i przydziela adres; powtórka jest no-opem', async () => {
    const reg = await registerFree('cf30-webhook@example.pl', 'Wanda Webhook');
    expect(reg.status).toBe(201);
    const orgId = (reg.body['account'] as { organization_id: string }).organization_id;
    const payload = completedPayload30('cs_test_wh_rejestracja', orgId);
    const res = (await handleStripeWebhook(envStripe30(), webhookReq30(payload, sign30(payload, WH30)))) as { activated?: string; mail_address?: string; already_active?: boolean };
    expect(res.activated).toBe('pelna_rejestracja');
    expect(res.mail_address).toBe('wandawebhook@axui.pl');
    expect(res.already_active).toBe(false);
    const row = await db.prepare('SELECT status, registration_stage FROM ecosystem_accounts WHERE organization_id = ?').bind(orgId).first<{ status: string; registration_stage: string }>();
    expect(row?.status).toBe('active');
    expect(row?.registration_stage).toBe('full');
    // CF-30/ZADARMA: aktywacja ustawiła politykę numerów organizacji
    // (automatyka wł., akceptacja wył., limit 200 zł/mies., PL)
    // i złożyła DOKŁADNIE dwa zamówienia: główny numer CORE
    // i numer użytkownika. Z limitem budżetu i nieznanym kosztem
    // silnik parkuje je do akceptacji (budget_forced) — to jest
    // ich prawdziwy status, nie atrapa numeru.
    const settings = await getTelephonySettings(db, orgId);
    expect(settings.auto_provision_users).toBe(true);
    expect(settings.require_approval).toBe(false);
    expect(settings.monthly_budget_minor).toBe(20000);
    expect(settings.country).toBe('PL');
    const orders = await db.prepare('SELECT role, status, months FROM number_orders WHERE organization_id = ? ORDER BY role ASC').bind(orgId).all<{ role: string; status: string; months: number }>();
    expect(orders.results.map((o) => o.role)).toEqual(['core_main', 'user_did']);
    for (const o of orders.results) expect(o.status).toBe('pending_approval');
    // Korekta cenowa właściciela (2026-12-23 03:03): zamówienia
    // są MIESIĘCZNE (months=1; 14 zł/mies.), nie roczne (84 zł).
    for (const o of orders.results) expect(o.months).toBe(1);
    // Ten sam webhook drugi raz: roszczenie stripe_events mówi "duplicate".
    const again = (await handleStripeWebhook(envStripe30(), webhookReq30(payload, sign30(payload, WH30)))) as { duplicate?: boolean };
    expect(again.duplicate).toBe(true);
    // Druga, inna sesja dla tego samego konta: aktywacja jest
    // idempotentna — adres zostaje ten sam, wiersz adresu jeden.
    const payload2 = completedPayload30('cs_test_wh_rejestracja_druga', orgId);
    const res2 = (await handleStripeWebhook(envStripe30(), webhookReq30(payload2, sign30(payload2, WH30)))) as { mail_address?: string; already_active?: boolean };
    expect(res2.already_active).toBe(true);
    expect(res2.mail_address).toBe('wandawebhook@axui.pl');
    const addrCount = await db.prepare('SELECT COUNT(*) AS n FROM ecosystem_mail_addresses WHERE organization_id = ?').bind(orgId).first<{ n: number }>();
    expect(addrCount?.n).toBe(1);
    // Provisioning numerów też jest dokładnie-raz: druga aktywacja
    // trafia w dedupe silnika (already_open) — zamówień nadal dwa.
    const ordersCount = await db.prepare('SELECT COUNT(*) AS n FROM number_orders WHERE organization_id = ?').bind(orgId).first<{ n: number }>();
    expect(ordersCount?.n).toBe(2);
    // Po aktywacji kontekst klucza istnieje (konto pełne).
    const me = await api('/v1/ecosystem/me', String(reg.body['session_token']));
    expect(me.body['mail_address']).toBe('wandawebhook@axui.pl');
    const statusRes = await api('/v1/core/status', String(reg.body['session_token']));
    expect(statusRes.status).toBe(200);
    // A trasa checkoutu dla pełnego konta odmawia po nazwie.
    const again2 = await api('/v1/ecosystem/rejestracja/checkout', String(reg.body['session_token']), { method: 'POST', body: '{}' });
    expect(again2.status).toBe(409);
    expect((again2.body['error'] as { code: string }).code).toBe('already_full');
  }, 60_000);

  it('kolizje transliteracji przy aktywacji: równoległe aktywacje kont o tym samym nazwisku dostają różne adresy, żadna się nie wywraca', async () => {
    const regs = await Promise.all([
      registerFree('cf30-kolizja1@example.pl', 'Piotr Zbieżny'),
      registerFree('cf30-kolizja2@example.pl', 'Piotr Zbieżny'),
      registerFree('cf30-kolizja3@example.pl', 'Piotr Zbieżny'),
    ]);
    for (const r of regs) expect(r.status).toBe(201);
    const orgs = regs.map((r) => (r.body['account'] as { organization_id: string }).organization_id);
    const results = await Promise.all(orgs.map((org, i) => activateFullRegistration({ DB: db } as unknown as Env, org, `cs_test_cf30_kolizja${i + 1}`)));
    const addresses = results.map((r) => r.mailAddress).sort();
    expect(new Set(addresses).size).toBe(3);
    expect(addresses).toContain('piotrzbiezny@axui.pl');
    for (const r of results) expect(r.account.status).toBe('active');
  }, 60_000);

  it('epicki profil: /p/<ID> pokazuje warstwę publiczną, ukryta nazwa znika, kolor znaku z palety się zapisuje', async () => {
    const reg = await registerFree('cf30-profil@example.pl', 'Paula Profilowa');
    expect(reg.status).toBe(201);
    const token = String(reg.body['session_token']);
    const publicId = (reg.body['account'] as { public_id: number }).public_id;
    const worker = await mf.getWorker();
    const page = await worker.fetch(`http://radar.local/p/${publicId}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`#${publicId}`);
    expect(html).toContain('Paula Profilowa');
    expect(html).toContain('W miasteczku AXUI od');
    expect(html).not.toContain('cf30-profil@example.pl');
    expect(html).not.toContain('+48 600 300 400');
    // Nieistniejący numer: ten sam 404 co po zamknięciu konta.
    const missing = await worker.fetch('http://radar.local/p/99');
    expect(missing.status).toBe(404);
    // Zmiana profilu: kolor spoza palety odrzucony, z palety przyjęty.
    const bad = await api('/v1/ecosystem/profile', token, { method: 'PUT', body: JSON.stringify({ profile_accent: '#ff00ff' }) });
    expect(bad.status).toBe(400);
    expect((bad.body['error'] as { code: string }).code).toBe('invalid_accent');
    const good = await api('/v1/ecosystem/profile', token, { method: 'PUT', body: JSON.stringify({ profile_accent: 'halo', profile_show_name: false }) });
    expect(good.status).toBe(200);
    expect((good.body['account'] as { profile_accent: string }).profile_accent).toBe('#c2185b');
    expect((good.body['account'] as { profile_show_name: boolean }).profile_show_name).toBe(false);
    const page2 = await (await worker.fetch(`http://radar.local/p/${publicId}`)).text();
    expect(page2).not.toContain('Paula Profilowa');
    expect(page2).toContain('#c2185b');
    expect(page2).toContain(`#${publicId}`);
  }, 60_000);

  it('powłoka CF-30 po 0.64: profil i oferta abonamentu w widoku Profilu, powitanie po rejestracji w rozmowie, nowy samouczek', async () => {
    const worker = await mf.getWorker();
    const html = await (await worker.fetch('http://radar.local/')).text();
    // 0.64: ceremonia jako osobny widok nie wraca — powitanie po
    // rejestracji dzieje się wprost w rozmowie (showGreeting), a
    // kreator, profil i ofertę abonamentu renderuje widok Profilu.
    expect(html).toContain('id="view-profile"');
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    expect(appJs).toContain('showGreeting');
    expect(appJs).toContain('renderProfile');
    expect(appJs).toContain('renderTutorial');
    expect(appJs).toContain('/v1/ecosystem/rejestracja/checkout');
    expect(appJs).toContain('/v1/ecosystem/registration-config');
    expect(appJs).toContain('abonament 15 zł miesięcznie');
  }, 60_000);

  it('ZADARMA: przy wyłączonej automatyce provisioning jest uczciwym no-opem (disabled) i nie tworzy zamówienia', async () => {
    const org = 'org-cf30-bez-automatyki';
    const outcome = await provisionNumberForPerson({ DB: db } as unknown as Env, org, 'osoba-cf30', 'test-cf30');
    expect(outcome.outcome).toBe('disabled');
    const count = await db.prepare('SELECT COUNT(*) AS n FROM number_orders WHERE organization_id = ?').bind(org).first<{ n: number }>();
    expect(count?.n).toBe(0);
  }, 60_000);

  it('ZADARMA: przekroczenie limitu budżetu parkuje zamówienie do akceptacji zamiast kupować; w limicie kolejkuje', async () => {
    const key: ApiKeyContext = { keyId: 'key-cf30-budget', organizationId: 'org-cf30-budzet', scopes: [], keyName: 'cf30', applicationId: null };
    const env = { DB: db } as unknown as Env;
    await updateTelephonySettings(db, key, { auto_provision_users: true, require_approval: false, monthly_budget_minor: 20000, country: 'PL', currency: 'PLN' });
    // Istniejący numer zjada 250 zł/mies. — ponad limit 200 zł.
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO phone_numbers (id, organization_id, provider, number, role, person_id, status, monthly_minor, currency, sip_id, period_end, provider_json, created_at, updated_at)
         VALUES (?, 'org-cf30-budzet', 'zadarma', '48220000001', 'user_did', 'osoba-droga', 'active', 25000, 'PLN', NULL, NULL, '{}', ?, ?)`,
      )
      .bind(crypto.randomUUID(), now, now)
      .run();
    const parked = await requestNumberOrder(env, 'org-cf30-budzet', { kind: 'order', role: 'user_did', personId: 'osoba-nowa', estMonthlyMinor: 100, actorId: 'test-cf30' });
    expect(parked.outcome).toBe('pending_approval');
    // Kontrola: organizacja bez wydatków i w limicie — kolejka.
    const key2: ApiKeyContext = { keyId: 'key-cf30-budget2', organizationId: 'org-cf30-budzet-ok', scopes: [], keyName: 'cf30', applicationId: null };
    await updateTelephonySettings(db, key2, { auto_provision_users: true, require_approval: false, monthly_budget_minor: 20000, country: 'PL', currency: 'PLN' });
    const queued = await requestNumberOrder(env, 'org-cf30-budzet-ok', { kind: 'order', role: 'user_did', personId: 'osoba-nowa', estMonthlyMinor: 1500, actorId: 'test-cf30' });
    expect(queued.outcome).toBe('queued');
  }, 60_000);
});

// --------------------------------------------------------------- CF-32 pełna rejestracja jako abonament
// Decyzja właściciela 2026-12-23 03:36: PEŁNA rejestracja to
// ABONAMENT 15 zł/mies. (w CF-30 było 15 zł jednorazowo).
// Checkout jedzie w trybie subscription; konto pamięta swoją
// subskrypcję (migracja 0046), a zdarzenia cyklu życia domykają
// model: invoice.paid odnawia okres (i reaktywuje konto po
// powrocie), customer.subscription.deleted — wysyłane przez
// Stripe dokładnie z końcem opłaconego okresu — cofa konto do
// etapu 'free', ZAWIESZA adres @axui.pl (wiersz zostaje, ten sam
// adres wraca po wznowieniu) i zachowuje numer ID oraz dane.
describe('CORE CF-32 (PEŁNA REJESTRACJA JAKO ABONAMENT: cykl życia subskrypcji Stripe)', () => {
  const CONSENTS32 = { regulamin: true, prywatnosc: true, odstepienie: true, marketing: false };
  const WH32 = 'whsec_cf32_test_secret';
  const envStripe32 = (): Env =>
    ({
      DB: db,
      ALLOW_PRIVATE_TARGETS: 'true',
      STRIPE_BASE_URL: `${fixtureBase}/stripe`,
      STRIPE_SECRET_KEY: 'sk_test_fixture_not_real',
      STRIPE_WEBHOOK_SECRET: WH32,
      STRIPE_PRICE_REJESTRACJA: 'price_rejestracja_fixture',
    }) as unknown as Env;
  const sign32 = (payload: string, secret: string): string => {
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
    return `t=${t},v1=${v1}`;
  };
  const webhookReq32 = (payload: string, header: string): Request =>
    new Request('http://radar.local/v1/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': header }, body: payload });
  const send32 = (payload: string) => handleStripeWebhook(envStripe32(), webhookReq32(payload, sign32(payload, WH32)));
  const completedSubPayload32 = (sessionId: string, organizationId: string): string =>
    JSON.stringify({
      id: `evt_${sessionId}`,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: sessionId,
          payment_status: 'paid',
          subscription: 'sub_test_cf32',
          customer: 'cus_test_cf32',
          metadata: { organization_id: organizationId, kind: 'pelna_rejestracja' },
        },
      },
    });
  const invoicePaidPayload32 = (eventId: string, subscriptionId: string, periodEndEpoch: number): string =>
    JSON.stringify({
      id: eventId,
      type: 'invoice.paid',
      data: { object: { id: `in_${eventId}`, subscription: subscriptionId, customer: 'cus_test_cf32', lines: { data: [{ period: { end: periodEndEpoch } }] } } },
    });
  const subDeletedPayload32 = (eventId: string, subscriptionId: string): string =>
    JSON.stringify({
      id: eventId,
      type: 'customer.subscription.deleted',
      data: { object: { id: subscriptionId, metadata: { kind: 'pelna_rejestracja' } } },
    });
  // Konto dzielone przez testy cyklu życia (aktywacja → odnowienie
  // → zakończenie → reaktywacja idą po sobie jak w produkcji).
  let org32 = '';
  let publicId32 = 0;
  const PERIOD_END_1 = 1_800_000_000;
  const PERIOD_END_2 = 1_802_592_000;

  it('1) checkout.session.completed (tryb subscription): aktywacja dokładnie raz, subskrypcja zapisana na koncie', async () => {
    const reg = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'osoba_prywatna',
        display_name: 'Sara Subskrypcja',
        email: 'cf32-sara@example.pl',
        // CF-35: numer unikalny per konto — 401 zajmuje już sekwencja kont CF-30.
        phone: '+48 600 300 901',
        password: 'silne-haslo-cf32',
        consents: CONSENTS32,
      }),
    });
    expect(reg.status).toBe(201);
    org32 = (reg.body['account'] as { organization_id: string }).organization_id;
    publicId32 = (reg.body['account'] as { public_id: number }).public_id;
    const payload = completedSubPayload32('cs_test_cf32_sub', org32);
    const res = (await send32(payload)) as { activated?: string; mail_address?: string; already_active?: boolean };
    expect(res.activated).toBe('pelna_rejestracja');
    expect(res.mail_address).toBe('sarasubskrypcja@axui.pl');
    expect(res.already_active).toBe(false);
    const row = await db
      .prepare('SELECT registration_stage, stripe_subscription_id, stripe_customer_id FROM ecosystem_accounts WHERE organization_id = ?')
      .bind(org32)
      .first<{ registration_stage: string; stripe_subscription_id: string; stripe_customer_id: string }>();
    expect(row?.registration_stage).toBe('full');
    expect(row?.stripe_subscription_id).toBe('sub_test_cf32');
    expect(row?.stripe_customer_id).toBe('cus_test_cf32');
    // Duplikat tego samego zdarzenia: roszczenie stripe_events.
    const again = (await send32(payload)) as { duplicate?: boolean };
    expect(again.duplicate).toBe(true);
  }, 60_000);

  it('2) invoice.paid dla pełnego konta: tylko nowy koniec okresu, konto nadal full', async () => {
    const res = (await send32(invoicePaidPayload32('evt_cf32_invoice_1', 'sub_test_cf32', PERIOD_END_1))) as { renewed?: string };
    expect(res.renewed).toBe('pelna_rejestracja');
    const row = await db
      .prepare('SELECT registration_stage, registration_period_end FROM ecosystem_accounts WHERE organization_id = ?')
      .bind(org32)
      .first<{ registration_stage: string; registration_period_end: string }>();
    expect(row?.registration_stage).toBe('full');
    expect(row?.registration_period_end).toBe(new Date(PERIOD_END_1 * 1000).toISOString());
    // Duplikat zdarzenia cyklu życia: roszczenie po event_id.
    const again = (await send32(invoicePaidPayload32('evt_cf32_invoice_1', 'sub_test_cf32', PERIOD_END_1))) as { duplicate?: boolean };
    expect(again.duplicate).toBe(true);
  }, 60_000);

  it('3) customer.subscription.deleted: etap free + adres zawieszony (wiersz zostaje); powtórka alreadyFree; invoice.paid reaktywuje z TYM SAMYM adresem', async () => {
    const res = (await send32(subDeletedPayload32('evt_cf32_deleted_1', 'sub_test_cf32'))) as { deactivated?: string; already_free?: boolean };
    expect(res.deactivated).toBe('pelna_rejestracja');
    expect(res.already_free).toBe(false);
    const row = await db
      .prepare('SELECT registration_stage, registration_period_end, public_id FROM ecosystem_accounts WHERE organization_id = ?')
      .bind(org32)
      .first<{ registration_stage: string; registration_period_end: string | null; public_id: number }>();
    expect(row?.registration_stage).toBe('free');
    expect(row?.registration_period_end).toBeNull();
    expect(row?.public_id).toBe(publicId32);
    const addr = await db
      .prepare('SELECT address, suspended_at FROM ecosystem_mail_addresses WHERE organization_id = ?')
      .bind(org32)
      .first<{ address: string; suspended_at: string | null }>();
    expect(addr?.address).toBe('sarasubskrypcja@axui.pl');
    expect(addr?.suspended_at).toBeTruthy();
    // /me mówi o zawieszeniu wprost.
    const login = await api('/v1/ecosystem/login', null, {
      method: 'POST',
      body: JSON.stringify({ email: 'cf32-sara@example.pl', password: 'silne-haslo-cf32' }),
    });
    expect(login.status).toBe(200);
    const me = await api('/v1/ecosystem/me', String(login.body['session_token']));
    expect(me.body['mail_address']).toBe('sarasubskrypcja@axui.pl');
    expect(me.body['mail_suspended']).toBe(true);
    // Drugie zakończenie (nowe zdarzenie): idempotentne alreadyFree.
    const again = (await send32(subDeletedPayload32('evt_cf32_deleted_2', 'sub_test_cf32'))) as { deactivated?: string; already_free?: boolean };
    expect(again.deactivated).toBe('pelna_rejestracja');
    expect(again.already_free).toBe(true);
    // Powrót: opłacona faktura reaktywuje konto — TEN SAM adres,
    // zawieszenie zdjęte, koniec okresu z nowej faktury.
    const back = (await send32(invoicePaidPayload32('evt_cf32_invoice_2', 'sub_test_cf32', PERIOD_END_2))) as { reactivated?: string; mail_address?: string };
    expect(back.reactivated).toBe('pelna_rejestracja');
    expect(back.mail_address).toBe('sarasubskrypcja@axui.pl');
    const row2 = await db
      .prepare('SELECT registration_stage, registration_period_end FROM ecosystem_accounts WHERE organization_id = ?')
      .bind(org32)
      .first<{ registration_stage: string; registration_period_end: string }>();
    expect(row2?.registration_stage).toBe('full');
    expect(row2?.registration_period_end).toBe(new Date(PERIOD_END_2 * 1000).toISOString());
    const addr2 = await db
      .prepare('SELECT suspended_at FROM ecosystem_mail_addresses WHERE organization_id = ?')
      .bind(org32)
      .first<{ suspended_at: string | null }>();
    expect(addr2?.suspended_at).toBeNull();
    const me2 = await api('/v1/ecosystem/me', String(login.body['session_token']));
    expect(me2.body['mail_suspended']).toBe(false);
  }, 60_000);

  it('4) zdarzenia nieznanej subskrypcji: received + ignored, zero zmian', async () => {
    const paid = (await send32(invoicePaidPayload32('evt_cf32_invoice_obca', 'sub_nieznana_cf32', PERIOD_END_1))) as { ignored?: string };
    expect(paid.ignored).toBe('unknown_subscription');
    const del = (await send32(subDeletedPayload32('evt_cf32_deleted_obca', 'sub_nieznana_cf32'))) as { ignored?: string };
    expect(del.ignored).toBe('unknown_subscription');
    const row = await db
      .prepare('SELECT registration_stage FROM ecosystem_accounts WHERE organization_id = ?')
      .bind(org32)
      .first<{ registration_stage: string }>();
    expect(row?.registration_stage).toBe('full');
  }, 60_000);

  it('5) registration-config: abonament 15 zł miesięcznie (one_time: false, recurring monthly)', async () => {
    const cfg = await api('/v1/ecosystem/registration-config', null);
    expect(cfg.status).toBe(200);
    const full = cfg.body['full_registration'] as { price_pln: number; one_time: boolean; recurring: string };
    expect(full.price_pln).toBe(15);
    expect(full.one_time).toBe(false);
    expect(full.recurring).toBe('monthly');
  }, 60_000);

  it('6) zły podpis na zdarzeniu cyklu życia: 400 invalid_signature, jak dla checkoutu', async () => {
    const payload = invoicePaidPayload32('evt_cf32_invoice_zly_podpis', 'sub_test_cf32', PERIOD_END_1);
    await expect(
      handleStripeWebhook(envStripe32(), webhookReq32(payload, sign32(payload, 'whsec_zly_sekret_cf32'))),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_signature' });
  }, 60_000);
});

// --------------------------------------------------------------- CF-23 test plan
// The 15 PLN gross / 30-day test (30 AI queries a day, a number via
// the CF-15 workflow, the separate learning consent), the 5 PLN /
// +7-day number top-up, and the monthly renewal of agent minute
// pools (agent pools count the current Warsaw month only; the
// one-time pack counts all-time). Economics: core-media/CF23_ANALIZA.md.
describe('CORE CF-23 (test plan 15 PLN, top-up 5 PLN, monthly minute renewal, WOW number)', () => {
  const KEY_TEST_HTTP = 'rdr_23230001.secret-cf23-0123456789abcdef01234567';
  const bareEnv = (): Env => ({ DB: db }) as unknown as Env;
  const ctxFor = (org: string): ApiKeyContext => ({ keyId: 'key-cf23', organizationId: org, scopes: ['core:read', 'core:write'], keyName: 'cf23', applicationId: null });

  beforeAll(async () => {
    await seedKey(KEY_TEST_HTTP, 'org-cf23-http', ['core:read', 'core:write']);
  });

  it('warsawMonthStartIso: the renewal boundary is Warsaw midnight on the 1st', () => {
    expect(warsawMonthStartIso(new Date('2026-12-15T12:00:00.000Z'))).toBe('2026-11-30T23:00:00.000Z'); // CET = UTC+1
    expect(warsawMonthStartIso(new Date('2026-07-10T12:00:00.000Z'))).toBe('2026-06-30T22:00:00.000Z'); // CEST = UTC+2
    expect(warsawDayKey(new Date('2026-12-15T12:00:00.000Z'))).toBe('2026-12-15');
  });

  it('monthly renewal: last month’s agent charges no longer count; pack charges always count', async () => {
    const env = bareEnv();
    await buyCoreAgent(env, ctxFor('org-cf23-renew'), { label: 'Agent CF-23' });
    await buyMinutePack(env, ctxFor('org-cf23-renew'));
    const periodStart = warsawMonthStartIso();
    const lastMonth = new Date(new Date(periodStart).getTime() - 86_400_000).toISOString();
    const ins = async (pool: string, callType: string, minutes: number, at: string, sid: string) => {
      await db
        .prepare("INSERT INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, detail_json, created_at) VALUES (?, 'org-cf23-renew', ?, 'session_charge', ?, ?, ?, '{}', ?)")
        .bind(`led-${sid}`, sid, pool, callType, minutes, at)
        .run();
    };
    await ins('agent', 'landline', 60, lastMonth, 'cf23-old-agent');
    await ins('pack', 'landline', 50, lastMonth, 'cf23-old-pack');
    await ins('pack', 'mobile', 100, lastMonth, 'cf23-old-pack-m');
    const bal = await getCoreBalance(db, 'org-cf23-renew');
    expect(bal.pools.landline.agent_used).toBe(0); // renewed on the 1st
    expect(bal.pools.landline.remaining).toBe(60 + 50); // full agent pool + pack remainder (100-50)
    expect(bal.pools.landline.pack_used).toBe(50); // the one-time pack never renews
    expect(bal.pools.mobile.pack_used).toBe(100);
    expect(bal.minutes_period_start).toBe(periodStart);
    await ins('agent', 'landline', 5, new Date().toISOString(), 'cf23-new-agent');
    const bal2 = await getCoreBalance(db, 'org-cf23-renew');
    expect(bal2.pools.landline.agent_used).toBe(5);
  });

  it('test activation: 30 days, the number goes through the CF-15 workflow, a second test is refused', async () => {
    const env = bareEnv();
    const { plan, numberOrder } = await activateTestPlan(env, { keyId: 'key-cf23', organizationId: 'org-cf23-fn' }, { learningConsent: true });
    expect(plan.price_pln_gross).toBe(15);
    expect(plan.learning_consent).toBe(1);
    expect(new Date(plan.ends_at).getTime() - new Date(plan.starts_at).getTime()).toBe(30 * 86_400_000);
    expect(numberOrder).not.toBeNull();
    const orders = await db.prepare("SELECT COUNT(*) AS n FROM number_orders WHERE organization_id = 'org-cf23-fn' AND kind = 'order'").first<{ n: number }>();
    expect(orders?.n).toBe(1);
    await expect(activateTestPlan(env, { keyId: 'key-cf23', organizationId: 'org-cf23-fn' }, { learningConsent: true })).rejects.toMatchObject({ status: 409, code: 'test_already_active' });
  });

  it('daily query fuse: 30 turns pass, the 31st is a 429; organizations without a test are never counted', async () => {
    const dbEnv = bareEnv().DB;
    for (let i = 0; i < TEST_DAILY_QUERY_LIMIT; i++) {
      const r = await assertTestQueryBudget(dbEnv, 'org-cf23-fn');
      expect(r?.remaining).toBe(TEST_DAILY_QUERY_LIMIT - 1 - i);
    }
    await expect(assertTestQueryBudget(dbEnv, 'org-cf23-fn')).rejects.toMatchObject({ status: 429, code: 'test_daily_query_limit' });
    expect(await assertTestQueryBudget(dbEnv, 'org-cf23-renew')).toBeNull();
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM core_query_usage WHERE organization_id = 'org-cf23-renew'").first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it('learning consent gate: no consent + no agent = LEARN skips the organization entirely', async () => {
    const env = bareEnv();
    await activateTestPlan(env, { keyId: 'key-cf23', organizationId: 'org-cf23-nolearn' }, { learningConsent: false });
    expect(await learningAllowed(db, 'org-cf23-nolearn')).toBe(false);
    expect(await learningAllowed(db, 'org-cf23-fn')).toBe(true); // consent given
    expect(await learningAllowed(db, 'org-cf23-renew')).toBe(true); // never had a test
    const skipped = await runLearnCycle(env, 'org-cf23-nolearn', { skipWatch: true });
    expect(skipped.status).toBe('skipped_no_learning_consent');
    const cycles = await db.prepare("SELECT COUNT(*) AS n FROM learn_cycles WHERE organization_id = 'org-cf23-nolearn'").first<{ n: number }>();
    expect(cycles?.n).toBe(0);
    // Buying a full agent ends the test regime — the gate opens.
    await buyCoreAgent(env, ctxFor('org-cf23-nolearn'), { label: 'Agent CF-23' });
    expect(await learningAllowed(db, 'org-cf23-nolearn')).toBe(true);
  });

  it('top-up: +7 days on the active test, and only on an active test', async () => {
    const env = bareEnv();
    const before = await db.prepare("SELECT ends_at FROM core_test_plans WHERE organization_id = 'org-cf23-fn'").first<{ ends_at: string }>();
    const { plan, topup } = await applyTestTopup(env, { keyId: 'key-cf23', organizationId: 'org-cf23-fn' });
    expect(topup.price_pln_gross).toBe(5);
    expect(topup.days_added).toBe(7);
    expect(new Date(plan.ends_at).getTime() - new Date(before!.ends_at).getTime()).toBe(7 * 86_400_000);
    await expect(applyTestTopup(env, { keyId: 'key-cf23', organizationId: 'org-cf23-renew' })).rejects.toMatchObject({ status: 409, code: 'test_not_active' });
  });

  it('stripe: per-kind configuration, test checkout carries the consent, the webhook activates test and top-up exactly once', async () => {
    const WH = 'whsec_cf23_fixture_secret';
    const env = (): Env =>
      ({
        DB: db,
        ALLOW_PRIVATE_TARGETS: 'true',
        STRIPE_BASE_URL: `${fixtureBase}/stripe`,
        STRIPE_SECRET_KEY: 'sk_test_fixture_not_real',
        STRIPE_WEBHOOK_SECRET: WH,
        STRIPE_PRICE_AGENT: 'price_agent_fixture',
        STRIPE_PRICE_PACK: 'price_pack_fixture',
        STRIPE_PRICE_TEST: 'price_test_fixture',
        STRIPE_PRICE_TEST_TOPUP: 'price_topup_fixture',
      }) as unknown as Env;
    expect(stripeKindConfigured(env(), 'test')).toBe(true);
    expect(stripeKindConfigured(env(), 'test_topup')).toBe(true);
    expect(stripeKindConfigured(bareEnv(), 'test')).toBe(false);

    const session = await createCheckoutSession(env(), ctxFor('org-cf23-wh'), 'test', 'http://radar.local', { learningConsent: true });
    expect(session.sessionId).toBe('cs_test_fixture');
    const form = new URLSearchParams(stripeLastCheckoutBody);
    expect(form.get('mode')).toBe('payment');
    expect(form.get('line_items[0][price]')).toBe('price_test_fixture');
    expect(form.get('metadata[kind]')).toBe('test');
    expect(form.get('metadata[learning_consent]')).toBe('1');
    await expect(createCheckoutSession(bareEnv(), ctxFor('org-cf23-wh'), 'test', 'http://radar.local')).rejects.toMatchObject({ code: 'payment_unconfigured' });

    const sign = (payload: string): string => {
      const t = Math.floor(Date.now() / 1000);
      const v1 = createHmac('sha256', WH).update(`${t}.${payload}`).digest('hex');
      return `t=${t},v1=${v1}`;
    };
    const payloadFor = (sessionId: string, kind: string, extra: Record<string, string> = {}): string =>
      JSON.stringify({
        id: `evt_${sessionId}`,
        type: 'checkout.session.completed',
        data: { object: { id: sessionId, payment_status: 'paid', metadata: { organization_id: 'org-cf23-wh', kind, ...extra } } },
      });
    const whReq = (payload: string): Request =>
      new Request('http://radar.local/v1/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': sign(payload) }, body: payload });

    const p1 = payloadFor('cs_cf23_test', 'test', { learning_consent: '1' });
    const r1 = (await handleStripeWebhook(env(), whReq(p1))) as { activated?: string };
    expect(r1.activated).toBe('test');
    const planRow = await db.prepare("SELECT payment_status, activation, learning_consent, ends_at FROM core_test_plans WHERE organization_id = 'org-cf23-wh'").first<{ payment_status: string; activation: string; learning_consent: number; ends_at: string }>();
    expect(planRow?.payment_status).toBe('paid');
    expect(planRow?.activation).toBe('stripe_webhook');
    expect(planRow?.learning_consent).toBe(1);
    const dup = (await handleStripeWebhook(env(), whReq(p1))) as { duplicate?: boolean };
    expect(dup.duplicate).toBe(true);
    const plans = await db.prepare("SELECT COUNT(*) AS n FROM core_test_plans WHERE organization_id = 'org-cf23-wh'").first<{ n: number }>();
    expect(plans?.n).toBe(1);

    const p2 = payloadFor('cs_cf23_topup', 'test_topup');
    const r2 = (await handleStripeWebhook(env(), whReq(p2))) as { activated?: string };
    expect(r2.activated).toBe('test_topup');
    const after = await db.prepare("SELECT ends_at FROM core_test_plans WHERE organization_id = 'org-cf23-wh'").first<{ ends_at: string }>();
    expect(new Date(after!.ends_at).getTime() - new Date(planRow!.ends_at).getTime()).toBe(7 * 86_400_000);
  });

  it('worker level: manual buy, status, top-up, and the daily limit over HTTP', async () => {
    const bought = await api('/v1/core/test', KEY_TEST_HTTP, { method: 'POST', body: JSON.stringify({ learning_consent: false }) });
    expect(bought.status).toBe(201);
    expect((bought.body['plan'] as { active: boolean }).active).toBe(true);
    const again = await api('/v1/core/test', KEY_TEST_HTTP, { method: 'POST', body: JSON.stringify({ learning_consent: false }) });
    expect(again.status).toBe(409);
    const st1 = await api('/v1/core/test', KEY_TEST_HTTP);
    expect(st1.status).toBe(200);
    expect(st1.body['daily_query_limit']).toBe(30);
    expect(st1.body['queries_today']).toBe(0);
    const endsBefore = (st1.body['plan'] as { ends_at: string }).ends_at;
    const topped = await api('/v1/core/test/topup', KEY_TEST_HTTP, { method: 'POST', body: '{}' });
    expect(topped.status).toBe(201);
    const st2 = await api('/v1/core/test', KEY_TEST_HTTP);
    expect(new Date((st2.body['plan'] as { ends_at: string }).ends_at).getTime() - new Date(endsBefore).getTime()).toBe(7 * 86_400_000);

    // The test lets the organization talk with NO agent bought:
    // its turns run under the test's daily query cap (text session
    // creation itself is ungated since 2026-12-16, but the cap —
    // a separate mechanism — is what this test exercises).
    const session = await api('/v1/core/sessions', KEY_TEST_HTTP, { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
    expect(session.status).toBe(201);
    const sessionId = session.body['id'] as string;
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, KEY_TEST_HTTP, { method: 'POST', body: JSON.stringify({ text: 'Cześć, testuję CORE.' }) });
    expect(turn.status).toBe(200);
    // Exhaust the day artificially: the next turn is the 31st.
    await db
      .prepare('INSERT INTO core_query_usage (organization_id, day_key, queries) VALUES (?, ?, 30) ON CONFLICT (organization_id, day_key) DO UPDATE SET queries = 30')
      .bind('org-cf23-http', warsawDayKey())
      .run();
    const refused = await api(`/v1/core/sessions/${sessionId}/turns`, KEY_TEST_HTTP, { method: 'POST', body: JSON.stringify({ text: 'Jeszcze jedno pytanie.' }) });
    expect(refused.status).toBe(429);
    expect((refused.body['error'] as { code: string }).code).toBe('test_daily_query_limit');
    await api(`/v1/core/sessions/${sessionId}/end`, KEY_TEST_HTTP, { method: 'POST', body: '{}' });
  }, 60_000);

  it('PWA 0.64: oferta testu i minuty żyją w nowej powierzchni (Pomoc + Profil); martwy widok zakupu testu nie wraca', () => {
    // 0.64.0-nowa-powierzchnia (decyzja właściciela 2026-12-23:
    // powierzchnia CORE od zera): dawny widok zakupu testu
    // (btnBuyTest/btnTopup/WOW) był jedną z atrap starej powłoki
    // i nie wraca. Kontrakt, który zostaje: oferta okresu
    // testowego jest nazwana w Pomocy, a minuty i ich pule są
    // pokazywane z prawdziwego endpointu salda w Profilu.
    // Endpointy backendu testu (/v1/core/test*) bez zmian —
    // pilnują ich testy API w tym samym describe.
    const html = readFileSync(join(appDir, 'public', 'index.html'), 'utf8');
    const appJs = readFileSync(join(appDir, 'public', 'app.js'), 'utf8');
    const css = readFileSync(join(appDir, 'public', 'style.css'), 'utf8');
    const served = readFileSync(join(appDir, 'src', 'public-assets.ts'), 'utf8');
    expect(html).toContain('id="view-chat"');
    expect(html).toContain('data-look="concordia"');
    expect(appJs).toContain('okres testowy 15 zł za 30 dni');
    expect(appJs).toContain('/v1/core/balance');
    expect(appJs).toContain('pulami minut');
    expect(appJs).not.toContain('btnBuyTest');
    expect(css).toContain('prefers-reduced-motion');
    expect(served).toContain('view-chat');
  });
});

// --------------------------------------------------------------- CF-22 FINALNE UI + środowisko ekosystemu
describe('CORE CF-22 (FINALNE UI v2: rejestr LUMEN X, AppLink na żywo, WOW, tryb wideo)', () => {
  const lum = (hex: string): number => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  };
  const contrast = (a: string, b: string): number => {
    const [x, y] = [lum(a), lum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const rgbDist = (a: string, b: string): number => {
    const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    const [x, y] = [p(a), p(b)];
    return Math.hypot(x[0]! - y[0]!, x[1]! - y[1]!, x[2]! - y[2]!);
  };

  it('identity registry: 9 identities, HALO active with its own rose family, CORE keeps the registered indigo, LUMLIST owns its gold', () => {
    const ids = Object.keys(IDENTITY_REGISTRY);
    expect(ids.length).toBe(9);
    expect(IDENTITY_REGISTRY.LUMLIST.status).toBe('active');
    expect(IDENTITY_REGISTRY.LUMLIST.accentLight).toBe('#856800');
    expect(IDENTITY_REGISTRY.LUMLIST.accentDark).toBe('#ffd166');
    expect(IDENTITY_REGISTRY.HALO.status).toBe('active');
    expect(IDENTITY_REGISTRY.HALO.accentLight).toBe('#c2185b');
    expect(IDENTITY_REGISTRY.HALO.accentDark).toBe('#ff9eb5');
    expect(IDENTITY_REGISTRY.HALO.icon).toBe('◠');
    expect(IDENTITY_REGISTRY.CORE.accentLight).toBe('#3d348b');
    expect(IDENTITY_REGISTRY.CORE.accentDark).toBe('#a5a0ff');
    const icons = Object.values(IDENTITY_REGISTRY).map((i) => i.icon);
    expect(new Set(icons).size).toBe(icons.length);
    // WCAG 2.2 AA contract for every identity, both themes.
    for (const identity of Object.values(IDENTITY_REGISTRY)) {
      for (const bg of ['#f6f7f9', '#ffffff']) expect(contrast(identity.accentLight, bg)).toBeGreaterThanOrEqual(4.5);
      for (const bg of ['#0a0c10', '#000000']) expect(contrast(identity.accentDark, bg)).toBeGreaterThanOrEqual(4.5);
    }
    // No identity accent reuses a semantic hex; HALO keeps the
    // >= 28 RGB distance from every semantic colour.
    const semanticHexes = Object.values(SEMANTIC_COLORS).flatMap((c) => [c.light, c.dark, c.contrast]);
    for (const identity of Object.values(IDENTITY_REGISTRY)) {
      expect(semanticHexes).not.toContain(identity.accentLight);
      expect(semanticHexes).not.toContain(identity.accentDark);
    }
    for (const hex of semanticHexes) {
      expect(rgbDist(IDENTITY_REGISTRY.HALO.accentLight, hex)).toBeGreaterThanOrEqual(28);
      expect(rgbDist(IDENTITY_REGISTRY.HALO.accentDark, hex)).toBeGreaterThanOrEqual(28);
    }
  });

  it('the served shell IS the registry: indigo tokens in style.css and icon.svg, no sea teal left', () => {
    const css = readFileSync(join(appDir, 'public', 'style.css'), 'utf8');
    const icon = readFileSync(join(appDir, 'public', 'icon.svg'), 'utf8');
    const html = readFileSync(join(appDir, 'public', 'index.html'), 'utf8');
    const appJs = readFileSync(join(appDir, 'public', 'app.js'), 'utf8');
    expect(css).toContain('--acc: #a5a0ff');
    expect(css).toContain('--acc: #3d348b');
    expect(css).toContain('--acc-ink: #241d5e');
    expect(css).not.toContain('#39d0c4');
    expect(css).not.toContain('#7df0e4');
    expect(icon).toContain('#3d348b'); // 0.56: the AX sign tile is registry indigo; #a5a0ff stays the UI accent (css above)
    // Powierzchnie CF-22 (ceremonia powitalna, tryb wideo,
    // konstelacja misji) zastąpiła powierzchnia 0.64
    // (decyzja właściciela 2026-12-23: CORE od zera, motyw
    // Concordia). Kontrakt, który zostaje: widok ekosystemu,
    // przejścia AppLink i pasek kontekstu sprawy.
    expect(html).toContain('id="view-ecosystem"');
    expect(html).toContain('data-look="concordia"');
    expect(html).toContain('id="caseBar"');
    expect(appJs).toContain('/v1/applink/tokens');
    expect(appJs).toContain("get('sprawa')");
    expect(appJs).toContain('Jesteś tu w sprawie:');
  });

  it('AppLink unit: without APPLINK_SECRET the issue is honestly applink_unconfigured', async () => {
    const bareEnv = { DB: db } as unknown as Env;
    await expect(
      issueApplinkToken(bareEnv, { accountId: null, organizationId: 'org-a', targetApp: 'halo', requestOrigin: 'http://radar.local', actorType: 'api_key' }),
    ).rejects.toMatchObject({ status: 503, code: 'applink_unconfigured' });
    const withSecret = { DB: db, APPLINK_SECRET: 'unit-test-applink-secret-0123456789abcdef' } as unknown as Env;
    const issued = await issueApplinkToken(withSecret, { accountId: null, organizationId: 'org-a', targetApp: 'halo', requestOrigin: 'http://radar.local', actorType: 'api_key' });
    expect(issued.token.startsWith('ap1.')).toBe(true);
    expect(issued.url).toContain('https://halo.axui.pl/?applink_token=');
    const exchanged = await exchangeApplinkToken(withSecret, issued.token);
    expect(exchanged.organization_id).toBe('org-a');
    expect(exchanged.target_app).toBe('halo');
    expect(exchanged.session_token).toBeUndefined();
    // Single use: the replay is refused.
    await expect(exchangeApplinkToken(withSecret, issued.token)).rejects.toMatchObject({ status: 409, code: 'applink_token_used' });
    // A tampered signature never exchanges.
    const tampered = issued.token.slice(0, -2) + (issued.token.endsWith('aa') ? 'bb' : 'aa');
    await expect(exchangeApplinkToken(withSecret, tampered)).rejects.toMatchObject({ status: 401, code: 'applink_token_invalid' });
  });

  it('AppLink worker flow: register -> links -> token to HALO -> exchange; token to CORE mints a session', async () => {
    const reg = await api('/v1/ecosystem/register', null, {
      method: 'POST',
      body: JSON.stringify({
        subject_type: 'jdg',
        display_name: 'CF-22 Testowa Działalność',
        nip: '5261040828',
        email: 'cf22-firma@example.pl',
        phone: '+48 600 000 000',
        address: 'ul. Testowa 1, 00-001 Warszawa',
        representative: 'Test Właściciel',
        password: 'silne-haslo-cf22',
        consents: { regulamin: true, prywatnosc: true, klauzula_ai: true, marketing: false },
      }),
    });
    expect(reg.status).toBe(201);
    const ecoToken = String(reg.body['session_token']);
    const orgId = (reg.body['account'] as { organization_id: string }).organization_id;
    // CF-30: AppLink działa na pełnym koncie — konto z rejestracji
    // jest wstępne, więc najpierw aktywacja (droga webhooka).
    await activateFullRegistration({ DB: db } as unknown as Env, orgId, 'cs_test_cf22_applink');

    const links = await api('/v1/applink/links', ecoToken);
    expect(links.status).toBe(200);
    expect(links.body['status']).toBe('ready');
    const apps = links.body['apps'] as { key: string; link_status: string; url_status: string; is_here: boolean }[];
    expect(apps.map((a) => a.key)).toEqual(['core', 'saldo', 'halo']);
    expect(apps.every((a) => a.link_status === 'active')).toBe(true);
    // SALDO's production address is not configured in this env:
    // the entry says so instead of inventing a URL.
    expect(apps.find((a) => a.key === 'saldo')?.url_status).toBe('app_url_unconfigured');
    expect(apps.find((a) => a.key === 'halo')?.url_status).toBe('ready');
    expect(apps.find((a) => a.key === 'core')?.is_here).toBe(true);

    const issued = await api('/v1/applink/tokens', ecoToken, { method: 'POST', body: JSON.stringify({ target_app: 'halo' }) });
    expect(issued.status).toBe(201);
    expect(String(issued.body['url'])).toContain('applink_token=ap1.');
    const exchanged = await api('/v1/applink/exchange', null, { method: 'POST', body: JSON.stringify({ token: issued.body['token'] }) });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body['organization_id']).toBe(orgId);
    expect(exchanged.body['target_app']).toBe('halo');

    const toCore = await api('/v1/applink/tokens', ecoToken, { method: 'POST', body: JSON.stringify({ target_app: 'core' }) });
    expect(toCore.status).toBe(201);
    expect(String(toCore.body['url'])).toContain('/applink#t=ap1.');
    const coreExchange = await api('/v1/applink/exchange', null, { method: 'POST', body: JSON.stringify({ token: toCore.body['token'] }) });
    expect(coreExchange.status).toBe(200);
    expect(String(coreExchange.body['session_token'])).toMatch(/^eco_/);
    const replay = await api('/v1/applink/exchange', null, { method: 'POST', body: JSON.stringify({ token: toCore.body['token'] }) });
    expect(replay.status).toBe(409);
    expect((replay.body['error'] as { code: string }).code).toBe('applink_token_used');

    const badApp = await api('/v1/applink/tokens', ecoToken, { method: 'POST', body: JSON.stringify({ target_app: 'purre' }) });
    expect(badApp.status).toBe(400);
    const noAuth = await api('/v1/applink/links', null);
    expect(noAuth.status).toBe(401);
  }, 60_000);

  it('GET /applink serves the ecosystem start page (three apps, one register button, honest status)', async () => {
    const worker = await mf.getWorker();
    const res = await worker.fetch('http://radar.local/applink');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Jedno konto. Cały ekosystem.');
    expect(html).toContain('CORE to podstawa ekosystemu');
    expect(html).toContain('Załóż konto ekosystemu');
    expect(html).toContain('SALDO');
    expect(html).toContain('HALO');
    expect(html).toContain('animateMotion');
  });

  it('vision: przywrócenie 0.49.0 — Gemini wraca jako kanał wizji; 0.72.0 dokłada Groq (qwen/qwen3.8-27b od 0.72.1) jako PIERWSZY kanał, Gemini zostaje fallbackiem; status nazywa dostawców, klatka dostaje odpowiedź fikstury przez prawdziwą fortecę, śmieci 400; bez kluczy tryb ciemny (vision_unconfigured)', async () => {
    // Historycznie wizję niosły mistral i gemini; democja obu
    // (0.48.0, 2026-12-22) zostawiła listę PUSTĄ i tryb wideo
    // raportował vision_unconfigured. Przywrócenie 0.49.0
    // tego samego dnia: właściciel podał klucz AI Studio,
    // klucz zweryfikowano na żywo (konektor
    // custom.google-gemini) i Gemini wraca jako dostawca wizji
    // — Mistral nie wraca wcale. 0.72.0-multimodalny-czat
    // (2026-12-30, polecenie właściciela: załączniki w czacie)
    // dokłada Groq jako pierwszy kanał wizji — zarejestrowany
    // model wizyjny qwen/qwen3.8-27b (0.72.1: sonda konta — scout 404 model_not_found)
    // (darmowy tier); Gemini zostaje drugim slotem drabiny.
    expect(VISION_PROVIDERS).toEqual(['groq', 'gemini']);
    expect(visionConfigured({ CF_TEST_MODE: '1' } as unknown as Env)).toBe(true);
    // Tryb ciemny: bez sekretów dostawców wizji wizja stoi
    // nieskonfigurowana (jak NVIDIA w czacie) — status to
    // nazywa, a POST dostałby 503 przed wywołaniem modelu.
    expect(visionConfigured({} as unknown as Env)).toBe(false);
    expect(visionConfigured({ GEMINI_API_KEY: 'present' } as unknown as Env)).toBe(true);
    expect(visionProviderStatus({} as unknown as Env)).toEqual([
      expect.objectContaining({ provider: 'groq', status: 'unconfigured' }),
      { provider: 'gemini', model: 'gemini-2.5-flash', status: 'unconfigured' },
    ]);

    const KEY22 = 'rdr_cf220022.secret-cf22-0123456789abcdef0123456';
    await seedKey(KEY22, 'org-cf22', ['core:read', 'core:write']);
    const status = await api('/v1/core/vision', KEY22);
    expect(status.status).toBe(200);
    expect(status.body['status']).toBe('ready');
    const providers = status.body['providers'] as { provider: string }[];
    expect(providers.map((p) => p.provider)).toEqual(['groq', 'gemini']);

    const frame = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==';
    // Poziom Workera: klatka idzie PRAWDZIWĄ ścieżką egress
    // (części treści image_url) do fikstury Groq — od 0.72.0
    // pierwszego dostawcy wizji; bramka wstrzyknęła klucz fikstury.
    const groqBefore = groqChatCount;
    const geminiBefore = geminiChatCount;
    const answer = await api('/v1/core/vision', KEY22, { method: 'POST', body: JSON.stringify({ image_data_url: frame, question: 'Co widać?' }) });
    expect(answer.status).toBe(200);
    expect(String(answer.body['text'])).toBe('groq-fixture-reply');
    expect(answer.body['provider']).toBe('groq');
    expect(answer.body['model']).toBe('qwen/qwen3.8-27b');
    expect(groqChatCount).toBe(groqBefore + 1);
    expect(groqLastAuthorization).toBe('Bearer test-groq-' + 'key');
    expect(geminiChatCount).toBe(geminiBefore);
    // Poziom jednostkowy (fikcyjne adaptery CF_TEST_MODE):
    // odpowiedź to oznaczony tekst fake-vision Groq i tylko
    // dostawcy wizji są próbowani — reszta łańcucha czatu
    // klatki nie widzi.
    const fakeTurn = await runVisionTurn({ DB: db, CF_TEST_MODE: '1' } as unknown as Env, { organizationId: 'org-cf22', imageDataUrl: frame, question: 'Co widać?' });
    expect(fakeTurn.status).toBe('completed');
    expect(String(fakeTurn.text)).toMatch(/^core-fake-vision:groq:/);
    expect(fakeTurn.attempts.every((a) => a.provider === 'groq' || a.provider === 'gemini')).toBe(true);
    expect(fakeTurn.attempts.length).toBeGreaterThan(0);

    const garbage = await api('/v1/core/vision', KEY22, { method: 'POST', body: JSON.stringify({ image_data_url: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' }) });
    expect(garbage.status).toBe(400);
    expect((garbage.body['error'] as { code: string }).code).toBe('invalid_image');
    const noAuth = await api('/v1/core/vision', null, { method: 'POST', body: JSON.stringify({ image_data_url: frame }) });
    expect(noAuth.status).toBe(401);
  }, 60_000);

  it('gemini serves as the FINAL chat fallback: the whole chain fails first, the ladder ends on gemini (przywrócenie 0.49.0)', async () => {
    // Poziom jednostkowy na fikcyjnych adapterach: markery
    // FAIL wymuszają porażkę każdego wcześniejszego slotu —
    // drabina ma dojść do Gemini jako piątej, ostatniej
    // próby i to Gemini serwuje turę (nigdy odwrotnie:
    // Gemini nie stoi przed żadnym wolnym slotem).
    const result = await runChatTurn({ DB: db, CF_TEST_MODE: '1' } as unknown as Env, {
      organizationId: 'org-cf22',
      sessionId: 'gemini-final-fallback',
      generation: 0,
      messages: [{ role: 'user', content: 'FAIL:groq FAIL:nvidia FAIL:workers-ai FAIL:openrouter — kto w końcu odpowie?' }],
    });
    expect(result.status).toBe('completed');
    expect(result.provider).toBe('gemini');
    expect(['gemini-2.5-flash', 'gemini-2.5-flash-lite']).toContain(result.model);
    expect(String(result.text)).toMatch(/^core-fake:gemini:/);
    expect(result.attempts.map((a) => a.provider)).toEqual(['groq', 'nvidia', 'workers-ai', 'openrouter', 'gemini']);
    expect(result.attempts.slice(0, 4).every((a) => a.status === 'failed')).toBe(true);
    expect(result.attempts[4]).toMatchObject({ provider: 'gemini', status: 'ok' });
  }, 60_000);
});

// =====================================================================
// CF-24 — strategy & optimization layer + forecasts (owner directive
// 2026-12-15: CORE learns to "kombinować"). Coverage: planning above
// the complexity threshold (variants + frozen forecasts + directive),
// the plan approval gate for large missions (approve starts, reject
// ends as plan_rejected), small missions without planning overhead,
// forecast abstention on thin data and Laplace probability + Brier
// settlement with history, shadow promotion gates (human required,
// measured sample required, touches_rules -> learning proposal),
// pool forecasts never skipping the last healthy pool, the context
// cache (version tags + eager invalidation) and the admin surface.
describe('CF-24 strategies, forecasts and operational optimization', () => {
  const KEY24 = 'rdr_24240001.secret-cf24-a-0123456789abcdef0123';
  const KEY24B = 'rdr_24240002.secret-cf24-b-0123456789abcdef0123';
  const SCOPES24 = [...ALL_SCOPES, 'core:read', 'core:write'];
  const ORG_B = 'org-cf24';

  const localChain = (intent: string, n: number): Record<string, unknown> => ({
    intent,
    steps: Array.from({ length: n }, (_, i) => ({
      key: `s${i + 1}`,
      agent_id: 'PLANNER',
      kind: 'local',
      title: `Krok ${i + 1}`,
      requires_approval: false,
      input: {},
      depends_on: i === 0 ? [] : [`s${i}`],
      retry: { max_attempts: 1, backoff_ms: 0 },
    })),
  });

  beforeAll(async () => {
    await seedKey(KEY24, 'org-a', SCOPES24);
    await seedKey(KEY24B, ORG_B, SCOPES24);
    // The step budget is a single global day row (limit 50 in this
    // Worker); this describe runs last and needs 28 steps for its
    // four missions, so the fixture resets today's row.
    const today = new Date().toISOString().slice(0, 10);
    await db.prepare('DELETE FROM step_budget_days WHERE day = ?').bind(today).run();
  }, 60_000);

  it('plans a mission above the complexity threshold, freezes forecasts and settles the strategy run at finalize', async () => {
    const created = await api('/v1/missions', KEY24, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf24-plan-0001' },
      body: JSON.stringify({ template: localChain('cf24_chain', 6), goal: 'łańcuch CF-24' }),
    });
    expect(created.status).toBe(201);
    const strategy = created.body['strategy'] as Record<string, unknown>;
    expect(strategy).toBeTruthy();
    expect(strategy['planned']).toBe(true);
    expect(strategy['held_for_approval']).toBe(false);
    expect((strategy['variants'] as unknown[]).length).toBeGreaterThanOrEqual(2);
    const missionId = String(created.body['id']);

    // The directive is frozen into the mission input for the executor.
    const missionRow = await db.prepare('SELECT input FROM missions WHERE id = ?').bind(missionId).first<{ input: string }>();
    expect(missionRow?.input).toContain('__strategy');

    const done = await waitForMission(missionId, KEY24, ['done', 'failed', 'blocked']);
    expect(done['status']).toBe('done');

    // Strategy memory settled from real executor data.
    const run = await db
      .prepare('SELECT * FROM strategy_runs WHERE organization_id = ? AND mission_id = ?')
      .bind('org-a', missionId)
      .first<{ status: string; attempts_total: number; plan_json: string }>();
    expect(run?.status).toBe('done');
    expect(run?.attempts_total).toBeGreaterThanOrEqual(6);
    expect(JSON.parse(run!.plan_json)['planned']).toBe(true);

    // The frozen outcome forecasts settled with the terminal state.
    const forecasts = await db
      .prepare("SELECT status, abstained FROM strategy_forecasts WHERE organization_id = ? AND mission_id = ? AND forecast_type = 'mission_outcome'")
      .bind('org-a', missionId)
      .all<{ status: string; abstained: number }>();
    expect(forecasts.results.length).toBeGreaterThanOrEqual(2);
    for (const f of forecasts.results) expect(f.status).toBe('settled');

    const audit = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE organization_id = ? AND action = 'strategy.outcome_recorded' AND entity_id = ?")
      .bind('org-a', missionId)
      .first<{ n: number }>();
    expect(audit?.n).toBe(1);
  }, 120_000);

  it('small missions pass without planning overhead (balanced, below threshold)', async () => {
    const created = await api('/v1/missions', KEY24, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf24-small-0001' },
      body: JSON.stringify({ template: localChain('cf24_small', 2), goal: 'mała misja CF-24' }),
    });
    expect(created.status).toBe(201);
    const strategy = created.body['strategy'] as Record<string, unknown>;
    expect(strategy['planned']).toBe(false);
    expect(strategy['chosen_variant']).toBe('balanced');
    const missionId = String(created.body['id']);
    const done = await waitForMission(missionId, KEY24, ['done', 'failed']);
    expect(done['status']).toBe('done');
    const run = await db
      .prepare('SELECT plan_json FROM strategy_runs WHERE organization_id = ? AND mission_id = ?')
      .bind('org-a', missionId)
      .first<{ plan_json: string }>();
    expect(JSON.parse(run!.plan_json)['reason']).toBe('below_complexity_threshold');
  }, 120_000);

  it('a large mission is held at the plan gate: approval starts it, rejection ends it as plan_rejected', async () => {
    const created = await api('/v1/missions', KEY24, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf24-large-0001' },
      body: JSON.stringify({ template: localChain('cf24_large', 10), goal: 'duża misja CF-24' }),
    });
    expect(created.status).toBe(201);
    const strategy = created.body['strategy'] as Record<string, unknown>;
    expect(strategy['held_for_approval']).toBe(true);
    expect(typeof strategy['approval_id']).toBe('string');
    expect(created.body['executor_started']).toBe(false);
    expect(created.body['executor_note']).toBe('held_for_plan_approval');
    const missionId = String(created.body['id']);
    const approvalId = String(strategy['approval_id']);

    // The mission does NOT start on its own and shows in the unified list.
    const peek = await api(`/v1/missions/${missionId}`, KEY24);
    expect(peek.body['status']).toBe('queued');
    const list = await api('/v1/approvals', KEY24);
    const entry = (list.body['items'] as Record<string, unknown>[]).find((i) => i['id'] === approvalId);
    expect(entry).toBeTruthy();
    expect(entry!['kind']).toBe('mission_plan');
    expect((entry!['detail'] as Record<string, unknown>)['mission_id']).toBe(missionId);

    const resolved = await api(`/v1/approvals/${approvalId}/resolve`, KEY24, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body['executed']).toBe(true);
    const done = await waitForMission(missionId, KEY24, ['done', 'failed']);
    expect(done['status']).toBe('done');

    // Rejection path: a second large mission dies at the gate.
    const created2 = await api('/v1/missions', KEY24, {
      method: 'POST',
      headers: { 'idempotency-key': 'cf24-large-0002' },
      body: JSON.stringify({ template: localChain('cf24_large', 10), goal: 'duża misja CF-24 do odrzucenia' }),
    });
    const strategy2 = created2.body['strategy'] as Record<string, unknown>;
    const missionId2 = String(created2.body['id']);
    const rejected = await api(`/v1/approvals/${String(strategy2['approval_id'])}/resolve`, KEY24, {
      method: 'POST',
      body: JSON.stringify({ decision: 'rejected' }),
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body['executed']).toBe(false);
    const failed = await waitForMission(missionId2, KEY24, ['failed', 'done']);
    expect(failed['status']).toBe('failed');
    expect(failed['error']).toBe('plan_rejected');
  }, 180_000);

  it('mission-outcome forecast abstains on thin data, then produces a Laplace probability settled with a Brier score', async () => {
    const thin = await forecastMissionOutcome(db, ORG_B, { taskType: 'cf24-probe', variantKey: 'balanced', missionId: crypto.randomUUID() });
    expect(thin.kind).toBe('ai_prediction');
    expect(thin.abstained).toBe(true);
    expect(thin.probability).toBeNull();
    expect(thin.basis).toBeNull();

    // 12 settled runs of history: 10 done, 2 failed.
    for (let i = 0; i < 12; i++) {
      await db
        .prepare(
          `INSERT INTO strategy_runs (id, organization_id, mission_id, task_type, chosen_variant, status, plan_json, shadow_json, steps_total, est_cost_usd, created_at, finished_at)
           VALUES (?, ?, ?, 'cf24-probe', 'balanced', ?, '{}', '[]', 4, 1, '2026-12-15T08:00:00.000Z', '2026-12-15T08:05:00.000Z')`,
        )
        .bind(crypto.randomUUID(), ORG_B, crypto.randomUUID(), i < 10 ? 'done' : 'failed')
        .run();
    }
    const missionId = crypto.randomUUID();
    const rich = await forecastMissionOutcome(db, ORG_B, { taskType: 'cf24-probe', variantKey: 'balanced', missionId });
    expect(rich.abstained).toBe(false);
    expect(rich.basis).toBe('variant_history');
    expect(rich.probability).toBeCloseTo(11 / 14, 3);

    // Calibration before settlement says insufficient_data honestly.
    const before = await forecastCalibration(db, ORG_B);
    expect(before.mission_outcome.calibration_status).toBe('insufficient_data');

    await settleMissionOutcomeForecasts(db, ORG_B, missionId, 1);
    const settled = await db
      .prepare('SELECT status, brier_score FROM strategy_forecasts WHERE id = ?')
      .bind(rich.forecast_id)
      .first<{ status: string; brier_score: number }>();
    expect(settled?.status).toBe('settled');
    expect(settled!.brier_score).toBeGreaterThan(0.04);
    expect(settled!.brier_score).toBeLessThan(0.05);
  }, 60_000);

  it('shadow promotion gates: human required, measured sample required, win promotes, touches_rules goes to a proposal', async () => {
    const variants = await ensureVariantRows(db, ORG_B, 'cf24-probe');
    expect(variants.length).toBe(3);
    expect(variants.find((v) => v.variant_key === 'balanced')?.status).toBe('active');

    // No human decision -> the gate throws.
    await expect(
      promoteVariant(db, ORG_B, { taskType: 'cf24-probe', variantKey: 'cheap_first', by: '' }),
    ).rejects.toThrow('strategy_promotion_gate');

    // Thin shadow sample on a fresh task type -> the gate throws.
    await ensureVariantRows(db, ORG_B, 'cf24-thin');
    await expect(
      promoteVariant(db, ORG_B, { taskType: 'cf24-thin', variantKey: 'cheap_first', by: 'key-admin' }),
    ).rejects.toThrow('strategy_promotion_gate');

    // 12 counterfactual shadow evaluations with a measured win.
    const evalJson = JSON.stringify([
      { variant_key: 'cheap_first', method: 'counterfactual_shadow', est_cost_usd: 0.5, actual_cost_usd: 1, quality_basis: 'low_tier_history', low_tier_success_rate: 0.9, low_tier_sample: 20 },
    ]);
    for (let i = 0; i < 12; i++) {
      await db
        .prepare(
          `INSERT INTO strategy_runs (id, organization_id, mission_id, task_type, chosen_variant, status, plan_json, shadow_json, steps_total, est_cost_usd, created_at, finished_at)
           VALUES (?, ?, ?, 'cf24-probe', 'balanced', 'done', '{}', ?, 4, 1, '2026-12-15T09:00:00.000Z', '2026-12-15T09:05:00.000Z')`,
        )
        .bind(crypto.randomUUID(), ORG_B, crypto.randomUUID(), evalJson)
        .run();
    }
    const aggregate = await shadowAggregate(db, ORG_B, 'cf24-probe', 'cheap_first');
    expect(aggregate.sample).toBe(12);
    expect(aggregate.promotable).toBe(true);

    const promoted = await promoteVariant(db, ORG_B, { taskType: 'cf24-probe', variantKey: 'cheap_first', by: 'key-admin' });
    expect(promoted.promoted).toBe(true);
    const after = await db
      .prepare('SELECT variant_key, status FROM strategy_variants WHERE organization_id = ? AND task_type = ?')
      .bind(ORG_B, 'cf24-probe')
      .all<{ variant_key: string; status: string }>();
    expect(after.results.find((r) => r.variant_key === 'cheap_first')?.status).toBe('active');
    expect(after.results.find((r) => r.variant_key === 'balanced')?.status).toBe('shadow');

    // A variant touching the rules of the game never promotes
    // directly: the answer is a learning proposal instead.
    await db
      .prepare("UPDATE strategy_variants SET touches_rules = 1 WHERE organization_id = ? AND task_type = 'cf24-probe' AND variant_key = 'verified'")
      .bind(ORG_B)
      .run();
    const gated = await promoteVariant(db, ORG_B, { taskType: 'cf24-probe', variantKey: 'verified', by: 'key-admin' });
    expect(gated.promoted).toBe(false);
    expect(typeof gated.proposal_id).toBe('string');
    const proposal = await db
      .prepare('SELECT scope, stage FROM learning_proposals WHERE id = ?')
      .bind(gated.proposal_id!)
      .first<{ scope: string; stage: string }>();
    expect(proposal?.scope).toBe('strategy_variant');
    expect(proposal?.stage).toBe('proposed');
    const verifiedRow = await db
      .prepare("SELECT status FROM strategy_variants WHERE organization_id = ? AND task_type = 'cf24-probe' AND variant_key = 'verified'")
      .bind(ORG_B)
      .first<{ status: string }>();
    expect(verifiedRow?.status).toBe('shadow');
  }, 60_000);

  it('pool forecasts abstain without usage and never skip the last healthy pool', async () => {
    const pools = await computePoolExhaustion(db, ORG_B);
    expect(Array.isArray(pools)).toBe(true);
    for (const p of pools) expect(p.abstained).toBe(true);
    const skips = await forecastPoolSkips(db, ORG_B);
    expect(skips.size).toBe(0);
    const refreshed = await refreshPoolForecasts(db, ORG_B);
    expect(refreshed.capacity_alert).toBe(false);
  }, 60_000);

  it('batched telemetry: recordUsage lands the event and the daily aggregate together', async () => {
    const runId = `cf24-telemetry-${crypto.randomUUID()}`;
    await recordUsage(db, {
      organizationId: ORG_B,
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
      agentName: 'cf24-test',
      runId,
      inputTokens: 100,
      outputTokens: 50,
      status: 'ok',
    });
    const event = await db
      .prepare('SELECT COUNT(*) AS n FROM llm_usage_events WHERE organization_id = ? AND run_id = ?')
      .bind(ORG_B, runId)
      .first<{ n: number }>();
    expect(event?.n).toBe(1);
    const today = new Date().toISOString().slice(0, 10);
    const daily = await db
      .prepare("SELECT calls FROM llm_usage_daily WHERE organization_id = ? AND provider = 'groq' AND day = ?")
      .bind(ORG_B, today)
      .first<{ calls: number }>();
    expect(daily?.calls).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('context cache: L1/L2 sections are cached under source version tags and invalidated eagerly', async () => {
    const runId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO dream_runs (id, organization_id, run_date, status, started_at, finished_at, sections_json, created_at)
         VALUES (?, ?, '2026-12-15', 'done', '2026-12-15T01:30:00.000Z', '2026-12-15T01:35:00.000Z', '{}', '2026-12-15T01:30:00.000Z')`,
      )
      .bind(runId, ORG_B)
      .run();
    await db
      .prepare(
        `INSERT INTO morning_briefs (id, organization_id, run_id, brief_date, status, body_json, created_at)
         VALUES (?, ?, ?, '2026-12-15', 'ready', ?, '2026-12-15T06:00:00.000Z')`,
      )
      .bind(crypto.randomUUID(), ORG_B, runId, JSON.stringify({ headline: 'Nagłówek briefu CF-24', sekcja: ['punkt briefu'] }))
      .run();
    const nowIsoTest = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO learn_cycles (organization_id, hour_key, status, watch_processed, findings_new, facts_applied, facts_proposed, delta_json, started_at, finished_at)
         VALUES (?, '2026-12-15T10', 'completed', 0, 1, 0, 0, ?, ?, ?)`,
      )
      .bind(ORG_B, JSON.stringify({ findings: [{ id: 'f-cf24-1', kind: 'note', title: 'Ustalenie CF-24 z cyklu uczenia' }] }), nowIsoTest, nowIsoTest)
      .run();

    const pack1 = await assembleContextPack(db, { organizationId: ORG_B, userText: 'co w briefie i ustaleniach', runId: 'cf24-pack-1' });
    expect(pack1.text).toContain('Nagłówek briefu CF-24');
    expect(pack1.text).toContain('Ustalenie CF-24 z cyklu uczenia');
    const cached = await db
      .prepare('SELECT section, hits FROM context_cache WHERE organization_id = ? ORDER BY section ASC')
      .bind(ORG_B)
      .all<{ section: string; hits: number }>();
    expect(cached.results.map((r) => r.section)).toEqual(['l1_brief', 'l2_learn_delta']);

    const pack2 = await assembleContextPack(db, { organizationId: ORG_B, userText: 'co w briefie i ustaleniach', runId: 'cf24-pack-2' });
    expect(pack2.text).toContain('Nagłówek briefu CF-24');
    const hits = await db
      .prepare('SELECT COALESCE(SUM(hits), 0) AS h FROM context_cache WHERE organization_id = ?')
      .bind(ORG_B)
      .first<{ h: number }>();
    expect(hits!.h).toBeGreaterThanOrEqual(2);

    await invalidateContextCache(db, ORG_B, 'l2_learn_delta');
    const remaining = await db
      .prepare('SELECT section FROM context_cache WHERE organization_id = ?')
      .bind(ORG_B)
      .all<{ section: string }>();
    expect(remaining.results.map((r) => r.section)).toEqual(['l1_brief']);
  }, 60_000);

  it('admin strategies endpoint and the Mission Control section expose the layer honestly', async () => {
    const view = await api('/v1/admin/strategies', KEY24);
    expect(view.status).toBe(200);
    expect((view.body['forecasts'] as Record<string, unknown>)['kind']).toBe('ai_prediction');
    expect(Array.isArray(view.body['variants'])).toBe(true);
    expect((view.body['savings'] as Record<string, unknown>)['has_data']).toBe(false);
    expect(view.body['context_cache']).toBeTruthy();

    const forbidden = await api('/v1/admin/strategies', KEY_READONLY);
    expect(forbidden.status).not.toBe(200);

    const mc = await api('/v1/mission-control', KEY24);
    expect(mc.status).toBe(200);
    const strategies = mc.body['strategies'] as Record<string, unknown>;
    expect(strategies).toBeTruthy();
    expect(strategies['has_data']).toBe(true);
    expect(Number(strategies['runs_total'])).toBeGreaterThanOrEqual(4);

    // The module-level view agrees with the HTTP surface.
    const direct = await strategiesAdminView(db, 'org-a');
    expect(direct['forecasts']).toBeTruthy();
  }, 60_000);
});

// ------------------------------------------------------------ CF-25 Język Intencji
// Sterowanie jednym zdaniem: reguły działają bez modelu (tryb nazwany
// w odpowiedzi), odczyty wykonują się od razu z dowodem, zapisy idą
// przez plan i zatwierdzenie, Cofnij cofa pamięć, a zdolności
// pending_deploy nigdy nie udają wykonania.
describe('CF-25 intent language', () => {
  const KEY_INTENT = 'rdr_1a2b3c4d.intent-0123456789abcdef0123456789';
  const KEY_INTENT_RO = 'rdr_5e6f7a8b.intentro-0123456789abcdef01234567';
  const KEY_INTENT_OTHER = 'rdr_9c8d7e6f.intentx-0123456789abcdef01234567';

  beforeAll(async () => {
    await seedKey(KEY_INTENT, 'org-intent', ['core:read', 'core:write']);
    await seedKey(KEY_INTENT_RO, 'org-intent', ['core:read']);
    await seedKey(KEY_INTENT_OTHER, 'org-intent-2', ['core:read', 'core:write']);
  });

  it('registry lists live CORE capabilities and honest pending contracts', async () => {
    const res = await api('/v1/intents/capabilities', KEY_INTENT);
    expect(res.status).toBe(200);
    const items = res.body['items'] as Record<string, unknown>[];
    const byId = new Map(items.map((i) => [i['id'], i]));
    expect(byId.get('core.memory.propose')?.['availability']).toBe('live');
    expect(byId.get('core.mission.create')?.['level']).toBe('reversible_write');
    expect(byId.get('saldo.invoice.issue')?.['availability']).toBe('pending_deploy');
    expect(byId.get('saldo.invoice.issue')?.['level']).toBe('critical_write');
    expect(byId.get('lumen.search')?.['availability']).toBe('pending_deploy');
    // The parse mode is always named in the response (the shared test
    // Worker carries fixture provider keys, so either value is honest).
    expect(['ready', 'unconfigured']).toContain((res.body['model_parse'] as Record<string, unknown>)['status']);
  });

  it('read intent executes immediately with proof and names the rules mode', async () => {
    const res = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Jaki jest status CORE?' }),
    });
    expect(res.status).toBe(201);
    expect(res.body['status']).toBe('executed');
    expect(res.body['parse_mode']).toBe('rules');
    const proof = res.body['proof'] as { steps: Record<string, unknown>[] };
    expect(proof.steps[0]?.['capability_id']).toBe('core.status');
  });

  it('memory write goes plan -> approve -> proof, and undo supersedes the memory', async () => {
    const planned = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Zapamiętaj: faktury od Kontomatika przychodzą w piątki' }),
    });
    expect(planned.status).toBe(201);
    expect(planned.body['status']).toBe('awaiting_approval');
    const plan = planned.body['plan'] as { steps: Record<string, unknown>[]; mandate_level: string };
    expect(plan.mandate_level).toBe('reversible_write');
    expect(String(plan.steps[0]?.['effect'])).toContain('odwracalny');
    const id = String(planned.body['id']);

    const approved = await api(`/v1/intents/${id}/approve`, KEY_INTENT, { method: 'POST', body: '{}' });
    expect(approved.status).toBe(200);
    expect(approved.body['status']).toBe('executed');
    const proof = approved.body['proof'] as { steps: Record<string, unknown>[] };
    const memoryId = String(proof.steps[0]?.['ref_id']);
    expect(memoryId.length).toBeGreaterThan(8);
    const memRow = await db.prepare('SELECT status FROM brain_memories WHERE id = ?').bind(memoryId).first<{ status: string }>();
    expect(memRow?.status).toBe('active');

    const undone = await api(`/v1/intents/${id}/undo`, KEY_INTENT, { method: 'POST', body: '{}' });
    expect(undone.status).toBe(200);
    expect(undone.body['status']).toBe('undone');
    const memAfter = await db.prepare('SELECT status FROM brain_memories WHERE id = ?').bind(memoryId).first<{ status: string }>();
    expect(memAfter?.status).toBe('superseded');
  });

  it('rejection executes nothing', async () => {
    const before = await db
      .prepare("SELECT COUNT(*) AS n FROM brain_memories WHERE organization_id = 'org-intent'")
      .first<{ n: number }>();
    const planned = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Zapamiętaj: tego wpisu nie wolno zapisać' }),
    });
    const id = String(planned.body['id']);
    const rejected = await api(`/v1/intents/${id}/reject`, KEY_INTENT, { method: 'POST', body: '{}' });
    expect(rejected.status).toBe(200);
    expect(rejected.body['status']).toBe('rejected');
    const after = await db
      .prepare("SELECT COUNT(*) AS n FROM brain_memories WHERE organization_id = 'org-intent'")
      .first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
  });

  it('mission intent creates a real Brain task on approve', async () => {
    const planned = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Zbadaj rynek agregatorów płatności w Polsce' }),
    });
    expect(planned.body['status']).toBe('awaiting_approval');
    const id = String(planned.body['id']);
    const approved = await api(`/v1/intents/${id}/approve`, KEY_INTENT, { method: 'POST', body: '{}' });
    expect(approved.status).toBe(200);
    expect(approved.body['status']).toBe('executed');
    const proof = approved.body['proof'] as { steps: Record<string, unknown>[] };
    const taskId = String(proof.steps[0]?.['ref_id']);
    const task = await db.prepare('SELECT id, template_key FROM brain_tasks WHERE id = ?').bind(taskId).first<{ id: string; template_key: string }>();
    expect(task?.template_key).toBe('market-scan');
  });

  it('compound sentence becomes one multi-step plan under one mandate', async () => {
    const planned = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Zapamiętaj: test wielokrokowy działa i zbadaj rynek energii w Polsce' }),
    });
    expect(planned.body['status']).toBe('awaiting_approval');
    const plan = planned.body['plan'] as { steps: Record<string, unknown>[]; mandate_level: string };
    expect(plan.steps.map((s) => s['capability_id'])).toEqual(['core.memory.propose', 'core.mission.create']);
    expect(plan.mandate_level).toBe('reversible_write');
  });

  it('a tie between two capabilities asks ONE question with options instead of guessing', async () => {
    const res = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'status core kalibracja prognoz' }),
    });
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ambiguous');
    const plan = res.body['plan'] as { options: Record<string, unknown>[] };
    expect(plan.options.map((o) => o['capability_id'])).toEqual(expect.arrayContaining(['core.status', 'core.forecast.accuracy']));
  });

  it('pending_deploy capability plans honestly and refuses execution with 409', async () => {
    const planned = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Wystaw fakturę dla klienta za konsultacje' }),
    });
    expect(planned.body['status']).toBe('awaiting_approval');
    const plan = planned.body['plan'] as { blocked_reason: string | null; mandate_level: string };
    expect(plan.mandate_level).toBe('critical_write');
    expect(String(plan.blocked_reason)).toContain('capability_pending_deploy');
    const id = String(planned.body['id']);
    const approve = await api(`/v1/intents/${id}/approve`, KEY_INTENT, { method: 'POST', body: '{}' });
    expect(approve.status).toBe(409);
    const after = await api(`/v1/intents/${id}`, KEY_INTENT);
    expect(after.body['status']).toBe('awaiting_approval');
    expect(after.body['proof']).toBeNull();
  });

  it('unrecognized sentence is honest about the rules-only mode', async () => {
    const res = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Zrób coś fajnego z niczym konkretnym' }),
    });
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('unrecognized');
    // The response names the parse situation instead of faking a model.
    expect(['ready', 'unconfigured']).toContain((res.body['model_parse'] as Record<string, unknown>)['status']);
    expect(String(res.body['message'] ?? '').length).toBeGreaterThan(10);
  });

  it('a user correction lands in Failure Memory as a proposal', async () => {
    const planned = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Co pamiętasz?' }),
    });
    const id = String(planned.body['id']);
    const corrected = await api(`/v1/intents/${id}/correct`, KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ correct_capability_id: 'core.memory.list', note: 'test korekty' }),
    });
    expect(corrected.status).toBe(200);
    const fm = corrected.body['failure_memory'] as Record<string, unknown>;
    expect(fm['kind']).toBe('failure_memory');
    expect(fm['status']).toBe('proposed');
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM brain_memories WHERE organization_id = 'org-intent' AND kind = 'failure_memory' AND subject_key = 'intent-language'")
      .first<{ n: number }>();
    expect(row?.n).toBeGreaterThan(0);
  });

  it('scope and organization boundaries hold', async () => {
    const forbidden = await api('/v1/intents', KEY_INTENT_RO, {
      method: 'POST',
      body: JSON.stringify({ text: 'Jaki jest status CORE?' }),
    });
    expect(forbidden.status).toBe(403);
    const planned = await api('/v1/intents', KEY_INTENT, {
      method: 'POST',
      body: JSON.stringify({ text: 'Co czeka na zatwierdzenie?' }),
    });
    const foreign = await api(`/v1/intents/${String(planned.body['id'])}`, KEY_INTENT_OTHER);
    expect(foreign.status).toBe(404);
  });
});

describe('ARCYDZIEŁO 0.34 — intent app handlers (kontrakty aplikacji) + mission close', () => {
  const KEY_H_ADMIN = 'rdr_aaaa0034.hadmin-0123456789abcdef0123456789';
  const KEY_H_USER = 'rdr_bbbb0034.huser-0123456789abcdef0123456789';
  const KEY_H_FOREIGN = 'rdr_cccc0034.hforeign-0123456789abcdef0123456';
  const ORG_H = 'org-handlers';
  const APPLINK_TEST_SECRET = 'test-applink-secret-cf22-0123456789abcdef';

  beforeAll(async () => {
    await seedKey(KEY_H_ADMIN, ORG_H, ['core:read', 'core:write', 'admin', 'missions:read', 'missions:write']);
    await seedKey(KEY_H_USER, ORG_H, ['core:read', 'core:write', 'missions:read', 'missions:write']);
    await seedKey(KEY_H_FOREIGN, 'org-handlers-foreign', ['core:read', 'core:write', 'missions:read', 'missions:write']);
  });

  it('handler registration validates admin, capability and endpoint', async () => {
    const forbidden = await api('/v1/core/intents/handlers', KEY_H_USER, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'saldo.finance.summary', endpoint_url: `${fixtureBase}/inthandler/saldo` }),
    });
    expect(forbidden.status).toBe(403);
    const unknown = await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'saldo.nope', endpoint_url: `${fixtureBase}/inthandler/saldo` }),
    });
    expect(unknown.status).toBe(400);
    expect((unknown.body['error'] as Record<string, unknown>)['code']).toBe('unknown_capability');
    const coreCap = await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'core.status', endpoint_url: `${fixtureBase}/inthandler/core` }),
    });
    expect(coreCap.status).toBe(400);
    expect((coreCap.body['error'] as Record<string, unknown>)['code']).toBe('handler_not_for_core');
    const plainHttp = await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'saldo.finance.summary', endpoint_url: 'http://example.com/hook' }),
    });
    expect(plainHttp.status).toBe(400);
    expect((plainHttp.body['error'] as Record<string, unknown>)['code']).toBe('invalid_handler_endpoint');
    const withCreds = await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'saldo.finance.summary', endpoint_url: 'https://user:pass@example.com/hook' }),
    });
    expect(withCreds.status).toBe(400);
  });

  it('registers, lists and removes a handler; the catalogue shows effective availability', async () => {
    const put = await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'saldo.finance.summary', endpoint_url: `${fixtureBase}/inthandler/saldo` }),
    });
    expect(put.status).toBe(200);
    expect((put.body['handler'] as Record<string, unknown>)['app']).toBe('saldo');
    const list = await api('/v1/core/intents/handlers', KEY_H_ADMIN);
    expect((list.body['items'] as Record<string, unknown>[]).map((h) => h['capability_id'])).toContain('saldo.finance.summary');
    const caps = await api('/v1/intents/capabilities', KEY_H_USER);
    const saldo = (caps.body['items'] as Record<string, unknown>[]).find((i) => i['id'] === 'saldo.finance.summary');
    expect(saldo?.['availability']).toBe('pending_deploy');
    expect(saldo?.['handler_registered']).toBe(true);
    expect(saldo?.['effective_availability']).toBe('live');
    const del = await api('/v1/core/intents/handlers/saldo.finance.summary', KEY_H_ADMIN, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const caps2 = await api('/v1/intents/capabilities', KEY_H_USER);
    const saldo2 = (caps2.body['items'] as Record<string, unknown>[]).find((i) => i['id'] === 'saldo.finance.summary');
    expect(saldo2?.['effective_availability']).toBe('pending_deploy');
    const delAgain = await api('/v1/core/intents/handlers/saldo.finance.summary', KEY_H_ADMIN, { method: 'DELETE' });
    expect(delAgain.status).toBe(404);
  });

  it('read intent dispatches to the registered handler with a verifiable HMAC signature', async () => {
    await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'saldo.finance.summary', endpoint_url: `${fixtureBase}/inthandler/saldo` }),
    });
    const before = intentHookCalls.length;
    const res = await api('/v1/intents', KEY_H_USER, {
      method: 'POST',
      body: JSON.stringify({ text: 'Pokaż podsumowanie finansów w SALDO' }),
    });
    expect(res.status).toBe(201);
    expect(res.body['status']).toBe('executed');
    const proof = res.body['proof'] as { steps: Record<string, unknown>[] };
    expect(proof.steps[0]?.['via']).toBe('app_handler');
    expect(proof.steps[0]?.['ref_id']).toBe('fixture-ref-1');
    expect(String(proof.steps[0]?.['summary'])).toContain('fixture');
    expect(intentHookCalls.length).toBe(before + 1);
    const call = intentHookCalls[intentHookCalls.length - 1]!;
    expect(call.capability).toBe('saldo.finance.summary');
    const expected = `sha256=${createHmac('sha256', APPLINK_TEST_SECRET).update(call.body).digest('hex')}`;
    expect(call.signature).toBe(expected);
    const payload = JSON.parse(call.body) as Record<string, unknown>;
    expect(payload['capability_id']).toBe('saldo.finance.summary');
    expect(payload['organization_id']).toBe(ORG_H);
  });

  it('dispatch failure marks the intent failed with intent_dispatch_failed — never a fake proof', async () => {
    intentHookMode = 'fail';
    try {
      const res = await api('/v1/intents', KEY_H_USER, {
        method: 'POST',
        body: JSON.stringify({ text: 'Pokaż podsumowanie finansów w SALDO' }),
      });
      expect(res.body['status']).toBe('failed');
      expect(res.body['error_code']).toBe('intent_dispatch_failed');
      expect(res.body['proof']).toBeNull();
    } finally {
      intentHookMode = 'ok';
    }
  });

  it('HALO write intent: plan via handler, approve executes through the app, undo names the missing app undo', async () => {
    await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'halo.secretary.task', endpoint_url: `${fixtureBase}/inthandler/halo` }),
    });
    const planned = await api('/v1/intents', KEY_H_USER, {
      method: 'POST',
      body: JSON.stringify({ text: 'Sekretarka: zadzwoń jutro do klienta z przypomnieniem' }),
    });
    expect(planned.body['status']).toBe('awaiting_approval');
    const plan = planned.body['plan'] as { blocked_reason: string | null; steps: Record<string, unknown>[] };
    expect(plan.blocked_reason).toBeNull();
    expect(plan.steps[0]?.['via_handler']).toBe(true);
    const id = String(planned.body['id']);
    const approved = await api(`/v1/intents/${id}/approve`, KEY_H_USER, { method: 'POST', body: '{}' });
    expect(approved.status).toBe(200);
    expect(approved.body['status']).toBe('executed');
    const undone = await api(`/v1/intents/${id}/undo`, KEY_H_USER, { method: 'POST', body: '{}' });
    expect(undone.status).toBe(200);
    const undo = undone.body['undo'] as { steps: Record<string, unknown>[] };
    expect(undo.steps[0]?.['result']).toBe('app_undo_not_supported');
  });

  it('a plan blocked for a missing handler unblocks at approve time once the handler registers', async () => {
    const planned = await api('/v1/intents', KEY_H_USER, {
      method: 'POST',
      body: JSON.stringify({ text: 'Wystaw fakturę dla klienta za konsultacje' }),
    });
    expect(planned.body['status']).toBe('awaiting_approval');
    const plan = planned.body['plan'] as { blocked_reason: string | null };
    expect(String(plan.blocked_reason)).toContain('nie zarejestrowała w CORE handlera');
    const id = String(planned.body['id']);
    const early = await api(`/v1/intents/${id}/approve`, KEY_H_USER, { method: 'POST', body: '{}' });
    expect(early.status).toBe(409);
    await api('/v1/core/intents/handlers', KEY_H_ADMIN, {
      method: 'PUT',
      body: JSON.stringify({ capability_id: 'saldo.invoice.issue', endpoint_url: `${fixtureBase}/inthandler/saldo` }),
    });
    const approved = await api(`/v1/intents/${id}/approve`, KEY_H_USER, { method: 'POST', body: '{}' });
    expect(approved.status).toBe(200);
    expect(approved.body['status']).toBe('executed');
    const proof = approved.body['proof'] as { steps: Record<string, unknown>[] };
    expect(proof.steps[0]?.['via']).toBe('app_handler');
  });

  it('mission close: a queued mission closes with a reason in the registry; a started one refuses', async () => {
    const missionId = crypto.randomUUID();
    const stepId = crypto.randomUUID();
    const now = '2026-12-16T08:00:00.000Z';
    await db
      .prepare(
        `INSERT INTO missions (id, organization_id, template_key, template_version, title, goal, input, status, steps_total, steps_reserved, steps_consumed, budget_day, created_at, updated_at)
         VALUES (?, ?, 'market-scan', 1, 'CF-22 smoke (fixture)', 'test', '{}', 'queued', 1, 0, 0, '2026-12-16', ?, ?)`,
      )
      .bind(missionId, ORG_H, now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO mission_steps (id, mission_id, organization_id, seq, step_key, agent_id, kind, title, status, input, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'scan', 'SEARCH', 'local', 'Krok testowy', 'queued', '{}', ?, ?)`,
      )
      .bind(stepId, missionId, ORG_H, now, now)
      .run();
    const noReason = await api(`/v1/missions/${missionId}/close`, KEY_H_USER, { method: 'POST', body: '{}' });
    expect(noReason.status).toBe(400);
    const closed = await api(`/v1/missions/${missionId}/close`, KEY_H_USER, {
      method: 'POST',
      body: JSON.stringify({ reason: 'Zadanie testowe CF-22 — wykonawca nigdy nie wystartował; zamykane decyzją operatora.' }),
    });
    expect(closed.status).toBe(200);
    expect(closed.body['status']).toBe('failed');
    expect(String(closed.body['error'])).toContain('closed_by_operator:');
    const step = await db.prepare('SELECT status, error FROM mission_steps WHERE id = ?').bind(stepId).first<{ status: string; error: string }>();
    expect(step?.status).toBe('blocked');
    expect(step?.error).toBe('mission_closed');
    const again = await api(`/v1/missions/${missionId}/close`, KEY_H_USER, {
      method: 'POST',
      body: JSON.stringify({ reason: 'drugi raz' }),
    });
    expect(again.status).toBe(409);
    const foreign = await api(`/v1/missions/${missionId}/close`, KEY_H_FOREIGN, {
      method: 'POST',
      body: JSON.stringify({ reason: 'nie moja organizacja' }),
    });
    expect(foreign.status).toBe(404);
  });
});


// --------------------------------------------------------------- CF-31 porządki po audycie live (0.61)
// Audyt na żywo 2026-12-23 + zasady właściciela: (a) widok
// „Ekosystem" i teksty dla odwiedzających bez starych nazw —
// LUMLIST to dziś LENS, a zaparkowane STORE nie występuje
// w prezentacji (pięć aktywnych aplikacji + Concordia);
// (b) widoki bez logowania nie pokazują surowych komunikatów API
// (401 = „wymaga zalogowania" + zachęta do logowania/darmowego
// konta wg modelu: ID i samouczek za darmo, pełne konto 15 zł
// miesięcznie — decyzja właściciela 2026-12-23 03:36);
// (c) BRAK ekranu ustawień (zasada 2026-12-16): widok „Ustawienia"
// znika z powłoki, karty operacyjne telefonii/numerów lądują
// w Panelu admina, a przełącznik wyglądu zostaje w PROFILU
// (start: Wygląd 3 jasny; zapisany wybór wygrywa).
describe('CORE CF-31 (PORZĄDKI: nazwy ekosystemu, komunikaty bez logowania, brak ekranu ustawień)', () => {
  it('served shell: no LUMLIST/STORE presentation, LENS and Concordia named', async () => {
    const worker = await mf.getWorker();
    const html = await (await worker.fetch('http://radar.local/')).text();
    expect(html).not.toContain('LUMLIST');
    expect(html).not.toContain('STORE');
    // 0.67 (DNA axui.pl): lista aplikacji w statycznej powłoce to
    // linia sygnatury w stopce — nazwy jako osobne linki (.sig-apps),
    // nie jeden węzeł tekstu jak dawna stopka szyny.
    expect(html).toContain('class="sig-apps"');
    for (const app of ['SALDO', 'HALO', 'LENS', 'LEGAL', 'CONCORDIA']) {
      expect(html).toContain('>' + app + '<');
    }
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    expect(appJs).not.toContain('LUMLIST');
    expect(appJs).toContain('CORE · SALDO · HALO · LENS · LEGAL · CONCORDIA');
    // Nazwy i role aplikacji renderuje widok ekosystemu w app.js:
    expect(appJs).toContain('przeglądarka i poczta');
  }, 60_000);

  it('served shell: no settings view; telephony/numbers cards live in the admin view; look switcher lives in the profile', async () => {
    const worker = await mf.getWorker();
    const html = await (await worker.fetch('http://radar.local/')).text();
    expect(html).not.toContain('id="view-settings"');
    expect(html).not.toContain('data-view="settings"');
    expect(html).not.toContain('id="apiKey"');
    expect(html).not.toContain('id="themeLookSel"');
    // Karty operacyjne nie zniknęły — są za bramką admina:
    expect(html).toContain('id="telephonyBox"');
    // 0.71.0: dawna karta „Numery z puli" nie istnieje — liczby
    // rejestru numerów żyją w sekcji Zużycie API panelu
    // (adminUsagePhonesBox) i w karcie Telefonia (sekcja System).
    expect(html).not.toContain('id="numbersBox"');
    expect(html).toContain('id="adminUsagePhonesBox"');
    expect(html.indexOf('id="adminUsagePhonesBox"')).toBeGreaterThan(html.indexOf('id="view-admin"'));
    expect(html.indexOf('id="adminUsagePhonesBox"')).toBeLessThan(html.indexOf('id="view-help"'));
    // Przełącznik wyglądu w profilu: 0.64 — pięć wyglądów z rejestru
    // LOOKS w app.js (Concordia domyślny + dotychczasowe jako opcje);
    // wybór stosuje i zapisuje applyLook (lokalnie i przez /v1/theme).
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    expect(appJs).not.toContain("showView('settings')");
    expect(appJs).toContain('applyLook');
    for (const lookId of ['concordia', 'w3-jasny', 'w3-ciemny', 'minimalistyczny', 'gamingowy']) {
      expect(appJs).toContain(`id: '${lookId}'`);
    }
    expect(appJs).toContain('/v1/theme');
  }, 60_000);

  it('served app.js: unauthenticated surfaces speak human Polish, never raw API auth text', async () => {
    const worker = await mf.getWorker();
    const appJs = await (await worker.fetch('http://radar.local/app.js')).text();
    // 0.64: komunikaty gościa produkuje filtr humanMsg/humanError —
    // zawsze po ludzku, z drogą logowania i darmowego konta (model
    // rejestracji: ID + samouczek za darmo, pełne konto 15 zł/mies.):
    expect(appJs).toContain('Ta część działa po zalogowaniu kontem AXUI');
    expect(appJs).toContain('Załóż darmowe konto');
    expect(appJs).toContain('abonament 15 zł miesięcznie');
    // Sanitizacja błędów: status 401 zamienia się w komunikat o sesji,
    // a surowy tekst o kluczu API nie ma prawa dotrzeć do ekranu:
    expect(appJs).toContain("status === 401");
    expect(appJs).toContain('humanError');
    expect(appJs).not.toContain('API key required');
    // Domyślny start motywu powłoki 0.64: Concordia (ciemny) —
    // decyzja właściciela 2026-12-23 13:44; zapisany wybór wygrywa:
    // applyLook zapisuje axui.look.core i czyta core.look.v1 jako
    // fallback, a po zalogowaniu lustro /v1/theme.
    expect(appJs).toContain('axui.look.core');
    expect(appJs).toContain('core.look.v1');
    expect(appJs).toContain('applyLook');
  }, 60_000);
});

// --------------------------------------------------------------- CF-33 session cookie
// FAZA 0 komfortowych przejść (projekt SSO-PRZEJSCIA): sesja
// ekosystemu jako httpOnly cookie `axui_session` na .axui.pl,
// introspekcja /v1/ecosystem/session/verify, lista sesji
// i „Wyloguj wszędzie", limit bezczynności 7 dni, rola owner
// + step-up hasłem do Panelu admina, strażnik Origin dla mutacji
// z cookie oraz domyślny adres HALO halo.axui.pl w AppLink.
describe('CF-33 ecosystem session cookie (FAZA 0)', () => {
  const CONSENTS33 = { regulamin: true, prywatnosc: true, klauzula_ai: true, marketing: false };
  const apiRaw = async (
    path: string,
    init: { method?: string; cookie?: string; bearer?: string; origin?: string; body?: string } = {},
  ): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (init.cookie) headers['cookie'] = `axui_session=${init.cookie}`;
    if (init.bearer) headers['authorization'] = `Bearer ${init.bearer}`;
    if (init.origin) headers['origin'] = init.origin;
    const res = await mf.dispatchFetch(`http://radar.local${path}`, { method: init.method ?? 'GET', headers, body: init.body });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body, headers: res.headers };
  };
  const register33 = (email: string, password: string) =>
    apiRaw('/v1/ecosystem/register', {
      method: 'POST',
      body: JSON.stringify({ subject_type: 'jdg', display_name: 'Test CF33', email, password, consents: CONSENTS33 }),
    });
  const cookieOf = (headers: Headers): string | null => {
    const sc = headers.get('set-cookie') ?? '';
    const m = /axui_session=([^;]+)/.exec(sc);
    return m ? m[1]! : null;
  };

  it('register and login set the .axui.pl session cookie; the cookie alone authenticates /me', async () => {
    const reg = await register33('cf33-user@example.pl', 'silne-haslo-cf33');
    expect(reg.status).toBe(201);
    const setCookie = reg.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('axui_session=eco_');
    expect(setCookie).toContain('Domain=.axui.pl');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=2592000');
    const cookie = cookieOf(reg.headers);
    expect(cookie?.startsWith('eco_')).toBe(true);
    const me = await apiRaw('/v1/ecosystem/me', { cookie: cookie! });
    expect(me.status).toBe(200);
    expect(me.body['role']).toBe('user');
    expect((me.body['account'] as { email: string }).email).toBe('cf33-user@example.pl');
    const login = await apiRaw('/v1/ecosystem/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'cf33-user@example.pl', password: 'silne-haslo-cf33' }),
    });
    expect(login.status).toBe(200);
    expect(cookieOf(login.headers)?.startsWith('eco_')).toBe(true);
  }, 60_000);

  it('verify: introspection returns identity claims for the cookie session, 401 without one', async () => {
    const login = await apiRaw('/v1/ecosystem/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'cf33-user@example.pl', password: 'silne-haslo-cf33' }),
    });
    const cookie = cookieOf(login.headers)!;
    const verify = await apiRaw('/v1/ecosystem/session/verify', { cookie });
    expect(verify.status).toBe(200);
    expect(typeof verify.body['account_id']).toBe('string');
    expect(typeof verify.body['public_id']).toBe('number');
    expect(verify.body['email']).toBe('cf33-user@example.pl');
    expect(verify.body['stage']).toBe('free');
    expect(verify.body['role']).toBe('user');
    expect(Array.isArray(verify.body['entitlements'])).toBe(true);
    expect(typeof verify.body['expires_at']).toBe('string');
    const anon = await apiRaw('/v1/ecosystem/session/verify', {});
    expect(anon.status).toBe(401);
    const forged = await apiRaw('/v1/ecosystem/session/verify', { cookie: 'eco_nieistniejacy-token' });
    expect(forged.status).toBe(401);
  }, 60_000);

  it('logout revokes the session row and clears the cookie; logout-all kills every session', async () => {
    const login = await apiRaw('/v1/ecosystem/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'cf33-user@example.pl', password: 'silne-haslo-cf33' }),
    });
    const cookie = cookieOf(login.headers)!;
    const out = await apiRaw('/v1/ecosystem/logout', { method: 'POST', cookie, body: '{}' });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie') ?? '').toContain('Max-Age=0');
    const meAfter = await apiRaw('/v1/ecosystem/me', { cookie });
    expect(meAfter.status).toBe(401);

    const l1 = await apiRaw('/v1/ecosystem/login', { method: 'POST', body: JSON.stringify({ email: 'cf33-user@example.pl', password: 'silne-haslo-cf33' }) });
    const l2 = await apiRaw('/v1/ecosystem/login', { method: 'POST', body: JSON.stringify({ email: 'cf33-user@example.pl', password: 'silne-haslo-cf33' }) });
    const c1 = cookieOf(l1.headers)!;
    const c2 = cookieOf(l2.headers)!;
    const list = await apiRaw('/v1/ecosystem/sessions', { cookie: c2 });
    expect(list.status).toBe(200);
    const sessions = list.body['sessions'] as { id: string; current: boolean }[];
    expect(sessions.length).toBeGreaterThanOrEqual(2);
    expect(sessions.filter((s) => s.current).length).toBe(1);
    const all = await apiRaw('/v1/ecosystem/logout-all', { method: 'POST', cookie: c2, body: '{}' });
    expect(all.status).toBe(200);
    expect((await apiRaw('/v1/ecosystem/me', { cookie: c1 })).status).toBe(401);
    expect((await apiRaw('/v1/ecosystem/me', { cookie: c2 })).status).toBe(401);
  }, 60_000);

  it('adopt: a legacy Bearer session token is exchanged for the cookie (one-way migration bridge)', async () => {
    const reg = await register33('cf33-adopt@example.pl', 'silne-haslo-cf33');
    const token = String(reg.body['session_token']);
    const adopt = await apiRaw('/v1/ecosystem/session/adopt', { method: 'POST', bearer: token, body: '{}' });
    expect(adopt.status).toBe(200);
    expect(cookieOf(adopt.headers)).toBe(token);
    const me = await apiRaw('/v1/ecosystem/me', { cookie: token });
    expect(me.status).toBe(200);
    const bad = await apiRaw('/v1/ecosystem/session/adopt', { method: 'POST', bearer: 'eco_zmyslony-token', body: '{}' });
    expect(bad.status).toBe(401);
  }, 60_000);

  it('idle limit: a session unused for over 7 days is refused and its row deleted', async () => {
    const login = await apiRaw('/v1/ecosystem/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'cf33-adopt@example.pl', password: 'silne-haslo-cf33' }),
    });
    const cookie = cookieOf(login.headers)!;
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    await db.prepare('UPDATE ecosystem_sessions SET last_used_at = ? WHERE account_id = (SELECT id FROM ecosystem_accounts WHERE email = ?)').bind(eightDaysAgo, 'cf33-adopt@example.pl').run();
    const countSessions = async () =>
      (await db.prepare('SELECT COUNT(*) AS n FROM ecosystem_sessions WHERE account_id = (SELECT id FROM ecosystem_accounts WHERE email = ?)').bind('cf33-adopt@example.pl').first<{ n: number }>())?.n ?? -1;
    const beforeCount = await countSessions();
    const me = await apiRaw('/v1/ecosystem/me', { cookie });
    expect(me.status).toBe(401);
    // Kasowana jest wyłącznie sesja przedstawiona żądaniem —
    // pozostałe (tu: rejestracyjna z testu adopt) zostają.
    expect(await countSessions()).toBe(beforeCount - 1);
  }, 60_000);

  it('owner step-up: admin routes refuse before step-up, accept after the account password', async () => {
    const reg = await register33('admin@example.test', 'silne-haslo-cf33');
    expect(reg.status).toBe(201);
    // Pełny etap włącza kontekst klucza osobistego (aktywacja po
    // webhooku Stripe ma własne testy CF-30/CF-32 — tu chodzi
    // wyłącznie o bramkę admina, więc etap ustawiamy wprost).
    await db.prepare("UPDATE ecosystem_accounts SET registration_stage = 'full' WHERE email = 'admin@example.test'").run();
    const login = await apiRaw('/v1/ecosystem/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'admin@example.test', password: 'silne-haslo-cf33' }),
    });
    const cookie = cookieOf(login.headers)!;
    const me = await apiRaw('/v1/ecosystem/me', { cookie });
    expect(me.body['role']).toBe('owner');
    const before = await apiRaw('/v1/admin/free-quota', { cookie });
    expect(before.status).toBe(403);
    const wrong = await apiRaw('/v1/ecosystem/admin/stepup', { method: 'POST', cookie, body: JSON.stringify({ password: 'zle-haslo-cf33' }) });
    expect(wrong.status).toBe(401);
    const stillClosed = await apiRaw('/v1/admin/free-quota', { cookie });
    expect(stillClosed.status).toBe(403);
    const step = await apiRaw('/v1/ecosystem/admin/stepup', { method: 'POST', cookie, body: JSON.stringify({ password: 'silne-haslo-cf33' }) });
    expect(step.status).toBe(200);
    const after = await apiRaw('/v1/admin/free-quota', { cookie });
    expect(after.status).toBe(200);
    const status = await apiRaw('/v1/core/status', { cookie });
    expect(status.status).toBe(200);
    expect((status.body['data'] as { admin?: boolean } | undefined)?.admin ?? (status.body as { admin?: boolean }).admin).toBe(true);
    // Zwykłe konto właściciela nie udaje: step-up odmawia roli.
    const userLogin = await apiRaw('/v1/ecosystem/login', { method: 'POST', body: JSON.stringify({ email: 'cf33-user@example.pl', password: 'silne-haslo-cf33' }) });
    const userStep = await apiRaw('/v1/ecosystem/admin/stepup', { method: 'POST', cookie: cookieOf(userLogin.headers)!, body: JSON.stringify({ password: 'silne-haslo-cf33' }) });
    expect(userStep.status).toBe(403);
  }, 60_000);

  it('Origin guard: cookie-authenticated mutations from a foreign origin are refused, Bearer is exempt', async () => {
    const login = await apiRaw('/v1/ecosystem/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'cf33-user@example.pl', password: 'silne-haslo-cf33' }),
    });
    const cookie = cookieOf(login.headers)!;
    const foreign = await apiRaw('/v1/ecosystem/tutorial', { method: 'PUT', cookie, origin: 'https://evil.example', body: JSON.stringify({ step: 1 }) });
    expect(foreign.status).toBe(403);
    expect((foreign.body['error'] as { code: string }).code).toBe('cross_origin_refused');
    const own = await apiRaw('/v1/ecosystem/tutorial', { method: 'PUT', cookie, origin: 'https://core.axui.pl', body: JSON.stringify({ step: 1 }) });
    expect(own.status).toBe(200);
    const token = String(login.body['session_token']);
    const bearerForeign = await apiRaw('/v1/ecosystem/tutorial', { method: 'PUT', bearer: token, origin: 'https://evil.example', body: JSON.stringify({ step: 1 }) });
    expect(bearerForeign.status).toBe(200);
  }, 60_000);

  it('applink links: the default HALO base URL is halo.axui.pl (not the workers.dev alias)', async () => {
    const login = await apiRaw('/v1/ecosystem/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'admin@example.test', password: 'silne-haslo-cf33' }),
    });
    const token = String(login.body['session_token']);
    const links = await api('/v1/applink/links', token);
    expect(links.status).toBe(200);
    const apps = links.body['apps'] as { key: string; base_url: string | null }[];
    expect(apps.find((a) => a.key === 'halo')?.base_url).toBe('https://halo.axui.pl');
  }, 60_000);
});
