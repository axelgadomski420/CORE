/**
 * @radar/sdk — typed TypeScript client for the RADAR Integration API
 * (Stage 8). Zero runtime dependencies: it uses the global `fetch`
 * (Node 18+ / browsers / edge runtimes) and WebCrypto for webhook
 * signature verification.
 *
 * The client talks ONLY to /v1/integration/* with an API key
 * (`Authorization: Bearer rdr_…`). Scopes are enforced server-side; a
 * missing scope surfaces as a typed RadarApiError with
 * code 'insufficient_scope'.
 */

export class RadarApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly requestId?: string;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>, requestId?: string) {
    super(message);
    this.name = 'RadarApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RadarClientOptions {
  /** Base URL of the RADAR API, e.g. 'https://radar.example.com' (paths are appended). */
  baseUrl: string;
  /** API key as shown once at creation: rdr_<id>.<secret> */
  apiKey: string;
  /** Injectable fetch for tests or non-standard runtimes. Defaults to global fetch. */
  fetchImpl?: FetchLike;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface Mission {
  id: string;
  organization_id: string;
  project_id: string | null;
  goal: string;
  status: string;
  /** The deterministic plan (provenance rule_based on the API-key path). */
  plan: unknown;
  budget_amount: string | null;
  budget_currency: string | null;
  cost_spent: string;
  priority: number;
  created_at: string;
  finished_at: string | null;
  report: unknown;
  [key: string]: unknown;
}

export interface MissionTask {
  id: string;
  agent_id: string;
  status: string;
  step_key: string | null;
  step_order: number | null;
  output: unknown;
  error: string | null;
  blocked_reason: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface Claim {
  id: string;
  statement: string;
  field_key: string | null;
  claim_type: string;
  status: string;
  confidence: number;
  citations: Array<{ fragment: string; locator: string | null; search_result_id: string | null }>;
}

export interface IntegrationEvent {
  id: string;
  event_type: 'mission.completed' | 'mission.failed' | 'approval.required' | 'watch.alert';
  entity_type: string;
  entity_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface AuditEntry {
  id: string;
  action: string;
  actor_type: string;
  entity_type: string | null;
  entity_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export class RadarClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: RadarClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    const impl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!impl) throw new Error('No fetch implementation available; pass fetchImpl');
    this.fetchImpl = impl;
  }

  private async request<T>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const parsed: unknown = text ? safeJson(text) : null;
    if (!response.ok) {
      const errorBody = (parsed as { error?: { code?: string; message?: string; details?: Record<string, unknown>; request_id?: string } } | null)?.error;
      throw new RadarApiError(
        response.status,
        errorBody?.code ?? 'http_error',
        errorBody?.message ?? `RADAR API responded HTTP ${response.status}`,
        errorBody?.details,
        errorBody?.request_id,
      );
    }
    return parsed as T;
  }

  // ---- Workflow surface (missions) ----
  listMissions(opts: { cursor?: string; limit?: number } = {}): Promise<Page<Mission>> {
    return this.request('GET', `/v1/integration/missions${pageQuery(opts)}`);
  }

  /** Creates a DRAFT mission (deterministic rule-based plan). Approval and start stay with RADAR users. */
  createMission(
    input: { goal: string; project_id?: string; budget?: { amount: number; currency: string }; autonomy?: number; priority?: number },
    idempotencyKey: string,
  ): Promise<Mission & { notice: string; requires_approval: boolean }> {
    return this.request('POST', '/v1/integration/missions', input, { 'idempotency-key': idempotencyKey });
  }

  getMission(id: string): Promise<Mission & { tasks: MissionTask[] }> {
    return this.request('GET', `/v1/integration/missions/${encodeURIComponent(id)}`);
  }

  // ---- Task surface ----
  listMissionTasks(missionId: string): Promise<{ items: MissionTask[] }> {
    return this.request('GET', `/v1/integration/missions/${encodeURIComponent(missionId)}/tasks`);
  }

  // ---- Verification surface ----
  getMissionVerification(missionId: string): Promise<{ mission_id: string; mission_status: string; report_outcome: string | null; claims: Claim[] }> {
    return this.request('GET', `/v1/integration/missions/${encodeURIComponent(missionId)}/verification`);
  }

  // ---- Agent surface (read-only) ----
  listAgents(): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.request('GET', '/v1/integration/agents');
  }

  // ---- Search surface ----
  executeSearch(input: {
    query: string;
    project_id?: string;
  }): Promise<{
    id: string;
    query: string;
    status: string;
    results: number;
    provider_statuses: Array<{ provider: string; status: string; error: string | null }>;
  }> {
    return this.request('POST', '/v1/integration/search', input);
  }

  getSearch(id: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/v1/integration/search/${encodeURIComponent(id)}`);
  }

  // ---- Knowledge surface ----
  listKnowledgeEntities(opts: { q?: string; limit?: number } = {}): Promise<{ items: Array<Record<string, unknown>> }> {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.request('GET', `/v1/integration/knowledge/entities${qs ? `?${qs}` : ''}`);
  }

  // ---- Watch surface ----
  listWatches(): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.request('GET', '/v1/integration/watch');
  }

  createWatch(input: {
    type: 'url' | 'rss' | 'registry_nip';
    target_ref: string;
    title: string;
    schedule_minutes?: number;
    significance_threshold?: number;
    project_id?: string;
  }): Promise<Record<string, unknown>> {
    return this.request('POST', '/v1/integration/watch', input);
  }

  // ---- Usage surface ----
  getUsage(): Promise<Record<string, unknown>> {
    return this.request('GET', '/v1/integration/usage');
  }

  // ---- Event surface ----
  listEvents(opts: { cursor?: string; limit?: number; type?: IntegrationEvent['event_type'] } = {}): Promise<Page<IntegrationEvent>> {
    const params = new URLSearchParams();
    if (opts.cursor) params.set('cursor', opts.cursor);
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.type) params.set('type', opts.type);
    const qs = params.toString();
    return this.request('GET', `/v1/integration/events${qs ? `?${qs}` : ''}`);
  }

  /** Iterate all events page by page (cursor pagination handled for you). */
  async *iterateEvents(opts: { limit?: number; type?: IntegrationEvent['event_type'] } = {}): AsyncGenerator<IntegrationEvent> {
    let cursor: string | undefined;
    do {
      const page = await this.listEvents({ ...opts, cursor });
      for (const item of page.items) yield item;
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
  }

  // ---- Audit surface ----
  listAudit(opts: { cursor?: string; limit?: number } = {}): Promise<Page<AuditEntry>> {
    return this.request('GET', `/v1/integration/audit${pageQuery(opts)}`);
  }
}

function pageQuery(opts: { cursor?: string; limit?: number }): string {
  const params = new URLSearchParams();
  if (opts.cursor) params.set('cursor', opts.cursor);
  if (opts.limit) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---------- Webhook signature verification ----------

export interface WebhookHeaders {
  signature: string | null;
  timestamp: string | null;
  delivery: string | null;
  event: string | null;
}

/** Extract RADAR webhook headers from a Headers-like object or a plain record. */
export function radarWebhookHeaders(source: Headers | Record<string, string | undefined>): WebhookHeaders {
  const get = (name: string): string | null => {
    if (typeof (source as Headers).get === 'function') return (source as Headers).get(name);
    const record = source as Record<string, string | undefined>;
    return record[name] ?? record[name.toLowerCase()] ?? null;
  };
  return {
    signature: get('x-radar-signature'),
    timestamp: get('x-radar-timestamp'),
    delivery: get('x-radar-delivery'),
    event: get('x-radar-event'),
  };
}

/**
 * Verify an inbound RADAR webhook: HMAC-SHA256 over `${timestamp}.${rawBody}`
 * with the webhook's signing secret (shown once at creation). Pass the RAW
 * body string exactly as received — re-serialized JSON will not verify.
 * `maxAgeSeconds` (default 300) rejects replayed deliveries.
 */
export async function verifyRadarWebhookSignature(input: {
  secret: string;
  rawBody: string;
  signatureHeader: string | null;
  timestampHeader: string | null;
  maxAgeSeconds?: number;
  nowSeconds?: number;
}): Promise<boolean> {
  if (!input.signatureHeader || !input.timestampHeader) return false;
  const match = /^sha256=([0-9a-f]{64})$/.exec(input.signatureHeader.trim());
  if (!match) return false;
  const timestamp = Number(input.timestampHeader);
  if (!Number.isFinite(timestamp)) return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > (input.maxAgeSeconds ?? 300)) return false;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(input.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(`${input.timestampHeader}.${input.rawBody}`));
  const expected = Buffer.from(mac).toString('hex');
  return timingSafeEqualHex(expected, match[1]!);
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
