import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ProviderError } from './types.js';

/**
 * SSRF-guarded HTTP for provider calls and web fetch (RADAR_SECURITY.md).
 * Rules:
 *  - only http/https URLs;
 *  - the hostname is resolved BEFORE the request and every resolved
 *    address must be public (private/loopback/link-local/reserved are
 *    rejected); literal private IPs are rejected without DNS;
 *  - redirects are followed manually (max 3) and every hop is re-validated
 *    — a redirect to a private address is rejected;
 *  - response size is capped while streaming; every call has a timeout.
 * Known residual risk (documented, accepted for Stage 5): DNS is re-resolved
 * by fetch after validation (TOCTOU); full DNS pinning requires a custom
 * dispatcher and is a hardening item. Validation-after-resolve is the
 * blueprint-sanctioned alternative for this stage.
 */

export type LookupFn = (hostname: string) => Promise<{ address: string }[]>;

const defaultLookup: LookupFn = async (hostname) => lookup(hostname, { all: true, verbatim: true });

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts as [number, number, number, number];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (kind === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    return false;
  }
  return true; // not an IP at all — treat as unsafe in address position
}

export async function assertPublicUrl(rawUrl: string, lookupFn: LookupFn = defaultLookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ProviderError('invalid_url', `Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProviderError('blocked_scheme', `Blocked URL scheme: ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new ProviderError('blocked_host', `Blocked internal hostname: ${host}`);
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new ProviderError('blocked_private_ip', `Blocked private/reserved IP: ${host}`);
    return url;
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookupFn(host);
  } catch (e) {
    throw new ProviderError('dns_failed', `DNS resolution failed for ${host}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (addresses.length === 0) throw new ProviderError('dns_failed', `DNS returned no addresses for ${host}`);
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      throw new ProviderError('blocked_private_ip', `Host ${host} resolves to private/reserved address ${address}`);
    }
  }
  return url;
}

export interface SafeFetchOptions {
  fetchImpl?: typeof fetch;
  lookupFn?: LookupFn;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  /** Skip SSRF validation (only for provider APIs with fixed public base
   * URLs from configuration — never for user-supplied URLs). */
  skipSsrf?: boolean;
}

export interface SafeFetchResponse {
  status: number;
  headers: Headers;
  text: string;
  finalUrl: string;
  latencyMs: number;
}

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const started = Date.now();
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = opts.skipSsrf ? new URL(current) : await assertPublicUrl(current, opts.lookupFn);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method: opts.method ?? 'GET',
        headers: { 'user-agent': 'RADAR/0.1 (+https://github.com/axelgadomski420/RADAR)', ...(opts.headers ?? {}) },
        body: opts.body,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (e) {
      if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
        throw new ProviderError('timeout', `Request to ${url.hostname} timed out after ${timeoutMs} ms`);
      }
      throw new ProviderError('network_error', `Request to ${url.hostname} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new ProviderError('bad_redirect', `Redirect without Location from ${url.hostname}`);
      if (hop === maxRedirects) throw new ProviderError('too_many_redirects', `Too many redirects from ${rawUrl}`);
      current = new URL(location, url).toString();
      continue;
    }
    const text = await readBodyCapped(res, maxBytes);
    return { status: res.status, headers: res.headers, text, finalUrl: url.toString(), latencyMs: Date.now() - started };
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
  return Buffer.concat(chunks).toString('utf8');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Simple per-provider token bucket (in-process; BZP limit is per-IP so a
 * client-side cap below the documented limit is the honest guard). */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  constructor(private readonly perMinute: Map<string, number>) {}

  async acquire(providerId: string): Promise<void> {
    const limit = this.perMinute.get(providerId);
    if (!limit) return;
    for (;;) {
      const now = Date.now();
      const bucket = this.buckets.get(providerId) ?? { tokens: limit, updatedAt: now };
      const refill = ((now - bucket.updatedAt) / 60_000) * limit;
      bucket.tokens = Math.min(limit, bucket.tokens + refill);
      bucket.updatedAt = now;
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        this.buckets.set(providerId, bucket);
        return;
      }
      const waitMs = Math.ceil(((1 - bucket.tokens) / limit) * 60_000);
      this.buckets.set(providerId, bucket);
      await new Promise((r) => setTimeout(r, Math.min(waitMs, 5_000)));
    }
  }
}
