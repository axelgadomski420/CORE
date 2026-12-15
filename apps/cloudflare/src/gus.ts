import { callGusBirApi, fetchSourceRead, systemEgressContext, type EgressContext } from './egress.js';
import type { Env } from './providers.js';
import { ProviderError } from './providers.js';

/**
 * CF-21: registry lookup by NIP for the ecosystem registration
 * auto-fill (docs/ECOSYSTEM_IDENTITY.md §3a) — the pattern is ported
 * from SALDO's verified CRM registry client
 * (~/workspace/saldo/docs/NIP_GUS_VERIFICATION.md), not reinvented:
 *
 *  - GUS BIR 1.1 (REGON): SOAP 1.2 service. Zaloguj (user key -> sid,
 *    60 min session, cached 55 min) -> DaneSzukajPodmioty by NIP ->
 *    DanePobierzPelnyRaport with the report chosen by Typ/SilosID.
 *    Calls are serialised through a queue spaced >= 400 ms (BIR
 *    limits: max 3/s, 120/min in office hours). An empty result
 *    element means the session is gone: re-login ONCE and retry.
 *    ErrorCode 4 = no entity for the criteria.
 *  - MF VAT white list: keyless GET /api/search/nip/{nip}?date=…
 *    through the egress source_read destination 'vat-whitelist'.
 *
 * Honesty contract (same as SALDO): no production GUS key in the
 * environment = status 'gus_unconfigured' with the instruction for
 * obtaining the free key — never a fabricated profile. The public
 * test environment (GUS_BIR_ENV=test, public test key from the BIR
 * instruction, 2014 snapshot) is reported as environment 'test' so
 * its data is never mistaken for production data.
 *
 * Every network exit goes through src/egress.ts (callGusBirApi /
 * fetchSourceRead) — this module never calls fetch itself.
 */

const GUS_PROD_URL = 'https://wyszukiwarkaregon.stat.gov.pl/wsBIR/UslugaBIRzewnPubl.svc';
const GUS_TEST_URL = 'https://wyszukiwarkaregontest.stat.gov.pl/wsBIR/UslugaBIRzewnPubl.svc';
/** Public test key published in the official BIR 1.1 instruction. */
const GUS_TEST_KEY = 'abcde12345abcde12345';

export const GUS_KEY_INSTRUCTION =
  'Klucz produkcyjny GUS BIR jest bezpłatny: wyślij wniosek na ' +
  'regon_bir@stat.gov.pl (pełna nazwa podmiotu, REGON, osoba do kontaktu, ' +
  'adresy IP serwerów) i ustaw sekret Workera GUS_BIR_KEY. Do testów ' +
  'integracji służy GUS_BIR_ENV=test — środowisko testowe GUS działa ' +
  'z publicznym kluczem z instrukcji technicznej (dane z 2014 r., ' +
  'częściowo zanonimizowane). Biała lista VAT działa bez klucza.';

export interface GusConfig {
  readonly environment: 'production' | 'test';
  readonly url: string;
  readonly key: string | null;
  readonly configured: boolean;
}

export function gusConfig(env: Env): GusConfig {
  const environment = env.GUS_BIR_ENV?.trim().toLowerCase() === 'test' ? 'test' : 'production';
  const url = env.GUS_BIR_URL?.trim() || (environment === 'test' ? GUS_TEST_URL : GUS_PROD_URL);
  const key = env.GUS_BIR_KEY?.trim() || (environment === 'test' ? GUS_TEST_KEY : null);
  return { environment, url, key, configured: Boolean(key) };
}

/** Polish NIP checksum (weights 6,5,7,2,3,4,5,6,7; mod 11) — the
 * same validation SALDO applies before spending a registry call. */
export function validateNip(raw: string): { ok: boolean; nip: string } {
  const nip = raw.replace(/[\s-]/g, '');
  if (!/^\d{10}$/.test(nip)) return { ok: false, nip };
  const weights = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(nip.charAt(i)) * (weights[i] ?? 0);
  const rest = sum % 11;
  return { ok: rest !== 10 && rest === Number(nip.charAt(9)), nip };
}

// ------------------------------------------------------------ XML parsing (ported from SALDO src/domain/crm.ts)

function unescapeXml(xml: string): string {
  return xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#xD;/g, '')
    .replace(/&#13;/g, '')
    .replace(/&amp;/g, '&');
}

function xmlField(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(xml);
  const value = match?.[1];
  return value && value.trim() ? value.trim() : null;
}

export interface GusSearchResult {
  found: boolean;
  name: string | null;
  regon: string | null;
  nip: string | null;
  krs: string | null;
  type: string | null;
  /** BIR SilosID: 6 = osoba prawna, 1 = fizyczna CEIDG, 2 = rolnicza,
   * 3 = fizyczna pozostała, 4 = fizyczna skreślona przed 2014-11-08. */
  silosId: string | null;
  statusNip: string | null;
  address: string | null;
  postalCode: string | null;
  city: string | null;
}

export function parseGusSearch(soapXml: string): GusSearchResult {
  const unescaped = unescapeXml(soapXml);
  const field = (tag: string): string | null => xmlField(unescaped, tag);
  const regon = field('Regon');
  const name = field('Nazwa');
  if (!regon && !name) {
    return {
      found: false, name: null, regon: null, nip: null, krs: null, type: null,
      silosId: null, statusNip: null, address: null, postalCode: null, city: null,
    };
  }
  const street = field('Ulica');
  const building = field('NrNieruchomosci');
  const flat = field('NrLokalu');
  const address = [street, building, flat ? `/${flat}` : null].filter(Boolean).join(' ').replace(' /', '/') || null;
  return {
    found: true,
    name,
    regon,
    nip: field('Nip'),
    krs: field('Krs'),
    type: field('Typ'),
    silosId: field('SilosID'),
    statusNip: field('StatusNip'),
    address,
    postalCode: field('KodPocztowy'),
    city: field('Miejscowosc'),
  };
}

export function parseGusError(soapXml: string): { code: string; messagePl: string | null } | null {
  const xml = unescapeXml(soapXml);
  const code = xmlField(xml, 'ErrorCode');
  if (!code) return null;
  return { code, messagePl: xmlField(xml, 'ErrorMessagePl') };
}

/** True when the named result element is present but empty (session lost). */
export function gusResultIsEmpty(soapXml: string, resultTag: string): boolean {
  return new RegExp(`<${resultTag}\\s*/>`).test(soapXml);
}

/** Report names for a search hit, per the BIR 1.1 instruction. */
export function gusReportNames(type: string | null, silosId: string | null): { main: string } {
  if (type === 'P') return { main: 'BIR11OsPrawna' };
  switch (silosId) {
    case '1':
      return { main: 'BIR11OsFizycznaDzialalnoscCeidg' };
    case '2':
      return { main: 'BIR11OsFizycznaDzialalnoscRolnicza' };
    case '4':
      return { main: 'BIR11OsFizycznaDzialalnoscSkreslonaDo20141108' };
    default:
      return { main: 'BIR11OsFizycznaDzialalnoscPozostala' };
  }
}

function gusNaturalPersonLegalForm(silosId: string | null): string {
  switch (silosId) {
    case '1':
      return 'Osoba fizyczna prowadząca działalność gospodarczą (CEIDG)';
    case '2':
      return 'Osoba fizyczna — działalność rolnicza';
    case '4':
      return 'Osoba fizyczna — działalność skreślona z ewidencji';
    default:
      return 'Osoba fizyczna prowadząca działalność gospodarczą';
  }
}

/** REGON reports carry postal codes without the dash (00925). */
export function normalizePostalCode(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (/^\d{5}$/.test(digits)) return `${digits.slice(0, 2)}-${digits.slice(2)}`;
  return raw.trim() || null;
}

function gusDate(raw: string | null): string | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  return match ? match[0] : null;
}

export type GusActivityStatus = 'active' | 'suspended' | 'ended' | 'unknown';

export interface GusProfile {
  found: boolean;
  name: string | null;
  shortName: string | null;
  nip: string | null;
  regon: string | null;
  krs: string | null;
  type: string | null;
  silosId: string | null;
  legalForm: string | null;
  activityStatus: GusActivityStatus;
  /** Street + building (+ flat) — the form joins it with postal code
   * and city into the single address field of the registration. */
  address: string | null;
  postalCode: string | null;
  city: string | null;
  email: string | null;
  phone: string | null;
  statusNip: string | null;
  reportType: string | null;
}

/**
 * Parse a DanePobierzPelnyRaport response for BIR11OsPrawna (praw_*)
 * or the natural-person reports (fiz_* / fizC_*). `search` supplies
 * the identifiers the report itself may omit (the CEIDG report has
 * no NIP). Missing fields stay null — never invented.
 */
export function parseGusFullReport(soapXml: string, reportType: string, search?: GusSearchResult | null): GusProfile {
  const xml = unescapeXml(soapXml);
  const prefix = reportType.startsWith('BIR11OsPrawna') ? 'praw' : 'fiz';
  const f = (suffix: string): string | null => xmlField(xml, `${prefix}_${suffix}`);
  const regon = f('regon9') ?? search?.regon ?? null;
  const name = f('nazwa') ?? search?.name ?? null;
  const endDate = gusDate(f('dataZakonczeniaDzialalnosci'));
  const suspensionDate = gusDate(f('dataZawieszeniaDzialalnosci'));
  const resumptionDate = gusDate(f('dataWznowieniaDzialalnosci'));
  const activityStatus: GusActivityStatus = endDate
    ? 'ended'
    : suspensionDate && !resumptionDate
      ? 'suspended'
      : name || regon
        ? 'active'
        : 'unknown';
  const street = f('adSiedzUlica_Nazwa');
  const building = f('adSiedzNumerNieruchomosci');
  const flat = f('adSiedzNumerLokalu');
  const address = [street, building, flat ? `/${flat}` : null].filter(Boolean).join(' ').replace(' /', '/') || null;
  return {
    found: Boolean(name || regon),
    name,
    shortName: f('nazwaSkrocona'),
    nip: f('nip') ?? search?.nip ?? null,
    regon,
    krs: search?.krs ?? null,
    type: search?.type ?? (prefix === 'praw' ? 'P' : 'F'),
    silosId: search?.silosId ?? null,
    legalForm: f('podstawowaFormaPrawna_Nazwa') ?? (prefix === 'fiz' ? gusNaturalPersonLegalForm(search?.silosId ?? null) : null),
    activityStatus,
    address,
    postalCode: normalizePostalCode(f('adSiedzKodPocztowy')),
    city: f('adSiedzMiejscowosc_Nazwa') ?? search?.city ?? null,
    email: f('adresEmail'),
    phone: f('numerTelefonu'),
    statusNip: f('statusNip') ?? search?.statusNip ?? null,
    reportType,
  };
}

// ------------------------------------------------------------ VAT white list (ported parser)

export interface WhiteListResult {
  found: boolean;
  /** active | exempt | removed | not_registered | not_found */
  status: string;
  name: string | null;
  nip: string | null;
  regon: string | null;
  krs: string | null;
  workingAddress: string | null;
  residenceAddress: string | null;
  registrationLegalDate: string | null;
  removalDate: string | null;
  requestId: string | null;
}

const strOrNull = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * Parse the MF white-list `search` response:
 * `{ result: { subject: {...} | null, requestId, requestDateTime } }`.
 * statusVat values documented by MF: "Czynny", "Zwolniony",
 * "Niezarejestrowany"; a removed taxpayer carries removalDate.
 */
export function parseWhiteListSearch(payload: unknown): WhiteListResult {
  const root = (payload ?? {}) as Record<string, unknown>;
  const result = (root['result'] ?? {}) as Record<string, unknown>;
  const subject = (result['subject'] ?? null) as Record<string, unknown> | null;
  const requestId = strOrNull(result['requestId']);
  if (!subject) {
    return {
      found: false, status: 'not_found', name: null, nip: null, regon: null, krs: null,
      workingAddress: null, residenceAddress: null, registrationLegalDate: null, removalDate: null, requestId,
    };
  }
  const statusVat = strOrNull(subject['statusVat']);
  const removalDate = strOrNull(subject['removalDate']);
  const restorationDate = strOrNull(subject['restorationDate']);
  let status: string;
  if (removalDate && !restorationDate) status = 'removed';
  else if (statusVat === 'Czynny') status = 'active';
  else if (statusVat === 'Zwolniony') status = 'exempt';
  else status = 'not_registered';
  return {
    found: true,
    status,
    name: strOrNull(subject['name']),
    nip: strOrNull(subject['nip']),
    regon: strOrNull(subject['regon']),
    krs: strOrNull(subject['krs']),
    workingAddress: strOrNull(subject['workingAddress']),
    residenceAddress: strOrNull(subject['residenceAddress']),
    registrationLegalDate: strOrNull(subject['registrationLegalDate']),
    removalDate,
    requestId,
  };
}

// ------------------------------------------------------------ SOAP transport (through egress)

function gusSoapEnvelope(url: string, action: string, body: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"
  xmlns:wsa="http://www.w3.org/2005/08/addressing"
  xmlns:ns="http://CIS/BIR/PUBL/2014/07"
  xmlns:dat="http://CIS/BIR/PUBL/2014/07/DataContract">
  <soap:Header>
    <wsa:To>${url}</wsa:To>
    <wsa:Action>http://CIS/BIR/PUBL/2014/07/IUslugaBIRzewnPubl/${action}</wsa:Action>
  </soap:Header>
  <soap:Body>${body}</soap:Body>
</soap:Envelope>`;
}

/*
 * Session handling ported from SALDO: one session per service URL,
 * reused until close to the documented 60-minute lifetime (login
 * calls count towards the GUS limits). All calls are serialised
 * through a queue spaced at least 400 ms apart. The cache lives in
 * module state — per Worker isolate, exactly like SALDO's service;
 * a cold isolate simply logs in again.
 */
const gusSessions = new Map<string, { sid: string; expiresAt: number }>();
let gusQueue: Promise<unknown> = Promise.resolve();
let gusLastCallAt = 0;

function gusEnqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = gusQueue.then(async () => {
    const wait = Math.max(0, 400 - (Date.now() - gusLastCallAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      gusLastCallAt = Date.now();
    }
  });
  gusQueue = run.catch(() => undefined);
  return run;
}

async function gusPost(
  env: Env,
  ctx: EgressContext,
  config: GusConfig,
  action: string,
  body: string,
  sid?: string,
): Promise<string> {
  const result = await callGusBirApi(env, ctx, {
    url: config.url,
    action,
    envelope: gusSoapEnvelope(config.url, action, body),
    ...(sid ? { sid } : {}),
  });
  if (result.httpStatus < 200 || result.httpStatus >= 300) {
    throw new ProviderError('provider_http_error', `GUS BIR zwrócił HTTP ${result.httpStatus}.`);
  }
  return result.text;
}

async function gusSession(env: Env, ctx: EgressContext, config: GusConfig & { key: string }, force = false): Promise<string> {
  const cached = gusSessions.get(config.url);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.sid;
  const loginXml = await gusPost(
    env,
    ctx,
    config,
    'Zaloguj',
    `<ns:Zaloguj><ns:pKluczUzytkownika>${config.key}</ns:pKluczUzytkownika></ns:Zaloguj>`,
  );
  const sid = /<ZalogujResult>([^<]+)<\/ZalogujResult>/.exec(loginXml)?.[1]?.trim();
  if (!sid) {
    throw new ProviderError('provider_rejected', 'GUS BIR odrzucił klucz użytkownika (pusty identyfikator sesji).');
  }
  gusSessions.set(config.url, { sid, expiresAt: Date.now() + 55 * 60_000 });
  return sid;
}

async function gusCall(
  env: Env,
  ctx: EgressContext,
  config: GusConfig & { key: string },
  action: string,
  body: string,
  resultTag: string,
): Promise<string> {
  return gusEnqueue(async () => {
    let sid = await gusSession(env, ctx, config);
    let xml = await gusPost(env, ctx, config, action, body, sid);
    if (gusResultIsEmpty(xml, resultTag)) {
      // Session expired or was dropped server-side: re-login once.
      sid = await gusSession(env, ctx, config, true);
      xml = await gusPost(env, ctx, config, action, body, sid);
      if (gusResultIsEmpty(xml, resultTag)) {
        throw new ProviderError('provider_rejected', 'GUS BIR nie utrzymał sesji (pusty wynik po ponownym logowaniu).');
      }
    }
    return xml;
  });
}

// ------------------------------------------------------------ combined lookup

export interface NipLookupResult {
  status: 'found' | 'not_found' | 'invalid_nip' | 'gus_unconfigured' | 'error';
  environment: 'production' | 'test';
  nip: string;
  profile: GusProfile | null;
  vat: WhiteListResult | null;
  vatStatus: 'ok' | 'error' | 'skipped';
  error: string | null;
}

/**
 * The registration auto-fill lookup: GUS BIR profile (name, address)
 * + VAT white-list status, in the SALDO order. The white list is
 * keyless, so it is consulted even when GUS is unconfigured — but a
 * 'found' answer requires the GUS profile: without the GUS key the
 * status stays gus_unconfigured and the form fills nothing.
 */
export async function lookupByNip(env: Env, nipRaw: string, ctx?: EgressContext): Promise<NipLookupResult> {
  const egressCtx = ctx ?? systemEgressContext('ecosystem.nip_lookup');
  const { ok, nip } = validateNip(nipRaw);
  const config = gusConfig(env);
  if (!ok) {
    return { status: 'invalid_nip', environment: config.environment, nip, profile: null, vat: null, vatStatus: 'skipped', error: 'NIP ma nieprawidłową sumę kontrolną.' };
  }
  // VAT white list first (keyless, independent of the GUS key).
  let vat: WhiteListResult | null = null;
  let vatStatus: 'ok' | 'error' | 'skipped' = 'skipped';
  try {
    const today = new Date().toISOString().slice(0, 10);
    const baseUrl = (env.VAT_WHITELIST_BASE_URL ?? 'https://wl-api.mf.gov.pl/api').replace(/\/$/, '');
    const res = await fetchSourceRead(env, egressCtx, {
      destinationId: 'vat-whitelist',
      url: `${baseUrl}/search/nip/${nip}?date=${today}`,
      timeoutMs: 15_000,
    });
    if (res.status >= 200 && res.status < 300) {
      vat = parseWhiteListSearch(JSON.parse(res.text) as unknown);
      vatStatus = 'ok';
    } else if (res.status === 404) {
      vat = parseWhiteListSearch(null);
      vatStatus = 'ok';
    } else {
      vatStatus = 'error';
    }
  } catch {
    vatStatus = 'error';
  }
  if (!config.configured || !config.key) {
    return { status: 'gus_unconfigured', environment: config.environment, nip, profile: null, vat, vatStatus, error: GUS_KEY_INSTRUCTION };
  }
  const cfg: GusConfig & { key: string } = { ...config, key: config.key };
  try {
    const searchXml = await gusCall(
      env,
      egressCtx,
      cfg,
      'DaneSzukajPodmioty',
      `<ns:DaneSzukajPodmioty><ns:pParametryWyszukiwania><dat:Nip>${nip}</dat:Nip></ns:pParametryWyszukiwania></ns:DaneSzukajPodmioty>`,
      'DaneSzukajPodmiotyResult',
    );
    const gusError = parseGusError(searchXml);
    const search = parseGusSearch(searchXml);
    if (!search.found) {
      return {
        status: 'not_found',
        environment: config.environment,
        nip,
        profile: null,
        vat,
        vatStatus,
        error: gusError?.messagePl ?? 'GUS BIR nie znalazł podmiotu dla tego NIP.',
      };
    }
    let profile: GusProfile = {
      found: true,
      name: search.name,
      shortName: null,
      nip: search.nip,
      regon: search.regon,
      krs: search.krs,
      type: search.type,
      silosId: search.silosId,
      legalForm: null,
      activityStatus: 'active',
      address: search.address,
      postalCode: normalizePostalCode(search.postalCode),
      city: search.city,
      email: null,
      phone: null,
      statusNip: search.statusNip,
      reportType: null,
    };
    if (search.regon) {
      const names = gusReportNames(search.type, search.silosId);
      const reportXml = await gusCall(
        env,
        egressCtx,
        cfg,
        'DanePobierzPelnyRaport',
        `<ns:DanePobierzPelnyRaport><ns:pRegon>${search.regon}</ns:pRegon><ns:pNazwaRaportu>${names.main}</ns:pNazwaRaportu></ns:DanePobierzPelnyRaport>`,
        'DanePobierzPelnyRaportResult',
      );
      profile = parseGusFullReport(reportXml, names.main, search);
    }
    return { status: 'found', environment: config.environment, nip, profile, vat, vatStatus, error: null };
  } catch (e) {
    return {
      status: 'error',
      environment: config.environment,
      nip,
      profile: null,
      vat,
      vatStatus,
      error: e instanceof Error ? e.message : 'Błąd połączenia z GUS BIR.',
    };
  }
}
