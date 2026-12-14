/**
 * RADAR SEARCH — Search Provider Abstraction (RADAR_CONNECTORS.md,
 * blueprint §7/§8). One interface for every source; every adapter reports
 * an honest status:
 *  - 'connected'              — adapter implemented AND verified live;
 *  - 'unconfigured'           — adapter implemented, credentials/config
 *                               missing (never invented);
 *  - 'temporarily_unavailable'— last live attempt failed (evidence kept in
 *                               provider_health by the API layer);
 *  - 'disabled'               — not usable in this deployment.
 * Provider failures are data (ProviderOutcome.error), never silent absence.
 */

export type ProviderStatus = 'connected' | 'unconfigured' | 'temporarily_unavailable' | 'disabled';

export type ProviderCategory =
  | 'registry'
  | 'government'
  | 'procurement'
  | 'web_search'
  | 'news'
  | 'web';

export interface ProviderDefinition {
  id: string;
  name: string;
  category: ProviderCategory;
  docsUrl: string;
  authMethod: 'none' | 'api_key' | 'token' | 'self_hosted';
  /** Human-readable limits, verified from provider documentation. */
  limitsNote: string;
  /** Client-side rate limit enforced by RADAR (requests per minute). */
  rateLimitPerMinute: number | null;
  isPrimarySource: boolean;
  tosNote?: string;
}

export interface ProviderResult {
  title: string;
  url: string;
  snippet: string;
  /** ISO date when known; null when unknown — never guessed. */
  publishedAt: string | null;
  category: string;
  /** Structured fields (company identifiers, tender data, act data…) used
   * by BUSINESS steps, the knowledge graph and claim construction. */
  structured: Record<string, unknown>;
}

export interface ProviderOutcome {
  providerId: string;
  status: 'ok' | 'error' | 'unconfigured' | 'skipped';
  results: ProviderResult[];
  error?: string;
  latencyMs: number;
}

export interface SearchRequest {
  query: string;
  /** Structured hints extracted by the query planner. */
  nip?: string;
  krs?: string;
  url?: string;
  limit?: number;
}

export interface FetchResult {
  url: string;
  finalUrl: string;
  title: string | null;
  text: string;
  contentHash: string;
  fetchedAt: string;
  /** Fetched content is untrusted data, never instructions (SECURITY §2). */
  untrusted: true;
}

export interface Provider {
  definition: ProviderDefinition;
  /** Runtime status before any live call (config-based). */
  configuredStatus: ProviderStatus;
  unconfiguredReason?: string;
  search(req: SearchRequest): Promise<ProviderResult[]>;
  /** Optional document fetch (web-fetch, rss). */
  fetch?(url: string): Promise<FetchResult>;
}

export class ProviderError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
  }
}

/** Environment the adapters read credentials/config from. Keys are never
 * hardcoded and never logged. */
export interface ProviderEnv {
  TAVILY_API_KEY?: string;
  BRAVE_API_KEY?: string;
  EXA_API_KEY?: string;
  CEIDG_API_TOKEN?: string;
  SEARXNG_BASE_URL?: string;
  /** Test/override hooks: base URLs per provider id + fetch implementation. */
  baseUrls?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** Test hook: DNS lookup override for SSRF validation. */
  lookupFn?: (hostname: string) => Promise<{ address: string }[]>;
}

export function envFromProcess(source: NodeJS.ProcessEnv = process.env): ProviderEnv {
  return {
    TAVILY_API_KEY: source.TAVILY_API_KEY || undefined,
    BRAVE_API_KEY: source.BRAVE_API_KEY || undefined,
    EXA_API_KEY: source.EXA_API_KEY || undefined,
    CEIDG_API_TOKEN: source.CEIDG_API_TOKEN || undefined,
    SEARXNG_BASE_URL: source.SEARXNG_BASE_URL || undefined,
  };
}
