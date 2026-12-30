import { HttpError } from './auth.js';
import { newId, nowIso } from './db.js';
import { getOwnEntry, phoneHash, type PhoneRegistryRow } from './phonebook.js';
import type { Env } from './providers.js';

/**
 * CF-35b: weryfikacja SMS numeru przez Firebase Phone Auth
 * (migracja 0051). Projekt Firebase: `axui-core` (konto
 * effdoa@gmail.com; ~/workspace/core-baza-numerow/FIREBASE-KONFIG.md).
 *
 * Przepływ: klient aplikacji CORE (SDK Firebase w przeglądarce,
 * domena core.axui.pl autoryzowana, reCAPTCHA Enterprise) wysyła
 * kod SMS na numer użytkownika i po wpisaniu kodu dostaje token
 * Firebase (ID token z roszczeniem phone_number). Serwer CORE
 * weryfikuje token SAMODZIELNIE: podpis RS256 kluczami publicznymi
 * Google (JWKS securetoken), aud = ID projektu, iss = securetoken
 * projektu, świeżość auth_time. Dopiero zgodność phone_number
 * z numerem w rejestrze konta oznacza numer jako zweryfikowany
 * SMS-em (sms_verified_at + status reachable).
 *
 * FAIL-CLOSED: ścieżka SMS wymaga sekretu Workera
 * FIREBASE_SERVICE_ACCOUNT_JSON (klucz konta usługi Admin SDK
 * projektu axui-core, generowany w konsoli Firebase). Sekret
 * wiąże weryfikację z projektem właściciela (project_id z klucza
 * wyznacza oczekiwane aud/iss) i jest bramą aktywacji: bez niego
 * trasy SMS zwracają 503 sms_not_configured, konfiguracja dla
 * klienta mówi available=false, a weryfikacja lekka (połączenie
 * testowe) działa niezależnie. Sam podpis tokenu sprawdzają
 * klucze publiczne Google — sekret nie służy do podpisywania.
 *
 * Limity własne CORE (bezpiecznik puli Firebase: 10 SMS/dobę):
 * globalnie 10 rozpoczęć wysyłki na dobę, 3 na numer na dobę,
 * 5 na IP na dobę; próby weryfikacji: 5 na numer na godzinę.
 * Wysyłkę zlicza trasa /v1/phone/sms-begin PRZED wywołaniem
 * Firebase po stronie klienta.
 */

/** Publiczna konfiguracja webowa aplikacji Firebase „AXUI CORE"
 * (nie jest sekretem — ląduje w każdej przeglądarce). */
export const FIREBASE_WEB_CONFIG = {
  apiKey: 'AIzaSyDYkq1zz-98UNDcUs_KeuogOOoBdWjm-aU',
  authDomain: 'axui-core.firebaseapp.com',
  projectId: 'axui-core',
  storageBucket: 'axui-core.firebasestorage.app',
  messagingSenderId: '522968304942',
  appId: '1:522968304942:web:04252c4673d1be51f2bebf',
} as const;

export const SMS_LIMITS = {
  globalSendPerDay: 10,
  phoneSendPerDay: 3,
  ipSendPerDay: 5,
  phoneVerifyPerHour: 5,
  tokenMaxAgeSeconds: 900,
} as const;

/** Czy ścieżka SMS jest skonfigurowana (sekret Admin SDK obecny
 * i czytelny). Zwraca ID projektu z klucza albo null. */
export function smsProjectId(env: Env): string | null {
  const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { project_id?: unknown };
    return typeof parsed.project_id === 'string' && parsed.project_id.length > 0 ? parsed.project_id : FIREBASE_WEB_CONFIG.projectId;
  } catch {
    return null;
  }
}

export function smsConfigured(env: Env): boolean {
  return smsProjectId(env) !== null;
}

function requireSmsConfigured(env: Env): string {
  const projectId = smsProjectId(env);
  if (!projectId) {
    throw new HttpError(503, 'sms_not_configured', 'Weryfikacja SMS nie jest jeszcze skonfigurowana po stronie CORE. Numer potwierdzisz połączeniem testowym w aplikacji.');
  }
  return projectId;
}

// ------------------------------------------------------------ limity (sms_attempts)

async function countAttempts(db: D1Database, where: string, params: unknown[], sinceIso: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM sms_attempts WHERE ${where} AND created_at > ?`)
    .bind(...params, sinceIso)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Zużycie puli SMS dla panelu admina (0.71.0): ile rozpoczęć
 * wysyłki kodów poszło w ruchomym oknie doby — to samo okno
 * i ten sam licznik, którymi bramka beginSmsSend egzekwuje
 * limit globalny. Limit zwracany obok, żeby panel nie zgadywał. */
export async function smsUsage(db: D1Database): Promise<{ sent_last_24h: number; limit_per_day: number }> {
  const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
  const sent = await countAttempts(db, "kind = 'send'", [], dayAgo).catch(() => 0);
  return { sent_last_24h: sent, limit_per_day: SMS_LIMITS.globalSendPerDay };
}

async function recordAttempt(db: D1Database, input: { phoneHash: string; ip: string | null; kind: 'send' | 'verify'; success: boolean }): Promise<void> {
  await db
    .prepare('INSERT INTO sms_attempts (id, phone_hash, ip, kind, success, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(newId(), input.phoneHash, input.ip, input.kind, input.success ? 1 : 0, nowIso())
    .run();
}

/** Bramka wysyłki: wywoływana PRZED wysłaniem kodu przez klienta
 * Firebase. Zlicza i egzekwuje limity CORE; zwraca wpis rejestru. */
export async function beginSmsSend(db: D1Database, input: { accountId: string; ip: string | null }): Promise<PhoneRegistryRow> {
  const entry = await getOwnEntry(db, input.accountId);
  if (!entry) throw new HttpError(409, 'phone_not_registered', 'Najpierw podaj numer telefonu — nie ma dokąd wysłać kodu SMS.');
  if (entry.sms_verified_at) throw new HttpError(409, 'phone_already_sms_verified', 'Ten numer jest już zweryfikowany SMS-em.');
  const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
  const globalCount = await countAttempts(db, "kind = 'send'", [], dayAgo);
  if (globalCount >= SMS_LIMITS.globalSendPerDay) {
    throw new HttpError(429, 'sms_daily_quota', 'Dzienna pula kodów SMS została wyczerpana. Spróbuj jutro albo potwierdź numer połączeniem testowym.');
  }
  const phoneCount = await countAttempts(db, "kind = 'send' AND phone_hash = ?", [entry.phone_hash], dayAgo);
  if (phoneCount >= SMS_LIMITS.phoneSendPerDay) {
    throw new HttpError(429, 'sms_phone_limit', 'Za dużo kodów SMS na ten numer w ciągu doby. Odczekaj albo potwierdź numer połączeniem testowym.');
  }
  if (input.ip) {
    const ipCount = await countAttempts(db, "kind = 'send' AND ip = ?", [input.ip], dayAgo);
    if (ipCount >= SMS_LIMITS.ipSendPerDay) {
      throw new HttpError(429, 'sms_ip_limit', 'Za dużo kodów SMS z tego adresu w ciągu doby. Odczekaj albo potwierdź numer połączeniem testowym.');
    }
  }
  await recordAttempt(db, { phoneHash: entry.phone_hash, ip: input.ip, kind: 'send', success: true });
  return entry;
}

// ------------------------------------------------------------ weryfikacja tokenu Firebase

interface JwkKey { kid: string; kty: string; n: string; e: string; alg?: string; use?: string }
let jwksCache: { keys: JwkKey[]; expiresAt: number } | null = null;

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

async function loadJwks(fetchFn: typeof fetch): Promise<JwkKey[]> {
  if (jwksCache && jwksCache.expiresAt > Date.now()) return jwksCache.keys;
  const res = await fetchFn(JWKS_URL);
  if (!res.ok) throw new HttpError(502, 'sms_jwks_unavailable', 'Nie udało się pobrać kluczy weryfikacyjnych Google. Spróbuj ponownie za chwilę.');
  const data = (await res.json()) as { keys?: JwkKey[] };
  const keys = data.keys ?? [];
  const cacheControl = res.headers.get('cache-control') ?? '';
  const maxAgeMatch = /max-age=(\d+)/.exec(cacheControl);
  const ttlSeconds = Math.min(3600, Math.max(60, maxAgeMatch ? Number(maxAgeMatch[1]) : 3600));
  jwksCache = { keys, expiresAt: Date.now() + ttlSeconds * 1000 };
  return keys;
}

function base64UrlDecode(segment: string): Uint8Array {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(segment.length / 4) * 4, '=');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(segment))) as Record<string, unknown>;
}

export interface FirebasePhoneClaims {
  phoneNumber: string;
  uid: string;
  authTime: number;
}

/** Weryfikacja ID tokenu Firebase: podpis RS256 (JWKS Google),
 * aud/iss projektu, ważność i świeżość, obecność phone_number. */
export async function verifyFirebaseIdToken(
  env: Env,
  idToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<FirebasePhoneClaims> {
  const projectId = requireSmsConfigured(env);
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new HttpError(401, 'sms_token_invalid', 'Token Firebase jest nieprawidłowy.');
  const [headerSeg, payloadSeg, signatureSeg] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJsonSegment(headerSeg);
    payload = decodeJsonSegment(payloadSeg);
  } catch {
    throw new HttpError(401, 'sms_token_invalid', 'Token Firebase jest nieprawidłowy.');
  }
  if (header['alg'] !== 'RS256' || typeof header['kid'] !== 'string') {
    throw new HttpError(401, 'sms_token_invalid', 'Token Firebase ma nieobsługiwany nagłówek.');
  }
  const keys = await loadJwks(fetchFn);
  const jwk = keys.find((k) => k.kid === header['kid']);
  if (!jwk) throw new HttpError(401, 'sms_token_unknown_key', 'Nieznany klucz podpisu tokenu Firebase.');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const signed = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, base64UrlDecode(signatureSeg) as BufferSource, signed as BufferSource);
  if (!ok) throw new HttpError(401, 'sms_token_signature', 'Podpis tokenu Firebase jest nieprawidłowy.');
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (payload['aud'] !== projectId) throw new HttpError(401, 'sms_token_audience', 'Token Firebase pochodzi z innego projektu.');
  if (payload['iss'] !== `https://securetoken.google.com/${projectId}`) throw new HttpError(401, 'sms_token_issuer', 'Token Firebase ma nieprawidłowego wystawcę.');
  if (typeof payload['exp'] !== 'number' || payload['exp'] <= nowSeconds) throw new HttpError(401, 'sms_token_expired', 'Token Firebase wygasł. Wyślij kod SMS jeszcze raz.');
  const authTime = typeof payload['auth_time'] === 'number' ? payload['auth_time'] : 0;
  if (!authTime || nowSeconds - authTime > SMS_LIMITS.tokenMaxAgeSeconds) {
    throw new HttpError(401, 'sms_token_stale', 'Kod SMS jest za stary. Wyślij nowy kod i potwierdź od razu.');
  }
  const phoneNumber = typeof payload['phone_number'] === 'string' ? payload['phone_number'] : '';
  if (!phoneNumber) throw new HttpError(401, 'sms_token_no_phone', 'Token Firebase nie niesie numeru telefonu.');
  return { phoneNumber, uid: typeof payload['sub'] === 'string' ? payload['sub'] : '', authTime };
}

/** Potwierdzenie kodu: token musi dotyczyć numeru z rejestru
 * konta; sukces oznacza numer jako zweryfikowany SMS-em. */
export async function confirmSmsVerification(
  env: Env,
  input: { accountId: string; idToken: string; ip: string | null },
  fetchFn: typeof fetch = fetch,
): Promise<PhoneRegistryRow> {
  requireSmsConfigured(env);
  const entry = await getOwnEntry(env.DB, input.accountId);
  if (!entry) throw new HttpError(409, 'phone_not_registered', 'Najpierw podaj numer telefonu — nie ma czego weryfikować.');
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const verifyCount = await countAttempts(env.DB, "kind = 'verify' AND phone_hash = ?", [entry.phone_hash], hourAgo);
  if (verifyCount >= SMS_LIMITS.phoneVerifyPerHour) {
    throw new HttpError(429, 'sms_verify_limit', 'Za dużo prób potwierdzenia kodu dla tego numeru. Odczekaj godzinę.');
  }
  let claims: FirebasePhoneClaims;
  try {
    claims = await verifyFirebaseIdToken(env, input.idToken, fetchFn);
  } catch (err) {
    await recordAttempt(env.DB, { phoneHash: entry.phone_hash, ip: input.ip, kind: 'verify', success: false });
    throw err;
  }
  if (claims.phoneNumber !== entry.phone_e164) {
    await recordAttempt(env.DB, { phoneHash: entry.phone_hash, ip: input.ip, kind: 'verify', success: false });
    throw new HttpError(403, 'sms_phone_mismatch', 'Kod SMS dotyczył innego numeru niż numer w Twoim rejestrze AXUI.');
  }
  await recordAttempt(env.DB, { phoneHash: entry.phone_hash, ip: input.ip, kind: 'verify', success: true });
  const now = nowIso();
  await env.DB
    .prepare("UPDATE phone_registry SET status = 'reachable', sms_verified_at = ?, verified_at = COALESCE(verified_at, ?), updated_at = ? WHERE account_id = ?")
    .bind(now, now, now, input.accountId)
    .run();
  const updated = await getOwnEntry(env.DB, input.accountId);
  if (!updated) throw new HttpError(500, 'phone_registry_write_failed', 'Zapis weryfikacji SMS się nie powiódł — spróbuj ponownie.');
  return updated;
}

/** Stan ścieżki SMS dla klienta aplikacji. */
export function smsClientConfig(env: Env): { available: boolean; firebase: typeof FIREBASE_WEB_CONFIG | null } {
  const available = smsConfigured(env);
  return { available, firebase: available ? FIREBASE_WEB_CONFIG : null };
}
