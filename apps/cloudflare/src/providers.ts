import { extractHtml, parseFeed, stringifySorted } from './util.js';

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
  /** Daily Workflow step budget (Free plan default: 3000 steps/day per
   * account). Configurable because the plan limit is an account fact,
   * not a code constant worth recompiling for. */
  WORKFLOW_STEPS_DAILY_LIMIT?: string;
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
export function isPrivateIpLiteral(host: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('::ffff:')) return isPrivateIpLiteral(lower.slice(7));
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
export interface SafeFetchResult {
  status: number;
  text: string;
  finalUrl: string;
  latencyMs: number;
  /** Response headers, lower-cased keys (rate-limit evidence, CF-4). */
  headers: Record<string, string>;
}

const MAX_BYTES = 2_000_000;

export async function safeFetch(
  rawUrl: string,
  env: Env,
  opts: { timeoutMs?: number; skipSsrf?: boolean; headers?: Record<string, string> } = {},
): Promise<SafeFetchResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const started = Date.now();
  let current = rawUrl;
  for (let hop = 0; hop <= 3; hop++) {
    const url = opts.skipSsrf ? new URL(current) : assertPublicUrl(current, env);
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          'user-agent': 'RADAR-CF/0.1 (+https://github.com/axelgadomski420/RADAR)',
          accept: '*/*',
          ...(opts.headers ?? {}),
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new ProviderError('timeout', `Request to ${url.hostname} timed out after ${timeoutMs} ms`);
      }
      throw new ProviderError('network_error', `Request to ${url.hostname} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new ProviderError('bad_redirect', `Redirect without Location from ${url.hostname}`);
      if (hop === 3) throw new ProviderError('too_many_redirects', `Too many redirects from ${rawUrl}`);
      current = new URL(location, url).toString();
      continue;
    }
    const text = await readBodyCapped(res, MAX_BYTES);
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { status: res.status, text, finalUrl: url.toString(), latencyMs: Date.now() - started, headers };
  }
  throw new ProviderError('too_many_redirects', `Too many redirects from ${rawUrl}`);
}

async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderError('response_too_large', `Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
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
  opts: { timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<{ json: unknown; latencyMs: number; headers: Record<string, string> }> {
  const res = await safeFetch(url, env, { skipSsrf: true, timeoutMs: opts.timeoutMs, headers: opts.headers });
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
  const res = await safeFetch(targetRef, env);
  if (res.status < 200 || res.status >= 300) throw new ProviderError('http_error', `HTTP ${res.status} from ${new URL(targetRef).hostname}`);
  const page = extractHtml(res.text);
  return {
    content: `${page.title ?? ''}\n${page.text}`,
    summary: { title: page.title, url: res.finalUrl },
    sourceId: 'web-fetch',
  };
}

export async function fetchRss(env: Env, targetRef: string): Promise<WatchContent> {
  const res = await safeFetch(targetRef, env);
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
  const { json, latencyMs } = await jsonRequest(url, env);
  const structured = { krs: digits, ...parseKrsExtract(json) };
  return { content: stringifySorted(structured), summary: structured, sourceId: 'krs' };
}

export async function fetchEli(env: Env, query: string): Promise<WatchContent & { latencyMs: number }> {
  const url = `${base(env.ELI_BASE_URL, 'https://api.sejm.gov.pl/eli')}/acts/search?title=${encodeURIComponent(query)}&limit=10`;
  const { json, latencyMs } = await jsonRequest(url, env);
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
  const { json, latencyMs } = await jsonRequest(url, env, { timeoutMs: 20_000 });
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
// (evidence: docs/RADAR_AUTONOMY_AUDIT.md CF-1 section). Each is keyless
// and costs one subrequest per check.

export async function fetchGdelt(env: Env, query: string): Promise<WatchContent & { latencyMs: number }> {
  const url = `${base(env.GDELT_BASE_URL, 'https://api.gdeltproject.org/api/v2/doc')}/doc?query=${encodeURIComponent(query)}&mode=artlist&maxrecords=25&format=json&sort=datedesc`;
  const { json, latencyMs } = await jsonRequest(url, env);
  const articles = (json as { articles?: Record<string, unknown>[] }).articles ?? [];
  const content = articles.map((a) => `${String(a['url'] ?? '')} | ${String(a['title'] ?? '')}`).join('\n');
  return { content, summary: { articles: articles.length, latest: articles.slice(0, 5).map((a) => String(a['title'] ?? '')) }, sourceId: 'gdelt', latencyMs };
}

export async function fetchNbp(env: Env, targetRef: string): Promise<WatchContent & { latencyMs: number }> {
  const code = targetRef.trim().toUpperCase();
  const url = `${base(env.NBP_BASE_URL, 'https://api.nbp.pl/api')}/exchangerates/tables/A?format=json`;
  const { json, latencyMs } = await jsonRequest(url, env);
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
  const { json, latencyMs } = await jsonRequest(url, env);
  const hits = (json as { hits?: Record<string, unknown>[] }).hits ?? [];
  const content = hits.map((h) => `${String(h['objectID'] ?? '')} | ${String(h['title'] ?? '')} | ${String(h['points'] ?? 0)}`).join('\n');
  return { content, summary: { stories: hits.length, top: hits.slice(0, 5).map((h) => String(h['title'] ?? '')) }, sourceId: 'hackernews', latencyMs };
}

// ------------------------------------------- CF-4 watch adapters
// Sejm proceedings/votings, dane.gov.pl and GitHub — registry-only
// since CF-1, promoted to watch adapters in CF-4 after live endpoint
// verification from the RADAR VM on 2026-12-14 (evidence in
// docs/RADAR_AUTONOMY_AUDIT.md §11, CF-4 subsection). Target grammar:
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
    const proc = await jsonRequest(`${root}/term${term}/proceedings/${proceeding}`, env);
    const p = proc.json as Record<string, unknown>;
    const votingsRes = await jsonRequest(`${root}/term${term}/votings/${proceeding}`, env);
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

  const indexRes = await jsonRequest(`${root}/term${term}/votings`, env);
  const days = (Array.isArray(indexRes.json) ? indexRes.json : []) as SejmVotingDay[];
  if (days.length === 0) {
    throw new ProviderError('not_found', `Sejm term ${term} has no votings (unknown or not-yet-started term)`);
  }
  const latestProceeding = Math.max(...days.map((d) => Number(d.proceeding) || 0));
  const procRes = await jsonRequest(`${root}/term${term}/proceedings/${latestProceeding}`, env);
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
    const { json } = await jsonRequest(`${root}/1.4/datasets/${id}`, env);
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
  const { json } = await jsonRequest(`${root}/1.4/datasets?${params}`, env);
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
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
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
      const { json, headers: resHeaders } = await jsonRequest(`${root}/repos/${repoPart}`, env, { headers });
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
      const { json, headers: resHeaders } = await jsonRequest(`${root}/repos/${repoPart}/releases?per_page=10`, env, { headers });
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
      const { json, headers: resHeaders } = await jsonRequest(`${root}/repos/${repoPart}/commits?per_page=10`, env, { headers });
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
        { headers },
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
