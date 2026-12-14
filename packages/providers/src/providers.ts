import { ProviderError, type FetchResult, type Provider, type ProviderDefinition, type ProviderEnv, type ProviderResult, type SearchRequest } from './types.js';
import { safeFetch, sha256 } from './http.js';
import { extractHtml, parseFeed } from './util.js';

/**
 * Provider adapters (Stage 5). Keyless Polish registries are verified live
 * (see provider_health evidence written by the API layer); paid/keyed
 * adapters are complete contract implementations whose runtime status is
 * 'unconfigured' until a real key exists in the environment — keys are
 * never invented, and no adapter fabricates results on error: failures
 * throw ProviderError and surface as provider outcome errors.
 */

type FetchImpl = typeof fetch;

interface AdapterBase {
  env: ProviderEnv;
  fetchImpl?: FetchImpl;
}

function base(env: ProviderEnv, id: string, fallback: string): string {
  return (env.baseUrls?.[id] ?? fallback).replace(/\/$/, '');
}

async function jsonRequest(
  ctx: AdapterBase,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; providerId?: string } = {},
): Promise<{ status: number; json: unknown; latencyMs: number }> {
  // An operator-configured base URL override (self-hosted SearXNG, contract
  // test servers) is trusted configuration — SSRF validation applies to
  // user/provider-supplied URLs, not to operator config.
  const trustedBase = init.providerId
    ? Boolean(ctx.env.baseUrls?.[init.providerId]) || (init.providerId === 'searxng' && Boolean(ctx.env.SEARXNG_BASE_URL))
    : false;
  const res = await safeFetch(url, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: init.timeoutMs ?? 15_000,
    method: init.method ?? 'GET',
    headers: { accept: 'application/json', ...(init.headers ?? {}) },
    body: init.body,
    skipSsrf: trustedBase,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new ProviderError(`http_${res.status}`, `Provider HTTP ${res.status} for ${new URL(url).hostname}`);
  }
  try {
    return { status: res.status, json: JSON.parse(res.text), latencyMs: res.latencyMs };
  } catch {
    throw new ProviderError('invalid_json', `Provider returned non-JSON from ${new URL(url).hostname}`);
  }
}

// ---------------------------------------------------------------- KRS
export const KRS_DEFINITION: ProviderDefinition = {
  id: 'krs',
  name: 'KRS Open API',
  category: 'registry',
  docsUrl: 'https://api-krs.ms.gov.pl/',
  authMethod: 'none',
  limitsNote: 'Keyless public API of the Polish Ministry of Justice (OdpisAktualny/OdpisPelny/Biuletyn). No name search exists in the official API — lookup is by KRS number.',
  rateLimitPerMinute: null,
  isPrimarySource: true,
};

interface KrsExtract {
  nazwa?: string;
  formaPrawna?: string;
  nip?: string;
  regon?: string;
  adres?: string;
  status?: string;
}

export function parseKrsExtract(json: unknown, krs: string): KrsExtract & { registeredAt: string | null } {
  const root = json as { odpis?: { naglowekA?: Record<string, unknown>; dane?: { dzial1?: Record<string, unknown> } } };
  const podmiot = (root.odpis?.dane?.dzial1?.['danePodmiotu'] ?? {}) as Record<string, unknown>;
  const identyfikatory = (podmiot['identyfikatory'] ?? {}) as Record<string, unknown>;
  const siedziba = (root.odpis?.dane?.dzial1?.['siedzibaIAdres'] ?? {}) as Record<string, unknown>;
  const adres = (siedziba['adres'] ?? {}) as Record<string, unknown>;
  const adresText = [adres['ulica'], adres['nrDomu'], adres['kodPocztowy'], adres['miejscowosc']]
    .filter((v) => typeof v === 'string' && v)
    .join(' ')
    .trim();
  const naglowek = root.odpis?.naglowekA ?? {};
  return {
    nazwa: typeof podmiot['nazwa'] === 'string' ? (podmiot['nazwa'] as string) : undefined,
    formaPrawna: typeof podmiot['formaPrawna'] === 'string' ? (podmiot['formaPrawna'] as string) : undefined,
    nip: typeof identyfikatory['nip'] === 'string' ? (identyfikatory['nip'] as string) : undefined,
    regon: typeof identyfikatory['regon'] === 'string' ? (identyfikatory['regon'] as string) : undefined,
    adres: adresText || undefined,
    status: 'registered',
    registeredAt: typeof naglowek['dataRejestracjiWKRS'] === 'string' ? (naglowek['dataRejestracjiWKRS'] as string) : null,
  };
}

export function createKrsProvider(env: ProviderEnv): Provider {
  const ctx: AdapterBase = { env, fetchImpl: env.fetchImpl };
  return {
    definition: KRS_DEFINITION,
    configuredStatus: 'connected',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      if (!req.krs) {
        throw new ProviderError('unsupported_query', 'KRS Open API has no name/NIP search; a 10-digit KRS number is required (NIP lookups are served by biala-lista).');
      }
      const url = `${base(env, 'krs', 'https://api-krs.ms.gov.pl/api/krs')}/OdpisAktualny/${req.krs}?rejestr=P&format=json`;
      const { json } = await jsonRequest(ctx, url, { providerId: 'krs' });
      const extract = parseKrsExtract(json, req.krs);
      if (!extract.nazwa) throw new ProviderError('not_found', `No KRS extract for ${req.krs}`);
      return [
        {
          title: extract.nazwa,
          url: `https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/${req.krs}?rejestr=P&format=json`,
          snippet: `KRS ${req.krs} · ${extract.formaPrawna ?? ''} · NIP ${extract.nip ?? '—'} · REGON ${extract.regon ?? '—'} · ${extract.adres ?? ''}`.trim(),
          publishedAt: null,
          category: 'registry',
          structured: {
            entity_type: 'company',
            name: extract.nazwa,
            krs: req.krs,
            nip: extract.nip ?? null,
            regon: extract.regon ?? null,
            legal_form: extract.formaPrawna ?? null,
            address: extract.adres ?? null,
            registry_status: extract.status,
            registered_at: extract.registeredAt,
          },
        },
      ];
    },
  };
}

// ---------------------------------------------------------------- Biała Lista
export const BIALA_DEFINITION: ProviderDefinition = {
  id: 'biala-lista',
  name: 'Biała Lista VAT MF',
  category: 'registry',
  docsUrl: 'https://wl-api.mf.gov.pl/',
  authMethod: 'none',
  limitsNote: 'Keyless Ministry of Finance VAT whitelist API; every call requires the date parameter.',
  rateLimitPerMinute: null,
  isPrimarySource: true,
};

export function parseBialaLista(json: unknown): Record<string, unknown> | null {
  const subject = (json as { result?: { subject?: Record<string, unknown> } }).result?.subject;
  return subject ?? null;
}

export function createBialaListaProvider(env: ProviderEnv): Provider {
  const ctx: AdapterBase = { env, fetchImpl: env.fetchImpl };
  return {
    definition: BIALA_DEFINITION,
    configuredStatus: 'connected',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      if (!req.nip) throw new ProviderError('unsupported_query', 'Biała Lista lookup requires a NIP.');
      const date = new Date().toISOString().slice(0, 10);
      const url = `${base(env, 'biala-lista', 'https://wl-api.mf.gov.pl/api')}/search/nip/${req.nip}?date=${date}`;
      const { json } = await jsonRequest(ctx, url, { providerId: 'biala-lista' });
      const subject = parseBialaLista(json);
      if (!subject) throw new ProviderError('not_found', `No Biała Lista subject for NIP ${req.nip}`);
      const accounts = Array.isArray(subject['accountNumbers']) ? (subject['accountNumbers'] as string[]) : [];
      return [
        {
          title: String(subject['name'] ?? `NIP ${req.nip}`),
          url,
          snippet: `VAT status: ${String(subject['statusVat'] ?? 'unknown')} · REGON ${String(subject['regon'] ?? '—')} · ${accounts.length} bank account(s) on the whitelist`,
          publishedAt: null,
          category: 'registry',
          structured: {
            entity_type: 'company',
            name: subject['name'] ?? null,
            nip: req.nip,
            regon: subject['regon'] ?? null,
            vat_status: subject['statusVat'] ?? null,
            address: subject['residenceAddress'] ?? subject['workingAddress'] ?? null,
            account_numbers: accounts,
          },
        },
      ];
    },
  };
}

// ---------------------------------------------------------------- ELI
export const ELI_DEFINITION: ProviderDefinition = {
  id: 'eli',
  name: 'ELI (Sejm API)',
  category: 'government',
  docsUrl: 'https://api.sejm.gov.pl/eli/openapi.html',
  authMethod: 'none',
  limitsNote: 'Keyless official Sejm ELI API (api.sejm.gov.pl/eli) — legal acts from Dziennik Ustaw / Monitor Polski.',
  rateLimitPerMinute: null,
  isPrimarySource: true,
};

export function createEliProvider(env: ProviderEnv): Provider {
  const ctx: AdapterBase = { env, fetchImpl: env.fetchImpl };
  return {
    definition: ELI_DEFINITION,
    configuredStatus: 'connected',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      const limit = Math.min(req.limit ?? 10, 25);
      const url = `${base(env, 'eli', 'https://api.sejm.gov.pl/eli')}/acts/search?title=${encodeURIComponent(req.query)}&limit=${limit}`;
      const { json } = await jsonRequest(ctx, url, { providerId: 'eli' });
      const items = (json as { items?: Record<string, unknown>[] }).items ?? [];
      return items.map((item) => {
        const publisher = String(item['publisher'] ?? 'DU');
        const year = String(item['year'] ?? '');
        const pos = String(item['pos'] ?? '');
        const promulgation = typeof item['promulgation'] === 'string' ? (item['promulgation'] as string) : null;
        const announcement = typeof item['announcementDate'] === 'string' ? (item['announcementDate'] as string) : null;
        return {
          title: String(item['title'] ?? `${publisher} ${year} poz. ${pos}`),
          url: `https://eli.gov.pl/eli/${publisher}/${year}/${pos}/ogl`,
          snippet: `${String(item['displayAddress'] ?? '')} · status: ${String(item['status'] ?? '')} · in force: ${String(item['inForce'] ?? '')}`,
          publishedAt: promulgation ?? announcement,
          category: 'government',
          structured: {
            entity_type: 'legal_act',
            publisher,
            year,
            position: pos,
            address: item['address'] ?? null,
            status: item['status'] ?? null,
            in_force: item['inForce'] ?? null,
            type: item['type'] ?? null,
          },
        } satisfies ProviderResult;
      });
    },
  };
}

// ---------------------------------------------------------------- BZP
export const BZP_DEFINITION: ProviderDefinition = {
  id: 'bzp',
  name: 'e-Zamówienia / BZP',
  category: 'procurement',
  docsUrl: 'https://ezamowienia.gov.pl/',
  authMethod: 'none',
  limitsNote: 'Anonymous read, documented limit 30 req/min per IP — RADAR enforces a client-side cap of 25 req/min.',
  rateLimitPerMinute: 25,
  isPrimarySource: true,
};

export function createBzpProvider(env: ProviderEnv): Provider {
  const ctx: AdapterBase = { env, fetchImpl: env.fetchImpl };
  return {
    definition: BZP_DEFINITION,
    configuredStatus: 'connected',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      const to = new Date();
      const from = new Date(to.getTime() - 30 * 24 * 3600 * 1000);
      const params = new URLSearchParams({
        NoticeType: 'ContractNotice',
        PublicationDateFrom: from.toISOString(),
        PublicationDateTo: to.toISOString(),
        PageNumber: '1',
        PageSize: String(Math.min((req.limit ?? 10) * 3, 50)),
      });
      const url = `${base(env, 'bzp', 'https://ezamowienia.gov.pl/mo-board/api/v1')}/notice?${params}`;
      const { json } = await jsonRequest(ctx, url, { timeoutMs: 20_000, providerId: 'bzp' });
      const notices = Array.isArray(json) ? (json as Record<string, unknown>[]) : [];
      const tokens = req.query.toLowerCase().split(/\s+/).filter((t) => t.length >= 3);
      const filtered = notices.filter((n) => {
        if (tokens.length === 0) return true;
        const haystack = `${String(n['orderObject'] ?? '')} ${String(n['organizationName'] ?? '')}`.toLowerCase();
        return tokens.some((t) => haystack.includes(t));
      });
      return filtered.slice(0, req.limit ?? 10).map((n) => ({
        title: String(n['orderObject'] ?? n['noticeNumber'] ?? 'Ogłoszenie BZP'),
        url: `https://ezamowienia.gov.pl/mp-client/search/list/${String(n['tenderId'] ?? '')}`,
        snippet: `${String(n['noticeNumber'] ?? '')} · ${String(n['organizationName'] ?? '')} · ${String(n['organizationCity'] ?? '')} · oferty do ${String(n['submittingOffersDate'] ?? '—')}`,
        publishedAt: typeof n['publicationDate'] === 'string' ? (n['publicationDate'] as string) : null,
        category: 'procurement',
        structured: {
          entity_type: 'tender',
          notice_number: n['noticeNumber'] ?? null,
          bzp_number: n['bzpNumber'] ?? null,
          organization_name: n['organizationName'] ?? null,
          organization_nip: n['organizationNationalId'] ?? null,
          organization_city: n['organizationCity'] ?? null,
          cpv: n['cpvCode'] ?? null,
          submitting_offers_date: n['submittingOffersDate'] ?? null,
          tender_id: n['tenderId'] ?? null,
        },
      }));
    },
  };
}

// ---------------------------------------------------------------- RSS
export const RSS_DEFINITION: ProviderDefinition = {
  id: 'rss',
  name: 'RSS / Atom feeds',
  category: 'news',
  docsUrl: 'https://www.rssboard.org/rss-specification',
  authMethod: 'none',
  limitsNote: 'Fetches only feed URLs indicated by the user; SSRF-guarded.',
  rateLimitPerMinute: null,
  isPrimarySource: false,
};

export function createRssProvider(env: ProviderEnv): Provider {
  return {
    definition: RSS_DEFINITION,
    configuredStatus: 'connected',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      if (!req.url) throw new ProviderError('unsupported_query', 'RSS provider requires a feed URL indicated by the user.');
      const feedUrl = req.url;
      const feed = await this.fetch!(feedUrl);
      const items = parseFeed(feed.text);
      const tokens = req.query.toLowerCase().split(/\s+/).filter((t) => t.length >= 3 && t !== feedUrl.toLowerCase());
      return items
        .filter((item) => tokens.length === 0 || tokens.some((t) => `${item.title} ${item.description}`.toLowerCase().includes(t)))
        .slice(0, req.limit ?? 20)
        .map((item) => ({
          title: item.title,
          url: item.link,
          snippet: item.description.slice(0, 500),
          publishedAt: item.publishedAt,
          category: 'news',
          structured: { entity_type: 'feed_item', feed_url: req.url, guid: item.guid },
        }));
    },
    async fetch(url: string): Promise<FetchResult> {
      const res = await safeFetch(url, { fetchImpl: env.fetchImpl, lookupFn: env.lookupFn, timeoutMs: 15_000 });
      if (res.status < 200 || res.status >= 300) throw new ProviderError(`http_${res.status}`, `Feed HTTP ${res.status}`);
      return {
        url,
        finalUrl: res.finalUrl,
        title: null,
        text: res.text,
        contentHash: sha256(res.text),
        fetchedAt: new Date().toISOString(),
        untrusted: true,
      };
    },
  };
}

// ---------------------------------------------------------------- Web fetch
export const WEB_FETCH_DEFINITION: ProviderDefinition = {
  id: 'web-fetch',
  name: 'Web Fetch (indicated URLs)',
  category: 'web',
  docsUrl: 'https://github.com/axelgadomski420/RADAR',
  authMethod: 'none',
  limitsNote: 'Only URLs indicated by the user or returned by providers. SSRF-guarded, 2 MB / 15 s caps, redirects re-validated. Fetched content is untrusted data.',
  rateLimitPerMinute: null,
  isPrimarySource: false,
};

export function createWebFetchProvider(env: ProviderEnv): Provider {
  return {
    definition: WEB_FETCH_DEFINITION,
    configuredStatus: 'connected',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      if (!req.url) throw new ProviderError('unsupported_query', 'Web fetch requires an indicated URL.');
      const doc = await this.fetch!(req.url);
      return [
        {
          title: doc.title ?? doc.finalUrl,
          url: doc.finalUrl,
          snippet: doc.text.slice(0, 500),
          publishedAt: null,
          category: 'web',
          structured: { entity_type: 'web_page', content_hash: doc.contentHash, untrusted: true },
        },
      ];
    },
    async fetch(url: string): Promise<FetchResult> {
      const res = await safeFetch(url, { fetchImpl: env.fetchImpl, lookupFn: env.lookupFn, timeoutMs: 15_000, maxBytes: 2_000_000 });
      if (res.status < 200 || res.status >= 300) throw new ProviderError(`http_${res.status}`, `Fetch HTTP ${res.status} for ${new URL(url).hostname}`);
      const { title, text } = extractHtml(res.text);
      return {
        url,
        finalUrl: res.finalUrl,
        title,
        text,
        contentHash: sha256(res.text),
        fetchedAt: new Date().toISOString(),
        untrusted: true,
      };
    },
  };
}

// ------------------------------------------------- Keyed web search adapters
function keyedWebSearch(
  env: ProviderEnv,
  def: ProviderDefinition,
  key: string | undefined,
  run: (ctx: AdapterBase, req: SearchRequest) => Promise<ProviderResult[]>,
): Provider {
  const configured = Boolean(key);
  return {
    definition: def,
    configuredStatus: configured ? 'connected' : 'unconfigured',
    unconfiguredReason: configured ? undefined : `No API key configured for ${def.id} (environment variable missing); adapter implemented, never called without a key.`,
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      if (!configured) throw new ProviderError('unconfigured', `${def.id} is unconfigured: no API key in environment.`);
      return run({ env, fetchImpl: env.fetchImpl }, req);
    },
  };
}

export const TAVILY_DEFINITION: ProviderDefinition = {
  id: 'tavily', name: 'Tavily', category: 'web_search', docsUrl: 'https://tavily.com/',
  authMethod: 'api_key', limitsNote: '1,000 free credits/month, then 0.008 USD/credit (vendor pricing, verified 2026-12).',
  rateLimitPerMinute: null, isPrimarySource: false,
};
export function createTavilyProvider(env: ProviderEnv): Provider {
  return keyedWebSearch(env, TAVILY_DEFINITION, env.TAVILY_API_KEY, async (ctx, req) => {
    const { json } = await jsonRequest(ctx, `${base(env, 'tavily', 'https://api.tavily.com')}/search`, {
      method: 'POST',
      body: JSON.stringify({ api_key: env.TAVILY_API_KEY, query: req.query, max_results: req.limit ?? 10 }),
      headers: { 'content-type': 'application/json' }, providerId: 'tavily',
    });
    const results = (json as { results?: Record<string, unknown>[] }).results ?? [];
    return results.map((r) => ({
      title: String(r['title'] ?? ''), url: String(r['url'] ?? ''), snippet: String(r['content'] ?? '').slice(0, 500),
      publishedAt: typeof r['published_date'] === 'string' ? (r['published_date'] as string) : null,
      category: 'web_search', structured: { entity_type: 'web_result', score: r['score'] ?? null },
    }));
  });
}

export const BRAVE_DEFINITION: ProviderDefinition = {
  id: 'brave', name: 'Brave Search API', category: 'web_search', docsUrl: 'https://brave.com/search/api/',
  authMethod: 'api_key', limitsNote: '5 USD/1k requests, 5 USD monthly credit, card required (vendor pricing, verified 2026-12).',
  rateLimitPerMinute: null, isPrimarySource: false,
};
export function createBraveProvider(env: ProviderEnv): Provider {
  return keyedWebSearch(env, BRAVE_DEFINITION, env.BRAVE_API_KEY, async (ctx, req) => {
    const url = `${base(env, 'brave', 'https://api.search.brave.com/res/v1')}/web/search?q=${encodeURIComponent(req.query)}&count=${req.limit ?? 10}`;
    const { json } = await jsonRequest(ctx, url, { headers: { 'x-subscription-token': env.BRAVE_API_KEY! }, providerId: 'brave' });
    const results = (json as { web?: { results?: Record<string, unknown>[] } }).web?.results ?? [];
    return results.map((r) => ({
      title: String(r['title'] ?? ''), url: String(r['url'] ?? ''), snippet: String(r['description'] ?? '').slice(0, 500),
      publishedAt: typeof r['page_age'] === 'string' ? (r['page_age'] as string) : null,
      category: 'web_search', structured: { entity_type: 'web_result' },
    }));
  });
}

export const EXA_DEFINITION: ProviderDefinition = {
  id: 'exa', name: 'Exa', category: 'web_search', docsUrl: 'https://exa.ai/',
  authMethod: 'api_key', limitsNote: 'Lite 4 USD/1k, auto 7 USD/1k, 10 USD monthly credit (vendor pricing, verified 2026-12).',
  rateLimitPerMinute: null, isPrimarySource: false,
};
export function createExaProvider(env: ProviderEnv): Provider {
  return keyedWebSearch(env, EXA_DEFINITION, env.EXA_API_KEY, async (ctx, req) => {
    const { json } = await jsonRequest(ctx, `${base(env, 'exa', 'https://api.exa.ai')}/search`, {
      method: 'POST',
      body: JSON.stringify({ query: req.query, numResults: req.limit ?? 10 }),
      headers: { 'content-type': 'application/json', 'x-api-key': env.EXA_API_KEY! }, providerId: 'exa',
    });
    const results = (json as { results?: Record<string, unknown>[] }).results ?? [];
    return results.map((r) => ({
      title: String(r['title'] ?? ''), url: String(r['url'] ?? ''), snippet: String(r['text'] ?? '').slice(0, 500),
      publishedAt: typeof r['publishedDate'] === 'string' ? (r['publishedDate'] as string) : null,
      category: 'web_search', structured: { entity_type: 'web_result', score: r['score'] ?? null },
    }));
  });
}

export const CEIDG_DEFINITION: ProviderDefinition = {
  id: 'ceidg', name: 'CEIDG API', category: 'registry', docsUrl: 'https://dane.biznes.gov.pl/',
  authMethod: 'token', limitsNote: 'Free JWT token from biznes.gov.pl required; limit to confirm in CEIDG documentation.',
  rateLimitPerMinute: null, isPrimarySource: true,
};
export function createCeidgProvider(env: ProviderEnv): Provider {
  const configured = Boolean(env.CEIDG_API_TOKEN);
  return {
    definition: CEIDG_DEFINITION,
    configuredStatus: configured ? 'connected' : 'unconfigured',
    unconfiguredReason: configured ? undefined : 'CEIDG requires a free API token (CEIDG_API_TOKEN); none is configured in this environment.',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      if (!configured) throw new ProviderError('unconfigured', 'CEIDG is unconfigured: no CEIDG_API_TOKEN in environment.');
      if (!req.nip) throw new ProviderError('unsupported_query', 'CEIDG lookup requires a NIP.');
      const { json } = await jsonRequest({ env, fetchImpl: env.fetchImpl }, `${base(env, 'ceidg', 'https://dane.biznes.gov.pl/api/ceidg/v2')}/firmy?nip=${req.nip}`, {
        headers: { authorization: `Bearer ${env.CEIDG_API_TOKEN}` }, providerId: 'ceidg',
      });
      const firmy = (json as { firmy?: Record<string, unknown>[] }).firmy ?? [];
      return firmy.map((f) => ({
        title: String(f['nazwa'] ?? `CEIDG ${req.nip}`),
        url: `https://dane.biznes.gov.pl/api/ceidg/v2/firmy?nip=${req.nip}`,
        snippet: `Status: ${String(f['status'] ?? '')} · właściciel: ${String(f['wlasciciel'] ?? '')}`,
        publishedAt: null,
        category: 'registry',
        structured: { entity_type: 'company', name: f['nazwa'] ?? null, nip: req.nip, regon: f['regon'] ?? null, registry_status: f['status'] ?? null },
      }));
    },
  };
}

export const SEARXNG_DEFINITION: ProviderDefinition = {
  id: 'searxng', name: 'SearXNG (self-hosted metasearch)', category: 'web_search', docsUrl: 'https://docs.searxng.org/',
  authMethod: 'self_hosted', limitsNote: 'Requires SEARXNG_BASE_URL pointing at an operator-run instance.',
  rateLimitPerMinute: null, isPrimarySource: false,
  tosNote: 'ToS risk: upstream engines may block or forbid metasearch scraping; use only with an operator decision (RADAR_CONNECTORS.md §4).',
};
export function createSearxngProvider(env: ProviderEnv): Provider {
  const configured = Boolean(env.SEARXNG_BASE_URL);
  return {
    definition: SEARXNG_DEFINITION,
    configuredStatus: configured ? 'connected' : 'unconfigured',
    unconfiguredReason: configured ? undefined : 'SEARXNG_BASE_URL is not set; SearXNG is never assumed to exist.',
    async search(req: SearchRequest): Promise<ProviderResult[]> {
      if (!configured) throw new ProviderError('unconfigured', 'SearXNG is unconfigured: SEARXNG_BASE_URL missing.');
      const url = `${env.SEARXNG_BASE_URL!.replace(/\/$/, '')}/search?q=${encodeURIComponent(req.query)}&format=json`;
      const { json } = await jsonRequest({ env, fetchImpl: env.fetchImpl }, url, { providerId: 'searxng' });
      const results = (json as { results?: Record<string, unknown>[] }).results ?? [];
      return results.slice(0, req.limit ?? 10).map((r) => ({
        title: String(r['title'] ?? ''), url: String(r['url'] ?? ''), snippet: String(r['content'] ?? '').slice(0, 500),
        publishedAt: typeof r['publishedDate'] === 'string' ? (r['publishedDate'] as string) : null,
        category: 'web_search', structured: { entity_type: 'web_result', engine: r['engine'] ?? null },
      }));
    },
  };
}

export function createProviders(env: ProviderEnv): Provider[] {
  return [
    createKrsProvider(env),
    createBialaListaProvider(env),
    createEliProvider(env),
    createBzpProvider(env),
    createRssProvider(env),
    createWebFetchProvider(env),
    createTavilyProvider(env),
    createBraveProvider(env),
    createExaProvider(env),
    createCeidgProvider(env),
    createSearxngProvider(env),
  ];
}
