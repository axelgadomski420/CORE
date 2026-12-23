import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import type { Env } from './providers.js';
import { sha256Hex, timingSafeEqualHex } from './util.js';
import { validateNip } from './gus.js';
import { allocateMailAddress, mailDomainOf } from './mail-identity.js';
import { allocatePublicId } from './account-id.js';

/**
 * CF-21: ecosystem accounts — the identity home of the whole
 * ecosystem lives in CORE (docs/ECOSYSTEM_IDENTITY.md §2–§3a).
 *
 *  - Registration collects the contract fields ONCE (display name /
 *    entity name, NIP, e-mail, phone, address, representative) and
 *    creates: the account, ONE organization, the three AppLinks
 *    (core/saldo/halo, active) and the account's personal API key.
 *  - The password exists only as a PBKDF2-SHA256 hash (100k
 *    iterations, per-account salt). The session token (`eco_…`) is
 *    shown once and stored only as its SHA-256 hash; src/auth.ts
 *    resolves it to the account's personal key context, so every
 *    existing /v1 route works for a logged-in account unchanged.
 *  - The owner's API key and the admin gate are untouched: ecosystem
 *    keys never carry the 'admin' scope.
 *  - Consents come from the legal package (the same texts and
 *    version as the „RODO i prawo" view): regulamin / prywatnosc /
 *    klauzula_ai are required and recorded individually; marketing
 *    is a separate, optional consent — never bundled.
 */

export const LEGAL_PACKAGE_VERSION = '0.1';

export type SubjectType = 'osoba_prywatna' | 'jdg' | 'spolka' | 'fundacja';
export const SUBJECT_TYPES: readonly SubjectType[] = ['osoba_prywatna', 'jdg', 'spolka', 'fundacja'];

export interface ConsentSpec {
  key: string;
  label: string;
  document: string;
  required: boolean;
  /** Subject types this consent applies to (ECOSYSTEM_IDENTITY.md
   * §3a: the two registration modes collect different consent sets —
   * a private person additionally acknowledges the withdrawal
   * instruction, which only consumers receive). */
  appliesTo: readonly SubjectType[];
}

const ENTITY_TYPES: readonly SubjectType[] = ['jdg', 'spolka', 'fundacja'];
const ALL_TYPES: readonly SubjectType[] = ['osoba_prywatna', 'jdg', 'spolka', 'fundacja'];

export const CONSENT_CATALOGUE: readonly ConsentSpec[] = [
  { key: 'regulamin', label: 'Akceptuję Regulamin CORE', document: 'regulamin', required: true, appliesTo: ALL_TYPES },
  { key: 'prywatnosc', label: 'Zapoznałem(-am) się z Polityką prywatności (RODO)', document: 'prywatnosc', required: true, appliesTo: ALL_TYPES },
  { key: 'klauzula_ai', label: 'Rozumiem Klauzulę AI — wyniki AI są pomocnicze i wymagają mojej weryfikacji', document: 'klauzula-ai', required: true, appliesTo: ENTITY_TYPES },
  {
    key: 'odstepienie',
    label: 'Otrzymałem(-am) pouczenie o prawie odstąpienia od umowy w 14 dni (jest w Regulaminie)',
    document: 'regulamin',
    required: true,
    appliesTo: ['osoba_prywatna'],
  },
  { key: 'marketing', label: 'Zgadzam się na informacje handlowe o ekosystemie (opcjonalnie — bez tej zgody konto działa tak samo)', document: 'prywatnosc', required: false, appliesTo: ALL_TYPES },
];

/** Scopes of a registered customer's personal key: the full product
 * surface the PWA uses, WITHOUT 'admin' (the admin panel stays with
 * the owner's declared identity + owner key). */
export const ECOSYSTEM_KEY_SCOPES: readonly string[] = [
  'sources:read',
  'watch:read',
  'watch:write',
  'alerts:read',
  'audit:read',
  'missions:read',
  'missions:write',
  'missions:approve',
  'push:read',
  'push:write',
  'agents:read',
  'learning:read',
  'learning:write',
  'ai:read',
  'core:read',
  'core:write',
  'brain:tasks:read',
  'brain:tasks:write',
  'brain:feedback:write',
  'brain:people:read',
  'brain:people:write',
  'brain:memory:read',
  'brain:memory:write',
];

const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const PBKDF2_ITERATIONS = 100_000;

// ------------------------------------------------------------ password hashing

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64ToBytes(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 1 || iterations > 1_000_000) return false;
  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = base64ToBytes(parts[2]!);
    expected = base64ToBytes(parts[3]!);
  } catch {
    return false;
  }
  const actual = await pbkdf2(password, salt, iterations);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i]! ^ expected[i]!;
  return diff === 0;
}

// ------------------------------------------------------------ rows & DTOs

export interface EcosystemAccountRow {
  id: string;
  email: string;
  password_hash: string;
  subject_type: string;
  display_name: string;
  nip: string | null;
  phone: string | null;
  address: string | null;
  address_correspondence: string | null;
  pesel: string | null;
  representative: string | null;
  organization_id: string;
  personal_key_id: string | null;
  /** CF-28: numer ID użytkownika ekosystemu (migracja 0043) —
   * losowy z puli 100–999999, wieczny, spalany po zamknięciu
   * konta; NULL tylko dla wierszy sprzed backfillu. */
  public_id: number | null;
  status: string;
  tutorial_step: number;
  tutorial_done: number;
  tutorial_skipped: number;
  created_at: string;
  updated_at: string;
}

export function accountDto(row: EcosystemAccountRow): Record<string, unknown> {
  return {
    id: row.id,
    email: row.email,
    subject_type: row.subject_type,
    display_name: row.display_name,
    nip: row.nip,
    phone: row.phone,
    address: row.address,
    address_correspondence: row.address_correspondence,
    pesel: row.pesel,
    representative: row.representative,
    organization_id: row.organization_id,
    public_id: row.public_id,
    status: row.status,
    tutorial: {
      step: row.tutorial_step,
      done: row.tutorial_done === 1,
      skipped: row.tutorial_skipped === 1,
    },
    created_at: row.created_at,
  };
}

export async function loadAccountByEmail(db: D1Database, email: string): Promise<EcosystemAccountRow | null> {
  return db.prepare('SELECT * FROM ecosystem_accounts WHERE email = ?').bind(email).first<EcosystemAccountRow>();
}

export async function loadAccountById(db: D1Database, id: string): Promise<EcosystemAccountRow | null> {
  return db.prepare('SELECT * FROM ecosystem_accounts WHERE id = ?').bind(id).first<EcosystemAccountRow>();
}

export async function listAccountConsents(
  db: D1Database,
  accountId: string,
): Promise<{ consent_key: string; document_version: string; granted: boolean; created_at: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT consent_key, document_version, granted, created_at FROM ecosystem_consents WHERE account_id = ? ORDER BY created_at, consent_key`,
    )
    .bind(accountId)
    .all<{ consent_key: string; document_version: string; granted: number; created_at: string }>();
  return (results ?? []).map((r) => ({
    consent_key: r.consent_key,
    document_version: r.document_version,
    granted: r.granted === 1,
    created_at: r.created_at,
  }));
}

export async function listAppLinks(db: D1Database, organizationId: string): Promise<{ app_key: string; status: string; created_at: string }[]> {
  const { results } = await db
    .prepare('SELECT app_key, status, created_at FROM app_links WHERE organization_id = ? ORDER BY app_key ASC')
    .bind(organizationId)
    .all<{ app_key: string; status: string; created_at: string }>();
  return results;
}

// ------------------------------------------------------------ registration

export interface RegisterInput {
  email: string;
  password: string;
  subjectType: SubjectType;
  displayName: string;
  nip?: string | null;
  phone?: string | null;
  address?: string | null;
  addressCorrespondence?: string | null;
  pesel?: string | null;
  representative?: string | null;
  consents: Record<string, boolean>;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** PESEL checksum (weights 1,3,7,9,1,3,7,9,1,3) — validated only
 * when the private person chooses to provide it; it is OPTIONAL. */
export function validatePesel(raw: string): { ok: boolean; pesel: string } {
  const pesel = raw.replace(/[\s-]/g, '');
  if (!/^\d{11}$/.test(pesel)) return { ok: false, pesel };
  const weights = [1, 3, 7, 9, 1, 3, 7, 9, 1, 3];
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(pesel.charAt(i)) * (weights[i] ?? 0);
  const check = (10 - (sum % 10)) % 10;
  return { ok: check === Number(pesel.charAt(10)), pesel };
}

export function parseRegisterInput(body: Record<string, unknown>): RegisterInput {
  const consentsRaw = (body['consents'] ?? {}) as Record<string, unknown>;
  const consents: Record<string, boolean> = {};
  for (const spec of CONSENT_CATALOGUE) consents[spec.key] = consentsRaw[spec.key] === true;
  const rawType = clean(body['subject_type']);
  return {
    email: clean(body['email']).toLowerCase(),
    password: typeof body['password'] === 'string' ? body['password'] : '',
    subjectType: (SUBJECT_TYPES as readonly string[]).includes(rawType) ? (rawType as SubjectType) : 'jdg',
    displayName: clean(body['display_name']),
    nip: clean(body['nip']) || null,
    phone: clean(body['phone']) || null,
    address: clean(body['address']) || null,
    addressCorrespondence: clean(body['address_correspondence']) || null,
    pesel: clean(body['pesel']) || null,
    representative: clean(body['representative']) || null,
    consents,
  };
}

function randomKeySecret(): { prefix: string; raw: string } {
  const prefixBytes = crypto.getRandomValues(new Uint8Array(4));
  const prefix = `rdr_${[...prefixBytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  const secretBytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const b of secretBytes) bin += String.fromCharCode(b);
  const secret = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { prefix, raw: `${prefix}.${secret}` };
}

export interface RegisterResult {
  account: EcosystemAccountRow;
  sessionToken: string;
  appLinks: { app_key: string; status: string; created_at: string }[];
  /** POCZTA-AXUI: adres tożsamości @axui.pl przydzielony w tym samym
   * batchu co konto (trójtożsamość) — patrz src/mail-identity.ts. */
  mailAddress: string;
}

export async function registerAccount(env: Env, input: RegisterInput): Promise<RegisterResult> {
  const db = env.DB;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(input.email)) {
    throw new HttpError(400, 'invalid_email', 'Podaj poprawny adres e-mail — to Twój login w całym ekosystemie.');
  }
  if (input.password.length < 10) {
    throw new HttpError(400, 'weak_password', 'Hasło musi mieć co najmniej 10 znaków.');
  }
  if (!input.displayName) {
    throw new HttpError(400, 'missing_name', 'Podaj imię i nazwisko albo nazwę podmiotu.');
  }
  // The two registration modes (ECOSYSTEM_IDENTITY.md §3a): an
  // entity registers by NIP (GUS auto-fill, representative); a
  // private person is in NO registry — full manual data, NIP and
  // representative do not apply, PESEL is optional.
  const isPrivate = input.subjectType === 'osoba_prywatna';
  let nip: string | null = null;
  let pesel: string | null = null;
  if (!isPrivate && input.nip) {
    const check = validateNip(input.nip);
    if (!check.ok) throw new HttpError(400, 'invalid_nip', 'NIP ma nieprawidłową sumę kontrolną — sprawdź cyfry.');
    nip = check.nip;
  }
  if (isPrivate && input.pesel) {
    const check = validatePesel(input.pesel);
    if (!check.ok) throw new HttpError(400, 'invalid_pesel', 'PESEL ma nieprawidłową sumę kontrolną — sprawdź cyfry albo zostaw pole puste (jest opcjonalny).');
    pesel = check.pesel;
  }
  for (const spec of CONSENT_CATALOGUE) {
    if (spec.required && spec.appliesTo.includes(input.subjectType) && !input.consents[spec.key]) {
      throw new HttpError(400, 'consent_required', `Wymagana zgoda: ${spec.label}. Bez niej nie założymy konta — to warunek umowy.`);
    }
  }
  const existing = await loadAccountByEmail(db, input.email);
  if (existing) {
    throw new HttpError(409, 'email_exists', 'Konto z tym adresem e-mail już istnieje — zaloguj się zamiast zakładać drugie.');
  }
  // POCZTA-AXUI (trójtożsamość): adres imienazwisko@axui.pl liczony
  // PRZED batchem i dokładany do TEGO SAMEGO batcha — błąd przydziału
  // (nazwa bez liter) przerywa rejestrację, zanim cokolwiek powstanie,
  // a awaria batcha cofa konto, klucz, AppLinki i adres razem.
  const mailAddress = await allocateMailAddress(db, input.displayName, mailDomainOf(env));
  const now = nowIso();
  const accountId = newId();
  const organizationId = `org-${newId()}`;
  const passwordHash = await hashPassword(input.password);
  // The account's personal API key: generated server-side, only its
  // hash is stored and the raw value never leaves the server — the
  // session token is the credential the user actually holds.
  const keyMaterial = randomKeySecret();
  const keyId = newId();
  const keyHash = await sha256Hex(keyMaterial.raw);
  const appLinkRows = (['core', 'saldo', 'halo'] as const).map((appKey) => ({
    id: newId(),
    appKey,
    createdAt: now,
  }));
  // CF-28 (EPICKA REJESTRACJA — FUNDAMENT): numer ID użytkownika
  // przydzielany PRZED batchem, dokładnie jak adres pocztowy wyżej —
  // losowy z darmowej puli 100–999999 (src/account-id.ts), wieczny
  // i spalany po zamknięciu konta. Wyścig równoległych rejestracji
  // rozstrzyga UNIQUE INDEX z migracji 0043: przegrany losuje nowy
  // numer i ponawia CAŁY batch (batch D1 jest atomowy, więc
  // ponowienie niczego nie dubluje), a wyścig na adres e-mail
  // kończy się uczciwym 409 email_exists — jak sprawdzenie wyżej.
  let publicId = await allocatePublicId(db);
  for (let attempt = 0; ; attempt++) {
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO ecosystem_accounts (id, email, password_hash, subject_type, display_name, nip, phone, address, address_correspondence, pesel, representative, organization_id, personal_key_id, status, created_at, updated_at, public_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .bind(
        accountId,
        input.email,
        passwordHash,
        input.subjectType,
        input.displayName,
        nip,
        input.phone,
        input.address,
        isPrivate ? input.addressCorrespondence : null,
        pesel,
        isPrivate ? null : input.representative,
        organizationId,
        keyId,
        now,
        now,
        publicId,
      ),
    db
      .prepare(
        `INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 600, ?)`,
      )
      .bind(keyId, organizationId, 'ecosystem-account', keyMaterial.prefix, keyHash, JSON.stringify([...ECOSYSTEM_KEY_SCOPES]), now),
    db
      .prepare(
        `INSERT INTO ecosystem_mail_addresses (address, account_id, organization_id, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(mailAddress, accountId, organizationId, now),
    ...appLinkRows.map((row) =>
      db
        .prepare(`INSERT INTO app_links (id, organization_id, app_key, status, created_at) VALUES (?, ?, ?, 'active', ?)`)
        .bind(row.id, organizationId, row.appKey, row.createdAt),
    ),
    ...CONSENT_CATALOGUE.filter((spec) => spec.appliesTo.includes(input.subjectType)).map((spec) =>
      db
        .prepare(
          `INSERT INTO ecosystem_consents (id, account_id, consent_key, document_version, granted, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(newId(), accountId, spec.key, LEGAL_PACKAGE_VERSION, input.consents[spec.key] ? 1 : 0, now),
    ),
  ];
    try {
      await db.batch(statements);
      break;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/UNIQUE constraint failed/i.test(message) && /public_id/i.test(message) && attempt < 4) {
        publicId = await allocatePublicId(db);
        continue;
      }
      if (/UNIQUE constraint failed/i.test(message) && /ecosystem_accounts\.email/i.test(message)) {
        throw new HttpError(409, 'email_exists', 'Konto z tym adresem e-mail już istnieje — zaloguj się zamiast zakładać drugie.');
      }
      throw e;
    }
  }
  const sessionToken = await createSession(db, accountId);
  await appendAudit(db, {
    organizationId,
    actorType: 'ecosystem_account',
    action: 'ecosystem.register',
    entityType: 'ecosystem_account',
    entityId: accountId,
    metadata: { app_links: ['core', 'saldo', 'halo'], subject_type: input.subjectType, nip_present: nip !== null, mail_address: mailAddress, public_id: publicId },
  });
  const account = await loadAccountById(db, accountId);
  if (!account) throw new HttpError(500, 'internal_error', 'Account creation failed');
  return { account, sessionToken, appLinks: await listAppLinks(db, organizationId), mailAddress };
}

// ------------------------------------------------------------ sessions

export async function createSession(db: D1Database, accountId: string): Promise<string> {
  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const b of tokenBytes) bin += String.fromCharCode(b);
  const token = `eco_${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  const tokenHash = await sha256Hex(token);
  const now = nowIso();
  await db
    .prepare('INSERT INTO ecosystem_sessions (id, account_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(newId(), accountId, tokenHash, new Date(Date.now() + SESSION_TTL_MS).toISOString(), now)
    .run();
  return token;
}

export async function loginAccount(env: Env, email: string, password: string): Promise<{ account: EcosystemAccountRow; sessionToken: string }> {
  const db = env.DB;
  const account = await loadAccountByEmail(db, email.trim().toLowerCase());
  // One generic refusal for unknown e-mail and wrong password alike —
  // the response never reveals which accounts exist.
  if (!account || account.status !== 'active' || !(await verifyPassword(password, account.password_hash))) {
    throw new HttpError(401, 'invalid_credentials', 'Nieprawidłowy e-mail albo hasło.');
  }
  const sessionToken = await createSession(db, account.id);
  await appendAudit(db, {
    organizationId: account.organization_id,
    actorType: 'ecosystem_account',
    action: 'ecosystem.login',
    entityType: 'ecosystem_account',
    entityId: account.id,
    metadata: {},
  });
  return { account, sessionToken };
}

export async function resolveSessionAccount(env: Env, token: string): Promise<EcosystemAccountRow | null> {
  if (!token.startsWith('eco_')) return null;
  const db = env.DB;
  const tokenHash = await sha256Hex(token);
  const session = await db
    .prepare('SELECT * FROM ecosystem_sessions WHERE token_hash = ?')
    .bind(tokenHash)
    .first<{ id: string; account_id: string; token_hash: string; expires_at: string }>();
  if (!session) return null;
  // The hash was the lookup key; still compare in constant time
  // before trusting the row (same discipline as API keys).
  if (!timingSafeEqualHex(session.token_hash, tokenHash)) return null;
  if (new Date(session.expires_at).getTime() < Date.now()) return null;
  await db.prepare('UPDATE ecosystem_sessions SET last_used_at = ? WHERE id = ?').bind(nowIso(), session.id).run();
  const account = await loadAccountById(db, session.account_id);
  if (!account || account.status !== 'active') return null;
  return account;
}

/** Session gate for the /v1/ecosystem/* account routes (me /
 * tutorial / logout). Accepts the session token as Bearer. */
export async function requireEcosystemSession(env: Env, req: Request): Promise<EcosystemAccountRow> {
  const header = req.headers.get('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  const account = token ? await resolveSessionAccount(env, token) : null;
  if (!account) throw new HttpError(401, 'unauthorized', 'Zaloguj się kontem ekosystemu, żeby kontynuować.');
  return account;
}

export async function revokeSession(env: Env, req: Request): Promise<void> {
  const header = req.headers.get('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!token.startsWith('eco_')) return;
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare('DELETE FROM ecosystem_sessions WHERE token_hash = ?').bind(tokenHash).run();
}

/** The ApiKeyContext of an account session, built from the account's
 * personal key row — used by src/auth.ts so a logged-in account can
 * call every existing /v1 route with its session token. */
export async function sessionKeyContext(env: Env, account: EcosystemAccountRow): Promise<ApiKeyContext | null> {
  if (!account.personal_key_id) return null;
  const row = await env.DB
    .prepare('SELECT * FROM api_keys WHERE id = ?')
    .bind(account.personal_key_id)
    .first<{ id: string; organization_id: string; name: string; scopes: string; revoked_at: string | null; expires_at: string | null; application_id: string | null }>();
  if (!row || row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
  return {
    keyId: row.id,
    organizationId: row.organization_id,
    scopes: JSON.parse(row.scopes) as string[],
    keyName: row.name,
    applicationId: row.application_id ?? null,
  };
}

// ------------------------------------------------------------ tutorial progress

export async function updateTutorial(
  env: Env,
  account: EcosystemAccountRow,
  patch: { step?: number; done?: boolean; skipped?: boolean },
): Promise<EcosystemAccountRow> {
  const step = patch.step !== undefined ? Math.max(0, Math.min(20, Math.floor(patch.step))) : account.tutorial_step;
  const done = patch.done !== undefined ? (patch.done ? 1 : 0) : account.tutorial_done;
  const skipped = patch.skipped !== undefined ? (patch.skipped ? 1 : 0) : account.tutorial_skipped;
  await env.DB
    .prepare('UPDATE ecosystem_accounts SET tutorial_step = ?, tutorial_done = ?, tutorial_skipped = ?, updated_at = ? WHERE id = ?')
    .bind(step, done, skipped, nowIso(), account.id)
    .run();
  const updated = await loadAccountById(env.DB, account.id);
  if (!updated) throw new HttpError(500, 'internal_error', 'Account vanished during tutorial update');
  return updated;
}
