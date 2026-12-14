import type { ProviderResult } from './types.js';
import { canonicalUrl, domainOf, titleSimilarity, tokenize } from './util.js';

/**
 * Deterministic ranking + deduplication (blueprint §7). Every score is a
 * sum of explicit components stored with the result — no opaque model
 * scores, no invented values:
 *  - relevance: query-token overlap with title+snippet;
 *  - authority: primary sources (official registries/government) rank
 *    above secondary web results;
 *  - freshness: recency of publication when the date is known (unknown
 *    dates earn nothing — dates are never guessed).
 */

export interface RankedResult extends ProviderResult {
  providerId: string;
  domain: string;
  canonicalUrl: string;
  score: number;
  scoreBreakdown: { relevance: number; authority: number; freshness: number };
  isPrimarySource: boolean;
  verificationStatus: 'unverified' | 'primary_source';
}

const AUTHORITY: Record<string, number> = {
  registry: 1,
  government: 1,
  procurement: 0.9,
  news: 0.5,
  web: 0.4,
  web_search: 0.3,
};

export function scoreResult(query: string, result: ProviderResult, providerId: string, isPrimary: boolean, now = new Date()): RankedResult {
  const queryTokens = tokenize(query);
  const haystack = tokenize(`${result.title} ${result.snippet}`);
  let overlap = 0;
  for (const t of queryTokens) if (haystack.has(t)) overlap += 1;
  const relevance = queryTokens.size === 0 ? 0 : overlap / queryTokens.size;

  const authority = (AUTHORITY[result.category] ?? 0.3) * (isPrimary ? 1 : 0.6);

  let freshness = 0;
  if (result.publishedAt) {
    const published = new Date(result.publishedAt).getTime();
    if (!Number.isNaN(published)) {
      const ageDays = Math.max(0, (now.getTime() - published) / 86_400_000);
      freshness = Math.max(0, 1 - ageDays / 365);
    }
  }

  const score = Math.round((0.5 * relevance + 0.35 * authority + 0.15 * freshness) * 10_000) / 10_000;
  return {
    ...result,
    providerId,
    domain: domainOf(result.url),
    canonicalUrl: canonicalUrl(result.url),
    score,
    scoreBreakdown: {
      relevance: Math.round(relevance * 10_000) / 10_000,
      authority: Math.round(authority * 10_000) / 10_000,
      freshness: Math.round(freshness * 10_000) / 10_000,
    },
    isPrimarySource: isPrimary,
    verificationStatus: isPrimary ? 'primary_source' : 'unverified',
  };
}

/** DUPLICATE agent logic, reused for live results: same canonical URL or
 * near-identical title from another provider = duplicate. The higher
 * scored copy survives; the dropped copy is counted, never hidden. */
export function dedupeResults(results: RankedResult[]): { kept: RankedResult[]; duplicatesRemoved: number } {
  const sorted = [...results].sort((a, b) => b.score - a.score);
  const kept: RankedResult[] = [];
  let duplicatesRemoved = 0;
  for (const candidate of sorted) {
    const isDuplicate = kept.some(
      (k) => k.canonicalUrl === candidate.canonicalUrl || titleSimilarity(k.title, candidate.title) >= 0.9,
    );
    if (isDuplicate) duplicatesRemoved += 1;
    else kept.push(candidate);
  }
  return { kept, duplicatesRemoved };
}
