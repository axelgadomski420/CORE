import { extractHtml, parseFeed, stringifySorted } from './util.js';

/**
 * Providers for the Cloudflare edition, ported from @radar/providers
 * (Stage 5) to Workers fetch + WebCrypto. Same endpoints, same response
 * shaping, same content serialization as the main stack's WATCH path, so
 * a snapshot taken here diffs identically to one taken by the PG worker.
 */

export interface Env {
  DB: D1Database;
  ALLOW_PRIVATE_TARGETS?: string;
  APP_VERSION?: string;
  // Optional provider base-URL overrides (same convention as the main
  // stack's ProviderEnv.baseUrls) — used by Miniflare tests to point a
  // provider at a local fixture server.
  KRS_BASE_URL?: string;
  ELI_BASE_URL?: string;
  BZP_BASE_URL?: string;
  GDELT_BASE_URL?: string;
  NBP_BASE_URL?: string;
  HN_BASE_URL?: string;
}

export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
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
}

const MAX_BYTES = 2_000_000;

export async function safeFetch(rawUrl: string, env: Env, opts: { timeoutMs?: number; skipSsrf?: boolean } = {}): Promise<SafeFetchResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const started = Date.now();
  let current = rawUrl;
  for (let hop = 0; hop <= 3; hop++) {
    const url = opts.skipSsrf ? new URL(current) : assertPublicUrl(current, env);
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: 'GET',
        headers: { 'user-agent': 'RADAR-CF/0.1 (+https://github.com/axelgadomski420/RADAR)', accept: '*/*' },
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
    return { status: res.status, text, finalUrl: url.toString(), latencyMs: Date.now() - started };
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

async function jsonRequest(url: string, env: Env, opts: { timeoutMs?: number } = {}): Promise<{ json: unknown; latencyMs: number }> {
  const res = await safeFetch(url, env, { skipSsrf: true, timeoutMs: opts.timeoutMs });
  if (res.status < 200 || res.status >= 300) {
    throw new ProviderError('http_error', `HTTP ${res.status} from ${new URL(url).hostname}`);
  }
  try {
    return { json: JSON.parse(res.text), latencyMs: res.latencyMs };
  } catch {
    throw new ProviderError('bad_json', `Response from ${new URL(url).hostname} is not JSON`);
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
