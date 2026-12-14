import type { SearchRequest } from './types.js';

/**
 * Intelligent Query Planner (deterministic, rule-based — blueprint §7).
 * The planner reads ONLY the user's query, never fetched page content:
 * web content is data, not instructions (prompt-injection rule, SECURITY).
 */

export type QueryKind = 'company' | 'legal' | 'procurement' | 'url' | 'general';

export interface QueryPlan {
  kind: QueryKind;
  request: SearchRequest;
  /** Provider ids to query, in fan-out order. */
  providerIds: string[];
  /** Providers that would be relevant but cannot run (with the reason). */
  unavailable: { providerId: string; reason: string }[];
  matched: string[];
}

const LEGAL_WORDS = ['ustawa', 'kodeks', 'prawo', 'przepis', 'dziennik ustaw', 'dz.u.', 'rozporządzenie', 'akt prawny', 'legal act', 'statute', 'regulation'];
const PROCUREMENT_WORDS = ['przetarg', 'zamówienie publiczne', 'zamówienia publiczne', 'bzp', 'ogłoszenie o zamówieniu', 'tender', 'procurement'];
const COMPANY_WORDS = ['firma', 'spółka', 'spolka', 'company', 'krs', 'nip', 'regon', 'kontrahent', 'przedsiębiorca'];

function polishNipChecksum(nip: string): boolean {
  const weights = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  const digits = nip.split('').map(Number);
  const sum = weights.reduce((acc, w, i) => acc + w * digits[i]!, 0);
  return sum % 11 === digits[9];
}

export function classifyQuery(query: string, opts: { urlHint?: string } = {}): QueryPlan {
  const q = query.trim();
  const lower = q.toLowerCase();
  const matched: string[] = [];

  const urlMatch = q.match(/https?:\/\/[^\s)]+/i);
  const url = opts.urlHint ?? (urlMatch ? urlMatch[0] : undefined);
  if (url) matched.push('url');

  const nipMatch = q.replace(/[\s-]/g, '').match(/(?<!\d)\d{10}(?!\d)/);
  const nip = nipMatch && polishNipChecksum(nipMatch[0]) ? nipMatch[0] : undefined;
  if (nip) matched.push('nip_checksum_ok');

  // A bare 10-digit number that fails the NIP checksum is treated as a KRS
  // candidate only when the query mentions KRS/registry context.
  let krs: string | undefined;
  if (!nip && nipMatch && (lower.includes('krs') || lower.includes('rejestr'))) {
    krs = nipMatch[0];
    matched.push('krs_number');
  }

  const request: SearchRequest = { query: q, ...(nip ? { nip } : {}), ...(krs ? { krs } : {}), ...(url ? { url } : {}) };

  if (url && (lower.includes('rss') || url.includes('feed') || url.endsWith('.xml'))) {
    return { kind: 'url', request, providerIds: ['rss'], unavailable: [], matched };
  }
  if (url && !nip && !krs) {
    return { kind: 'url', request, providerIds: ['web-fetch'], unavailable: [], matched };
  }

  if (nip || krs || COMPANY_WORDS.some((w) => lower.includes(w))) {
    if (COMPANY_WORDS.some((w) => lower.includes(w))) matched.push('company_keyword');
    const providerIds: string[] = [];
    if (krs) providerIds.push('krs');
    if (nip) providerIds.push('biala-lista');
    if (nip && !krs) {
      // CEIDG covers sole traders by NIP but needs a token (unconfigured
      // status is reported by the orchestration layer).
      providerIds.push('ceidg');
    }
    return {
      kind: 'company',
      request,
      providerIds,
      unavailable: providerIds.length === 0
        ? [{ providerId: 'krs', reason: 'Company name search is not offered by the keyless KRS API (lookup is by KRS number); provide a NIP or KRS number.' }]
        : [],
      matched,
    };
  }

  if (LEGAL_WORDS.some((w) => lower.includes(w))) {
    matched.push('legal_keyword');
    return { kind: 'legal', request, providerIds: ['eli'], unavailable: [], matched };
  }

  if (PROCUREMENT_WORDS.some((w) => lower.includes(w))) {
    matched.push('procurement_keyword');
    return { kind: 'procurement', request, providerIds: ['bzp'], unavailable: [], matched };
  }

  return {
    kind: 'general',
    request,
    providerIds: [],
    unavailable: [
      { providerId: 'tavily', reason: 'General web search requires a configured web-search provider.' },
      { providerId: 'brave', reason: 'General web search requires a configured web-search provider.' },
      { providerId: 'exa', reason: 'General web search requires a configured web-search provider.' },
      { providerId: 'searxng', reason: 'SearXNG is not configured (SEARXNG_BASE_URL missing).' },
    ],
    matched,
  };
}
