import { canonicalJson, extractHtml, parseFeed, sha256Hex, stringifySorted } from './util.js';
import { fetchSourceRead, systemEgressContext, type EgressContext } from './egress.js';
import type { PushQueueMessage } from './pushqueue.js';

/**
 * Providers for the Cloudflare edition, ported from @radar/providers
 * (Stage 5) to Workers fetch + WebCrypto. Same endpoints, same response
 * shaping, same content serialization as the main stack's WATCH path, so
 * a snapshot taken here diffs identically to one taken by the PG worker.
 */

export interface Env {
  DB: D1Database;
  // CF-2: per-API-key rate-limit counter (SQLite-backed Durable Object,
  // src/ratelimit.ts) and the missions Workflow binding (src/workflow.ts).
  // Both are optional in the type so unit-style callers (tests importing
  // engine functions with a hand-built env) keep working; production
  // wrangler.toml always binds both, and auth.ts names its fallback when
  // the DO binding is absent instead of silently degrading.
  RATE_LIMITER?: DurableObjectNamespace;
  MISSIONS_WORKFLOW?: Workflow;
  /** CF-35: sygnalizacja połączeń WebRTC bazy numerów AXUI
   * (src/do/CallSignalingDO.ts) — jeden globalny obiekt trwały
   * (obecność urządzeń + pokoje połączeń). Optional jak pozostałe
   * bindingi: brak = trasy połączeń odpowiadają uczciwie
   * signaling_unconfigured, rejestr numerów działa bez zmian. */
  CALL_SIGNALING?: DurableObjectNamespace;
  /** CF-35: serwery STUN dla WebRTC (lista po przecinku). Default
   * w kodzie: darmowe STUN Google i Cloudflare. */
  WEBRTC_STUN_URLS?: string;
  /** CF-35: opcjonalny TURN (sekrety): własny coturn właściciela
   * albo Cloudflare Realtime TURN. Brak = połączenia tylko przez
   * STUN (trudne sieci NAT mogą nie zestawić mediów). */
  TURN_URL?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
  /** CF-35b: klucz konta usługi Admin SDK projektu Firebase
   * axui-core (JSON) — bramą aktywacji weryfikacji SMS numeru
   * (src/phone-sms.ts). Bez sekretu ścieżka SMS jest niedostępna
   * (fail-closed); weryfikacja lekka działa niezależnie. */
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  // CF-6: Web Push fan-out queue (producer binding; the consumer side
  // is the queue() handler in src/index.ts delegating to
  // src/pushqueue.ts). Optional in the type for the same reason as the
  // bindings above: production wrangler.toml always binds it, and when
  // it is absent the fan-out falls back to the CF-3 synchronous sender
  // — a named fallback (fanout_mode: 'sync_fallback' in the push
  // config response and the push.fanout audit entry), never a silent
  // degradation.
  PUSH_QUEUE?: Queue<PushQueueMessage>;
  // CF-7: the Workers AI binding (src/models.ts). Optional in the
  // type: Miniflare has no Workers AI, so tests substitute a fake
  // adapter behind CF_TEST_MODE and the production adapter reports
  // unverified_live until a real post-deploy call is observed.
  AI?: { run(model: string, inputs: Record<string, unknown>): Promise<unknown> };
  /** CF-7 test mode: '1' swaps the model adapters for deterministic
   * fakes implementing the same interface (tests only — production
   * never sets it; model_calls rows record the fake's provider/model
   * exactly like a real call would). */
  CF_TEST_MODE?: string;
  /** CF-7: Meta Model API key (secret). Absent = the meta-muse track
   * is unconfigured (owner decision 2026-12-14: key later). */
  META_MODEL_API_KEY?: string;
  /** CF-7: paid-track budget in USD for meta-muse. Default '0' —
   * every paid call is blocked_policy until the owner raises it. */
  META_MUSE_BUDGET_USD?: string;
  /** CF-7: daily Workers AI neuron pool (Free plan: 10,000/day per
   * account), split per pyramid tier 50/30/15/5 in src/models.ts. */
  WORKERS_AI_NEURONS_DAILY_LIMIT?: string;
  /** Daily Cloudflare Queues operation budget enforced in D1
   * (queue_budget_days). The Free plan allows 10,000 operations/day
   * per account; the default enforced limit is 9,000 — a 1,000-op
   * (10%) margin kept for queue retries (each redelivery costs extra
   * read operations the producer cannot reserve in advance) and any
   * other queue traffic on the account. One delivered message is
   * accounted as 3 operations (write + read + delete). */
  PUSH_QUEUE_OPS_DAILY_LIMIT?: string;
  /** Daily Workflow step budget (Free plan default: 3000 steps/day per
   * account). Configurable because the plan limit is an account fact,
   * not a code constant worth recompiling for. */
  WORKFLOW_STEPS_DAILY_LIMIT?: string;
  /** CF-12: global daily D1 rows-written budget enforced by the
   * governor (src/governor.ts). The Free plan allows 100,000 rows
   * written/day per account; the default enforced limit is 90,000
   * (a 10% margin, same convention as the queue budget). */
  D1_WRITES_DAILY_LIMIT?: string;
  /** CF-12: retention window in days for the DREAMS retention
   * section (watch snapshots, ended-session transcripts, verified
   * audit prefixes). Default 90; the owner's period decision is a
   * configuration value, not a code constant. */
  RETENTION_DAYS?: string;
  /** CF-15: Zadarma telephony API credentials (secrets — set with
   * `wrangler secret put`, never committed). Absent = telephony
   * number provisioning honestly 'unconfigured': the registry and
   * settings work, no order can execute. ZADARMA_BASE_URL overrides
   * the API host only for tests (the egress destination stays the
   * fixed 'zadarma' rule, resolved from this base). */
  ZADARMA_API_KEY?: string;
  ZADARMA_API_SECRET?: string;
  ZADARMA_BASE_URL?: string;
  /** CF-14 stage 1 closure: the Zadarma webhook's sender-IP
   * allowlist (a SECOND layer next to the HMAC signature, never
   * a replacement). Comma-separated CIDRs. Unset = the provider's
   * documented notification range 185.45.152.40/30. The literal
   * 'off' disables the layer (the signature still gates alone);
   * any other value replaces the default list wholesale. */
  ZADARMA_WEBHOOK_IP_ALLOWLIST?: string;
  // CF-20: Stripe payments (secret key + webhook secret are Worker
  // secrets; price ids are deploy-time vars — never in the repo when
  // they identify a live account) and the declared admin identity.
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_AGENT?: string;
  STRIPE_PRICE_PACK?: string;
  STRIPE_PRICE_TEST?: string;
  STRIPE_PRICE_TEST_TOPUP?: string;
  /** CF-29: cena LENS PRO (produkt prod_VrMydJG2zdQ46G) — zakup
   * aplikacji ekosystemu przez checkout CORE, rodzaj 'lens'. */
  STRIPE_PRICE_LENS?: string;
  /** CF-30: cena PEŁNEJ rejestracji konta (produkt
   * prod_VrNUOoHuT6XKp3, cena price_1UpejbQymJpBfC1EVVYe76BZ —
   * 15 zł jednorazowo) — rodzaj zakupu 'pelna_rejestracja';
   * webhook aktywuje konto wstępne w pełne (adres @axui.pl +
   * epicki profil + ekosystem). */
  STRIPE_PRICE_REJESTRACJA?: string;
  STRIPE_BASE_URL?: string;
  ADMIN_EMAIL?: string;
  /** POCZTA-AXUI (2026-12-18): domena pocztowa tożsamości ekosystemu
   * (src/mail-identity.ts). Brak = domyślnie 'axui.pl' (decyzja
   * właściciela 2026-12-17). Zmienna istnieje po to, żeby zmiana
   * domeny tożsamości była konfiguracją, nie przebudową kodu. */
  MAIL_DOMAIN?: string;
  /** CF-21: GUS BIR (REGON) registry for the ecosystem registration
   * auto-fill (pattern ported from SALDO). GUS_BIR_KEY is a SECRET
   * (`wrangler secret put GUS_BIR_KEY`) — the production key is free
   * on request to regon_bir@stat.gov.pl. Absent = the lookup honestly
   * reports gus_unconfigured and the form falls back to manual entry.
   * GUS_BIR_ENV='test' selects the public GUS test environment (2014
   * snapshot, public test key from the BIR instruction) — never set
   * in production. GUS_BIR_URL overrides the service address (tests).
   * VAT_WHITELIST_BASE_URL overrides the MF white-list API base
   * (default https://wl-api.mf.gov.pl/api; the white list needs no
   * key). */
  GUS_BIR_KEY?: string;
  GUS_BIR_ENV?: string;
  GUS_BIR_URL?: string;
  VAT_WHITELIST_BASE_URL?: string;
  /** CF-22: AppLink — the ecosystem handoff (src/applink.ts,
   * docs/ECOSYSTEM_IDENTITY.md §7a). APPLINK_SECRET is a SECRET
   * (`wrangler secret put APPLINK_SECRET`) shared by CORE, SALDO
   * and HALO — the same value in each app's own secret store;
   * absent = every AppLink surface honestly reports
   * applink_unconfigured. The APPLINK_*_URL vars are the public
   * base addresses of the family apps (CORE defaults to the
   * request origin, HALO to its production Worker; SALDO has no
   * default until its production address exists). */
  APPLINK_SECRET?: string;
  APPLINK_CORE_URL?: string;
  APPLINK_SALDO_URL?: string;
  APPLINK_HALO_URL?: string;
  ALLOW_PRIVATE_TARGETS?: string;
  APP_VERSION?: string;
  // CF-3 Web Push (VAPID, RFC 8292 — see src/push.ts). The public key
  // is the base64url uncompressed P-256 point (the JWT `k=` value);
  // when absent it is derived from the JWK's x/y. The private key is
  // the full JWK ({kty:'EC', crv:'P-256', x, y, d}) as a JSON string —
  // a SECRET: set it with `wrangler secret put`, never as a committed
  // var. VAPID_SUBJECT is the JWT `sub` claim (mailto: or https:).
  // No valid JWK = push honestly unconfigured (monolith parity).
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY_JWK?: string;
  VAPID_SUBJECT?: string;
  // Optional provider base-URL overrides (same convention as the main
  // stack's ProviderEnv.baseUrls) — used by Miniflare tests to point a
  // provider at a local fixture server.
  KRS_BASE_URL?: string;
  ELI_BASE_URL?: string;
  BZP_BASE_URL?: string;
  GDELT_BASE_URL?: string;
  NBP_BASE_URL?: string;
  HN_BASE_URL?: string;
  // CF-4 watch adapters (Sejm proceedings/votings, dane.gov.pl, GitHub).
  SEJM_BASE_URL?: string;
  DANE_GOV_PL_BASE_URL?: string;
  /** Katalogi wzorów dokumentów ekosystemu (widok dokumentów
   * w CORE, src/documents.ts) — nadpisania baz LEGAL i SALDO. */
  LEGAL_TEMPLATES_BASE_URL?: string;
  SALDO_TEMPLATES_BASE_URL?: string;
  GITHUB_BASE_URL?: string;
  /** Optional GitHub token (SECRET — `wrangler secret put GITHUB_TOKEN`).
   * Without it GitHub allows 60 core requests/hour per egress IP; with
   * it 5,000/hour per token (GitHub REST docs, live-verified
   * 2026-12-14 via /rate_limit). The local hourly budget guard below
   * applies either way. */
  GITHUB_TOKEN?: string;
  /** Local GitHub hourly budget enforced in D1 before any request is
   * spent (provider_budget_hours). Default: 50/hour unauthenticated
   * (a safety margin under GitHub's 60/hour/IP — Workers egress IPs
   * are shared with other tenants, so the upstream bucket is never
   * exclusively ours) and 4,500/hour with a token. */
  GITHUB_HOURLY_BUDGET?: string;
  // CF-5 watch adapters (Wikidata, Wikipedia, EUR-Lex CELLAR SPARQL).
  WIKIDATA_BASE_URL?: string;
  /** Wikipedia Action API URL template; `{lang}` is replaced with the
   * target's language code. Default 'https://{lang}.wikipedia.org/w/api.php'. */
  WIKIPEDIA_API_URL?: string;
  EURLEX_BASE_URL?: string;
  /** Adapter timeout for the EUR-Lex SPARQL endpoint, ms. Default
   * 20,000, clamped to [1,000, 30,000]: the endpoint's slow query
   * classes take 50+ s (live evidence in the CF-5 docs), far beyond
   * what a cron check may wait — a timeout is an honest error, never
   * a hung cron invocation. */
  EURLEX_TIMEOUT_MS?: string;
  /** CF-8c: HMAC key (SECRET) for person-deletion tombstones
   * (src/people.ts). Without it a documented development fallback is
   * used — production must set it so tombstones cannot be forged or
   * correlated across deployments. */
  PEOPLE_HMAC_KEY?: string;
  // CF-11 CORE (the talking-assistant layer, src/core*.ts): the
  // CoreBrainDO session object and the core-events queue. Optional in
  // the type for the same reason as the other bindings: production
  // wrangler.toml binds both, and src/core.ts names its fallbacks
  // (D1 session state, inline summary processing) when they are
  // absent instead of silently degrading.
  CORE_BRAIN?: DurableObjectNamespace;
  CORE_EVENTS_QUEUE?: Queue<import('./core.js').CoreEventMessage>;
  /** CF-11 chat providers (SECRETS — `wrangler secret put`). Absent =
   * that provider is `unconfigured` and the CORE router fails over
   * to the next one; no key is ever a committed var. */
  GROQ_API_KEY?: string;
  MISTRAL_API_KEY?: string;
  /** Second Mistral account key (owner runs two accounts): the
   * router retries a failed Mistral step once on this account
   * before failing over — see HttpChatAdapter in core-models.ts. */
  MISTRAL_API_KEY_2?: string;
  /** OpenRouter (owner decision 2026-12-15): FREE endpoints only,
   * Meta Muse Ember, LAST in the chat chain — a last resort when
   * every other provider failed or is unconfigured. */
  OPENROUTER_API_KEY?: string;
  /** Alibaba Model Studio / DashScope (przyrost Qwen 2026-12-21;
   * korekta 0.47.0, 2026-12-22): klucz API konta Alibaba Cloud
   * International (region Singapur; na produkcji ustawiona jest
   * też domena workspace DASHSCOPE_BASE_URL). Sekret zasila
   * wpisy kolektywu providera 'qwen' (src/model-collective.ts) —
   * od 0.47.0 WYŁĄCZNIE zweryfikowane darmowe wpisy rezerwowe
   * (embedding, Wan, qwen-audio, fun-asr): slot czatu DashScope
   * został zdjęty z łańcucha, bo modele czatu Qwen nie mają
   * zweryfikowanej puli Free Quota. Klucze DashScope są
   * regionalne: klucz singapurski działa wyłącznie na
   * endpoincie singapurskim. Bez sekretu wpisy raportują się
   * unconfigured. */
  DASHSCOPE_API_KEY?: string;
  /** NVIDIA NIM free endpoints (owner decision 2026-12-15).
   * TRIAL TERMS: NVIDIA's free hosted endpoints are licensed for
   * internal testing and evaluation only, never production, and
   * NVIDIA may collect prompts to improve its models — this
   * provider is for the development/evaluation phase and must be
   * disabled (or replaced by an AI Enterprise licence) before
   * CORE serves end users commercially. */
  NVIDIA_API_KEY?: string;
  /** NVIDIA speech overrides (owner increment 2026-12-15): NVCF
   * function ids rotate on NVIDIA's side; the base URLs repoint
   * the speech destinations wholesale (also how tests reach the
   * fixture). TTS language/voice default to pl-PL / model default. */
  NVIDIA_STT_FUNCTION_ID?: string;
  NVIDIA_TTS_FUNCTION_ID?: string;
  NVIDIA_STT_BASE_URL?: string;
  NVIDIA_TTS_BASE_URL?: string;
  NVIDIA_TTS_LANGUAGE?: string;
  NVIDIA_TTS_VOICE?: string;
  /** Per-request character cap of the selected TTS function
   * (Magpie 2000; Chatterbox — the Polish-speaking model — 500). */
  NVIDIA_TTS_MAX_CHARS?: string;
  /** Google (owner re-admitted it on 2026-12-15): GEMINI_API_KEY
   * is the free AI Studio key for the chat provider;
   * GOOGLE_CLOUD_API_KEY serves Cloud Speech-to-Text and
   * Text-to-Speech (Polish pl-PL) — one GCP key, both APIs. */
  GEMINI_API_KEY?: string;
  GEMINI_BASE_URL?: string;
  /** Hugging Face (przyrost HF 2026-12-18): token konta
   * właściciela WYŁĄCZNIE dla kanału biblioteki modeli kolektywu
   * (wpisy providera 'huggingface' w src/model-collective.ts):
   * pobieranie wag z Huba i ewentualne zapytania katalogowe.
   * HF NIE jest trasą wykonawczą dla danych klientów — od
   * 2026-11-16 routing Inference Providers idzie przez partnerów
   * OpenRouter o niejednolitej polityce danych, a konto Free ma
   * 0 $ kredytów inference (HTTP 402), więc rejestr trzyma wpisy
   * HF jako rezerwę biblioteczną, nigdy jako aktywną trasę. */
  HF_TOKEN?: string;
  GOOGLE_CLOUD_API_KEY?: string;
  GOOGLE_STT_BASE_URL?: string;
  GOOGLE_TTS_BASE_URL?: string;
  /** Optional override of CORE's server voice. Default (owner
   * decisions 2026-12-15 + 2026-12-18, ECOSYSTEM_IDENTITY.md §8):
   * the Polish MALE Chirp 3: HD voice pl-PL-Chirp3-HD-Charon —
   * CORE speaks male; HALO is the female secretary voice. A
   * Chirp 3: HD primary automatically falls back to the matching
   * Wavenet voice (G male / F female) when refused. */
  GOOGLE_TTS_VOICE?: string;
  /** Optional override of the HALO persona voice (female
   * secretary, synthesized through CORE speech). Default:
   * pl-PL-Chirp3-HD-Kore, Wavenet-F as its automatic fallback. */
  GOOGLE_TTS_VOICE_HALO?: string;
  GOOGLE_TTS_LANGUAGE?: string;
  /** CF-11 operator base-URL overrides for the chat destinations
   * (same convention as the watch providers): they pin the egress
   * destination to the override's own origin. Used by tests to point
   * Groq/Mistral at a local fixture server. */
  GROQ_BASE_URL?: string;
  MISTRAL_BASE_URL?: string;
  OPENROUTER_BASE_URL?: string;
  /** DashScope compatible-mode ROOT override (przyrost Qwen
   * 2026-12-21): the value replaces the whole
   * 'https://dashscope-intl.aliyuncs.com/compatible-mode' prefix —
   * the gateway appends '/v1/chat/completions' itself, exactly
   * like the Groq override carries no '/openai/v1' suffix. A
   * workspace-dedicated Model Studio domain
   * ({workspace}.ap-southeast-1.maas.aliyuncs.com/compatible-mode)
   * also fits this shape. Used by tests for the fixture. */
  DASHSCOPE_BASE_URL?: string;
  NVIDIA_BASE_URL?: string;
  /** CF-11 per-provider chat timeout in ms, clamped [1000, 60000],
   * default 20000. */
  CORE_PROVIDER_TIMEOUT_MS?: string;
}

export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
    /** ISO instant before which retrying is pointless (budget window
     * reset / upstream rate-limit reset), when known. */
    public retryAt?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** CF-11: a chat-provider failure the CORE router may fail over on.
 * HTTP status is preserved so the router can apply the owner's
 * rule: 429 / 5xx / timeout / unconfigured fail over; our own
 * payload refusals (egress_payload_denied) do not — they are not
 * the provider's fault and the next provider would refuse them too.
 * Defined here (next to ProviderError) rather than in egress.ts:
 * egress and providers already import each other, and a top-level
 * `extends` across that cycle would evaluate before ProviderError
 * exists. */
export class ChatProviderError extends ProviderError {
  constructor(
    code: string,
    message: string,
    public readonly httpStatus: number | null = null,
    public readonly failover: boolean = true,
  ) {
    super(code, message);
    this.name = 'ChatProviderError';
  }
}

function base(override: string | undefined, fallback: string): string {
  return (override ?? fallback).replace(/\/$/, '');
}

// ------------------------------------------------------------ SSRF guard
/**
 * SSRF rules for user-supplied watch URLs on Workers.
 *
 * DIFFERENCE vs the main stack (named, not hidden): Node's guard resolves
 * DNS BEFORE the request and rejects any hostname resolving to a private
 * address. Workers exposes NO DNS resolution API to the Worker, so this
 * guard can only enforce URL-level rules:
 *  - http/https only;
 *  - literal private/loopback/link-local IPs rejected (v4 + v6);
 *  - localhost / *.local / *.internal hostnames rejected;
 *  - credentials-in-URL rejected; non-default ports rejected.
 * Residual risk: a public hostname whose DNS points at a private address
 * (rebinding) cannot be detected from inside a Worker. Mitigations that
 * DO apply on the platform: Workers fetch refuses fetches addressed
 * directly at an IP belonging to Cloudflare and errors on unreachable
 * internal hosts (docs: known-issues, error 1021/1024) — but Cloudflare
 * does not publish a guarantee that RFC-1918 destinations are blocked,
 * so this guard must not be described as equivalent to the Node one.
 * ALLOW_PRIVATE_TARGETS=true exists ONLY for local Miniflare tests with
 * fixture servers and must never be set in production.
 */
function isPrivateIpv4(a: number, b: number): boolean {
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateIpLiteral(host: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return isPrivateIpv4(Number(v4[1]), Number(v4[2]));
  const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === '::1' || lower === '::') return true;
  // IPv4-mapped IPv6. The WHATWG URL parser normalizes the dotted
  // spelling away — new URL('http://[::ffff:127.0.0.1]/').hostname is
  // '[::ffff:7f00:1]' — so the mapped tail arrives either dotted
  // (when this function is called on a raw string) or as two hex
  // hextets. Decode BOTH spellings and judge the embedded IPv4
  // address; the pre-audit code only handled the dotted form, which
  // let [::ffff:7f00:1] (= 127.0.0.1) and [::ffff:a00:1] (= 10.0.0.1)
  // straight through the guard (CF audit, area 5).
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice('::ffff:'.length);
    if (tail.includes('.')) return isPrivateIpLiteral(tail);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      // Embedded IPv4 = hi.hi lo.lo byte order; every private-range
      // rule above is decided by the first two octets.
      const hi = parseInt(hex[1]!, 16);
      return isPrivateIpv4(hi >> 8, hi & 0xff);
    }
    return true; // unparseable mapped form — fail closed
  }
  // Link-local fe80::/10 and ULA fc00::/7, judged on the first hextet
  // numerically (a string prefix would both miss fe90::/febf:: and
  // false-positive public hextets like 0x0fc1).
  const firstHextet = /^[0-9a-f]{1,4}/.exec(lower)?.[0];
  if (firstHextet && !lower.startsWith('::')) {
    const h = parseInt(firstHextet, 16);
    if (h >= 0xfe80 && h <= 0xfebf) return true;
    if (h >= 0xfc00 && h <= 0xfdff) return true;
  }
  return false;
}

export function assertPublicUrl(rawUrl: string, env: Env): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ProviderError('invalid_url', `Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProviderError('blocked_scheme', `Blocked URL scheme: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new ProviderError('blocked_credentials', 'URLs with embedded credentials are not allowed');
  }
  const host = url.hostname.toLowerCase();
  const allowPrivate = env.ALLOW_PRIVATE_TARGETS === 'true';
  if (!allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new ProviderError('blocked_host', `Blocked internal hostname: ${host}`);
    }
    if (isPrivateIpLiteral(host)) {
      throw new ProviderError('blocked_private_ip', `Blocked private/reserved IP: ${host}`);
    }
    if (url.port && url.port !== (url.protocol === 'https:' ? '443' : '80')) {
      throw new ProviderError('blocked_port', `Blocked non-default port: ${url.port}`);
    }
  }
  return url;
}

// ------------------------------------------------------------ safe fetch
/**
 * CF-8a: safeFetch is now a thin delegation to the ONE egress
 * gateway (src/egress.ts, fetchSourceRead) — this module no longer
 * calls fetch() itself. The signature is kept for the adapters and
 * the test suite: `skipSsrf` selects the gateway's 'operator-base'
 * destination (operator-configured first URL, fully guarded
 * redirect hops); adapters pass an explicit destinationId from the
 * registry instead. SSRF rules live in assertPublicUrl above and in
 * the gateway's per-hop validation.
 */
export interface SafeFetchResult {
  status: number;
  text: string;
  finalUrl: string;
  latencyMs: number;
  /** Response headers, lower-cased keys (rate-limit evidence, CF-4). */
  headers: Record<string, string>;
}

export async function safeFetch(
  rawUrl: string,
  env: Env,
  opts: { timeoutMs?: number; skipSsrf?: boolean; headers?: Record<string, string>; destinationId?: string; ctx?: EgressContext } = {},
): Promise<SafeFetchResult> {
  const destinationId = opts.destinationId ?? (opts.skipSsrf ? 'operator-base' : 'web-page');
  return fetchSourceRead(env, opts.ctx ?? systemEgressContext('source_read'), {
    destinationId,
    url: rawUrl,
    timeoutMs: opts.timeoutMs,
    headers: opts.headers,
  });
}

/** Retry instant from rate-limit headers: GitHub's x-ratelimit-reset
 * (epoch seconds) or a standard Retry-After (seconds or HTTP date). */
export function retryAtFromHeaders(headers: Record<string, string>): string | undefined {
  const reset = Number(headers['x-ratelimit-reset']);
  if (Number.isFinite(reset) && reset > 0) return new Date(reset * 1000).toISOString();
  const retryAfter = headers['retry-after'];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1000).toISOString();
    const parsed = new Date(retryAfter);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return undefined;
}

async function jsonRequest(
  url: string,
  env: Env,
  opts: { timeoutMs?: number; headers?: Record<string, string>; destinationId: string },
): Promise<{ json: unknown; latencyMs: number; headers: Record<string, string> }> {
  const res = await safeFetch(url, env, { timeoutMs: opts.timeoutMs, headers: opts.headers, destinationId: opts.destinationId });
  const host = new URL(url).hostname;
  if (res.status < 200 || res.status >= 300) {
    // Upstream JSON error message when there is one (GitHub/dane.gov.pl
    // both send one); never echo a raw HTML error page into last_error.
    let detail = '';
    try {
      const parsed = JSON.parse(res.text) as Record<string, unknown>;
      if (typeof parsed['message'] === 'string') detail = `: ${parsed['message'].slice(0, 200)}`;
    } catch {
      /* non-JSON error body — status alone is the evidence */
    }
    if (res.status === 404) throw new ProviderError('not_found', `HTTP 404 from ${host}${detail}`);
    // CF-7: HTTP 409 Conflict from an upstream write-ish endpoint is
    // an AMBIGUOUS outcome — the action may or may not have been
    // applied. It is classified separately so the mission engine can
    // park the step in needs_reconciliation instead of retrying
    // blindly (PCAFE pattern, design §4.6 pkt 3).
    if (res.status === 409) {
      throw new ProviderError('ambiguous_result', `HTTP 409 from ${host} — ambiguous_result: the upstream outcome is unknown and must be reconciled by a human${detail}`);
    }
    // GitHub signals primary-rate-limit exhaustion as 403 with
    // x-ratelimit-remaining: 0 (429 is the secondary-limit shape);
    // both are rate limiting, not generic HTTP errors.
    if (res.status === 429 || (res.status === 403 && res.headers['x-ratelimit-remaining'] === '0')) {
      const retryAt = retryAtFromHeaders(res.headers);
      throw new ProviderError(
        'rate_limited',
        `HTTP ${res.status} from ${host} — upstream rate limit exhausted${retryAt ? `, resets ${retryAt}` : ''}${detail}`,
        retryAt,
      );
    }
    throw new ProviderError('http_error', `HTTP ${res.status} from ${host}${detail}`);
  }
  try {
    return { json: JSON.parse(res.text), latencyMs: res.latencyMs, headers: res.headers };
  } catch {
    throw new ProviderError('bad_json', `Response from ${host} is not JSON`);
  }
}

// ------------------------------------------------------------ health
export async function recordHealth(
  db: D1Database,
  sourceId: string,
  ok: boolean,
  latencyMs: number | null,
  error: string | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE sources SET last_checked_at = ?, last_status = ?, last_latency_ms = ?, last_error = ?
        WHERE id = ?`,
    )
    .bind(new Date().toISOString(), ok ? 'connected' : 'error', latencyMs, error?.slice(0, 500) ?? null, sourceId)
    .run();
}

/** Run a provider call and record health evidence either way. */
export async function withHealth<T>(db: D1Database, sourceId: string, call: () => Promise<{ value: T; latencyMs: number }>): Promise<T> {
  try {
    const { value, latencyMs } = await call();
    await recordHealth(db, sourceId, true, latencyMs, null);
    return value;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await recordHealth(db, sourceId, false, null, message);
    throw e;
  }
}

// ------------------------------------------------------------ providers
export interface WatchContent {
  content: string;
  summary: Record<string, unknown>;
  sourceId: string;
}

export async function fetchWebPage(env: Env, targetRef: string): Promise<WatchContent> {
  const res = await safeFetch(targetRef, env, { destinationId: 'web-page' });
  if (res.status < 200 || res.status >= 300) throw new ProviderError('http_error', `HTTP ${res.status} from ${new URL(targetRef).hostname}`);
  const page = extractHtml(res.text);
  return {
    content: `${page.title ?? ''}\n${page.text}`,
    summary: { title: page.title, url: res.finalUrl },
    sourceId: 'web-fetch',
  };
}

export async function fetchRss(env: Env, targetRef: string): Promise<WatchContent> {
  const res = await safeFetch(targetRef, env, { destinationId: 'rss-feed' });
  if (res.status < 200 || res.status >= 300) throw new ProviderError('http_error', `HTTP ${res.status} from ${new URL(targetRef).hostname}`);
  const items = parseFeed(res.text);
  const content = items.map((i) => `${i.guid ?? i.link} | ${i.title}`).join('\n');
  return {
    content,
    summary: { items: items.length, latest: items.slice(0, 5).map((i) => i.title) },
    sourceId: 'rss',
  };
}

export function parseKrsExtract(json: unknown): Record<string, unknown> {
  const root = json as { odpis?: { naglowekA?: Record<string, unknown>; dane?: { dzial1?: Record<string, unknown> } } };
  const podmiot = (root.odpis?.dane?.dzial1?.['danePodmiotu'] ?? {}) as Record<string, unknown>;
  const identyfikatory = (podmiot['identyfikatory'] ?? {}) as Record<string, unknown>;
  const siedziba = (root.odpis?.dane?.dzial1?.['siedzibaIAdres'] ?? {}) as Record<string, unknown>;
  const adres = (siedziba['adres'] ?? {}) as Record<string, unknown>;
  const adresText = [adres['ulica'], adres['nrDomu'], adres['kodPocztowy'], adres['miejscowosc']]
    .filter((v) => typeof v === 'string' && v)
    .join(' ')
    .trim();
  const naglowek = root.odpis?.naglowekA ?? {};
  const nazwa = typeof podmiot['nazwa'] === 'string' ? (podmiot['nazwa'] as string) : null;
  if (!nazwa) throw new ProviderError('not_found', 'KRS extract has no entity name');
  return {
    entity_type: 'company',
    name: nazwa,
    legal_form: typeof podmiot['formaPrawna'] === 'string' ? podmiot['formaPrawna'] : null,
    nip: typeof identyfikatory['nip'] === 'string' ? identyfikatory['nip'] : null,
    regon: typeof identyfikatory['regon'] === 'string' ? identyfikatory['regon'] : null,
    address: adresText || null,
    registry_status: 'registered',
    registered_at: typeof naglowek['dataRejestracjiWKRS'] === 'string' ? naglowek['dataRejestracjiWKRS'] : null,
  };
}

export async function fetchKrs(env: Env, krsNumber: string): Promise<WatchContent> {
  const digits = krsNumber.replace(/\D/g, '');
  if (digits.length !== 10) throw new ProviderError('unsupported_query', 'KRS lookup requires a 10-digit KRS number');
  const url = `${base(env.KRS_BASE_URL, 'https://api-krs.ms.gov.pl/api/krs')}/OdpisAktualny/${digits}?rejestr=P&format=json`;
  const { json, latencyMs } = await jsonRequest(url, env, { destinationId: 'krs' });
  const structured = { krs: digits, ...parseKrsExtract(json) };
  return { content: stringifySorted(structured), summary: structured, sourceId: 'krs' };
}

export async function fetchEli(env: Env, query: string): Promise<WatchContent & { latencyMs: number }> {
  const url = `${base(env.ELI_BASE_URL, 'https://api.sejm.gov.pl/eli')}/acts/search?title=${encodeURIComponent(query)}&limit=10`;
  const { json, latencyMs } = await jsonRequest(url, env, { destinationId: 'eli' });
  const items = (json as { items?: Record<string, unknown>[] }).items ?? [];
  const structured = items.map((item) => ({
    publisher: String(item['publisher'] ?? 'DU'),
    year: String(item['year'] ?? ''),
    position: String(item['pos'] ?? ''),
    title: String(item['title'] ?? ''),
    status: item['status'] ?? null,
    in_force: item['inForce'] ?? null,
  }));
  const content = structured.map((i) => `${i.publisher}/${i.year}/${i.position} | ${i.title} | ${String(i.status)}`).join('\n');
  return { content, summary: { items: structured.length, latest: structured.slice(0, 5).map((i) => i.title) }, sourceId: 'eli', latencyMs };
}

export async function fetchBzp(env: Env, query: string): Promise<WatchContent & { latencyMs: number }> {
  const to = new Date();
  const from = new Date(to.getTime() - 30 * 24 * 3600 * 1000);
  const params = new URLSearchParams({
    NoticeType: 'ContractNotice',
    PublicationDateFrom: from.toISOString(),
    PublicationDateTo: to.toISOString(),
    PageNumber: '1',
    PageSize: '50',
  });
  const url = `${base(env.BZP_BASE_URL, 'https://ezamowienia.gov.pl/mo-board/api/v1')}/notice?${params}`;
  const { json, latencyMs } = await jsonRequest(url, env, { timeoutMs: 20_000, destinationId: 'bzp' });
  const notices = Array.isArray(json) ? (json as Record<string, unknown>[]) : [];
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t.length >= 3);
  const filtered = notices.filter((n) => {
    if (tokens.length === 0) return true;
    const haystack = `${String(n['orderObject'] ?? '')} ${String(n['organizationName'] ?? '')}`.toLowerCase();
    return tokens.some((t) => haystack.includes(t));
  });
  const content = filtered
    .slice(0, 25)
    .map((n) => `${String(n['noticeNumber'] ?? '')} | ${String(n['orderObject'] ?? '')} | ${String(n['organizationName'] ?? '')}`)
    .join('\n');
  return {
    content,
    summary: { notices: filtered.length, latest: filtered.slice(0, 5).map((n) => String(n['orderObject'] ?? '')) },
    sourceId: 'bzp',
    latencyMs,
  };
}

// ------------------------------------------- whole-network integrations
// Adapters added in CF-1 after live verification from the RADAR VM
// (evidence: docs/CORE_AUTONOMY_AUDIT.md CF-1 section). Each is keyless
// and costs one subrequest per check.

export async function fetchGdelt(env: Env, query: string): Promise<WatchContent & { latencyMs: number }> {
  const url = `${base(env.GDELT_BASE_URL, 'https://api.gdeltproject.org/api/v2/doc')}/doc?query=${encodeURIComponent(query)}&mode=artlist&maxrecords=25&format=json&sort=datedesc`;
  const { json, latencyMs } = await jsonRequest(url, env, { destinationId: 'gdelt' });
  const articles = (json as { articles?: Record<string, unknown>[] }).articles ?? [];
  const content = articles.map((a) => `${String(a['url'] ?? '')} | ${String(a['title'] ?? '')}`).join('\n');
  return { content, summary: { articles: articles.length, latest: articles.slice(0, 5).map((a) => String(a['title'] ?? '')) }, sourceId: 'gdelt', latencyMs };
}

export async function fetchNbp(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const code = targetRef.trim().toUpperCase();
  const url = `${base(env.NBP_BASE_URL, 'https://api.nbp.pl/api')}/exchangerates/tables/A?format=json`;
  const { json, latencyMs } = await jsonRequest(url, env, { destinationId: 'nbp' });
  const table = Array.isArray(json) ? (json[0] as Record<string, unknown>) : null;
  if (!table) throw new ProviderError('bad_response', 'NBP table A response is empty');
  const rates = (table['rates'] as Record<string, unknown>[]) ?? [];
  const picked = code && code !== 'ALL' ? rates.filter((r) => String(r['code']) === code) : rates;
  if (code && code !== 'ALL' && picked.length === 0) throw new ProviderError('not_found', `No NBP rate for currency ${code}`);
  const structured: Record<string, unknown> = {
    table: table['table'] ?? null,
    number: table['no'] ?? null,
    effective_date: table['effectiveDate'] ?? null,
    rates: Object.fromEntries(picked.map((r) => [String(r['code']), r['mid']])),
  };
  return { content: stringifySorted(structured), summary: structured, sourceId: 'nbp', latencyMs };
}

export async function fetchHackerNews(env: Env, _query: string): Promise<WatchContent & { latencyMs: number }> {
  const url = `${base(env.HN_BASE_URL, 'https://hn.algolia.com/api/v1')}/search?tags=front_page&hitsPerPage=30`;
  const { json, latencyMs } = await jsonRequest(url, env, { destinationId: 'hackernews' });
  const hits = (json as { hits?: Record<string, unknown>[] }).hits ?? [];
  const content = hits.map((h) => `${String(h['objectID'] ?? '')} | ${String(h['title'] ?? '')} | ${String(h['points'] ?? 0)}`).join('\n');
  return { content, summary: { stories: hits.length, top: hits.slice(0, 5).map((h) => String(h['title'] ?? '')) }, sourceId: 'hackernews', latencyMs };
}

// ------------------------------------------- CF-4 watch adapters
// Sejm proceedings/votings, dane.gov.pl and GitHub — registry-only
// since CF-1, promoted to watch adapters in CF-4 after live endpoint
// verification from the RADAR VM on 2026-12-14 (evidence in
// docs/CORE_AUTONOMY_AUDIT.md §11, CF-4 subsection). Target grammar:
//
//   sejm:        "10"      term overview — votings index of the term
//                          + the latest proceeding (title/dates/agenda)
//                "10/71"   one proceeding — its agenda + every voting
//                          with yes/no/abstain counts
//   dane-gov-pl: "dataset:123" (or bare "123") — one dataset
//                any other text — catalog search (q, sort=-modified)
//   github:      "owner/repo" — releases + commits + open issues
//                          (3 requests per check)
//                "owner/repo#releases|#commits|#issues|#repo" —
//                          one feed only (1 request per check)
//
// Content lines carry stable identifiers + the fields whose change is
// signal; volatile counters (downloads/views/stars) are excluded so
// they cannot manufacture alerts. Every adapter validates its target
// again here even though watch creation validates too — a row written
// out of band must not become an SSRF/path-injection vector: all path
// segments below are regex-constrained before interpolation.

export const CF4_WATCH_TYPES = ['sejm', 'dane-gov-pl', 'github'] as const;
export const CF5_WATCH_TYPES = ['wikidata', 'wikipedia', 'eur-lex'] as const;

function invalidTarget(message: string): ProviderError {
  return new ProviderError('invalid_target', message);
}

/** Validate + normalize a CF-4 watch target. Returns the canonical
 * target_ref to store, or throws ProviderError('invalid_target'). */
export function validateWatchTarget(type: string, rawTarget: string): string {
  const target = rawTarget.trim();
  switch (type) {
    case 'sejm': {
      const m = /^(\d{1,2})(?:\/(\d{1,4}))?$/.exec(target);
      if (!m || Number(m[1]) < 1 || (m[2] !== undefined && Number(m[2]) < 1)) {
        throw invalidTarget('sejm target_ref must be "<term>" or "<term>/<proceeding>", e.g. "10" or "10/71"');
      }
      return m[2] !== undefined ? `${Number(m[1])}/${Number(m[2])}` : `${Number(m[1])}`;
    }
    case 'dane-gov-pl': {
      const dataset = /^(?:dataset:)?(\d{1,10})$/.exec(target);
      if (dataset) return `dataset:${dataset[1]}`;
      if (target.length < 2 || target.length > 200) {
        throw invalidTarget('dane-gov-pl target_ref must be "dataset:<id>" or a search query of 2-200 characters');
      }
      return target;
    }
    case 'github': {
      // Accept a pasted repo URL as well as owner/repo[#feed].
      const stripped = target.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, '');
      const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})(?:#(releases|commits|issues|repo))?$/.exec(stripped);
      if (!m || m[2] === '.' || m[2] === '..') {
        throw invalidTarget('github target_ref must be "owner/repo" optionally suffixed with #releases, #commits, #issues or #repo');
      }
      return m[3] ? `${m[1]}/${m[2]}#${m[3]}` : `${m[1]}/${m[2]}`;
    }
    case 'wikidata': {
      // "<QID>" or "<QID>#P<id>,P<id>" (property filter). QIDs start
      // at Q1; Q0 does not exist.
      const m = /^Q([1-9]\d{0,9})(?:#((?:P[1-9]\d{0,9})(?:,P[1-9]\d{0,9})*))?$/.exec(target);
      if (!m) {
        throw invalidTarget('wikidata target_ref must be "<QID>" optionally followed by "#P<id>,P<id>", e.g. "Q270" or "Q270#P31,P625"');
      }
      if (m[2] === undefined) return `Q${m[1]}`;
      const props = [...new Set(m[2].split(','))];
      return `Q${m[1]}#${props.join(',')}`;
    }
    case 'wikipedia': {
      // "[lang:]Title" (default lang pl) or "[lang:]Title#content".
      // MediaWiki title rules: no # < > [ ] { } | and no control
      // characters; the first colon segment counts as a language only
      // when it matches the language-code shape, so ordinary titles
      // containing a colon keep working.
      let rest = target;
      let mode = '';
      if (rest.endsWith('#content')) {
        mode = '#content';
        rest = rest.slice(0, -'#content'.length);
      } else if (rest.includes('#')) {
        throw invalidTarget('wikipedia target_ref supports only the "#content" suffix, e.g. "pl:Warszawa#content"');
      }
      let lang = 'pl';
      let title = rest;
      const colon = rest.indexOf(':');
      if (colon > 0) {
        const candidate = rest.slice(0, colon);
        if (/^[a-z]{2,10}(?:-[a-z]{2,8})?$/.test(candidate)) {
          if (rest.slice(colon + 1).trim().length === 0) {
            throw invalidTarget('wikipedia target_ref has a language prefix but no title, e.g. "pl:Warszawa"');
          }
          lang = candidate;
          title = rest.slice(colon + 1);
        }
      }
      title = title.trim();
      if (title.length < 1 || title.length > 300 || /[#<>\[\]{}|\u0000-\u001f\u007f]/.test(title)) {
        throw invalidTarget('wikipedia target_ref must be "[lang:]Title" with a valid MediaWiki title (1-300 chars, no #<>[]{}|)');
      }
      return `${lang}:${title}${mode}`;
    }
    case 'eur-lex': {
      // The target IS a user-supplied SPARQL SELECT template against
      // the CELLAR endpoint. Guardrails (the endpoint is slow and the
      // query runs unattended from cron): read-only SELECT only, no
      // SPARQL Update, no SERVICE federation (the query must stay on
      // this one endpoint), and a mandatory LIMIT <= 1000 so a check
      // can never pull an unbounded result set.
      if (target.length < 10 || target.length > 4000) {
        throw invalidTarget('eur-lex target_ref must be a SPARQL SELECT query of 10-4000 characters');
      }
      if (/\b(INSERT|DELETE|LOAD|CLEAR|DROP|CREATE|COPY|MOVE|ADD|SERVICE)\b/i.test(target)) {
        throw invalidTarget('eur-lex SPARQL must be read-only: SPARQL Update keywords and SERVICE federation are not allowed');
      }
      const stripped = target.replace(/^\s*(PREFIX\s+\S+\s+<[^>]*>\s*|BASE\s+<[^>]*>\s*)+/i, '');
      if (!/^\s*SELECT\b/i.test(stripped)) {
        throw invalidTarget('eur-lex target_ref must be a SPARQL SELECT query (PREFIX/BASE declarations allowed before SELECT)');
      }
      const limitMatch = /\bLIMIT\s+(\d+)\b/i.exec(target);
      if (!limitMatch || Number(limitMatch[1]) < 1 || Number(limitMatch[1]) > 1000) {
        throw invalidTarget('eur-lex SPARQL must contain "LIMIT n" with 1 <= n <= 1000');
      }
      return target;
    }
    default:
      return target;
  }
}

// ------------------------------------------------------------ budget
export interface BudgetReservation {
  ok: boolean;
  used: number;
  limit: number;
  windowStart: string;
  /** Start of the next hourly window — when a refused check may retry. */
  retryAt: string;
}

/**
 * Hard hourly budget guard, account-global by design (the upstream
 * limits it protects — GitHub 60/h per egress IP, 5,000/h per token —
 * are properties of the whole CF edition, not of one organization,
 * exactly like the CF-2 Workflow step budget). The reservation is one
 * conditional UPDATE, so concurrent cron/manual checks cannot both
 * spend the same last request. Refusal is honest: callers turn it
 * into a skipped check with an audit entry, never a silent success.
 * Rows are per (provider, hour); old windows are pruned opportunistically
 * on each reservation so the table stays tiny.
 */
export async function reserveProviderBudget(
  env: Env,
  provider: string,
  cost: number,
  limit: number,
  now: Date = new Date(),
): Promise<BudgetReservation> {
  const windowStartDate = new Date(now);
  windowStartDate.setUTCMinutes(0, 0, 0);
  const windowStart = windowStartDate.toISOString();
  const retryAt = new Date(windowStartDate.getTime() + 3600_000).toISOString();
  const db = env.DB;
  await db
    .prepare('INSERT OR IGNORE INTO provider_budget_hours (provider, window_start, used, updated_at) VALUES (?, ?, 0, ?)')
    .bind(provider, windowStart, now.toISOString())
    .run();
  const updated = await db
    .prepare(
      `UPDATE provider_budget_hours SET used = used + ?, updated_at = ?
        WHERE provider = ? AND window_start = ? AND used + ? <= ? RETURNING used`,
    )
    .bind(cost, now.toISOString(), provider, windowStart, cost, limit)
    .first<{ used: number }>();
  // Prune windows older than 48 h (one indexed delete; keeps D1 write
  // amplification bounded — it only matches rows when they exist).
  await db
    .prepare('DELETE FROM provider_budget_hours WHERE provider = ? AND window_start < ?')
    .bind(provider, new Date(now.getTime() - 48 * 3600_000).toISOString())
    .run()
    .catch(() => undefined);
  if (updated) return { ok: true, used: updated.used, limit, windowStart, retryAt };
  const row = await db
    .prepare('SELECT used FROM provider_budget_hours WHERE provider = ? AND window_start = ?')
    .bind(provider, windowStart)
    .first<{ used: number }>();
  return { ok: false, used: row?.used ?? 0, limit, windowStart, retryAt };
}

export function githubHourlyBudget(env: Env): number {
  const configured = Number(env.GITHUB_HOURLY_BUDGET);
  if (Number.isFinite(configured) && configured >= 1) return Math.floor(configured);
  return env.GITHUB_TOKEN ? 4500 : 50;
}

// ------------------------------------------------------------ Sejm
// Live-verified 2026-12-14: GET /sejm/term (current term 10),
// /sejm/term10/votings -> [{date, proceeding, votingsNum}] (176 rows),
// /sejm/term10/proceedings/71 -> {number, title, dates[], current,
// agenda (HTML)}, /sejm/term10/votings/71 -> 145 votings with
// votingNumber/topic/description/yes/no/abstain/totalVoted/date.
// /proceedings (whole term) is ~862 KB of agenda HTML — deliberately
// NOT fetched: the votings index + latest proceeding carry the same
// change signal for ~10 KB. Rate limit headers: q=60, w=1
// (60 requests/second) — cron checks are sequential, no local guard
// needed; a 429 still surfaces as rate_limited via jsonRequest.
// Unknown term -> 200 []; unknown proceeding -> 404.

interface SejmVotingDay {
  date: string;
  proceeding: number;
  votingsNum: number;
}

export async function fetchSejm(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const target = validateWatchTarget('sejm', targetRef);
  const [termRaw, proceedingRaw] = target.split('/');
  const term = Number(termRaw);
  const root = base(env.SEJM_BASE_URL, 'https://api.sejm.gov.pl/sejm');
  const started = Date.now();

  if (proceedingRaw !== undefined) {
    const proceeding = Number(proceedingRaw);
    const proc = await jsonRequest(`${root}/term${term}/proceedings/${proceeding}`, env, { destinationId: 'sejm' });
    const p = proc.json as Record<string, unknown>;
    const votingsRes = await jsonRequest(`${root}/term${term}/votings/${proceeding}`, env, { destinationId: 'sejm' });
    const votings = (Array.isArray(votingsRes.json) ? votingsRes.json : []) as Record<string, unknown>[];
    const agendaText = extractHtml(String(p['agenda'] ?? '')).text;
    const lines = [
      `proceeding ${proceeding} | ${String(p['title'] ?? '')} | dates=${Array.isArray(p['dates']) ? p['dates'].join(',') : ''} | current=${String(p['current'] ?? false)}`,
      `agenda | ${agendaText}`,
      ...votings.map(
        (v) =>
          `voting ${String(v['votingNumber'] ?? '')} | ${String(v['date'] ?? '')} | ${String(v['topic'] ?? v['description'] ?? '')} | yes=${String(v['yes'] ?? '')} no=${String(v['no'] ?? '')} abstain=${String(v['abstain'] ?? '')} total=${String(v['totalVoted'] ?? '')}`,
      ),
    ];
    return {
      content: lines.join('\n'),
      summary: {
        term,
        proceeding,
        title: typeof p['title'] === 'string' ? p['title'] : null,
        votings: votings.length,
        latest: votings.slice(-5).map((v) => String(v['topic'] ?? v['description'] ?? '')),
      },
      sourceId: 'sejm',
      latencyMs: Date.now() - started,
    };
  }

  const indexRes = await jsonRequest(`${root}/term${term}/votings`, env, { destinationId: 'sejm' });
  const days = (Array.isArray(indexRes.json) ? indexRes.json : []) as SejmVotingDay[];
  if (days.length === 0) {
    throw new ProviderError('not_found', `Sejm term ${term} has no votings (unknown or not-yet-started term)`);
  }
  const latestProceeding = Math.max(...days.map((d) => Number(d.proceeding) || 0));
  const procRes = await jsonRequest(`${root}/term${term}/proceedings/${latestProceeding}`, env, { destinationId: 'sejm' });
  const p = procRes.json as Record<string, unknown>;
  const agendaText = extractHtml(String(p['agenda'] ?? '')).text;
  const lines = [
    `term ${term} | latest_proceeding=${latestProceeding} | ${String(p['title'] ?? '')} | dates=${Array.isArray(p['dates']) ? p['dates'].join(',') : ''} | current=${String(p['current'] ?? false)}`,
    `agenda | ${agendaText}`,
    ...days.slice(-25).map((d) => `sitting ${d.date} | proceeding=${d.proceeding} | votings=${d.votingsNum}`),
  ];
  return {
    content: lines.join('\n'),
    summary: {
      term,
      latest_proceeding: latestProceeding,
      title: typeof p['title'] === 'string' ? p['title'] : null,
      sitting_days: days.length,
      latest_sitting: days[days.length - 1]?.date ?? null,
    },
    sourceId: 'sejm',
    latencyMs: Date.now() - started,
  };
}

// ------------------------------------------------------------ dane.gov.pl
// Live-verified 2026-12-14 (API 1.4, JSON:API shape):
// GET /1.4/datasets?q=powietrze&per_page=3&sort=-modified ->
// {meta:{count}, data:[{id, attributes:{title (with <mark> highlight
// tags in search results), modified, resource_modified, slug},
// relationships:{resources:{meta:{count}}}}]};
// GET /1.4/datasets/{id} -> single dataset, unknown id -> 404.
// No rate-limit headers were observed; 429 surfaces as rate_limited.

function daneDatasetLine(item: Record<string, unknown>): string {
  const attrs = (item['attributes'] ?? {}) as Record<string, unknown>;
  const rels = (item['relationships'] ?? {}) as Record<string, Record<string, unknown>>;
  const resources = ((rels['resources']?.['meta'] ?? {}) as Record<string, unknown>)['count'];
  const title = String(attrs['title'] ?? '').replace(/<[^>]+>/g, '');
  return `dataset ${String(item['id'] ?? '')} | ${title} | modified=${String(attrs['modified'] ?? '')} | resources=${String(resources ?? '')}`;
}

export async function fetchDaneGovPl(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const target = validateWatchTarget('dane-gov-pl', targetRef);
  const root = base(env.DANE_GOV_PL_BASE_URL, 'https://api.dane.gov.pl');
  const started = Date.now();

  if (target.startsWith('dataset:')) {
    const id = target.slice('dataset:'.length);
    const { json } = await jsonRequest(`${root}/1.4/datasets/${id}`, env, { destinationId: 'dane-gov-pl' });
    const item = ((json as Record<string, unknown>)['data'] ?? {}) as Record<string, unknown>;
    const attrs = (item['attributes'] ?? {}) as Record<string, unknown>;
    const rels = (item['relationships'] ?? {}) as Record<string, Record<string, unknown>>;
    if (!item['id']) throw new ProviderError('not_found', `dane.gov.pl dataset ${id} not found`);
    const structured: Record<string, unknown> = {
      dataset_id: String(item['id']),
      title: String(attrs['title'] ?? '').replace(/<[^>]+>/g, ''),
      slug: attrs['slug'] ?? null,
      modified: attrs['modified'] ?? null,
      resource_modified: attrs['resource_modified'] ?? null,
      resources_count: ((rels['resources']?.['meta'] ?? {}) as Record<string, unknown>)['count'] ?? null,
      formats: Array.isArray(attrs['formats']) ? attrs['formats'] : [],
    };
    return { content: stringifySorted(structured), summary: structured, sourceId: 'dane-gov-pl', latencyMs: Date.now() - started };
  }

  const params = new URLSearchParams({ q: target, per_page: '25', sort: '-modified' });
  const { json } = await jsonRequest(`${root}/1.4/datasets?${params}`, env, { destinationId: 'dane-gov-pl' });
  const rootJson = json as Record<string, unknown>;
  const items = (Array.isArray(rootJson['data']) ? rootJson['data'] : []) as Record<string, unknown>[];
  const count = ((rootJson['meta'] ?? {}) as Record<string, unknown>)['count'];
  return {
    content: items.map(daneDatasetLine).join('\n'),
    summary: {
      query: target,
      total: typeof count === 'number' ? count : items.length,
      latest: items.slice(0, 5).map((i) => String(((i['attributes'] ?? {}) as Record<string, unknown>)['title'] ?? '').replace(/<[^>]+>/g, '')),
    },
    sourceId: 'dane-gov-pl',
    latencyMs: Date.now() - started,
  };
}

// ------------------------------------------------------------ GitHub
// Live-verified 2026-12-14: GET /repos/{owner}/{repo},
// /repos/{o}/{r}/releases?per_page=, /commits?per_page=,
// /issues?state=open&sort=updated (issues include PRs — entries with
// a pull_request key are filtered out), /rate_limit reporting core
// limit 60 unauthenticated. Every response carries
// x-ratelimit-limit/remaining/reset; remaining is reported in the
// snapshot summary as upstream evidence. The D1 budget is reserved
// BEFORE the first request, for the exact request count of the
// chosen feed shape, so an exhausted budget spends nothing upstream.

type GithubFeed = 'releases' | 'commits' | 'issues' | 'repo';

export async function fetchGithub(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const target = validateWatchTarget('github', targetRef);
  const [repoPart, feedPart] = target.split('#') as [string, GithubFeed | undefined];
  const feeds: GithubFeed[] = feedPart ? [feedPart] : ['releases', 'commits', 'issues'];
  const limit = githubHourlyBudget(env);
  const reservation = await reserveProviderBudget(env, 'github', feeds.length, limit);
  if (!reservation.ok) {
    throw new ProviderError(
      'budget_exhausted',
      `GitHub hourly budget exhausted (${reservation.used}/${limit} requests used in the window starting ${reservation.windowStart}); ` +
        `check skipped without spending upstream quota, retry after ${reservation.retryAt}` +
        (env.GITHUB_TOKEN ? '' : ' — set GITHUB_TOKEN to raise the upstream limit from 60/h per IP to 5,000/h'),
      reservation.retryAt,
    );
  }
  const root = base(env.GITHUB_BASE_URL, 'https://api.github.com');
  // CF-8a: no Authorization here — the egress gateway injects the
  // GitHub token itself, after validating the exact destination host
  // (credential profile 'github_token' in src/egress.ts).
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  const started = Date.now();
  const lines: string[] = [`repo ${repoPart} | feeds=${feeds.join(',')}`];
  const summary: Record<string, unknown> = {
    repo: repoPart,
    feeds,
    budget_used: reservation.used,
    budget_limit: limit,
    authenticated: Boolean(env.GITHUB_TOKEN),
  };
  let upstreamRemaining: string | undefined;

  for (const feed of feeds) {
    if (feed === 'repo') {
      const { json, headers: resHeaders } = await jsonRequest(`${root}/repos/${repoPart}`, env, { headers, destinationId: 'github' });
      upstreamRemaining = resHeaders['x-ratelimit-remaining'] ?? upstreamRemaining;
      const r = json as Record<string, unknown>;
      const structured: Record<string, unknown> = {
        full_name: r['full_name'] ?? repoPart,
        description: r['description'] ?? null,
        default_branch: r['default_branch'] ?? null,
        pushed_at: r['pushed_at'] ?? null,
        open_issues_count: r['open_issues_count'] ?? null,
        archived: r['archived'] ?? null,
      };
      lines.push(`repo_meta | ${stringifySorted(structured)}`);
      summary['pushed_at'] = structured['pushed_at'];
    } else if (feed === 'releases') {
      const { json, headers: resHeaders } = await jsonRequest(`${root}/repos/${repoPart}/releases?per_page=10`, env, { headers, destinationId: 'github' });
      upstreamRemaining = resHeaders['x-ratelimit-remaining'] ?? upstreamRemaining;
      const releases = (Array.isArray(json) ? json : []) as Record<string, unknown>[];
      summary['releases'] = releases.length;
      summary['latest_release'] = releases[0] ? String(releases[0]['tag_name'] ?? '') : null;
      for (const rel of releases) {
        lines.push(
          `release ${String(rel['tag_name'] ?? '')} | ${String(rel['published_at'] ?? rel['created_at'] ?? '')} | ${String(rel['name'] ?? '')}${rel['prerelease'] ? ' | prerelease' : ''}${rel['draft'] ? ' | draft' : ''}`,
        );
      }
    } else if (feed === 'commits') {
      const { json, headers: resHeaders } = await jsonRequest(`${root}/repos/${repoPart}/commits?per_page=10`, env, { headers, destinationId: 'github' });
      upstreamRemaining = resHeaders['x-ratelimit-remaining'] ?? upstreamRemaining;
      const commits = (Array.isArray(json) ? json : []) as Record<string, unknown>[];
      summary['commits'] = commits.length;
      summary['latest_commit'] = commits[0] ? String(commits[0]['sha'] ?? '').slice(0, 7) : null;
      for (const c of commits) {
        const commit = (c['commit'] ?? {}) as Record<string, unknown>;
        const author = (commit['author'] ?? {}) as Record<string, unknown>;
        // First message line only; author e-mail is deliberately not
        // stored in snapshots.
        const message = String(commit['message'] ?? '').split('\n')[0] ?? '';
        lines.push(`commit ${String(c['sha'] ?? '').slice(0, 7)} | ${String(author['date'] ?? '')} | ${message}`);
      }
    } else {
      const { json, headers: resHeaders } = await jsonRequest(
        `${root}/repos/${repoPart}/issues?state=open&per_page=10&sort=updated&direction=desc`,
        env,
        { headers, destinationId: 'github' },
      );
      upstreamRemaining = resHeaders['x-ratelimit-remaining'] ?? upstreamRemaining;
      const all = (Array.isArray(json) ? json : []) as Record<string, unknown>[];
      const issues = all.filter((i) => !('pull_request' in i));
      summary['open_issues'] = issues.length;
      for (const issue of issues) {
        lines.push(`issue #${String(issue['number'] ?? '')} | ${String(issue['updated_at'] ?? '')} | ${String(issue['title'] ?? '')}`);
      }
    }
  }
  if (upstreamRemaining !== undefined) summary['upstream_remaining'] = Number(upstreamRemaining);
  return { content: lines.join('\n'), summary, sourceId: 'github', latencyMs: Date.now() - started };
}

// ------------------------------------------- CF-5 watch adapters
// Wikidata, Wikipedia and EUR-Lex — registry-only since CF-1,
// promoted in CF-5 after live endpoint verification from the RADAR VM
// on 2026-12-14 (evidence: docs/CORE_AUTONOMY_AUDIT.md §11, CF-5
// subsection). Target grammar:
//
//   wikidata:  "Q270"              whole entity (labels PL/EN,
//                                  descriptions, ALL main claims in
//                                  canonical form, sitelink count)
//              "Q270#P31,P625"     only the listed properties
//   wikipedia: "Warszawa"          pl.wikipedia, latest revision
//              "en:Warsaw"          explicit language
//              "pl:Warszawa#content"  + extract (lead) hash
//   eur-lex:   a SPARQL SELECT template (user-supplied, LIMIT <=
//              1000 mandatory) against the CELLAR SPARQL endpoint
//
// Wikimedia fair use (applies to the first two): both adapters send
// the descriptive User-Agent below — application name, project URL
// and a contact slot. The contact is a PLACEHOLDER ("not-configured"):
// the production operator must put a real contact there before
// deployment (Wikimedia's User-Agent policy asks for a way to reach
// the operator); no production contact is invented here. Each check
// is exactly one request.

export const WIKIMEDIA_USER_AGENT =
  'CORE-CF/0.11 (+https://github.com/axelgadomski420/RADAR; contact: not-configured)';

// ------------------------------------------------------------ Wikidata
// Live-verified 2026-12-14: GET /w/api.php?action=wbgetentities&
// ids=Q270&props=labels|descriptions|claims|sitelinks&languages=pl|en
// -> HTTP 200 (265 KB, 391 statements for Warsaw — the canonical form
// below keeps only mainsnak values, ~an order of magnitude smaller);
// an unknown QID returns HTTP 200 with a "missing" marker on the
// entity, NOT a 404 — the adapter must check for it explicitly.

interface WikidataSnak {
  snaktype?: string;
  datavalue?: { value: unknown; type: string };
  datatype?: string;
}

interface WikidataStatement {
  mainsnak?: WikidataSnak;
  rank?: string;
}

/** Canonical one-line form of one statement's mainsnak value, so a
 * snapshot diffs on MEANING (value, rank) and not on Wikidata's
 * volatile serialization (statement ids, hashes, references). */
function wikidataValueString(snak: WikidataSnak): string {
  if (snak.snaktype === 'novalue') return '(novalue)';
  if (snak.snaktype === 'somevalue' || !snak.datavalue) return '(somevalue)';
  const { value, type } = snak.datavalue;
  switch (type) {
    case 'wikibase-entityid': {
      const v = value as { id?: string; 'numeric-id'?: number };
      return v.id ?? `Q${v['numeric-id']}`;
    }
    case 'wikibase-property': {
      return String((value as { id?: string }).id ?? '');
    }
    case 'string':
      return String(value);
    case 'time': {
      const v = value as { time?: string; precision?: number };
      return `${String(v.time ?? '')}/${String(v.precision ?? '')}`;
    }
    case 'quantity': {
      const v = value as { amount?: string; unit?: string };
      return v.unit && v.unit !== '1' ? `${String(v.amount ?? '')} ${v.unit}` : String(v.amount ?? '');
    }
    case 'globecoordinate': {
      const v = value as { latitude?: number; longitude?: number };
      return `${String(v.latitude ?? '')},${String(v.longitude ?? '')}`;
    }
    case 'monolingualtext': {
      const v = value as { text?: string; language?: string };
      return `${String(v.text ?? '')}@${String(v.language ?? '')}`;
    }
    default:
      return canonicalJson(value);
  }
}

function wikidataStatementString(statement: WikidataStatement): string {
  const base = wikidataValueString(statement.mainsnak ?? {});
  const rank = statement.rank ?? 'normal';
  return rank === 'normal' ? base : `${base} [rank:${rank}]`;
}

export async function fetchWikidata(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const target = validateWatchTarget('wikidata', targetRef);
  const [qid, propsRaw] = target.split('#') as [string, string | undefined];
  const wanted = propsRaw ? new Set(propsRaw.split(',')) : null;
  const params = new URLSearchParams({
    action: 'wbgetentities',
    ids: qid,
    props: 'labels|descriptions|claims|sitelinks',
    languages: 'pl|en',
    redirects: 'yes',
    format: 'json',
  });
  const url = `${base(env.WIKIDATA_BASE_URL, 'https://www.wikidata.org')}/w/api.php?${params}`;
  const { json, latencyMs } = await jsonRequest(url, env, { headers: { 'user-agent': WIKIMEDIA_USER_AGENT }, destinationId: 'wikidata' });
  const entities = (json as { entities?: Record<string, Record<string, unknown>> }).entities ?? {};
  const entity = entities[qid] ?? Object.values(entities)[0];
  if (!entity || 'missing' in entity) throw new ProviderError('not_found', `Wikidata entity ${qid} not found`);
  const labels = (entity['labels'] ?? {}) as Record<string, { value?: string }>;
  const descriptions = (entity['descriptions'] ?? {}) as Record<string, { value?: string }>;
  const claims = (entity['claims'] ?? {}) as Record<string, WikidataStatement[]>;
  const sitelinks = (entity['sitelinks'] ?? {}) as Record<string, unknown>;

  const record: Record<string, unknown> = {
    entity: qid,
    label_pl: labels['pl']?.value ?? null,
    label_en: labels['en']?.value ?? null,
    description_pl: descriptions['pl']?.value ?? null,
    description_en: descriptions['en']?.value ?? null,
    sitelinks_count: Object.keys(sitelinks).length,
  };
  let claimsCount = 0;
  const propertyIds = Object.keys(claims).filter((pid) => !wanted || wanted.has(pid)).sort();
  for (const pid of propertyIds) {
    const values = [...new Set((claims[pid] ?? []).map(wikidataStatementString))].sort();
    claimsCount += values.length;
    record[`claim_${pid}`] = values;
  }
  record['claims_count'] = claimsCount;
  const summary: Record<string, unknown> = {
    entity: qid,
    label: labels['pl']?.value ?? labels['en']?.value ?? null,
    sitelinks: Object.keys(sitelinks).length,
    properties: propertyIds.length,
    claims: claimsCount,
    ...(wanted ? { properties_filter: [...wanted] } : {}),
  };
  return { content: stringifySorted(record), summary, sourceId: 'wikidata', latencyMs };
}

// ------------------------------------------------------------ Wikipedia
// Live-verified 2026-12-14: one Action API request carries
// prop=revisions|categories (plus extracts in content mode) —
// GET /w/api.php?action=query&prop=revisions&titles=Warszawa&
// rvprop=ids|timestamp|user|comment|size&rvlimit=1&formatversion=2
// -> HTTP 200 with the latest revision; a missing page returns a
// "missing" marker (HTTP 200), checked explicitly. The default mode
// deliberately EXCLUDES the extract: article text churns with every
// edit, and the revision metadata (id/timestamp/editor/comment) is
// the change signal; content mode adds the lead extract's hash for
// targets where the text itself is what matters.

export async function fetchWikipedia(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const target = validateWatchTarget('wikipedia', targetRef);
  const contentMode = target.endsWith('#content');
  const bare = contentMode ? target.slice(0, -'#content'.length) : target;
  const sep = bare.indexOf(':');
  const lang = bare.slice(0, sep);
  const title = bare.slice(sep + 1);
  const apiTemplate = env.WIKIPEDIA_API_URL ?? 'https://{lang}.wikipedia.org/w/api.php';
  const params = new URLSearchParams({
    action: 'query',
    prop: contentMode ? 'revisions|extracts|categories' : 'revisions|categories',
    titles: title,
    rvprop: 'ids|timestamp|user|comment|size',
    rvlimit: '1',
    cllimit: '100',
    clshow: '!hidden',
    format: 'json',
    formatversion: '2',
    ...(contentMode ? { exintro: '1', explaintext: '1' } : {}),
  });
  const url = `${apiTemplate.replace('{lang}', lang)}?${params}`;
  const { json, latencyMs } = await jsonRequest(url, env, { headers: { 'user-agent': WIKIMEDIA_USER_AGENT }, destinationId: 'wikipedia' });
  const pages = ((json as { query?: { pages?: Record<string, unknown>[] } }).query?.pages ?? []) as Record<string, unknown>[];
  const page = pages[0];
  if (!page || 'missing' in page) throw new ProviderError('not_found', `Wikipedia article "${title}" (${lang}) not found`);
  const revisions = (page['revisions'] ?? []) as Record<string, unknown>[];
  const revision = revisions[0];
  if (!revision) throw new ProviderError('not_found', `Wikipedia article "${title}" (${lang}) has no revisions`);
  const categories = ((page['categories'] ?? []) as Record<string, unknown>[])
    .map((c) => String(c['title'] ?? ''))
    .filter((t) => t.length > 0)
    .sort();
  const record: Record<string, unknown> = {
    page: String(page['title'] ?? title),
    lang,
    page_id: page['pageid'] ?? null,
    revision_id: revision['revid'] ?? null,
    parent_id: revision['parentid'] ?? null,
    revised_at: revision['timestamp'] ?? null,
    editor: revision['user'] ?? null,
    comment: revision['comment'] ?? '',
    size: revision['size'] ?? null,
    categories,
  };
  const summary: Record<string, unknown> = {
    page: record['page'],
    lang,
    revision_id: record['revision_id'],
    revised_at: record['revised_at'],
    comment: record['comment'],
    mode: contentMode ? 'content' : 'revisions',
  };
  if (contentMode) {
    const extract = typeof page['extract'] === 'string' ? page['extract'] : '';
    record['extract_hash'] = await sha256Hex(extract);
    record['extract_length'] = extract.length;
    summary['extract_hash'] = record['extract_hash'];
  }
  return { content: stringifySorted(record), summary, sourceId: 'wikipedia', latencyMs };
}

// ------------------------------------------------------------ EUR-Lex
// CELLAR SPARQL endpoint (publications.europa.eu/webapi/rdf/sparql).
// CF-5 live evidence, 2026-12-14 — the reason this adapter is ONLY a
// guarded SPARQL-template mode and the source stays 'unstable':
//  * subject-bound queries (a known CELLAR work URI in the pattern)
//    answer correctly in ~0.55-0.8 s — the viable template class;
//  * a literal pattern match on cdm:work_id_document returns ZERO
//    rows for an existing CELEX number (false negative — the triple
//    demonstrably exists), so CELEX->work resolution by pattern is
//    broken on this endpoint;
//  * STR()/CONTAINS() filter scans over the same predicate take
//    52.6 s / 57.1 s — far beyond any cron budget;
//  * CELLAR REST content negotiation on /resource/celex/{celex}
//    redirects to /rdf/object/full: 62,364,518 bytes in 26.3 s —
//    over the 2 MB response cap of this stack and of Workers fetch
//    budgets. A direct "watch CELEX document" mode was therefore
//    REJECTED (see docs); the SPARQL template mode below is what
//    remains viable, with a hard adapter timeout so a slow query
//    class fails as an honest error instead of hanging the cron.
// The result format must be negotiated with the Accept header
// (a format= parameter answered 406 in CF-1 and 200 once in CF-5 —
// inconsistent; Accept is the documented path).

export const EURLEX_PROBE_QUERY = [
  'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>',
  'SELECT ?dateDoc ?inForce ?eif WHERE {',
  '  <http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1> cdm:work_date_document ?dateDoc ; cdm:resource_legal_in-force ?inForce ; cdm:resource_legal_date_entry-into-force ?eif .',
  '} LIMIT 10',
].join('\n');

export function eurlexTimeoutMs(env: Env): number {
  const configured = Number(env.EURLEX_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured > 0) return Math.min(30_000, Math.max(1_000, Math.floor(configured)));
  return 20_000;
}

export async function fetchEurLex(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const query = validateWatchTarget('eur-lex', targetRef);
  const endpoint = env.EURLEX_BASE_URL ?? 'https://publications.europa.eu/webapi/rdf/sparql';
  const url = `${endpoint}?query=${encodeURIComponent(query)}`;
  const { json, latencyMs } = await jsonRequest(url, env, {
    timeoutMs: eurlexTimeoutMs(env),
    headers: { accept: 'application/sparql-results+json' },
    destinationId: 'eur-lex',
  });
  const root = json as { head?: { vars?: string[] }; results?: { bindings?: Record<string, { value?: string }>[] } };
  const bindings = root.results?.bindings;
  if (!Array.isArray(bindings)) throw new ProviderError('bad_response', 'EUR-Lex SPARQL response has no results.bindings');
  const vars = root.head?.vars ?? [...new Set(bindings.flatMap((row) => Object.keys(row)))].sort();
  const lines = bindings
    .slice(0, 1000)
    .map((row) => vars.map((v) => `${v}=${row[v]?.value ?? ''}`).join(' | '))
    .sort();
  return {
    content: lines.join('\n'),
    summary: { rows: bindings.length, vars },
    sourceId: 'eur-lex-cellar',
    latencyMs,
  };
}
