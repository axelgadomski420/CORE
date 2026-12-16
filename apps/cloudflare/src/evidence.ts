import { HttpError } from './auth.js';
import { findIntegrationForApp, invokeIntegration, type CoreIntegrationRow } from './core.js';
import { nowIso } from './db.js';
import { ProviderError, type Env } from './providers.js';

/**
 * DOWODY — the evidence chain for Brain tasks and mission steps
 * (owner directive 2026-12-16: „dodać API w workflow CORE").
 *
 * Tavily (search with content and sources) and Firecrawl
 * (page extraction to markdown) enter CORE as ordinary registry
 * integrations (presets `evidence_tavily` / `evidence_firecrawl`,
 * migration 0035) — this module is the deterministic consumer:
 * it runs the search, optionally extracts the top sources, and
 * assembles ONE evidence package with citations that later
 * mission steps (and the model steps reading prior outputs)
 * consume as context. No new network path exists here: every
 * call goes through invokeIntegration -> the egress gateway
 * (audit-first, Bearer from the named Worker secret, CF-27
 * circuit breaker per integration).
 *
 * Honesty rules, all enforced below:
 *  - no integration / unconfigured / Worker secret missing ->
 *    the package is `degraded` with a named `missing` list; the
 *    mission continues WITHOUT external sources and nothing is
 *    fabricated;
 *  - a provider failure (HTTP error, timeout, open circuit) is
 *    recorded in `errors` and degrades the package — it never
 *    fails the mission step;
 *  - Tavily stores queries and may train on them (provider data
 *    policy, API list 2026-12-16), so queries pass a personal-
 *    data screen first: a query carrying a PESEL-like number,
 *    an e-mail address or a phone number is BLOCKED, and the
 *    blocked query text is never echoed into any output (only
 *    the block reason is recorded);
 *  - free-tier credit caps (preset config `monthly_credit_cap`,
 *    default 1 000/month for both providers) are accounted
 *    deterministically from the core_tool_calls ledger; a call
 *    that would cross the cap is skipped and the package
 *    degrades with `free_quota_exhausted`.
 */

export const EVIDENCE_SEARCH_TOOL = 'evidence_search';
export const EVIDENCE_EXTRACT_TOOL = 'evidence_extract';

export interface EvidenceSource {
  index: number;
  title: string;
  url: string;
  score: number | null;
  excerpt: string;
  extracted_markdown?: string;
  extract_title?: string | null;
}

export interface EvidenceError {
  provider: 'tavily' | 'firecrawl';
  code: string;
  http_status?: number | null;
  url?: string;
}

export interface EvidencePackage {
  queries: string[];
  blocked_queries: { reason: string }[];
  sources: EvidenceSource[];
  citations: string[];
  answer: string | null;
  fetched_at: string;
  providers: { search: 'tavily' | null; extract: 'firecrawl' | null };
  credits: { search_used: number; extract_used: number; month_to_date: number; monthly_cap: number };
  degraded: boolean;
  missing: string[];
  errors: EvidenceError[];
}

// ------------------------------------------------------------ personal-data screen
const EMAIL_RE = /[^\s@]{2,}@[^\s@]{2,}\.[^\s@]{2,}/;

/** Deterministic screen for evidence queries. Tavily's data
 * policy (queries stored, may be used to improve/train) makes
 * personal data in a query a one-way leak, so the screen errs
 * on the blocking side: any e-mail-shaped token or any digit
 * run of 9+ digits (PESEL is 11, Polish phones are 9) blocks
 * the query. Returns the block reasons (never the query). */
export function screenEvidenceQuery(query: string): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (EMAIL_RE.test(query)) reasons.push('email_address');
  if (/\d{9,}/.test(query.replace(/[\s-]/g, ''))) {
    reasons.push('long_digit_run_pesel_or_phone');
  }
  if (query.length > 300) reasons.push('query_too_long');
  return { ok: reasons.length === 0, reasons };
}

// ------------------------------------------------------------ free-tier credit accounting
/** Credit cost of one settled call, from the parameters the
 * ledger stored. Tavily: basic search 1, advanced 2 (provider
 * pricing, API list 2026-12-16). Firecrawl: 1 per scrape. */
export function creditCostForCall(toolName: string, params: Record<string, unknown>): number {
  if (toolName === EVIDENCE_SEARCH_TOOL) return params['search_depth'] === 'advanced' ? 2 : 1;
  if (toolName === EVIDENCE_EXTRACT_TOOL) return 1;
  return 0;
}

function monthlyCapFor(integration: CoreIntegrationRow): number {
  try {
    const config = JSON.parse(integration.config_json ?? '{}') as Record<string, unknown>;
    const cap = Math.floor(Number(config['monthly_credit_cap'] ?? 1000));
    return Number.isFinite(cap) && cap > 0 ? cap : 1000;
  } catch {
    return 1000;
  }
}

/** Credits already consumed this calendar month (UTC) by one
 * integration, counted from the tool-call ledger. Only calls
 * that reached the provider count: 'completed' always, and
 * 'timeout' (the request may have been processed provider-side).
 * Blocked/schema-failed calls never left the machine. */
export async function monthToDateCredits(db: D1Database, organizationId: string, integration: CoreIntegrationRow): Promise<number> {
  const monthStart = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
  const { results } = await db
    .prepare(
      "SELECT params_json FROM core_tool_calls WHERE organization_id = ? AND integration_id = ? AND status IN ('completed','timeout') AND created_at >= ?",
    )
    .bind(organizationId, integration.id, monthStart)
    .all<{ params_json: string }>();
  let total = 0;
  for (const row of results) {
    try {
      total += creditCostForCall(integration.tool_name, JSON.parse(row.params_json) as Record<string, unknown>);
    } catch {
      /* an unreadable ledger row counts as one basic call — never zero */
      total += 1;
    }
  }
  return total;
}

// ------------------------------------------------------------ the gather
interface ShapedSearch {
  format: string;
  query: string | null;
  answer?: string;
  sources: { title: string; url: string; score: number | null; excerpt: string }[];
}

interface ShapedExtract {
  format: string;
  url: string | null;
  title: string | null;
  markdown_excerpt: string;
}

function parseShaped<T>(excerpt: string | null): T | null {
  if (!excerpt) return null;
  try {
    return JSON.parse(excerpt) as T;
  } catch {
    return null;
  }
}

function errorCodeOf(e: unknown): string {
  if (e instanceof HttpError) return e.code;
  if (e instanceof ProviderError) return e.code;
  return 'network_error';
}

export async function gatherEvidence(
  env: Env,
  input: {
    organizationId: string;
    applicationId?: string;
    actorId: string;
    sessionId?: string | null;
    queries: string[];
    maxResults?: number;
    searchDepth?: 'basic' | 'advanced';
    extractTop?: number;
  },
): Promise<EvidencePackage> {
  const db = env.DB;
  const applicationId = input.applicationId ?? '';
  const maxResults = Math.min(10, Math.max(1, Math.floor(input.maxResults ?? 5)));
  const searchDepth = input.searchDepth === 'advanced' ? 'advanced' : 'basic';
  const extractTop = Math.min(3, Math.max(0, Math.floor(input.extractTop ?? 0)));

  const pkg: EvidencePackage = {
    queries: [],
    blocked_queries: [],
    sources: [],
    citations: [],
    answer: null,
    fetched_at: nowIso(),
    providers: { search: null, extract: null },
    credits: { search_used: 0, extract_used: 0, month_to_date: 0, monthly_cap: 1000 },
    degraded: false,
    missing: [],
    errors: [],
  };

  const search = await findIntegrationForApp(db, input.organizationId, applicationId, EVIDENCE_SEARCH_TOOL);
  if (!search) {
    pkg.degraded = true;
    pkg.missing.push('integration:evidence_search');
    return pkg;
  }
  pkg.providers.search = 'tavily';
  pkg.credits.monthly_cap = monthlyCapFor(search);
  let monthUsed = await monthToDateCredits(db, input.organizationId, search);
  pkg.credits.month_to_date = monthUsed;

  const seenUrls = new Set<string>();
  for (const rawQuery of input.queries) {
    const query = rawQuery.trim();
    if (!query) continue;
    const screen = screenEvidenceQuery(query);
    if (!screen.ok) {
      pkg.blocked_queries.push({ reason: screen.reasons.join('+') });
      pkg.degraded = true;
      continue;
    }
    const cost = searchDepth === 'advanced' ? 2 : 1;
    if (monthUsed + cost > pkg.credits.monthly_cap) {
      pkg.degraded = true;
      pkg.missing.push('free_quota_exhausted:tavily');
      break;
    }
    pkg.queries.push(query);
    try {
      const { toolCall } = await invokeIntegration(env, {
        organizationId: input.organizationId,
        applicationId,
        actorId: input.actorId,
        integration: search,
        params: { query, search_depth: searchDepth, max_results: maxResults, include_answer: true },
        sessionId: input.sessionId ?? null,
      });
      if (toolCall.status === 'completed') {
        monthUsed += cost;
        pkg.credits.search_used += cost;
        const shaped = parseShaped<ShapedSearch>(toolCall.response_excerpt);
        if (shaped && Array.isArray(shaped.sources)) {
          if (pkg.answer === null && typeof shaped.answer === 'string') pkg.answer = shaped.answer;
          for (const s of shaped.sources) {
            if (!s.url || seenUrls.has(s.url)) continue;
            seenUrls.add(s.url);
            pkg.sources.push({
              index: pkg.sources.length + 1,
              title: s.title ?? '',
              url: s.url,
              score: typeof s.score === 'number' ? s.score : null,
              excerpt: s.excerpt ?? '',
            });
          }
        } else {
          pkg.errors.push({ provider: 'tavily', code: 'unparseable_response' });
          pkg.degraded = true;
        }
      } else {
        pkg.errors.push({ provider: 'tavily', code: toolCall.error_code ?? 'call_failed', http_status: toolCall.http_status });
        pkg.degraded = true;
        if (toolCall.error_code === 'circuit_open') break;
      }
    } catch (e) {
      const code = errorCodeOf(e);
      pkg.degraded = true;
      if (code === 'integration_unconfigured') pkg.missing.push('integration:evidence_search (unconfigured)');
      else if (code === 'unconfigured') pkg.missing.push('worker_secret:TAVILY_API_KEY');
      else if (code === 'circuit_open') {
        pkg.errors.push({ provider: 'tavily', code });
        break;
      } else pkg.errors.push({ provider: 'tavily', code });
    }
  }
  pkg.credits.month_to_date = monthUsed;

  // ---- optional extraction of the top sources (Firecrawl v2)
  if (extractTop > 0 && pkg.sources.length > 0) {
    const extract = await findIntegrationForApp(db, input.organizationId, applicationId, EVIDENCE_EXTRACT_TOOL);
    if (!extract) {
      pkg.missing.push('integration:evidence_extract');
      pkg.degraded = true;
    } else {
      pkg.providers.extract = 'firecrawl';
      let extractMonthUsed = await monthToDateCredits(db, input.organizationId, extract);
      const extractCap = monthlyCapFor(extract);
      for (const source of pkg.sources.slice(0, extractTop)) {
        if (extractMonthUsed + 1 > extractCap) {
          pkg.degraded = true;
          pkg.missing.push('free_quota_exhausted:firecrawl');
          break;
        }
        try {
          const { toolCall } = await invokeIntegration(env, {
            organizationId: input.organizationId,
            applicationId,
            actorId: input.actorId,
            integration: extract,
            params: { url: source.url, formats: ['markdown'] },
            sessionId: input.sessionId ?? null,
          });
          if (toolCall.status === 'completed') {
            extractMonthUsed += 1;
            pkg.credits.extract_used += 1;
            const shaped = parseShaped<ShapedExtract>(toolCall.response_excerpt);
            if (shaped && typeof shaped.markdown_excerpt === 'string') {
              source.extracted_markdown = shaped.markdown_excerpt;
              source.extract_title = shaped.title;
            } else {
              pkg.errors.push({ provider: 'firecrawl', code: 'unparseable_response', url: source.url });
              pkg.degraded = true;
            }
          } else {
            pkg.errors.push({ provider: 'firecrawl', code: toolCall.error_code ?? 'call_failed', http_status: toolCall.http_status, url: source.url });
            pkg.degraded = true;
            if (toolCall.error_code === 'circuit_open') break;
          }
        } catch (e) {
          const code = errorCodeOf(e);
          pkg.degraded = true;
          if (code === 'integration_unconfigured') pkg.missing.push('integration:evidence_extract (unconfigured)');
          else if (code === 'unconfigured') pkg.missing.push('worker_secret:FIRECRAWL_API_KEY');
          else if (code === 'circuit_open') {
            pkg.errors.push({ provider: 'firecrawl', code, url: source.url });
            break;
          } else pkg.errors.push({ provider: 'firecrawl', code, url: source.url });
        }
      }
    }
  }

  pkg.citations = pkg.sources.map((s) => `[${s.index}] ${s.title || s.url} — ${s.url}`);
  if (pkg.sources.length === 0 && pkg.missing.length === 0 && pkg.errors.length === 0 && pkg.blocked_queries.length === 0) {
    pkg.degraded = true;
    pkg.missing.push('no_sources_returned');
  }
  return pkg;
}
