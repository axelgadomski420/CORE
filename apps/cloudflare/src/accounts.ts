import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import { sessionTokenFromRequest } from './session-cookie.js';
import type { Env } from './providers.js';
import { sha256Hex, timingSafeEqualHex } from './util.js';
import { validateNip } from './gus.js';
import { insertMailAddressResilient, loadMailAddress, mailDomainOf, resumeMailAddress, suspendMailAddress } from './mail-identity.js';
import { allocatePublicId } from './account-id.js';
import { ensureCoreMainNumber, provisionNumberForPerson, updateTelephonySettings } from './numbers.js';
import { normalizePhoneE164, phoneHash } from './phonebook.js';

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
  /** CF-33 (migracja 0047): jawna rola konta — 'user' albo
   * 'owner'. Rola właściciela wynika z tej kolumny ALBO
   * z deklaracji ADMIN_EMAIL (accountRole niżej); konta
   * ekosystemu nadal NIGDY nie mają scope'u 'admin' w sensie
   * klucza API — rola to osobny atrybut, sprawdzany serwerowo. */
  role: string;
  /** CF-28: numer ID użytkownika ekosystemu (migracja 0043) —
   * losowy z puli 100–999999, wieczny, spalany po zamknięciu
   * konta; NULL tylko dla wierszy sprzed backfillu. */
  public_id: number | null;
  /** CF-30: kolor znaku profilu z palety podmiotów AXUI (hex)
   * albo NULL = domyślny kolor CORE; patrz PROFILE_ACCENTS. */
  profile_accent: string | null;
  /** CF-30: czy warstwa publiczna profilu (/p/<ID>) pokazuje
   * nazwę wyświetlaną (1) czy tylko numer, znak i datę (0). */
  profile_show_name: number;
  status: string;
  /** CF-30: etap rejestracji modelu dwuetapowego (migracja
   * 0045) — 'free' = etap darmowy (tylko samouczek
   * i wprowadzenie, bez adresu @axui.pl i bez kontekstu
   * klucza); 'full' = pełne konto po opłaconej aktywacji.
   * Osobna oś niż status (cykl życia), bo status ma CHECK
   * z migracji 0024 bez wartości dla etapu wstępnego. */
  registration_stage: 'free' | 'full';
  /** CF-32 (migracja 0046): subskrypcja Stripe pełnej rejestracji
   * (abonament 15 zł/mies.) — zdarzenia cyklu życia trafiają po niej
   * w konto; identyfikatory zostają na koncie także po zakończeniu
   * (historia), nowa aktywacja je nadpisuje. */
  stripe_subscription_id: string | null;
  stripe_customer_id: string | null;
  /** CF-32: koniec bieżącego opłaconego okresu abonamentu (ISO)
   * z ostatniego invoice.paid; NULL poza abonamentem. */
  registration_period_end: string | null;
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
    profile_accent: row.profile_accent,
    profile_show_name: row.profile_show_name === 1,
    status: row.status,
    registration_stage: row.registration_stage,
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
  /** CF-30 (model dwuetapowy, decyzja właściciela 2026-12-23
   * 02:47): darmowa rejestracja adresu @axui.pl NIE przydziela —
   * adres powstaje dopiero przy aktywacji pełnego konta
   * (activateFullRegistration po webhooku Stripe), więc tu zawsze
   * null. Pole zostaje w wyniku, bo odpowiedź API je niesie. */
  mailAddress: string | null;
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
  // CF-35: numer telefonu z formularza staje się adresem AXUI w
  // modelu WhatsApp (rejestr 0050) — walidacja E.164 i wpis do
  // rejestru w tym samym batchu co konto (status 'declared';
  // osiągalność potwierdzi połączenie testowe CORE). Numer jest
  // opcjonalny: konto bez numeru działa jak dotąd, numer można
  // dopisać w profilu (PUT /v1/phone).
  let phoneE164: string | null = null;
  let phoneHashValue: string | null = null;
  if (input.phone) {
    phoneE164 = normalizePhoneE164(input.phone);
    if (!phoneE164) {
      throw new HttpError(400, 'invalid_phone', 'Numer telefonu musi być w formacie międzynarodowym, np. +48 600 100 200 — albo zostaw pole puste.');
    }
    phoneHashValue = await phoneHash(phoneE164);
    const taken = await db.prepare('SELECT account_id FROM phone_registry WHERE phone_hash = ?').bind(phoneHashValue).first<{ account_id: string }>();
    if (taken) {
      throw new HttpError(409, 'phone_taken', 'Ten numer telefonu jest już przypisany do innego konta AXUI. Jeden numer = jedno konto.');
    }
    const released = await db
      .prepare('SELECT id FROM phone_registry_released WHERE phone_hash = ? AND release_after > ? LIMIT 1')
      .bind(phoneHashValue, nowIso())
      .first<{ id: string }>();
    if (released) {
      throw new HttpError(409, 'phone_in_carencja', 'Ten numer został niedawno zwolniony przez inne konto i wraca do puli po okresie karencji (30 dni).');
    }
  }
  // CF-30 (model dwuetapowy, decyzja właściciela 2026-12-23 02:47):
  // darmowa rejestracja tworzy konto WSTĘPNE (registration_stage='free')
  // — numer ID od razu, ale BEZ adresu @axui.pl i bez dostępu do
  // ekosystemu; adres i pełny profil powstają dopiero przy
  // aktywacji pełnego konta po płatności 15 zł (webhook Stripe,
  // activateFullRegistration niżej). Nazwa bez liter niczego tu
  // nie blokuje — adres ma na nią fallback dopiero przy aktywacji.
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
        `INSERT INTO ecosystem_accounts (id, email, password_hash, subject_type, display_name, nip, phone, address, address_correspondence, pesel, representative, organization_id, personal_key_id, status, registration_stage, created_at, updated_at, public_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'free', ?, ?, ?)`,
      )
      .bind(
        accountId,
        input.email,
        passwordHash,
        input.subjectType,
        input.displayName,
        nip,
        phoneE164 ?? input.phone,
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
    ...(phoneE164 && phoneHashValue
      ? [
          db
            .prepare(
              `INSERT INTO phone_registry (id, account_id, public_id, phone_e164, phone_hash, status, created_at, verified_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'declared', ?, NULL, ?)`,
            )
            .bind(newId(), accountId, publicId, phoneE164, phoneHashValue, now, now),
        ]
      : []),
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
      if (/UNIQUE constraint failed/i.test(message) && /phone_registry/i.test(message)) {
        throw new HttpError(409, 'phone_taken', 'Ten numer telefonu jest już przypisany do innego konta AXUI. Jeden numer = jedno konto.');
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
    metadata: { app_links: ['core', 'saldo', 'halo'], subject_type: input.subjectType, nip_present: nip !== null, mail_address: null, stage: 'free', public_id: publicId },
  });
  const account = await loadAccountById(db, accountId);
  if (!account) throw new HttpError(500, 'internal_error', 'Account creation failed');
  return { account, sessionToken, appLinks: await listAppLinks(db, organizationId), mailAddress: null };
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

/** CF-33: serwerowy limit bezczynności sesji ekosystemu —
 * 7 dni od ostatniego użycia (projekt SSO §3.2/§3.6: współdzielone
 * urządzenie nie trzyma konta otwartego miesiącami tylko dlatego,
 * że bezwzględny termin sesji to 30 dni). Aktywność mierzy
 * last_used_at, aktualizowane przy każdym rozwiązaniu sesji;
 * dla świeżej sesji (NULL) liczy się created_at. Sesja po limicie
 * jest KASOWANA, nie tylko odrzucana — lista sesji w profilu
 * pokazuje wyłącznie żywe sesje. */
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60_000;

export interface ResolvedSession {
  account: EcosystemAccountRow;
  sessionId: string;
  expiresAt: string;
  /** Znacznik step-upu Panelu admina w tej sesji (migracja 0047);
   * null = panel zamknięty, dopóki właściciel nie potwierdzi
   * hasłem (POST /v1/ecosystem/admin/stepup). */
  adminUnlockedAt: string | null;
}

interface EcosystemSessionRow {
  id: string;
  account_id: string;
  token_hash: string;
  expires_at: string;
  created_at: string;
  last_used_at: string | null;
  admin_unlocked_at: string | null;
}

/** Pełne rozwiązanie sesji: konto + wiersz sesji. Jedno źródło
 * prawdy dla Bearer i cookie (src/session-cookie.ts) — nośnik
 * nie zmienia reguł: hash SHA-256, porównanie stałoczasowe,
 * termin 30 dni, limit bezczynności 7 dni, konto aktywne. */
export async function resolveSession(env: Env, token: string): Promise<ResolvedSession | null> {
  if (!token.startsWith('eco_')) return null;
  const db = env.DB;
  const tokenHash = await sha256Hex(token);
  const session = await db
    .prepare('SELECT * FROM ecosystem_sessions WHERE token_hash = ?')
    .bind(tokenHash)
    .first<EcosystemSessionRow>();
  if (!session) return null;
  // The hash was the lookup key; still compare in constant time
  // before trusting the row (same discipline as API keys).
  if (!timingSafeEqualHex(session.token_hash, tokenHash)) return null;
  if (new Date(session.expires_at).getTime() < Date.now()) return null;
  const lastActivity = session.last_used_at ?? session.created_at;
  if (Date.now() - new Date(lastActivity).getTime() > SESSION_IDLE_MS) {
    await db.prepare('DELETE FROM ecosystem_sessions WHERE id = ?').bind(session.id).run();
    return null;
  }
  await db.prepare('UPDATE ecosystem_sessions SET last_used_at = ? WHERE id = ?').bind(nowIso(), session.id).run();
  const account = await loadAccountById(db, session.account_id);
  if (!account || account.status !== 'active') return null;
  return { account, sessionId: session.id, expiresAt: session.expires_at, adminUnlockedAt: session.admin_unlocked_at ?? null };
}

export async function resolveSessionAccount(env: Env, token: string): Promise<EcosystemAccountRow | null> {
  const resolved = await resolveSession(env, token);
  return resolved?.account ?? null;
}

/** CF-33: rola konta ekosystemu. 'owner' ma konto z jawną rolą
 * w kolumnie (migracja 0047) ALBO konto, którego e-mail jest
 * zadeklarowaną tożsamością właściciela (ADMIN_EMAIL) — dzięki
 * temu istniejące konto właściciela ma rolę od razu, bez ręcznej
 * operacji na bazie. Sam e-mail nigdy nie jest poświadczeniem:
 * rola działa wyłącznie w parze z sesją zalogowanego konta
 * (hasło PBKDF2), a Panel admina dokłada step-up hasłem. */
export type AccountRole = 'user' | 'owner';

export function accountRole(env: Env, account: EcosystemAccountRow): AccountRole {
  if (account.role === 'owner') return 'owner';
  const declared = (env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  if (declared && account.email.trim().toLowerCase() === declared) return 'owner';
  return 'user';
}

/** Session gate for the /v1/ecosystem/* account routes (me /
 * tutorial / logout). CF-33: accepts the session token as Bearer
 * (droga maszynowa/przejściowa) ALBO z cookie `axui_session`
 * (droga użytkownika po fazie 0) — reguły sesji są te same. */
export async function requireEcosystemSession(env: Env, req: Request): Promise<EcosystemAccountRow> {
  const resolved = await requireEcosystemSessionResolved(env, req);
  return resolved.account;
}

/** Jak requireEcosystemSession, ale zwraca też wiersz sesji —
 * dla tras, które muszą wiedzieć, KTÓRA sesja woła (lista sesji
 * ze znacznikiem bieżącej, step-up Panelu admina). */
export async function requireEcosystemSessionResolved(env: Env, req: Request): Promise<ResolvedSession> {
  const token = sessionTokenFromRequest(req);
  const resolved = token ? await resolveSession(env, token) : null;
  if (!resolved) throw new HttpError(401, 'unauthorized', 'Zaloguj się kontem ekosystemu, żeby kontynuować.');
  return resolved;
}

export async function revokeSession(env: Env, req: Request): Promise<void> {
  const token = sessionTokenFromRequest(req);
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare('DELETE FROM ecosystem_sessions WHERE token_hash = ?').bind(tokenHash).run();
}

export interface AccountSessionInfo {
  id: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
}

/** Żywe sesje konta dla profilu CORE (projekt SSO §3.5): kiedy
 * powstały i kiedy ostatnio działały. Tokenów ani hashy lista
 * nigdy nie pokazuje. */
export async function listAccountSessions(db: D1Database, accountId: string): Promise<AccountSessionInfo[]> {
  const { results } = await db
    .prepare('SELECT id, created_at, last_used_at, expires_at FROM ecosystem_sessions WHERE account_id = ? ORDER BY created_at DESC')
    .bind(accountId)
    .all<AccountSessionInfo>();
  return results ?? [];
}

/** „Wyloguj wszędzie": kasuje WSZYSTKIE sesje konta — bieżącą
 * i każdą inną (projekt SSO §3.5). Po tym wywołaniu cookie
 * w każdej przeglądarce jest martwym ciągiem znaków. */
export async function revokeAllSessions(db: D1Database, accountId: string): Promise<void> {
  await db.prepare('DELETE FROM ecosystem_sessions WHERE account_id = ?').bind(accountId).run();
}

/**
 * CF-33: step-up do Panelu admina (projekt SSO §3.6/§3.8).
 * Wejście do panelu wymaga konta z rolą owner ORAZ ponownego
 * podania hasła konta — w ramach bieżącej sesji, raz. To nie
 * jest klucz ani drugie logowanie: to potwierdzenie hasłem,
 * jak w banku przy akcji wrażliwej. Odblokowanie żyje w wierszu
 * sesji (admin_unlocked_at) i umiera razem z nią.
 */
export async function stepUpAdmin(env: Env, resolved: ResolvedSession, password: string): Promise<void> {
  if (accountRole(env, resolved.account) !== 'owner') {
    throw new HttpError(403, 'owner_required', 'Panel admina jest dostępny tylko dla konta właściciela ekosystemu.');
  }
  if (!(await verifyPassword(password, resolved.account.password_hash))) {
    throw new HttpError(401, 'invalid_password', 'Hasło się nie zgadza — Panel admina zostaje zamknięty.');
  }
  await env.DB
    .prepare('UPDATE ecosystem_sessions SET admin_unlocked_at = ? WHERE id = ?')
    .bind(nowIso(), resolved.sessionId)
    .run();
  await appendAudit(env.DB, {
    organizationId: resolved.account.organization_id,
    actorType: 'ecosystem_account',
    action: 'ecosystem.admin_stepup',
    entityType: 'ecosystem_account',
    entityId: resolved.account.id,
    metadata: { session_id: resolved.sessionId },
  });
}

/** The ApiKeyContext of an account session, built from the account's
 * personal key row — used by src/auth.ts so a logged-in account can
 * call every existing /v1 route with its session token. */
export async function sessionKeyContext(env: Env, account: EcosystemAccountRow): Promise<ApiKeyContext | null> {
  // CF-30 (model dwuetapowy): konto WSTĘPNE (registration_stage
  // ='free') nie ma kontekstu klucza — sesja ekosystemu działa
  // wtedy wyłącznie na trasach /v1/ecosystem/* (me, samouczek,
  // profil wstępny, checkout pełnej rejestracji). Czat, AppLink
  // i reszta API odblokowują się dopiero na pełnym koncie
  // (registration_stage='full'). Bramka jest serwerowa, nie
  // kosmetyczna: interfejs tylko ją pokazuje.
  if (account.registration_stage === 'free') return null;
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

// ------------------------------------------------------------ CF-30: epicki profil + aktywacja pełnego konta
//
// Model dwuetapowy (decyzja właściciela 2026-12-23 02:47):
// rejestracja darmowa daje konto wstępne (registration_stage='free'; numer ID,
// samouczek, wprowadzenie, profil wstępny), a PEŁNA rejestracja —
// abonament 15 zł miesięcznie (CF-32, decyzja właściciela
// 2026-12-23 03:36; wcześniej 15 zł jednorazowo) — po
// zweryfikowanym webhooku Stripe (rodzaj zakupu
// 'pelna_rejestracja', src/stripe.ts) — woła
// activateFullRegistration: konto przechodzi na 'active',
// dostaje adres imienazwisko@axui.pl przydzielony odpornie na
// kolizje (src/mail-identity.ts) i pełny epicki profil. Koniec
// abonamentu (customer.subscription.deleted) cofa konto do
// etapu 'free' przez deactivateFullRegistration: numer ID,
// dane i WIERSZ adresu zostają, adres jest tylko zawieszony.

/** Paleta kolorów znaku profilu: sześć podmiotów AXUI (rejestr
 * brandowy 2026-12-23). NULL w bazie = domyślny kolor CORE. */
export const PROFILE_ACCENTS: readonly { key: string; hex: string; label: string }[] = [
  { key: 'core', hex: '#3d348b', label: 'CORE (indygo)' },
  { key: 'saldo', hex: '#0a6e4f', label: 'SALDO (szmaragd)' },
  { key: 'halo', hex: '#c2185b', label: 'HALO (róż)' },
  { key: 'lens', hex: '#856800', label: 'LENS (złoto)' },
  { key: 'legal', hex: '#7a1f2b', label: 'LEGAL (bordo)' },
  { key: 'store', hex: '#374151', label: 'STORE (grafit)' },
];

export async function loadAccountByOrganizationId(db: D1Database, organizationId: string): Promise<EcosystemAccountRow | null> {
  return db.prepare('SELECT * FROM ecosystem_accounts WHERE organization_id = ?').bind(organizationId).first<EcosystemAccountRow>();
}

/** Konto po numerze ID — dla publicznej warstwy profilu /p/<ID>. */
export async function loadAccountByPublicId(db: D1Database, publicId: number): Promise<EcosystemAccountRow | null> {
  return db.prepare('SELECT * FROM ecosystem_accounts WHERE public_id = ?').bind(publicId).first<EcosystemAccountRow>();
}

/** Zmiana epickiego profilu przez właściciela konta (rozmowa /
 * przełączniki w widoku profilu — bez ekranu ustawień): kolor
 * znaku wyłącznie z palety podmiotów, widoczność nazwy w warstwie
 * publicznej. Zwraca zaktualizowane konto. */
export async function updateProfile(
  env: Env,
  account: EcosystemAccountRow,
  patch: { profileAccent?: string | null; profileShowName?: boolean },
): Promise<EcosystemAccountRow> {
  let accent = account.profile_accent;
  if (patch.profileAccent !== undefined) {
    if (patch.profileAccent === null) {
      accent = null;
    } else {
      const hit = PROFILE_ACCENTS.find((a) => a.hex === patch.profileAccent || a.key === patch.profileAccent);
      if (!hit) {
        throw new HttpError(400, 'invalid_accent', 'Kolor znaku wybierasz z palety podmiotów AXUI — inny odcień nie istnieje w profilu.');
      }
      accent = hit.hex;
    }
  }
  const showName = patch.profileShowName !== undefined ? (patch.profileShowName ? 1 : 0) : account.profile_show_name;
  await env.DB
    .prepare('UPDATE ecosystem_accounts SET profile_accent = ?, profile_show_name = ?, updated_at = ? WHERE id = ?')
    .bind(accent, showName, nowIso(), account.id)
    .run();
  const updated = await loadAccountById(env.DB, account.id);
  if (!updated) throw new HttpError(500, 'internal_error', 'Account vanished during profile update');
  return updated;
}

export interface FullRegistrationResult {
  account: EcosystemAccountRow;
  mailAddress: string;
  /** true, gdy konto było już pełne (drugi webhook / drugie
   * opłacone przejście): aktywacja jest dokładnie-raz, ponowienie
   * niczego nie dubluje i nie nadpisuje adresu. */
  alreadyActive: boolean;
  /** Wyniki provisioningu numerów Zadarma (osobny, miękki krok —
   * patrz provisionEcosystemNumbers): outcome'y silnika numerów
   * albo 'error' z komunikatem, gdy krok się wywrócił. */
  numbers: Record<string, unknown>;
}

/**
 * CF-30 / ZADARMA: krok numeru w aktywacji pełnego konta.
 * Silnik numerów (src/numbers.ts) kupuje NA ŻĄDANIE przez API
 * Zadarma — żaden zapas numerów nie istnieje i nie jest
 * potrzebny. Dla organizacji konta ustawiamy politykę z decyzji
 * właściciela (2026-12-23 02:56): automatyka dla użytkowników
 * WŁĄCZONA, akceptacja ręczna WYŁĄCZONA, ale twardy limit
 * budżetu 200 zł/mies. (monthly_budget_minor = 20000) i kraj PL
 * — zamówienie, które nie mieści się w limicie albo którego
 * kosztu silnik nie zna, PARKUJE do akceptacji, jak przewiduje
 * silnik (bramka budżetowa w requestNumberOrder).
 *
 * Krok jest MIĘKKI: Zadarma nieskonfigurowana, centrala
 * nieaktywna albo odmowa dostawcy NIE wywracają aktywacji —
 * pełne konto powstaje tak czy inaczej, a zamówienie zostaje
 * w systemie ze swoim prawdziwym statusem (queued /
 * pending_approval / failed z powodem), nigdy z wymyślonym
 * numerem. person_id zamówienia user_did to ID konta
 * ekosystemu: w swojej organizacji konto JEST osobą, do której
 * numer należy. Dedupe silnika (already_assigned /
 * already_open) czyni ponowienia bezpiecznymi.
 *
 * OKRES ZAMÓWIENIA: months = 1 — rozliczenie MIESIĘCZNE
 * (korekta właściciela 2026-12-23 03:03: polski numer
 * stacjonarny Zadarma kosztuje 14 zł/mies. przy rozliczeniu
 * miesięcznym, a 7 zł/mies. przy zamówieniu na 12 miesięcy
 * z góry, tj. 84 zł/rok). Miesięczne jest spójne z miesięcznym
 * limitem budżetu 200 zł; przedpłata roczna to OSOBNA decyzja
 * właściciela — nie włączamy jej po cichu.
 */
export async function provisionEcosystemNumbers(env: Env, account: EcosystemAccountRow): Promise<Record<string, unknown>> {
  const key: ApiKeyContext = {
    keyId: 'stripe-webhook',
    organizationId: account.organization_id,
    scopes: [],
    keyName: 'stripe-webhook',
    applicationId: null,
  };
  await updateTelephonySettings(env.DB, key, {
    auto_provision_users: true,
    require_approval: false,
    monthly_budget_minor: 20000,
    country: 'PL',
    currency: 'PLN',
  });
  const main = await ensureCoreMainNumber(env, account.organization_id, 'stripe-webhook', 1);
  const userDid = await provisionNumberForPerson(env, account.organization_id, account.id, 'stripe-webhook', 1);
  return { core_main: main.outcome, user_did: userDid.outcome, months: 1, billing: 'monthly' };
}

/**
 * Aktywacja PEŁNEGO konta po zweryfikowanej płatności abonamentu
 * 15 zł/mies. (wywołuje wyłącznie handler webhooka Stripe —
 * checkout.session.completed oraz invoice.paid przy reaktywacji).
 * Kolejność: najpierw adres (odporny przydział z mail-identity),
 * potem status 'active' — gdyby adres się nie udał, wyjątek cofa
 * roszczenie webhooka i Stripe ponawia zdarzenie, a konto
 * zostaje wstępne zamiast zostać „pełne bez adresu". Na końcu
 * miękki krok numerów Zadarma (provisionEcosystemNumbers):
 * jego porażka niczego nie cofa — zamówienie i jego prawdziwy
 * status są dowodem, nie wyjątek.
 *
 * CF-32: opcjonalny parametr `stripe` niesie identyfikatory
 * subskrypcji z sesji checkoutu — zapisujemy je na koncie, żeby
 * zdarzenia cyklu życia (invoice.paid / subscription.deleted)
 * trafiały w to konto; przy reaktywacji aktywacja zdejmuje też
 * zawieszenie adresu (ten sam adres wraca do działania).
 */
export async function activateFullRegistration(
  env: Env,
  organizationId: string,
  ref: string,
  stripe?: { subscriptionId?: string | null; customerId?: string | null },
): Promise<FullRegistrationResult> {
  const db = env.DB;
  const account = await loadAccountByOrganizationId(db, organizationId);
  if (!account) throw new HttpError(404, 'account_not_found', 'Webhook pełnej rejestracji nie znalazł konta dla tej organizacji.');
  const existingAddress = await loadMailAddress(db, account.id);
  const alreadyActive = account.registration_stage === 'full' && existingAddress !== null;
  const mailAddress = existingAddress ?? (await insertMailAddressResilient(
    db,
    { id: account.id, organizationId: account.organization_id, displayName: account.display_name, publicId: account.public_id },
    mailDomainOf(env),
    nowIso(),
  ));
  // Reaktywacja po zakończeniu abonamentu: adres istnieje, ale
  // jest zawieszony — aktywacja zdejmuje zawieszenie (no-op,
  // gdy adres działa).
  await resumeMailAddress(db, account.id);
  if (stripe?.subscriptionId || stripe?.customerId) {
    await db
      .prepare('UPDATE ecosystem_accounts SET stripe_subscription_id = COALESCE(?, stripe_subscription_id), stripe_customer_id = COALESCE(?, stripe_customer_id), updated_at = ? WHERE id = ?')
      .bind(stripe.subscriptionId ?? null, stripe.customerId ?? null, nowIso(), account.id)
      .run();
  }
  if (account.registration_stage !== 'full') {
    await db
      .prepare("UPDATE ecosystem_accounts SET registration_stage = 'full', updated_at = ? WHERE id = ?")
      .bind(nowIso(), account.id)
      .run();
  }
  let numbers: Record<string, unknown>;
  try {
    numbers = await provisionEcosystemNumbers(env, account);
  } catch (e) {
    numbers = { error: e instanceof Error ? e.message : String(e) };
  }
  if (!alreadyActive) {
    await appendAudit(db, {
      organizationId: account.organization_id,
      actorType: 'stripe_webhook',
      action: 'ecosystem.full_registration',
      entityType: 'ecosystem_account',
      entityId: account.id,
      metadata: { mail_address: mailAddress, public_id: account.public_id, ref, numbers },
    });
  }
  const updated = await loadAccountById(db, account.id);
  if (!updated) throw new HttpError(500, 'internal_error', 'Account vanished during full registration activation');
  return { account: updated, mailAddress, alreadyActive, numbers };
}

/** CF-32: konto po identyfikatorze subskrypcji Stripe — adresat
 * zdarzeń cyklu życia abonamentu pełnej rejestracji. */
export async function loadAccountBySubscriptionId(db: D1Database, subscriptionId: string): Promise<EcosystemAccountRow | null> {
  return db.prepare('SELECT * FROM ecosystem_accounts WHERE stripe_subscription_id = ?').bind(subscriptionId).first<EcosystemAccountRow>();
}

export interface EndFullRegistrationResult {
  found: boolean;
  alreadyFree?: boolean;
  account?: EcosystemAccountRow;
}

/**
 * CF-32: zakończenie PEŁNEJ rejestracji (webhook
 * customer.subscription.deleted — Stripe wysyła je dokładnie
 * z końcem opłaconego okresu, także przy cancel_at_period_end,
 * więc polityka „free dopiero po okresie" realizuje się sama).
 * Konto wraca do etapu 'free'; numer ID, dane, profil i WIERSZ
 * adresu zostają — adres jest tylko ZAWIESZONY (mail-identity),
 * a identyfikatory subskrypcji zostają na koncie jako historia
 * (nowa aktywacja je nadpisze). Powrót przez invoice.paid albo
 * nowy checkout odtwarza stan 1:1 (activateFullRegistration).
 */
export async function deactivateFullRegistration(env: Env, subscriptionId: string, ref: string): Promise<EndFullRegistrationResult> {
  const db = env.DB;
  const account = await loadAccountBySubscriptionId(db, subscriptionId);
  if (!account) return { found: false };
  if (account.registration_stage === 'free') return { found: true, alreadyFree: true, account };
  await db
    .prepare("UPDATE ecosystem_accounts SET registration_stage = 'free', registration_period_end = NULL, updated_at = ? WHERE id = ?")
    .bind(nowIso(), account.id)
    .run();
  await suspendMailAddress(db, account.id, nowIso());
  await appendAudit(db, {
    organizationId: account.organization_id,
    actorType: 'stripe_webhook',
    action: 'ecosystem.full_registration_ended',
    entityType: 'ecosystem_account',
    entityId: account.id,
    metadata: { reason: 'subscription_ended', subscription_id: subscriptionId, public_id: account.public_id, ref },
  });
  const updated = await loadAccountById(db, account.id);
  if (!updated) throw new HttpError(500, 'internal_error', 'Account vanished during full registration deactivation');
  return { found: true, alreadyFree: false, account: updated };
}

/** Stan numeru AXUI konta dla profilu (uczciwy, z prawdziwych
 * wierszy): przydzielony numer, status otwartego zamówienia
 * albo null (żadnego zamówienia — np. konto wstępne). */
export async function loadAccountPhoneState(
  db: D1Database,
  organizationId: string,
  accountId: string,
): Promise<{ number: string | null; order_status: string | null }> {
  const assigned = await db
    .prepare("SELECT number FROM phone_numbers WHERE organization_id = ? AND role = 'user_did' AND person_id = ? AND status IN ('active','provisioning') ORDER BY created_at ASC LIMIT 1")
    .bind(organizationId, accountId)
    .first<{ number: string }>();
  if (assigned) return { number: assigned.number, order_status: null };
  const open = await db
    .prepare("SELECT status FROM number_orders WHERE organization_id = ? AND kind = 'order' AND role = 'user_did' AND person_id = ? AND status IN ('pending_approval','queued','running','failed') ORDER BY created_at DESC LIMIT 1")
    .bind(organizationId, accountId)
    .first<{ status: string }>();
  return { number: null, order_status: open?.status ?? null };
}
