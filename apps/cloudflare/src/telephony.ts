import { HttpError, type ApiKeyContext } from './auth.js';
import { recordTelephonyCallInteraction } from './caller-profile.js';
import { getCoreBalance, requireMinutes, type CoreCallType } from './core.js';
import { appendAudit, newId, nowIso } from './db.js';
import { callZadarmaApi } from './egress.js';
import { getTelephonySettings, type TelephonySettings } from './numbers.js';
import type { Env } from './providers.js';
import { resolveZadarmaCredentials, zadarmaConfiguredFor } from './vault.js';
import { makeZadarmaClient, ZadarmaError } from './zadarma.js';
import { zadarmaSenderIpGate } from './zadarma-net.js';

/**
 * CF-14 STAGE 1 — CALLING on Zadarma webhooks (owner requirement
 * 2026-12-18: calling across the whole family; plan:
 * ~/workspace/proactivity/CF14-ZADARMA-dzwonienie-plan-2026-12-18.md).
 *
 * Everything here lives in CORE on Cloudflare at zero standing
 * cost. HALO owns no Zadarma credentials and never will — it reads
 * this registry through the CORE API and its secretary scenario
 * is the IVR state machine below.
 *
 * The wire protocol follows the provider's official API
 * documentation (read 2026-12-18, zadarma.com/en/support/api/):
 *
 *  - Notifications arrive as POST form data at ONE url; the url
 *    itself is validated by echoing the `zd_echo` parameter back
 *    verbatim (GET or POST).
 *  - When API keys are issued, each notification carries a
 *    `Signature` header: base64( hex( HMAC-SHA1( secret,
 *    field-concatenation ) ) ), the concatenation depending on the
 *    event type (table in signatureDataFor). The official PHP
 *    examples encode the hex digest; some client libraries encode
 *    the raw digest — both encodings are accepted, because both
 *    are the same HMAC under the same secret; anything else is
 *    rejected BEFORE any registry write. No signature, no
 *    processing, no exceptions. A second, configurable layer
 *    rejects POST notifications whose CF-Connecting-IP falls
 *    outside the provider's sender range (default
 *    185.45.152.40/30, Worker var ZADARMA_WEBHOOK_IP_ALLOWLIST)
 *    before the signature is even computed — see the allowlist
 *    section below; it never replaces the signature.
 *  - NOTIFY_START / NOTIFY_IVR answers steer the live call with
 *    ONE JSON instruction: ivr_play (a PBX audio file id),
 *    ivr_saydigits / ivr_saynumber (language pl supported),
 *    wait_dtmf, redirect (+ rewrite_forward_number), hangup.
 *    The protocol has NO free-text TTS: spoken menu text is a
 *    file the owner generates/uploads in the Zadarma PBX panel
 *    and registers in telephony_settings (ivr_menu_file_id etc.).
 *    Without a file id CORE still runs the full DTMF logic and
 *    speaks DATA (numbers/digits), it just cannot speak prose —
 *    the status surface says so instead of pretending.
 *
 * Minutes: an answered call settles its provider-reported
 * duration into core_minutes_ledger exactly like a voice session
 * (kind 'session_charge', agent pool first, then the pack pool of
 * the same call type, overage recorded) under session_id
 * 'zadarma:<pbx_call_id>' — the ledger's unique (session_id,
 * pool) index plus the call row's settled_at make a redelivered
 * NOTIFY_END settle exactly once. Prices and pool sizes are NOT
 * touched here; the gate for outbound calls is core.requireMinutes
 * (hard 402 on exhaustion).
 *
 * Stage 1 is IVR + DTMF. It is NOT a free-form voice conversation
 * (that is stage 2, the media half — see the plan). Nothing in
 * this module claims otherwise.
 */

export const ZADARMA_WEBHOOK_PATH = '/v1/telephony/zadarma/webhook';
export const TELEPHONY_STAGE = 'stage1_ivr_dtmf';

// ------------------------------------------------------------ signatures
async function hmacSha1(secret: string, data: string): Promise<{ hex: string; raw: Uint8Array }> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
  return { hex: [...raw].map((x) => x.toString(16).padStart(2, '0')).join(''), raw };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The documented per-event signature string (fields concatenated
 * with NO separator). Null for event types this webhook does not
 * serve (lookup/tracking/SMS notifications use a different rule
 * and a different url in the provider panel). */
export function zadarmaSignatureData(evt: Pick<ZadarmaWebhookEvent, 'event' | 'callerId' | 'calledDid' | 'destination' | 'internal' | 'callStart' | 'pbxCallId' | 'callIdWithRec'>): string | null {
  const s = (v: string | null): string => v ?? '';
  switch (evt.event) {
    case 'NOTIFY_START':
    case 'NOTIFY_INTERNAL':
    case 'NOTIFY_END':
    case 'NOTIFY_IVR':
      return s(evt.callerId) + s(evt.calledDid) + s(evt.callStart);
    case 'NOTIFY_ANSWER':
      return s(evt.callerId) + s(evt.destination) + s(evt.callStart);
    case 'NOTIFY_OUT_START':
    case 'NOTIFY_OUT_END':
      return s(evt.internal) + s(evt.destination) + s(evt.callStart);
    case 'NOTIFY_RECORD':
      return s(evt.pbxCallId) + s(evt.callIdWithRec);
    default:
      return null;
  }
}

export async function verifyZadarmaWebhookSignature(secret: string, data: string, signature: string | null): Promise<boolean> {
  if (!signature) return false;
  const { hex, raw } = await hmacSha1(secret, data);
  return timingSafeEqual(signature, btoa(hex)) || timingSafeEqual(signature, bytesToBase64(raw));
}

// ------------------------------------------------------------ sender-IP allowlist
// The allowlist itself (config parsing + CIDR matching) lives in
// src/zadarma-net.ts so numbers.ts can report it without an
// import cycle; it is re-exported here as part of the telephony
// surface. Enforcement is in handleZadarmaWebhook below: a POST
// notification from outside the provider's sender range is
// rejected BEFORE the signature is computed — the signature
// remains the primary gate and is always verified afterwards.
export { ZADARMA_WEBHOOK_DEFAULT_IP_ALLOWLIST, ipMatchesCidr, zadarmaSenderIpGate, zadarmaWebhookIpAllowlist, type ZadarmaIpAllowlist } from './zadarma-net.js';

// ------------------------------------------------------------ event parsing
export interface ZadarmaWebhookEvent {
  event: string;
  pbxCallId: string | null;
  callerId: string | null;
  calledDid: string | null;
  destination: string | null;
  internal: string | null;
  callStart: string | null;
  durationSeconds: number | null;
  disposition: string | null;
  callIdWithRec: string | null;
  waitDtmf: { name: string | null; digits: string | null; defaultBehaviour: boolean } | null;
  ivrSaydigits: string | null;
  ivrSaynumber: string | null;
  raw: Record<string, string>;
}

export function parseZadarmaWebhook(params: Record<string, string>): ZadarmaWebhookEvent {
  const get = (k: string): string | null => {
    const v = params[k];
    return typeof v === 'string' && v !== '' ? v : null;
  };
  const dtmfName = get('wait_dtmf[name]');
  const dtmfDigits = get('wait_dtmf[digits]');
  const dtmfDefault = get('wait_dtmf[default_behaviour]');
  const durationRaw = get('duration');
  const duration = durationRaw !== null && /^\d+$/.test(durationRaw) ? Number(durationRaw) : null;
  return {
    event: get('event') ?? '',
    pbxCallId: get('pbx_call_id'),
    callerId: get('caller_id'),
    calledDid: get('called_did'),
    destination: get('destination'),
    internal: get('internal'),
    callStart: get('call_start'),
    durationSeconds: duration,
    disposition: get('disposition'),
    callIdWithRec: get('call_id_with_rec'),
    waitDtmf: dtmfName !== null || dtmfDigits !== null || dtmfDefault !== null ? { name: dtmfName, digits: dtmfDigits, defaultBehaviour: dtmfDefault === '1' } : null,
    ivrSaydigits: get('ivr_saydigits'),
    ivrSaynumber: get('ivr_saynumber'),
    raw: params,
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------ call-type classification
/** Which minute pool a call burns: the COUNTERPARTY number's type
 * (the destination for outbound, the caller for inbound) — the
 * same semantics as a session declared by the telephony bridge.
 * Polish numbering-plan heuristic, documented as such: toll-free
 * and geographic area codes are landline; the mobile prefix
 * ranges are mobile; any other Polish number defaults to mobile
 * (non-geographic PL numbers are overwhelmingly mobile/virtual);
 * short numbers are PBX internals (landline); foreign numbers
 * default to mobile. The pool consequence of a misclassification
 * is bounded: both pools belong to the same organization and an
 * overage is recorded, never hidden. */
const PL_MOBILE_PREFIX2 = new Set(['45', '50', '51', '53', '57', '60', '66', '69', '72', '73', '78', '79', '88']);
const PL_GEO_PREFIX2 = new Set([
  '12', '13', '14', '15', '16', '17', '22', '23', '24', '25', '29', '32', '33', '34', '41', '42', '43', '44', '46', '48', '52', '54', '55', '56', '58', '59', '61', '62', '63', '65', '67', '68', '71', '74', '75', '76', '77', '81', '82', '83', '84', '85', '86', '87', '89', '95',
]);

export function classifyPhoneCallType(rawNumber: string | null): CoreCallType {
  if (!rawNumber) return 'landline';
  const digits = rawNumber.replace(/\D/g, '');
  if (digits === '') return 'landline';
  if (digits.length <= 6) return 'landline';
  const national = digits.startsWith('48') && digits.length === 11 ? digits.slice(2) : digits;
  if (national.startsWith('800')) return 'landline';
  if (digits.startsWith('48') && digits.length === 11) {
    const prefix2 = national.slice(0, 2);
    if (PL_MOBILE_PREFIX2.has(prefix2)) return 'mobile';
    if (PL_GEO_PREFIX2.has(prefix2)) return 'landline';
    return 'mobile';
  }
  return 'mobile';
}

// ------------------------------------------------------------ registry
export interface TelephonyCallRow {
  id: string;
  organization_id: string | null;
  provider: string;
  pbx_call_id: string;
  direction: 'inbound' | 'outbound';
  caller_id: string | null;
  called_did: string | null;
  destination: string | null;
  internal_ext: string | null;
  call_start: string | null;
  answered_at: string | null;
  ended_at: string | null;
  duration_seconds: number | null;
  disposition: string | null;
  status: string;
  call_type: string | null;
  person_id: string | null;
  recognition: string;
  ivr_state: string | null;
  ivr_json: string;
  call_id_with_rec: string | null;
  settled_minutes: number | null;
  settled_at: string | null;
  created_at: string;
  updated_at: string;
}

const digitsOnly = (v: string | null): string => (v ?? '').replace(/\D/g, '');

async function resolveOrgByInboundNumber(db: D1Database, calledDid: string | null): Promise<{ organizationId: string; personId: string | null; recognition: string } | null> {
  if (!calledDid) return null;
  const row = await db
    .prepare("SELECT organization_id, person_id FROM phone_numbers WHERE provider = 'zadarma' AND number = ? AND status = 'active' ORDER BY (role = 'core_main') DESC, created_at ASC LIMIT 1")
    .bind(calledDid)
    .first<{ organization_id: string; person_id: string | null }>();
  if (!row) return null;
  return { organizationId: row.organization_id, personId: row.person_id, recognition: row.person_id ? 'known_person' : 'registered_number' };
}

async function resolveOrgByOutboundIdentity(db: D1Database, evt: ZadarmaWebhookEvent): Promise<string | null> {
  if (evt.callerId) {
    const row = await db
      .prepare("SELECT organization_id FROM phone_numbers WHERE provider = 'zadarma' AND number = ? AND status = 'active' LIMIT 1")
      .bind(evt.callerId)
      .first<{ organization_id: string }>();
    if (row) return row.organization_id;
  }
  if (evt.internal) {
    const row = await db
      .prepare('SELECT organization_id FROM telephony_settings WHERE sip_id = ? OR ivr_owner_extension = ? LIMIT 1')
      .bind(evt.internal, evt.internal)
      .first<{ organization_id: string }>();
    if (row) return row.organization_id;
  }
  return null;
}

/** Recognition ONLY (CF-14 §7): a matching number raises the
 * caller to 'known_person' for display and for the case registry;
 * it authorizes NO action — actions require the PIN. Sources, in
 * order: a registry number assigned to a person (their own CORE
 * number calling in), then an explicit contact phone fact. */
async function recognizeCaller(db: D1Database, organizationId: string, callerId: string | null): Promise<{ personId: string | null; recognition: string }> {
  if (!callerId) return { personId: null, recognition: 'unknown' };
  const byNumber = await db
    .prepare("SELECT person_id FROM phone_numbers WHERE organization_id = ? AND provider = 'zadarma' AND number = ? AND person_id IS NOT NULL AND status = 'active' LIMIT 1")
    .bind(organizationId, callerId)
    .first<{ person_id: string }>();
  if (byNumber) return { personId: byNumber.person_id, recognition: 'known_person' };
  const byFact = await db
    .prepare(
      "SELECT person_id FROM person_facts WHERE organization_id = ? AND category = 'contact' AND predicate = 'phone' AND normalized_value = ? AND status = 'active' LIMIT 1",
    )
    .bind(organizationId, digitsOnly(callerId))
    .first<{ person_id: string }>();
  if (byFact) return { personId: byFact.person_id, recognition: 'known_person' };
  return { personId: null, recognition: 'unknown' };
}

async function upsertCall(db: D1Database, evt: ZadarmaWebhookEvent, organizationId: string | null): Promise<TelephonyCallRow | null> {
  if (!evt.pbxCallId) return null;
  const existing = await db.prepare('SELECT * FROM telephony_calls WHERE pbx_call_id = ?').bind(evt.pbxCallId).first<TelephonyCallRow>();
  if (existing) {
    if (organizationId && !existing.organization_id) {
      await db.prepare('UPDATE telephony_calls SET organization_id = ?, updated_at = ? WHERE id = ?').bind(organizationId, nowIso(), existing.id).run();
      existing.organization_id = organizationId;
    }
    return existing;
  }
  const now = nowIso();
  const direction = evt.event.startsWith('NOTIFY_OUT') ? 'outbound' : 'inbound';
  const id = newId();
  await db
    .prepare(
      `INSERT OR IGNORE INTO telephony_calls (id, organization_id, provider, pbx_call_id, direction, caller_id, called_did, destination, internal_ext, call_start, status, recognition, ivr_state, raw_json, created_at, updated_at)
       VALUES (?, ?, 'zadarma', ?, ?, ?, ?, ?, ?, ?, 'ringing', 'unknown', NULL, ?, ?, ?)`,
    )
    .bind(id, organizationId, evt.pbxCallId, direction, evt.callerId, evt.calledDid, evt.destination, evt.internal, evt.callStart, JSON.stringify(evt.raw), now, now)
    .run();
  return db.prepare('SELECT * FROM telephony_calls WHERE pbx_call_id = ?').bind(evt.pbxCallId).first<TelephonyCallRow>();
}

async function patchCall(db: D1Database, callId: string, patch: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(patch);
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  await db
    .prepare(`UPDATE telephony_calls SET ${sets}, updated_at = ? WHERE id = ?`)
    .bind(...keys.map((k) => patch[k] as string | number | null), nowIso(), callId)
    .run();
}

// ------------------------------------------------------------ minute settlement
/** Settle an answered call's provider-reported duration into the
 * minute pools — the same allocation as endCoreSession (agent
 * pool first, then the pack sub-pool of the same call type,
 * overage recorded in the row detail and clamped by the derived
 * balance). Idempotent twice over: settled_at on the call row and
 * the ledger's (session_id, pool) unique index. */
export async function settleTelephonyCall(db: D1Database, call: TelephonyCallRow): Promise<{ settledMinutes: number }> {
  if (!call.organization_id || call.settled_at || call.disposition !== 'answered' || !call.duration_seconds || call.duration_seconds <= 0) {
    return { settledMinutes: call.settled_minutes ?? 0 };
  }
  const minutes = Math.max(1, Math.ceil(call.duration_seconds / 60));
  const counterparty = call.direction === 'outbound' ? call.destination : call.caller_id;
  const callType = classifyPhoneCallType(counterparty);
  const before = await getCoreBalance(db, call.organization_id);
  const poolBefore = before.pools[callType];
  const agentPart = Math.min(minutes, Math.max(0, poolBefore.agent_limit - poolBefore.agent_used));
  const packPart = Math.min(minutes - agentPart, Math.max(0, poolBefore.pack_limit - poolBefore.pack_used));
  const overage = minutes - agentPart - packPart;
  const sessionId = `zadarma:${call.pbx_call_id}`;
  const detail = JSON.stringify({
    source: 'zadarma_webhook',
    pbx_call_id: call.pbx_call_id,
    direction: call.direction,
    duration_seconds: call.duration_seconds,
    call_type: callType,
    allocation: { agent: agentPart, pack: packPart, overage },
  });
  const now = nowIso();
  if (agentPart > 0) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, detail_json, created_at)
         VALUES (?, ?, ?, 'session_charge', 'agent', ?, ?, ?, ?)`,
      )
      .bind(newId(), call.organization_id, sessionId, callType, agentPart, detail, now)
      .run();
  }
  if (packPart > 0) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, detail_json, created_at)
         VALUES (?, ?, ?, 'session_charge', 'pack', ?, ?, ?, ?)`,
      )
      .bind(newId(), call.organization_id, sessionId, callType, packPart, detail, now)
      .run();
  }
  await patchCall(db, call.id, { settled_minutes: minutes, settled_at: now, call_type: callType });
  return { settledMinutes: minutes };
}

// ------------------------------------------------------------ PIN (CF-14 §7)
const PIN_MAX_FAILURES = 3;
const PIN_LOCK_MINUTES = 15;

export async function telephonyPinHash(env: Env, organizationId: string, pin: string): Promise<string> {
  const material = env.PEOPLE_HMAC_KEY ?? 'core-telephony-pin-dev-fallback';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(material), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`telephony-pin:${organizationId}:${pin}`)));
  return [...raw].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export async function setTelephonyPin(env: Env, organizationId: string, personId: string, pin: string): Promise<void> {
  if (!/^\d{4,6}$/.test(pin)) throw new HttpError(400, 'invalid_pin', 'PIN must be 4 to 6 digits');
  const db = env.DB;
  const person = await db.prepare('SELECT id FROM persons WHERE organization_id = ? AND id = ?').bind(organizationId, personId).first<{ id: string }>();
  if (!person) throw new HttpError(404, 'person_not_found', 'No such person in this organization');
  const hash = await telephonyPinHash(env, organizationId, pin);
  const clash = await db.prepare('SELECT person_id FROM telephony_pins WHERE organization_id = ? AND pin_hash = ?').bind(organizationId, hash).first<{ person_id: string }>();
  if (clash && clash.person_id !== personId) throw new HttpError(409, 'pin_in_use', 'This PIN already belongs to another person in the organization — PINs must be unique per organization');
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO telephony_pins (id, organization_id, person_id, pin_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(organization_id, person_id) DO UPDATE SET pin_hash = excluded.pin_hash, updated_at = excluded.updated_at`,
    )
    .bind(newId(), organizationId, personId, hash, now, now)
    .run();
}

export async function clearTelephonyPin(env: Env, organizationId: string, personId: string): Promise<{ removed: boolean }> {
  const res = await env.DB.prepare('DELETE FROM telephony_pins WHERE organization_id = ? AND person_id = ?').bind(organizationId, personId).run();
  return { removed: (res.meta.changes ?? 0) > 0 };
}

interface PinAttemptRow {
  failed_count: number;
  locked_until: string | null;
}

async function pinAttemptState(db: D1Database, organizationId: string, callerId: string): Promise<PinAttemptRow> {
  const row = await db
    .prepare('SELECT failed_count, locked_until FROM telephony_pin_attempts WHERE organization_id = ? AND caller_id = ?')
    .bind(organizationId, callerId)
    .first<PinAttemptRow>();
  return row ?? { failed_count: 0, locked_until: null };
}

export async function verifyTelephonyPin(
  env: Env,
  organizationId: string,
  callerId: string,
  pin: string,
): Promise<{ ok: true; personId: string } | { ok: false; reason: 'locked' | 'invalid'; attemptsLeft: number }> {
  const db = env.DB;
  const state = await pinAttemptState(db, organizationId, callerId);
  const now = new Date();
  if (state.locked_until && new Date(state.locked_until).getTime() > now.getTime()) {
    return { ok: false, reason: 'locked', attemptsLeft: 0 };
  }
  const hash = await telephonyPinHash(env, organizationId, pin);
  const row = await db.prepare('SELECT person_id FROM telephony_pins WHERE organization_id = ? AND pin_hash = ?').bind(organizationId, hash).first<{ person_id: string }>();
  const nowIsoStr = now.toISOString();
  if (row) {
    await db
      .prepare(
        `INSERT INTO telephony_pin_attempts (organization_id, caller_id, failed_count, locked_until, updated_at) VALUES (?, ?, 0, NULL, ?)
         ON CONFLICT(organization_id, caller_id) DO UPDATE SET failed_count = 0, locked_until = NULL, updated_at = excluded.updated_at`,
      )
      .bind(organizationId, callerId, nowIsoStr)
      .run();
    return { ok: true, personId: row.person_id };
  }
  const failed = (state.locked_until && new Date(state.locked_until).getTime() <= now.getTime() ? 0 : state.failed_count) + 1;
  const lockedUntil = failed >= PIN_MAX_FAILURES ? new Date(now.getTime() + PIN_LOCK_MINUTES * 60_000).toISOString() : null;
  await db
    .prepare(
      `INSERT INTO telephony_pin_attempts (organization_id, caller_id, failed_count, locked_until, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(organization_id, caller_id) DO UPDATE SET failed_count = excluded.failed_count, locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
    )
    .bind(organizationId, callerId, failed, lockedUntil, nowIsoStr)
    .run();
  return { ok: false, reason: lockedUntil ? 'locked' : 'invalid', attemptsLeft: Math.max(0, PIN_MAX_FAILURES - failed) };
}

// ------------------------------------------------------------ cases
async function createCaseOnce(db: D1Database, call: TelephonyCallRow, kind: 'case' | 'callback_request', note: string): Promise<void> {
  const existing = await db.prepare('SELECT id FROM telephony_cases WHERE call_id = ? AND kind = ? LIMIT 1').bind(call.id, kind).first<{ id: string }>();
  if (existing) return;
  const now = nowIso();
  // Sprawa osoby (K1, migracja 0038): sprawa dziedziczy osobę
  // z rozpoznania połączenia — przestaje być sprawą „numeru".
  await db
    .prepare('INSERT INTO telephony_cases (id, organization_id, call_id, caller_id, kind, status, note, call_id_with_rec, person_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(newId(), call.organization_id, call.id, call.caller_id, kind, 'new', note, call.call_id_with_rec, call.person_id, now, now)
    .run();
}

export async function listTelephonyCases(db: D1Database, organizationId: string, status?: string): Promise<Record<string, unknown>[]> {
  const { results } = status
    ? await db.prepare('SELECT * FROM telephony_cases WHERE organization_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100').bind(organizationId, status).all<Record<string, unknown>>()
    : await db.prepare('SELECT * FROM telephony_cases WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100').bind(organizationId).all<Record<string, unknown>>();
  return results;
}

export async function setTelephonyCaseStatus(db: D1Database, organizationId: string, caseId: string, status: string): Promise<Record<string, unknown>> {
  if (status !== 'new' && status !== 'seen' && status !== 'done') throw new HttpError(400, 'invalid_status', "status must be 'new', 'seen' or 'done'");
  const res = await db.prepare('UPDATE telephony_cases SET status = ?, updated_at = ? WHERE organization_id = ? AND id = ?').bind(status, nowIso(), organizationId, caseId).run();
  if ((res.meta.changes ?? 0) === 0) throw new HttpError(404, 'case_not_found', 'No such case in this organization');
  const row = await db.prepare('SELECT * FROM telephony_cases WHERE id = ?').bind(caseId).first<Record<string, unknown>>();
  return row!;
}

export async function listTelephonyCalls(db: D1Database, organizationId: string): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare('SELECT * FROM telephony_calls WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
    .bind(organizationId)
    .all<Record<string, unknown>>();
  return results;
}

/** Recording links for a case's call — fetched live from the
 * provider through the one egress (links are short-lived, so
 * they are never stored). */
export async function telephonyCaseRecordingLinks(env: Env, key: ApiKeyContext, caseId: string): Promise<{ links: string[]; call_id_with_rec: string }> {
  const db = env.DB;
  const row = await db
    .prepare('SELECT call_id_with_rec FROM telephony_cases WHERE organization_id = ? AND id = ?')
    .bind(key.organizationId, caseId)
    .first<{ call_id_with_rec: string | null }>();
  if (!row) throw new HttpError(404, 'case_not_found', 'No such case in this organization');
  if (!row.call_id_with_rec) throw new HttpError(409, 'no_recording', 'This case has no recording reference (the call was not recorded, or NOTIFY_RECORD has not arrived)');
  const client = makeZadarmaClient(async (req) => {
    const res = await callZadarmaApi(env, { organizationId: key.organizationId, actorType: 'api_key', actorId: key.keyId, purpose: 'telephony_recording' }, req);
    return { httpStatus: res.httpStatus, json: res.json };
  });
  try {
    const links = await client.recordRequest({ callId: row.call_id_with_rec, lifetimeSeconds: 1800 });
    return { links, call_id_with_rec: row.call_id_with_rec };
  } catch (e) {
    if (e instanceof ZadarmaError) throw new HttpError(502, `zadarma_${e.code}`, e.message);
    throw e;
  }
}

// ------------------------------------------------------------ IVR (secretary scenario)
type IvrResponse = Record<string, unknown>;

function menuResponse(settings: TelephonySettings): IvrResponse {
  return {
    ...(settings.ivr_menu_file_id ? { ivr_play: settings.ivr_menu_file_id } : {}),
    wait_dtmf: { timeout: 6, attempts: 2, maxdigits: 1, name: 'main_menu', default: 'hangup' },
  };
}

function pinPromptResponse(settings: TelephonySettings): IvrResponse {
  return {
    ...(settings.ivr_pin_file_id ? { ivr_play: settings.ivr_pin_file_id } : {}),
    wait_dtmf: { timeout: 12, attempts: 1, maxdigits: 6, name: 'pin', default: 'hangup' },
  };
}

async function ivrOnStart(env: Env, call: TelephonyCallRow): Promise<IvrResponse> {
  if (!call.organization_id) return {};
  const settings = await getTelephonySettings(env.DB, call.organization_id);
  await patchCall(env.DB, call.id, { ivr_state: 'menu' });
  return menuResponse(settings);
}

/** The secretary scenario. Menu (per the approved plan):
 *  1 = leave a case, 2 = status (PIN-gated, spoken from real CORE
 *  data: remaining minutes, then the count of new cases),
 *  0 = connect with the owner (redirect to the owner's PBX
 *  extension with the forwarding number rewritten; when that is
 *  not configured, a callback-request case — named honestly in
 *  the case note, never a fake connection). */
async function ivrStep(env: Env, call: TelephonyCallRow, evt: ZadarmaWebhookEvent): Promise<IvrResponse> {
  const db = env.DB;
  if (!call.organization_id) return {};
  const settings = await getTelephonySettings(db, call.organization_id);
  const ivrData = ((): Record<string, unknown> => {
    try {
      return JSON.parse(call.ivr_json || '{}') as Record<string, unknown>;
    } catch {
      return {};
    }
  })();

  if (evt.waitDtmf?.name === 'main_menu') {
    const digits = evt.waitDtmf.digits ?? '';
    if (digits === '1') {
      await createCaseOnce(db, call, 'case', 'Sprawa zostawiona telefonicznie (IVR: cyfra 1).');
      await patchCall(db, call.id, { ivr_state: 'case_left' });
      return { ...(settings.ivr_case_file_id ? { ivr_play: settings.ivr_case_file_id } : {}), hangup: 1 };
    }
    if (digits === '2') {
      await patchCall(db, call.id, { ivr_state: 'pin' });
      return pinPromptResponse(settings);
    }
    if (digits === '0') {
      if (settings.owner_forward_number && settings.ivr_owner_extension) {
        await patchCall(db, call.id, { ivr_state: 'forwarded' });
        return { redirect: settings.ivr_owner_extension, rewrite_forward_number: settings.owner_forward_number, return_timeout: 20 };
      }
      await createCaseOnce(db, call, 'callback_request', 'Prośba o oddzwonienie (IVR: cyfra 0; przekierowanie do właściciela nieskonfigurowane — brak numeru/rozszerzenia w ustawieniach telefonii).');
      await patchCall(db, call.id, { ivr_state: 'case_left' });
      return { ...(settings.ivr_case_file_id ? { ivr_play: settings.ivr_case_file_id } : {}), hangup: 1 };
    }
    if (ivrData['menu_retries'] === 1) {
      await patchCall(db, call.id, { ivr_state: 'done' });
      return { hangup: 1 };
    }
    await patchCall(db, call.id, { ivr_state: 'menu', ivr_json: JSON.stringify({ ...ivrData, menu_retries: 1 }) });
    return menuResponse(settings);
  }

  if (evt.waitDtmf?.name === 'pin') {
    const digits = evt.waitDtmf.digits ?? '';
    const verdict = await verifyTelephonyPin(env, call.organization_id, call.caller_id ?? '', digits);
    if (!verdict.ok) {
      if (verdict.reason === 'locked' || verdict.attemptsLeft <= 0) {
        await patchCall(db, call.id, { ivr_state: 'pin_locked' });
        return { hangup: 1 };
      }
      return pinPromptResponse(settings);
    }
    const balance = await getCoreBalance(db, call.organization_id);
    const casesRow = await db
      .prepare("SELECT COUNT(*) AS n FROM telephony_cases WHERE organization_id = ? AND status = 'new'")
      .bind(call.organization_id)
      .first<{ n: number }>();
    const statusData = { status_minutes: balance.minutes_remaining, status_cases: casesRow?.n ?? 0 };
    await patchCall(db, call.id, { ivr_state: 'status_minutes', person_id: verdict.personId, recognition: 'known_person', ivr_json: JSON.stringify(statusData) });
    return { ivr_saynumber: String(statusData.status_minutes), language: 'pl' };
  }

  if (evt.ivrSaynumber === 'COMPLETE' || evt.ivrSaydigits === 'COMPLETE') {
    if (call.ivr_state === 'status_minutes') {
      await patchCall(db, call.id, { ivr_state: 'status_cases' });
      return { ivr_saynumber: String(typeof ivrData['status_cases'] === 'number' ? ivrData['status_cases'] : 0), language: 'pl' };
    }
    if (call.ivr_state === 'status_cases') {
      await patchCall(db, call.id, { ivr_state: 'done' });
      return { hangup: 1 };
    }
    return {};
  }

  if (!evt.waitDtmf && call.ivr_state === 'menu') return menuResponse(settings);
  return {};
}

// ------------------------------------------------------------ outbound callback
export interface CallbackInput {
  to: string;
  from?: string;
  sip?: string;
  predicted?: boolean;
  consent_basis?: string;
  consent_confirmed?: boolean;
  urgent?: boolean;
}

function warsawHour(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Warsaw', hour: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  return Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
}

/** Outbound call through the provider's callback method. Gates,
 * in order: provider configured (409) → consent + hour window
 * for ALERT-basis calls (403; a user_action call is the account
 * holder's own live instruction and is not window-bound) → an
 * outbound identity exists (a registered core_main number or the
 * configured SIP id; 409 — stage 1 never invents a caller id) →
 * the destination type's minute pool is not exhausted (402, the
 * shared requireMinutes gate). */
export async function requestTelephonyCallback(env: Env, key: ApiKeyContext, input: CallbackInput, now: Date = new Date()): Promise<Record<string, unknown>> {
  const db = env.DB;
  const organizationId = key.organizationId;
  const to = (input.to ?? '').replace(/[\s-]/g, '');
  if (!/^\+?\d{6,15}$/.test(to)) throw new HttpError(400, 'invalid_number', 'to must be a phone number in international format');
  if (!(await zadarmaConfiguredFor(env, organizationId))) {
    throw new HttpError(409, 'telephony_unconfigured', 'Zadarma API credentials are not set — no outbound call can be placed');
  }
  const basis = input.consent_basis === 'alert' ? 'alert' : 'user_action';
  if (basis === 'alert') {
    if (input.consent_confirmed !== true) {
      throw new HttpError(403, 'consent_required', 'An alert-basis voice call requires confirmed recipient consent (consent_confirmed: true)');
    }
    const hour = warsawHour(now);
    if ((hour < 7 || hour >= 22) && input.urgent !== true) {
      throw new HttpError(403, 'outside_alert_window', 'Alert-basis voice calls are limited to 07:00–22:00 Europe/Warsaw; pass urgent: true only for a genuinely urgent alert');
    }
  }
  const settings = await getTelephonySettings(db, organizationId);
  let from = typeof input.from === 'string' && input.from !== '' ? input.from.replace(/[\s-]/g, '') : null;
  if (from) {
    const registered = await db
      .prepare("SELECT id FROM phone_numbers WHERE organization_id = ? AND provider = 'zadarma' AND number = ? AND status = 'active' LIMIT 1")
      .bind(organizationId, from)
      .first<{ id: string }>();
    if (!registered) throw new HttpError(400, 'from_not_registered', 'from must be one of this organization\u2019s registered active Zadarma numbers');
  } else {
    const main = await db
      .prepare("SELECT number FROM phone_numbers WHERE organization_id = ? AND provider = 'zadarma' AND role = 'core_main' AND status = 'active' LIMIT 1")
      .bind(organizationId)
      .first<{ number: string }>();
    from = main?.number ?? settings.sip_id;
  }
  if (!from) {
    throw new HttpError(409, 'no_outbound_identity', 'No outbound identity: the organization has no active core_main number and no SIP id in telephony settings (ordering a number is a separate, owner-approved step)');
  }
  const callType = classifyPhoneCallType(to);
  await requireMinutes(db, organizationId, callType);
  const client = makeZadarmaClient(async (req) => {
    const res = await callZadarmaApi(env, { organizationId, actorType: 'api_key', actorId: key.keyId, purpose: 'telephony_callback' }, req);
    return { httpStatus: res.httpStatus, json: res.json };
  });
  let provider: Record<string, unknown>;
  try {
    provider = await client.callback({ from, to, ...(input.sip ?? settings.sip_id ? { sip: (input.sip ?? settings.sip_id) as string } : {}), ...(input.predicted ? { predicted: true } : {}) });
  } catch (e) {
    if (e instanceof ZadarmaError) throw new HttpError(502, `zadarma_${e.code}`, e.message);
    throw e;
  }
  const nowIsoStr = nowIso();
  const callId = newId();
  await db
    .prepare(
      `INSERT INTO telephony_calls (id, organization_id, provider, pbx_call_id, direction, caller_id, destination, call_start, status, call_type, recognition, raw_json, created_at, updated_at)
       VALUES (?, ?, 'zadarma', ?, 'outbound', ?, ?, ?, 'initiated', ?, 'unknown', ?, ?, ?)`,
    )
    .bind(callId, organizationId, `callback:${callId}`, from, to, nowIsoStr, callType, JSON.stringify({ via: 'callback_api', consent_basis: basis, urgent: input.urgent === true }), nowIsoStr, nowIsoStr)
    .run();
  await appendAudit(db, {
    organizationId,
    actorType: 'api_key',
    action: 'core.telephony_callback_requested',
    entityType: 'telephony_call',
    entityId: callId,
    metadata: { actor_key_id: key.keyId, to, from, call_type: callType, consent_basis: basis, urgent: input.urgent === true },
  }).catch(() => undefined);
  return { status: 'requested', call_id: callId, from, to, call_type: callType, consent_basis: basis, provider };
}

// ------------------------------------------------------------ webhook handler
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

/** The public webhook endpoint. Authentication is the provider
 * signature alone (there is no API key on this path, exactly like
 * the Stripe webhook). Order of operations is a security
 * invariant: echo → parse → resolve the secret → VERIFY → only
 * then dedupe, registry writes and IVR answers. */
export async function handleZadarmaWebhook(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const echo = url.searchParams.get('zd_echo');
  if (echo !== null) return new Response(echo, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (req.method === 'GET') return jsonResponse({ status: 'ok', webhook: 'zadarma', note: 'POST notifications here; the zd_echo check is answered verbatim.' });
  if (req.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);

  // Sender-IP allowlist (second layer, BEFORE the signature):
  // a POST notification from outside the provider's range is
  // rejected without touching the form, the secret or the
  // registry. The zd_echo handshake above stays open on purpose
  // — it returns only what the caller sent and is how the
  // provider panel validates the URL.
  const ipGate = zadarmaSenderIpGate(env, req);
  if (ipGate.checked && !ipGate.allowed) return jsonResponse({ error: 'sender_ip_not_allowed' }, 403);

  const form = await req.formData().catch(() => null);
  if (!form) return jsonResponse({ error: 'invalid_form' }, 400);
  const params: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (typeof v === 'string') params[k] = v;
  if (typeof params['zd_echo'] === 'string') {
    return new Response(params['zd_echo'], { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  const evt = parseZadarmaWebhook(params);
  if (!evt.event) return jsonResponse({ error: 'missing_event' }, 400);
  const signatureData = zadarmaSignatureData(evt);
  if (signatureData === null) return jsonResponse({ error: 'unsupported_event', event: evt.event }, 400);
  if (!evt.pbxCallId && evt.event !== 'NOTIFY_RECORD') return jsonResponse({ error: 'missing_pbx_call_id' }, 400);

  const db = env.DB;
  // Secret resolution: the env pair is account-global (the
  // deployment's own Zadarma account); without it, the candidate
  // organization comes from the dialed number and its vault row
  // supplies the secret. Either way an unconfigured deployment
  // answers 503 and verifies nothing.
  let secret: string | null = null;
  if (env.ZADARMA_API_KEY && env.ZADARMA_API_SECRET) {
    secret = env.ZADARMA_API_SECRET;
  } else {
    const byNumber = await resolveOrgByInboundNumber(db, evt.calledDid);
    const orgId = byNumber?.organizationId ?? (await resolveOrgByOutboundIdentity(db, evt));
    if (orgId) {
      const resolved = await resolveZadarmaCredentials(env, orgId);
      secret = resolved?.apiSecret ?? null;
    }
  }
  if (!secret) return jsonResponse({ status: 'telephony_unconfigured', note: 'Zadarma credentials are not set — the notification cannot be verified and was not processed.' }, 503);

  const signature = req.headers.get('Signature') ?? req.headers.get('X-Hub-Signature');
  const valid = await verifyZadarmaWebhookSignature(secret, signatureData, signature);
  if (!valid) return jsonResponse({ error: 'invalid_signature' }, 403);

  // ---- verified below this line only ----
  let organizationId: string | null = null;
  if (evt.event.startsWith('NOTIFY_OUT')) {
    organizationId = await resolveOrgByOutboundIdentity(db, evt);
  } else {
    const byNumber = await resolveOrgByInboundNumber(db, evt.calledDid);
    organizationId = byNumber?.organizationId ?? null;
  }

  const baseDedupeKey = await sha256Hex(
    [evt.event, evt.pbxCallId ?? '', evt.callStart ?? '', evt.disposition ?? '', evt.durationSeconds ?? '', evt.waitDtmf?.name ?? '', evt.waitDtmf?.digits ?? '', evt.callIdWithRec ?? ''].join('|'),
  );
  // NOTIFY_IVR is EXEMPT from the duplicate short-circuit: a
  // genuine repeated DTMF step (e.g. a second and third wrong
  // PIN inside one call) is byte-identical to a provider
  // redelivery, and dedupe would silently eat the PIN attempt
  // counter — the lockout would never engage. IVR side effects
  // are idempotent by construction instead (createCaseOnce, the
  // ivr_state machine, the attempts counter itself), so each
  // delivery is recorded under a unique key and processed.
  const dedupeKey = evt.event === 'NOTIFY_IVR' ? `${baseDedupeKey}:${newId()}` : baseDedupeKey;
  const call = await upsertCall(db, evt, organizationId);
  const insert = await db
    .prepare('INSERT OR IGNORE INTO telephony_call_events (id, call_id, organization_id, event, pbx_call_id, dedupe_key, payload_json, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(newId(), call?.id ?? null, call?.organization_id ?? organizationId, evt.event, evt.pbxCallId, dedupeKey, JSON.stringify(params), nowIso())
    .run();
  if ((insert.meta.changes ?? 0) === 0) {
    // Provider redelivery: acknowledged, zero side effects.
    return jsonResponse({ status: 'duplicate' });
  }
  if (!call) return jsonResponse({ status: 'ok' });

  // Keep the call's organization in step with the event's own
  // resolution (RECORD/IVR events resolve through the call row).
  const effectiveOrg = call.organization_id ?? organizationId;
  if (effectiveOrg && !call.organization_id) call.organization_id = effectiveOrg;

  switch (evt.event) {
    case 'NOTIFY_START': {
      const patch: Record<string, unknown> = { caller_id: evt.callerId, called_did: evt.calledDid, call_start: evt.callStart };
      if (effectiveOrg) {
        const rec = await recognizeCaller(db, effectiveOrg, evt.callerId);
        patch['person_id'] = rec.personId;
        patch['recognition'] = rec.recognition;
        call.person_id = rec.personId;
        call.recognition = rec.recognition;
      }
      await patchCall(db, call.id, patch);
      Object.assign(call, patch);
      // Profil rozmówcy (K3): rozpoznane połączenie dopisuje się
      // do historii osoby. Zapis historii jest dodatkiem do
      // rejestru połączeń — jego awaria nie może zepsuć przebiegu
      // rozmowy, więc jest odcinany od odpowiedzi IVR.
      if (call.person_id) {
        try {
          await recordTelephonyCallInteraction(db, call);
        } catch {
          /* historia osoby jest dodatkiem; rejestr połączeń jest pierwotny */
        }
      }
      return jsonResponse(await ivrOnStart(env, call));
    }
    case 'NOTIFY_INTERNAL': {
      if (evt.internal) await patchCall(db, call.id, { internal_ext: evt.internal });
      return jsonResponse({ status: 'ok' });
    }
    case 'NOTIFY_ANSWER': {
      await patchCall(db, call.id, { status: 'answered', answered_at: nowIso(), destination: evt.destination ?? call.destination });
      return jsonResponse({ status: 'ok' });
    }
    case 'NOTIFY_END':
    case 'NOTIFY_OUT_END': {
      await patchCall(db, call.id, {
        status: 'ended',
        ended_at: nowIso(),
        duration_seconds: evt.durationSeconds,
        disposition: evt.disposition,
        ...(evt.callerId && !call.caller_id ? { caller_id: evt.callerId } : {}),
        ...(evt.destination && !call.destination ? { destination: evt.destination } : {}),
      });
      const fresh = await db.prepare('SELECT * FROM telephony_calls WHERE id = ?').bind(call.id).first<TelephonyCallRow>();
      if (fresh) await settleTelephonyCall(db, fresh);
      return jsonResponse({ status: 'ok' });
    }
    case 'NOTIFY_OUT_START': {
      await patchCall(db, call.id, { destination: evt.destination, internal_ext: evt.internal });
      return jsonResponse({ status: 'ok' });
    }
    case 'NOTIFY_RECORD': {
      await patchCall(db, call.id, { call_id_with_rec: evt.callIdWithRec });
      if (evt.callIdWithRec) {
        await db.prepare('UPDATE telephony_cases SET call_id_with_rec = ?, updated_at = ? WHERE call_id = ?').bind(evt.callIdWithRec, nowIso(), call.id).run();
      }
      return jsonResponse({ status: 'ok' });
    }
    case 'NOTIFY_IVR': {
      return jsonResponse(await ivrStep(env, call, evt));
    }
    default:
      return jsonResponse({ status: 'ok' });
  }
}
