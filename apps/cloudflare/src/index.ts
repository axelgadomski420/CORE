import { HttpError, requireApiKey, type ApiKeyContext } from './auth.js';
import { withSecurityHeaders } from './security-headers.js';
import {
  brainEnvelope,
  createBrainTask,
  decide,
  forecastAccuracy,
  getBrainTask,
  listBrainTasks,
  listMemory,
  memoryDto,
  proposeMemory,
  requireBrain,
  submitFeedback,
} from './brain.js';
import {
  addFact,
  addInteraction,
  addPreference,
  createPerson,
  deletePerson,
  exportPerson,
  factDto,
  loadPerson,
  personDto,
  readFactsForApp,
  type PersonRow,
} from './people.js';
import { appendAudit, newId, nowIso, verifyAuditChain } from './db.js';
import { selectExecutor, startMissionExecutor } from './executor.js';
import {
  createMissionRecord,
  decideApproval,
  getStepBudget,
  loadMission,
  loadSteps,
  missionDto,
  reconcileMission,
  type MissionRow,
} from './missions.js';
import { AGENT_CONTRACTS, contractDto, ensureAgentContracts, getContract } from './agents.js';
import {
  computeScorecards,
  createProposal,
  loadProposal,
  proposalDto,
  runProposalBacktest,
  sweepStaleStrategies,
  transitionProposal,
  type ProposalStage,
} from './learning.js';
import { aiUsage } from './models.js';
import { findingDto, listFindings } from './findings.js';
import { consumeExecutionToken } from './guardian.js';
import {
  assertPublicUrl,
  EURLEX_PROBE_QUERY,
  fetchBzp,
  fetchDaneGovPl,
  fetchEli,
  fetchEurLex,
  fetchGdelt,
  fetchGithub,
  fetchHackerNews,
  fetchKrs,
  fetchNbp,
  fetchSejm,
  fetchWikidata,
  fetchWikipedia,
  ProviderError,
  validateWatchTarget,
  type Env,
} from './providers.js';
import { base64UrlDecode, getPushConfig } from './push.js';
import { fanOutMode, getQueueBudget, handlePushQueueBatch, type PushQueueMessage } from './pushqueue.js';
import { runDueChecks, runWatchCheck, type WatchRow } from './watch.js';
import { runLearnCycles } from './learn.js';

import {
  agentDto,
  buyCoreAgent,
  buyMinutePack,
  createCoreSession,
  createIntegration,
  endCoreSession,
  getCoreBalance,
  integrationDto,
  invokeIntegration,
  listCoreTurns,
  loadCoreSession,
  loadIntegration,
  minutesGateApplies,
  packDto,
  requireMinutes,
  resolveCallType,
  runCoreTurnD1,
  sessionDto,
  toolCallDto,
  CORE_CONTRACT,
  CORE_MINUTES_GATE,
  type CoreEventMessage,
  type CoreMinutePackRow,
} from './core.js';
import { handleCoreEventsBatch } from './corequeue.js';
import { listToolRejections, listTools, toolRegistryDto } from './tool-registry.js';
import { capabilityGapDto, listCapabilityGaps } from './capability-gaps.js';
import { getEcosystemDocuments } from './documents.js';
import {
  generateDocumentFromConversation,
  generatedDocumentDto,
  listGeneratedDocuments,
} from './document-generation.js';
import { systemEgressContext } from './egress.js';
import {
  ensureCoreMainNumber,
  getTelephonySettings,
  listNumberOrders,
  listPhoneNumbers,
  numbersStatus,
  provisionNumberForPerson,
  requestNumberOrder,
  scanNumberRenewals,
  syncNumbersFromProvider,
  updateTelephonySettings,
  zadarmaClient,
  zadarmaConfigured,
} from './numbers.js';
import {
  clearTelephonyPin,
  handleZadarmaWebhook,
  listTelephonyCalls,
  listTelephonyCases,
  requestTelephonyCallback,
  setTelephonyCaseStatus,
  setTelephonyPin,
  telephonyCaseRecordingLinks,
} from './telephony.js';
import { buildCallerProfile, composeCallerBrief, recordMailInteraction } from './caller-profile.js';
import { submitAdminPrompt, listAdminPrompts, decideAdminPrompt } from './admin.js';
import { assertPurchasable, createCheckoutSession, handleStripeWebhook, hasAdminAccess, requireAdmin, stripeConfigured, stripeKindConfigured } from './stripe.js';
import { activateTestPlan, applyTestTopup, getActiveTestPlan, getTestStatus } from './testplan.js';
import { enrollVoiceProfile, getVoiceProfile, recognizeSpeaker, voiceProfileDto } from './voice-profile.js';
import { closeIncident, createIncident, qualityReport, runRegressionSet } from './incidents.js';
import { calibrationReport, killSwitchEngaged, recordResolution, setKillSwitch, validateClaims, type ClaimInput } from './reliability.js';
import { setZadarmaCredentials, clearZadarmaCredentials, zadarmaCredentialStatus } from './vault.js';
import { billingUnavailableProviders, optimizerAdminView } from './llm-optimizer.js';
import { planMission, promoteVariant, strategiesAdminView, wakeDeferredMissions } from './strategies.js';
import { refreshPoolForecasts } from './forecast.js';
import { runScenarioSweep } from './scenarios.js';
import { runDailyLearningCycles } from './daily-learning.js';
import { CHAT_CHAIN, chatProviderStatus, runVisionTurn, visionConfigured, visionProviderStatus } from './core-models.js';
import { ocrImageDataUrlFromBody, performOcr } from './ocr.js';
import { consumeExpurrQuestion, expurrLimitState, EXPURR_LIMIT_MESSAGE, publicExpurrLimit } from './expurr.js';
import {
  computeBrainMode,
  listBrainModeEvents,
  listCircuits,
  recordBrainModeIfChanged,
  runFailsafeWatchdog,
  setCircuitManual,
  storeOutboxEntries,
  updateOutboxDispatch,
  OUTBOX_MAX_BATCH,
  OUTBOX_MAX_PAYLOAD_CHARS,
  type BrainModeInfo,
} from './failsafe.js';
import { listGuardians, retireGuardian, seedKnownGuardians } from './error-once.js';
import { listModelForecasts, modelCalibrationCapital, modelCollectiveStatus, recordModelForecast, settleModelForecast } from './model-collective.js';
import { applinkLinks, exchangeApplinkToken, issueApplinkToken, renderApplinkPage } from './applink.js';
import { accountRole, listAccountSessions, requireEcosystemSessionResolved, resolveSession, resolveSessionAccount, revokeAllSessions, stepUpAdmin } from './accounts.js';
import { clearSessionCookieHeader, originAllowedForCookieMutation, sessionArrivesByCookie, sessionCookieHeader, sessionTokenFromRequest } from './session-cookie.js';
import { getWriteBudget, wrapEnvDb } from './governor.js';
import { activatePreset, listPresets, presetMissingRequirements, type CorePresetRow } from './presets.js';
import { voiceProvider } from './voice.js';
import { TYPED_SPEECH_BACKCHANNELS, TYPED_SPEECH_REPAIRS, TypedSpeechError, expandTypedSpeech } from './typed-speech.js';
import {
  PUBLIC_APP_JS,
  PUBLIC_APPLE_TOUCH_ICON_PNG_B64,
  PUBLIC_FAVICON_32_PNG_B64,
  PUBLIC_FAVICON_48_PNG_B64,
  PUBLIC_ICON_192_PNG_B64,
  PUBLIC_ICON_512_PNG_B64,
  PUBLIC_ICON_SVG,
  PUBLIC_INDEX_HTML,
  PUBLIC_OG_PNG_B64,
  PUBLIC_LEGAL_JS,
  PUBLIC_MANIFEST_JSON,
  PUBLIC_STYLE_CSS,
  PUBLIC_SW_JS,
} from './public-assets.js';
import {
  briefDto,
  decideDreamItem,
  dispatchMorningBriefs,
  dreamItemDto,
  dreamRunDto,
  DREAMS_CRON,
  isDreamWindow,
  loadBrief,
  runDreamsNight,
  warsawClock,
  type DreamItemRow,
  type DreamRunRow,
  type MorningBriefRow,
} from './dreams.js';
import { listPendingApprovals, resolveApproval } from './approvals.js';
import {
  CAPABILITIES,
  appHandlerDto,
  approveIntent,
  capabilityDto,
  correctIntent,
  deleteAppHandler,
  getIntent,
  listAppHandlers,
  listIntents,
  modelParseStatus,
  rejectIntent,
  submitIntent,
  undoIntent,
  upsertAppHandler,
} from './intent.js';
import { themeDto, updateThemeFromSettings } from './theme.js';
import { getMissionControl } from './missioncontrol.js';
import {
  CONSENT_CATALOGUE,
  LEGAL_PACKAGE_VERSION,
  accountDto,
  listAccountConsents,
  listAppLinks,
  loadAccountByPublicId,
  loadAccountPhoneState,
  loginAccount,
  parseRegisterInput,
  PROFILE_ACCENTS,
  registerAccount,
  requireEcosystemSession,
  revokeSession,
  sessionKeyContext,
  updateProfile,
  updateTutorial,
} from './accounts.js';
import { renderProfileNotFoundPage, renderPublicProfilePage } from './profile-page.js';
import { appEntitlementDto, listAppEntitlements } from './entitlements.js';
import { lookupByNip } from './gus.js';
import { loadMailAddress, loadMailAddressRow } from './mail-identity.js';
import { sha256Hex } from './util.js';
import {
  getOwnEntry,
  getVoiceMessageAudio,
  iceServers,
  initiateCallViaSignaling,
  listCallHistory,
  listVoiceMessages,
  markVoiceMessageListened,
  ownPhoneDto,
  setOwnNumber,
} from './phonebook.js';
import { beginSmsSend, confirmSmsVerification, smsClientConfig } from './phone-sms.js';

export { MissionWorkflow } from './workflow.js';
export { RateLimiter } from './ratelimit.js';
export { CoreBrainDO } from './do/CoreBrainDO.js';
export { CallSignalingDO } from './do/CallSignalingDO.js';

/**
 * RADAR — Cloudflare edition (Stages CF-1 + CF-2 + CF-3 + CF-4 + CF-5 + CF-6 + CF-7).
 *
 * RADAR's monitoring heart and mission engine as a single Worker:
 *  - scheduled() (Cron Trigger): due WATCH checks -> snapshot/diff/alert;
 *  - fetch(): a small HTTP API authorized by Stage 8 API keys;
 *  - missions (CF-2): D1 mission/step state machine driven by a real
 *    Workflow (MissionWorkflow, exported below) with a Durable Object
 *    rate limiter (RateLimiter, exported below) — see src/missions.ts,
 *    src/executor.ts, src/ratelimit.ts;
 *  - Web Push (CF-3): VAPID + aes128gcm implemented on WebCrypto in
 *    src/push.ts (RFC 8292/8291/8188), claim-then-send notifications
 *    for watch alerts, terminal missions and parked approval steps;
 *  - Web Push fan-out (CF-6): deliveries go through Cloudflare Queues
 *    (src/pushqueue.ts) — one queue message per subscription, settled
 *    in push_deliveries by this Worker's queue() handler, under a D1
 *    daily queue-operation budget; without the queue binding the CF-3
 *    synchronous sender is the named fallback (fanout_mode);
 *  - watch adapters (CF-4): Sejm proceedings/votings, dane.gov.pl and
 *    GitHub promoted from registry-only to real watch types, GitHub
 *    behind a hard D1 hourly budget guard (src/providers.ts);
 *  - agent pyramid (CF-7): 21 union contracts (12 workers / 6
 *    supervisors / 3 coordinators), Failure Memory with anti-repeat,
 *    gated model calls (Workers AI binding — unverified_live; the
 *    meta-muse slot unconfigured), per-tier neuron budgets, findings
 *    as the one result semantics, the GUARDIAN verdict gate with
 *    one-time PCAFE execution tokens, needs_reconciliation for
 *    ambiguous provider outcomes, and the PROPOSE->...->ROLLBACK
 *    learning cycle with evidence gates (src/agents.ts,
 *    src/learning.ts, src/models.ts, src/findings.ts, src/guardian.ts;
 *    design: docs/CF7_PYRAMID_DESIGN.md).
 *
 * There are NO user sessions in this slice (named degradation): key
 * creation/revocation is out of band (wrangler d1 / the main stack's
 * integration admin), exactly as documented in
 * docs/CLOUDFLARE_ARCHITECTURE.md. Errors use the main stack's shape:
 * { error: { code, message } }.
 */

export type { Env };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

/**
 * Bezpieczeństwo „jak w bankach" (2026-12-18): nagłówki bezpieczeństwa
 * żyją w src/security-headers.ts i są dokładane w otoczce fetch
 * eksportu domyślnego (patrz dół pliku) — na każdej odpowiedzi.
 */
export { SECURITY_HEADERS } from './security-headers.js';

/**
 * CF-27 failsafe helpers. currentBrainMode computes the org's rung
 * on the brain ladder and records the transition if it changed
 * (whoever observes a change first writes it). brainOffResponse is
 * the kill-switch CONTRACT: a 503 that tells the calling app, in
 * body and header, that the brain is off and it should switch to
 * its local/manual mode and queue intended actions in its outbox
 * for replay — never block the user on a dead brain.
 */
async function currentBrainMode(db: D1Database, env: Env, orgId: string, actor: string): Promise<BrainModeInfo> {
  const info = await computeBrainMode(db, orgId, chatProviderStatus(env), CHAT_CHAIN);
  await recordBrainModeIfChanged(db, orgId, info, actor).catch(() => undefined);
  return info;
}

function brainOffResponse(): Response {
  return json(
    {
      error: {
        code: 'brain_off',
        message:
          'CORE brain is OFF (owner kill switch). The application must switch to local/manual mode: work on local data, queue intended actions in the app outbox and replay them via POST /v1/brain/outbox/replay when CORE returns.',
      },
      brain_mode: 'off',
      manual_mode: true,
      outbox_replay: '/v1/brain/outbox/replay',
    },
    503,
    { 'x-core-brain-mode': 'off' },
  );
}

function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return json({ error: { code: e.code, message: e.message } }, e.status, e.headers ?? {});
  // Unexpected failures are logged with detail but answered generically:
  // raw D1/SQLite error text would leak schema internals to any key
  // holder (CF audit, area 1).
  console.error('radar-cf internal error:', e instanceof Error ? (e.stack ?? e.message) : String(e));
  return json({ error: { code: 'internal_error', message: 'Internal error' } }, 500);
}

const WATCH_TYPES = ['url', 'rss', 'krs', 'eli', 'bzp', 'gdelt', 'nbp', 'hackernews', 'sejm', 'dane-gov-pl', 'github', 'wikidata', 'wikipedia', 'eur-lex'] as const;

function watchDto(w: WatchRow & Record<string, unknown>): Record<string, unknown> {
  return {
    id: w.id,
    type: w.type,
    target_ref: w.target_ref,
    title: w.title,
    schedule_minutes: w.schedule_minutes,
    significance_threshold: w.significance_threshold,
    status: w.status,
    last_run_at: w.last_run_at ?? null,
    next_run_at: w.next_run_at,
    last_hash: w.last_hash ?? null,
    last_error: w.last_error ?? null,
    created_at: w.created_at,
  };
}

function safeHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unknown';
  }
}

async function loadWatch(db: D1Database, orgId: string, id: string): Promise<WatchRow & Record<string, unknown>> {
  const row = await db
    .prepare('SELECT * FROM watch_targets WHERE organization_id = ? AND id = ?')
    .bind(orgId, id)
    .first<WatchRow & Record<string, unknown>>();
  if (!row) throw new HttpError(404, 'not_found', 'Watch target not found');
  return row;
}

/** Lightweight live probe per source, used by POST /v1/sources/:id/verify.
 * Each probe is one real request against the provider's public API. */
async function probeSource(env: Env, sourceId: string): Promise<void> {
  switch (sourceId) {
    case 'krs':
      await fetchKrs(env, '0000028860'); // ORLEN S.A. — the Stage 5 live-check fixture
      return;
    case 'eli':
      await fetchEli(env, 'kodeks');
      return;
    case 'bzp':
      await fetchBzp(env, '');
      return;
    case 'gdelt':
      await fetchGdelt(env, 'Poland');
      return;
    case 'nbp':
      await fetchNbp(env, 'EUR');
      return;
    case 'hackernews':
      await fetchHackerNews(env, '');
      return;
    case 'sejm':
      await fetchSejm(env, '10'); // current term (live-verified 2026-12-14)
      return;
    case 'dane-gov-pl':
      await fetchDaneGovPl(env, 'dataset:1');
      return;
    case 'github':
      // One request through the same budget guard as watch checks —
      // a probe must never spend quota the guard would refuse.
      await fetchGithub(env, 'axelgadomski420/RADAR#repo');
      return;
    case 'wikidata':
      await fetchWikidata(env, 'Q270'); // Warsaw — the CF-1/CF-5 live-check fixture
      return;
    case 'wikipedia':
      await fetchWikipedia(env, 'pl:Warszawa');
      return;
    case 'eur-lex-cellar':
      // Subject-bound template — the only SPARQL query class that
      // answered within budget in the CF-5 live verification.
      await fetchEurLex(env, EURLEX_PROBE_QUERY);
      return;
    default:
      throw new HttpError(400, 'no_probe', `Source '${sourceId}' has no standalone probe; it is verified by watch runs`);
  }
}

async function handleFetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/$/, '') || '/';
  const method = req.method;
  const db = env.DB;

  try {
    // ---------------------------------------------------------- CF-33 CSRF guard (FAZA 0)
    // Mutacje uwierzytelnione COOKIE sesji ekosystemu (przeglądarka
    // dokleja cookie sama, także do żądań sprowokowanych przez obce
    // witryny) wymagają Origin z rodziny axui.pl. SameSite=Lax jest
    // pierwszą linią (obcy POST cookie nie dostaje); ta kontrola
    // jest drugą, jawną. Żądania z Bearer (maszynowe) i bez cookie
    // przechodzą bez zmian — strażnik dotyczy wyłącznie drogi
    // cookie (src/session-cookie.ts).
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      path.startsWith('/v1/') &&
      sessionArrivesByCookie(req) &&
      !originAllowedForCookieMutation(req)
    ) {
      throw new HttpError(403, 'cross_origin_refused', 'Żądanie zmieniające dane przyszło spoza ekosystemu AXUI — odrzucone. Zaloguj się w aplikacji AXUI i spróbuj z niej.');
    }
    // ---------------------------------------------------------- CORE PWA (CF-11 -> CF-9)
    // The talking assistant's cockpit, served by the Worker itself
    // from the real files in public/ (embedded via
    // src/public-assets.ts — no Workers Assets binding in this
    // edition; see the generator script and docs). Exact public
    // paths per the owner's PWA master prompt: /, /index.html,
    // /app.js, /style.css, /manifest.json, /sw.js, /icon.svg
    // (/manifest.webmanifest stays as an alias of /manifest.json).
    // Static and unauthenticated by design: the shell holds no data;
    // the API key lives in the user's browser and every /v1 call is
    // authenticated as usual.
    if (method === 'GET' && (path === '/' || path === '/core' || path === '/index.html')) {
      return new Response(PUBLIC_INDEX_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    if (method === 'GET' && (path === '/manifest.json' || path === '/manifest.webmanifest')) {
      return new Response(PUBLIC_MANIFEST_JSON, { headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    if (method === 'GET' && path === '/sw.js') {
      return new Response(PUBLIC_SW_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    if (method === 'GET' && path === '/app.js') {
      return new Response(PUBLIC_APP_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    if (method === 'GET' && path === '/legal.js') {
      return new Response(PUBLIC_LEGAL_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    if (method === 'GET' && path === '/style.css') {
      return new Response(PUBLIC_STYLE_CSS, { headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    if (method === 'GET' && path === '/icon.svg') {
      return new Response(PUBLIC_ICON_SVG, { headers: { 'content-type': 'image/svg+xml; charset=utf-8' } });
    }
    // 0.56 znak-axui: the AX sign as PNG icons (favicon 32/48,
    // apple-touch 180, PWA 192/512) — embedded base64 in
    // public-assets.ts, decoded here; the SVG above stays the
    // primary icon, these cover the raster-only surfaces.
    const pngIcons: Record<string, string> = {
      '/favicon-32.png': PUBLIC_FAVICON_32_PNG_B64,
      '/favicon-48.png': PUBLIC_FAVICON_48_PNG_B64,
      '/apple-touch-icon.png': PUBLIC_APPLE_TOUCH_ICON_PNG_B64,
      '/icon-192.png': PUBLIC_ICON_192_PNG_B64,
      '/icon-512.png': PUBLIC_ICON_512_PNG_B64,
    };
    if (method === 'GET' && pngIcons[path]) {
      const bin = atob(pngIcons[path]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
    }
    // SEO techniczne (0.57.0-seo): grafika Open Graph, robots i sitemap.
    if (method === 'GET' && path === '/og.png') {
      const bin = atob(PUBLIC_OG_PNG_B64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
    }
    if (method === 'GET' && path === '/robots.txt') {
      return new Response('User-agent: *\nAllow: /\n\nSitemap: https://core.axui.pl/sitemap.xml\n', {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' },
      });
    }
    if (method === 'GET' && path === '/sitemap.xml') {
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>https://core.axui.pl/</loc>\n  </url>\n  <url>\n    <loc>https://core.axui.pl/applink</loc>\n  </url>\n</urlset>\n',
        { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } },
      );
    }
    // CF-22: the ecosystem's public front door (AppLink landing,
    // docs/ECOSYSTEM_IDENTITY.md §7). Server-rendered from
    // src/applink.ts: the one-account story, the three apps, the
    // single register button, and the exchange of an arriving
    // one-time token (#t=…) into an ecosystem session.
    if (method === 'GET' && path === '/applink') {
      return new Response(renderApplinkPage(env, url.origin), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    // CF-30: publiczna warstwa epickiego profilu pod kanonicznym
    // adresem /p/<ID> (projekt EPICKI-PROFIL-AXUI §5 i §10 pkt 11).
    // Tylko numer, znak, nazwa (jeśli właściciel jej nie ukrył)
    // i data dołączenia — render w src/profile-page.ts. Konto
    // zamknięte i numer nieistniejący: ten sam 404.
    const publicProfileMatch = method === 'GET' ? /^\/p\/(\d{1,9})$/.exec(path) : null;
    if (publicProfileMatch) {
      const account = await loadAccountByPublicId(db, Number(publicProfileMatch[1]));
      if (!account || account.status === 'deleted' || account.public_id === null) {
        return new Response(renderProfileNotFoundPage(), { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
      }
      return new Response(renderPublicProfilePage(account), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }

    // ---------------------------------------------------------- health
    if (path === '/healthz' && method === 'GET') {
      return json({ status: 'ok', runtime: 'cloudflare-workers', version: env.APP_VERSION ?? '0.1.0-cf1' });
    }
    if (path === '/readyz' && method === 'GET') {
      try {
        const one = await db.prepare('SELECT 1 AS one').first<{ one: number }>();
        const tables = await db
          .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('watch_targets','snapshots','alerts','api_keys','audit_logs','sources','missions','mission_steps','workflow_templates','step_budget_days','push_subscriptions','provider_budget_hours','push_deliveries','queue_budget_days')")
          .first<{ n: number }>();
        const ready = one?.one === 1 && (tables?.n ?? 0) === 14;
        return json(
          { status: ready ? 'ready' : 'not_ready', db: one?.one === 1, schema_tables: tables?.n ?? 0 },
          ready ? 200 : 503,
        );
      } catch (e) {
        // readyz is unauthenticated: no error detail in the body.
        console.error('radar-cf readyz failed:', e instanceof Error ? e.message : String(e));
        return json({ status: 'not_ready', db: false }, 503);
      }
    }

    // ---------------------------------------------------------- CF-21 ecosystem (DZIEŃ DOBRY)
    // Wspólna rejestracja ekosystemu (dom tożsamości = CORE,
    // docs/ECOSYSTEM_IDENTITY.md §2–§3a): jeden formularz dla całego
    // ekosystemu — pola umowne, auto-uzupełnianie po NIP z GUS BIR +
    // biała lista VAT (wzorzec SALDO, src/gus.ts) i zgody z pakietu
    // prawnego (te same teksty i wersja co zakładka „RODO i prawo").
    // Ten sam workflow CORE dostarcza wszystkim aplikacjom rodziny.
    // Kolejność startu wszędzie: rejestracja -> samouk -> aplikacja.
    if (path === '/v1/ecosystem/consents' && method === 'GET') {
      return json({
        legal_package_version: LEGAL_PACKAGE_VERSION,
        consents: CONSENT_CATALOGUE.map((c) => ({
          key: c.key,
          label: c.label,
          document: c.document,
          required: c.required,
          applies_to: [...c.appliesTo],
        })),
        oauth: { google: 'unconfigured', apple: 'unconfigured' },
      });
    }
    // CF-30: konfiguracja modelu rejestracji (decyzja właściciela
    // 2026-12-23 02:47 — model dwuetapowy). Publiczna i uczciwa:
    // interfejs czyta stąd ceny i stan bramki płatności zamiast
    // cokolwiek zgadywać; fee_configured mówi wprost, czy checkout
    // pełnej rejestracji może powstać na tym Workerze.
    // CF-32 (2026-12-23 03:36): pełna rejestracja to ABONAMENT
    // 15 zł miesięcznie — one_time: false, recurring: 'monthly'.
    if (path === '/v1/ecosystem/registration-config' && method === 'GET') {
      return json({
        model: 'dwuetapowa',
        free_stage: { price_pln: 0, includes: ['numer_id', 'samouczek', 'wprowadzenie', 'profil_wstepny'] },
        full_registration: { price_pln: 15, one_time: false, recurring: 'monthly', includes: ['adres_axui_pl', 'epicki_profil', 'dostep_do_ekosystemu'] },
        own_id: { price_pln: 29, status: 'pozniejszy_krok' },
        fee_configured: stripeKindConfigured(env, 'pelna_rejestracja'),
        profile_accents: PROFILE_ACCENTS.map((a) => ({ key: a.key, hex: a.hex, label: a.label })),
      });
    }
    if (path === '/v1/ecosystem/nip-lookup' && method === 'POST') {
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      // The lookup spends public-registry quota, so it is capped per
      // caller address (30/hour, evidenced in registry_lookups) — the
      // same table doubles as the lookup history, like SALDO's fetch
      // history. The address itself is never stored, only its hash.
      const ip = req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for') ?? 'unknown';
      const ipHash = await sha256Hex(`nip-lookup:${ip}`);
      const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
      const recent = await db
        .prepare('SELECT COUNT(*) AS n FROM registry_lookups WHERE ip_hash = ? AND created_at > ?')
        .bind(ipHash, hourAgo)
        .first<{ n: number }>();
      if ((recent?.n ?? 0) >= 30) {
        throw new HttpError(429, 'rate_limited', 'Za dużo sprawdzeń NIP w tej godzinie — spróbuj ponownie za chwilę.');
      }
      const result = await lookupByNip(env, String(body['nip'] ?? ''));
      await db
        .prepare(
          `INSERT INTO registry_lookups (id, nip, ip_hash, gus_status, vat_status, environment, profile_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          newId(),
          result.nip,
          ipHash,
          result.status,
          result.vat ? result.vat.status : result.vatStatus,
          result.environment,
          result.profile ? JSON.stringify(result.profile) : null,
          nowIso(),
        )
        .run();
      return json({
        status: result.status,
        environment: result.environment,
        nip: result.nip,
        profile: result.profile,
        vat: result.vat,
        vat_status: result.vatStatus,
        error: result.error,
      });
    }
    if (path === '/v1/ecosystem/register' && method === 'POST') {
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const result = await registerAccount(env, parseRegisterInput(body));
      // CF-33: rejestracja ustawia sesję ekosystemu jako cookie
      // na .axui.pl (obok tokenu w odpowiedzi — okres przejściowy
      // dla klientów Bearer; powłoka CORE jedzie już na cookie).
      return json(
        {
          account: accountDto(result.account),
          role: accountRole(env, result.account),
          organization_id: result.account.organization_id,
          app_links: result.appLinks,
          mail_address: result.mailAddress,
          session_token: result.sessionToken,
        },
        201,
        { 'set-cookie': sessionCookieHeader(result.sessionToken) },
      );
    }
    if (path === '/v1/ecosystem/login' && method === 'POST') {
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const { account, sessionToken } = await loginAccount(env, String(body['email'] ?? ''), String(body['password'] ?? ''));
      // CF-33: jak przy rejestracji — sesja ląduje w cookie
      // .axui.pl; token w odpowiedzi zostaje na okres przejściowy.
      return json(
        {
          account: accountDto(account),
          role: accountRole(env, account),
          organization_id: account.organization_id,
          app_links: await listAppLinks(db, account.organization_id),
          mail_address: await loadMailAddress(db, account.id),
          session_token: sessionToken,
        },
        200,
        { 'set-cookie': sessionCookieHeader(sessionToken) },
      );
    }
    if (path === '/v1/ecosystem/logout' && method === 'POST') {
      await requireEcosystemSession(env, req);
      await revokeSession(env, req);
      // CF-33: wylogowanie kasuje wiersz sesji (revokeSession)
      // i cookie na całej domenie .axui.pl — po tym żadna
      // aplikacja rodziny nie założy z tego cookie nowej sesji.
      return json({ ok: true }, 200, { 'set-cookie': clearSessionCookieHeader() });
    }
    // CF-33: „Wyloguj wszędzie" — kasuje WSZYSTKIE sesje konta
    // (każde urządzenie i przeglądarkę), nie tylko bieżącą.
    if (path === '/v1/ecosystem/logout-all' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      await revokeAllSessions(db, account.id);
      return json({ ok: true }, 200, { 'set-cookie': clearSessionCookieHeader() });
    }
    // CF-33: lista żywych sesji konta do profilu CORE (kiedy
    // powstały, kiedy ostatnio działały, która jest bieżąca).
    if (path === '/v1/ecosystem/sessions' && method === 'GET') {
      const resolved = await requireEcosystemSessionResolved(env, req);
      const sessions = await listAccountSessions(db, resolved.account.id);
      return json({
        sessions: sessions.map((s) => ({
          id: s.id,
          created_at: s.created_at,
          last_used_at: s.last_used_at,
          expires_at: s.expires_at,
          current: s.id === resolved.sessionId,
        })),
      });
    }
    // CF-33: introspekcja sesji ekosystemu (projekt SSO §3.3) —
    // cienka nakładka na resolveSession. Aplikacje rodziny wołają
    // ją serwerowo, przekazując cookie użytkownika, i na tej
    // podstawie zakładają własne sesje robocze (fazy 1–5).
    // Zwraca wyłącznie roszczenia tożsamości: żadnych haseł,
    // hashy ani danych organizacji ponad identyfikatory.
    if (path === '/v1/ecosystem/session/verify' && method === 'GET') {
      const token = sessionTokenFromRequest(req);
      const resolved = token ? await resolveSession(env, token) : null;
      if (!resolved) throw new HttpError(401, 'unauthorized', 'Sesja ekosystemu nie istnieje albo wygasła — zaloguj się ponownie.');
      const account = resolved.account;
      return json({
        account_id: account.id,
        public_id: account.public_id,
        email: account.email,
        display_name: account.display_name,
        stage: account.registration_stage,
        entitlements: (await listAppEntitlements(db, account.organization_id)).map(appEntitlementDto),
        role: accountRole(env, account),
        expires_at: resolved.expiresAt,
      });
    }
    // CF-33: most migracyjny fazy 0 — ważna sesja przedstawiona
    // Bearer (dawny nośnik localStorage) wraca jako cookie
    // .axui.pl, po czym powłoka kasuje token z localStorage.
    // Jednokierunkowo: cookie nie da się stąd odczytać z powrotem.
    if (path === '/v1/ecosystem/session/adopt' && method === 'POST') {
      const header = req.headers.get('authorization') ?? '';
      const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
      const resolved = token ? await resolveSession(env, token) : null;
      if (!resolved) throw new HttpError(401, 'unauthorized', 'Sesja ekosystemu nie istnieje albo wygasła — zaloguj się ponownie.');
      return json({ ok: true }, 200, { 'set-cookie': sessionCookieHeader(token) });
    }
    // CF-33: step-up do Panelu admina — konto z rolą owner
    // potwierdza hasłem w ramach bieżącej sesji (jedno pole
    // hasła zamiast jakichkolwiek kluczy na powierzchni
    // użytkownika; decyzja właściciela 2026-12-23 04:03).
    if (path === '/v1/ecosystem/admin/stepup' && method === 'POST') {
      const resolved = await requireEcosystemSessionResolved(env, req);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      await stepUpAdmin(env, resolved, String(body['password'] ?? ''));
      return json({ ok: true, role: 'owner', admin_unlocked: true });
    }
    if (path === '/v1/ecosystem/me' && method === 'GET') {
      const account = await requireEcosystemSession(env, req);
      // CF-32: zawieszenie adresu po zakończeniu abonamentu —
      // adres nadal jest przydzielony temu kontu (wiersz zostaje),
      // ale nie działa do wznowienia; profil mówi o tym wprost.
      const mailRow = await loadMailAddressRow(db, account.id);
      return json({
        account: accountDto(account),
        // CF-33: rola konta (user/owner) — powłoka pokazuje po
        // niej kartę właściciela ze step-upem do Panelu admina.
        role: accountRole(env, account),
        organization_id: account.organization_id,
        app_links: await listAppLinks(db, account.organization_id),
        mail_address: mailRow?.address ?? null,
        mail_suspended: mailRow?.suspended_at != null,
        // CF-30: stan numeru AXUI z silnika numerów (prawdziwy
        // numer albo status zamówienia; null = jeszcze nic nie
        // zamawiano, np. konto wstępne).
        phone: await loadAccountPhoneState(db, account.organization_id, account.id),
        // CF-35: numer AXUI w modelu WhatsApp (rejestr 0050) —
        // pełny numer widzi tu wyłącznie właściciel konta.
        phone_registry: ownPhoneDto(await getOwnEntry(db, account.id)),
        consents: await listAccountConsents(db, account.id),
        entitlements: (await listAppEntitlements(db, account.organization_id)).map(appEntitlementDto),
      });
    }
    // CF-29 (0.59.0): uprawnienia aplikacji ekosystemu — odczyt
    // statusu płatnych poziomów konta (dziś: LENS PRO). To jest
    // kanał, którym LENS czyta status PRO z CORE: ten sam token
    // sesji ekosystemu, zero osobnych kont w aplikacjach.
    if (path === '/v1/ecosystem/entitlements' && method === 'GET') {
      const account = await requireEcosystemSession(env, req);
      return json({
        entitlements: (await listAppEntitlements(db, account.organization_id)).map(appEntitlementDto),
      });
    }
    // CF-29: zakup LENS PRO przez CORE — checkout Stripe dla
    // zalogowanego konta ekosystemu (rodzaj 'lens', subskrypcja
    // 49 zł/mies.). NIC się tu nie aktywuje: aktywacja należy do
    // zweryfikowanego webhooka (app_entitlements), jak przy
    // agencie i pakiecie minut.
    if (path === '/v1/ecosystem/lens/checkout' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      const key = await sessionKeyContext(env, account);
      if (!key) {
        throw new HttpError(409, 'account_key_missing', 'Konto nie ma aktywnego klucza osobistego — zakup LENS PRO nie może wystartować. Zaloguj się ponownie albo załóż konto od nowa.');
      }
      const origin = new URL(req.url).origin;
      const session = await createCheckoutSession(env, key, 'lens', origin);
      return json({ checkout_url: session.checkoutUrl, session_id: session.sessionId }, 201);
    }
    // CF-30/CF-32: checkout PEŁNEJ rejestracji (abonament
    // 15 zł miesięcznie, rodzaj 'pelna_rejestracja') dla konta WSTĘPNEGO. Kontekst
    // klucza budujemy z samego konta (sessionKeyContext celowo
    // zwraca null dla kont wstępnych — to jest jedyna płatna
    // trasa, która ma dla nich działać). NIC się tu nie aktywuje:
    // aktywacja należy do zweryfikowanego webhooka Stripe.
    if (path === '/v1/ecosystem/rejestracja/checkout' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      if (account.registration_stage !== 'free') {
        throw new HttpError(409, 'already_full', 'To konto jest już pełne — pełna rejestracja jest dawno za Tobą.');
      }
      if (!account.personal_key_id) {
        throw new HttpError(409, 'account_not_preliminary', 'Pełną rejestrację może wykupić tylko konto wstępne z aktywnym kluczem osobistym.');
      }
      const key: ApiKeyContext = {
        keyId: account.personal_key_id,
        organizationId: account.organization_id,
        scopes: [],
        keyName: 'ecosystem-account',
        applicationId: null,
      };
      const origin = new URL(req.url).origin;
      const session = await createCheckoutSession(env, key, 'pelna_rejestracja', origin);
      return json({ checkout_url: session.checkoutUrl, session_id: session.sessionId }, 201);
    }
    if (path === '/v1/ecosystem/tutorial' && method === 'PUT') {
      const account = await requireEcosystemSession(env, req);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const updated = await updateTutorial(env, account, {
        step: typeof body['step'] === 'number' ? body['step'] : undefined,
        done: typeof body['done'] === 'boolean' ? body['done'] : undefined,
        skipped: typeof body['skipped'] === 'boolean' ? body['skipped'] : undefined,
      });
      return json({ account: accountDto(updated) });
    }
    // CF-30: zmiana epickiego profilu przez właściciela konta
    // (kolor znaku z palety podmiotów + widoczność nazwy w
    // warstwie publicznej). To NIE jest ekran ustawień — te same
    // zmiany CORE wykonuje rozmową; trasa jest ich wykonawcą.
    if (path === '/v1/ecosystem/profile' && method === 'PUT') {
      const account = await requireEcosystemSession(env, req);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const updated = await updateProfile(env, account, {
        profileAccent: body['profile_accent'] === null ? null : typeof body['profile_accent'] === 'string' ? body['profile_accent'] : undefined,
        profileShowName: typeof body['profile_show_name'] === 'boolean' ? body['profile_show_name'] : undefined,
      });
      return json({ account: accountDto(updated) });
    }

    // ---------------------------------------------------------- CF-35 baza numerów AXUI (model WhatsApp)
    // Rejestr numerów (migracja 0050, src/phonebook.ts): numer
    // telefonu E.164 jest adresem konta, na który dzwonią persony
    // CORE i HALO; użytkownik dzwoni z aplikacji do CORE/HALO.
    // KOREKTA ZAKRESU 2026-12-30 06:30: brak połączeń między
    // użytkownikami i książki kontaktów — rejestr nie odpowiada
    // publicznie na żadne zapytania o cudze numery.
    if (path === '/v1/phone/me' && method === 'GET') {
      const account = await requireEcosystemSession(env, req);
      return json({ phone: ownPhoneDto(await getOwnEntry(db, account.id)) });
    }
    if (path === '/v1/phone' && method === 'PUT') {
      const account = await requireEcosystemSession(env, req);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const entry = await setOwnNumber(db, account, String(body['phone'] ?? ''));
      return json({ phone: ownPhoneDto(entry) });
    }
    // Połączenie testowe: CORE dzwoni na numer właściciela w
    // aplikacji; odebranie weryfikuje osiągalność numeru
    // (status declared -> reachable). Bez SMS-ów i bez operatora.
    if (path === '/v1/phone/test-call' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      const entry = await getOwnEntry(db, account.id);
      if (!entry) throw new HttpError(409, 'phone_not_registered', 'Najpierw podaj numer telefonu w profilu — połączenie testowe nie ma dokąd zadzwonić.');
      if (!env.CALL_SIGNALING) throw new HttpError(503, 'signaling_unconfigured', 'Sygnalizacja połączeń nie jest skonfigurowana na tym Workerze.');
      const result = await initiateCallViaSignaling(env, { accountId: account.id, persona: 'core', direction: 'in', kind: 'test' });
      return json({ status: result.status, call_id: result.call_id, phone_status: entry.status });
    }
    // CF-35b: weryfikacja SMS numeru (Firebase Phone Auth) —
    // ścieżka opcjonalna obok połączenia testowego. Fail-closed:
    // bez sekretu FIREBASE_SERVICE_ACCOUNT_JSON trasy zwracają
    // 503 sms_not_configured, a klient widzi available=false.
    if (path === '/v1/phone/sms-config' && method === 'GET') {
      await requireEcosystemSession(env, req);
      return json(smsClientConfig(env));
    }
    if (path === '/v1/phone/sms-begin' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      if (!smsClientConfig(env).available) {
        return json({ error: 'sms_not_configured', message: 'Weryfikacja SMS nie jest jeszcze skonfigurowana po stronie CORE.' }, 503);
      }
      const entry = await beginSmsSend(db, { accountId: account.id, ip: req.headers.get('cf-connecting-ip') });
      return json({ ok: true, phone: entry.phone_e164 });
    }
    if (path === '/v1/phone/verify-sms' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body['id_token'] !== 'string') throw new HttpError(400, 'invalid_body', 'Wymagany jest token Firebase po potwierdzeniu kodu SMS.');
      const entry = await confirmSmsVerification(env, { accountId: account.id, idToken: body['id_token'], ip: req.headers.get('cf-connecting-ip') });
      return json({ phone: ownPhoneDto(entry) });
    }
    if (path === '/v1/calls/config' && method === 'GET') {
      await requireEcosystemSession(env, req);
      return json({ ...iceServers(env), signaling: env.CALL_SIGNALING ? 'configured' : 'unconfigured' });
    }
    // Użytkownik dzwoni z aplikacji do persony (CORE albo HALO —
    // wybór w aplikacji; to jest „dzwonię do CORE / do HALO").
    if (path === '/v1/calls/start' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const persona = body['persona'] === 'halo' ? 'halo' : 'core';
      if (!env.CALL_SIGNALING) throw new HttpError(503, 'signaling_unconfigured', 'Sygnalizacja połączeń nie jest skonfigurowana na tym Workerze.');
      const result = await initiateCallViaSignaling(env, { accountId: account.id, persona, direction: 'out', kind: 'call' });
      return json({ status: result.status, call_id: result.call_id, persona });
    }
    // Przekierowanie trwającej rozmowy z CORE do HALO (przycisk na
    // ekranie rozmowy; ta sama ścieżka, którą wykonuje narzędzie
    // czatu core_transfer_to_halo).
    if (path === '/v1/calls/transfer' && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const reason = body && typeof body['reason'] === 'string' ? body['reason'].slice(0, 500) : null;
      if (!env.CALL_SIGNALING) throw new HttpError(503, 'signaling_unconfigured', 'Sygnalizacja połączeń nie jest skonfigurowana na tym Workerze.');
      const stub = env.CALL_SIGNALING.get(env.CALL_SIGNALING.idFromName('axui-calls'));
      const res = await stub.fetch('https://calls.internal/transfer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: account.id, reason }),
      });
      const data = (await res.json().catch(() => null)) as { status: string; call_id: string | null } | null;
      if (!data || data.status !== 'transferred') {
        throw new HttpError(409, 'no_active_core_call', 'Nie ma aktywnej rozmowy z CORE do przekierowania — przekierowanie działa w trakcie rozmowy głosowej z CORE.');
      }
      return json({ status: 'transferred', call_id: data.call_id, transferred_to: 'halo' });
    }
    if (path === '/v1/calls/history' && method === 'GET') {
      const account = await requireEcosystemSession(env, req);
      const url = new URL(req.url);
      const limit = Number(url.searchParams.get('limit') ?? '50');
      return json({ calls: await listCallHistory(db, account.id, Number.isFinite(limit) ? limit : 50) });
    }
    if (path === '/v1/calls/voicemail' && method === 'GET') {
      const account = await requireEcosystemSession(env, req);
      return json({ messages: await listVoiceMessages(db, account.id) });
    }
    const voicemailAudioMatch = path.match(/^\/v1\/calls\/voicemail\/([0-9a-f-]+)\/audio$/);
    if (voicemailAudioMatch && method === 'GET') {
      const account = await requireEcosystemSession(env, req);
      const row = await getVoiceMessageAudio(db, account.id, voicemailAudioMatch[1] as string);
      if (!row || !row.audio_base64) throw new HttpError(404, 'voicemail_audio_not_found', 'Ta wiadomość nie ma nagrania audio.');
      const binary = atob(row.audio_base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Response(bytes, { status: 200, headers: { 'content-type': row.audio_mime ?? 'audio/webm', 'cache-control': 'private, no-store' } });
    }
    const voicemailListenedMatch = path.match(/^\/v1\/calls\/voicemail\/([0-9a-f-]+)\/listened$/);
    if (voicemailListenedMatch && method === 'POST') {
      const account = await requireEcosystemSession(env, req);
      const ok = await markVoiceMessageListened(db, account.id, voicemailListenedMatch[1] as string);
      if (!ok) throw new HttpError(404, 'voicemail_not_found', 'Nie ma takiej wiadomości w Twojej skrzynce.');
      return json({ ok: true });
    }
    // Kanał sygnalizacji: upgrade WebSocket po zalogowanej sesji
    // ekosystemu; tożsamość konta idzie do DO nagłówkami (DO nie
    // ufa niczemu od klienta poza tym kanałem).
    if (path === '/v1/calls/ws' && method === 'GET') {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(400, 'websocket_required', 'Ta trasa przyjmuje tylko połączenia WebSocket.');
      const account = await requireEcosystemSession(env, req);
      if (!env.CALL_SIGNALING) throw new HttpError(503, 'signaling_unconfigured', 'Sygnalizacja połączeń nie jest skonfigurowana na tym Workerze.');
      const stub = env.CALL_SIGNALING.get(env.CALL_SIGNALING.idFromName('axui-calls'));
      const headers = new Headers(req.headers);
      headers.set('x-account-id', account.id);
      headers.set('x-organization-id', account.organization_id);
      if (account.public_id != null) headers.set('x-public-id', String(account.public_id));
      return stub.fetch(new Request('https://calls.internal/ws', { method: 'GET', headers }));
    }

    // ---------------------------------------------------------- CF-22 AppLink (ecosystem handoff)
    // The mechanism of docs/ECOSYSTEM_IDENTITY.md §7a, implemented
    // in src/applink.ts: issue a one-time signed token for the
    // caller's OWN organization, exchange a presented token
    // exactly once, read the organization's app links. Without
    // APPLINK_SECRET all three answer applink_unconfigured.
    if (path === '/v1/applink/tokens' && method === 'POST') {
      // CF-30: konto WSTĘPNE dostaje uczciwą odmowę po nazwie, nie
      // gołe 401 z bramki klucza — komunikat mówi, co dokładnie
      // odblokowuje przejścia (pełna rejestracja po samouczku).
      const preAuth = req.headers.get('authorization') ?? '';
      if (preAuth.startsWith('Bearer ')) {
        const preAccount = await resolveSessionAccount(env, preAuth.slice('Bearer '.length).trim());
        if (preAccount?.registration_stage === 'free') {
          throw new HttpError(403, 'account_preliminary', 'Konto wstępne: przejścia do aplikacji odblokowuje pełna rejestracja (abonament 15 zł miesięcznie, po samouczku). Na razie masz numer ID, samouczek i wprowadzenie.');
        }
      }
      const key = await requireApiKey(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body['target_app'] !== 'string') throw new HttpError(400, 'invalid_body', 'JSON body with target_app (core|saldo|halo) required');
      // An ecosystem session names its account (the exchange can
      // then mint a session at the target); an owner API key
      // issues claims-only tokens — the key itself is the owner's
      // credential, no session is minted for it.
      let accountId: string | null = null;
      const auth = req.headers.get('authorization') ?? '';
      if (auth.startsWith('Bearer eco_')) {
        const account = await resolveSessionAccount(env, auth.slice('Bearer '.length).trim());
        accountId = account?.id ?? null;
      }
      const issued = await issueApplinkToken(env, {
        accountId,
        organizationId: key.organizationId,
        targetApp: body['target_app'],
        requestOrigin: url.origin,
        actorType: accountId ? 'ecosystem_account' : 'api_key',
      });
      return json(issued, 201);
    }
    if (path === '/v1/applink/exchange' && method === 'POST') {
      // No API key here: the signed one-time token IS the
      // credential. Verification + single-use live in applink.ts.
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body['token'] !== 'string') throw new HttpError(400, 'invalid_body', 'JSON body with token required');
      const exchanged = await exchangeApplinkToken(env, body['token']);
      return json(exchanged);
    }
    if (path === '/v1/applink/links' && method === 'GET') {
      const key = await requireApiKey(env, req, 'core:read');
      return json(await applinkLinks(env, key.organizationId, url.origin));
    }

    // ---------------------------------------------------------- sources
    if (path === '/v1/sources' && method === 'GET') {
      await requireApiKey(env, req, 'sources:read');
      const { results } = await db.prepare('SELECT * FROM sources ORDER BY id ASC').all<Record<string, unknown>>();
      return json({ items: results });
    }
    const verifyMatch = /^\/v1\/sources\/([a-z0-9-]+)\/verify$/.exec(path);
    if (verifyMatch && method === 'POST') {
      const key = await requireApiKey(env, req, 'sources:write');
      const sourceId = verifyMatch[1]!;
      const source = await db.prepare('SELECT id FROM sources WHERE id = ?').bind(sourceId).first();
      if (!source) throw new HttpError(404, 'not_found', 'Source not found');
      const started = Date.now();
      try {
        await probeSource(env, sourceId);
        await db
          .prepare('UPDATE sources SET last_checked_at = ?, last_status = ?, last_latency_ms = ?, last_error = NULL WHERE id = ?')
          .bind(nowIso(), 'connected', Date.now() - started, sourceId)
          .run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'source.verify',
          entityType: 'source',
          entityId: sourceId,
          metadata: { ok: true },
        });
        return json({ id: sourceId, ok: true, latency_ms: Date.now() - started });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await db
          .prepare('UPDATE sources SET last_checked_at = ?, last_status = ?, last_latency_ms = NULL, last_error = ? WHERE id = ?')
          .bind(nowIso(), 'error', message.slice(0, 500), sourceId)
          .run();
        return json({ id: sourceId, ok: false, error: message }, 502);
      }
    }

    // ---------------------------------------------------------- watch CRUD
    if (path === '/v1/watch' && method === 'GET') {
      const key = await requireApiKey(env, req, 'watch:read');
      const { results } = await db
        .prepare('SELECT * FROM watch_targets WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(key.organizationId)
        .all<WatchRow & Record<string, unknown>>();
      return json({ items: results.map(watchDto) });
    }
    if (path === '/v1/watch' && method === 'POST') {
      const key = await requireApiKey(env, req, 'watch:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const type = String(body['type'] ?? '');
      const rawTargetRef = String(body['target_ref'] ?? '').trim();
      if (!WATCH_TYPES.includes(type as (typeof WATCH_TYPES)[number])) {
        throw new HttpError(400, 'invalid_type', `type must be one of: ${WATCH_TYPES.join(', ')}`);
      }
      if (!rawTargetRef) throw new HttpError(400, 'invalid_target', 'target_ref is required');
      // CF-4/CF-5 types validate + normalize their target grammar at
      // creation (sejm "10"/"10/71", dane-gov-pl "dataset:<id>"/query,
      // github "owner/repo[#feed]", wikidata "Q<id>[#P<id>,...]",
      // wikipedia "[lang:]Title[#content]", eur-lex a guarded SPARQL
      // SELECT) so a malformed target fails here with a 400, not at
      // the first cron check.
      let targetRef = rawTargetRef;
      try {
        targetRef = validateWatchTarget(type, rawTargetRef);
      } catch (e) {
        if (e instanceof ProviderError) throw new HttpError(400, e.code, e.message);
        throw e;
      }
      const scheduleMinutes = Math.max(5, Math.floor(Number(body['schedule_minutes'] ?? 60)) || 60);
      // GitHub's unauthenticated ceiling is 60 req/h for the whole
      // edition; a 5-minute composite watch alone would spend 36/h.
      // The budget guard is the hard stop, this floor is the guardrail
      // that keeps one watch from starving the rest by default.
      if (type === 'github' && scheduleMinutes < 15) {
        throw new HttpError(
          400,
          'invalid_schedule',
          'github watches require schedule_minutes >= 15 (shared 60 req/h unauthenticated budget; see README)',
        );
      }
      const thresholdRaw = Number(body['significance_threshold'] ?? 0);
      const threshold = Number.isFinite(thresholdRaw) ? Math.min(1, Math.max(0, thresholdRaw)) : 0;
      const id = newId();
      const now = nowIso();
      await db
        .prepare(
          `INSERT INTO watch_targets (id, organization_id, type, target_ref, title, schedule_minutes, significance_threshold, status, next_run_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .bind(id, key.organizationId, type, targetRef, String(body['title'] ?? ''), scheduleMinutes, threshold, now, now)
        .run();
      await appendAudit(db, {
        organizationId: key.organizationId,
        actorType: 'api_key',
        action: 'watch.create',
        entityType: 'watch',
        entityId: id,
        metadata: { type, target_ref: targetRef },
      });
      const created = await loadWatch(db, key.organizationId, id);
      return json(watchDto(created), 201);
    }
    const watchMatch = /^\/v1\/watch\/([0-9a-f-]{36})(?:\/(pause|resume|check|snapshots))?$/.exec(path);
    if (watchMatch) {
      const id = watchMatch[1]!;
      const action = watchMatch[2];
      if (method === 'GET' && !action) {
        const key = await requireApiKey(env, req, 'watch:read');
        return json(watchDto(await loadWatch(db, key.organizationId, id)));
      }
      if (method === 'GET' && action === 'snapshots') {
        const key = await requireApiKey(env, req, 'watch:read');
        await loadWatch(db, key.organizationId, id);
        const { results } = await db
          .prepare('SELECT id, content_hash, summary, fetched_at FROM snapshots WHERE watch_id = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 100')
          .bind(id)
          .all<Record<string, unknown>>();
        return json({ items: results });
      }
      if (method === 'POST' && (action === 'pause' || action === 'resume')) {
        const key = await requireApiKey(env, req, 'watch:write');
        await loadWatch(db, key.organizationId, id);
        const status = action === 'pause' ? 'paused' : 'active';
        await db
          .prepare('UPDATE watch_targets SET status = ?, next_run_at = ? WHERE id = ?')
          .bind(status, action === 'resume' ? nowIso() : (await loadWatch(db, key.organizationId, id)).next_run_at, id)
          .run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: `watch.${action}`,
          entityType: 'watch',
          entityId: id,
          metadata: {},
        });
        return json(watchDto(await loadWatch(db, key.organizationId, id)));
      }
      if (method === 'POST' && action === 'check') {
        const key = await requireApiKey(env, req, 'watch:write');
        await loadWatch(db, key.organizationId, id);
        const result = await runWatchCheck(env, id);
        // skipped = budget guard refused before spending upstream
        // quota (CF-4): 429, with retry_at in the body.
        return json(result, result.status === 'error' ? 502 : result.status === 'skipped' ? 429 : 200);
      }
      if (method === 'DELETE' && !action) {
        const key = await requireApiKey(env, req, 'watch:write');
        await loadWatch(db, key.organizationId, id);
        await db.prepare('DELETE FROM watch_targets WHERE id = ?').bind(id).run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'watch.delete',
          entityType: 'watch',
          entityId: id,
          metadata: {},
        });
        return json({ deleted: true });
      }
    }

    // ---------------------------------------------------------- missions (CF-2)
    if (path === '/v1/usage/steps' && method === 'GET') {
      await requireApiKey(env, req, 'missions:read');
      return json(await getStepBudget(env));
    }
    if (path === '/v1/missions' && method === 'GET') {
      const key = await requireApiKey(env, req, 'missions:read');
      const { results } = await db
        .prepare('SELECT * FROM missions WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(key.organizationId)
        .all<MissionRow>();
      return json({ items: results.map((m) => missionDto(m)) });
    }
    if (path === '/v1/missions' && method === 'POST') {
      const key = await requireApiKey(env, req, 'missions:write');
      // Stage 8 idempotency, per-API-key namespace (Stage 8 audit fix):
      // the stored creation response is replayed verbatim; a unique
      // race resolves to the stored response, never a 500.
      const idemKey = req.headers.get('idempotency-key');
      if (!idemKey || idemKey.length < 8 || idemKey.length > 128) {
        throw new HttpError(400, 'invalid_idempotency_key', 'Idempotency-Key header is required for mission creation (8-128 chars)');
      }
      const endpoint = 'POST /v1/missions';
      const replay = await db
        .prepare('SELECT response_status, response_body FROM idempotency_keys WHERE organization_id = ? AND key_id = ? AND idem_key = ? AND endpoint = ?')
        .bind(key.organizationId, key.keyId, idemKey, endpoint)
        .first<{ response_status: number; response_body: string }>();
      if (replay) return json(JSON.parse(replay.response_body) as unknown, replay.response_status);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const { mission, steps } = await createMissionRecord(env, key, {
        templateKey: typeof body['template_key'] === 'string' ? body['template_key'] : undefined,
        templateDef: body['template'] ?? undefined,
        title: typeof body['title'] === 'string' ? body['title'] : undefined,
        goal: typeof body['goal'] === 'string' ? body['goal'] : undefined,
        input: (body['input'] ?? {}) as Record<string, unknown>,
      });
      // CF-24: the strategy layer plans the mission BEFORE the
      // executor starts. Small missions pass through with no
      // planning overhead; a held plan (large mission) or a
      // deferred plan (off-peak batch) must NOT start here — the
      // approval resolution / the cron wake starts it later. A
      // planner failure never blocks creation: the mission runs
      // unplanned (balanced) and the failure is audited inside
      // planMission's callers' contract — here it degrades to a
      // null plan, surfaced honestly in the response.
      const plan = await planMission(env, key, mission, steps).catch(() => null);
      const executor = selectExecutor(env);
      const created: Record<string, unknown> = { ...missionDto(mission, steps), executor: executor.kind };
      if (plan) {
        created['strategy'] = {
          planned: plan.planned,
          strategy_run_id: plan.strategy_run_id,
          task_type: plan.task_type,
          chosen_variant: plan.chosen_variant,
          variants: plan.variants,
          held_for_approval: plan.held_for_approval,
          approval_id: plan.approval_id,
          deferred_until: plan.deferred_until,
        };
      }
      await db
        .prepare(
          `INSERT INTO idempotency_keys (organization_id, key_id, idem_key, endpoint, response_status, response_body, created_at)
           VALUES (?, ?, ?, ?, 201, ?, ?) ON CONFLICT (organization_id, key_id, idem_key, endpoint) DO NOTHING`,
        )
        .bind(key.organizationId, key.keyId, idemKey, endpoint, JSON.stringify(created), nowIso())
        .run();
      const stored = await db
        .prepare('SELECT response_status, response_body FROM idempotency_keys WHERE organization_id = ? AND key_id = ? AND idem_key = ? AND endpoint = ?')
        .bind(key.organizationId, key.keyId, idemKey, endpoint)
        .first<{ response_status: number; response_body: string }>();
      if (stored && stored.response_body !== JSON.stringify(created)) {
        // Lost a create race: another request with the same key
        // committed first. Our mission row exists but was never
        // started; return the winner's response (Stage 8 semantics).
        return json(JSON.parse(stored.response_body) as unknown, stored.response_status);
      }
      // The mission and its idempotency record are committed above;
      // an executor start failure is recorded and surfaced, never a
      // 500 that the idempotent replay would contradict. The stored
      // response is updated so replays tell the same story.
      // CF-24: a held or deferred plan skips the start entirely —
      // the mission waits for the plan approval / the off-peak
      // wake, and the response says so instead of pretending.
      const planHoldsStart = plan !== null && (plan.held_for_approval || plan.deferred_until !== null);
      if (planHoldsStart) {
        created['executor_started'] = false;
        created['executor_note'] = plan.held_for_approval ? 'held_for_plan_approval' : 'deferred_off_peak';
        await db
          .prepare('UPDATE idempotency_keys SET response_body = ? WHERE organization_id = ? AND key_id = ? AND idem_key = ? AND endpoint = ?')
          .bind(JSON.stringify(created), key.organizationId, key.keyId, idemKey, endpoint)
          .run();
        return json(created, 201);
      }
      const executorStart = await startMissionExecutor(env, mission.id, ctx ? (p) => ctx.waitUntil(p) : undefined);
      if (!executorStart.started) {
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'mission.executor_start_failed',
          entityType: 'mission',
          entityId: mission.id,
          metadata: { executor: executorStart.kind, error: executorStart.error ?? 'unknown' },
        });
        created['executor_started'] = false;
        created['executor_error'] = executorStart.error ?? 'unknown';
        await db
          .prepare('UPDATE idempotency_keys SET response_body = ? WHERE organization_id = ? AND key_id = ? AND idem_key = ? AND endpoint = ?')
          .bind(JSON.stringify(created), key.organizationId, key.keyId, idemKey, endpoint)
          .run();
      }
      return json(created, 201);
    }
    const missionMatch = /^\/v1\/missions\/([0-9a-f-]{36})(?:\/(approve|reject|reconcile|close))?$/.exec(path);
    if (missionMatch) {
      const missionId = missionMatch[1]!;
      const action = missionMatch[2];
      if (method === 'GET' && !action) {
        const key = await requireApiKey(env, req, 'missions:read');
        const mission = await loadMission(db, key.organizationId, missionId);
        const steps = await loadSteps(db, missionId);
        return json(missionDto(mission, steps));
      }
      if (method === 'POST' && (action === 'approve' || action === 'reject')) {
        const key = await requireApiKey(env, req, 'missions:approve');
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const result = await decideApproval(
          env,
          key,
          missionId,
          action === 'approve' ? 'approved' : 'rejected',
          typeof body['step_key'] === 'string' ? body['step_key'] : undefined,
        );
        const executor = selectExecutor(env);
        const resume = await executor.resume(env, missionId, action === 'approve' ? 'approved' : 'rejected', ctx ? (p) => ctx.waitUntil(p) : undefined);
        const mission = await loadMission(db, key.organizationId, missionId);
        const steps = await loadSteps(db, missionId);
        const dto = missionDto(mission, steps) as Record<string, unknown>;
        dto['resume'] = { executor: executor.kind, resumed: resume.resumed, ...(resume.error ? { error: resume.error } : {}) };
        // CF-7: an approved draft carries the one-time execution
        // token (PCAFE) — shown here once; D1 stores only its hash.
        if (result.executionToken) {
          dto['execution_token'] = {
            token: result.executionToken.token,
            token_id: result.executionToken.token_id,
            package_hash: result.executionToken.package_hash,
            expires_at: result.executionToken.expires_at,
          };
        }
        return json(dto);
      }
      if (method === 'POST' && action === 'reconcile') {
        const key = await requireApiKey(env, req, 'missions:approve');
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const resolution = body['resolution'];
        if (resolution !== 'requeue' && resolution !== 'fail') {
          throw new HttpError(400, 'invalid_resolution', "resolution must be 'requeue' or 'fail'");
        }
        const result = await reconcileMission(env, key, missionId, resolution);
        if (resolution === 'requeue') {
          const executorStart = await startMissionExecutor(env, missionId, ctx ? (p) => ctx.waitUntil(p) : undefined);
          if (!executorStart.started) {
            await appendAudit(db, {
              organizationId: key.organizationId,
              actorType: 'api_key',
              action: 'mission.executor_start_failed',
              entityType: 'mission',
              entityId: missionId,
              metadata: { executor: executorStart.kind, error: executorStart.error ?? 'unknown', via: 'reconcile_requeue' },
            });
          }
          const mission = await loadMission(db, key.organizationId, missionId);
          const steps = await loadSteps(db, missionId);
          const dto = missionDto(mission, steps) as Record<string, unknown>;
          dto['executor'] = {
            kind: executorStart.kind,
            started: executorStart.started,
            ...(executorStart.error ? { error: executorStart.error } : {}),
          };
          return json(dto);
        }
        return json(missionDto(result.mission, result.steps));
      }
      if (method === 'POST' && action === 'close') {
        // ARCYDZIEŁO 0.34: zamknięcie operatorskie misji, która
        // nigdy nie wystartowała — z powodem w rejestrze, bez
        // cichego kasowania kolejki (src/missions.ts).
        const key = await requireApiKey(env, req, 'missions:write');
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const { closeQueuedMission } = await import('./missions.js');
        const result = await closeQueuedMission(env, {
          organizationId: key.organizationId,
          missionId,
          reason: typeof body['reason'] === 'string' ? body['reason'] : '',
        });
        const mission = await loadMission(db, key.organizationId, missionId);
        const steps = await loadSteps(db, missionId);
        const dto = missionDto(mission, steps) as Record<string, unknown>;
        dto['closed'] = result;
        return json(dto);
      }
    }

    // ---------------------------------------------------------- CF-7 pyramid: agents
    if (path === '/v1/agents' && method === 'GET') {
      await requireApiKey(env, req, 'agents:read');
      await ensureAgentContracts(db);
      const { results } = await db
        .prepare('SELECT agent_id, version, tier FROM agent_contracts ORDER BY agent_id ASC')
        .all<{ agent_id: string; version: string; tier: string }>();
      const registered = new Map(results.map((r) => [r.agent_id, r]));
      return json({
        items: AGENT_CONTRACTS.map((c) => ({
          ...contractDto(c),
          registered_version: registered.get(c.id)?.version ?? null,
        })),
        tiers: { worker: 12, supervisor: 6, coordinator: 3 },
        note: 'SECURITY is not an agent in the CF edition: it is the deterministic layer-0 policy gate (design §4.2). can_execute is false for every agent — the CF edition executes nothing externally.',
      });
    }
    const agentMatch = /^\/v1\/agents\/([A-Z_]+)$/.exec(path);
    if (agentMatch && method === 'GET') {
      await requireApiKey(env, req, 'agents:read');
      const contract = getContract(agentMatch[1]!);
      if (!contract) throw new HttpError(404, 'not_found', `Agent '${agentMatch[1]}' not found`);
      return json(contractDto(contract));
    }

    // ---------------------------------------------------------- CF-7 findings
    if (path === '/v1/findings' && method === 'GET') {
      const key = await requireApiKey(env, req, 'missions:read');
      const missionId = url.searchParams.get('mission_id') ?? undefined;
      const rows = await listFindings(db, key.organizationId, missionId);
      return json({ items: rows.map(findingDto) });
    }

    // ---------------------------------------------------------- CF-7 Failure Memory
    if (path === '/v1/failures' && method === 'GET') {
      const key = await requireApiKey(env, req, 'learning:read');
      const { results } = await db
        .prepare(
          `SELECT f.*, (SELECT COUNT(*) FROM failure_attempts fa WHERE fa.failure_id = f.id) AS attempts,
                  (SELECT COUNT(*) FROM retry_justifications rj WHERE rj.failure_id = f.id) AS justifications
             FROM failures f WHERE f.org_id = ? ORDER BY f.last_seen_at DESC LIMIT 100`,
        )
        .bind(key.organizationId)
        .all<Record<string, unknown>>();
      return json({
        items: results.map((r) => ({ ...r, context: JSON.parse(String(r['context_json'] ?? '{}')), context_json: undefined })),
      });
    }
    const failureMatch = /^\/v1\/failures\/([0-9a-f-]{36})(\/justify)?$/.exec(path);
    if (failureMatch) {
      const failureId = failureMatch[1]!;
      if (method === 'GET' && !failureMatch[2]) {
        const key = await requireApiKey(env, req, 'learning:read');
        const failure = await db
          .prepare('SELECT * FROM failures WHERE org_id = ? AND id = ?')
          .bind(key.organizationId, failureId)
          .first<Record<string, unknown>>();
        if (!failure) throw new HttpError(404, 'not_found', 'Failure not found');
        const { results: attempts } = await db
          .prepare('SELECT * FROM failure_attempts WHERE failure_id = ? ORDER BY created_at ASC')
          .bind(failureId)
          .all<Record<string, unknown>>();
        const { results: justifications } = await db
          .prepare('SELECT * FROM retry_justifications WHERE failure_id = ? ORDER BY created_at ASC')
          .bind(failureId)
          .all<Record<string, unknown>>();
        return json({ ...failure, context: JSON.parse(String(failure['context_json'] ?? '{}')), context_json: undefined, attempts, justifications });
      }
      if (method === 'POST' && failureMatch[2] === '/justify') {
        const key = await requireApiKey(env, req, 'learning:write');
        const failure = await db
          .prepare('SELECT * FROM failures WHERE org_id = ? AND id = ?')
          .bind(key.organizationId, failureId)
          .first<{ id: string; strategy_key: string; error_class: string }>();
        if (!failure) throw new HttpError(404, 'not_found', 'Failure not found');
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        const justification = String(body?.['justification'] ?? '').trim();
        if (justification.length < 10) {
          throw new HttpError(400, 'invalid_justification', 'justification must explain what changed (>= 10 chars) — anti-repeat is lifted by evidence, not by a click');
        }
        const id = newId();
        await db
          .prepare(
            'INSERT INTO retry_justifications (id, org_id, strategy_key, error_class, justification, failure_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(id, key.organizationId, failure.strategy_key, failure.error_class, justification, failure.id, nowIso())
          .run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'learning.retry_justified',
          entityType: 'failure',
          entityId: failure.id,
          metadata: { strategy_key: failure.strategy_key, error_class: failure.error_class },
        });
        return json({ id, failure_id: failure.id, strategy_key: failure.strategy_key, error_class: failure.error_class, anti_repeat_lifted: true }, 201);
      }
    }

    // ---------------------------------------------------------- CF-7 learning proposals
    if (path === '/v1/learning/proposals' && method === 'GET') {
      const key = await requireApiKey(env, req, 'learning:read');
      const { results } = await db
        .prepare('SELECT * FROM learning_proposals WHERE org_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(key.organizationId)
        .all<Parameters<typeof proposalDto>[0]>();
      return json({ items: results.map(proposalDto) });
    }
    if (path === '/v1/learning/proposals' && method === 'POST') {
      const key = await requireApiKey(env, req, 'learning:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const scope = String(body['scope'] ?? '');
      const strategyKey = String(body['strategy_key'] ?? '');
      if (!scope || !strategyKey) throw new HttpError(400, 'invalid_proposal', 'scope and strategy_key are required');
      const proposal = await createProposal(db, {
        organizationId: key.organizationId,
        scope,
        strategyKey,
        payload: (body['payload'] ?? {}) as Record<string, unknown>,
        evidence: Array.isArray(body['evidence']) ? body['evidence'] : [],
      });
      return json(proposalDto(proposal), 201);
    }
    const proposalMatch = /^\/v1\/learning\/proposals\/([0-9a-f-]{36})(\/backtest|\/transition)?$/.exec(path);
    if (proposalMatch) {
      const proposalId = proposalMatch[1]!;
      const action = proposalMatch[2];
      if (method === 'POST' && action === '/backtest') {
        const key = await requireApiKey(env, req, 'learning:write');
        const proposal = await loadProposal(db, key.organizationId, proposalId);
        if (!proposal) throw new HttpError(404, 'not_found', 'Proposal not found');
        const result = await runProposalBacktest(db, proposal);
        await db
          .prepare('UPDATE learning_proposals SET backtest_json = ?, updated_at = ? WHERE id = ?')
          .bind(JSON.stringify(result), nowIso(), proposalId)
          .run();
        return json({ proposal_id: proposalId, backtest: result });
      }
      if (method === 'POST' && action === '/transition') {
        const key = await requireApiKey(env, req, 'learning:write');
        const proposal = await loadProposal(db, key.organizationId, proposalId);
        if (!proposal) throw new HttpError(404, 'not_found', 'Proposal not found');
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const to = String(body['to'] ?? '') as ProposalStage;
        try {
          const { proposal: updated } = await transitionProposal(db, proposal, to, {
            acknowledgeErrorCost: body['acknowledge_error_cost'] === true,
          });
          return json(proposalDto(updated));
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (message.startsWith('invalid_transition') || message.includes('_gate:')) {
            throw new HttpError(409, 'proposal_gate', message);
          }
          throw e;
        }
      }
    }
    if (path === '/v1/learning/scorecards' && method === 'GET') {
      const key = await requireApiKey(env, req, 'learning:read');
      return json({ items: await computeScorecards(db, key.organizationId) });
    }

    // ---------------------------------------------------------- CF-7 AI usage + execution tokens
    if (path === '/v1/ai/usage' && method === 'GET') {
      await requireApiKey(env, req, 'ai:read');
      const usage = await aiUsage(db, env);
      const { results } = await db
        .prepare(
          `SELECT provider, model, status, COUNT(*) AS calls, COALESCE(SUM(actual_neurons), 0) AS neurons
             FROM model_calls WHERE created_at >= ? GROUP BY provider, model, status ORDER BY provider, model, status`,
        )
        .bind(`${usage.day}T00:00:00.000Z`)
        .all<Record<string, unknown>>();
      return json({ ...usage, calls_today: results, tracks: { 'workers-ai': 'unverified_live (binding code complete; no live call observed yet)', 'meta-muse': 'unconfigured (no API key; paid budget 0 USD)' } });
    }
    if (path === '/v1/execution-tokens/consume' && method === 'POST') {
      const key = await requireApiKey(env, req, 'missions:approve');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const token = String(body?.['token'] ?? '');
      const pkg = (body?.['package'] ?? null) as Record<string, unknown> | null;
      if (!token || !pkg) throw new HttpError(400, 'invalid_body', 'token and package are required');
      const result = await consumeExecutionToken(db, { organizationId: key.organizationId, token, package: pkg });
      if (!result.ok) throw new HttpError(409, 'token_rejected', result.reason);
      return json({ consumed: true, token_id: result.token_id, step_id: result.step_id });
    }

    // ---------------------------------------------------------- CF-8 Brain API
    // The brain for the owner's applications (design:
    // docs/CF8_BRAIN_DESIGN.md): tasks on the CF-7 pyramid, frozen
    // FORECASTs settled by feedback, organizational memory, people
    // (organization-scoped, never model material) and registered
    // decisions. No webhooks, no callbacks — applications poll.
    const brainCtx = (key: ApiKeyContext, app: { id: string }) => ({ organizationId: key.organizationId, applicationId: app.id });
    if (path === '/v1/brain/tasks' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:tasks:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      // CF-27: the kill-switch contract — with the brain OFF, task
      // creation is refused with the explicit off contract so the
      // app queues the action in its outbox instead of losing it.
      const modeInfo = await currentBrainMode(db, env, key.organizationId, 'brain_tasks');
      if (modeInfo.mode === 'off') return brainOffResponse();
      const result = await createBrainTask(env, key, app, body, req.headers.get('idempotency-key') ?? '', ctx ? (p) => ctx.waitUntil(p) : undefined);
      return json(brainEnvelope(result.dto, brainCtx(key, app), { verification: result.verification }), result.status, { 'x-core-brain-mode': modeInfo.mode });
    }
    if (path === '/v1/brain/tasks' && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:tasks:read');
      const items = await listBrainTasks(db, key.organizationId, url.searchParams.get('status') ?? undefined);
      return json(brainEnvelope({ items }, brainCtx(key, app)));
    }
    if (path === '/v1/brain/forecast/accuracy' && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:tasks:read');
      return json(brainEnvelope(await forecastAccuracy(db, key.organizationId), brainCtx(key, app)));
    }
    const brainTaskMatch = /^\/v1\/brain\/tasks\/([0-9a-f-]{36})$/.exec(path);
    if (brainTaskMatch && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:tasks:read');
      const { dto, verification } = await getBrainTask(db, key.organizationId, brainTaskMatch[1]!);
      return json(brainEnvelope(dto, brainCtx(key, app), { verification }));
    }
    if (path === '/v1/brain/feedback' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:feedback:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const result = await submitFeedback(env, key, app, body);
      return json(brainEnvelope(result, brainCtx(key, app)), 201);
    }
    if (path === '/v1/brain/memory' && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:memory:read');
      const rows = await listMemory(db, key.organizationId, {
        kind: url.searchParams.get('kind') ?? undefined,
        subjectKey: url.searchParams.get('subject_key') ?? undefined,
        status: url.searchParams.get('status') ?? undefined,
        limit: Number(url.searchParams.get('limit') ?? '50') || 50,
        offset: Number(url.searchParams.get('offset') ?? '0') || 0,
      });
      return json(brainEnvelope({ items: rows.map(memoryDto) }, brainCtx(key, app)));
    }
    if (path === '/v1/brain/memory' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:memory:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const row = await proposeMemory(env, key, app, body);
      return json(brainEnvelope(memoryDto(row), brainCtx(key, app)), 201);
    }
    if (path === '/v1/brain/decide' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:decide:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      // CF-27: decide is deterministic rules — it keeps working in
      // degraded and rules_only modes; only OFF refuses it.
      const modeInfo = await currentBrainMode(db, env, key.organizationId, 'brain_decide');
      if (modeInfo.mode === 'off') return brainOffResponse();
      const result = await decide(env, key, app, body);
      return json(brainEnvelope(result, brainCtx(key, app)), 201, { 'x-core-brain-mode': modeInfo.mode });
    }
    // ---------------------------------------------------------- CF-27 app outbox replay
    // The return path of the degradation contract: while the brain
    // was off or unreachable, the app queued intended actions
    // locally; now it replays them in ONE batch. Entries are
    // deduplicated by (org, application, client_id) — a repeated
    // replay is safe and reports 'duplicate' without re-executing.
    // Known actions dispatch to the real Brain surfaces (task /
    // feedback / memory, with the outbox client_id as the
    // idempotency key where the surface takes one); unknown
    // actions stay 'stored' — recorded, never silently dropped.
    if (path === '/v1/brain/outbox/replay' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:tasks:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || !Array.isArray(body['entries'])) throw new HttpError(400, 'invalid_body', 'JSON body with an entries array is required');
      const rawEntries = body['entries'] as unknown[];
      if (rawEntries.length > OUTBOX_MAX_BATCH) {
        throw new HttpError(400, 'outbox_batch_too_large', `at most ${OUTBOX_MAX_BATCH} entries per replay call`);
      }
      const entries: { client_id: string; action: string; payload: Record<string, unknown> }[] = [];
      for (const raw of rawEntries) {
        const e = (raw ?? {}) as Record<string, unknown>;
        const clientId = typeof e['client_id'] === 'string' ? e['client_id'] : '';
        const action = typeof e['action'] === 'string' ? e['action'] : '';
        const payload = (e['payload'] ?? {}) as Record<string, unknown>;
        if (!clientId || clientId.length > 128 || !action || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new HttpError(400, 'invalid_outbox_entry', 'each entry needs client_id (<=128 chars), action and a payload object');
        }
        if (JSON.stringify(payload).length > OUTBOX_MAX_PAYLOAD_CHARS) {
          throw new HttpError(400, 'invalid_outbox_entry', `payload exceeds ${OUTBOX_MAX_PAYLOAD_CHARS} chars`);
        }
        entries.push({ client_id: clientId, action, payload });
      }
      const stored = await storeOutboxEntries(db, { orgId: key.organizationId, applicationId: app.id, appName: app.name, entries });
      const results: Record<string, unknown>[] = [];
      for (const s of stored) {
        if (s.duplicate) {
          results.push({ client_id: s.client_id, action: s.action, status: 'duplicate', outbox_id: s.id });
          continue;
        }
        try {
          if (s.action === 'task') {
            const r = await createBrainTask(env, key, app, s.payload, `outbox:${s.client_id}`.slice(0, 128), ctx ? (p) => ctx.waitUntil(p) : undefined);
            const ref = typeof r.dto['id'] === 'string' ? r.dto['id'] : '';
            await updateOutboxDispatch(db, s.id, 'dispatched', ref);
            results.push({ client_id: s.client_id, action: s.action, status: 'dispatched', outbox_id: s.id, ref });
          } else if (s.action === 'feedback') {
            const r = await submitFeedback(env, key, app, s.payload);
            const ref = typeof r['feedback_id'] === 'string' ? r['feedback_id'] : '';
            await updateOutboxDispatch(db, s.id, 'dispatched', ref);
            results.push({ client_id: s.client_id, action: s.action, status: 'dispatched', outbox_id: s.id, ref });
          } else if (s.action === 'memory') {
            const row = await proposeMemory(env, key, app, s.payload);
            await updateOutboxDispatch(db, s.id, 'dispatched', row.id);
            results.push({ client_id: s.client_id, action: s.action, status: 'dispatched', outbox_id: s.id, ref: row.id });
          } else {
            results.push({ client_id: s.client_id, action: s.action, status: 'stored', outbox_id: s.id });
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await updateOutboxDispatch(db, s.id, 'error', undefined, message);
          results.push({ client_id: s.client_id, action: s.action, status: 'error', outbox_id: s.id, error: message });
        }
      }
      const modeInfo = await currentBrainMode(db, env, key.organizationId, 'outbox_replay');
      return json(brainEnvelope({ results, brain_mode: modeInfo.mode }, brainCtx(key, app)), 200, { 'x-core-brain-mode': modeInfo.mode });
    }
    // ---------------------------------------------------------- CF-8 people
    if (path === '/v1/brain/people' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:people:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      if (body['organization_id'] !== undefined) {
        throw new HttpError(400, 'invalid_person', 'organization_id is not accepted — the organization comes from the API key, never from the request');
      }
      const externalIds = Array.isArray(body['external_ids'])
        ? (body['external_ids'] as Record<string, unknown>[]).map((e) => ({
            external_ref: String(e['external_ref'] ?? ''),
            is_primary: e['is_primary'] === true,
          }))
        : typeof body['external_ref'] === 'string'
          ? [{ external_ref: body['external_ref'], is_primary: true }]
          : [];
      const person = await createPerson(env, key, app, {
        displayName: String(body['display_name'] ?? ''),
        externalIds,
      });
      return json(brainEnvelope(await personDto(db, person), brainCtx(key, app)), 201);
    }
    if (path === '/v1/brain/people' && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:people:read');
      const externalRef = url.searchParams.get('external_ref');
      if (!externalRef) throw new HttpError(400, 'invalid_query', 'external_ref query parameter is required for lookup');
      const row = await db
        .prepare(
          `SELECT p.* FROM persons p JOIN person_external_ids e ON e.person_id = p.id
            WHERE p.organization_id = ? AND e.application_id = ? AND e.external_ref = ?`,
        )
        .bind(key.organizationId, app.id, externalRef)
        .first<PersonRow>();
      if (!row) throw new HttpError(404, 'not_found', 'Person not found');
      return json(brainEnvelope(await personDto(db, row), brainCtx(key, app)));
    }
    const personMatch = /^\/v1\/brain\/people\/([0-9a-f-]{36})(?:\/(facts|corrections|preferences|interactions|export))?$/.exec(path);
    if (personMatch) {
      const personId = personMatch[1]!;
      const sub = personMatch[2];
      if (method === 'GET' && !sub) {
        const { key, app } = await requireBrain(env, req, 'brain:people:read');
        const person = await loadPerson(db, key.organizationId, personId);
        return json(brainEnvelope(await personDto(db, person), brainCtx(key, app)));
      }
      if (method === 'PATCH' && !sub) {
        const { key, app } = await requireBrain(env, req, 'brain:people:write');
        const person = await loadPerson(db, key.organizationId, personId);
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        const displayName = typeof body?.['display_name'] === 'string' ? body['display_name'].trim() : '';
        if (!displayName) throw new HttpError(400, 'invalid_person', 'display_name is required (facts are never edited in place — use corrections)');
        await db
          .prepare('UPDATE persons SET display_name = ?, version = version + 1, updated_at = ? WHERE id = ?')
          .bind(displayName, nowIso(), person.id)
          .run();
        const updated = await loadPerson(db, key.organizationId, personId);
        return json(brainEnvelope(await personDto(db, updated), brainCtx(key, app)));
      }
      if (method === 'DELETE' && !sub) {
        const { key, app } = await requireBrain(env, req, 'brain:people:write');
        const result = await deletePerson(env, key, app, personId);
        return json(brainEnvelope(result, brainCtx(key, app)));
      }
      if (method === 'GET' && sub === 'export') {
        const { key, app } = await requireBrain(env, req, 'brain:people:read');
        const exported = await exportPerson(env, key, app, personId);
        return json(brainEnvelope(exported, brainCtx(key, app)));
      }
      if (method === 'GET' && sub === 'facts') {
        const { key, app } = await requireBrain(env, req, 'brain:people:read');
        const facts = await readFactsForApp(env, key, app, personId, {
          status: url.searchParams.get('status') ?? undefined,
          category: url.searchParams.get('category') ?? undefined,
        });
        return json(brainEnvelope({ items: facts }, brainCtx(key, app)));
      }
      if (method === 'POST' && (sub === 'facts' || sub === 'corrections')) {
        const { key, app } = await requireBrain(env, req, 'brain:people:write');
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
        const fact = await addFact(env, key, app, personId, {
          category: String(body['category'] ?? ''),
          predicate: String(body['predicate'] ?? ''),
          value: body['value'],
          sourceKind: sub === 'corrections' ? 'explicit_correction' : String(body['source_kind'] ?? ''),
          confidence: typeof body['confidence'] === 'number' ? body['confidence'] : undefined,
          sourceRef: typeof body['source_ref'] === 'string' ? body['source_ref'] : null,
          sourceEventId: typeof body['source_event_id'] === 'string' ? body['source_event_id'] : null,
          observedAt: typeof body['observed_at'] === 'string' ? body['observed_at'] : undefined,
          assertionState: typeof body['assertion_state'] === 'string' ? body['assertion_state'] : undefined,
          inferenceMethod: typeof body['inference_method'] === 'string' ? body['inference_method'] : null,
        });
        const sensitiveVisible = app.people_sensitive_access === 1;
        return json(brainEnvelope(factDto(fact, fact.sensitivity !== 'sensitive' || sensitiveVisible), brainCtx(key, app)), 201);
      }
      if (method === 'POST' && sub === 'preferences') {
        const { key, app } = await requireBrain(env, req, 'brain:people:write');
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
        const pref = await addPreference(env, key, app, personId, {
          preferenceKey: String(body['preference_key'] ?? ''),
          value: body['value'],
          sourceKind: String(body['source_kind'] ?? ''),
          confidence: typeof body['confidence'] === 'number' ? body['confidence'] : undefined,
        });
        return json(
          brainEnvelope(
            {
              id: pref.id,
              preference_key: pref.preference_key,
              value: JSON.parse(pref.value_json) as unknown,
              is_explicit: pref.is_explicit === 1,
              confidence: pref.confidence,
              source_kind: pref.source_kind,
              status: pref.status,
            },
            brainCtx(key, app),
          ),
          201,
        );
      }
      if (method === 'POST' && sub === 'interactions') {
        const { key, app } = await requireBrain(env, req, 'brain:people:write');
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
        const result = await addInteraction(env, key, app, personId, {
          eventType: String(body['event_type'] ?? ''),
          relatedType: typeof body['related_type'] === 'string' ? body['related_type'] : null,
          relatedId: typeof body['related_id'] === 'string' ? body['related_id'] : null,
          details: (body['details'] ?? {}) as Record<string, unknown>,
          sourceKind: String(body['source_kind'] ?? 'application_event'),
          occurredAt: typeof body['occurred_at'] === 'string' ? body['occurred_at'] : undefined,
        });
        return json(brainEnvelope(result, brainCtx(key, app)), 201);
      }
    }

    // ---------------------------------------------------------- CF-11 CORE (talking assistant)
    // CORE is joined into THIS application (owner correction
    // 2026-12-15): same Worker, same D1, same API keys and
    // organizations as the Brain. Sessions live in CoreBrainDO when
    // the binding exists; otherwise the named D1 fallback in
    // src/core.ts serves them (session_engine says which).
    const coreEngine = (): 'durable_object' | 'd1_fallback' => (env.CORE_BRAIN ? 'durable_object' : 'd1_fallback');
    const coreStub = (sessionId: string): DurableObjectStub | null => {
      if (!env.CORE_BRAIN) return null;
      return env.CORE_BRAIN.getByName(sessionId);
    };
    if (path === '/v1/core/status' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      // CF-27: the failsafe block — the org's rung on the brain
      // ladder, every circuit's state and the recent mode
      // transitions. This is the surface apps poll to decide
      // between full work, degraded work and local/manual mode.
      const modeInfo = await currentBrainMode(db, env, key.organizationId, 'status');
      // NAPRAWA 0.38.0: nazwana degradacja billingowa — dostawca
      // z potwierdzonym HTTP 402 (konto nie serwuje) jest
      // pomijany w drabinie czatu; status nazywa to wprost
      // (degradation: 'billing_unavailable', skipped: true)
      // zamiast udawać trasę gotową. Trasa zostaje w rejestrze.
      const billingSkipped = await billingUnavailableProviders(db, key.organizationId).catch(() => [] as string[]);
      return json({
        product: 'CORE',
        contract: CORE_CONTRACT,
        version: env.APP_VERSION ?? 'unknown',
        session_engine: coreEngine(),
        providers: chatProviderStatus(env).map((p) =>
          billingSkipped.includes(p.provider)
            ? { ...p, degradation: 'billing_unavailable', skipped: true }
            : { ...p, degradation: null, skipped: false },
        ),
        chat_degradations: billingSkipped.map((provider) => ({ provider, degradation: 'billing_unavailable' })),
        failsafe: {
          brain_mode: modeInfo.mode,
          brain: modeInfo,
          circuits: await listCircuits(db),
          recent_mode_events: await listBrainModeEvents(db, key.organizationId),
          outbox_replay: '/v1/brain/outbox/replay',
        },
        // CF-26: the model collective — Qwen3 foundation, the
        // emergency-floor flag and every collective entry's
        // configuration state (docs/MODEL_COLLECTIVE.md §4.1).
        model_collective: modelCollectiveStatus(env),
        voice: {
          stt: voiceProvider.transcribeStatus(env),
          tts: voiceProvider.synthesizeStatus(env),
        },
        balance: await getCoreBalance(db, key.organizationId),
        // Owner decision 2026-12-16: text chat sits OUTSIDE the
        // minute pools (it is the control panel); the pools gate
        // voice and telephony only. Named here so apps/PWA can
        // show that the chat does not depend on a minute balance.
        minutes_gate: CORE_MINUTES_GATE,
        write_governor: await getWriteBudget(env.DB, env).catch(() => null),
        // CF-20: the PWA shows the admin view only for an admin
        // session (declared ADMIN_EMAIL identity + admin-scoped
        // key); payments report their honest configuration state.
        // CF-33: hasAdminAccess dokłada drogę sesji właściciela
        // (rola owner + step-up hasłem w tej sesji).
        admin: hasAdminAccess(env, key),
        payments: { provider: 'stripe', configured: stripeConfigured(env) },
      }, 200, { 'x-core-brain-mode': modeInfo.mode });
    }
    // ---------------------------------------------------------- CF-26 model collective
    // The collective registry + calibration capital, and the
    // per-model forecast surface (record with a deadline and a
    // criterion, settle after the fact — docs/MODEL_COLLECTIVE.md
    // §6.2). Same Brain key gate as the rest of the CORE surface.
    if (path === '/v1/core/models' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json({
        product: 'CORE',
        collective: modelCollectiveStatus(env),
        calibration: await modelCalibrationCapital(db, key.organizationId),
      });
    }
    if (path === '/v1/core/models/forecasts' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const statusParam = url.searchParams.get('status');
      const forecasts = await listModelForecasts(
        db,
        key.organizationId,
        statusParam === 'open' || statusParam === 'settled' ? statusParam : undefined,
      );
      return json({ forecasts });
    }
    if (path === '/v1/core/models/forecasts' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      try {
        const forecast = await recordModelForecast(db, {
          organizationId: key.organizationId,
          provider: typeof body['provider'] === 'string' ? body['provider'] : '',
          model: typeof body['model'] === 'string' ? body['model'] : '',
          domain: typeof body['domain'] === 'string' ? body['domain'] : '',
          claim: typeof body['claim'] === 'string' ? body['claim'] : '',
          probability: typeof body['probability'] === 'number' ? body['probability'] : Number.NaN,
          dueAt: typeof body['due_at'] === 'string' ? body['due_at'] : '',
          criterion: typeof body['criterion'] === 'string' ? body['criterion'] : '',
        });
        return json({ forecast }, 201);
      } catch (e) {
        throw new HttpError(400, 'invalid_forecast', e instanceof Error ? e.message : String(e));
      }
    }
    if (path === '/v1/core/models/forecasts/settle' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body['forecast_id'] !== 'string') {
        throw new HttpError(400, 'invalid_body', 'JSON body with forecast_id required');
      }
      const outcome = body['outcome'];
      if (outcome !== 0 && outcome !== 1 && outcome !== null) {
        throw new HttpError(400, 'invalid_outcome', 'outcome must be 0, 1 or null (settled as undecidable)');
      }
      try {
        const forecast = await settleModelForecast(db, {
          organizationId: key.organizationId,
          forecastId: body['forecast_id'],
          outcome: outcome as 0 | 1 | null,
        });
        return json({ forecast });
      } catch (e) {
        throw new HttpError(400, 'invalid_settle', e instanceof Error ? e.message : String(e));
      }
    }
    // ---------------------------------------------------------- CF-22 vision (in-app video mode)
    // One camera frame -> the vision-capable models of the chat
    // chain (src/core-models.ts runVisionTurn). The frame is
    // transient — never stored; only the text answer returns.
    // When no vision provider is configured the status endpoint
    // says so and the turn answers 503 vision_unconfigured, so
    // the PWA keeps the camera off instead of pretending to see.
    if (path === '/v1/core/vision' && method === 'GET') {
      await requireApiKey(env, req, 'core:read');
      const providers = visionProviderStatus(env);
      return json({ status: visionConfigured(env) ? 'ready' : 'vision_unconfigured', providers });
    }
    if (path === '/v1/core/vision' && method === 'POST') {
      const key = await requireApiKey(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body['image_data_url'] !== 'string') {
        throw new HttpError(400, 'invalid_body', 'JSON body with image_data_url (JPEG/PNG data URL) required');
      }
      // The same shape the egress gateway enforces (JPEG/PNG
      // data URL, capped) — checked here too so a malformed
      // frame is a clean 400 in every mode, never a model call.
      if (body['image_data_url'].length > 700_000 || !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(body['image_data_url'])) {
        throw new HttpError(400, 'invalid_image', 'image_data_url must be a JPEG/PNG data URL of at most 700000 characters');
      }
      if (!visionConfigured(env)) {
        throw new HttpError(503, 'vision_unconfigured', 'Żaden skonfigurowany model nie przyjmuje obrazu (vision_unconfigured): tryb wideo jest wyłączony, kamera nie została włączona.');
      }
      const result = await runVisionTurn(env, {
        organizationId: key.organizationId,
        imageDataUrl: body['image_data_url'],
        question: typeof body['question'] === 'string' ? body['question'] : undefined,
      });
      if (result.status === 'completed' && result.text) {
        return json({ status: 'completed', text: result.text, provider: result.provider, model: result.model, attempts: result.attempts });
      }
      const allUnconfigured = result.attempts.length > 0 && result.attempts.every((a) => a.status === 'unconfigured' || a.status === 'blocked_policy');
      if (allUnconfigured) {
        throw new HttpError(503, 'vision_unconfigured', 'Żaden skonfigurowany model nie przyjmuje obrazu (vision_unconfigured): tryb wideo jest wyłączony, kamera nie została włączona.');
      }
      return json({ status: 'failed', error: result.error ?? 'vision_failed', attempts: result.attempts }, 502);
    }
    // ---------------------------------------------------------- 0.73.0 OCR (książeczka zdrowia, Purre)
    // One photo of a paper pet health-booklet page -> structured
    // read { text, entries, warnings } for the Purre proposal
    // card (the owner reviews and accepts entries there; CORE
    // stores nothing — the image bytes are transient, exactly
    // like the CF-22 vision frame). Same vision ladder and the
    // same free-quota guardian as the chat vision turns
    // (src/ocr.ts performOcr over runChatTurn/VISION_PROVIDERS —
    // NVIDIA never sees the photo or the read). App-key auth
    // like the rest of the /v1/core surface (the Expurr pattern:
    // the ecosystem app calls CORE with its application key).
    if (path === '/v1/core/ocr' && method === 'GET') {
      await requireApiKey(env, req, 'core:read');
      const providers = visionProviderStatus(env);
      return json({ status: visionConfigured(env) ? 'ready' : 'vision_unconfigured', providers });
    }
    if (path === '/v1/core/ocr' && method === 'POST') {
      const key = await requireApiKey(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const imageDataUrl = ocrImageDataUrlFromBody(body);
      if (!visionConfigured(env)) {
        throw new HttpError(503, 'vision_unconfigured', 'Odczyt OCR nie jest teraz skonfigurowany po stronie serwera (żaden model wizyjny nie odpowiada) — zdjęcie nie zostało przetworzone.');
      }
      const outcome = await performOcr(env, { organizationId: key.organizationId, imageDataUrl });
      return json({
        status: 'completed',
        text: outcome.text,
        entries: outcome.entries,
        warnings: outcome.warnings,
        provider: outcome.provider,
        model: outcome.model,
      });
    }
    // ---------------------------------------------------------- 0.74.0 Expurr streaming (kontrakt klienta Purre)
    // Streamingowy wariant czatu Expurra: ta sama maszyna co sesje
    // aplikacyjne (app_key "purre" / subject "expurr" — aplikacja
    // wynika z klucza przez requireBrain, jak w core-engine.js
    // Purre), ale w kształcie kontraktu klienta SSE z pakietu
    // purre-expurr-streaming: zdarzenia token/done/error, heartbeat
    // „: ping", zapis odpowiedzi i naliczenie limitu dziennego RAZ
    // przy done. Błędy auth i limitu wracają PRZED strumieniem jako
    // JSON (401/403/429 z kodem EXPURR_DAILY_LIMIT) — klient
    // kontraktu pokazuje je bez fallbacku. Tura biegnie pod
    // waitUntil istniejących transportów (DO / D1 z 0.72.0):
    // urwanie strumienia przez klienta nie kasuje zapisanej
    // odpowiedzi ani naliczenia, a klient po pierwszym tokenie
    // nie ponawia wysyłki, więc nic się nie dubluje. Wznawiania
    // strumienia po zerwaniu świadomie nie ma (decyzja kontraktu).
    if (path === '/v1/core/expurr/chat/stream' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const prompt = typeof body?.['prompt'] === 'string' ? body['prompt'].trim() : '';
      if (!prompt) {
        throw new HttpError(400, 'invalid_body', 'Pole prompt jest wymagane — pytanie do Expurra nie może być puste.');
      }
      if (prompt.length > 20_000) {
        throw new HttpError(400, 'invalid_body', 'Pole prompt jest za długie (maks. 20 000 znaków).');
      }
      const conversationIdRaw =
        typeof body?.['conversation_id'] === 'string' && body['conversation_id'] ? (body['conversation_id'] as string) : null;
      const userKeyRaw =
        typeof body?.['user_key'] === 'string' && (body['user_key'] as string).trim()
          ? (body['user_key'] as string).trim().slice(0, 200)
          : null;
      const pro = body?.['pro'] === true;
      const turnMode = await currentBrainMode(db, env, key.organizationId, 'core_turn');
      if (turnMode.mode === 'off') return brainOffResponse();
      // Limit dzienny (src/expurr.ts): 5/dobę warszawską, PRO bez
      // limitu; blokada wraca PRZED strumieniem jako JSON 429.
      const limitScope = {
        organizationId: key.organizationId,
        applicationId: app.id,
        userKey: userKeyRaw ?? conversationIdRaw ?? `apikey:${key.keyId}`,
      };
      const limitBefore = await expurrLimitState(db, limitScope, pro);
      if (limitBefore.blocked) {
        return json(
          {
            error: { code: 'EXPURR_DAILY_LIMIT', message: EXPURR_LIMIT_MESSAGE },
            code: 'EXPURR_DAILY_LIMIT',
            expurr_limit: publicExpurrLimit(limitBefore),
          },
          429,
        );
      }
      // Sesja rozmowy: istniejąca z conversation_id (404 JSON, gdy
      // jej nie ma — jeszcze przed strumieniem) albo nowa, tym
      // samym torem co POST /v1/core/sessions.
      let sessionId: string;
      if (conversationIdRaw) {
        sessionId = (await loadCoreSession(db, key.organizationId, conversationIdRaw)).id;
      } else if (env.CORE_BRAIN) {
        const doName = newId();
        const namedStub = env.CORE_BRAIN.getByName(doName);
        const res = await namedStub.fetch('https://core.internal/init', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            organization_id: key.organizationId,
            application_id: app.id,
            api_key_id: key.keyId,
            mode: 'text',
            call_type: resolveCallType('text', undefined),
            session_id: doName,
          }),
        });
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status >= 400) {
          const err = (payload['error'] ?? {}) as { code?: string; message?: string };
          throw new HttpError(res.status, err.code ?? 'core_error', err.message ?? 'CORE session init failed');
        }
        sessionId = String(payload['session_id']);
      } else {
        sessionId = (
          await createCoreSession(db, {
            organizationId: key.organizationId,
            applicationId: app.id,
            apiKeyId: key.keyId,
            mode: 'text',
            callType: resolveCallType('text', undefined),
          })
        ).id;
      }
      const session = await loadCoreSession(db, key.organizationId, sessionId);
      // Strumień kontraktu: token -> done|error, heartbeat co 15 s.
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      let streamGone = false;
      const writeRaw = async (chunk: string): Promise<void> => {
        if (streamGone) return;
        try {
          await writer.write(enc.encode(chunk));
        } catch {
          streamGone = true; // klient zamknął strumień — tura kończy się w tle i zapisuje jak zwykle
        }
      };
      const send = async (event: string, data: unknown): Promise<void> => {
        await writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      let finished = false;
      const heartbeat = (async () => {
        while (!finished) {
          await new Promise((resolve) => setTimeout(resolve, 15_000));
          if (!finished) await writeRaw(': ping\n\n');
        }
      })();
      void heartbeat;
      const work = (async () => {
        try {
          let turnStatus: 'completed' | 'interrupted' | 'failed' = 'failed';
          let turnText = '';
          let turnProvider: string | undefined;
          let turnModel: string | undefined;
          let turnError: { code: string; message: string } | null = null;
          const stub = coreStub(sessionId);
          if (stub) {
            const res = await stub.fetch('https://core.internal/turn', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text: prompt, stream: true }),
            });
            if (!(res.headers.get('content-type') ?? '').includes('text/event-stream') || !res.body) {
              const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
              const err = (payload['error'] ?? {}) as { code?: string; message?: string };
              turnError = {
                code: err.code ?? 'CORE_TURN_FAILED',
                message: err.message ?? 'CORE nie przyjęło pytania Expurra. Spróbuj ponownie za chwilę.',
              };
            } else {
              // Tłumaczenie strumienia silnika (delta/done/error,
              // 0.72.0) na kontrakt Expurra (token/done/error).
              // Zdarzenie reset (restart łańcucha dostawców) jest
              // pomijane: done niesie kanoniczny response, którym
              // klient zastępuje tekst złożony z tokenów.
              const reader = res.body.getReader();
              const dec = new TextDecoder();
              let buf = '';
              const handleEvent = async (rawEvent: string): Promise<void> => {
                let ev = '';
                let dataText = '';
                for (const line of rawEvent.split('\n')) {
                  if (line.startsWith('event:')) ev = line.slice(6).trim();
                  else if (line.startsWith('data:')) dataText += line.slice(5).trim();
                }
                if (!dataText) return;
                let data: Record<string, unknown>;
                try {
                  data = JSON.parse(dataText) as Record<string, unknown>;
                } catch {
                  return;
                }
                if (ev === 'delta' && typeof data['text'] === 'string' && data['text']) {
                  await send('token', { text: data['text'] });
                } else if (ev === 'done') {
                  if (data['status'] === 'completed' && typeof data['reply'] === 'string') {
                    turnStatus = 'completed';
                    turnText = data['reply'];
                    turnProvider = typeof data['provider'] === 'string' ? data['provider'] : undefined;
                    turnModel = typeof data['model'] === 'string' ? data['model'] : undefined;
                  } else if (data['status'] === 'interrupted') {
                    turnStatus = 'interrupted';
                  } else {
                    turnError = {
                      code: 'CORE_TURN_FAILED',
                      message: 'Nie udało się uzyskać odpowiedzi Expurra (model nie odpowiedział). Spróbuj ponownie za chwilę.',
                    };
                  }
                } else if (ev === 'error') {
                  const errObj = (data['error'] ?? {}) as { code?: string; message?: string } | string;
                  if (typeof errObj === 'string') {
                    turnError = { code: 'CORE_TURN_FAILED', message: errObj };
                  } else if (data['status'] === 'failed') {
                    turnError = {
                      code: 'CORE_TURN_FAILED',
                      message: 'Nie udało się uzyskać odpowiedzi Expurra (model nie odpowiedział). Spróbuj ponownie za chwilę.',
                    };
                  } else {
                    turnError = {
                      code: errObj.code ?? 'CORE_TURN_FAILED',
                      message: errObj.message ?? 'CORE nie ukończyło pytania Expurra. Spróbuj ponownie za chwilę.',
                    };
                  }
                }
              };
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                let idx = buf.indexOf('\n\n');
                while (idx >= 0) {
                  const rawEvent = buf.slice(0, idx);
                  buf = buf.slice(idx + 2);
                  await handleEvent(rawEvent);
                  idx = buf.indexOf('\n\n');
                }
              }
              // (rzutowanie: przypisania statusu dzieją się w domknięciu
              // handleEvent, którego analiza przepływu TS nie śledzi)
              if ((turnStatus as string) !== 'completed' && !turnError && (turnStatus as string) !== 'interrupted') {
                turnError = {
                  code: 'CORE_STREAM_CLOSED',
                  message: 'Strumień odpowiedzi Expurra zamknął się przed zakończeniem. Spróbuj ponownie.',
                };
              }
            }
          } else {
            const { result } = await runCoreTurnD1(env, {
              key,
              app,
              session,
              text: prompt,
              onTextDelta: (d: string) => send('token', { text: d }),
              onStreamReset: () => Promise.resolve(),
              ...(ctx ? { waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p) } : {}),
            });
            if (result.status === 'completed' && result.text) {
              turnStatus = 'completed';
              turnText = result.text;
              turnProvider = result.provider;
              turnModel = result.model;
            } else if (result.status === 'interrupted') {
              turnStatus = 'interrupted';
            } else {
              turnError = {
                code: 'CORE_TURN_FAILED',
                message: 'Nie udało się uzyskać odpowiedzi Expurra (model nie odpowiedział). Spróbuj ponownie za chwilę.',
              };
            }
          }
          if (turnStatus === 'completed') {
            // Naliczenie limitu RAZ — tu, przy done, po udanej
            // odpowiedzi (nigdy per token, nigdy za błąd).
            let limitAfter = limitBefore;
            if (!pro) {
              await consumeExpurrQuestion(db, limitScope).catch(() => undefined);
              limitAfter = await expurrLimitState(db, limitScope, pro).catch(() => limitBefore);
            }
            let answerMessageId: string | null = null;
            try {
              const turns = await listCoreTurns(db, sessionId);
              const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant');
              answerMessageId = lastAssistant?.id ?? null;
            } catch {
              answerMessageId = null;
            }
            await send('done', {
              conversation_id: sessionId,
              answer_message_id: answerMessageId,
              response: turnText,
              expurr_limit: publicExpurrLimit(limitAfter),
              // Pamięć Expurra żyje w Purre (decyzja architektoniczna
              // właściciela: CORE jest wyłącznie silnikiem) — CORE
              // zapisuje tylko turę w sesji, więc memory_saved=false
              // jest stanem faktycznym, nie degradacją ukrytą.
              memory_saved: false,
              provider: turnProvider,
              model: turnModel,
            });
          } else if (turnStatus === 'interrupted') {
            await send('error', {
              code: 'CORE_TURN_INTERRUPTED',
              message: 'Generowanie odpowiedzi Expurra zostało przerwane. Pytanie nie zużyło limitu.',
              expurr_limit: publicExpurrLimit(limitBefore),
            });
          } else {
            await send('error', {
              code: turnError?.code ?? 'CORE_TURN_FAILED',
              message: turnError?.message ?? 'Nie udało się uzyskać odpowiedzi Expurra. Spróbuj ponownie za chwilę.',
              expurr_limit: publicExpurrLimit(limitBefore),
            });
          }
        } catch (e) {
          if (e instanceof HttpError) {
            await send('error', { code: e.code, message: e.message, expurr_limit: publicExpurrLimit(limitBefore) });
          } else {
            await send('error', {
              code: 'internal_error',
              message: 'Wewnętrzny błąd CORE podczas odpowiedzi Expurra.',
              expurr_limit: publicExpurrLimit(limitBefore),
            });
          }
        } finally {
          finished = true;
          try {
            await writer.close();
          } catch {
            /* strumień już zamknięty */
          }
        }
      })();
      if (ctx) ctx.waitUntil(work);
      return new Response(readable, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-core-brain-mode': turnMode.mode,
        },
      });
    }
    if (path === '/v1/core/balance' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json(await getCoreBalance(db, key.organizationId));
    }
    if (path === '/v1/core/agents' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const { results } = await db
        .prepare('SELECT * FROM core_agents WHERE organization_id = ? ORDER BY created_at ASC')
        .bind(key.organizationId)
        .all<Parameters<typeof agentDto>[0]>();
      return json({ items: results.map(agentDto), balance: await getCoreBalance(db, key.organizationId) });
    }
    if (path === '/v1/core/agents' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      assertPurchasable(env);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const { agent, balance } = await buyCoreAgent(env, key, { label: typeof body['label'] === 'string' ? body['label'] : undefined });
      return json(
        {
          ...agentDto(agent),
          balance,
          payment: { status: 'payment_unconfigured', note: 'No payment was taken: Stripe is not wired in this edition. The agent was activated manually and the record says so.' },
        },
        201,
      );
    }
    // CF-20: Stripe Checkout for both purchases. The session is
    // created through the egress gateway; NOTHING is activated
    // here — activation belongs to the verified webhook below.
    if (path === '/v1/core/agents/checkout' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const origin = new URL(req.url).origin;
      const session = await createCheckoutSession(env, key, 'agent', origin);
      return json({ checkout_url: session.checkoutUrl, session_id: session.sessionId }, 201);
    }
    if (path === '/v1/core/minute-packs/checkout' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const origin = new URL(req.url).origin;
      const session = await createCheckoutSession(env, key, 'pack', origin);
      return json({ checkout_url: session.checkoutUrl, session_id: session.sessionId }, 201);
    }
    // CF-20: the Stripe webhook — no API key; the Stripe-Signature
    // HMAC against STRIPE_WEBHOOK_SECRET is the authentication.
    if (path === '/v1/stripe/webhook' && method === 'POST') {
      return json(await handleStripeWebhook(env, req));
    }

    // CF-14 stage 1: the Zadarma PBX webhook — no API key; the
    // provider's `Signature` header (HMAC-SHA1 under the account
    // secret) is the authentication, and the zd_echo handshake is
    // answered verbatim. src/telephony.ts verifies BEFORE any
    // registry write; NOTIFY_START / NOTIFY_IVR answers steer the
    // live call (the secretary IVR).
    if (path === '/v1/telephony/zadarma/webhook' && (method === 'POST' || method === 'GET')) {
      return handleZadarmaWebhook(env, req);
    }

    // CF-12: the add-on minute pack (49 PLN gross, at most 300
    // minutes = 200 mobile + 100 landline, consumed after the
    // agent pools). Same payment honesty as agents.
    if (path === '/v1/core/minute-packs' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const { results } = await db
        .prepare('SELECT * FROM core_minute_packs WHERE organization_id = ? ORDER BY created_at ASC')
        .bind(key.organizationId)
        .all<CoreMinutePackRow>();
      return json({ items: results.map(packDto), balance: await getCoreBalance(db, key.organizationId) });
    }
    if (path === '/v1/core/minute-packs' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      assertPurchasable(env);
      const { pack, balance } = await buyMinutePack(env, key);
      return json(
        {
          ...packDto(pack),
          balance,
          payment: { status: 'payment_unconfigured', note: 'No payment was taken: Stripe is not wired in this edition. The pack was activated manually and the record says so.' },
        },
        201,
      );
    }
    // CF-23: the TEST plan (15 PLN gross / 30 days / 30 AI queries
    // a day) and the number top-up (5 PLN gross / +7 days). Same
    // payment honesty as agents and packs: with Stripe configured
    // the ONLY activation path is the verified webhook; without
    // it, checkout says payment_unconfigured and the manual path
    // labels itself.
    if (path === '/v1/core/test' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json(await getTestStatus(env, key.organizationId));
    }
    if (path === '/v1/core/test' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      assertPurchasable(env);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const { plan, numberOrder } = await activateTestPlan(env, key, { learningConsent: body['learning_consent'] === true });
      return json(
        {
          plan: await getTestStatus(env, key.organizationId),
          number_order: numberOrder,
          payment: { status: 'payment_unconfigured', note: 'No payment was taken: Stripe is not wired for the test plan in this deployment. The test was activated manually and the record says so.' },
          activated_plan_id: plan.id,
        },
        201,
      );
    }
    if (path === '/v1/core/test/checkout' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      if (await getActiveTestPlan(db, key.organizationId)) {
        throw new HttpError(409, 'test_already_active', 'Ta organizacja ma już aktywny test CORE — kolejny test można kupić po jego zakończeniu (albo przedłużyć obecny doładowaniem numeru).');
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const origin = new URL(req.url).origin;
      const session = await createCheckoutSession(env, key, 'test', origin, { learningConsent: body['learning_consent'] === true });
      return json({ checkout_url: session.checkoutUrl, session_id: session.sessionId }, 201);
    }
    if (path === '/v1/core/test/topup' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      assertPurchasable(env);
      const { plan, prolongOrder } = await applyTestTopup(env, key);
      return json(
        {
          plan: await getTestStatus(env, key.organizationId),
          prolong_order: prolongOrder,
          payment: { status: 'payment_unconfigured', note: 'No payment was taken: Stripe is not wired for the top-up in this deployment. The top-up was applied manually and the record says so.' },
          topped_up_plan_id: plan.id,
        },
        201,
      );
    }
    if (path === '/v1/core/test/topup/checkout' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const origin = new URL(req.url).origin;
      const session = await createCheckoutSession(env, key, 'test_topup', origin);
      return json({ checkout_url: session.checkoutUrl, session_id: session.sessionId }, 201);
    }
    // CF-12: integration presets (seeded templates) and activation.
    if (path === '/v1/core/presets' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json({ items: await listPresets(db, key.organizationId) });
    }
    const corePresetMatch = /^\/v1\/core\/presets\/([a-z0-9_]+)\/activate$/.exec(path);
    if (corePresetMatch && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const { integration, missing, status } = await activatePreset(env, key, corePresetMatch[1]!, body);
      return json({ integration: integrationDto(integration), configuration_status: status, missing_requirements: missing }, 201);
    }
    if (path === '/v1/core/sessions' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const mode = body['mode'] === 'voice' ? 'voice' : 'text';
      // CF-12: the session's call type (declared by the caller —
      // e.g. the telephony bridge's number type — or defaulted
      // from the channel by resolveCallType).
      const callType = resolveCallType(mode, body['call_type']);
      // The DO object is addressed by a Worker-generated id that
      // becomes the session id (the DO stores it as the D1 row id),
      // so later calls find the object by the session id alone.
      if (env.CORE_BRAIN) {
        const doName = newId();
        const namedStub = env.CORE_BRAIN.getByName(doName);
        const res = await namedStub.fetch('https://core.internal/init', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ organization_id: key.organizationId, application_id: app.id, api_key_id: key.keyId, mode, call_type: callType, session_id: doName }),
        });
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status >= 400) {
          const err = (payload['error'] ?? {}) as { code?: string; message?: string };
          throw new HttpError(res.status, err.code ?? 'core_error', err.message ?? 'CORE session init failed');
        }
        const created = await loadCoreSession(db, key.organizationId, String(payload['session_id']));
        return json({ ...sessionDto(created), session_engine: 'durable_object' }, 201);
      }
      // Owner decision 2026-12-16: the minutes gate is voice-only;
      // a text session on this fallback path is never gated.
      if (minutesGateApplies(mode)) await requireMinutes(db, key.organizationId, callType);
      const session = await createCoreSession(db, { organizationId: key.organizationId, applicationId: app.id, apiKeyId: key.keyId, mode, callType });
      await appendAudit(db, {
        organizationId: key.organizationId,
        actorType: 'api_key',
        action: 'core.session_started',
        entityType: 'core_session',
        entityId: session.id,
        metadata: { mode, call_type: callType, engine: 'd1_fallback' },
      });
      return json({ ...sessionDto(session), session_engine: 'd1_fallback' }, 201);
    }
    if (path === '/v1/core/sessions' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const { results } = await db
        .prepare('SELECT * FROM core_sessions WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(key.organizationId)
        .all<Parameters<typeof sessionDto>[0]>();
      return json({ items: results.map((s) => sessionDto(s)) });
    }
    const coreSessionMatch = /^\/v1\/core\/sessions\/([0-9a-f-]{36})(?:\/(turns|barge-in|end))?$/.exec(path);
    if (coreSessionMatch) {
      const sessionId = coreSessionMatch[1]!;
      const action = coreSessionMatch[2];
      if (method === 'GET' && !action) {
        const { key } = await requireBrain(env, req, 'core:read');
        const session = await loadCoreSession(db, key.organizationId, sessionId);
        const turns = await listCoreTurns(db, sessionId);
        return json({ ...sessionDto(session, turns), session_engine: coreEngine() });
      }
      if (method === 'POST' && action === 'turns') {
        const { key, app } = await requireBrain(env, req, 'core:write');
        const session = await loadCoreSession(db, key.organizationId, sessionId);
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        const text = typeof body?.['text'] === 'string' ? body['text'] : '';
        // 0.72.0: załączniki (src/attachments.ts) — wiadomość może
        // nieść same załączniki bez tekstu (np. samo zdjęcie);
        // walidacja załączników dzieje się w silniku tury PRZED
        // zapisem, tu sprawdzamy tylko, że tura ma jakąkolwiek
        // treść. `stream: true` = odpowiedź na żywo (SSE).
        const attachmentsRaw = body?.['attachments'];
        const hasAttachments = Array.isArray(attachmentsRaw) && attachmentsRaw.length > 0;
        if (!text.trim() && !hasAttachments) throw new HttpError(400, 'invalid_body', 'text is required');
        const streamWanted = body?.['stream'] === true;
        // CF-27: the kill-switch contract at the conversation's
        // front door — with the brain OFF the turn is refused with
        // the explicit off contract (the PWA/app switches to manual
        // mode) instead of a model call or a hang. In degraded /
        // rules_only modes the turn proceeds: runChatTurn's ladder
        // serves a fallback or the rules responder and names it.
        const turnMode = await currentBrainMode(db, env, key.organizationId, 'core_turn');
        if (turnMode.mode === 'off') return brainOffResponse();
        const stub = coreStub(sessionId);
        if (stub) {
          const res = await stub.fetch('https://core.internal/turn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text,
              ...(body?.['tool_call'] !== undefined ? { tool_call: body['tool_call'] } : {}),
              ...(typeof body?.['provider'] === 'string' ? { provider: body['provider'] } : {}),
              ...(attachmentsRaw !== undefined ? { attachments: attachmentsRaw } : {}),
              ...(streamWanted ? { stream: true } : {}),
            }),
          });
          // 0.72.0: strumień SSE z DO przechodzi do klienta bez
          // buforowania — Worker dokłada tylko nagłówek trybu
          // mózgu, jak przy odpowiedzi klasycznej.
          if (streamWanted && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
            const headers = new Headers(res.headers);
            headers.set('x-core-brain-mode', turnMode.mode);
            return new Response(res.body, { status: res.status, headers });
          }
          const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (res.status >= 400 && payload['status'] !== 'failed') {
            const err = (payload['error'] ?? {}) as { code?: string; message?: string };
            if (err.code) throw new HttpError(res.status, err.code, err.message ?? 'CORE turn failed');
          }
          return json({ ...payload, session_engine: 'durable_object', brain_mode: turnMode.mode }, res.status, { 'x-core-brain-mode': turnMode.mode });
        }
        // 0.72.0: JEDEN budowniczy odpowiedzi tury dla obu
        // transportów ścieżki D1 — klasycznego JSON i strumienia
        // SSE (zdarzenie done/error niesie ten sam ładunek).
        const buildTurnResponse = (
          result: Awaited<ReturnType<typeof runCoreTurnD1>>['result'],
          generation: number,
          fillerPhrase: string | null,
          toolResult: Record<string, unknown> | null,
          balance: Awaited<ReturnType<typeof runCoreTurnD1>>['balance'],
        ): { httpStatus: number; payload: Record<string, unknown> } => {
          if (result.status === 'failed') {
            return { httpStatus: 502, payload: { session_id: sessionId, generation, status: 'failed', error: result.error, attempts: result.attempts, filler_phrase: fillerPhrase, tool_result: toolResult, tools_used: result.toolsUsed ?? [], session_engine: 'd1_fallback', brain_mode: turnMode.mode } };
          }
          if (result.status === 'interrupted') {
            return { httpStatus: 200, payload: { session_id: sessionId, generation, status: 'interrupted', attempts: result.attempts, filler_phrase: fillerPhrase, tool_result: toolResult, tools_used: result.toolsUsed ?? [], session_engine: 'd1_fallback', brain_mode: turnMode.mode } };
          }
          return {
            httpStatus: 200,
            payload: {
              session_id: sessionId,
              generation,
              status: 'completed',
              reply: result.text,
              provider: result.provider,
              model: result.model,
              attempts: result.attempts,
              filler_phrase: fillerPhrase,
              tool_result: toolResult,
              tools_used: result.toolsUsed ?? [],
              function_calling: result.functionCalling ?? 'not_offered',
              minutes_remaining: balance.minutes_remaining,
              session_engine: 'd1_fallback',
              brain_mode: result.brain_mode ?? turnMode.mode,
              served_by: result.served_by ?? 'model',
              ...(result.cached_at ? { cached_at: result.cached_at } : {}),
            },
          };
        };
        const turnInput = {
          key,
          app,
          session,
          text,
          toolCall: (body?.['tool_call'] ?? undefined) as { tool_name: string; arguments?: Record<string, unknown> } | undefined,
          ...(typeof body?.['provider'] === 'string' ? { preferredProvider: body['provider'] } : {}),
          ...(attachmentsRaw !== undefined ? { attachmentsRaw } : {}),
          // Ogon przewidywania po turze przeżywa odpowiedź przez waitUntil kontekstu żądania.
          ...(ctx ? { waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p) } : {}),
        };
        if (streamWanted) {
          // 0.72.0 SSE: fragmenty tekstu jako zdarzenia delta,
          // domknięcie jako done (albo error przy porażce tury) —
          // ładunek identyczny z odpowiedzią klasyczną wyżej.
          // Tura biegnie pod waitUntil: zerwany strumień nie
          // kasuje generacji, zapis tury domyka się jak zwykle.
          const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
          const writer = writable.getWriter();
          const enc = new TextEncoder();
          const send = async (event: string, data: unknown): Promise<void> => {
            try {
              await writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
            } catch {
              /* klient zamknął strumień */
            }
          };
          const work = (async () => {
            try {
              const { result, generation, fillerPhrase, toolResult, balance } = await runCoreTurnD1(env, {
                ...turnInput,
                onTextDelta: (d: string) => send('delta', { text: d }),
                onStreamReset: () => send('reset', {}),
              });
              const built = buildTurnResponse(result, generation, fillerPhrase, toolResult, balance);
              if (result.status === 'failed') await send('error', built.payload);
              else await send('done', built.payload);
            } catch (e) {
              if (e instanceof HttpError) await send('error', { error: { code: e.code, message: e.message } });
              else await send('error', { error: { code: 'internal_error', message: 'Internal error' } });
            } finally {
              try {
                await writer.close();
              } catch {
                /* już zamknięty */
              }
            }
          })();
          if (ctx) ctx.waitUntil(work);
          return new Response(readable, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-core-brain-mode': turnMode.mode },
          });
        }
        const { result, generation, fillerPhrase, toolResult, balance } = await runCoreTurnD1(env, turnInput);
        const built = buildTurnResponse(result, generation, fillerPhrase, toolResult, balance);
        return json(built.payload, built.httpStatus, { 'x-core-brain-mode': result.brain_mode ?? turnMode.mode });
      }
      if (method === 'POST' && action === 'barge-in') {
        const { key } = await requireBrain(env, req, 'core:write');
        const session = await loadCoreSession(db, key.organizationId, sessionId);
        const stub = coreStub(sessionId);
        if (stub) {
          const res = await stub.fetch('https://core.internal/barge-in', { method: 'POST' });
          const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (res.status >= 400) {
            const err = (payload['error'] ?? {}) as { code?: string; message?: string };
            if (err.code === 'session_not_initialized') {
              // The session row exists in D1 but its object was
              // never initialized (created on the fallback path):
              // fall through to the D1 flag below.
            } else {
              throw new HttpError(res.status, err.code ?? 'core_error', err.message ?? 'barge-in failed');
            }
          } else {
            return json({ ...payload, session_engine: 'durable_object' });
          }
        }
        await db
          .prepare('UPDATE core_sessions SET barge_generation = generation, updated_at = ? WHERE id = ?')
          .bind(nowIso(), sessionId)
          .run();
        return json({ session_id: sessionId, interrupted_generation: session.generation, session_engine: 'd1_fallback' });
      }
      if (method === 'POST' && action === 'end') {
        const { key } = await requireBrain(env, req, 'core:write');
        const session = await loadCoreSession(db, key.organizationId, sessionId);
        const stub = coreStub(sessionId);
        if (stub) {
          const res = await stub.fetch('https://core.internal/end', { method: 'POST' });
          const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (res.status < 400) {
            return json({ ...payload, session_engine: 'durable_object' });
          }
          const err = (payload['error'] ?? {}) as { code?: string };
          if (err.code !== 'session_not_initialized') {
            throw new HttpError(res.status, err.code ?? 'core_error', 'session end failed');
          }
          // fall through to the D1 end below
        }
        const { session: settled, chargedMinutes, summaryMode } = await endCoreSession(env, session);
        return json({
          session_id: settled.id,
          status: settled.status,
          charged_minutes: chargedMinutes,
          summary_status: settled.summary_status,
          summary_mode: summaryMode,
          balance: await getCoreBalance(db, key.organizationId),
          session_engine: 'd1_fallback',
        });
      }
    }
    // E1 (rejestr narzędzi v1): odczyt rejestru i logu odrzuceń —
    // ten sam scope co odczyt integracji ('core:read'); rejestr
    // jest widokiem prawdy o narzędziach, nie osobnym ekranem
    // ustawień (zasada ekosystemu: rozmowa i API, nie panele).
    if (path === '/v1/core/tools' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const tools = await listTools(db, key.organizationId);
      return json({ items: tools.map(toolRegistryDto) });
    }
    if (path === '/v1/core/tools/rejections' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const items = await listToolRejections(db, key.organizationId);
      return json({ items });
    }
    // SKOK 1 (rejestr braków): odczyt propozycji nowych zdolności
    // policzonych z prawdziwych braków (brak narzędzia, odrzucenie
    // scope, detector_missed) — ten sam scope 'core:read'; sortowanie
    // po liczbie wystąpień, więc rozmowa z właścicielem czyta listę
    // w kolejności wdrożeniowej („brak nr 3"). Wiersze niosą wyłącznie
    // kształty żądań, nigdy treści (src/capability-gaps.ts).
    if (path === '/v1/core/capability-gaps' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const url = new URL(req.url);
      const statusParam = url.searchParams.get('status');
      const status = statusParam === 'accepted' || statusParam === 'dismissed' || statusParam === 'all' ? statusParam : 'proposed';
      const limitParam = Number(url.searchParams.get('limit') ?? '');
      const gaps = await listCapabilityGaps(db, key.organizationId, {
        status,
        ...(Number.isFinite(limitParam) && limitParam > 0 ? { limit: limitParam } : {}),
      });
      return json({ items: gaps.map(capabilityGapDto) });
    }
    // Miejsce dokumentów (0.53.0-dokumenty): lustro rejestrów
    // wzorów SALDO i LEGAL dla widoku „Dokumenty" w UI CORE —
    // odczyt na żywo przez bramę egress (src/documents.ts),
    // statusy uczciwe (live / auth_required / unavailable /
    // error), generowanie dokumentów zostaje w rozmowie.
    if (path === '/v1/core/documents' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      // Szkice CORE z D1 (migracja 0042): awaria magazynu nie
      // wywraca odczytu katalogów — pusta lista, katalogi uczciwe.
      let generated: ReturnType<typeof generatedDocumentDto>[] = [];
      try {
        generated = (await listGeneratedDocuments(db, key.organizationId)).map(generatedDocumentDto);
      } catch (e) {
        console.error('generated documents list failed:', e instanceof Error ? e.message : String(e));
      }
      const data = await getEcosystemDocuments(
        env,
        systemEgressContext('documents_registry_read', { organizationId: key.organizationId }),
        undefined,
        generated,
      );
      return json({ sources: data.sources, generated: data.generated, generated_at: data.generated_at });
    }
    // Generowanie rozmową (0.53.0, część 2): żądanie dokumentowe
    // z czatu/misji — treść żądania w polu request (albo text).
    // Pokrycie w katalogach SALDO/LEGAL = odpowiedź 'covered'
    // ze wskazanymi wzorami (dokument powstaje w aplikacji
    // rejestru); brak pokrycia = profesjonalny szkic CORE zapisany
    // w D1 i widoczny powyżej ze statusem 'generated' (201).
    // Zapis wymaga 'core:write'; porażka kolektywu = 502 bez zapisu.
    if (path === '/v1/core/documents/generate' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const requestText =
        (typeof body?.['request'] === 'string' && body['request']) ||
        (typeof body?.['text'] === 'string' && body['text']) ||
        '';
      if (!requestText.trim()) throw new HttpError(400, 'invalid_body', 'request (the document request from the conversation) is required');
      const outcome = await generateDocumentFromConversation(env, {
        organizationId: key.organizationId,
        requestText,
        actorId: key.keyId,
        sessionId: typeof body?.['session_id'] === 'string' ? body['session_id'] : null,
        egressCtx: systemEgressContext('documents_coverage_check', { organizationId: key.organizationId }),
      });
      if (outcome.status === 'not_document_request') {
        throw new HttpError(400, 'not_document_request', 'The request does not name a document to prepare');
      }
      if (outcome.status === 'generation_failed') {
        return json(
          { status: outcome.status, doc_type: outcome.detection.doc_type, coverage: outcome.coverage, attempts: outcome.attempts, error: outcome.error },
          502,
        );
      }
      if (outcome.status === 'covered') {
        return json({
          status: outcome.status,
          doc_type: outcome.detection.doc_type,
          matches: outcome.coverage.matches.map((m) => ({ source: m.item.source, id: m.item.id, name: m.item.name })),
          unknown_sources: outcome.coverage.unknown_sources,
        });
      }
      return json(
        {
          status: outcome.status,
          doc_type: outcome.detection.doc_type,
          unknown_sources: outcome.coverage.unknown_sources,
          document: outcome.document,
        },
        201,
      );
    }
    if (path === '/v1/core/integrations' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const { results } = await db
        .prepare('SELECT * FROM core_integrations WHERE organization_id = ? ORDER BY created_at ASC')
        .bind(key.organizationId)
        .all<Parameters<typeof integrationDto>[0]>();
      return json({ items: results.map(integrationDto) });
    }
    if (path === '/v1/core/integrations' && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const row = await createIntegration(env, key, app, body);
      return json(integrationDto(row), 201);
    }
    const coreIntegrationMatch = /^\/v1\/core\/integrations\/([0-9a-f-]{36})(?:\/(call|configure))?$/.exec(path);
    if (coreIntegrationMatch) {
      const integrationId = coreIntegrationMatch[1]!;
      const action = coreIntegrationMatch[2];
      if (method === 'GET' && !action) {
        const { key } = await requireBrain(env, req, 'core:read');
        return json(integrationDto(await loadIntegration(db, key.organizationId, integrationId)));
      }
      if (method === 'DELETE' && !action) {
        const { key } = await requireBrain(env, req, 'core:write');
        await loadIntegration(db, key.organizationId, integrationId);
        await db.prepare("UPDATE core_integrations SET status = 'disabled', updated_at = ? WHERE id = ?").bind(nowIso(), integrationId).run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'core.integration_disabled',
          entityType: 'core_integration',
          entityId: integrationId,
          metadata: {},
        });
        return json({ disabled: true });
      }
      if (method === 'POST' && action === 'configure') {
        // CF-12: complete an integration's configuration (the way
        // an 'unconfigured' preset activation becomes callable):
        // set endpoint_url / auth_secret_name; a preset row flips
        // to 'active' exactly when its requirements are met.
        const { key } = await requireBrain(env, req, 'core:write');
        const integration = await loadIntegration(db, key.organizationId, integrationId);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const endpointUrl = typeof body['endpoint_url'] === 'string' && body['endpoint_url'].length > 0 ? body['endpoint_url'] : integration.endpoint_url;
        let parsed: URL;
        try {
          parsed = new URL(endpointUrl);
        } catch {
          throw new HttpError(400, 'invalid_integration', 'endpoint_url must be a valid URL');
        }
        if (parsed.protocol !== 'https:' && !(env.ALLOW_PRIVATE_TARGETS === 'true' && parsed.protocol === 'http:')) {
          throw new HttpError(400, 'invalid_integration', 'endpoint_url must be https (http is accepted only in the local-test mode)');
        }
        const authSecretName = typeof body['auth_secret_name'] === 'string' && body['auth_secret_name'].length > 0 ? body['auth_secret_name'] : integration.auth_secret_name;
        if (authSecretName !== null && !/^[A-Z][A-Z0-9_]{2,63}$/.test(authSecretName)) {
          throw new HttpError(400, 'invalid_integration', 'auth_secret_name must be a Worker secret NAME (uppercase) — values never enter the registry');
        }
        let status = integration.status;
        let missing: string[] = [];
        if (integration.preset_key) {
          const preset = await db.prepare('SELECT * FROM core_presets WHERE preset_key = ?').bind(integration.preset_key).first<CorePresetRow>();
          if (preset) {
            missing = presetMissingRequirements(preset, { endpointUrl, authSecretName });
            status = missing.length === 0 ? 'active' : 'unconfigured';
          }
        } else if (status === 'unconfigured') {
          status = 'active';
        }
        await db
          .prepare('UPDATE core_integrations SET endpoint_url = ?, auth_secret_name = ?, status = ?, updated_at = ? WHERE id = ?')
          .bind(endpointUrl, authSecretName, status, nowIso(), integrationId)
          .run();
        await appendAudit(db, {
          organizationId: key.organizationId,
          actorType: 'api_key',
          action: 'core.integration_configured',
          entityType: 'core_integration',
          entityId: integrationId,
          metadata: { preset_key: integration.preset_key, status, missing },
        });
        const updated = await loadIntegration(db, key.organizationId, integrationId);
        return json({ ...integrationDto(updated), configuration_status: status, missing_requirements: missing });
      }
      if (method === 'POST' && action === 'call') {
        const { key, app } = await requireBrain(env, req, 'core:write');
        const integration = await loadIntegration(db, key.organizationId, integrationId);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const params = (body['params'] ?? body['arguments'] ?? {}) as Record<string, unknown>;
        const invoked = await invokeIntegration(env, {
          organizationId: key.organizationId,
          applicationId: app.id,
          actorId: key.keyId,
          integration,
          params,
          sessionId: typeof body['session_id'] === 'string' ? body['session_id'] : null,
        });
        return json({ ...toolCallDto(invoked.toolCall), mode: invoked.mode, filler_phrase: invoked.fillerPhrase }, invoked.mode === 'sync' ? 200 : 202);
      }
    }
    if (path === '/v1/core/tool-calls' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const sessionFilter = url.searchParams.get('session_id');
      const { results } = sessionFilter
        ? await db
            .prepare('SELECT * FROM core_tool_calls WHERE organization_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT 100')
            .bind(key.organizationId, sessionFilter)
            .all<Parameters<typeof toolCallDto>[0]>()
        : await db
            .prepare('SELECT * FROM core_tool_calls WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
            .bind(key.organizationId)
            .all<Parameters<typeof toolCallDto>[0]>();
      return json({ items: results.map(toolCallDto) });
    }
    if (path === '/v1/core/voice/transcribe' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const form = await req.formData().catch(() => null);
      const file = form?.get('file');
      // A real multipart upload arrives as a File/Blob; some
      // clients (and Miniflare's dispatchFetch) surface the part as
      // a string — accept both, refuse only a missing/empty field.
      let bytes: Uint8Array;
      let filename = 'audio.webm';
      let contentType = 'audio/webm';
      if (file instanceof Blob) {
        bytes = new Uint8Array(await file.arrayBuffer());
        filename = (file as Blob & { name?: string }).name ?? filename;
        contentType = file.type || contentType;
      } else if (typeof file === 'string' && file.length > 0) {
        bytes = new TextEncoder().encode(file);
      } else {
        throw new HttpError(400, 'invalid_audio', "multipart form with an audio 'file' field is required");
      }
      const result = await voiceProvider.transcribe(
        env,
        { organizationId: key.organizationId, actorId: key.keyId },
        {
          bytes,
          filename,
          contentType,
          ...(typeof form?.get('language') === 'string' ? { language: String(form?.get('language')) } : {}),
        },
      );
      if (result.status === 'unconfigured') {
        return json({ status: 'unconfigured', error: result.error, fallback: 'browser_web_speech' }, 503);
      }
      return json({ status: 'ok', text: result.text, provider: result.provider, model: result.model });
    }
    if (path === '/v1/core/voice/synthesize' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const text = typeof body['text'] === 'string' ? body['text'] : '';
      if (!text.trim()) {
        throw new HttpError(400, 'invalid_text', 'a non-empty text is required');
      }
      const result = await voiceProvider.synthesize(
        env,
        { organizationId: key.organizationId, actorId: key.keyId },
        {
          text,
          ...(typeof body['language'] === 'string' ? { language: String(body['language']) } : {}),
          ...(typeof body['voice'] === 'string' ? { voice: String(body['voice']) } : {}),
          // Persona (owner decision 2026-12-18): 'halo' asks CORE
          // speech for the female secretary voice (Chirp 3: HD
          // Kore); 'core' (or absent) is CORE's own male voice.
          ...(body['persona'] === 'halo' || body['persona'] === 'core' ? { persona: body['persona'] as 'core' | 'halo' } : {}),
          // Warstwa C trybu pisanego: opcjonalny SSML z pauzami
          // (buduje go POST /v1/core/voice/expand-typed). Adapter
          // Google wysyła go jako input.ssml; inne adaptery go
          // ignorują i mówią zwykły tekst.
          ...(typeof body['ssml'] === 'string' && body['ssml'].trim() ? { ssml: String(body['ssml']) } : {}),
        },
      );
      if (result.status === 'unconfigured') {
        return json({ status: 'unconfigured', error: result.error, fallback: 'browser_web_speech' }, 503);
      }
      if (result.status === 'failed' || !result.audio) {
        return json({ status: 'failed', error: result.error ?? 'synthesis failed', provider: result.provider, model: result.model }, 502);
      }
      return new Response(result.audio.slice().buffer as ArrayBuffer, {
        headers: {
          'content-type': result.contentType ?? 'audio/wav',
          'x-voice-provider': result.provider ?? 'nvidia',
          'x-voice-model': result.model ?? 'magpie-tts-multilingual',
          ...(result.voice ? { 'x-voice-name': result.voice } : {}),
        },
      });
    }

    // ------------------------------------------ tryb „Piszesz — system mówi": warstwa C
    // Lekka trasa rozwinięcia skrótu właściciela: JEDNO wywołanie
    // małego modelu robi rozwinięcie I przepisanie na język mówiony,
    // a deterministyczne straże (src/typed-speech.ts) gwarantują
    // werbalizację liczb i twarde reguły dysfluencji. Odpowiedź
    // niesie trzy postacie: zdanie pisane (surowe wyjście modelu),
    // tekst mówiony (po strażach — to słyszy rozmówca) i SSML
    // z pauzami dla syntezatora. Czas etapu jest mierzony i zwracany
    // wprost (expandMs) — cel lekkiej trasy to ≤1,5 s.
    if (path === '/v1/core/voice/expand-typed' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const shortcut = typeof body['text'] === 'string' ? body['text'] : '';
      if (!shortcut.trim()) {
        throw new HttpError(400, 'invalid_text', 'a non-empty text (the typed shortcut) is required');
      }
      const started = Date.now();
      try {
        const expansion = await expandTypedSpeech(env, {
          organizationId: key.organizationId,
          actorId: key.keyId,
          shortcut,
          ...(typeof body['caller'] === 'string' ? { callerText: String(body['caller']) } : {}),
        });
        return json({ status: 'ok', ...expansion, ms: Date.now() - started });
      } catch (e) {
        if (e instanceof TypedSpeechError) {
          return json({ status: 'failed', error: e.message, attempts: e.attempts ?? [], ms: Date.now() - started }, 502);
        }
        throw e;
      }
    }
    // Zestawy fraz trybu pisanego (backchannele + frazy naprawcze):
    // stałe teksty, które klient syntetyzuje Z GÓRY przy starcie
    // rozmowy i odtwarza natychmiast — bez LLM i bez syntezy na żywo.
    if (path === '/v1/core/voice/typed-speech/phrases' && method === 'GET') {
      await requireBrain(env, req, 'core:read');
      return json({ status: 'ok', backchannels: TYPED_SPEECH_BACKCHANNELS, repairs: TYPED_SPEECH_REPAIRS });
    }

    // ---------------------------------------------------------- CF-9 telephony status (honest)
    // The PWA shows call status ONLY from data a registered
    // telephony integration actually produced. No telephony
    // integration -> the named empty state telephony_unconfigured;
    // the browser never pretends to run calls (24/7 telephony is a
    // SIP bridge on the integration side — owner's PWA prompt).
    // CF-19: the owner voice profile (idiolect fingerprint;
    // biometrics honestly unconfigured).
    if (path === '/v1/core/voice-profile' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json(voiceProfileDto(await getVoiceProfile(db, key.organizationId)));
    }
    if (path === '/v1/core/voice-profile/enroll' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const transcripts = Array.isArray(body['transcripts']) ? (body['transcripts'] as unknown[]).map((t) => String(t ?? '')) : [];
      if (transcripts.filter((t) => t.trim()).length === 0) throw new HttpError(400, 'validation_error', 'transcripts: at least one dictated phrase transcript is required');
      const row = await enrollVoiceProfile(db, key.organizationId, {
        transcripts,
        ...(typeof body['display_name'] === 'string' ? { displayName: body['display_name'] } : {}),
        ...(typeof body['language'] === 'string' ? { language: body['language'] } : {}),
      });
      await appendAudit(db, { organizationId: key.organizationId, actorType: 'api_key', action: 'core.voice_profile_enrolled', entityType: 'voice_profile', entityId: key.organizationId, metadata: { samples: row.samples, mode: 'idiolect', actor_key_id: key.keyId } });
      return json(voiceProfileDto(row));
    }
    if (path === '/v1/core/voice-profile/recognize' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const transcript = typeof body['transcript'] === 'string' ? body['transcript'] : '';
      return json(await recognizeSpeaker(db, key.organizationId, transcript));
    }
    // CF-10: the reliability layer's API (design CF-10 §4/§7/§8/
    // §9/§10) — summary, kill switch, resolutions, incidents,
    // regression set, claim verification.
    if (path === '/v1/reliability/summary' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const [quality, calibration] = await Promise.all([qualityReport(db, key.organizationId), calibrationReport(db, key.organizationId)]);
      const kill = await killSwitchEngaged(db, key.organizationId);
      return json({ generated_at: new Date().toISOString(), quality, calibration, kill_switch: kill });
    }
    if (path === '/v1/reliability/kill-switch' && method === 'PUT') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const scope = body['scope'] === 'agent' ? 'agent' : 'global';
      if (typeof body['engaged'] !== 'boolean') throw new HttpError(400, 'validation_error', 'engaged (boolean) is required');
      await setKillSwitch(db, {
        orgId: key.organizationId,
        scope,
        ...(typeof body['agent_id'] === 'string' ? { agentId: body['agent_id'] } : {}),
        engaged: body['engaged'],
        by: key.keyId,
        ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
      });
      // CF-27: a global kill-switch flip IS a brain-mode switch —
      // record it on the ladder's history (agent-scoped switches do
      // not change the org's mode and are skipped by the recorder's
      // own change check).
      const modeAfter = await currentBrainMode(db, env, key.organizationId, `kill_switch:${key.keyId}`);
      return json({
        ok: true,
        kill_switch: await killSwitchEngaged(db, key.organizationId, typeof body['agent_id'] === 'string' ? body['agent_id'] : undefined),
        brain_mode: modeAfter.mode,
      }, 200, { 'x-core-brain-mode': modeAfter.mode });
    }
    // CF-27: the circuit breakers' operator surface — list every
    // circuit with its state, and the manual fuse (force open /
    // force closed). Admin-gated like the kill switch; every manual
    // action is audited in src/failsafe.ts.
    if (path === '/v1/reliability/circuits' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      return json({ circuits: await listCircuits(db) });
    }
    if (path === '/v1/reliability/circuits/control' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const circuitKey = typeof body['circuit_key'] === 'string' ? body['circuit_key'] : '';
      const action = body['action'] === 'close' ? 'close' : body['action'] === 'open' ? 'open' : '';
      if (!/^(provider|model|integration):[A-Za-z0-9:_-]{1,120}$/.test(circuitKey) || !action) {
        throw new HttpError(400, 'validation_error', "circuit_key ('provider:<id>' | 'model:workers-ai' | 'integration:<id>') and action ('open' | 'close') are required");
      }
      const circuit = await setCircuitManual(db, {
        circuitKey,
        action,
        by: key.keyId,
        ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
      });
      const modeAfter = await currentBrainMode(db, env, key.organizationId, `circuit_control:${key.keyId}`);
      return json({ ok: true, circuit, brain_mode: modeAfter.mode }, 200, { 'x-core-brain-mode': modeAfter.mode });
    }
    if (path === '/v1/reliability/resolutions' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof body['agent_id'] !== 'string' || typeof body['task_type'] !== 'string' || typeof body['correct'] !== 'boolean') {
        throw new HttpError(400, 'validation_error', 'agent_id, task_type and correct (boolean) are required');
      }
      const result = await recordResolution(db, {
        orgId: key.organizationId,
        agentId: body['agent_id'],
        taskType: body['task_type'],
        correct: body['correct'],
        ...(typeof body['confidence'] === 'number' ? { confidence: body['confidence'] } : {}),
        ...(typeof body['caught_before_effect'] === 'boolean' ? { caughtBeforeEffect: body['caught_before_effect'] } : {}),
      });
      return json({ ok: true, budget: result.budget });
    }
    if (path === '/v1/reliability/incidents' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const incident = await createIncident(db, {
        orgId: key.organizationId,
        detectedVia: typeof body['detected_via'] === 'string' ? body['detected_via'] : 'manual',
        ...(typeof body['task_id'] === 'string' ? { taskId: body['task_id'] } : {}),
        ...(typeof body['finding_id'] === 'string' ? { findingId: body['finding_id'] } : {}),
        ...(typeof body['cause_category'] === 'string' ? { causeCategory: body['cause_category'] } : {}),
        ...(typeof body['impact'] === 'string' ? { impact: body['impact'] } : {}),
      });
      return json(incident, 201);
    }
    const incidentCloseMatch = path.match(/^\/v1\/reliability\/incidents\/([^/]+)\/close$/);
    if (incidentCloseMatch && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      try {
        const incident = await closeIncident(db, key.organizationId, incidentCloseMatch[1]!, {
          by: key.keyId,
          ...(typeof body['preventive_rule'] === 'string' ? { preventiveRule: body['preventive_rule'] } : {}),
          ...(typeof body['regression_case_id'] === 'string' ? { regressionCaseId: body['regression_case_id'] } : {}),
          ...(typeof body['cause_category'] === 'string' ? { causeCategory: body['cause_category'] } : {}),
          ...(body['accepted_risk'] === true ? { acceptedRisk: true } : {}),
          ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
        });
        return json(incident);
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('incident_close_gate')) throw new HttpError(409, 'incident_close_gate', e.message);
        if (e instanceof Error && e.message.startsWith('incident_not_found')) throw new HttpError(404, 'incident_not_found', e.message);
        throw e;
      }
    }
    if (path === '/v1/reliability/regression' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { results: cases } = await db
        .prepare('SELECT id, failure_fingerprint, source_kind, status, created_at FROM regression_cases WHERE org_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(key.organizationId)
        .all();
      const { results: runs } = await db
        .prepare('SELECT id, trigger, proposal_id, total, passed, failed_cases_json, created_at FROM regression_runs WHERE org_id = ? ORDER BY created_at DESC LIMIT 20')
        .bind(key.organizationId)
        .all();
      return json({ cases, runs });
    }
    if (path === '/v1/reliability/regression/run' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const result = await runRegressionSet(db, key.organizationId, {
        trigger: 'manual',
        ...(typeof body['proposal_id'] === 'string' ? { proposalId: body['proposal_id'] } : {}),
      });
      return json(result);
    }
    if (path === '/v1/reliability/claims/verify' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const claims = Array.isArray(body['claims']) ? (body['claims'] as ClaimInput[]) : [];
      const snapshots = new Map<string, string>(Object.entries((body['snapshots'] as Record<string, string> | undefined) ?? {}));
      const result = await validateClaims(db, { orgId: key.organizationId, claims, snapshotTextBySource: snapshots });
      return json(result);
    }
    if (path === '/v1/core/telephony' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const { results: tels } = await db
        .prepare(
          `SELECT * FROM core_integrations WHERE organization_id = ? AND status = 'active'
             AND (tool_name = 'telephony_call_status' OR tool_name LIKE 'telephony\\_%' ESCAPE '\\' OR tool_name LIKE '%\\_call\\_status' ESCAPE '\\')
           ORDER BY created_at ASC`,
        )
        .bind(key.organizationId)
        .all<Parameters<typeof integrationDto>[0]>();
      if (tels.length === 0) {
        return json({
          status: 'telephony_unconfigured',
          integrations: [],
          recent_calls: [],
          note: 'No telephony integration is registered for this organization, so CORE has no call data to show. Register an integration exposing call status (tool_name telephony_call_status) — the cockpit displays only what that integration reports.',
        });
      }
      const ids = tels.map((t) => t.id);
      const placeholders = ids.map(() => '?').join(',');
      const { results: calls } = await db
        .prepare(`SELECT * FROM core_tool_calls WHERE organization_id = ? AND integration_id IN (${placeholders}) ORDER BY created_at DESC LIMIT 20`)
        .bind(key.organizationId, ...ids)
        .all<Parameters<typeof toolCallDto>[0]>();
      return json({
        status: 'configured',
        integrations: tels.map(integrationDto),
        recent_calls: calls.map(toolCallDto),
      });
    }

    // ---------------------------------------------------------- CF-15 NUMBERS (Zadarma provisioning)
    // Automated number buying: registry + settings + orders. An
    // order is a financial action — by default it parks in
    // pending_approvals (kind 'number_order') and executes once on
    // approval; execution itself runs through the core-events
    // queue or the approval resolver, never inline here.
    if (path === '/v1/core/numbers' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json(await numbersStatus(env, key.organizationId));
    }
    if (path === '/v1/core/numbers/settings' && method === 'PUT') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const settings = await updateTelephonySettings(db, key, body);
      return json({ settings });
    }
    if (path === '/v1/core/numbers/catalog' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      if (!(await zadarmaConfigured(env, key.organizationId))) {
        return json({ status: 'unconfigured', destinations: [], available: [], note: 'Zadarma API credentials are not set — the catalog is empty because there is no provider to ask.' });
      }
      const settings = await getTelephonySettings(db, key.organizationId);
      const country = url.searchParams.get('country') ?? settings.country;
      const direction = url.searchParams.get('direction');
      const client = zadarmaClient(env, { organizationId: key.organizationId, actorId: key.keyId, actorType: 'api_key' });
      const destinations = await client.destinations(country);
      const available = direction ? await client.available(direction, url.searchParams.get('mask') ?? undefined) : [];
      return json({ status: 'configured', country, destinations, available });
    }
    if (path === '/v1/core/numbers/orders' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json({ orders: await listNumberOrders(db, key.organizationId), numbers: await listPhoneNumbers(db, key.organizationId) });
    }
    if (path === '/v1/core/numbers/orders' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      if (!(await zadarmaConfigured(env, key.organizationId))) {
        throw new HttpError(409, 'telephony_unconfigured', 'Zadarma API credentials are not set (Worker secrets or the admin-panel vault) — no order can be created or executed');
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const role = body['role'] === 'user_did' ? 'user_did' : body['role'] === 'core_main' ? 'core_main' : null;
      const personId = typeof body['person_id'] === 'string' ? body['person_id'] : null;
      if (role === 'user_did' && !personId) {
        throw new HttpError(400, 'invalid_request', 'role user_did requires person_id');
      }
      const outcome =
        role === 'core_main'
          ? await ensureCoreMainNumber(env, key.organizationId, key.keyId)
          : role === 'user_did'
            ? await requestNumberOrder(env, key.organizationId, { kind: 'order', role, personId, directionId: typeof body['direction_id'] === 'string' ? body['direction_id'] : null, number: typeof body['number'] === 'string' ? body['number'] : null, months: typeof body['months'] === 'number' ? body['months'] : undefined, actorId: key.keyId })
            : await requestNumberOrder(env, key.organizationId, {
                kind: 'order',
                role: 'core_main',
                directionId: typeof body['direction_id'] === 'string' ? body['direction_id'] : null,
                number: typeof body['number'] === 'string' ? body['number'] : null,
                months: typeof body['months'] === 'number' ? body['months'] : undefined,
                actorId: key.keyId,
              });
      return json(outcome, outcome.outcome === 'pending_approval' || outcome.outcome === 'queued' ? 201 : 200);
    }
    if (path === '/v1/core/numbers/provision-person' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const personId = typeof body['person_id'] === 'string' ? body['person_id'] : null;
      if (!personId) throw new HttpError(400, 'invalid_request', 'person_id is required');
      const outcome = await provisionNumberForPerson(env, key.organizationId, personId, key.keyId);
      return json(outcome, outcome.outcome === 'queued' || outcome.outcome === 'pending_approval' ? 201 : 200);
    }
    if (path === '/v1/core/numbers/sync' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      if (!(await zadarmaConfigured(env, key.organizationId))) {
        throw new HttpError(409, 'telephony_unconfigured', 'Zadarma API credentials are not set — there is no provider account to sync from');
      }
      const result = await syncNumbersFromProvider(env, key.organizationId, key.keyId);
      return json(result);
    }
    if (path === '/v1/core/numbers/renew' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const scan = await scanNumberRenewals(env, key.organizationId);
      return json(scan);
    }

    // ---------------------------------------------------------- CF-14 stage 1 TELEPHONY (calls, IVR, cases)
    // The call registry the webhook fills: HALO and the cockpit
    // read real calls and phone cases from here (HALO owns no
    // Zadarma credentials — it calls CORE, like everywhere else).
    if (path === '/v1/core/telephony/calls' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json({ calls: await listTelephonyCalls(db, key.organizationId) });
    }
    if (path === '/v1/core/telephony/cases' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json({ cases: await listTelephonyCases(db, key.organizationId, url.searchParams.get('status') ?? undefined) });
    }
    if (path.startsWith('/v1/core/telephony/cases/') && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const rest = path.slice('/v1/core/telephony/cases/'.length);
      const [caseId, action] = rest.split('/');
      if (!caseId || (action !== 'status' && action !== 'recording')) {
        throw new HttpError(404, 'not_found', 'Unknown telephony case action');
      }
      if (action === 'status') {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const status = typeof body['status'] === 'string' ? body['status'] : '';
        return json({ case: await setTelephonyCaseStatus(db, key.organizationId, caseId, status) });
      }
      return json(await telephonyCaseRecordingLinks(env, key, caseId));
    }
    // Outbound calling through the provider callback method. The
    // gates live in src/telephony.ts (configured 409, alert
    // consent/window 403, no outbound identity 409, minutes 402).
    if (path === '/v1/core/telephony/callback' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const result = await requestTelephonyCallback(env, key, {
        to: typeof body['to'] === 'string' ? body['to'] : '',
        from: typeof body['from'] === 'string' ? body['from'] : undefined,
        sip: typeof body['sip'] === 'string' ? body['sip'] : undefined,
        predicted: body['predicted'] === true,
        consent_basis: typeof body['consent_basis'] === 'string' ? body['consent_basis'] : undefined,
        consent_confirmed: body['consent_confirmed'] === true,
        urgent: body['urgent'] === true,
      });
      return json(result, 201);
    }
    // DTMF PINs (CF-14 §7): set/clear for a person of the
    // organization. The PIN itself is never stored or returned —
    // only its keyed hash (src/telephony.ts).
    if (path === '/v1/core/telephony/pin' && method === 'PUT') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const personId = typeof body['person_id'] === 'string' ? body['person_id'] : '';
      const pin = typeof body['pin'] === 'string' ? body['pin'] : '';
      if (!personId) throw new HttpError(400, 'invalid_request', 'person_id is required');
      await setTelephonyPin(env, key.organizationId, personId, pin);
      return json({ status: 'set', person_id: personId });
    }
    if (path === '/v1/core/telephony/pin' && method === 'DELETE') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const personId = typeof body['person_id'] === 'string' ? body['person_id'] : '';
      if (!personId) throw new HttpError(400, 'invalid_request', 'person_id is required');
      return json(await clearTelephonyPin(env, key.organizationId, personId));
    }

    // ---------------------------------------------------------- PROFIL ROZMÓWCY (etap A, 2026-12-18)
    // Jedna tożsamość numer ↔ e-mail ↔ konto jako widok: resolver
    // profilu składa na żądanie tożsamość, stopień rozpoznania,
    // wspólny wątek telefonu i poczty, otwarte sprawy i ustalenia
    // asserted — ściśle w obrębie organizacji klucza. Rozpoznanie
    // działa wyłącznie na dokładnym dopasowaniu; podobieństwo daje
    // flagę lookalike, nigdy tożsamość (src/caller-profile.ts).
    if (path === '/v1/core/profile' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const phone = url.searchParams.get('phone') ?? undefined;
      const email = url.searchParams.get('email') ?? undefined;
      if (!phone && !email) throw new HttpError(400, 'invalid_request', 'phone or email query parameter is required');
      return json({ profile: await buildCallerProfile(db, key.organizationId, { phone, email }) });
    }
    // Brief sekretarki (K6): 1–3 zdania z profilu przed
    // oddzwonieniem, składane deterministycznie z pól asserted.
    if (path === '/v1/core/profile/brief' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      const personId = url.searchParams.get('person_id') ?? undefined;
      const caseId = url.searchParams.get('case_id') ?? undefined;
      if (!personId && !caseId) throw new HttpError(400, 'invalid_request', 'person_id or case_id query parameter is required');
      return json({ brief: await composeCallerBrief(db, key.organizationId, { personId, caseId }) });
    }
    // Zapis interakcji pocztowej (K3): LENS zgłasza przyjęty mail,
    // CORE dopisuje go do historii osoby nadawcy — o ile nadawca
    // jest osobą w rejestrze organizacji. Obcy adres nie tworzy
    // osoby; odpowiedź mówi to wprost (recorded: false).
    if (path === '/v1/core/profile/interactions' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const email = typeof body['email'] === 'string' ? body['email'] : undefined;
      const phone = typeof body['phone'] === 'string' ? body['phone'] : undefined;
      if (!email && !phone) throw new HttpError(400, 'invalid_request', 'email or phone is required');
      const result = await recordMailInteraction(db, key.organizationId, {
        email,
        phone,
        eventType: typeof body['event_type'] === 'string' ? body['event_type'] : undefined,
        relatedId: typeof body['related_id'] === 'string' ? body['related_id'] : null,
        details: (body['details'] ?? {}) as Record<string, unknown>,
        occurredAt: typeof body['occurred_at'] === 'string' ? body['occurred_at'] : undefined,
      });
      return json(result);
    }

    // ---------------------------------------------------------- CF-16 ADMIN
    // The owner's console: improvement prompts (recorded, planned
    // by a model when configured, decided by the owner — approval
    // executes NOTHING, it queues the directive for the gated
    // build pipeline) and the Zadarma credential vault (values
    // encrypted at rest in src/vault.ts, never returned).
    // CF-17: the llmOptimizer state for the admin panel — pools
    // and what is running out, costs, agent activity, last errors
    // (src/llm-optimizer.ts owns the aggregation).
    if (path === '/v1/admin/llm-optimizer' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      return json(await optimizerAdminView(env.DB, key.organizationId, env));
    }
    // CF-24: the strategy layer's admin surface — variants and
    // their measured results, shadow aggregates with promotion
    // blockers, held/deferred plans, the honest savings counter
    // and the forecast calibration (src/strategies.ts owns the
    // aggregation; forecasts are labelled ai_prediction there).
    if (path === '/v1/admin/strategies' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      return json(await strategiesAdminView(env.DB, key.organizationId));
    }
    if (path === '/v1/admin/strategies/promote' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const taskType = typeof body['task_type'] === 'string' ? body['task_type'] : '';
      const variantKey = typeof body['variant_key'] === 'string' ? body['variant_key'] : '';
      if (!taskType || !variantKey) throw new HttpError(400, 'invalid_request', 'task_type and variant_key are required');
      // Promotion is a HUMAN act: the deciding admin key is the
      // `by` the gate requires; a variant touching the rules of
      // the game comes back as a learning_proposals id instead of
      // a promotion (PROPOSE→REVIEW→TEST→APPROVE).
      const result = await promoteVariant(env.DB, key.organizationId, { taskType, variantKey, by: key.keyId });
      return json(result);
    }
    // „Błąd raz" (przyrost PIRAMIDA 2026-12-16, src/error-once.ts):
    // the error-guardian registry — read for the admin panel, seed
    // the known lessons, and the ONLY way a guardian is lifted:
    // a human admin's retire act with a reason. No automatic
    // mechanism anywhere in the codebase retires a guardian.
    if (path === '/v1/admin/guardians' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const statusParam = url.searchParams.get('status');
      const guardians = await listGuardians(env.DB, key.organizationId, statusParam === 'active' || statusParam === 'retired' ? statusParam : undefined);
      return json({ guardians });
    }
    // WIERTŁO KALIBRACYJNE (przyrost ARCYDZIEŁO 0.34, 2026-12-16,
    // src/calibration-drill.ts): domyka pętlę kalibracji CF-26 na
    // żywych próbkach z podłogi Workers AI — deterministyczne
    // zadania z kluczem w generatorze, prognoza PRZED wywołaniem
    // (z własnego rozliczonego dorobku modelu w domenie),
    // rozliczenie po kluczu. Jedno wywołanie = jeden tier i jedna
    // domena, maks. 12 zadań (granica czasu żądania platformy).
    if (path === '/v1/admin/calibration/drill' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const { runCalibrationDrill, DRILL_DOMAINS } = await import('./calibration-drill.js');
      const tierRaw = typeof body['tier'] === 'string' ? body['tier'] : 'worker';
      const tier = (['worker', 'supervisor', 'coordinator'].includes(tierRaw) ? tierRaw : 'worker') as 'worker' | 'supervisor' | 'coordinator';
      const domainRaw = typeof body['domain'] === 'string' ? body['domain'] : 'arytmetyka';
      if (!(DRILL_DOMAINS as readonly string[]).includes(domainRaw)) {
        throw new HttpError(400, 'invalid_domain', `unknown calibration drill domain: ${domainRaw}`);
      }
      const count = typeof body['count'] === 'number' ? body['count'] : 8;
      const startIndex = typeof body['start_index'] === 'number' ? body['start_index'] : 0;
      const result = await runCalibrationDrill(env.DB, env, {
        organizationId: key.organizationId,
        tier,
        domain: domainRaw as (typeof DRILL_DOMAINS)[number],
        count,
        startIndex,
      });
      return json(result);
    }
    // HARD STOP (przyrost POTWORA 2026-12-16, src/free-quota.ts):
    // the free-quota guard's state — per-provider consumption in
    // the current windows and any active quota_free_exhausted
    // cut-off. Read-only; blocks lift only by window reset.
    if (path === '/v1/admin/free-quota' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { freeQuotaStatus } = await import('./free-quota.js');
      const { dailyFreeBudget } = await import('./free-budget.js');
      const { quotaExhaustion, countDeferredMissions, DEGRADATION_LADDER } = await import('./quota-degradation.js');
      // Rozszerzenie właściciela 2026-12-16 07:18: obok zużycia —
      // rachunek dziennego budżetu kolektywu i stan workflow
      // wyczerpania (drabina degradacji, wyczerpani dostawcy,
      // najbliższy reset, misje czekające w kolejce na reset).
      // Wszystko z tych samych liczników D1; zero fikcyjnych
      // wskaźników.
      return json({
        providers: await freeQuotaStatus(env.DB),
        daily_budget: await dailyFreeBudget(env.DB, env),
        degradation: {
          ladder: DEGRADATION_LADDER,
          ...(await quotaExhaustion(env.DB)),
          deferred_missions: await countDeferredMissions(env.DB, key.organizationId),
        },
      });
    }
    // 0.71.0 PANEL ADMINA (polecenie właściciela 2026-12-30
    // 09:05–09:09): prawdziwe zużycie API i konsola klasy
    // mainstream. Wszystkie trasy tylko do odczytu, za tą samą
    // bramką co reszta /v1/admin/* (requireBrain + requireAdmin
    // = klucz admina ALBO sesja ownera po step-upie). Agregaty
    // liczy src/api-usage.ts — panel i narzędzia czatu ownera
    // czytają DOKŁADNIE te same liczby z tego samego modułu.
    if (path === '/v1/admin/api-usage' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { apiUsageReport } = await import('./api-usage.js');
      return json(await apiUsageReport(env.DB, env));
    }
    // 0.75.0 DZIENNY CYKL UCZENIA (warstwy A+B planu ciągłego
    // uczenia): raport dobowy rozliczeń i koła danych, eksport
    // korpusu JSONL oraz ręczny wyzwalacz cyklu (awaryjny i do
    // weryfikacji; znak wodny per doba warszawska sprawia, że
    // ponowne wywołanie tej samej doby zwraca zapisany raport).
    // Ta sama bramka co reszta /v1/admin/*.
    if (path === '/v1/admin/learning' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { latestLearningStatus } = await import('./daily-learning.js');
      return json(await latestLearningStatus(env.DB, key.organizationId));
    }
    if (path === '/v1/admin/learning/corpus' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { corpusJsonl } = await import('./daily-learning.js');
      const body = await corpusJsonl(env.DB, key.organizationId);
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    if (path === '/v1/admin/learning/run' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const { runDailyLearningCycle } = await import('./daily-learning.js');
      const result = await runDailyLearningCycle(env, key.organizationId);
      return json({ status: result.status, day_key: result.dayKey, report: result.report });
    }
    if (path === '/v1/admin/overview' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { adminOverview } = await import('./api-usage.js');
      return json(await adminOverview(env.DB, env, key.organizationId));
    }
    if (path === '/v1/admin/users' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { adminUsers } = await import('./api-usage.js');
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('page_size') ?? '25');
      return json(
        await adminUsers(env.DB, {
          q: url.searchParams.get('q') ?? '',
          page: Number.isFinite(page) ? page : 1,
          pageSize: Number.isFinite(pageSize) ? pageSize : 25,
        }),
      );
    }
    if (path === '/v1/admin/calls' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const { adminCalls } = await import('./api-usage.js');
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('page_size') ?? '25');
      return json(
        await adminCalls(env.DB, {
          period: url.searchParams.get('period') === '7d' ? '7d' : 'today',
          persona: url.searchParams.get('persona') ?? undefined,
          missedOnly: url.searchParams.get('missed') === '1',
          page: Number.isFinite(page) ? page : 1,
          pageSize: Number.isFinite(pageSize) ? pageSize : 25,
        }),
      );
    }
    if (path === '/v1/admin/guardians/seed' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const result = await seedKnownGuardians(env.DB, key.organizationId);
      return json({ minted: result.minted, existing: result.existing, guardians: result.guardians });
    }
    const guardianRetireMatch = /^\/v1\/admin\/guardians\/([0-9a-f-]{36})\/retire$/.exec(path);
    if (guardianRetireMatch && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const reason = typeof body['reason'] === 'string' ? body['reason'] : '';
      try {
        const guardian = await retireGuardian(env.DB, {
          organizationId: key.organizationId,
          guardianId: guardianRetireMatch[1]!,
          retiredBy: key.keyId,
          reason,
        });
        return json({ guardian });
      } catch (e) {
        throw new HttpError(409, 'guardian_retire_refused', e instanceof Error ? e.message : String(e));
      }
    }
    if (path === '/v1/admin/prompts' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      return json({ prompts: await listAdminPrompts(env, key.organizationId) });
    }
    if (path === '/v1/admin/prompts' && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const promptText = typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
      if (promptText.length < 3 || promptText.length > 4000) {
        throw new HttpError(400, 'invalid_request', 'prompt must be 3-4000 characters');
      }
      const result = await submitAdminPrompt(env, key, promptText);
      return json(result, 201);
    }
    const promptDecide = /^\/v1\/admin\/prompts\/([^/]+)\/decide$/.exec(path);
    if (promptDecide && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const decision = body['decision'] === 'approved' ? 'approved' : body['decision'] === 'rejected' ? 'rejected' : null;
      if (!decision) throw new HttpError(400, 'invalid_request', "decision must be 'approved' or 'rejected'");
      const result = await decideAdminPrompt(env, key, promptDecide[1]!, decision);
      if (!result) throw new HttpError(404, 'not_found', 'admin prompt not found');
      return json(result);
    }
    if (path === '/v1/admin/credentials/zadarma' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      return json(await zadarmaCredentialStatus(env, key.organizationId));
    }
    if (path === '/v1/admin/credentials/zadarma' && method === 'PUT') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const apiKey = typeof body['api_key'] === 'string' ? body['api_key'] : '';
      const apiSecret = typeof body['api_secret'] === 'string' ? body['api_secret'] : '';
      const result = await setZadarmaCredentials(env, key.organizationId, key.keyId, { apiKey, apiSecret });
      if (!result.ok) throw new HttpError(result.code === 'vault_unconfigured' ? 409 : 400, result.code, result.message);
      return json({ stored: true, key_last4: result.key_last4, source: 'panel' });
    }
    if (path === '/v1/admin/credentials/zadarma' && method === 'DELETE') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      return json(await clearZadarmaCredentials(env, key.organizationId, key.keyId));
    }

    // ---------------------------------------------------------- CF-9 DREAMS API
    // Reads ride the brain memory scopes; a decision requires the
    // brain write scope (design §5). Deciding executes NOTHING —
    // decideDreamItem records the human decision and names the
    // owning module's execution path.
    if (path === '/v1/dreams/runs' && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:memory:read');
      const { results } = await db
        .prepare('SELECT * FROM dream_runs WHERE organization_id = ? ORDER BY run_date DESC LIMIT 30')
        .bind(key.organizationId)
        .all<DreamRunRow>();
      return json(brainEnvelope({ items: results.map(dreamRunDto) }, brainCtx(key, app)));
    }
    if (path === '/v1/dreams/items' && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:memory:read');
      const status = url.searchParams.get('status') ?? 'proposed';
      const { results } = await db
        .prepare('SELECT * FROM dream_items WHERE organization_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100')
        .bind(key.organizationId, status)
        .all<DreamItemRow>();
      return json(brainEnvelope({ items: results.map(dreamItemDto) }, brainCtx(key, app)));
    }
    const dreamDecideMatch = /^\/v1\/dreams\/items\/([0-9a-f-]{36})\/decide$/.exec(path);
    if (dreamDecideMatch && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:memory:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (body['decision'] !== 'accept' && body['decision'] !== 'reject') {
        throw new HttpError(400, 'invalid_decision', "decision must be 'accept' or 'reject'");
      }
      const { item, execution_hint } = await decideDreamItem(db, key, dreamDecideMatch[1]!, body['decision']);
      return json(brainEnvelope({ item: dreamItemDto(item), executed: false, execution_hint }, brainCtx(key, app)));
    }
    if (path === '/v1/dreams/briefs/latest' && method === 'GET') {
      const { key, app } = await requireBrain(env, req, 'brain:memory:read');
      const brief = await db
        .prepare('SELECT * FROM morning_briefs WHERE organization_id = ? ORDER BY brief_date DESC LIMIT 1')
        .bind(key.organizationId)
        .first<MorningBriefRow>();
      if (!brief) throw new HttpError(404, 'not_found', 'No morning brief yet — the DREAMS night cycle has not run for this organization');
      return json(brainEnvelope({ brief: briefDto(brief) }, brainCtx(key, app)));
    }
    const briefReadMatch = /^\/v1\/dreams\/briefs\/([0-9a-f-]{36})\/read$/.exec(path);
    if (briefReadMatch && method === 'POST') {
      const { key, app } = await requireBrain(env, req, 'brain:memory:write');
      const brief = await loadBrief(db, key.organizationId, briefReadMatch[1]!);
      if (brief.status !== 'read') {
        await db
          .prepare("UPDATE morning_briefs SET status = 'read', read_at = ? WHERE id = ?")
          .bind(nowIso(), brief.id)
          .run();
      }
      const updated = await loadBrief(db, key.organizationId, brief.id);
      return json(brainEnvelope({ brief: briefDto(updated) }, brainCtx(key, app)));
    }

    // ---------------------------------------------------------- CF-9 Mission Control (read-only)
    if (path === '/v1/mission-control' && method === 'GET') {
      const key = await requireApiKey(env, req, 'core:read');
      return json(await getMissionControl(env, key.organizationId));
    }

    // ---------------------------------------------------------- CF-9 pending approvals
    // One queue for the PWA's Potwierdzenia view: gated integration
    // calls (pending_approvals rows) + mission steps parked in
    // waiting_approval (read-through; resolving delegates to the
    // CF-2/CF-7 gate). The owner's PWA prompt names
    // POST /api/approvals/:id/resolve — /api/approvals is an alias
    // of the canonical /v1/approvals surface.
    const approvalsBase = path.startsWith('/api/approvals') ? path.replace('/api/approvals', '/v1/approvals') : path;
    if (approvalsBase === '/v1/approvals' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      return json({ items: await listPendingApprovals(db, key.organizationId) });
    }
    const approvalResolveMatch = /^\/v1\/approvals\/([0-9a-f-]{36})\/resolve$/.exec(approvalsBase);
    if (approvalResolveMatch && method === 'POST') {
      const { key } = await requireBrain(env, req, 'core:write');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (body['decision'] !== 'approved' && body['decision'] !== 'rejected') {
        throw new HttpError(400, 'invalid_decision', "decision must be 'approved' or 'rejected'");
      }
      const targetId = approvalResolveMatch[1]!;
      // A mission-step resolution carries the mission gate's scope:
      // if the id is not a stored approval row but a mission step,
      // the key must additionally hold missions:approve (the same
      // scope the mission route itself requires).
      const stored = await db
        .prepare('SELECT id FROM pending_approvals WHERE organization_id = ? AND id = ?')
        .bind(key.organizationId, targetId)
        .first<{ id: string }>();
      if (!stored) {
        const stepPeek = await db
          .prepare('SELECT id FROM mission_steps WHERE organization_id = ? AND id = ?')
          .bind(key.organizationId, targetId)
          .first<{ id: string }>();
        if (stepPeek) await requireApiKey(env, req, 'missions:approve');
      }
      const result = await resolveApproval(env, key, targetId, body['decision'], ctx ? (p) => ctx.waitUntil(p) : undefined);
      return json(result);
    }

    // ---------------------------------------------------------- Język Intencji (CF-25)
    // Sterowanie rodziną aplikacji jednym zdaniem (docs/INTENT_LANGUAGE.md).
    // Ta sama autoryzacja co reszta /v1: klucz API albo sesja ekosystemu.
    // Odczyty wykonują się od razu z dowodem; zapisy idą przez plan
    // i zatwierdzenie; zdolności pending_deploy nigdy nie udają wykonania.
    if (path === '/v1/intents/capabilities' && method === 'GET') {
      const capKey = await requireApiKey(env, req, 'core:read');
      // ARCYDZIEŁO 0.34: obok statycznej dostępności z rejestru —
      // efektywna dla TEJ organizacji: zdolność pending_deploy z
      // zarejestrowanym handlerem aplikacji jest live.
      const handlers = await listAppHandlers(env.DB, capKey.organizationId).catch(() => []);
      const handled = new Set(handlers.map((h) => h.capability_id));
      const items = CAPABILITIES.map((c) => ({
        ...capabilityDto(c),
        handler_registered: handled.has(c.id),
        effective_availability: c.availability === 'live' || handled.has(c.id) ? 'live' : c.availability,
      }));
      return json({ items, model_parse: modelParseStatus(env) });
    }
    // ARCYDZIEŁO 0.34: kontrakty aplikacji dla Języka Intencji —
    // rejestracja handlerów zdolności HALO/SALDO/LUMLIST (admin).
    if (path === '/v1/core/intents/handlers' && method === 'GET') {
      const { key } = await requireBrain(env, req, 'core:read');
      requireAdmin(env, key);
      const handlers = await listAppHandlers(env.DB, key.organizationId);
      return json({ items: handlers.map(appHandlerDto) });
    }
    if (path === '/v1/core/intents/handlers' && method === 'PUT') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const handler = await upsertAppHandler(env.DB, {
        organizationId: key.organizationId,
        capabilityId: typeof body['capability_id'] === 'string' ? body['capability_id'] : '',
        endpointUrl: typeof body['endpoint_url'] === 'string' ? body['endpoint_url'] : '',
        actorKeyId: key.keyId ?? null,
      });
      return json({ handler: appHandlerDto(handler) });
    }
    const intentHandlerMatch = /^\/v1\/core\/intents\/handlers\/([a-z0-9._-]+)$/.exec(path);
    if (intentHandlerMatch && method === 'DELETE') {
      const { key } = await requireBrain(env, req, 'core:write');
      requireAdmin(env, key);
      const removed = await deleteAppHandler(env.DB, { organizationId: key.organizationId, capabilityId: intentHandlerMatch[1]! });
      if (!removed) throw new HttpError(404, 'handler_not_found', 'Ta organizacja nie ma zarejestrowanego handlera dla tej zdolności.');
      return json({ removed: true, capability_id: intentHandlerMatch[1] });
    }
    if (path === '/v1/intents' && method === 'POST') {
      const key = await requireApiKey(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      // CF-27: intents steer the whole ecosystem — with the brain
      // OFF they are refused with the off contract, never executed.
      const intentMode = await currentBrainMode(db, env, key.organizationId, 'intent');
      if (intentMode.mode === 'off') return brainOffResponse();
      const result = await submitIntent(
        env,
        key,
        {
          text: String(body['text'] ?? ''),
          source: body['source'] === 'voice' ? 'voice' : 'text',
          resolveCapabilityId: typeof body['resolve_capability_id'] === 'string' ? String(body['resolve_capability_id']) : undefined,
        },
        ctx ? (p) => ctx.waitUntil(p) : undefined,
      );
      return json(result.dto, result.status);
    }
    if (path === '/v1/intents' && method === 'GET') {
      const key = await requireApiKey(env, req, 'core:read');
      const limitRaw = Math.floor(Number(url.searchParams.get('limit') ?? '50'));
      return json({
        items: await listIntents(db, key.organizationId, url.searchParams.get('status') ?? undefined, Number.isFinite(limitRaw) ? limitRaw : 50),
      });
    }
    const intentMatch = /^\/v1\/intents\/([0-9a-f-]{36})(?:\/(approve|reject|undo|correct))?$/.exec(path);
    if (intentMatch && method === 'GET' && !intentMatch[2]) {
      const key = await requireApiKey(env, req, 'core:read');
      return json(await getIntent(db, key.organizationId, intentMatch[1]!));
    }
    if (intentMatch && method === 'POST' && intentMatch[2]) {
      const key = await requireApiKey(env, req, 'core:write');
      const intentId = intentMatch[1]!;
      const action = intentMatch[2];
      if (action === 'approve') return json(await approveIntent(env, key, intentId, ctx ? (p) => ctx.waitUntil(p) : undefined));
      if (action === 'reject') return json(await rejectIntent(env, key, intentId));
      if (action === 'undo') return json(await undoIntent(env, key, intentId));
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      return json(await correctIntent(env, key, intentId, body));
    }

    // ---------------------------------------------------------- Motyw i Nakładka Jednego UI (UI-UNIF)
    // Motyw użytkownika mieszka w profilu CORE (src/theme.ts): GET daje
    // efektywne tokeny nakładki dla gospodarza CORE, PUT zapisuje
    // preferencje z przełączników ustawień. Droga rozmową to intencja
    // core.theme.change wyżej (podpytanie -> plan -> zatwierdzenie).
    if (path === '/v1/theme' && method === 'GET') {
      const key = await requireApiKey(env, req, 'core:read');
      return json(await themeDto(env, key));
    }
    if (path === '/v1/theme' && method === 'PUT') {
      const key = await requireApiKey(env, req, 'core:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      return json(await updateThemeFromSettings(env, key, body));
    }

    // ---------------------------------------------------------- push (CF-3 + CF-6)
    if (path === '/v1/push/config' && method === 'GET') {
      await requireApiKey(env, req, 'push:read');
      const config = await getPushConfig(env);
      const mode = fanOutMode(env);
      return json({
        configured: config !== null,
        vapid_public_key: config ? config.publicKey : null,
        // CF-6: 'queue' = fan-out via Cloudflare Queues (production);
        // 'sync_fallback' = the CF-3 synchronous sender (cap 40/event)
        // because the PUSH_QUEUE binding is absent in this context.
        fanout_mode: mode,
        queue_budget: mode === 'queue' ? await getQueueBudget(env) : null,
        note: config
          ? 'Web Push is configured (CF edition: VAPID + aes128gcm on WebCrypto, RFC 8292/8291). On iOS, push works only for the web app added to the Home Screen (iOS 16.4+).'
          : 'push_unconfigured: VAPID keys are not set on this Worker. Generate a P-256 pair and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY_JWK (secret) / VAPID_SUBJECT — see apps/cloudflare/README.md. Subscriptions are refused until then.',
      });
    }
    if (path === '/v1/push/deliveries' && method === 'GET') {
      const key = await requireApiKey(env, req, 'push:read');
      // CF-6: the fan-out's source of truth, own organization only.
      // Simple offset pagination; endpoint shown as host only (the
      // full endpoint is a delivery capability, as in subscriptions).
      const limitRaw = Math.floor(Number(url.searchParams.get('limit') ?? '50'));
      const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
      const offsetRaw = Math.floor(Number(url.searchParams.get('offset') ?? '0'));
      const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;
      const status = url.searchParams.get('status');
      const where = status
        ? 'organization_id = ? AND status = ?'
        : 'organization_id = ?';
      const binds = status ? [key.organizationId, status] : [key.organizationId];
      const { results } = await db
        .prepare(
          `SELECT id, event_kind, event_id, event_type, subscription_id, endpoint_host, status, attempts, response_code, last_error, created_at, updated_at, sent_at
             FROM push_deliveries WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
        )
        .bind(...binds, limit, offset)
        .all<Record<string, unknown>>();
      return json({ items: results, limit, offset });
    }
    if (path === '/v1/push/subscriptions' && method === 'GET') {
      const key = await requireApiKey(env, req, 'push:read');
      const { results } = await db
        .prepare('SELECT id, endpoint, user_agent, created_at, updated_at FROM push_subscriptions WHERE organization_id = ? ORDER BY created_at DESC')
        .bind(key.organizationId)
        .all<{ id: string; endpoint: string; user_agent: string; created_at: string; updated_at: string }>();
      // The full endpoint is a delivery capability (RFC 8030) — list
      // responses expose only its host, exactly like the monolith.
      return json({
        items: results.map((r) => ({
          id: r.id,
          endpoint_host: safeHost(r.endpoint),
          user_agent: r.user_agent,
          created_at: r.created_at,
          updated_at: r.updated_at,
        })),
      });
    }
    if (path === '/v1/push/subscriptions' && method === 'POST') {
      const key = await requireApiKey(env, req, 'push:write');
      // Monolith parity: without VAPID keys nothing is stored (503).
      const config = await getPushConfig(env);
      if (!config) {
        throw new HttpError(503, 'push_unconfigured', 'Web Push is not configured on this Worker (VAPID keys missing). Subscriptions are not stored.');
      }
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new HttpError(400, 'invalid_body', 'JSON body required');
      const endpoint = String(body['endpoint'] ?? '');
      const keys = (body['keys'] ?? {}) as Record<string, unknown>;
      const p256dh = String(keys['p256dh'] ?? '');
      const auth = String(keys['auth'] ?? '');
      let endpointUrl: URL;
      try {
        endpointUrl = new URL(endpoint);
      } catch {
        throw new HttpError(400, 'invalid_subscription', 'endpoint must be a valid URL');
      }
      if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') {
        throw new HttpError(400, 'invalid_subscription', 'endpoint must be an http(s) URL');
      }
      // The endpoint is stored now and fetched later by the sender /
      // queue consumer (which re-validates), but creation must not
      // accept what the sender would refuse: run the same SSRF guard
      // here so a private/loopback/non-default-port endpoint is a 400
      // at subscribe time, not a permanently failing delivery
      // (CF audit, area 5).
      try {
        assertPublicUrl(endpoint, env);
      } catch (e) {
        if (e instanceof ProviderError) throw new HttpError(400, 'invalid_subscription', `endpoint rejected: ${e.message}`);
        throw e;
      }
      const p256dhBytes = base64UrlDecode(p256dh);
      if (!p256dhBytes || p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
        throw new HttpError(400, 'invalid_subscription', 'keys.p256dh must be a base64url 65-octet uncompressed P-256 point');
      }
      const authBytes = base64UrlDecode(auth);
      if (!authBytes || authBytes.length < 16) {
        throw new HttpError(400, 'invalid_subscription', 'keys.auth must be a base64url secret of at least 16 octets');
      }
      const now = nowIso();
      const row = await db
        .prepare(
          `INSERT INTO push_subscriptions (id, organization_id, api_key_id, endpoint, p256dh_key, auth_key, user_agent, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (organization_id, endpoint) DO UPDATE SET
             p256dh_key = excluded.p256dh_key, auth_key = excluded.auth_key,
             user_agent = excluded.user_agent, api_key_id = excluded.api_key_id, updated_at = excluded.updated_at
           RETURNING id`,
        )
        .bind(newId(), key.organizationId, key.keyId, endpoint, p256dh, auth, String(body['user_agent'] ?? ''), now, now)
        .first<{ id: string }>();
      if (!row) throw new HttpError(500, 'internal_error', 'subscription insert returned no row');
      await appendAudit(db, {
        organizationId: key.organizationId,
        actorType: 'api_key',
        action: 'push.subscription_upsert',
        entityType: 'push_subscription',
        entityId: row.id,
        metadata: { endpoint_host: safeHost(endpoint) },
      });
      return json({ id: row.id, status: 'subscribed' }, 201);
    }
    if (path === '/v1/push/unsubscribe' && method === 'POST') {
      const key = await requireApiKey(env, req, 'push:write');
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const endpoint = String(body?.['endpoint'] ?? '');
      if (!endpoint) throw new HttpError(400, 'invalid_body', 'endpoint is required');
      const res = await db
        .prepare('DELETE FROM push_subscriptions WHERE organization_id = ? AND endpoint = ?')
        .bind(key.organizationId, endpoint)
        .run();
      return json({ deleted: (res.meta.changes ?? 0) > 0 });
    }
    const pushSubMatch = /^\/v1\/push\/subscriptions\/([0-9a-f-]{36})$/.exec(path);
    if (pushSubMatch && method === 'DELETE') {
      const key = await requireApiKey(env, req, 'push:write');
      const res = await db
        .prepare('DELETE FROM push_subscriptions WHERE organization_id = ? AND id = ?')
        .bind(key.organizationId, pushSubMatch[1]!)
        .run();
      if ((res.meta.changes ?? 0) === 0) throw new HttpError(404, 'not_found', 'Push subscription not found');
      return json({ deleted: true });
    }

    // ---------------------------------------------------------- alerts
    if (path === '/v1/alerts' && method === 'GET') {
      const key = await requireApiKey(env, req, 'alerts:read');
      const { results } = await db
        .prepare(
          `SELECT a.id, a.watch_id, a.change_type, a.diff, a.status, a.created_at, w.type AS watch_type, w.target_ref
             FROM alerts a JOIN watch_targets w ON w.id = a.watch_id
            WHERE a.organization_id = ? ORDER BY a.created_at DESC LIMIT 100`,
        )
        .bind(key.organizationId)
        .all<Record<string, unknown>>();
      return json({
        items: results.map((r) => ({ ...r, diff: JSON.parse(String(r['diff'] ?? '{}')) })),
      });
    }

    // ---------------------------------------------------------- audit
    if (path === '/v1/audit/verify' && method === 'GET') {
      await requireApiKey(env, req, 'audit:read');
      const verification = await verifyAuditChain(db);
      return json(verification, verification.ok ? 200 : 409);
    }

    throw new HttpError(404, 'not_found', `No route for ${method} ${path}`);
  } catch (e) {
    return errorResponse(e);
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // CF-12: every entry point runs on the governor-wrapped D1
    // binding, so the global daily write pool is accounted (and
    // deferrable writes are refused at 100%) uniformly — see
    // src/governor.ts for the estimation rules.
    // Bezpieczeństwo 2026-12-18: nagłówki bezpieczeństwa dokładane
    // tutaj, na jedynej drodze wyjścia każdej odpowiedzi.
    return withSecurityHeaders(await handleFetch(req, wrapEnvDb(env), ctx));
  },

  /** Queue consumer entry point (wrangler.toml [[queues.consumers]]):
   * routes by queue name — 'radar-push' settles CF-6 push
   * deliveries (src/pushqueue.ts), 'core-events-queue' settles
   * CF-11 CORE events: session summaries and asynchronous
   * integration calls (src/corequeue.ts). Both handlers settle each
   * message on its domain row and ack()/retry() per message; they
   * throw only on infrastructure failure, which is what the
   * configured dead-letter queues catch. */
  async queue(batch: MessageBatch<PushQueueMessage> | MessageBatch<CoreEventMessage>, env: Env): Promise<void> {
    const genv = wrapEnvDb(env);
    if (batch.queue === 'core-events-queue') {
      await handleCoreEventsBatch(genv, batch as MessageBatch<CoreEventMessage>);
      return;
    }
    await handlePushQueueBatch(genv, batch as MessageBatch<PushQueueMessage>);
  },

  /** Cron Trigger entry point (wrangler.toml [triggers]): the
   * 15-minute trigger runs due WATCH checks and then dispatches any
   * morning briefs that became due (CF-9: briefs are created by the
   * night run and pushed after 07:00 Warsaw — no third trigger);
   * the 30 1 * * * trigger starts the DREAMS night cycle, chunked
   * onto the core-events queue (or the named inline fallback).
   * CF-20: on the deployed account only the 15-minute trigger fits
   * the Free-plan Cron limit, so the default branch ALSO attempts
   * the night run inside the Warsaw 01:00-05:00 window (idempotent
   * per night; the dedicated trigger, where it exists, still works).
   * Errors are logged, never thrown into the scheduler. */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    env = wrapEnvDb(env);
    if (controller.cron === DREAMS_CRON) {
      ctx.waitUntil(
        (async () => {
          const result = await runDreamsNight(env).catch((e: unknown) => {
            console.error('core dreams night failed:', e instanceof Error ? e.message : String(e));
            return null;
          });
          if (result) {
            console.log(
              `core dreams: status=${result.status} mode=${result.mode ?? 'none'} orgs=${result.organizations} truncated_orgs=${result.organizations_truncated}`,
            );
          }
        })(),
      );
      return;
    }
    ctx.waitUntil(
      (async () => {
        const summary = await runDueChecks(env);
        console.log(
          `radar-cf cron: processed=${summary.processed} alerts=${summary.alerts} errors=${summary.errors} skipped=${summary.skipped} due=${summary.due} deferred=${summary.deferred}`,
        );
        if (summary.processed > 0) {
          await appendAudit(env.DB, {
            actorType: 'system',
            action: 'cron.watch_checks',
            entityType: 'cron',
            entityId: 'watch',
            metadata: { ...summary },
          }).catch((e: unknown) => console.error('radar-cf cron audit failed:', e instanceof Error ? e.message : String(e)));
        }
        // CF-7: strategy forgetting — active strategies unused for
        // 90 days go stale and stop influencing priorities until
        // revalidated (design §4.6 pkt 4). Best-effort, like the rest
        // of the cron path.
        // CF-9: morning briefs created by the night run go out on
        // this trigger once Warsaw passes 07:00 (the dispatcher
        // itself enforces the hour and the push_unconfigured state).
        const briefs = await dispatchMorningBriefs(env).catch((e: unknown) => {
          console.error('core morning brief dispatch failed:', e instanceof Error ? e.message : String(e));
          return null;
        });
        if (briefs && (briefs.sent > 0 || briefs.unconfigured > 0)) {
          console.log(`core morning briefs: sent=${briefs.sent} unconfigured=${briefs.unconfigured}`);
        }
        const stale = await sweepStaleStrategies(env.DB).catch((e: unknown) => {
          console.error('radar-cf cron strategy sweep failed:', e instanceof Error ? e.message : String(e));
          return 0;
        });
        if (stale > 0) {
          await appendAudit(env.DB, {
            actorType: 'system',
            action: 'cron.strategy_sweep',
            entityType: 'cron',
            entityId: 'learning',
            metadata: { stale },
          }).catch(() => undefined);
        }
        // CF-18 LEARN: the hourly learning cycle (owner directive:
        // CORE learns continuously). The watermark in learn_cycles
        // makes this hourly per organization even though the cron
        // fires every 15 minutes; the watch summary from this same
        // tick is passed in so targets are not processed twice.
        const learn = await runLearnCycles(env, summary).catch((e: unknown) => {
          console.error('core learn cycles failed:', e instanceof Error ? e.message : String(e));
          return null;
        });
        if (learn && learn.completed > 0) {
          console.log(`core learn cycles: organizations=${learn.organizations} completed=${learn.completed}`);
        }
        // 0.75.0 DZIENNY CYKL UCZENIA: rozliczenie dobowe
        // prognoz/scenariuszy z wyników zapisanych w danych,
        // harvest zweryfikowanych rekordów do korpusu i raport
        // dobowy (src/daily-learning.ts). Znak wodny per doba
        // warszawska + start nie wcześniej niż 03:00 Warszawa —
        // ticki */15 poza tym są tanimi no-opami. Cykl nie woła
        // modeli: rozliczenie jest deterministyczne. Best-effort
        // jak reszta ścieżki crona.
        const daily = await runDailyLearningCycles(env).catch((e: unknown) => {
          console.error('core daily learning cycles failed:', e instanceof Error ? e.message : String(e));
          return null;
        });
        if (daily && daily.completed > 0) {
          console.log(`core daily learning: organizations=${daily.organizations} completed=${daily.completed} skipped=${daily.skipped}`);
        }
        // CF-24: strategy housekeeping on the same tick — wake
        // missions whose plan deferred them to an off-peak start
        // that has now arrived, and refresh the pool-exhaustion
        // forecasts for organizations with usage today (one open
        // forecast per pool per Warsaw day; yesterday's settle
        // with a Brier score). Best-effort, like the rest of the
        // cron path.
        const woken = await wakeDeferredMissions(env).catch((e: unknown) => {
          console.error('core strategy wake failed:', e instanceof Error ? e.message : String(e));
          return null;
        });
        if (woken && woken.woken > 0) {
          console.log(`core strategy wake: woken=${woken.woken}`);
        }
        const todayUtc = new Date().toISOString().slice(0, 10);
        const { results: activeOrgs } = await env.DB
          .prepare('SELECT DISTINCT organization_id FROM llm_usage_daily WHERE day = ? LIMIT 50')
          .bind(todayUtc)
          .all<{ organization_id: string }>()
          .catch(() => ({ results: [] as { organization_id: string }[] }));
        for (const org of activeOrgs) {
          await refreshPoolForecasts(env.DB, org.organization_id).catch((e: unknown) =>
            console.error('core pool forecast refresh failed:', e instanceof Error ? e.message : String(e)),
          );
        }
        // SILNIK SCENARIUSZY (docs/SCENARIOS.md; audyt P6): na tym
        // samym ticku, dla tych samych aktywnych organizacji —
        // detektor sygnałów (dopasowanie bieżącej sytuacji do
        // otwartych scenariuszy), rozliczenie scenariuszy po
        // horyzoncie bez trafień detektora oraz okresowa
        // generacja klasy lekkiej (własne kapy dzienne w module:
        // maks. 2 przebiegi wołające modele na org/dobę, fakty
        // albo nic). Best-effort jak reszta ścieżki crona;
        // eskalacje wysokiego skutku lądują w audycie przebiegu
        // (pas decyzji w rozmowie to ich powierzchnia).
        for (const org of activeOrgs) {
          const sweep = await runScenarioSweep(env, org.organization_id).catch((e: unknown) => {
            console.error('core scenario sweep failed:', e instanceof Error ? e.message : String(e));
            return null;
          });
          if (sweep && (sweep.signal_hits > 0 || sweep.settled > 0 || sweep.generated > 0 || sweep.escalations > 0)) {
            console.log(
              `core scenarios: org=${org.organization_id} hits=${sweep.signal_hits} escalations=${sweep.escalations} settled=${sweep.settled} generated=${sweep.generated}`,
            );
            await appendAudit(env.DB, {
              actorType: 'system',
              action: 'cron.scenario_sweep',
              entityType: 'cron',
              entityId: 'scenarios',
              metadata: { organization_id: org.organization_id, ...sweep },
            }).catch(() => undefined);
          }
        }
        // CF-27 FAILSAFE WATCHDOG: recompute every organization's
        // brain mode and record transitions (whoever observes a
        // change first writes it — the watchdog guarantees the
        // record even when nobody calls the status endpoint), and
        // raise one audit alert per episode for circuits stuck
        // open. Recovery itself is probe-driven by real traffic;
        // the watchdog never silently repairs. Best-effort, like
        // the rest of the cron path.
        const watchdog = await runFailsafeWatchdog(env.DB, chatProviderStatus(env), CHAT_CHAIN).catch((e: unknown) => {
          console.error('core failsafe watchdog failed:', e instanceof Error ? e.message : String(e));
          return null;
        });
        if (watchdog && (watchdog.transitions > 0 || watchdog.stuck_alerts > 0)) {
          console.log(
            `core failsafe watchdog: orgs=${watchdog.organizations} transitions=${watchdog.transitions} stuck_alerts=${watchdog.stuck_alerts}`,
          );
        }
        // CF-20: DREAMS on the single cron. The account's Free-plan
        // Cron Trigger limit leaves CORE only the */15 trigger (the
        // dedicated DREAMS_CRON trigger does not fit), so the night
        // cycle rides this branch: inside the Warsaw 01:00-05:00
        // window the */15 tick also attempts the night run.
        // runDreamsNight is idempotent per (organization, Warsaw
        // run_date) and refuses outside the window itself, so the
        // extra ticks are cheap no-ops after the first one lands.
        // Best-effort by construction: a failure here is logged and
        // never breaks the WATCH branch above.
        const now = new Date();
        if (isDreamWindow(now)) {
          const dreams = await runDreamsNight(env).catch((e: unknown) => {
            console.error('core dreams night (single-cron) failed:', e instanceof Error ? e.message : String(e));
            return null;
          });
          if (dreams) {
            console.log(
              `core dreams (single-cron, warsaw hour=${warsawClock(now).hour}): status=${dreams.status} orgs=${dreams.organizations}`,
            );
          }
        }
      })(),
    );
  },
};
