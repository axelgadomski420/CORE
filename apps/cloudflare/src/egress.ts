import { appendAudit, newId, nowIso } from './db.js';
import { canonicalJson, sha256Hex } from './util.js';
import { assertPublicUrl, ProviderError, type Env } from './providers.js';

/**
 * CF-8a — the ONE egress gateway (design: docs/CF8_BRAIN_DESIGN.md §1).
 *
 * This is the only module in the Worker allowed to call the global
 * `fetch()` (a static AST test in test/worker.test.ts enforces it).
 * There is no general-purpose HTTP operation here — only three typed
 * operations, each with a closed request shape:
 *
 *   fetchSourceRead()      GET-only, body-less reads from registered
 *                          source destinations (WATCH providers);
 *   callModel()            HTTP model calls to a registered provider
 *                          host, carrying only a ModelTaskPayload and
 *                          a fresh CF-7 policy decision;
 *   callWorkersAiBinding() the same gate for the Workers AI platform
 *                          binding (not a fetch, but the same single
 *                          logical exit — otherwise the "one exit"
 *                          rule would have an obvious hole);
 *   deliverWebPush()       POST of a prepared, encrypted push
 *                          envelope to a subscription endpoint loaded
 *                          from D1 by id+organization — the caller
 *                          can never supply an endpoint.
 *
 * Every operation writes its audit entry BEFORE connecting
 * (fail closed: no audit row, no connection) and settles an
 * egress_events row afterwards with status/bytes/latency only — no
 * URL query, no body, no prompt, no secret, no full push endpoint
 * (design §1.7). Denials write egress.blocked first, then throw.
 *
 * There is deliberately NO destination class for webhooks,
 * callbacks, analytics, telemetry, e-mail or generic HTTP. Adding a
 * class is a code change with tests and an owner decision, never a
 * configuration change.
 *
 * Named exception: hand-built unit-test envs without a D1 binding
 * (env.DB undefined — e.g. the CF audit SSRF test) cannot record
 * egress; the gateway then skips the audit write instead of crashing.
 * Production wrangler.toml always binds D1, so this path cannot occur
 * in deployment.
 */

export type EgressClass = 'source_read' | 'model_call' | 'web_push';
export type EgressActorType = 'api_key' | 'workflow' | 'cron' | 'queue' | 'system';

export interface EgressContext {
  organizationId: string | null;
  actorType: EgressActorType;
  actorId: string;
  applicationId?: string | null;
  missionId?: string | null;
  stepId?: string | null;
  purpose: string;
}

export function systemEgressContext(purpose: string, extra: Partial<EgressContext> = {}): EgressContext {
  return { organizationId: null, actorType: 'system', actorId: 'worker', purpose, ...extra };
}

// ------------------------------------------------------------ registry
function base(override: string | undefined, fallback: string): string {
  return (override ?? fallback).replace(/\/$/, '');
}

type SourceDestinationRule =
  | { kind: 'fixed'; host: string }
  | { kind: 'suffix'; suffix: string }
  | { kind: 'dynamic' }
  | { kind: 'operator' };

interface SourceDestination {
  id: string;
  rule: SourceDestinationRule;
  /** Credential profile injected by the gateway AFTER the exact
   * host check — callers can never pass an Authorization header. */
  credentialProfile: 'none' | 'github_token';
}

function hostOf(rawUrl: string): string {
  return new URL(rawUrl).host;
}

/** The destination registry (design §1.2): code, not configuration.
 * Fixed destinations resolve their expected host from the operator's
 * env base URL (or the production default), so a URL built by an
 * adapter can only ever reach the host that adapter is registered
 * for. `web-page`/`rss-feed` are the dynamic WATCH targets: the URL
 * comes from a D1 record owned by the caller's organization and must
 * pass the full SSRF guard on every hop. `operator-base` is the
 * legacy provider mode used by direct safeFetch callers: the first
 * URL is operator-configured, redirect hops are fully guarded. */
export function resolveSourceDestination(env: Env, destinationId: string): SourceDestination | null {
  const fixed = (id: string, rawBase: string, credentialProfile: SourceDestination['credentialProfile'] = 'none'): SourceDestination => ({
    id,
    rule: { kind: 'fixed', host: hostOf(rawBase) },
    credentialProfile,
  });
  switch (destinationId) {
    case 'web-page':
    case 'rss-feed':
      return { id: destinationId, rule: { kind: 'dynamic' }, credentialProfile: 'none' };
    case 'operator-base':
      return { id: destinationId, rule: { kind: 'operator' }, credentialProfile: 'none' };
    case 'krs':
      return fixed('krs', base(env.KRS_BASE_URL, 'https://api-krs.ms.gov.pl'));
    case 'eli':
      return fixed('eli', base(env.ELI_BASE_URL, 'https://api.sejm.gov.pl'));
    case 'bzp':
      return fixed('bzp', base(env.BZP_BASE_URL, 'https://ezamowienia.gov.pl'));
    case 'gdelt':
      return fixed('gdelt', base(env.GDELT_BASE_URL, 'https://api.gdeltproject.org'));
    case 'nbp':
      return fixed('nbp', base(env.NBP_BASE_URL, 'https://api.nbp.pl'));
    case 'hackernews':
      return fixed('hackernews', base(env.HN_BASE_URL, 'https://hn.algolia.com'));
    case 'sejm':
      return fixed('sejm', base(env.SEJM_BASE_URL, 'https://api.sejm.gov.pl'));
    case 'dane-gov-pl':
      return fixed('dane-gov-pl', base(env.DANE_GOV_PL_BASE_URL, 'https://api.dane.gov.pl'));
    case 'github':
      return fixed('github', base(env.GITHUB_BASE_URL, 'https://api.github.com'), 'github_token');
    case 'wikidata':
      return fixed('wikidata', base(env.WIKIDATA_BASE_URL, 'https://www.wikidata.org'));
    case 'wikipedia': {
      // An operator-configured template pins the destination to the
      // template's own host (same rule as every other provider base
      // override). Only the DEFAULT template is language-dynamic, so
      // only it uses the *.wikipedia.org suffix rule.
      if (env.WIKIPEDIA_API_URL) {
        return fixed('wikipedia', env.WIKIPEDIA_API_URL.replace('{lang}', 'xx'));
      }
      return { id: 'wikipedia', rule: { kind: 'suffix', suffix: '.wikipedia.org' }, credentialProfile: 'none' };
    }
    case 'eur-lex':
      return fixed('eur-lex', base(env.EURLEX_BASE_URL, 'https://publications.europa.eu'));
    default:
      return null;
  }
}

/** HTTP model destinations. A model must be in BOTH this egress
 * allowlist AND an approved CF-7 policy row before any call. */
export const MODEL_HTTP_DESTINATIONS: Record<string, { host: string; models: readonly string[] }> = {
  'meta-muse': { host: 'api.meta.ai', models: ['muse-ember-1.1', 'muse-spark-1.3', 'muse-wonder-1.0'] },
};
export const WORKERS_AI_MODEL_IDS: readonly string[] = [
  '@cf/meta/llama-3.1-8b-instruct-fp8-fast',
  '@cf/meta/llama-3.1-8b-instruct-fp8',
  '@cf/meta/llama-3.1-8b-instruct',
];

// ------------------------------------------------------------ audit core
interface BeginEgressInput {
  egressClass: EgressClass;
  destinationId: string;
  destinationHost: string;
  method: string;
  requestBytes: number;
  policyDecisionId?: string | null;
}

interface EgressHandle {
  egressId: string;
}

async function writeAudit(env: Env, ctx: EgressContext, action: string, input: BeginEgressInput, egressId: string): Promise<number> {
  if (!env.DB) return 0; // hand-built test env without D1 (see header)
  const { seq } = await appendAudit(env.DB, {
    organizationId: ctx.organizationId,
    actorType: ctx.actorType,
    action,
    entityType: 'egress',
    entityId: egressId,
    metadata: {
      egress_id: egressId,
      egress_class: input.egressClass,
      destination_id: input.destinationId,
      host: input.destinationHost,
      method: input.method,
      request_bytes: input.requestBytes,
      purpose: ctx.purpose,
      ...(ctx.missionId ? { mission_id: ctx.missionId } : {}),
      ...(ctx.stepId ? { step_id: ctx.stepId } : {}),
      ...(input.policyDecisionId ? { policy_decision_id: input.policyDecisionId } : {}),
    },
  });
  return seq;
}

async function insertEvent(
  env: Env,
  ctx: EgressContext,
  input: BeginEgressInput,
  egressId: string,
  auditSeq: number,
  outcome: 'authorized' | 'blocked',
  errorCode: string | null,
): Promise<void> {
  if (!env.DB) return;
  await env.DB
    .prepare(
      `INSERT INTO egress_events (id, organization_id, audit_seq, egress_class, destination_id, destination_host,
         method, purpose, actor_type, actor_id, application_id, mission_id, step_id, policy_decision_id,
         request_bytes, outcome, error_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      egressId,
      ctx.organizationId,
      auditSeq,
      input.egressClass,
      input.destinationId,
      input.destinationHost,
      input.method,
      ctx.purpose,
      ctx.actorType,
      ctx.actorId,
      ctx.applicationId ?? null,
      ctx.missionId ?? null,
      ctx.stepId ?? null,
      input.policyDecisionId ?? null,
      input.requestBytes,
      outcome,
      errorCode,
      nowIso(),
    )
    .run();
}

/** Announce an egress BEFORE connecting (design §1.3 step 6). If the
 * audit write fails, this throws and the caller never connects —
 * fail closed. */
async function beginEgress(env: Env, ctx: EgressContext, input: BeginEgressInput): Promise<EgressHandle> {
  const egressId = newId();
  const seq = await writeAudit(env, ctx, 'egress.authorized', input, egressId);
  await insertEvent(env, ctx, input, egressId, seq, 'authorized', null);
  return { egressId };
}

/** Record a denial BEFORE throwing it: the blocked attempt is itself
 * evidence (design §1.3). Audit failures never mask the denial. */
async function blockEgress(
  env: Env,
  ctx: EgressContext,
  input: BeginEgressInput,
  code: string,
  message: string,
): Promise<never> {
  const egressId = newId();
  try {
    const seq = await writeAudit(env, ctx, 'egress.blocked', input, egressId);
    await insertEvent(env, ctx, input, egressId, seq, 'blocked', code);
  } catch {
    /* the denial stands even if its own audit write failed */
  }
  throw new ProviderError(code, message);
}

async function settleEgress(
  env: Env,
  handle: EgressHandle,
  outcome: 'completed' | 'failed',
  fields: { httpStatus?: number | null; responseBytes?: number | null; errorCode?: string | null; latencyMs: number },
): Promise<void> {
  if (!env.DB) return;
  await env.DB
    .prepare(
      `UPDATE egress_events SET outcome = ?, http_status = ?, response_bytes = ?, error_code = ?, latency_ms = ?, completed_at = ?
        WHERE id = ?`,
    )
    .bind(outcome, fields.httpStatus ?? null, fields.responseBytes ?? null, fields.errorCode ?? null, fields.latencyMs, nowIso(), handle.egressId)
    .run()
    .catch(() => undefined);
}

// ------------------------------------------------------------ body cap
const MAX_SOURCE_BYTES = 2_000_000;
const MAX_MODEL_BYTES = 1_000_000;

async function readBodyCapped(res: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
  if (!res.body) return { text: '', bytes: 0 };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderError('response_too_large', `Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged), bytes: total };
}

// ------------------------------------------------------------ source_read
export interface EgressFetchResult {
  status: number;
  text: string;
  finalUrl: string;
  latencyMs: number;
  headers: Record<string, string>;
}

const SOURCE_READ_CALLER_HEADERS: ReadonlySet<string> = new Set(['accept', 'user-agent', 'x-github-api-version']);
const DEFAULT_USER_AGENT = 'RADAR-CF/0.1 (+https://github.com/axelgadomski420/RADAR)';

/**
 * The source_read operation (design §1.5A): GET only, no body, no
 * caller credentials. The URL is validated against the registered
 * destination BEFORE the audit write and the connection; redirects
 * are followed manually (max 3) and every hop after the first passes
 * the full SSRF guard, whoever sent it.
 */
export async function fetchSourceRead(
  env: Env,
  ctx: EgressContext,
  request: { destinationId: string; url: string; timeoutMs?: number; headers?: Record<string, string> },
): Promise<EgressFetchResult> {
  const timeoutMs = request.timeoutMs ?? 15_000;
  const beginBase: BeginEgressInput = {
    egressClass: 'source_read',
    destinationId: request.destinationId,
    destinationHost: 'unknown',
    method: 'GET',
    requestBytes: 0,
  };
  const destination = resolveSourceDestination(env, request.destinationId);
  if (!destination) {
    return blockEgress(env, ctx, beginBase, 'egress_destination_denied', `Egress destination '${request.destinationId}' is not in the registry`);
  }
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return blockEgress(env, ctx, beginBase, 'invalid_url', `Invalid URL for egress destination '${request.destinationId}'`);
  }
  beginBase.destinationHost = url.host;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return blockEgress(env, ctx, beginBase, 'blocked_scheme', `Blocked URL scheme: ${url.protocol}`);
  }
  // Header policy: the caller may tune Accept / User-Agent / the
  // GitHub API version only. Authorization, cookies and anything
  // else are refused before the network — credentials are injected
  // by the gateway, per destination profile, after the host check.
  const headers: Record<string, string> = { 'user-agent': DEFAULT_USER_AGENT, accept: '*/*' };
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    const lower = name.toLowerCase();
    if (!SOURCE_READ_CALLER_HEADERS.has(lower)) {
      return blockEgress(env, ctx, beginBase, 'egress_header_denied', `Header '${lower}' may not be set by a source_read caller`);
    }
    headers[lower] = value;
  }
  // First-hop destination validation.
  if (destination.rule.kind === 'dynamic') {
    try {
      assertPublicUrl(url.toString(), env);
    } catch (e) {
      if (e instanceof ProviderError) {
        return blockEgress(env, ctx, beginBase, e.code, e.message);
      }
      throw e;
    }
  } else if (destination.rule.kind === 'fixed') {
    if (url.host !== destination.rule.host) {
      return blockEgress(
        env,
        ctx,
        beginBase,
        'egress_destination_denied',
        `URL host '${url.host}' does not match registered destination '${destination.id}' (${destination.rule.host})`,
      );
    }
  } else if (destination.rule.kind === 'suffix') {
    if (!url.hostname.endsWith(destination.rule.suffix)) {
      return blockEgress(
        env,
        ctx,
        beginBase,
        'egress_destination_denied',
        `URL host '${url.hostname}' does not match registered destination '${destination.id}' (*${destination.rule.suffix})`,
      );
    }
  }
  if (destination.credentialProfile === 'github_token' && env.GITHUB_TOKEN) {
    headers['authorization'] = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  let current = url.toString();
  try {
    for (let hop = 0; hop <= 3; hop++) {
      let res: Response;
      try {
        res = await fetch(current, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
          throw new ProviderError('timeout', `Request to ${new URL(current).hostname} timed out after ${timeoutMs} ms`);
        }
        throw new ProviderError('network_error', `Request to ${new URL(current).hostname} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) throw new ProviderError('bad_redirect', `Redirect without Location from ${new URL(current).hostname}`);
        if (hop === 3) throw new ProviderError('too_many_redirects', `Too many redirects from ${request.url}`);
        const next = new URL(location, current);
        // Every redirect hop passes the FULL guard, even when the
        // first URL was operator-trusted (CF audit, area 5).
        assertPublicUrl(next.toString(), env);
        current = next.toString();
        continue;
      }
      const { text, bytes } = await readBodyCapped(res, MAX_SOURCE_BYTES);
      const responseHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      const latencyMs = Date.now() - started;
      await settleEgress(env, handle, 'completed', { httpStatus: res.status, responseBytes: bytes, latencyMs });
      return { status: res.status, text, finalUrl: current, latencyMs, headers: responseHeaders };
    }
    throw new ProviderError('too_many_redirects', `Too many redirects from ${request.url}`);
  } catch (e) {
    const code = e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    throw e;
  }
}

// ------------------------------------------------------------ model payload
export type ModelDataClass = 'public' | 'task_internal';

export interface ModelEvidence {
  sourceId: string;
  evidenceId: string;
  excerpt: string;
  observedAt: string;
}

/**
 * The model payload contract (design §1.6): the ONLY shape a model
 * call may carry. It has no field for a person, a profile, facts,
 * preferences, interaction history, organizational memory or a
 * secret — memory has no type here that could carry it out.
 * `containsPersonContext` is the constant false, not a flag.
 */
export interface ModelTaskPayload {
  kind: 'radar.model-task-payload.v1';
  taskCode: string;
  instructionTemplateId: string;
  userTask: string;
  sourceEvidence: ModelEvidence[];
  outputSchemaId: string;
  dataClass: ModelDataClass;
  containsPersonContext: false;
}

const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'taskCode',
  'instructionTemplateId',
  'userTask',
  'sourceEvidence',
  'outputSchemaId',
  'dataClass',
  'containsPersonContext',
]);
const EVIDENCE_KEYS: ReadonlySet<string> = new Set(['sourceId', 'evidenceId', 'excerpt', 'observedAt']);

/** PESEL with a valid checksum — a precise detector, not a guess at
 * any 11-digit run. */
function containsPesel(text: string): boolean {
  const weights = [1, 3, 7, 9, 1, 3, 7, 9, 1, 3];
  for (const match of text.matchAll(/\b\d{11}\b/g)) {
    const digits = match[0].split('').map(Number);
    const sum = weights.reduce((acc, w, i) => acc + w * (digits[i] ?? 0), 0);
    if ((10 - (sum % 10)) % 10 === (digits[10] ?? -1)) return true;
  }
  return false;
}

function scanForIdentifiers(text: string, field: string): void {
  if (/[\w.+-]+@[\w-]+\.[\w.]{2,}/.test(text)) {
    throw new ProviderError('payload_identifier_detected', `${field} contains an e-mail address; identifiers and person data never enter a model payload`);
  }
  if (containsPesel(text)) {
    throw new ProviderError('payload_identifier_detected', `${field} contains a PESEL number; identifiers never enter a model payload`);
  }
  if (/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/.test(text) || /\brdr_[0-9a-f]{8}\./.test(text) || /\bsk-[A-Za-z0-9]{16,}/.test(text)) {
    throw new ProviderError('payload_identifier_detected', `${field} contains a credential-shaped token; secrets never enter a model payload`);
  }
}

/**
 * The payload constructor (design §1.6): rejects unknown fields
 * instead of ignoring them, caps evidence, and scans the task text
 * for high-confidence identifiers. Honest boundary (design §1.6): if
 * an application writes person data into the task text itself, no
 * constructor can recognize every form of it — Brain therefore keeps
 * person data in separate typed channels, classifies person-linked
 * tasks, and refuses external HTTP models for them (src/models.ts,
 * src/brain.ts).
 */
export function buildModelTaskPayload(input: Record<string, unknown>): ModelTaskPayload {
  for (const key of Object.keys(input)) {
    if (!PAYLOAD_KEYS.has(key)) {
      throw new ProviderError(
        'egress_payload_denied',
        `field '${key}' is not part of ModelTaskPayload — profiles, facts, preferences, memory and secrets have no field here and cannot be sent to a model`,
      );
    }
  }
  if (input['containsPersonContext'] === true) {
    throw new ProviderError('egress_payload_denied', 'a payload with person context may not be built for a model call');
  }
  if (input['kind'] !== undefined && input['kind'] !== 'radar.model-task-payload.v1') {
    throw new ProviderError('egress_payload_denied', `unknown payload kind '${String(input['kind'])}'`);
  }
  const taskCode = String(input['taskCode'] ?? '');
  const instructionTemplateId = String(input['instructionTemplateId'] ?? '');
  const userTask = String(input['userTask'] ?? '');
  const outputSchemaId = String(input['outputSchemaId'] ?? '');
  if (!taskCode || !instructionTemplateId || !userTask || !outputSchemaId) {
    throw new ProviderError('egress_payload_denied', 'ModelTaskPayload requires taskCode, instructionTemplateId, userTask and outputSchemaId');
  }
  if (userTask.length > 20_000) {
    throw new ProviderError('egress_payload_denied', 'userTask exceeds 20000 characters');
  }
  const dataClass = input['dataClass'] === 'task_internal' ? 'task_internal' : input['dataClass'] === undefined || input['dataClass'] === 'public' ? 'public' : null;
  if (dataClass === null) {
    throw new ProviderError('egress_payload_denied', `unknown dataClass '${String(input['dataClass'])}'`);
  }
  const rawEvidence = Array.isArray(input['sourceEvidence']) ? input['sourceEvidence'] : [];
  if (rawEvidence.length > 10) {
    throw new ProviderError('egress_payload_denied', 'sourceEvidence is capped at 10 items');
  }
  const sourceEvidence: ModelEvidence[] = rawEvidence.map((raw, i) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (!EVIDENCE_KEYS.has(key)) {
        throw new ProviderError('egress_payload_denied', `sourceEvidence[${i}] field '${key}' is not part of ModelEvidence`);
      }
    }
    const excerpt = String(item['excerpt'] ?? '');
    if (excerpt.length > 2_000) {
      throw new ProviderError('egress_payload_denied', `sourceEvidence[${i}].excerpt exceeds 2000 characters`);
    }
    return {
      sourceId: String(item['sourceId'] ?? ''),
      evidenceId: String(item['evidenceId'] ?? ''),
      excerpt,
      observedAt: String(item['observedAt'] ?? ''),
    };
  });
  scanForIdentifiers(userTask, 'userTask');
  sourceEvidence.forEach((e, i) => scanForIdentifiers(e.excerpt, `sourceEvidence[${i}].excerpt`));
  return {
    kind: 'radar.model-task-payload.v1',
    taskCode,
    instructionTemplateId,
    userTask,
    sourceEvidence,
    outputSchemaId,
    dataClass,
    containsPersonContext: false,
  };
}

/** The text a model actually receives: the task plus explicitly
 * selected evidence excerpts. Nothing else exists in the payload. */
export function serializeModelTaskText(payload: ModelTaskPayload): string {
  const parts = [payload.userTask];
  for (const e of payload.sourceEvidence) {
    parts.push(`[evidence ${e.sourceId}/${e.evidenceId} @ ${e.observedAt}] ${e.excerpt}`);
  }
  return parts.join('\n');
}

export async function payloadHash(payload: ModelTaskPayload): Promise<string> {
  return sha256Hex(canonicalJson(payload));
}

// ------------------------------------------------------------ policy decisions
export const POLICY_DECISION_TTL_MS = 5 * 60_000;

/** Record a CF-7 policy gate decision so the gateway can re-validate
 * it at connect time (design §1.5B). Decisions are single-purpose:
 * organization + provider + model + data class, 5-minute TTL. */
export async function createModelPolicyDecision(
  db: D1Database,
  input: { organizationId: string; provider: string; model: string; dataClass: string; decision: 'approved' | 'denied'; reason: string },
): Promise<string> {
  const id = newId();
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO model_policy_decisions (id, organization_id, provider, model, data_class, decision, reason, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, input.organizationId, input.provider, input.model, input.dataClass, input.decision, input.reason, new Date(now).toISOString(), new Date(now + POLICY_DECISION_TTL_MS).toISOString())
    .run();
  return id;
}

async function validatePolicyDecision(
  env: Env,
  ctx: EgressContext,
  provider: string,
  model: string,
  policyDecisionId: string | undefined,
): Promise<boolean> {
  if (!env.DB || !policyDecisionId || !ctx.organizationId) return false;
  const row = await env.DB
    .prepare('SELECT organization_id, provider, model, decision, expires_at FROM model_policy_decisions WHERE id = ?')
    .bind(policyDecisionId)
    .first<{ organization_id: string; provider: string; model: string; decision: string; expires_at: string }>();
  if (!row) return false;
  return (
    row.organization_id === ctx.organizationId &&
    row.provider === provider &&
    row.model === model &&
    row.decision === 'approved' &&
    new Date(row.expires_at).getTime() > Date.now()
  );
}

function revalidatePayload(payload: ModelTaskPayload): ModelTaskPayload {
  return buildModelTaskPayload(payload as unknown as Record<string, unknown>);
}

// ------------------------------------------------------------ model_call (HTTP)
export interface ModelHttpResult {
  status: number;
  json: unknown;
  text: string;
}

/** The model_call operation for HTTP providers (design §1.5B). The
 * caller names a provider and an exact model from the registry —
 * never a URL — and must present a fresh policy decision. The API
 * key is injected by the gateway after the exact-host check. */
export async function callModel(
  env: Env,
  ctx: EgressContext,
  request: { providerId: string; modelId: string; payload: ModelTaskPayload; policyDecisionId?: string; maxOutputTokens?: number },
): Promise<ModelHttpResult> {
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: request.providerId,
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: 0,
    policyDecisionId: request.policyDecisionId ?? null,
  };
  const destination = MODEL_HTTP_DESTINATIONS[request.providerId];
  if (!destination) {
    return blockEgress(env, ctx, beginBase, 'egress_destination_denied', `Model provider '${request.providerId}' is not in the egress registry`);
  }
  beginBase.destinationHost = destination.host;
  if (!destination.models.includes(request.modelId)) {
    return blockEgress(env, ctx, beginBase, 'egress_destination_denied', `Model '${request.modelId}' is not registered for provider '${request.providerId}'`);
  }
  let payload: ModelTaskPayload;
  try {
    payload = revalidatePayload(request.payload);
  } catch (e) {
    if (e instanceof ProviderError) return blockEgress(env, ctx, beginBase, e.code, e.message);
    throw e;
  }
  if (!(await validatePolicyDecision(env, ctx, request.providerId, request.modelId, request.policyDecisionId))) {
    return blockEgress(env, ctx, beginBase, 'egress_policy_denied', 'No fresh approved policy decision for this provider, model and organization — the CF-7 policy gate must decide first');
  }
  const apiKey = env.META_MODEL_API_KEY;
  if (!apiKey) {
    return blockEgress(env, ctx, beginBase, 'unconfigured', 'Meta Model API key is not configured (owner decision 2026-12-14: key later); nothing was called');
  }
  const body = JSON.stringify({
    model: request.modelId,
    messages: [{ role: 'user', content: serializeModelTaskText(payload) }],
    max_tokens: request.maxOutputTokens ?? 512,
  });
  beginBase.requestBytes = new TextEncoder().encode(body).byteLength;
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(`https://${destination.host}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
    await settleEgress(env, handle, res.ok ? 'completed' : 'failed', {
      httpStatus: res.status,
      responseBytes: bytes,
      errorCode: res.ok ? null : 'http_error',
      latencyMs: Date.now() - started,
    });
    if (!res.ok) throw new ProviderError('http_error', `Model provider HTTP ${res.status}`);
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ProviderError('bad_json', 'Model provider response is not JSON');
    }
    return { status: res.status, json, text };
  } catch (e) {
    if (e instanceof ProviderError && e.code === 'http_error') throw e; // already settled above
    const code = e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    throw e;
  }
}

// ------------------------------------------------------------ model_call (Workers AI binding)
interface AiBindingLike {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/** The model_call operation for the Workers AI platform binding
 * (design §1.5B): technically not a fetch, but the same logical exit
 * with the same registry, policy-decision and audit rules. */
export async function callWorkersAiBinding(
  env: Env,
  ctx: EgressContext,
  request: { modelId: string; payload: ModelTaskPayload; policyDecisionId?: string; maxOutputTokens?: number },
): Promise<unknown> {
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: 'workers-ai',
    destinationHost: 'platform.binding',
    method: 'BINDING',
    requestBytes: 0,
    policyDecisionId: request.policyDecisionId ?? null,
  };
  if (!WORKERS_AI_MODEL_IDS.includes(request.modelId)) {
    return blockEgress(env, ctx, beginBase, 'egress_destination_denied', `Workers AI model '${request.modelId}' is not in the egress registry`);
  }
  let payload: ModelTaskPayload;
  try {
    payload = revalidatePayload(request.payload);
  } catch (e) {
    if (e instanceof ProviderError) return blockEgress(env, ctx, beginBase, e.code, e.message);
    throw e;
  }
  if (!(await validatePolicyDecision(env, ctx, 'workers-ai', request.modelId, request.policyDecisionId))) {
    return blockEgress(env, ctx, beginBase, 'egress_policy_denied', 'No fresh approved policy decision for this Workers AI model and organization — the CF-7 policy gate must decide first');
  }
  const ai = env.AI as AiBindingLike | undefined;
  if (!ai) {
    return blockEgress(env, ctx, beginBase, 'no_provider', 'Workers AI binding (AI) is not bound in this environment');
  }
  beginBase.requestBytes = new TextEncoder().encode(serializeModelTaskText(payload)).byteLength;
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const out = await ai.run(request.modelId, {
      messages: [{ role: 'user', content: serializeModelTaskText(payload) }],
      max_tokens: request.maxOutputTokens ?? 512,
    });
    await settleEgress(env, handle, 'completed', { latencyMs: Date.now() - started });
    return out;
  } catch (e) {
    await settleEgress(env, handle, 'failed', { errorCode: 'provider_error', latencyMs: Date.now() - started });
    throw e;
  }
}

// ------------------------------------------------------------ web_push transport
export interface PushSubscriptionRowLike {
  id: string;
  organization_id: string;
  endpoint: string;
}

/**
 * The web_push operation (design §1.5C): the endpoint is loaded from
 * D1 by subscription id + organization — a caller can never supply
 * or substitute an endpoint. The encrypted envelope and the VAPID
 * authorization are prepared by src/push.ts (RFC 8291/8292 crypto
 * stays there); the network exit itself happens only here.
 */
export async function deliverWebPush(
  env: Env,
  ctx: EgressContext,
  request: { subscriptionId: string; organizationId: string; body: Uint8Array; authorization: string },
): Promise<number> {
  const beginBase: BeginEgressInput = {
    egressClass: 'web_push',
    destinationId: 'web-push',
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: request.body.byteLength,
  };
  if (!env.DB) {
    throw new ProviderError('no_provider', 'deliverWebPush requires the D1 binding to load the subscription endpoint');
  }
  const sub = await env.DB
    .prepare('SELECT id, organization_id, endpoint FROM push_subscriptions WHERE id = ? AND organization_id = ?')
    .bind(request.subscriptionId, request.organizationId)
    .first<PushSubscriptionRowLike>();
  if (!sub) {
    return blockEgress(env, ctx, beginBase, 'egress_destination_denied', 'Push subscription not found in this organization — no endpoint was contacted');
  }
  let endpoint: URL;
  try {
    endpoint = new URL(sub.endpoint);
  } catch {
    return blockEgress(env, ctx, beginBase, 'invalid_url', 'Stored push endpoint is not a valid URL');
  }
  beginBase.destinationHost = endpoint.host;
  if (env.ALLOW_PRIVATE_TARGETS !== 'true') {
    try {
      assertPublicUrl(sub.endpoint, env);
    } catch (e) {
      if (e instanceof ProviderError) return blockEgress(env, ctx, beginBase, e.code, e.message);
      throw e;
    }
  } else if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    return blockEgress(env, ctx, beginBase, 'blocked_scheme', `Blocked push endpoint scheme: ${endpoint.protocol}`);
  }
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(endpoint.toString(), {
      method: 'POST',
      headers: {
        authorization: request.authorization,
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: '3600',
        urgency: 'normal',
      },
      body: request.body as BodyInit,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    await res.arrayBuffer().catch(() => undefined);
    await settleEgress(env, handle, 'completed', { httpStatus: res.status, latencyMs: Date.now() - started });
    return res.status;
  } catch (e) {
    await settleEgress(env, handle, 'failed', { errorCode: 'network_error', latencyMs: Date.now() - started });
    throw e;
  }
}
