import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildCallerProfile,
  composeCallerBrief,
  editDistance,
  emailLooksAlike,
  extractEmail,
  recordMailInteraction,
  recordTelephonyCallInteraction,
} from '../src/caller-profile.js';
import type { Env } from '../src/providers.js';
import { handleZadarmaWebhook, parseZadarmaWebhook, zadarmaSignatureData } from '../src/telephony.js';

/**
 * PROFIL ROZMÓWCY (etap A) — resolver profilu w CORE: rozpoznanie
 * wyłącznie dokładnym dopasowaniem (rejestr numerów / fakt
 * kontaktowy / rejestr adresów trójtożsamości), podobieństwo jako
 * flaga tarczy, wspólny wątek telefonu i poczty osoby, otwarte
 * sprawy, ustalenia asserted vs candidate, zapis interakcji (K3)
 * i brief sekretarki (K6). Dane syntetyczne; żaden numer nie jest
 * zamawiany ani wywoływany.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

const SECRET = 'zadarma-secret-test';
const ORG = 'org-prof';
const ORG_ANNA = 'org-anna';
const DID = '+48577111222';
const PHONE_A = '+48600100200';
const PHONE_A_DIGITS = '48600100200';
const EMAIL_A = 'jan.kowalski@example.com';
const EMAIL_ANNA = 'annanowak@axui.pl';
const PHONE_ANNA = '+48777888999';

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-profile-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'profile-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'profile-test' } },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: { 'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' } },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
  await seed();
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

const env = (): Env =>
  ({ DB: db, ZADARMA_API_KEY: 'zadarma-key-test', ZADARMA_API_SECRET: SECRET, PEOPLE_HMAC_KEY: 'people-hmac-test' }) as unknown as Env;

const T0 = '2026-12-10T10:00:00.000Z';

async function insertPerson(id: string, org: string, name: string): Promise<void> {
  await db
    .prepare('INSERT INTO persons (id, organization_id, display_name, status, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, 1)')
    .bind(id, org, name, 'active', T0, T0)
    .run();
}

async function insertFact(
  id: string,
  org: string,
  personId: string,
  category: string,
  predicate: string,
  value: string,
  opts: { normalized?: string; assertion?: string; sensitivity?: string; source?: string } = {},
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO person_facts (id, organization_id, person_id, category, predicate, value_json, normalized_value,
         sensitivity, assertion_state, status, confidence, source_kind, source_application_id, source_actor_id,
         source_ref, source_event_id, evidence_json, observed_at, recorded_at, review_after, inference_method,
         inference_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0.9, ?, NULL, NULL, NULL, NULL, '[]', ?, ?, NULL, NULL, NULL, ?, ?)`,
    )
    .bind(
      id,
      org,
      personId,
      category,
      predicate,
      JSON.stringify(value),
      opts.normalized ?? value,
      opts.sensitivity ?? 'standard',
      opts.assertion ?? 'asserted',
      opts.source ?? 'explicit_statement',
      T0,
      T0,
      T0,
      T0,
    )
    .run();
}

async function insertNumber(id: string, org: string, number: string, role: string, personId: string | null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO phone_numbers (id, organization_id, provider, number, role, person_id, status, monthly_minor, currency, sip_id, period_end, provider_json, created_at, updated_at)
       VALUES (?, ?, 'zadarma', ?, ?, ?, 'active', 0, 'PLN', NULL, ?, '{}', ?, ?)`,
    )
    .bind(id, org, number, role, personId, T0, T0, T0)
    .run();
}

async function seed(): Promise<void> {
  // Organizacja właściciela: numer główny (webhook DID).
  await insertNumber('num-org-main', ORG, DID, 'core_main', null);
  // Osoba A: znany kontakt z obu kanałów + ustalenia.
  await insertPerson('person-a', ORG, 'Jan Kowalski');
  await insertFact('fact-a-phone', ORG, 'person-a', 'contact', 'phone', PHONE_A, { normalized: PHONE_A_DIGITS });
  await insertFact('fact-a-email', ORG, 'person-a', 'contact', 'email', EMAIL_A);
  await insertFact('fact-a-agree', ORG, 'person-a', 'arrangement', 'termin spotkania', 'wtorek 10:00');
  await insertFact('fact-a-cand', ORG, 'person-a', 'preference', 'preferowany kanał', 'telefon', { assertion: 'candidate', source: 'inference' });
  await insertFact('fact-a-sens', ORG, 'person-a', 'health', 'stan zdrowia', 'poufne', { sensitivity: 'sensitive' });
  // Osoba B (Anna): konto ekosystemu w INNEJ organizacji + osoba
  // w rejestrze właściciela z adresem trójtożsamości jako kontaktem.
  await insertPerson('person-anna', ORG_ANNA, 'Anna Nowak');
  await db
    .prepare(
      `INSERT INTO ecosystem_accounts (id, email, password_hash, subject_type, display_name, nip, phone, address, address_correspondence, pesel, representative, organization_id, personal_key_id, status, created_at, updated_at)
       VALUES ('acc-anna', 'anna@example.com', 'hash', 'osoba_prywatna', 'Anna Nowak', NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, 'active', ?, ?)`,
    )
    .bind(ORG_ANNA, T0, T0)
    .run();
  await db
    .prepare('INSERT INTO ecosystem_mail_addresses (address, account_id, organization_id, created_at) VALUES (?, ?, ?, ?)')
    .bind(EMAIL_ANNA, 'acc-anna', ORG_ANNA, T0)
    .run();
  await insertNumber('num-anna-did', ORG_ANNA, PHONE_ANNA, 'user_did', 'person-anna');
  await insertPerson('person-b', ORG, 'Anna Nowak');
  await insertFact('fact-b-email', ORG, 'person-b', 'contact', 'email', EMAIL_ANNA);
  // Numer zarejestrowany bez osoby (organizacja właściciela).
  await insertNumber('num-org-free', ORG, '+48999000111', 'unassigned', null);
  // Telefonia osoby A: jedno połączenie po person_id, jedno tylko
  // po numerze dzwoniącego; sprawy: otwarta po person_id, otwarta
  // callback po numerze, zamknięta (ma zniknąć z otwartych).
  await db
    .prepare(
      `INSERT INTO telephony_calls (id, organization_id, provider, pbx_call_id, direction, caller_id, called_did, destination, status, disposition, person_id, recognition, ivr_json, raw_json, created_at, updated_at)
       VALUES ('call-a1', ?, 'zadarma', 'pbx-a1', 'inbound', ?, ?, NULL, 'ended', 'answered', 'person-a', 'known_person', '{}', '{}', '2026-12-12T09:00:00.000Z', '2026-12-12T09:05:00.000Z')`,
    )
    .bind(ORG, PHONE_A, DID)
    .run();
  await db
    .prepare(
      `INSERT INTO telephony_calls (id, organization_id, provider, pbx_call_id, direction, caller_id, called_did, destination, status, disposition, person_id, recognition, ivr_json, raw_json, created_at, updated_at)
       VALUES ('call-a2', ?, 'zadarma', 'pbx-a2', 'inbound', ?, ?, NULL, 'ended', 'answered', NULL, 'unknown', '{}', '{}', '2026-12-14T09:00:00.000Z', '2026-12-14T09:05:00.000Z')`,
    )
    .bind(ORG, PHONE_A, DID)
    .run();
  await db
    .prepare(
      `INSERT INTO telephony_cases (id, organization_id, call_id, caller_id, kind, status, note, call_id_with_rec, person_id, created_at, updated_at)
       VALUES ('case-a1', ?, 'call-a1', ?, 'case', 'new', 'Sprawa A', NULL, 'person-a', '2026-12-12T09:01:00.000Z', '2026-12-12T09:01:00.000Z')`,
    )
    .bind(ORG, PHONE_A)
    .run();
  await db
    .prepare(
      `INSERT INTO telephony_cases (id, organization_id, call_id, caller_id, kind, status, note, call_id_with_rec, person_id, created_at, updated_at)
       VALUES ('case-a2', ?, 'call-a2', ?, 'callback_request', 'seen', 'Oddzwonić', NULL, NULL, '2026-12-14T09:01:00.000Z', '2026-12-14T09:01:00.000Z')`,
    )
    .bind(ORG, PHONE_A)
    .run();
  await db
    .prepare(
      `INSERT INTO telephony_cases (id, organization_id, call_id, caller_id, kind, status, note, call_id_with_rec, person_id, created_at, updated_at)
       VALUES ('case-a3', ?, 'call-a1', ?, 'case', 'done', 'Zamknięta', NULL, 'person-a', '2026-12-11T09:01:00.000Z', '2026-12-11T09:01:00.000Z')`,
    )
    .bind(ORG, PHONE_A)
    .run();
}

describe('jednostki: adres, odległość, podobieństwo', () => {
  it('extractEmail wyciąga adres z nagłówka i odrzuca śmieci', () => {
    expect(extractEmail('Jan Kowalski <Jan.Kowalski@Example.COM>')).toBe('jan.kowalski@example.com');
    expect(extractEmail('nie-adres')).toBeNull();
    expect(extractEmail(null)).toBeNull();
  });
  it('editDistance liczy edycje i odcina dalekie ciągi', () => {
    expect(editDistance('abc', 'abc')).toBe(0);
    expect(editDistance('abc', 'abd')).toBe(1);
    expect(editDistance('example.com', 'example.org')).toBe(3);
    expect(editDistance('a', 'abcdefghij')).toBe(99);
  });
  it('emailLooksAlike: ta sama część lokalna przy innej domenie to podobieństwo, identyczny adres nie', () => {
    expect(emailLooksAlike('jan.kowalski@example.org', ['jan.kowalski@example.com'])).toBe(true);
    expect(emailLooksAlike('jan.kowalski@example.com', ['jan.kowalski@example.com'])).toBe(false);
    expect(emailLooksAlike('kto@inny.pl', ['jan.kowalski@example.com'])).toBe(false);
  });
});

describe('resolver profilu: stopnie rozpoznania', () => {
  it('znany kontakt po numerze (fakt kontaktowy) — pełny profil', async () => {
    const p = await buildCallerProfile(db, ORG, { phone: PHONE_A });
    expect(p['recognition']).toBe('known_contact');
    expect((p['person'] as { display_name: string }).display_name).toBe('Jan Kowalski');
    expect(p['resolved_via']).toBe('contact_fact');
  });
  it('znany kontakt po adresie e-mail', async () => {
    const p = await buildCallerProfile(db, ORG, { email: EMAIL_A });
    expect(p['recognition']).toBe('known_contact');
    expect((p['person'] as { id: string }).id).toBe('person-a');
  });
  it('adres @axui.pl = konto ekosystemu, z osobą z rejestru właściciela', async () => {
    const p = await buildCallerProfile(db, ORG, { email: EMAIL_ANNA });
    expect(p['recognition']).toBe('ecosystem_account');
    expect((p['person'] as { id: string }).id).toBe('person-b');
    expect((p['account'] as { display_name: string }).display_name).toBe('Anna Nowak');
  });
  it('numer user_did cudzej organizacji = konto ekosystemu BEZ danych osoby (minimum międzyorganizacyjne)', async () => {
    const p = await buildCallerProfile(db, ORG, { phone: PHONE_ANNA });
    expect(p['recognition']).toBe('ecosystem_account');
    expect(p['person']).toBeNull();
    expect((p['account'] as { display_name: string }).display_name).toBe('Anna Nowak');
    expect(p['thread']).toEqual([]);
    expect(p['agreements']).toEqual([]);
  });
  it('numer zarejestrowany bez osoby', async () => {
    const p = await buildCallerProfile(db, ORG, { phone: '+48999000111' });
    expect(p['recognition']).toBe('registered_number');
    expect(p['person']).toBeNull();
  });
  it('obcy numer: tylko fakt kontaktu, zero dopisywania tożsamości', async () => {
    const p = await buildCallerProfile(db, ORG, { phone: '+48111222333' });
    expect(p['recognition']).toBe('unknown');
    expect(p['person']).toBeNull();
    expect(p['lookalike']).toBe(false);
  });
  it('adres PODOBNY do znanego kontaktu = nierozpoznany z ostrzeżeniem tarczy', async () => {
    const p = await buildCallerProfile(db, ORG, { email: 'jan.kowalski@example.org' });
    expect(p['recognition']).toBe('unknown');
    expect(p['lookalike']).toBe(true);
    expect(p['person']).toBeNull();
  });
  it('ścisła granica organizacji: profil Anny z organizacji właściciela nie widzi jej osoby z cudzej organizacji', async () => {
    const p = await buildCallerProfile(db, ORG_ANNA, { phone: PHONE_A });
    expect(p['recognition']).toBe('unknown');
    expect(p['person']).toBeNull();
  });
});

describe('wątek, sprawy i ustalenia osoby', () => {
  it('wątek łączy telefon i pocztę jednej osoby na jednej osi czasu', async () => {
    await recordMailInteraction(db, ORG, {
      email: EMAIL_A,
      relatedId: 'mail-1',
      details: { subject: 'Faktura za grudzień' },
      occurredAt: '2026-12-13T08:00:00.000Z',
    });
    const p = await buildCallerProfile(db, ORG, { phone: PHONE_A });
    const thread = p['thread'] as Record<string, unknown>[];
    const channels = thread.map((t) => t['channel']);
    expect(channels).toContain('phone');
    expect(channels).toContain('mail');
    // Najnowsze najpierw: połączenie z 14.12 przed mailem z 13.12.
    expect(thread[0]!['at']).toBe('2026-12-14T09:00:00.000Z');
    const counts = p['counts'] as { total: number; phone: number; mail: number; last_channel: string };
    expect(counts.phone).toBe(2);
    expect(counts.mail).toBe(1);
    expect(counts.last_channel).toBe('phone');
  });
  it('otwarte sprawy: po person_id i po numerze; zamknięte nie wchodzą', async () => {
    const p = await buildCallerProfile(db, ORG, { phone: PHONE_A });
    const cases = p['open_cases'] as Record<string, unknown>[];
    const ids = cases.map((c) => c['id']);
    expect(ids).toContain('case-a1');
    expect(ids).toContain('case-a2');
    expect(ids).not.toContain('case-a3');
  });
  it('ustalenia: asserted osobno, candidate z etykietą, wrażliwe nigdy', async () => {
    const p = await buildCallerProfile(db, ORG, { email: EMAIL_A });
    const agreements = p['agreements'] as Record<string, unknown>[];
    expect(agreements).toHaveLength(1);
    expect(agreements[0]).toMatchObject({ predicate: 'termin spotkania', value: 'wtorek 10:00', source_kind: 'explicit_statement' });
    const unconfirmed = p['unconfirmed'] as Record<string, unknown>[];
    expect(unconfirmed).toHaveLength(1);
    expect(unconfirmed[0]).toMatchObject({ predicate: 'preferowany kanał', label_pl: 'niepotwierdzone' });
    const all = JSON.stringify(p);
    expect(all).not.toContain('poufne');
    expect(all).not.toContain('stan zdrowia');
  });
});

describe('zapis interakcji (K3)', () => {
  it('mail do znanej osoby zapisuje się raz — duplikat po related_id jest dedupowany', async () => {
    const first = await recordMailInteraction(db, ORG, { email: EMAIL_A, relatedId: 'mail-dup', occurredAt: '2026-12-15T08:00:00.000Z' });
    expect(first.recorded).toBe(true);
    expect(first.person_id).toBe('person-a');
    const second = await recordMailInteraction(db, ORG, { email: EMAIL_A, relatedId: 'mail-dup', occurredAt: '2026-12-15T08:00:00.000Z' });
    expect(second.deduped).toBe(true);
    const rows = await db
      .prepare("SELECT COUNT(*) AS n FROM person_interactions WHERE organization_id = ? AND person_id = 'person-a' AND related_id = 'mail-dup'")
      .bind(ORG)
      .first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });
  it('mail od obcego adresu NIE tworzy osoby ani interakcji', async () => {
    const res = await recordMailInteraction(db, ORG, { email: 'obcy@firma.pl', relatedId: 'mail-x' });
    expect(res.recorded).toBe(false);
    expect(res.recognition).toBe('unknown');
    const persons = await db.prepare('SELECT COUNT(*) AS n FROM persons WHERE organization_id = ?').bind(ORG).first<{ n: number }>();
    expect(persons?.n).toBe(2);
  });
  it('interakcja telefoniczna zapisuje się z pochodzeniem application_event i dedupuje po id połączenia', async () => {
    const call = { id: 'call-a1', organization_id: ORG, person_id: 'person-a', direction: 'inbound', caller_id: PHONE_A, destination: null, disposition: 'answered', created_at: '2026-12-12T09:00:00.000Z' };
    await recordTelephonyCallInteraction(db, call);
    await recordTelephonyCallInteraction(db, call);
    const rows = await db
      .prepare("SELECT COUNT(*) AS n FROM person_interactions WHERE person_id = 'person-a' AND event_type = 'telephony_call' AND related_id = 'call-a1'")
      .first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });
});

describe('brief sekretarki (K6)', () => {
  it('składa maks. 3 zdania z pól asserted: kto, sprawa, ustalenie', async () => {
    const brief = await composeCallerBrief(db, ORG, { personId: 'person-a' });
    expect(brief['found']).toBe(true);
    const sentences = brief['sentences'] as string[];
    expect(sentences.length).toBeLessThanOrEqual(3);
    expect(sentences[0]).toContain('Jan Kowalski');
    expect(brief['text']).toContain('termin spotkania');
    expect(brief['text']).not.toContain('poufne');
  });
  it('brief po sprawie callback znajduje osobę po numerze sprawy', async () => {
    const brief = await composeCallerBrief(db, ORG, { caseId: 'case-a2' });
    expect(brief['found']).toBe(true);
    expect(brief['text']).toContain('oddzwonienie');
  });
  it('nieznana sprawa = found:false bez zgadywania', async () => {
    const brief = await composeCallerBrief(db, ORG, { caseId: 'case-nie-ma' });
    expect(brief['found']).toBe(false);
    expect(brief['sentences']).toEqual([]);
  });
});

describe('potok webhooka: rozpoznanie dopisuje historię i osobę do sprawy', () => {
  function sign(fields: Record<string, string>): string {
    const data = zadarmaSignatureData(parseZadarmaWebhook(fields));
    if (data === null) throw new Error(`no signature rule for event ${fields['event']}`);
    const hex = createHmac('sha1', SECRET).update(data).digest('hex');
    return Buffer.from(hex, 'utf8').toString('base64');
  }
  async function webhook(fields: Record<string, string>): Promise<Response> {
    const form = new URLSearchParams(fields);
    return handleZadarmaWebhook(env(), new Request('https://core.test/v1/telephony/zadarma/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Signature: sign(fields) },
      body: form.toString(),
    }));
  }

  it('NOTIFY_START od znanego numeru → interakcja osoby; cyfra 1 → sprawa z person_id', async () => {
    const start = await webhook({ event: 'NOTIFY_START', pbx_call_id: 'pbx-prof-1', caller_id: PHONE_A, called_did: DID, call_start: '2026-12-18 12:00:00' });
    expect(start.status).toBe(200);
    const inter = await db
      .prepare("SELECT id FROM person_interactions WHERE person_id = 'person-a' AND event_type = 'telephony_call'")
      .all<{ id: string }>();
    expect(inter.results.length).toBeGreaterThanOrEqual(1);

    const ivr = await webhook({ event: 'NOTIFY_IVR', pbx_call_id: 'pbx-prof-1', caller_id: PHONE_A, called_did: DID, call_start: '2026-12-18 12:00:00', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '1' });
    expect(ivr.status).toBe(200);
    const caseRow = await db
      .prepare('SELECT person_id, kind FROM telephony_cases WHERE organization_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1')
      .bind(ORG, 'case')
      .first<{ person_id: string | null; kind: string }>();
    expect(caseRow?.person_id).toBe('person-a');
  });
});
