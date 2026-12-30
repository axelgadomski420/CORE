import { HttpError } from './auth.js';
import { newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';
import { formatPublicId } from './account-id.js';
import type { Env } from './providers.js';

/**
 * CF-35: baza numerów AXUI w modelu WhatsApp (decyzja właściciela
 * 2026-12-30 06:22; projekt ~/workspace/core-baza-numerow/
 * PROJEKT-WHATSAPP-2026-12-30.md, migracja 0050).
 *
 * Numer telefonu (E.164) jest adresem kontaktowym konta w modelu
 * WhatsApp: rejestrujesz się numerem, a CORE dzwoni na ten numer
 * w aplikacji. KOREKTA ZAKRESU właściciela 2026-12-30 06:30:
 * rozmówcami są wyłącznie persony CORE i HALO — użytkownik rozmawia
 * głosowo ze swoim CORE, a w trakcie rozmowy może przejść do HALO
 * (przekierowanie bez rozłączania). NIE ma połączeń między
 * użytkownikami ani książki kontaktów. Rozmowy idą kanałem głosowym
 * aplikacji z sygnalizacją WebRTC (src/do/CallSignalingDO.ts), bez
 * operatora: żadnych kont SIP, żadnej bramy PSTN, żadnych SMS-ów.
 *
 * Prywatność: pełny numer zwraca wyłącznie trasa właściciela konta
 * (po zalogowanej sesji ekosystemu). Rejestr nie odpowiada na żadne
 * zapytania o cudze numery — nie ma trasy lookup ani katalogu.
 *
 * Weryfikacja jest lekka i darmowa: numer zaczyna jako 'declared',
 * a po odebranym połączeniu testowym CORE przechodzi w 'reachable'.
 * SMS OTP to osobny, opcjonalny moduł późniejszy (płatny dostawca).
 */

export const PHONE_RELEASE_CARENCJA_DAYS = 30;
/** Limit nagrania wiadomości głosowej (base64 w D1): ~2 MB audio. */
export const VOICE_MESSAGE_MAX_BASE64 = 2_800_000;

// ------------------------------------------------------------ E.164

/** Normalizacja numeru do E.164. Akceptuje: +48…, 0048…, polski
 * 9-cyfrowy bez prefiksu (dokłada +48) i 11-cyfrowy zaczynający się
 * od 48. Zwraca null dla wszystkiego, co nie jest poprawnym E.164
 * (8–15 cyfr, pierwsza po '+' niezerowa). */
export function normalizePhoneE164(raw: string): string | null {
  let s = String(raw ?? '').replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  if (!s.startsWith('+')) {
    if (/^\d{9}$/.test(s)) s = `+48${s}`;
    else if (/^48\d{9}$/.test(s)) s = `+${s}`;
    else return null;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(s)) return null;
  return s;
}

export async function phoneHash(phoneE164: string): Promise<string> {
  return sha256Hex(`axui-phone:${phoneE164}`);
}

// ------------------------------------------------------------ rejestr

export interface PhoneRegistryRow {
  id: string;
  account_id: string;
  public_id: number;
  phone_e164: string;
  phone_hash: string;
  status: 'declared' | 'reachable';
  created_at: string;
  verified_at: string | null;
  /** CF-35b: moment weryfikacji numeru kodem SMS (Firebase). */
  sms_verified_at: string | null;
  updated_at: string;
}

export async function getOwnEntry(db: D1Database, accountId: string): Promise<PhoneRegistryRow | null> {
  return db.prepare('SELECT * FROM phone_registry WHERE account_id = ?').bind(accountId).first<PhoneRegistryRow>();
}

async function getEntryByHash(db: D1Database, hash: string): Promise<PhoneRegistryRow | null> {
  return db.prepare('SELECT * FROM phone_registry WHERE phone_hash = ?').bind(hash).first<PhoneRegistryRow>();
}

async function getEntryByPublicId(db: D1Database, publicId: number): Promise<PhoneRegistryRow | null> {
  return db.prepare('SELECT * FROM phone_registry WHERE public_id = ?').bind(publicId).first<PhoneRegistryRow>();
}

/** Czy numer siedzi w karencji po zwolnieniu przez INNE konto. */
async function inCarencja(db: D1Database, hash: string, accountId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT account_id FROM phone_registry_released WHERE phone_hash = ? AND release_after > ? AND account_id <> ? ORDER BY release_after DESC LIMIT 1')
    .bind(hash, nowIso(), accountId)
    .first<{ account_id: string }>();
  return row !== null;
}

/**
 * Ustawia/zmienia numer konta (rejestracja albo profil). Walidacja
 * E.164, unikalność (jeden numer = jedno konto), karencja po
 * zwolnieniu. Zmiana zwalnia stary numer do puli z karencją 30 dni
 * i cofa status do 'declared' (nowy numer wymaga nowego połączenia
 * testowego). Zwraca wpis rejestru.
 */
export async function setOwnNumber(
  db: D1Database,
  account: { id: string; public_id: number | null },
  rawPhone: string,
): Promise<PhoneRegistryRow> {
  const phone = normalizePhoneE164(rawPhone);
  if (!phone) {
    throw new HttpError(400, 'invalid_phone', 'Numer telefonu musi być w formacie międzynarodowym, np. +48 600 100 200.');
  }
  if (account.public_id == null) {
    throw new HttpError(409, 'account_has_no_public_id', 'Konto nie ma jeszcze numeru ID AXUI — numer telefonu nie ma się do czego przypiąć.');
  }
  const hash = await phoneHash(phone);
  const taken = await getEntryByHash(db, hash);
  if (taken && taken.account_id !== account.id) {
    throw new HttpError(409, 'phone_taken', 'Ten numer telefonu jest już przypisany do innego konta AXUI. Jeden numer = jedno konto.');
  }
  if (!taken && (await inCarencja(db, hash, account.id))) {
    throw new HttpError(409, 'phone_in_carencja', 'Ten numer został niedawno zwolniony przez inne konto i wraca do puli po okresie karencji (30 dni).');
  }
  const now = nowIso();
  const own = await getOwnEntry(db, account.id);
  if (own && own.phone_e164 === phone) return own;
  const statements: D1PreparedStatement[] = [];
  if (own) {
    const releaseAfter = new Date(Date.now() + PHONE_RELEASE_CARENCJA_DAYS * 86_400_000).toISOString();
    statements.push(
      db
        .prepare('INSERT INTO phone_registry_released (id, account_id, phone_e164, phone_hash, released_at, release_after) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(newId(), account.id, own.phone_e164, own.phone_hash, now, releaseAfter),
      db
        .prepare('UPDATE phone_registry SET phone_e164 = ?, phone_hash = ?, status = \'declared\', verified_at = NULL, sms_verified_at = NULL, updated_at = ? WHERE account_id = ?')
        .bind(phone, hash, now, account.id),
    );
  } else {
    statements.push(
      db
        .prepare(
          'INSERT INTO phone_registry (id, account_id, public_id, phone_e164, phone_hash, status, created_at, verified_at, updated_at) VALUES (?, ?, ?, ?, ?, \'declared\', ?, NULL, ?)',
        )
        .bind(newId(), account.id, account.public_id, phone, hash, now, now),
    );
  }
  await db.batch(statements);
  // Pole phone konta ekosystemu idzie za rejestrem (ten sam numer,
  // jedna prawda — formularz rejestracji i rejestr nie rozjeżdżają się).
  await db.prepare('UPDATE ecosystem_accounts SET phone = ?, updated_at = ? WHERE id = ?').bind(phone, now, account.id).run();
  const updated = await getOwnEntry(db, account.id);
  if (!updated) throw new HttpError(500, 'phone_registry_write_failed', 'Zapis numeru się nie powiódł — spróbuj ponownie.');
  return updated;
}

/** Widok własnego numeru dla właściciela konta (pełny numer). */
export function ownPhoneDto(row: PhoneRegistryRow | null): Record<string, unknown> | null {
  if (!row) return null;
  return {
    number: row.phone_e164,
    public_id: row.public_id,
    public_id_label: formatPublicId(row.public_id),
    status: row.status,
    verified_at: row.verified_at,
    sms_verified_at: row.sms_verified_at ?? null,
    verification: row.sms_verified_at ? 'sms' : row.verified_at ? 'test_call' : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ------------------------------------------------- osiągalność (zakres)

/** Po odebranym połączeniu testowym numer staje się osiągalny. */
export async function markReachable(db: D1Database, accountId: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare("UPDATE phone_registry SET status = 'reachable', verified_at = COALESCE(verified_at, ?), updated_at = ? WHERE account_id = ?")
    .bind(now, now, accountId)
    .run();
}

// ------------------------------------------------------------ historia połączeń

export type CallPersona = 'core' | 'halo';
export type CallDirection = 'in' | 'out';

export interface CallLogRow {
  id: string;
  account_id: string;
  persona: CallPersona;
  direction: CallDirection;
  kind: 'call' | 'test';
  status: 'ringing' | 'completed' | 'missed' | 'rejected' | 'busy' | 'failed';
  transferred_to: string | null;
  transferred_at: string | null;
  transfer_reason: string | null;
  created_at: string;
  answered_at: string | null;
  ended_at: string | null;
  duration_s: number | null;
}

export async function startCallLog(
  db: D1Database,
  input: { accountId: string; persona: CallPersona; direction: CallDirection; kind: 'call' | 'test' },
): Promise<string> {
  const id = newId();
  await db
    .prepare("INSERT INTO call_log (id, account_id, persona, direction, kind, status, created_at) VALUES (?, ?, ?, ?, ?, 'ringing', ?)")
    .bind(id, input.accountId, input.persona, input.direction, input.kind, nowIso())
    .run();
  return id;
}

export async function finishCallLog(
  db: D1Database,
  callId: string,
  outcome: { status: Exclude<CallLogRow['status'], 'ringing'>; answeredAt?: string | null; endedAt?: string | null },
): Promise<void> {
  const row = await db.prepare('SELECT * FROM call_log WHERE id = ?').bind(callId).first<CallLogRow>();
  if (!row || row.status !== 'ringing') return;
  // endedAt pozwala zamknąć rozmowę czasem FAKTYCZNEGO końca
  // (np. utraty ostatniego socketu klienta), a nie czasem późniejszego
  // domknięcia przez alarm — inaczej historia zawyża czas trwania
  // o cały okres karencji domknięcia (albo, przy błędnym domknięciu
  // w sekundzie odebrania, pokazywała „odebrane, 0 s").
  const ended = outcome.endedAt ?? nowIso();
  const answeredAt = outcome.answeredAt ?? row.answered_at;
  const duration = answeredAt ? Math.max(0, Math.round((Date.parse(ended) - Date.parse(answeredAt)) / 1000)) : null;
  await db
    .prepare('UPDATE call_log SET status = ?, answered_at = ?, ended_at = ?, duration_s = ? WHERE id = ?')
    .bind(outcome.status, answeredAt, ended, duration, callId)
    .run();
}

export async function answerCallLog(db: D1Database, callId: string): Promise<void> {
  await db.prepare("UPDATE call_log SET answered_at = ? WHERE id = ? AND status = 'ringing'").bind(nowIso(), callId).run();
}

/** Przekierowanie rozmowy CORE -> HALO w trakcie połączenia:
 * persona rozmowy zmienia się na HALO, a historia dostaje wpis
 * (kiedy i powód, jeśli padł). Zwraca false, gdy nie ma aktywnej
 * rozmowy z CORE o tym id. */
export async function recordTransfer(
  db: D1Database,
  callId: string,
  input: { to: 'halo'; reason?: string | null },
): Promise<boolean> {
  const row = await db.prepare('SELECT * FROM call_log WHERE id = ?').bind(callId).first<CallLogRow>();
  if (!row || row.answered_at === null || row.ended_at !== null || row.persona !== 'core') return false;
  await db
    .prepare("UPDATE call_log SET persona = 'halo', transferred_to = 'halo', transferred_at = ?, transfer_reason = ? WHERE id = ?")
    .bind(nowIso(), input.reason ? input.reason.slice(0, 500) : null, callId)
    .run();
  return true;
}

/** Historia połączeń konta: wyłącznie rozmowy z personami CORE /
 * HALO (korekta zakresu 2026-12-30 06:30 — brak połączeń między
 * użytkownikami, brak cudzych numerów i ID w odpowiedzi). */
export async function listCallHistory(db: D1Database, accountId: string, limit = 50): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare('SELECT * FROM call_log WHERE account_id = ? ORDER BY created_at DESC LIMIT ?')
    .bind(accountId, Math.min(200, Math.max(1, limit)))
    .all<CallLogRow>();
  return (results ?? []).map((r) => ({
    id: r.id,
    persona: r.persona,
    direction: r.direction,
    kind: r.kind,
    status: r.status,
    transferred_to: r.transferred_to,
    transferred_at: r.transferred_at,
    transfer_reason: r.transfer_reason,
    created_at: r.created_at,
    answered_at: r.answered_at,
    ended_at: r.ended_at,
    duration_s: r.duration_s,
  }));
}

// ------------------------------------------------------------ skrzynka głosowa

export interface VoiceMessageRow {
  id: string;
  to_account_id: string;
  persona: CallPersona;
  kind: 'audio' | 'persona_note';
  text: string | null;
  audio_base64: string | null;
  audio_mime: string | null;
  created_at: string;
  listened_at: string | null;
}

export async function addVoiceMessage(
  db: D1Database,
  input: { toAccountId: string; persona: CallPersona; kind: 'audio' | 'persona_note'; text?: string | null; audioBase64?: string | null; audioMime?: string | null },
): Promise<string> {
  if (input.audioBase64 && input.audioBase64.length > VOICE_MESSAGE_MAX_BASE64) {
    throw new HttpError(413, 'voicemail_too_large', 'Nagranie wiadomości głosowej jest za duże (maks. ok. 2 MB). Nagraj krótszą wiadomość.');
  }
  const id = newId();
  await db
    .prepare('INSERT INTO voice_messages (id, to_account_id, persona, kind, text, audio_base64, audio_mime, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, input.toAccountId, input.persona, input.kind, input.text ?? null, input.audioBase64 ?? null, input.audioMime ?? null, nowIso())
    .run();
  return id;
}

export async function listVoiceMessages(db: D1Database, accountId: string): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare(
      `SELECT id, persona, kind, text, audio_mime, created_at, listened_at, (audio_base64 IS NOT NULL) AS has_audio
       FROM voice_messages WHERE to_account_id = ? ORDER BY created_at DESC LIMIT 100`,
    )
    .bind(accountId)
    .all<{ id: string; persona: string; kind: string; text: string | null; audio_mime: string | null; created_at: string; listened_at: string | null; has_audio: number }>();
  return (results ?? []).map((r) => ({
    id: r.id,
    persona: r.persona,
    kind: r.kind,
    text: r.text,
    has_audio: r.has_audio === 1,
    audio_mime: r.audio_mime,
    created_at: r.created_at,
    listened_at: r.listened_at,
  }));
}

export async function getVoiceMessageAudio(db: D1Database, accountId: string, messageId: string): Promise<VoiceMessageRow | null> {
  const row = await db.prepare('SELECT * FROM voice_messages WHERE id = ? AND to_account_id = ?').bind(messageId, accountId).first<VoiceMessageRow>();
  return row;
}

export async function markVoiceMessageListened(db: D1Database, accountId: string, messageId: string): Promise<boolean> {
  const res = await db
    .prepare('UPDATE voice_messages SET listened_at = COALESCE(listened_at, ?) WHERE id = ? AND to_account_id = ?')
    .bind(nowIso(), messageId, accountId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}


// ------------------------------------------------- maszyna stanów połączenia

export type CallPhase = 'ringing' | 'active' | 'ended';
export type CallEvent = 'accept' | 'reject' | 'busy' | 'bye' | 'caller_gone' | 'callee_offline' | 'timeout';
export type CallOutcome = 'completed' | 'missed' | 'rejected' | 'busy' | 'failed';

/**
 * Czysta maszyna stanów jednego połączenia (używana przez obiekt
 * trwały sygnalizacji i testowana jednostkowo): invite zakłada fazę
 * 'ringing'; accept -> 'active'; zakończenie z 'ringing' bez accept
 * to 'missed' (albo 'rejected'/'busy' wg zdarzenia), z 'active' —
 * 'completed'. Zdarzenia po zakończeniu są ignorowane (null).
 */
export function callTransition(phase: CallPhase, event: CallEvent): { phase: CallPhase; outcome: CallOutcome | null } | null {
  if (phase === 'ended') return null;
  if (phase === 'ringing') {
    switch (event) {
      case 'accept':
        return { phase: 'active', outcome: null };
      case 'reject':
        return { phase: 'ended', outcome: 'rejected' };
      case 'busy':
        return { phase: 'ended', outcome: 'busy' };
      case 'callee_offline':
        return { phase: 'ended', outcome: 'missed' };
      case 'bye':
      case 'caller_gone':
      case 'timeout':
        return { phase: 'ended', outcome: 'missed' };
    }
  }
  // phase === 'active'
  switch (event) {
    case 'bye':
    case 'caller_gone':
      return { phase: 'ended', outcome: 'completed' };
    default:
      return null;
  }
}
// ------------------------------------------------- narzędzia czatu CORE

/** Konto ekosystemu stojące za organizacją tury czatu (organizacja
 * konta osobistego jest 1:1 z kontem — patrz registerAccount). */
export async function loadAccountByOrganization(
  db: D1Database,
  organizationId: string,
): Promise<{ id: string; public_id: number | null; organization_id: string } | null> {
  return db
    .prepare('SELECT id, public_id, organization_id FROM ecosystem_accounts WHERE organization_id = ?')
    .bind(organizationId)
    .first<{ id: string; public_id: number | null; organization_id: string }>();
}

export const CORE_CALL_ME_TOOL = 'core_call_me';
export const CORE_HALO_CALL_ME_TOOL = 'core_halo_call_me';
export const CORE_TRANSFER_HALO_TOOL = 'core_transfer_to_halo';
export const CORE_PHONE_STATUS_TOOL = 'core_phone_status';
export const PHONE_TOOL_NAMES = [CORE_CALL_ME_TOOL, CORE_HALO_CALL_ME_TOOL, CORE_TRANSFER_HALO_TOOL, CORE_PHONE_STATUS_TOOL] as const;

/** „Jaki jest mój numer i jego status?" — status własnego numeru
 * i rejestru dla konta tej rozmowy. */
export async function toolPhoneStatus(env: Env, input: { organizationId: string }): Promise<{ content: string; status: string }> {
  const account = await loadAccountByOrganization(env.DB, input.organizationId);
  if (!account) return { content: JSON.stringify({ tool: CORE_PHONE_STATUS_TOOL, error: 'no_ecosystem_account', message: 'Ta rozmowa nie jest powiązana z kontem ekosystemu AXUI.' }), status: 'no_ecosystem_account' };
  const entry = await getOwnEntry(env.DB, account.id);
  return {
    content: JSON.stringify({
      tool: CORE_PHONE_STATUS_TOOL,
      public_id: account.public_id,
      public_id_label: account.public_id != null ? formatPublicId(account.public_id) : null,
      phone: ownPhoneDto(entry),
      hint: entry
        ? entry.status === 'reachable'
          ? 'Numer jest osiągalny — CORE i HALO mogą dzwonić na niego w aplikacji, a użytkownik może dzwonić do CORE i HALO ze swojego numeru.'
          : 'Numer jest zgłoszony, ale niepotwierdzony: wykonaj połączenie testowe z profilu, żeby stał się osiągalny.'
        : 'Konto nie ma numeru w rejestrze AXUI — numer podaje się przy rejestracji albo w profilu CORE.',
    }),
    status: 'completed',
  };
}

async function toolPersonaCallMe(env: Env, input: { organizationId: string }, persona: CallPersona): Promise<{ content: string; status: string }> {
  const tool = persona === 'halo' ? CORE_HALO_CALL_ME_TOOL : CORE_CALL_ME_TOOL;
  const personaName = persona === 'halo' ? 'HALO' : 'CORE';
  const account = await loadAccountByOrganization(env.DB, input.organizationId);
  if (!account) return { content: JSON.stringify({ tool, error: 'no_ecosystem_account' }), status: 'no_ecosystem_account' };
  const entry = await getOwnEntry(env.DB, account.id);
  if (!entry) {
    return {
      content: JSON.stringify({ tool, error: 'phone_not_registered', message: 'Konto nie ma numeru w rejestrze AXUI — najpierw podaj numer w profilu CORE.' }),
      status: 'phone_not_registered',
    };
  }
  const result = await initiateCallViaSignaling(env, { accountId: account.id, persona, direction: 'in', kind: 'call' });
  if (result.status === 'missed') {
    await addVoiceMessage(env.DB, {
      toAccountId: account.id,
      persona,
      kind: 'persona_note',
      text: persona === 'halo'
        ? 'Tu HALO, Twoja sekretarka. Próbowałam się z Tobą połączyć na Twój numer AXUI, ale aplikacja była nieosiągalna. Oddzwoń z widoku Połączenia albo napisz na czacie, a załatwimy sprawę.'
        : 'CORE próbował się z Tobą połączyć na Twój numer AXUI, ale aplikacja była nieosiągalna. Oddzwoń z widoku Połączenia albo napisz do mnie na czacie.',
    }).catch(() => undefined);
  }
  return {
    content: JSON.stringify({
      tool,
      call_status: result.status,
      call_id: result.call_id,
      message:
        result.status === 'ringing'
          ? `${personaName} dzwoni na Twój numer AXUI — odbierz połączenie w aplikacji.`
          : result.status === 'busy'
            ? 'Trwa już inna rozmowa na Twoim koncie — nowe połączenie nie zostało zestawione.'
            : `Aplikacja na Twoim numerze była nieosiągalna: połączenie zapisałem jako nieodebrane i zostawiłem notatkę od ${personaName} w skrzynce głosowej.`,
    }),
    status: 'completed',
  };
}

/** „Zadzwoń do mnie" — CORE dzwoni na numer właściciela konta. */
export async function toolCallMe(env: Env, input: { organizationId: string }): Promise<{ content: string; status: string }> {
  return toolPersonaCallMe(env, input, 'core');
}

/** „Niech HALO do mnie zadzwoni" — HALO (sekretarka) dzwoni na
 * numer właściciela konta, od początku jako HALO. */
export async function toolHaloCallMe(env: Env, input: { organizationId: string }): Promise<{ content: string; status: string }> {
  return toolPersonaCallMe(env, input, 'halo');
}

/** „Przekieruj do HALO" — przekierowanie TRWAJĄCEJ rozmowy z CORE
 * do HALO bez rozłączania po stronie użytkownika: serwer zapisuje
 * przekierowanie w historii, a sygnalizacja przełącza personę
 * rozmowy w aplikacji (CORE zapowiada, HALO przejmuje głosem
 * sekretarki). */
export async function toolTransferToHalo(env: Env, input: { organizationId: string; args: Record<string, unknown> }): Promise<{ content: string; status: string }> {
  const account = await loadAccountByOrganization(env.DB, input.organizationId);
  if (!account) return { content: JSON.stringify({ tool: CORE_TRANSFER_HALO_TOOL, error: 'no_ecosystem_account' }), status: 'no_ecosystem_account' };
  if (!env.CALL_SIGNALING) return { content: JSON.stringify({ tool: CORE_TRANSFER_HALO_TOOL, error: 'signaling_unconfigured' }), status: 'signaling_unconfigured' };
  const reason = typeof input.args['reason'] === 'string' ? input.args['reason'].slice(0, 500) : null;
  const stub = env.CALL_SIGNALING.get(env.CALL_SIGNALING.idFromName('axui-calls'));
  const res = await stub.fetch('https://calls.internal/transfer', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: account.id, reason }),
  });
  const data = (await res.json().catch(() => null)) as { status: string; call_id: string | null } | null;
  if (!data || data.status !== 'transferred') {
    return {
      content: JSON.stringify({
        tool: CORE_TRANSFER_HALO_TOOL,
        error: 'no_active_core_call',
        message: 'Nie ma teraz aktywnej rozmowy głosowej z CORE na tym koncie — przekierowanie działa w trakcie rozmowy. Zadzwoń najpierw do CORE albo poproś, żebym zadzwonił do Ciebie.',
      }),
      status: 'no_active_core_call',
    };
  }
  return {
    content: JSON.stringify({
      tool: CORE_TRANSFER_HALO_TOOL,
      call_status: 'transferred',
      call_id: data.call_id,
      transferred_to: 'halo',
      reason,
      message: 'Rozmowa przekierowana do HALO bez rozłączania: CORE zapowiedział przekierowanie w aplikacji, a dalszą rozmowę prowadzi HALO jako sekretarka. Przekierowanie zapisałem w historii połączeń konta.',
    }),
    status: 'completed',
  };
}

// ------------------------------------------------- inicjowanie połączeń person

export interface InitiateCallResult {
  status: 'ringing' | 'missed' | 'busy' | 'active' | 'no_signaling' | 'target_not_found';
  call_id: string | null;
}

/**
 * Zestawienie połączenia z personą przez obiekt trwały
 * sygnalizacji (POST /persona-call). direction 'in': persona dzwoni
 * do użytkownika (dzwonią jego urządzenia; offline = nieodebrane +
 * push). direction 'out': użytkownik dzwoni do persony — persona
 * jest programowa, więc połączenie przechodzi od razu w aktywne,
 * a klient otwiera ekran rozmowy.
 */
export async function initiateCallViaSignaling(
  env: Env,
  input: { accountId: string; persona: CallPersona; direction: CallDirection; kind: 'call' | 'test' },
): Promise<InitiateCallResult> {
  if (!env.CALL_SIGNALING) return { status: 'no_signaling', call_id: null };
  const stub = env.CALL_SIGNALING.get(env.CALL_SIGNALING.idFromName('axui-calls'));
  const res = await stub.fetch('https://calls.internal/persona-call', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) return { status: 'target_not_found', call_id: null };
  const data = (await res.json().catch(() => null)) as InitiateCallResult | null;
  return data ?? { status: 'target_not_found', call_id: null };
}

/** Konfiguracja ICE: zachowana dla klienta WebRTC rozmów z
 * personami (kanał głosowy aplikacji) — darmowe STUN zawsze; TURN
 * tylko z sekretów operatora (coturn właściciela albo Cloudflare
 * Realtime TURN), bez zakupu czegokolwiek w kodzie. */
export function iceServers(env: Env): { iceServers: { urls: string | string[]; username?: string; credential?: string }[]; turnConfigured: boolean } {
  const stun = (env.WEBRTC_STUN_URLS ?? 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const servers: { urls: string | string[]; username?: string; credential?: string }[] = [{ urls: stun }];
  const turnConfigured = Boolean(env.TURN_URL && env.TURN_USERNAME && env.TURN_CREDENTIAL);
  if (turnConfigured) {
    servers.push({ urls: env.TURN_URL as string, username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL });
  }
  return { iceServers: servers, turnConfigured };
}
