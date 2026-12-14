import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertPublicUrl, isPrivateAddress, safeFetch } from './http.js';
import { classifyQuery } from './planner.js';
import { buildClaims } from './claims.js';
import { dedupeResults, scoreResult } from './ranking.js';
import { createBraveProvider, createCeidgProvider, createKrsProvider, createTavilyProvider, parseKrsExtract } from './providers.js';
import { executeSearch } from './search.js';
import type { ProviderResult } from './types.js';

describe('SSRF guard', () => {
  it('classifies private/reserved addresses', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '0.0.0.0']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '185.199.108.153', '2606:4700:4700::1111']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it('rejects literal private IPs and localhost without DNS', async () => {
    await expect(assertPublicUrl('http://127.0.0.1/admin')).rejects.toMatchObject({ code: 'blocked_private_ip' });
    await expect(assertPublicUrl('http://localhost:4000/')).rejects.toMatchObject({ code: 'blocked_host' });
    await expect(assertPublicUrl('file:///etc/passwd')).rejects.toMatchObject({ code: 'blocked_scheme' });
  });

  it('rejects hosts resolving to private addresses', async () => {
    const lookup = async () => [{ address: '10.1.2.3' }];
    await expect(assertPublicUrl('https://evil.example.com/', lookup)).rejects.toMatchObject({ code: 'blocked_private_ip' });
    const ok = await assertPublicUrl('https://example.com/', async () => [{ address: '93.184.216.34' }]);
    expect(ok.hostname).toBe('example.com');
  });

  it('rejects a redirect to a private address', async () => {
    const fetchImpl = (async () =>
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })) as unknown as typeof fetch;
    await expect(
      safeFetch('https://example.com/start', { fetchImpl, lookupFn: async () => [{ address: '93.184.216.34' }] }),
    ).rejects.toMatchObject({ code: 'blocked_private_ip' });
  });
});

describe('query planner', () => {
  it('classifies a NIP company query (checksum-validated)', () => {
    const plan = classifyQuery('Sprawdź firmę o NIP 7740001454');
    expect(plan.kind).toBe('company');
    expect(plan.request.nip).toBe('7740001454');
    expect(plan.providerIds).toContain('biala-lista');
  });

  it('classifies legal and procurement queries', () => {
    expect(classifyQuery('ustawa kodeks cywilny tekst jednolity').kind).toBe('legal');
    expect(classifyQuery('przetarg na sprzęt medyczny').kind).toBe('procurement');
  });

  it('classifies a feed URL', () => {
    const plan = classifyQuery('https://example.com/feed.xml');
    expect(plan.kind).toBe('url');
    expect(plan.providerIds).toEqual(['rss']);
  });

  it('general queries name the unavailable providers instead of faking', () => {
    const plan = classifyQuery('jakie są najlepsze rowery gravel');
    expect(plan.kind).toBe('general');
    expect(plan.unavailable.length).toBeGreaterThan(0);
  });

  it('the planner never reads fetched content (prompt-injection rule)', () => {
    // classifyQuery takes only the user query string; there is no code path
    // feeding fetched page text into planning. This test pins the signature.
    expect(classifyQuery.length).toBeLessThanOrEqual(2);
  });
});

describe('ranking + dedupe (DUPLICATE)', () => {
  const base: ProviderResult = {
    title: 'ORLEN SPÓŁKA AKCYJNA',
    url: 'https://api-krs.ms.gov.pl/x',
    snippet: 'KRS 0000028860 NIP 7740001454',
    publishedAt: null,
    category: 'registry',
    structured: {},
  };

  it('scores primary registry sources above web results with explicit components', () => {
    const registry = scoreResult('ORLEN NIP', base, 'krs', true);
    const web = scoreResult('ORLEN NIP', { ...base, category: 'web_search', url: 'https://blog.example.com/orlen' }, 'tavily', false);
    expect(registry.score).toBeGreaterThan(web.score);
    expect(registry.scoreBreakdown.authority).toBeGreaterThan(web.scoreBreakdown.authority);
    expect(registry.verificationStatus).toBe('primary_source');
  });

  it('dedupes by canonical URL and near-identical titles', () => {
    const a = scoreResult('orlen', base, 'krs', true);
    const b = scoreResult('orlen', { ...base, url: 'https://api-krs.ms.gov.pl/x/?utm_source=feed' }, 'krs', true);
    const c = scoreResult('orlen', { ...base, title: 'ORLEN Spółka Akcyjna', url: 'https://other.example.com/orlen' }, 'exa', false);
    const { kept, duplicatesRemoved } = dedupeResults([a, b, c]);
    expect(duplicatesRemoved).toBe(2);
    expect(kept).toHaveLength(1);
  });
});

describe('claims + VERIFY rules', () => {
  function ranked(structured: Record<string, unknown>, domain: string, providerId: string, primary: boolean) {
    return scoreResult('firma', {
      title: 'Firma', url: `https://${domain}/x`, snippet: '', publishedAt: null,
      category: primary ? 'registry' : 'web_search', structured,
    }, providerId, primary);
  }

  it('two independent domains corroborate a claim', () => {
    const claims = buildClaims([
      ranked({ nip: '7740001454', vat_status: 'Czynny' }, 'mf.gov.pl', 'biala-lista', true),
      ranked({ nip: '7740001454', vat_status: 'Czynny' }, 'example.com', 'exa', false),
    ]);
    const vat = claims.find((c) => c.fieldKey === 'vat_status');
    expect(vat?.claimType).toBe('fact_corroborated');
    expect(vat?.status).toBe('verified');
  });

  it('conflicting structured values produce a contradicted claim keeping both versions', () => {
    const claims = buildClaims([
      ranked({ nip: '7740001454', vat_status: 'Czynny' }, 'mf.gov.pl', 'biala-lista', true),
      ranked({ nip: '7740001454', vat_status: 'Zwolniony' }, 'example.com', 'exa', false),
    ]);
    const vat = claims.find((c) => c.fieldKey === 'vat_status');
    expect(vat?.claimType).toBe('contradicted');
    expect(vat?.statement).toContain('Czynny');
    expect(vat?.statement).toContain('Zwolniony');
    expect(vat?.citations).toHaveLength(2);
  });

  it('a single primary source is partially verified, never fully', () => {
    const claims = buildClaims([ranked({ nip: '7740001454', name: 'ORLEN' }, 'ms.gov.pl', 'krs', true)]);
    const name = claims.find((c) => c.fieldKey === 'name');
    expect(name?.claimType).toBe('fact_single_source');
    expect(name?.status).toBe('partially_verified');
  });
});

describe('KRS extract parsing', () => {
  it('parses the official extract shape', () => {
    const parsed = parseKrsExtract({
      odpis: {
        naglowekA: { dataRejestracjiWKRS: '19.07.2001' },
        dane: { dzial1: {
          danePodmiotu: { nazwa: 'ORLEN SPÓŁKA AKCYJNA', formaPrawna: 'SPÓŁKA AKCYJNA', identyfikatory: { nip: '7740001454', regon: '61018820100000' } },
          siedzibaIAdres: { adres: { ulica: 'Chemików', nrDomu: '7', kodPocztowy: '09-411', miejscowosc: 'Płock' } },
        } },
      },
    }, '0000028860');
    expect(parsed.nazwa).toBe('ORLEN SPÓŁKA AKCYJNA');
    expect(parsed.nip).toBe('7740001454');
    expect(parsed.adres).toContain('Płock');
  });
});

// ------------------------------------------------------------ contract tests
describe('keyed provider contracts (fake HTTP server)', () => {
  let server: Server;
  let baseUrl: string;
  const seen: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers, body });
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/search')) {
          res.end(JSON.stringify({ results: [{ title: 'Wynik', url: 'https://example.com/a', content: 'treść', score: 0.5 }] }));
        } else if (req.url?.startsWith('/web/search')) {
          res.end(JSON.stringify({ web: { results: [{ title: 'Wynik B', url: 'https://example.com/b', description: 'opis' }] } }));
        } else if (req.url?.startsWith('/firmy')) {
          res.end(JSON.stringify({ firmy: [{ nazwa: 'FIRMA TEST', status: 'AKTYWNY', regon: '123456789' }] }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('tavily: sends the key in the body and parses results', async () => {
    const provider = createTavilyProvider({ TAVILY_API_KEY: 'test-key', baseUrls: { tavily: baseUrl } });
    const results = await provider.search({ query: 'zapytanie' });
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe('Wynik');
    const call = seen.find((s) => s.url.startsWith('/search'));
    expect(JSON.parse(call!.body).api_key).toBe('test-key');
  });

  it('brave: sends the subscription token header and parses results', async () => {
    const provider = createBraveProvider({ BRAVE_API_KEY: 'brave-key', baseUrls: { brave: baseUrl } });
    const results = await provider.search({ query: 'zapytanie' });
    expect(results[0]!.title).toBe('Wynik B');
    const call = seen.find((s) => s.url.startsWith('/web/search'));
    expect(call!.headers['x-subscription-token']).toBe('brave-key');
  });

  it('ceidg: sends the bearer token and parses firmy', async () => {
    const provider = createCeidgProvider({ CEIDG_API_TOKEN: 'jwt-test', baseUrls: { ceidg: baseUrl } });
    const results = await provider.search({ query: 'firma', nip: '7740001454' });
    expect(results[0]!.structured['name']).toBe('FIRMA TEST');
    const call = seen.find((s) => s.url.startsWith('/firmy'));
    expect(call!.headers['authorization']).toBe('Bearer jwt-test');
  });

  it('unconfigured adapters refuse honestly without any HTTP call', async () => {
    const before = seen.length;
    const provider = createTavilyProvider({});
    expect(provider.configuredStatus).toBe('unconfigured');
    await expect(provider.search({ query: 'x' })).rejects.toMatchObject({ code: 'unconfigured' });
    expect(seen.length).toBe(before);
  });
});

describe('executeSearch orchestration', () => {
  it('surfaces provider errors as outcomes, not silent absence', async () => {
    const out = await executeSearch([createKrsProvider({})], 'firma KRS bez numeru');
    // KRS requires a number: the plan reports it as unavailable.
    expect(out.plan.unavailable.length + out.outcomes.filter((o) => o.status === 'error').length).toBeGreaterThan(0);
  });
});
