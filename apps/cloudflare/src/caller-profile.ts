import { newId, nowIso } from './db.js';

/**
 * PROFIL ROZMÓWCY (etap A, 2026-12-18) — jedna tożsamość
 * numer ↔ e-mail ↔ konto jako WIDOK składany na żądanie z rejestrów
 * CORE (koncepcja: ~/workspace/proactivity/INNOWACJA-PROFIL-ROZMOWCY
 * -2026-12-18.md). Profil nie jest osobną bazą: CORE składa go z
 * rejestru osób (migracja 0011), rejestru numerów (0015), rejestru
 * adresów trójtożsamości (0036) i rejestru telefonii (0037/0038).
 *
 * Zasady, których ten moduł nie łamie:
 *  - rozpoznanie działa WYŁĄCZNIE na dokładnym dopasowaniu numeru
 *    albo adresu (rejestr numerów / fakt kontaktowy / rejestr
 *    adresów); podobieństwo NIGDY nie jest tożsamością — daje co
 *    najwyżej flagę `lookalike` (ostrzeżenie tarczy), a stopień
 *    rozpoznania zostaje 'unknown';
 *  - profil pokazuje tylko dane organizacji właściciela; między
 *    organizacjami przechodzi wyłącznie stopień „konto ekosystemu"
 *    i nazwa wyświetlana konta (widoczność domyślna posiadacza,
 *    §3 koncepcji) — żadnych spraw, kontaktów ani historii cudzych
 *    kont;
 *  - ustalenia to fakty o stanie 'asserted' z pochodzeniem; fakty
 *    'candidate' idą osobno, z etykietą niepotwierdzonych; wartości
 *    faktów wrażliwych nie wchodzą do profilu w ogóle;
 *  - osoba usunięta (hard delete + tombstone, migracja 0011) nie
 *    istnieje dla resolvera — jej wiersze zniknęły, więc żaden
 *    kanał jej nie rozwiąże, a zdarzenie od jej numeru/adresu jest
 *    tylko zdarzeniem obcego kontaktu;
 *  - zdarzenie od obcego numeru/adresu NIE tworzy osoby. Osoba
 *    powstaje z decyzji właściciela albo z rejestracji konta.
 */

export type ProfileRecognition = 'ecosystem_account' | 'known_contact' | 'registered_number' | 'unknown';

export const RECOGNITION_LABELS_PL: Record<ProfileRecognition, string> = {
  ecosystem_account: 'konto ekosystemu',
  known_contact: 'znany kontakt',
  registered_number: 'numer zarejestrowany, osoba nieprzypisana',
  unknown: 'nierozpoznany',
};

const digitsOnly = (v: string): string => v.replace(/\D/g, '');

/** Adres e-mail z nagłówka „Imię Nazwisko <a@b.pl>" albo goły adres;
 * zawsze małe litery. Zwraca null, gdy kształtu adresu nie ma. */
export function extractEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(raw);
  const candidate = (angled ? angled[1]! : raw.trim()).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate : null;
}

/** Numer telefonu do porównań: same cyfry (rejestr faktów trzyma
 * fakty telefoniczne w tej postaci — patrz recognizeCaller). */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = digitsOnly(raw);
  return d.length >= 6 ? d : null;
}

interface PersonLite {
  id: string;
  display_name: string;
  status: string;
}

async function loadActivePerson(db: D1Database, organizationId: string, personId: string): Promise<PersonLite | null> {
  const row = await db
    .prepare('SELECT id, display_name, status FROM persons WHERE organization_id = ? AND id = ?')
    .bind(organizationId, personId)
    .first<PersonLite>();
  if (!row || row.status !== 'active') return null;
  return row;
}

/** Rozwiązanie numeru w osobę organizacji właściciela: najpierw
 * rejestr numerów (numer przypisany osobie), potem fakt kontaktowy
 * telefonu. Ta sama kolejność co recognizeCaller w telefonii. */
export async function resolvePersonByPhone(
  db: D1Database,
  organizationId: string,
  rawPhone: string,
): Promise<{ person: PersonLite; via: 'registry_number' | 'contact_fact' } | null> {
  const byNumber = await db
    .prepare(
      "SELECT person_id FROM phone_numbers WHERE organization_id = ? AND provider = 'zadarma' AND number = ? AND person_id IS NOT NULL AND status = 'active' LIMIT 1",
    )
    .bind(organizationId, rawPhone)
    .first<{ person_id: string }>();
  if (byNumber) {
    const person = await loadActivePerson(db, organizationId, byNumber.person_id);
    if (person) return { person, via: 'registry_number' };
  }
  const digits = digitsOnly(rawPhone);
  const byFact = await db
    .prepare(
      "SELECT person_id FROM person_facts WHERE organization_id = ? AND category = 'contact' AND predicate = 'phone' AND status = 'active' AND (normalized_value = ? OR normalized_value = ?) LIMIT 1",
    )
    .bind(organizationId, digits, rawPhone)
    .first<{ person_id: string }>();
  if (byFact) {
    const person = await loadActivePerson(db, organizationId, byFact.person_id);
    if (person) return { person, via: 'contact_fact' };
  }
  return null;
}

/** Rozwiązanie adresu w osobę organizacji właściciela: wyłącznie
 * fakt kontaktowy e-mail o dokładnej wartości (po normalizacji). */
export async function resolvePersonByEmail(
  db: D1Database,
  organizationId: string,
  email: string,
): Promise<{ person: PersonLite; via: 'contact_fact' } | null> {
  const byFact = await db
    .prepare(
      "SELECT person_id FROM person_facts WHERE organization_id = ? AND category = 'contact' AND predicate = 'email' AND status = 'active' AND (normalized_value = ? OR normalized_value = ?) LIMIT 1",
    )
    .bind(organizationId, email, email.toLowerCase())
    .first<{ person_id: string }>();
  if (byFact) {
    const person = await loadActivePerson(db, organizationId, byFact.person_id);
    if (person) return { person, via: 'contact_fact' };
  }
  return null;
}

export interface EcosystemAccountHit {
  account_id: string;
  display_name: string;
  organization_id: string;
}

/** Adres @axui.pl rozwiązuje się wprost z rejestru trójtożsamości
 * (migracja 0036): adres istnieje tylko jako element konta. */
export async function findEcosystemAccountByEmail(db: D1Database, email: string): Promise<EcosystemAccountHit | null> {
  const row = await db
    .prepare(
      `SELECT a.id AS account_id, a.display_name AS display_name, a.organization_id AS organization_id
         FROM ecosystem_mail_addresses m JOIN ecosystem_accounts a ON a.id = m.account_id
        WHERE m.address = ? AND a.status = 'active' LIMIT 1`,
    )
    .bind(email)
    .first<EcosystemAccountHit>();
  return row ?? null;
}

/** Numer user_did z puli należy do konta ekosystemu (przez jego
 * organizację). Zwraca wyłącznie minimum międzyorganizacyjne:
 * fakt konta i nazwę wyświetlaną. */
export async function findEcosystemAccountByPhone(db: D1Database, rawPhone: string): Promise<EcosystemAccountHit | null> {
  const row = await db
    .prepare(
      `SELECT a.id AS account_id, a.display_name AS display_name, a.organization_id AS organization_id
         FROM phone_numbers n JOIN ecosystem_accounts a ON a.organization_id = n.organization_id
        WHERE n.provider = 'zadarma' AND n.number = ? AND n.role = 'user_did' AND n.status = 'active' AND a.status = 'active'
        LIMIT 1`,
    )
    .bind(rawPhone)
    .first<EcosystemAccountHit>();
  return row ?? null;
}

// ------------------------------------------------------------ lookalike
/** Odległość edycyjna (Levenshtein) dla krótkich ciągów adresowych. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n]!;
}

/** Czy adres jest PODOBNY do któregoś znanego adresu (ta sama część
 * lokalna przy innej domenie, domena o 1–2 edycje, albo część lokalna
 * o 1 edycję przy tej samej domenie). Podobieństwo służy wyłącznie
 * ostrzeżeniu tarczy — nigdy rozpoznaniu. */
export function emailLooksAlike(email: string, known: string[]): boolean {
  const [local, domain] = email.split('@');
  if (!local || !domain) return false;
  for (const k of known) {
    if (k === email) continue;
    const [kl, kd] = k.split('@');
    if (!kl || !kd) continue;
    if (kl === local && kd !== domain) return true;
    if (kd === domain && editDistance(kl, local) <= 1) return true;
    if (kl === local && editDistance(kd, domain) <= 2) return true;
    if (editDistance(k, email) <= 2) return true;
  }
  return false;
}

async function knownEmailsForLookalike(db: D1Database, organizationId: string): Promise<string[]> {
  const out = new Set<string>();
  const { results: facts } = await db
    .prepare(
      "SELECT normalized_value FROM person_facts WHERE organization_id = ? AND category = 'contact' AND predicate = 'email' AND status = 'active' LIMIT 500",
    )
    .bind(organizationId)
    .all<{ normalized_value: string }>();
  for (const f of facts) {
    const e = extractEmail(f.normalized_value);
    if (e) out.add(e);
  }
  const { results: addrs } = await db.prepare('SELECT address FROM ecosystem_mail_addresses LIMIT 500').all<{ address: string }>();
  for (const a of addrs) out.add(a.address.toLowerCase());
  return [...out];
}

// ------------------------------------------------------------ interactions
export interface InteractionInsert {
  organizationId: string;
  personId: string;
  applicationId: string | null;
  eventType: string;
  relatedType?: string | null;
  relatedId?: string | null;
  details?: Record<string, unknown>;
  sourceKind: string;
  occurredAt?: string;
}

/** Surowy zapis interakcji osoby (K3): jedna pozycja historii,
 * zawsze z pochodzeniem. Deduplikacja po (zdarzenie, odnośnik) —
 * ponowne dostarczenie tego samego zdarzenia kanału nie podwaja
 * historii. Zwraca id wiersza (istniejącego przy duplikacie). */
export async function recordPersonInteractionRow(
  db: D1Database,
  input: InteractionInsert,
): Promise<{ id: string; deduped: boolean }> {
  if (input.relatedId) {
    const existing = await db
      .prepare(
        'SELECT id FROM person_interactions WHERE organization_id = ? AND person_id = ? AND event_type = ? AND related_id = ? LIMIT 1',
      )
      .bind(input.organizationId, input.personId, input.eventType, input.relatedId)
      .first<{ id: string }>();
    if (existing) return { id: existing.id, deduped: true };
  }
  const id = newId();
  await db
    .prepare(
      `INSERT INTO person_interactions (id, organization_id, person_id, application_id, api_key_id, event_type,
         related_type, related_id, details_json, source_kind, occurred_at, recorded_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.organizationId,
      input.personId,
      input.applicationId,
      input.eventType,
      input.relatedType ?? null,
      input.relatedId ?? null,
      JSON.stringify(input.details ?? {}),
      input.sourceKind,
      input.occurredAt ?? nowIso(),
      nowIso(),
    )
    .run();
  return { id, deduped: false };
}

/** K3 dla telefonii: połączenie z rozpoznaną osobą dopisuje się do
 * jej historii. Wołane z potoku webhooka po rozpoznaniu; duplikaty
 * (wiele zdarzeń PBX jednego połączenia) schodzą się do jednego
 * wpisu dzięki dedupe po id połączenia. */
export async function recordTelephonyCallInteraction(
  db: D1Database,
  call: {
    id: string;
    organization_id: string | null;
    person_id: string | null;
    direction: string;
    caller_id: string | null;
    destination: string | null;
    disposition: string | null;
    created_at: string;
  },
): Promise<void> {
  if (!call.organization_id || !call.person_id) return;
  await recordPersonInteractionRow(db, {
    organizationId: call.organization_id,
    personId: call.person_id,
    applicationId: 'core-telephony',
    eventType: 'telephony_call',
    relatedType: 'telephony_call',
    relatedId: call.id,
    details: { direction: call.direction, caller_id: call.caller_id, destination: call.destination, disposition: call.disposition },
    sourceKind: 'application_event',
    occurredAt: call.created_at,
  });
}

/** K3 dla poczty: LENS zgłasza przyjęty mail; CORE rozwiązuje
 * nadawcę w osobę organizacji i dopisuje interakcję. Brak osoby =
 * uczciwe recorded:false — zdarzenie od obcego adresu nie tworzy
 * osoby (koncepcja §1.3). */
export async function recordMailInteraction(
  db: D1Database,
  organizationId: string,
  input: { email?: string; phone?: string; eventType?: string; relatedId?: string | null; details?: Record<string, unknown>; occurredAt?: string },
): Promise<{ recorded: boolean; deduped?: boolean; recognition: ProfileRecognition; person_id: string | null }> {
  let person: PersonLite | null = null;
  if (input.email) {
    const email = extractEmail(input.email);
    if (email) person = (await resolvePersonByEmail(db, organizationId, email))?.person ?? null;
  }
  if (!person && input.phone) {
    person = (await resolvePersonByPhone(db, organizationId, input.phone))?.person ?? null;
  }
  if (!person) {
    const account = input.email ? await findEcosystemAccountByEmail(db, extractEmail(input.email) ?? '') : null;
    return { recorded: false, recognition: account ? 'ecosystem_account' : 'unknown', person_id: null };
  }
  const { deduped } = await recordPersonInteractionRow(db, {
    organizationId,
    personId: person.id,
    applicationId: 'lens',
    eventType: input.eventType ?? 'mail_received',
    relatedType: 'mail_item',
    relatedId: input.relatedId ?? null,
    details: input.details ?? {},
    sourceKind: 'application_event',
    occurredAt: input.occurredAt,
  });
  return { recorded: true, deduped, recognition: 'known_contact' as ProfileRecognition, person_id: person.id };
}

// ------------------------------------------------------------ profile assembly
interface FactRowLite {
  predicate: string;
  value_json: string;
  normalized_value: string;
  assertion_state: string;
  source_kind: string;
  observed_at: string;
}

function factDisplayValue(f: FactRowLite): string {
  try {
    const v = JSON.parse(f.value_json) as unknown;
    if (typeof v === 'string') return v;
    if (v === null || v === undefined) return f.normalized_value;
    return JSON.stringify(v);
  } catch {
    return f.normalized_value;
  }
}

export interface CallerProfileQuery {
  phone?: string;
  email?: string;
}

/** Składa profil rozmówcy dla numeru albo adresu, ściśle w obrębie
 * organizacji właściciela (poza minimum międzyorganizacyjnym stopnia
 * konta ekosystemu). Czysty odczyt — niczego nie zapisuje. */
export async function buildCallerProfile(
  db: D1Database,
  organizationId: string,
  query: CallerProfileQuery,
): Promise<Record<string, unknown>> {
  const email = query.email ? extractEmail(query.email) : null;
  const phoneRaw = query.phone ?? null;
  const phoneDigits = phoneRaw ? normalizePhone(phoneRaw) : null;

  let person: PersonLite | null = null;
  let resolvedVia: string | null = null;
  if (phoneRaw) {
    const hit = await resolvePersonByPhone(db, organizationId, phoneRaw);
    if (hit) {
      person = hit.person;
      resolvedVia = hit.via;
    }
  }
  if (!person && email) {
    const hit = await resolvePersonByEmail(db, organizationId, email);
    if (hit) {
      person = hit.person;
      resolvedVia = hit.via;
    }
  }

  let account: EcosystemAccountHit | null = null;
  if (email) account = await findEcosystemAccountByEmail(db, email);
  if (!account && phoneRaw) account = await findEcosystemAccountByPhone(db, phoneRaw);

  let recognition: ProfileRecognition;
  if (account) {
    // Konto ekosystemu: adres @axui.pl sam w sobie jest dowodem
    // konta; numer user_did tak samo. Gdy osoba z rejestru
    // właściciela też się rozwiązała, profil niesie obie warstwy.
    recognition = 'ecosystem_account';
  } else if (person) {
    // Osoba może być posiadaczem konta przez DRUGI koniec
    // tożsamości (pytamy o telefon, a konto widać po adresie).
    recognition = await personRecognition(db, organizationId, person.id);
  } else if (phoneRaw) {
    const reg = await db
      .prepare("SELECT id FROM phone_numbers WHERE organization_id = ? AND number = ? AND status = 'active' LIMIT 1")
      .bind(organizationId, phoneRaw)
      .first<{ id: string }>();
    recognition = reg ? 'registered_number' : 'unknown';
  } else {
    recognition = 'unknown';
  }

  const base: Record<string, unknown> = {
    query: { phone: phoneRaw, email },
    recognition,
    recognition_label_pl: RECOGNITION_LABELS_PL[recognition],
    resolved_via: resolvedVia,
    person: null,
    account: account ? { display_name: account.display_name, own_organization: account.organization_id === organizationId } : null,
    contacts: { phones: [] as string[], emails: [] as string[] },
    thread: [] as Record<string, unknown>[],
    open_cases: [] as Record<string, unknown>[],
    agreements: [] as Record<string, unknown>[],
    unconfirmed: [] as Record<string, unknown>[],
    counts: { total: 0, phone: 0, mail: 0, last_contact_at: null as string | null, last_channel: null as string | null },
    lookalike: false,
  };

  if (!person) {
    // Tarcza: podobieństwo bez dopasowania = ostrzeżenie, nie profil.
    if (recognition === 'unknown' && email) {
      base['lookalike'] = emailLooksAlike(email, await knownEmailsForLookalike(db, organizationId));
    }
    if (recognition === 'unknown' && phoneDigits) {
      const { results } = await db
        .prepare(
          "SELECT normalized_value FROM person_facts WHERE organization_id = ? AND category = 'contact' AND predicate = 'phone' AND status = 'active' LIMIT 500",
        )
        .bind(organizationId)
        .all<{ normalized_value: string }>();
      base['lookalike'] = results.some((r) => {
        const d = digitsOnly(r.normalized_value);
        return d.length === phoneDigits.length && d.length >= 9 && editDistance(d, phoneDigits) <= 1;
      });
    }
    return base;
  }

  base['person'] = { id: person.id, display_name: person.display_name };

  // Kontakty osoby z rejestru właściciela (fakty kontaktowe aktywne).
  const { results: contactFacts } = await db
    .prepare(
      "SELECT predicate, value_json, normalized_value, assertion_state, source_kind, observed_at FROM person_facts WHERE organization_id = ? AND person_id = ? AND category = 'contact' AND status = 'active' ORDER BY recorded_at DESC LIMIT 50",
    )
    .bind(organizationId, person.id)
    .all<FactRowLite>();
  const phones = new Set<string>();
  const phoneDigitsSet = new Set<string>();
  const emails = new Set<string>();
  for (const f of contactFacts) {
    if (f.predicate === 'phone') {
      phones.add(factDisplayValue(f));
      phoneDigitsSet.add(digitsOnly(f.normalized_value));
    } else if (f.predicate === 'email') {
      const e = extractEmail(factDisplayValue(f)) ?? extractEmail(f.normalized_value);
      if (e) emails.add(e);
    }
  }
  // Numery rejestru przypisane osobie też są jej końcami tożsamości.
  const { results: regNumbers } = await db
    .prepare("SELECT number FROM phone_numbers WHERE organization_id = ? AND person_id = ? AND status = 'active'")
    .bind(organizationId, person.id)
    .all<{ number: string }>();
  for (const n of regNumbers) {
    phones.add(n.number);
    phoneDigitsSet.add(digitsOnly(n.number));
  }
  if (phoneRaw) phoneDigitsSet.add(digitsOnly(phoneRaw));
  if (email) emails.add(email);
  base['contacts'] = { phones: [...phones], emails: [...emails] };

  // Wątek: połączenia telefoniczne osoby (po person_id albo po
  // numerze dzwoniącego zgodnym z jej końcami) + interakcje
  // (poczta i pozostałe zdarzenia) — jedna oś czasu (K1/K3).
  const { results: calls } = await db
    .prepare('SELECT * FROM telephony_calls WHERE organization_id = ? ORDER BY created_at DESC LIMIT 200')
    .bind(organizationId)
    .all<Record<string, unknown>>();
  const personCalls = calls.filter((c) => {
    if (c['person_id'] === person!.id) return true;
    const caller = typeof c['caller_id'] === 'string' ? digitsOnly(c['caller_id'] as string) : '';
    const dest = typeof c['destination'] === 'string' ? digitsOnly(c['destination'] as string) : '';
    return (caller !== '' && phoneDigitsSet.has(caller)) || (dest !== '' && phoneDigitsSet.has(dest));
  });
  const callIds = new Set(personCalls.map((c) => String(c['id'])));

  const { results: interactions } = await db
    .prepare('SELECT * FROM person_interactions WHERE organization_id = ? AND person_id = ? ORDER BY occurred_at DESC LIMIT 200')
    .bind(organizationId, person.id)
    .all<Record<string, unknown>>();

  const thread: Record<string, unknown>[] = [];
  for (const c of personCalls) {
    thread.push({
      channel: 'phone',
      kind: 'call',
      at: c['created_at'],
      direction: c['direction'],
      status: c['status'],
      disposition: c['disposition'],
      settled_minutes: c['settled_minutes'],
      ref: { type: 'telephony_call', id: c['id'] },
    });
  }
  let mailCount = 0;
  for (const i of interactions) {
    const eventType = String(i['event_type']);
    const channel = eventType.startsWith('mail') ? 'mail' : eventType.startsWith('telephony') ? 'phone' : 'system';
    if (channel === 'mail') mailCount += 1;
    if (channel === 'phone' && i['related_id'] && callIds.has(String(i['related_id']))) continue; // to samo połączenie już jest w wątku
    let details: Record<string, unknown> = {};
    try {
      details = JSON.parse(String(i['details_json'] ?? '{}')) as Record<string, unknown>;
    } catch {
      details = {};
    }
    thread.push({
      channel,
      kind: eventType,
      at: i['occurred_at'],
      summary: typeof details['subject'] === 'string' ? details['subject'] : typeof details['note'] === 'string' ? details['note'] : null,
      ref: { type: i['related_type'] ?? null, id: i['related_id'] ?? null },
    });
  }
  thread.sort((a, b) => String(b['at']).localeCompare(String(a['at'])));
  base['thread'] = thread.slice(0, 50);

  // Otwarte sprawy osoby: sprawy telefoniczne (po person_id albo po
  // numerze) o statusie innym niż done.
  const { results: cases } = await db
    .prepare("SELECT * FROM telephony_cases WHERE organization_id = ? AND status != 'done' ORDER BY created_at DESC LIMIT 100")
    .bind(organizationId)
    .all<Record<string, unknown>>();
  base['open_cases'] = cases
    .filter((c) => {
      if (c['person_id'] === person!.id) return true;
      const caller = typeof c['caller_id'] === 'string' ? digitsOnly(c['caller_id'] as string) : '';
      return caller !== '' && phoneDigitsSet.has(caller);
    })
    .slice(0, 20)
    .map((c) => ({
      source: 'telephony',
      id: c['id'],
      kind: c['kind'],
      status: c['status'],
      created_at: c['created_at'],
      note: c['note'],
      has_recording: typeof c['call_id_with_rec'] === 'string' && c['call_id_with_rec'] !== '',
    }));

  // Ustalenia: fakty asserted spoza kategorii kontaktowej, tylko
  // wrażliwość standard. Candidate idą osobno, z etykietą.
  const { results: facts } = await db
    .prepare(
      "SELECT predicate, value_json, normalized_value, assertion_state, source_kind, observed_at FROM person_facts WHERE organization_id = ? AND person_id = ? AND category != 'contact' AND sensitivity = 'standard' AND status = 'active' ORDER BY recorded_at DESC LIMIT 50",
    )
    .bind(organizationId, person.id)
    .all<FactRowLite>();
  base['agreements'] = facts
    .filter((f) => f.assertion_state === 'asserted')
    .slice(0, 5)
    .map((f) => ({ predicate: f.predicate, value: factDisplayValue(f), source_kind: f.source_kind, observed_at: f.observed_at }));
  base['unconfirmed'] = facts
    .filter((f) => f.assertion_state === 'candidate')
    .slice(0, 3)
    .map((f) => ({ predicate: f.predicate, value: factDisplayValue(f), label_pl: 'niepotwierdzone', observed_at: f.observed_at }));

  const last = thread[0];
  base['counts'] = {
    total: personCalls.length + interactions.length,
    phone: personCalls.length,
    mail: mailCount,
    last_contact_at: last ? last['at'] : null,
    last_channel: last ? last['channel'] : null,
  };
  return base;
}

// ------------------------------------------------------------ brief (K6)
/** Brief sekretarki: 1–3 zdania składane DETERMINISTYCZNIE z pól
 * profilu o stanie asserted (tożsamość, otwarta sprawa, ostatnie
 * ustalenie, ostatni kontakt). Żadnego swobodnego tekstu modelu —
 * dane o ludziach nie wychodzą z CORE (koncepcja §3 pkt 2), a brief
 * niczego nie dopowiada: brak ustalenia = brief mówi tylko
 * o sprawie. */
export async function composeCallerBrief(
  db: D1Database,
  organizationId: string,
  input: { personId?: string; caseId?: string },
): Promise<Record<string, unknown>> {
  let personId = input.personId ?? null;
  let caseRow: Record<string, unknown> | null = null;
  if (input.caseId) {
    caseRow = await db
      .prepare('SELECT * FROM telephony_cases WHERE organization_id = ? AND id = ?')
      .bind(organizationId, input.caseId)
      .first<Record<string, unknown>>();
    if (!caseRow) return { found: false, reason: 'case_not_found', sentences: [], text: '' };
    if (typeof caseRow['person_id'] === 'string') personId = caseRow['person_id'] as string;
    if (!personId && typeof caseRow['caller_id'] === 'string') {
      const hit = await resolvePersonByPhone(db, organizationId, caseRow['caller_id'] as string);
      personId = hit?.person.id ?? null;
    }
  }
  if (!personId) {
    return {
      found: false,
      reason: 'person_unknown',
      sentences: ['Nie rozpoznaję tej osoby — w rejestrze nie ma jej profilu.'],
      text: 'Nie rozpoznaję tej osoby — w rejestrze nie ma jej profilu.',
    };
  }
  const person = await loadActivePerson(db, organizationId, personId);
  if (!person) {
    return { found: false, reason: 'person_unknown', sentences: ['Nie rozpoznaję tej osoby — w rejestrze nie ma jej profilu.'], text: 'Nie rozpoznaję tej osoby — w rejestrze nie ma jej profilu.' };
  }
  const recognition = await personRecognition(db, organizationId, person.id);
  const sentences: string[] = [];
  sentences.push(`Rozmówca: ${person.display_name} — ${RECOGNITION_LABELS_PL[recognition]}.`);

  const openCases = (await db
    .prepare("SELECT * FROM telephony_cases WHERE organization_id = ? AND person_id = ? AND status != 'done' ORDER BY created_at DESC LIMIT 5")
    .bind(organizationId, personId)
    .all<Record<string, unknown>>()).results;
  const theCase = caseRow ?? openCases[0] ?? null;
  if (theCase) {
    const when = plDate(String(theCase['created_at']));
    const note = typeof theCase['note'] === 'string' && theCase['note'] ? ` Notatka: ${theCase['note']}` : '';
    if (theCase['kind'] === 'callback_request') sentences.push(`Prośba o oddzwonienie z dnia ${when}.${note}`);
    else sentences.push(`Otwarta sprawa z telefonu z dnia ${when}.${note}`);
  }

  const { results: facts } = await db
    .prepare(
      "SELECT predicate, value_json, normalized_value, assertion_state, source_kind, observed_at FROM person_facts WHERE organization_id = ? AND person_id = ? AND category != 'contact' AND sensitivity = 'standard' AND status = 'active' AND assertion_state = 'asserted' ORDER BY recorded_at DESC LIMIT 1",
    )
    .bind(organizationId, personId)
    .all<FactRowLite>();
  if (facts[0]) {
    sentences.push(`Ostatnie ustalenie: ${facts[0].predicate} — ${factDisplayValue(facts[0])}.`);
  } else {
    const lastInteraction = await db
      .prepare('SELECT occurred_at, event_type FROM person_interactions WHERE organization_id = ? AND person_id = ? ORDER BY occurred_at DESC LIMIT 1')
      .bind(organizationId, personId)
      .first<{ occurred_at: string; event_type: string }>();
    const lastCall = await db
      .prepare('SELECT created_at FROM telephony_calls WHERE organization_id = ? AND person_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(organizationId, personId)
      .first<{ created_at: string }>();
    const candidates = [
      lastInteraction ? { at: lastInteraction.occurred_at, channel: lastInteraction.event_type.startsWith('mail') ? 'mail' : 'telefon' } : null,
      lastCall ? { at: lastCall.created_at, channel: 'telefon' } : null,
    ].filter((c): c is { at: string; channel: string } => c !== null);
    candidates.sort((a, b) => b.at.localeCompare(a.at));
    if (candidates[0]) {
      sentences.push(`Ostatni kontakt: ${plDate(candidates[0].at)}, kanał: ${candidates[0].channel}.`);
    }
  }
  const trimmed = sentences.slice(0, 3);
  return { found: true, person_id: person.id, display_name: person.display_name, recognition, sentences: trimmed, text: trimmed.join(' ') };
}

/** Stopień rozpoznania osoby z rejestru właściciela: konto
 * ekosystemu, gdy osoba ma własny numer user_did z puli albo jej
 * adres kontaktowy jest adresem trójtożsamości; inaczej znany
 * kontakt. */
export async function personRecognition(db: D1Database, organizationId: string, personId: string): Promise<ProfileRecognition> {
  const did = await db
    .prepare("SELECT id FROM phone_numbers WHERE organization_id = ? AND person_id = ? AND role = 'user_did' AND status = 'active' LIMIT 1")
    .bind(organizationId, personId)
    .first<{ id: string }>();
  if (did) return 'ecosystem_account';
  const { results } = await db
    .prepare(
      "SELECT normalized_value FROM person_facts WHERE organization_id = ? AND person_id = ? AND category = 'contact' AND predicate = 'email' AND status = 'active' LIMIT 20",
    )
    .bind(organizationId, personId)
    .all<{ normalized_value: string }>();
  for (const f of results) {
    const email = extractEmail(f.normalized_value);
    if (email && (await findEcosystemAccountByEmail(db, email))) return 'ecosystem_account';
  }
  return 'known_contact';
}

/** Data po polsku do zdań briefu (sam dzień, bez godziny — brief
 * jest mówiony). */
export function plDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString('pl-PL', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Warsaw' });
}
