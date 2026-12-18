/**
 * CF-15 — the Zadarma API client (transport-agnostic core).
 *
 * Zadarma is the telephony provider of record for CORE (owner
 * directive 2026-12-15; comparison in
 * docs/CF14_TELEPHONY_HALONET_DESIGN.md): a free REST API for all
 * accounts, free on-net calls between subscribers, Polish numbers,
 * and a documented number order flow:
 *
 *   GET  /v1/direct_numbers/country/            destinations per country
 *   GET  /v1/direct_numbers/available/<ID>/     numbers that can be connected
 *   POST /v1/direct_numbers/order/              connect a chosen number
 *   POST /v1/direct_numbers/prolong/            extend a number (number, months)
 *   GET  /v1/direct_numbers/                    connected numbers
 *   PUT  /v1/direct_numbers/set_sip_id/         route a number to a SIP login / SIP URI
 *   GET  /v1/info/balance/                      account balance
 *   POST /v1/request/callback/                  callback: connect `from` with `to` (CF-14 stage 1)
 *   GET  /v1/pbx/record/request/                call recording download links (CF-14 stage 1)
 *
 * Authorization (official API documentation, verified 2026-12-15):
 * header `Authorization: <user_key>:<signature>` where the
 * signature is base64( hex( HMAC-SHA1( method_path + query +
 * md5(query) ) ) ), the query being the parameters sorted by key
 * and encoded as PHP http_build_query with RFC1738 rules. POST/PUT
 * bodies are application/x-www-form-urlencoded.
 *
 * This module performs NO network access itself (the one-egress
 * rule): it speaks through an injected transport. Production wires
 * the transport to egress.callZadarmaApi (the only place the API
 * secret exists); tests wire a deterministic fake. Response shapes
 * are parsed defensively — Zadarma wraps payloads in a
 * {status, ...} envelope but the payload key varies by method, so
 * the readers accept the documented alternatives and keep the raw
 * payload for the registry instead of inventing fields.
 */

// ------------------------------------------------------------ MD5 (RFC 1321)
// WebCrypto has no MD5, and the Zadarma signature algorithm needs
// md5(query) as one of its inputs — so MD5 is implemented here in
// pure TypeScript and cross-checked against node:crypto in tests.
const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

export function md5Hex(input: string): string {
  const msg = new TextEncoder().encode(input);
  const bitLen = msg.length * 8;
  const paddedLen = (((msg.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 4294967296), true);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const k = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
      const sum = (a + f + k + (m[g] as number)) >>> 0;
      const s = MD5_SHIFTS[i] as number;
      const rotated = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      const tmp = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  return [...out].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------ signature
/** PHP urlencode (RFC1738): like encodeURIComponent, but spaces are
 * '+' and ! ' ( ) * ~ are percent-encoded, exactly as
 * http_build_query(..., PHP_QUERY_RFC1738) produces. */
export function phpUrlencode(value: string): string {
  return encodeURIComponent(value)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
    .replace(/%20/g, '+')
    .replace(/~/g, '%7E');
}

/** The canonical parameter string: keys sorted alphabetically,
 * `key=value` pairs joined with '&' (http_build_query RFC1738). */
export function buildZadarmaQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${phpUrlencode(k)}=${phpUrlencode(params[k] as string)}`)
    .join('&');
}

/** signature = base64( hex( HMAC-SHA1( method_path + query + md5(query), secret ) ) )
 * — the PHP reference is base64_encode(hash_hmac('sha1', ...)),
 * and hash_hmac returns the lowercase hex digest, so the base64
 * input is the hex TEXT, not the raw digest bytes. */
export async function zadarmaSignature(secret: string, methodPath: string, paramsString: string): Promise<string> {
  const data = new TextEncoder().encode(methodPath + paramsString + md5Hex(paramsString));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
  const hex = [...raw].map((x) => x.toString(16).padStart(2, '0')).join('');
  return btoa(hex);
}

// ------------------------------------------------------------ client
export interface ZadarmaTransportRequest {
  method: 'GET' | 'POST' | 'PUT';
  /** API path after the host, e.g. '/v1/direct_numbers/order/'. */
  path: string;
  params: Record<string, string>;
}

export interface ZadarmaTransportResult {
  httpStatus: number;
  json: unknown;
}

export type ZadarmaTransport = (req: ZadarmaTransportRequest) => Promise<ZadarmaTransportResult>;

export class ZadarmaError extends Error {
  readonly code: string;
  readonly httpStatus: number | null;
  constructor(code: string, message: string, httpStatus: number | null = null) {
    super(message);
    this.name = 'ZadarmaError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ZadarmaDestination {
  id: string;
  country: string | null;
  description: string | null;
  /** Monthly fee in minor units when the provider states one. */
  monthlyMinor: number | null;
  currency: string | null;
  raw: Record<string, unknown>;
}

function envelope(json: unknown, httpStatus: number): Record<string, unknown> {
  if (typeof json !== 'object' || json === null) {
    throw new ZadarmaError('invalid_response', 'Zadarma returned a non-object response', httpStatus);
  }
  const obj = json as Record<string, unknown>;
  if (obj['status'] === 'error') {
    throw new ZadarmaError('provider_error', `Zadarma: ${typeof obj['message'] === 'string' ? obj['message'] : 'unknown error'}`, httpStatus);
  }
  if (obj['status'] !== 'success') {
    throw new ZadarmaError('invalid_response', 'Zadarma response has no success status', httpStatus);
  }
  return obj;
}

function firstArray(obj: Record<string, unknown>, keys: string[]): unknown[] {
  for (const k of keys) {
    if (Array.isArray(obj[k])) return obj[k] as unknown[];
  }
  return [];
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
}

function moneyMinor(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

export interface ZadarmaClient {
  balance(): Promise<{ balance: number | null; currency: string | null; raw: Record<string, unknown> }>;
  destinations(country: string): Promise<ZadarmaDestination[]>;
  available(directionId: string, mask?: string): Promise<string[]>;
  order(number: string, months: number): Promise<Record<string, unknown>>;
  prolong(number: string, months: number): Promise<Record<string, unknown>>;
  connected(): Promise<{ number: string; raw: Record<string, unknown> }[]>;
  setSipId(type: string, number: string, sipId: string): Promise<Record<string, unknown>>;
  /** CF-14 stage 1: the callback method (POST /v1/request/
   * callback/) — the provider calls `from` (our SIP / PBX
   * scenario / pool number) and connects it with `to`. With
   * `predicted`, the provider calls `to` first and connects
   * `from` only when the call succeeds. */
  callback(input: { from: string; to: string; sip?: string; predicted?: boolean }): Promise<Record<string, unknown>>;
  /** CF-14 stage 1: recording download links for a call
   * (GET /v1/pbx/record/request/) — by pbx_call_id (may return
   * several links) or call_id. Link lifetime is bounded by the
   * provider (180 s … 60 days; default 1800 s). */
  recordRequest(input: { pbxCallId?: string; callId?: string; lifetimeSeconds?: number }): Promise<string[]>;
}

export function makeZadarmaClient(transport: ZadarmaTransport): ZadarmaClient {
  const call = async (method: ZadarmaTransportRequest['method'], path: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const res = await transport({ method, path, params });
    if (res.httpStatus === 429) {
      throw new ZadarmaError('rate_limited', 'Zadarma rate limit (100 requests/minute) exceeded', 429);
    }
    return envelope(res.json, res.httpStatus);
  };
  return {
    async balance() {
      const obj = await call('GET', '/v1/info/balance/', {});
      return {
        balance: typeof obj['balance'] === 'number' ? obj['balance'] : typeof obj['balance'] === 'string' ? Number(obj['balance']) : null,
        currency: typeof obj['currency'] === 'string' ? obj['currency'] : null,
        raw: obj,
      };
    },
    async destinations(country: string) {
      const obj = await call('GET', '/v1/direct_numbers/country/', { country });
      return firstArray(obj, ['info', 'destinations', 'data']).map((entry) => {
        const r = asRecord(entry);
        return {
          id: String(r['direction_id'] ?? r['id'] ?? ''),
          country: typeof r['country'] === 'string' ? r['country'] : null,
          description: typeof r['description'] === 'string' ? r['description'] : typeof r['city'] === 'string' ? r['city'] : null,
          monthlyMinor: moneyMinor(r['monthly_fee'] ?? r['monthly'] ?? r['cost_month']),
          currency: typeof r['currency'] === 'string' ? r['currency'] : null,
          raw: r,
        } satisfies ZadarmaDestination;
      }).filter((d) => d.id !== '');
    },
    async available(directionId: string, mask?: string) {
      const params: Record<string, string> = {};
      if (mask) params['mask'] = mask;
      const obj = await call('GET', `/v1/direct_numbers/available/${encodeURIComponent(directionId)}/`, params);
      return firstArray(obj, ['numbers', 'info', 'data'])
        .map((entry) => (typeof entry === 'string' ? entry : String(asRecord(entry)['number'] ?? '')))
        .filter((n) => n !== '');
    },
    async order(number: string, months: number) {
      return call('POST', '/v1/direct_numbers/order/', { number, months: String(months) });
    },
    async prolong(number: string, months: number) {
      return call('POST', '/v1/direct_numbers/prolong/', { number, months: String(months) });
    },
    async connected() {
      const obj = await call('GET', '/v1/direct_numbers/', {});
      return firstArray(obj, ['numbers', 'info', 'data'])
        .map((entry) => {
          const r = asRecord(entry);
          return { number: typeof entry === 'string' ? entry : String(r['number'] ?? ''), raw: r };
        })
        .filter((e) => e.number !== '');
    },
    async setSipId(type: string, number: string, sipId: string) {
      return call('PUT', '/v1/direct_numbers/set_sip_id/', { type, number, sip_id: sipId });
    },
    async callback(input) {
      const params: Record<string, string> = { from: input.from, to: input.to };
      if (input.sip) params['sip'] = input.sip;
      if (input.predicted) params['predicted'] = '1';
      return call('POST', '/v1/request/callback/', params);
    },
    async recordRequest(input) {
      const params: Record<string, string> = {};
      if (input.pbxCallId) params['pbx_call_id'] = input.pbxCallId;
      if (input.callId) params['call_id'] = input.callId;
      if (input.lifetimeSeconds) params['lifetime'] = String(input.lifetimeSeconds);
      const obj = await call('GET', '/v1/pbx/record/request/', params);
      const links: string[] = [];
      const collect = (v: unknown): void => {
        if (typeof v === 'string' && /^https?:\/\//.test(v)) links.push(v);
        else if (Array.isArray(v)) v.forEach(collect);
        else if (typeof v === 'object' && v !== null) Object.values(v as Record<string, unknown>).forEach(collect);
      };
      collect(obj['links'] ?? obj['link'] ?? obj['url'] ?? obj['urls']);
      return links;
    },
  };
}
