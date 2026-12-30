import { appendAudit } from './db.js';
import { deliverWebPush } from './egress.js';
import { assertPublicUrl, type Env } from './providers.js';

/**
 * Web Push for the Cloudflare edition (Stage CF-3) — the protocol
 * implemented from scratch on WebCrypto, because the Node `web-push`
 * library used by the monolith (Stage 7) does not run on Workers.
 * Behaviour parity with apps/worker/src/push.ts is the goal; the wire
 * protocol is identical:
 *
 *  - VAPID (RFC 8292): a JWT signed with ES256 (ECDSA over P-256,
 *    JWS raw R||S signature — which is exactly the format WebCrypto's
 *    `subtle.sign` produces) sent as
 *    `Authorization: vapid t=<jwt>, k=<base64url public key>`.
 *    Claims: `aud` = origin of the push resource URL (RFC 8292 §2,
 *    MUST), `exp` = 12 h ahead (MUST be <= 24 h), `sub` = the
 *    configured contact URI (mailto:/https:).
 *  - Payload encryption `aes128gcm` (RFC 8291 + RFC 8188), key
 *    derivation verified line-by-line against RFC 8291 §3.3–3.4:
 *      PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)     (extract:
 *                salt is the auth secret, IKM the ECDH secret)
 *      key_info = "WebPush: info" || 0x00 || ua_public || as_public
 *      IKM      = HMAC-SHA-256(PRK_key, key_info || 0x01)   (expand, L=32)
 *      PRK      = HMAC-SHA-256(salt, IKM)                   (RFC 8188 extract)
 *      CEK      = HMAC-SHA-256(PRK, "Content-Encoding: aes128gcm" || 0x00 || 0x01)[0..15]
 *      NONCE    = HMAC-SHA-256(PRK, "Content-Encoding: nonce"     || 0x00 || 0x01)[0..11]
 *    The HKDF expand steps are written out as explicit HMAC calls
 *    (single expand block each, exactly the RFC pseudocode) instead of
 *    `subtle.deriveBits({name:'HKDF'})`, so the derivation can be
 *    audited against the RFC text without knowing WebCrypto's HKDF
 *    parameter conventions. The body is the RFC 8188 §2.1 header
 *    (salt 16 || rs uint32 BE || idlen 1 || keyid) followed by ONE
 *    AES-128-GCM record: plaintext || 0x02 (the final-record padding
 *    delimiter, RFC 8291 §4), nonce = NONCE XOR sequence 0.
 *  - Public keys travel in the uncompressed point form (0x04 || X || Y,
 *    65 octets): the subscription's `p256dh`, the ephemeral sender key
 *    in the header `keyid`, and the VAPID `k=` parameter.
 *
 * Payload policy (same as the monolith): ONLY a generic title/body and
 * an event type — never mission goals, watch targets or any other
 * confidential data. Details require opening the app (authenticated).
 *
 * Configuration: VAPID material comes from env only
 * (VAPID_PRIVATE_KEY_JWK is a secret). Without it every notifier is a
 * no-op returning `unconfigured` — never an error, never a fake
 * success (monolith parity).
 */

// ------------------------------------------------------------ base64url
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64_ALPHABET[a >> 2]!;
    out += B64_ALPHABET[((a & 0x03) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) out += B64_ALPHABET[((b & 0x0f) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) out += B64_ALPHABET[c & 0x3f]!;
  }
  return out;
}

export function base64UrlDecode(text: string): Uint8Array | null {
  const clean = text.trim().replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]*$/.test(clean) || clean.length % 4 === 1) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    buffer = (buffer << 6) | B64_ALPHABET.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const textEncoder = new TextEncoder();

// ------------------------------------------------------------ config
export interface PushConfig {
  /** base64url uncompressed VAPID public key — the JWT `k=` value. */
  publicKey: string;
  /** JWT `sub` claim: a mailto: or https: contact URI (RFC 8292 §2.1). */
  subject: string;
  /** Pre-imported ES256 signing key (from VAPID_PRIVATE_KEY_JWK). */
  signingKey: CryptoKey;
  /** The JWK's public point (0x04 || X || Y) — used when
   * VAPID_PUBLIC_KEY is not set separately. */
  derivedPublicKey: string;
}

interface VapidJwk {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  d?: string;
}

/**
 * Load and fully validate the VAPID configuration. Returns null when
 * push is not (or not validly) configured — the caller then reports
 * the honest `push_unconfigured` state, exactly like the monolith.
 * The signing key is imported here so a malformed JWK can never pass
 * the config check and then fail mysteriously at send time.
 */
export async function getPushConfig(env: Env): Promise<PushConfig | null> {
  const raw = env.VAPID_PRIVATE_KEY_JWK;
  if (!raw) return null;
  let jwk: VapidJwk;
  try {
    jwk = JSON.parse(raw) as VapidJwk;
  } catch {
    return null;
  }
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || !jwk.d) return null;
  const x = base64UrlDecode(jwk.x);
  const y = base64UrlDecode(jwk.y);
  const d = base64UrlDecode(jwk.d);
  if (!x || x.length !== 32 || !y || y.length !== 32 || !d || d.length === 0 || d.length > 32) return null;
  let signingKey: CryptoKey;
  try {
    signingKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
  } catch {
    return null;
  }
  const derivedPublicKey = base64UrlEncode(concatBytes(new Uint8Array([0x04]), x, y));
  return {
    publicKey: env.VAPID_PUBLIC_KEY ?? derivedPublicKey,
    subject: env.VAPID_SUBJECT ?? 'mailto:radar@localhost',
    signingKey,
    derivedPublicKey,
  };
}

// ------------------------------------------------------------ payload
export type PushEventType = 'watch_alert' | 'mission_completed' | 'mission_failed' | 'approval_required' | 'morning_brief' | 'incoming_call';

const EVENT_TEXT: Record<PushEventType, { title: string; body: string }> = {
  // CF-22: notifications are product artifacts too — the same
  // identity rule as every screen (docs/UI_SYSTEM.md §12): the
  // CORE name, the product's Polish voice, one thought per
  // message. (These four bodies were English until CF-22 while
  // the whole product speaks Polish — aligned now.)
  watch_alert: { title: 'CORE', body: 'Monitorowane źródło się zmieniło. Otwórz CORE, żeby zobaczyć szczegóły.' },
  mission_completed: { title: 'CORE', body: 'Misja zakończona. Otwórz CORE, żeby zobaczyć raport.' },
  mission_failed: { title: 'CORE', body: 'Misja się nie powiodła. Otwórz CORE, żeby zobaczyć szczegóły.' },
  approval_required: { title: 'CORE', body: 'Potwierdzenie czeka na Twoją decyzję w CORE.' },
  // CF-9: the morning brief push is FULLY generic by design — no
  // brief content, no counts, nothing about people or memory ever
  // enters a push payload (docs/CF9 design §5).
  morning_brief: { title: 'CORE', body: 'Twój poranny brief CORE jest gotowy — propozycje czekają na decyzję.' },
  // CF-35: budzenie aplikacji przy połączeniu przychodzącym (baza
  // numerów AXUI). Treść w pełni ogólna — kto dzwoni, widać dopiero
  // po otwarciu aplikacji i zalogowaniu (rejestr nie wycieka do
  // payloadu pusha, jak przy briefie CF-9).
  incoming_call: { title: 'CORE — połączenie przychodzące', body: 'Ktoś dzwoni do Ciebie w AXUI. Otwórz CORE, żeby odebrać.' },
};

/** Minimal payload: generic text + event type only (no confidential
 * data) — byte-identical policy to the monolith's buildPushPayload. */
export function buildPushPayload(type: PushEventType): string {
  const text = EVENT_TEXT[type];
  return JSON.stringify({ title: text.title, body: text.body, type, url: '/' });
}

// ------------------------------------------------------------ VAPID JWT
/** Build the RFC 8292 Authorization header value for one endpoint.
 * `aud` is the endpoint's origin; `exp` is 12 h ahead (the RFC caps
 * it at 24 h). WebCrypto's ECDSA signature is already the JWS
 * P1363 (R||S) encoding ES256 requires — no DER conversion exists
 * to get wrong. */
export async function buildVapidAuthorization(config: PushConfig, endpoint: string, nowMs = Date.now()): Promise<string> {
  const aud = new URL(endpoint).origin;
  const header = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = base64UrlEncode(
    textEncoder.encode(
      JSON.stringify({ aud, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: config.subject }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    config.signingKey,
    textEncoder.encode(signingInput),
  );
  return `vapid t=${signingInput}.${base64UrlEncode(new Uint8Array(signature))}, k=${config.publicKey}`;
}

// ------------------------------------------------------------ encryption
async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, data as BufferSource));
}

const RECORD_SIZE = 4096; // rs — RFC 8291 §5 example value; MUST exceed plaintext + 1 + 16
const MAX_PLAINTEXT = 3993; // RFC 8291 §4: push services need not support more

/**
 * Encrypt one push payload for one subscription (RFC 8291/8188).
 * Exported for tests; production code goes through sendPushMessage.
 */
export async function encryptPushPayload(
  plaintext: string,
  p256dhKey: string,
  authKey: string,
): Promise<Uint8Array> {
  const uaPublic = base64UrlDecode(p256dhKey);
  if (!uaPublic || uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('subscription p256dh is not a 65-octet uncompressed P-256 point');
  }
  const authSecret = base64UrlDecode(authKey);
  if (!authSecret || authSecret.length < 16) {
    throw new Error('subscription auth secret is missing or shorter than 16 octets');
  }
  const payloadBytes = textEncoder.encode(plaintext);
  if (payloadBytes.length > MAX_PLAINTEXT) {
    throw new Error(`push payload exceeds ${MAX_PLAINTEXT} octets (RFC 8291 section 4)`);
  }

  // Ephemeral sender key pair (discarded after this message, RFC 8291 §3.1).
  // (The casts work around this workers-types version's loose SubtleCrypto
  // typings — exportKey's ArrayBuffer|JsonWebKey union and the `$public`
  // artifact in place of the standard ECDH `public` parameter. The
  // runtime objects are the standard WebCrypto ones.)
  const asKeyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey('raw', asKeyPair.publicKey)) as ArrayBuffer);
  const uaPublicKey = await crypto.subtle.importKey('raw', uaPublic as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey } as SubtleCryptoDeriveKeyAlgorithm,
      asKeyPair.privateKey,
      256,
    ),
  );

  // Key derivation — RFC 8291 §3.4 pseudocode, step for step.
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(textEncoder.encode('WebPush: info'), new Uint8Array([0x00]), uaPublic, asPublic);
  const ikm = await hmacSha256(prkKey, concatBytes(keyInfo, new Uint8Array([0x01])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cekInfo = concatBytes(textEncoder.encode('Content-Encoding: aes128gcm'), new Uint8Array([0x00, 0x01]));
  const cek = (await hmacSha256(prk, cekInfo)).slice(0, 16);
  const nonceInfo = concatBytes(textEncoder.encode('Content-Encoding: nonce'), new Uint8Array([0x00, 0x01]));
  const nonce = (await hmacSha256(prk, nonceInfo)).slice(0, 12);

  // One record: plaintext || 0x02, AES-128-GCM, nonce XOR seq 0 = nonce.
  const cekKey = await crypto.subtle.importKey('raw', cek as BufferSource, { name: 'AES-GCM' }, false, ['encrypt']);
  const record = concatBytes(payloadBytes, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce as BufferSource, tagLength: 128 }, cekKey, record as BufferSource),
  );

  // RFC 8188 §2.1 header: salt(16) || rs(uint32 BE) || idlen(1) || keyid.
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concatBytes(header, ciphertext);
}

// ------------------------------------------------------------ sending
export interface PushSubscriptionRow {
  id: string;
  organization_id: string;
  endpoint: string;
  p256dh_key: string;
  auth_key: string;
}

/**
 * Deliver one encrypted payload to one subscription endpoint.
 * Returns the push service's HTTP status; throws only on local
 * failures (bad subscription material, invalid endpoint, network).
 * The endpoint passes the same URL-level SSRF rules as every other
 * outbound fetch in this edition (src/providers.ts) — real push
 * services are public https origins on the default port.
 */
export async function sendPushMessage(
  env: Env,
  config: PushConfig,
  subscription: PushSubscriptionRow,
  payload: string,
): Promise<number> {
  assertPublicUrl(subscription.endpoint, env);
  const body = await encryptPushPayload(payload, subscription.p256dh_key, subscription.auth_key);
  const authorization = await buildVapidAuthorization(config, subscription.endpoint);
  // CF-8a: the network exit goes through the ONE egress gateway
  // (deliverWebPush in src/egress.ts), which re-loads the endpoint
  // from D1 by subscription id + organization and audits before
  // connecting. This module keeps the RFC 8291/8292 crypto and the
  // payload policy; it no longer calls fetch() itself.
  return deliverWebPush(
    env,
    {
      organizationId: subscription.organization_id,
      actorType: 'system',
      actorId: subscription.id,
      purpose: 'web_push_delivery',
    },
    { subscriptionId: subscription.id, organizationId: subscription.organization_id, body, authorization },
  );
}

/**
 * The typed web_push operation (design §1.1/§1.5C): the caller names
 * a subscription and an event type — never an endpoint, never a
 * payload. The gateway loads the endpoint from D1; the payload is
 * the closed generic event text. Cross-organization subscription
 * ids resolve to nothing and send nothing.
 */
export async function sendWebPush(
  env: Env,
  input: { subscriptionId: string; organizationId: string; eventType: PushEventType },
): Promise<{ status: 'sent' | 'unconfigured' | 'not_found'; httpStatus?: number }> {
  const config = await getPushConfig(env);
  if (!config) return { status: 'unconfigured' };
  const sub = await env.DB
    .prepare('SELECT id, organization_id, endpoint, p256dh_key, auth_key FROM push_subscriptions WHERE id = ? AND organization_id = ?')
    .bind(input.subscriptionId, input.organizationId)
    .first<PushSubscriptionRow>();
  if (!sub) return { status: 'not_found' };
  const httpStatus = await sendPushMessage(env, config, sub, buildPushPayload(input.eventType));
  return { status: 'sent', httpStatus };
}

export interface PushDeliveryResult {
  status: 'unconfigured' | 'no_subscriptions' | 'done';
  sent: number;
  removed: number;
  failed: number;
}

/** Per-event fan-out cap: one Worker invocation has 50 subrequests on
 * the Free plan and the event's own path (cron fetch, Workflow step)
 * already spent some — deliveries beyond the cap are reported in the
 * audit entry as truncated, never silently dropped. */
export const MAX_PUSH_SUBSCRIPTIONS_PER_EVENT = 40;

/**
 * Send one generic event to all of an organization's subscriptions.
 * Subscriptions the push service reports as gone (404/410) are
 * deleted; other failures are counted, never retried inline (the
 * claim markers prevent re-sends) and never thrown — push is
 * best-effort and must not break the cron run or Workflow step that
 * triggered it.
 */
export async function sendPushToOrg(
  env: Env,
  organizationId: string,
  type: PushEventType,
): Promise<PushDeliveryResult> {
  const db = env.DB;
  const config = await getPushConfig(env);
  if (!config) {
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'push.skipped',
      entityType: 'push',
      entityId: type,
      metadata: { reason: 'unconfigured', type },
    }).catch(() => undefined);
    return { status: 'unconfigured', sent: 0, removed: 0, failed: 0 };
  }
  const { results } = await db
    .prepare('SELECT id, organization_id, endpoint, p256dh_key, auth_key FROM push_subscriptions WHERE organization_id = ? ORDER BY created_at ASC')
    .bind(organizationId)
    .all<PushSubscriptionRow>();
  if (results.length === 0) return { status: 'no_subscriptions', sent: 0, removed: 0, failed: 0 };
  const truncated = results.length > MAX_PUSH_SUBSCRIPTIONS_PER_EVENT;
  const targets = truncated ? results.slice(0, MAX_PUSH_SUBSCRIPTIONS_PER_EVENT) : results;
  const payload = buildPushPayload(type);
  let sent = 0;
  let removed = 0;
  let failed = 0;
  for (const sub of targets) {
    try {
      const status = await sendPushMessage(env, config, sub, payload);
      if (status >= 200 && status < 300) {
        sent += 1;
      } else if (status === 404 || status === 410) {
        await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
        removed += 1;
        await appendAudit(db, {
          organizationId,
          actorType: 'system',
          action: 'push.subscription_removed',
          entityType: 'push_subscription',
          entityId: sub.id,
          metadata: { status, type },
        }).catch(() => undefined);
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }
  await appendAudit(db, {
    organizationId,
    actorType: 'system',
    action: 'push.delivered',
    entityType: 'push',
    entityId: type,
    metadata: { type, sent, removed, failed, subscriptions: results.length, ...(truncated ? { truncated: true } : {}) },
  }).catch(() => undefined);
  return { status: 'done', sent, removed, failed };
}

// ------------------------------------------------- claim-then-send events
// CF-6 moved the claim-then-fan-out entry points (notifyWatchAlert,
// notifyMissionTerminal, notifyStepApproval) to src/pushqueue.ts: an
// event still claims its one-shot marker first (same conditional
// UPDATEs, same at-most-once contract), but delivery now goes through
// the Queues fan-out when the PUSH_QUEUE binding exists, with this
// module's sendPushToOrg as the named synchronous fallback. This
// module keeps the wire protocol (VAPID + aes128gcm), the single
// send (sendPushMessage — also what the queue consumer calls) and the
// CF-3 synchronous fan-out (sendPushToOrg).
