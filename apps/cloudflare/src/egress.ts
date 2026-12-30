import { appendAudit, newId, nowIso } from './db.js';
import { canonicalJson, sha256Hex } from './util.js';
import { buildZadarmaQuery, zadarmaSignature } from './zadarma.js'
import { resolveZadarmaCredentials } from './vault.js';;
import { assertPublicUrl, ChatProviderError, ProviderError, type Env } from './providers.js';
import { breakerFailure, breakerGate, breakerSuccess, failsafeEnabled } from './failsafe.js';
import { checkFreeQuota, recordFreeQuotaUsage } from './free-quota.js';
import { recordProviderModelUsage } from './api-usage.js';

export { ChatProviderError };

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

export type EgressClass = 'source_read' | 'model_call' | 'web_push' | 'integration_call' | 'provider_api';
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
    case 'vat-whitelist':
      return fixed('vat-whitelist', base(env.VAT_WHITELIST_BASE_URL, 'https://wl-api.mf.gov.pl'));
    case 'legal-templates':
      return fixed('legal-templates', base(env.LEGAL_TEMPLATES_BASE_URL, 'https://legal.axui.pl'));
    case 'saldo-templates':
      return fixed('saldo-templates', base(env.SALDO_TEMPLATES_BASE_URL, 'https://saldo.axui.pl'));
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
  // CF-26 model collective (docs/MODEL_COLLECTIVE.md): the Qwen3
  // foundation and the platform ladder. The Llama 3.1 ids below
  // stay registered as historical entries — no new route selects
  // them (owner verdict 2026-12-15: the Llama line is excluded
  // from the foundation; Llama 4's license grants no EU rights).
  '@cf/qwen/qwen3.8-27b',
  // '@cf/qwen/qwq-32b' REMOVED 2026-12-16 (przyrost potwora): the
  // live catalog search no longer lists it (same fate as
  // Qwen3-30B); the supervisor tier rides the Llama 3.3 70B entry
  // below and the coordinator stays gpt-oss-120b.
  '@cf/openai/gpt-oss-120b',
  '@cf/openai/gpt-oss-20b',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.2-11b-vision-instruct',
  '@cf/meta/llama-guard-3-8b',
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  '@cf/qwen/qwen3-embedding-0.6b',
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
const DEFAULT_USER_AGENT = 'CORE-CF/0.11 (+https://github.com/axelgadomski420/RADAR)';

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

// ------------------------------------------------------------ CF-11 chat models (CORE)
/**
 * CF-11 — the conversational model plane's destinations (CORE, the
 * talking-assistant layer). Same fortress rules as every other
 * class: the caller names a provider id and an exact model from
 * this code registry — never a URL, never headers; the API key is
 * injected by the gateway after the host check; a fresh CF-7 policy
 * decision must be presented and is re-validated before connecting;
 * the audit entry is written BEFORE the connection.
 *
 * Provider facts verified against the providers' public API
 * documentation on 2026-12-15:
 *  - Groq: OpenAI-compatible, POST {base}/openai/v1/chat/completions,
 *    Bearer key (console.groq.com/docs). STT: POST
 *    {base}/openai/v1/audio/transcriptions (multipart), models
 *    whisper-large-v3 / whisper-large-v3-turbo.
 *  - Mistral: POST {base}/v1/chat/completions, Bearer key
 *    (docs.mistral.ai).
 *  - Gemini: OpenAI-compatible, POST
 *    {base}/v1beta/openai/chat/completions with base
 *    https://generativelanguage.googleapis.com, Bearer key from
 *    Google AI Studio. EXCLUDED on 2026-12-15 (free tier may not
 *    serve EEA end users and trains on submitted content), then
 *    RE-ADMITTED the same day on the owner's explicit reversal
 *    ("wepnij Googla w CORE") with those facts on the record: the
 *    free-tier caveats stand in this comment and in the deploy
 *    checklist; the key is the owner's to supply. Catalog rotated
 *    since: gemini-2.5-flash is deprecated, the current free Flash
 *    is gemini-3.8-flash with gemini-2.5-flash-lite still served
 *    (aggregator checks 2026-10/11) — ids re-verified live at
 *    deploy, like NVIDIA's. DEMOTED on 2026-12-22 (0.48.0: no
 *    live answer ever confirmed from CORE, timeouts only) and
 *    RESTORED the same day by the increment 0.49.0-gemini-wizja
 *    after the owner supplied an AI Studio key through the Muse
 *    vault and the key was verified LIVE (models list 200 +
 *    generateContent probe 200 with a Polish answer, connector
 *    custom.google-gemini): the ids below are the ones that key
 *    actually sees — gemini-2.5-flash is the chat/vision primary
 *    again. The owner rotated the Worker's own GEMINI_API_KEY
 *    secret to the same working AI Studio key later that day
 *    (production already reports the provider configured), so
 *    the route lights up when the restoring increment ships;
 *    without any secret it would stand `unconfigured` and the
 *    ladder would walk past it.
 *  - Google Cloud Speech (a SEPARATE contract from Gemini: Google
 *    Cloud terms, customer content is not used for training, free
 *    monthly quotas — TTS 4M Standard / 1M Neural2 characters, STT
 *    60 minutes): STT POST {base}/v1/speech:recognize, TTS POST
 *    {base}/v1/text:synthesize, API key in the `x-goog-api-key`
 *    header. Both speak Polish (pl-PL) — this is CORE's Polish
 *    server voice.
 *  - OpenRouter: OpenAI-compatible, POST {base}/v1/chat/completions
 *    with base https://openrouter.ai/api, Bearer key
 *    (openrouter.ai/docs). OWNER RULE (2026-12-15): free endpoints
 *    ONLY — the registry below carries only `:free` model ids and
 *    callChatCompletion refuses any OpenRouter model id that does
 *    not end in `:free`, so a paid model cannot be reached through
 *    this gateway even by a future config change. The registered
 *    model is Meta's Muse Ember free endpoint; the provider sits
 *    LAST in the CORE chat chain (last resort).
 *  - NVIDIA NIM: OpenAI-compatible, POST {base}/v1/chat/completions
 *    with base https://integrate.api.nvidia.com, Bearer nvapi- key
 *    (build.nvidia.com). Free Developer Program endpoints under
 *    NVIDIA's API Trial Terms: internal testing and evaluation
 *    ONLY, never production; NVIDIA may collect prompts to improve
 *    its models; the free catalog rotates. Registered as a
 *    development-phase provider (owner decision 2026-12-15), to be
 *    disabled or re-licensed before any commercial launch.
 * Operator base-URL overrides (GROQ_BASE_URL / MISTRAL_BASE_URL /
 * OPENROUTER_BASE_URL / NVIDIA_BASE_URL) pin the destination exactly like the source
 * registry's operator bases: the gateway connects only to the
 * override's own origin.
 */
export interface ChatToolCall {
  id: string;
  name: string;
  /** The arguments as a JSON string (the providers' wire shape);
   * callers parse and schema-validate before anything executes. */
  arguments: string;
}

export interface ChatToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** EKONOMIA TOKENÓW — naprawa klasy lekkiej (audyt workflow
   * 2026-12-22, luka L2): TRUE for CORE's own internal tools —
   * read-only, D1-only, no egress, no side effects (today: the
   * account status tool, src/core.ts CORE_INTERNAL_TOOL_STATUS).
   * The marker NEVER travels to a provider (the wire shape below
   * is built field by field); it exists so the token economy can
   * tell "tools that need the primary's judgement" (real external
   * integrations) from "tools any model may call" — an internal
   * tool must not force the main weight class (see
   * hasMainClassTools in src/token-economy.ts). Absent = external. */
  internal?: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** CF-22: an image attached to a USER message (in-app video
   * mode: one camera frame as a data URL). Serialized as an
   * OpenAI-style image_url content part by callChatCompletion —
   * only vision-capable providers ever receive it (the router in
   * src/core-models.ts restricts image turns to them). The frame
   * is transient: it is never persisted by the gateway or the
   * router; only the model's text answer enters the record. */
  imageDataUrl?: string;
  /** CF-12: an assistant message that requested tool calls
   * (model-driven function calling). */
  toolCalls?: ChatToolCall[];
  /** CF-12: a tool-result message answering one tool call. */
  toolCallId?: string;
  /** CF-12: the tool's name on a tool-result message. */
  name?: string;
}

interface ChatDestination {
  providerId: string;
  baseUrl: string;
  credential: 'GROQ_API_KEY' | 'MISTRAL_API_KEY' | 'GEMINI_API_KEY' | 'OPENROUTER_API_KEY' | 'NVIDIA_API_KEY' | 'DASHSCOPE_API_KEY';
  models: readonly string[];
}

export const GROQ_CHAT_MODELS: readonly string[] = [
  // llama-3.3-70b-versatile REMOVED 2026-12-16 (przyrost piramidy):
  // the id left Groq's catalog (404 model_not_found); the chat
  // plane's Groq primary is openai/gpt-oss-120b (below).
  // llama-3.1-8b-instant REMOVED 2026-12-16 (przyrost potwora):
  // verified absent from the live account catalog the same day —
  // a direct probe returned 404 model_not_found; the account's
  // live list (11 models) is the only source of truth.
  'openai/gpt-oss-safeguard-20b',
  // CF-26: the family reserve on Groq's production tier (not a
  // preview) — gpt-oss is the collective's fallback family and its
  // default cross-verifier (docs/MODEL_COLLECTIVE.md §3).
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  // CF-26: the quality rung of the Qwen3 family on Groq. Groq's
  // catalog rotates Qwen variants; an absent id fails honestly
  // at the provider and the ladder moves on.
  'qwen/qwen3.8-27b',
  // 0.72.1: qwen3.8-27b jest też modelem WIZYJNYM Groq dla
  // załączników czatu (VISION_MODELS w src/core-models.ts) —
  // sonda konta z 2026-12-30: 200, input_modalities [text,
  // image]. Wpis scouta z 0.72.0 (llama-4-scout) zdjęty tym
  // samym przyrostem korygującym: sonda tego samego dnia
  // zwróciła 404 model_not_found — katalog free tier rotuje,
  // a rejestr trzyma identyfikatory, które konto naprawdę ma.
];
/** DEMOCJA 0.48.0 (2026-12-22, decyzja właściciela 10:11:
 * „Wywal te niedziałające, skup się na najmocniejszych
 * darmowych i najtańszych"): trasa API Mistrala jest MARTWA
 * billingowo — konto 0 €, każde wywołanie zwraca HTTP 402
 * (billing_no_api_budget_configured), a optymalizator i tak
 * pomijał dostawcę jako billing_unavailable. Lista modeli
 * czatu zostaje PUSTA jako wykonawczy zapis democji, a
 * destynacja czatu jest usunięta (resolveChatDestination
 * zwraca dla 'mistral' null) — wzór democji Qwen z 0.47.0.
 * Wagi Mistral Small 3.1 na Workers AI (inny dostawca, pula
 * neuronów) to osobny wpis rejestru i democji NIE dotyczy. */
export const MISTRAL_CHAT_MODELS: readonly string[] = [];
/** PRZYWRÓCENIE 0.49.0-gemini-wizja (2026-12-22, decyzja
 * właściciela po żywym dowodzie): Gemini był zdemotowany rano
 * tego samego dnia (0.48.0), bo z poziomu CORE nigdy nie
 * potwierdził żywej odpowiedzi (timeouty; status wyłącznie
 * unverified_live). Po południu właściciel podał klucz Google
 * AI Studio przez sejf Muse i klucz ZWERYFIKOWANO NA ŻYWO
 * (konektor custom.google-gemini: GET /v1beta/models = 200,
 * próba generateContent = 200 z odpowiedzią po polsku
 * „Działa."). Lista poniżej to identyfikatory, które ten klucz
 * FAKTYCZNIE widzi w katalogu (odczyt 2026-12-22) — nie
 * agregatory: główny czat/wizja gemini-2.5-flash, lekki
 * gemini-2.5-flash-lite, rezerwa jakości gemini-2.5-pro,
 * aliasy -latest, specjalista obrazu gemini-2.5-flash-image
 * oraz Gemma 4 na tym samym API. Zastrzeżenia bez zmian:
 * darmowy tier Google trenuje na przesyłanych danych
 * (polityka may_train — zapora danych routera obowiązuje)
 * i API nie raportuje tieru klucza, więc ryzyko płatnego
 * Tier 1 po stronie konta Google właściciela zostaje
 * nazwane; hamulcem są kapy strażnika free-quota
 * (src/free-quota.ts, pas gemini). Tryb ciemny jak NVIDIA:
 * bez sekretu GEMINI_API_KEY na Workerze destynacja istnieje,
 * ale bramka zwraca unconfigured i drabina idzie dalej. */
export const GEMINI_CHAT_MODELS: readonly string[] = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash-image',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it',
];
/** Owner rule (2026-12-15): OpenRouter carries FREE endpoints
 * only. Every id here MUST end in `:free` — enforced again in
 * callChatCompletion. */
export const OPENROUTER_CHAT_MODELS: readonly string[] = [
  // Przyrost porządkowy 0.40.0 (2026-12-18): rotacja katalogu
  // :free (skan rejestru 0.39.0) usunęła wszystkie dotychczasowe
  // adresowane trasy, a test dymny po paczce kluczy potwierdził
  // śmierć jedynego adresowanego modelu — meta/muse-ember-1.1:free
  // zwraca HTTP 404 przy działającym kluczu. Poniżej stoją ŻYWE
  // trasy :free ze skanu 0.39.0: Gemma 4 31B (lekki model czatu),
  // GLM-5.3 (główny model czatu) i Nemotron 3 Ultra (kanał
  // zapasowy tych samych wag, co kanał NVIDIA Trial).
  'google/gemma-4-31b-it:free',
  'z-ai/glm-5.3:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  // CF-26: the Qwen3 family's free rungs on OpenRouter (quality
  // 32B and the 235B ceiling) plus the collective's specialists.
  // `:free` endpoints rotate every few weeks — bonus capacity,
  // never the foundation (docs/MODEL_COLLECTIVE.md §4). Ids
  // absent from the current catalog fail honestly at the
  // provider and the ladder moves on.
  'qwen/qwen3-32b:free',
  'qwen/qwen3-235b-a22b:free',
  'deepseek/deepseek-r1:free',
  'z-ai/glm-4.5-air:free',
  'moonshotai/kimi-k2:free',
];
/** NVIDIA NIM hosted free endpoints (build.nvidia.com catalog,
 * verified against the live catalog listing 2026-11-26): the free
 * Developer Program key serves these at integrate.api.nvidia.com
 * under NVIDIA's API Trial Terms — internal testing/evaluation
 * ONLY, no production, prompts may be collected by NVIDIA. The
 * provider therefore sits behind the same public-only policy as
 * every chat provider and is a development-phase capacity boost,
 * not a production channel. Catalog ids rotate; these were the
 * verified free chat ids at registration time. */
export const NVIDIA_CHAT_MODELS: readonly string[] = [
  // The live catalog of the owner's key (33 endpoints, fetched
  // 2026-12-16) is the only source of truth; 'meta/muse-glimmer-30b'
  // was REMOVED 2026-12-16 (przyrost potwora) — it is not in that
  // catalog. Specialist (non-chat) endpoints live in the
  // collective registry with their roles; this list carries the
  // chat-completions-shaped ids only.
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3.5-decision-8b',
  'nvidia/ising-calibration-1.5-31b',
  'qwen/qwen4-35b-a3b',
  'moonshotai/kimi-k3.1-pro',
  'google/gemma-3-12b-it',
  'google/gemma-3-4b-it',
  'minimaxai/minimax-m3.1-flash',
  'z-ai/glm-5.3-flash',
  'stepfun-ai/step-5-preview',
  'poolside/laguna-xs-2.1',
  'thinkingmachines/inkling-2-mini',
  'thinkingmachines/inkling-2-small',
  'bigcode/starcoder2-15b',
  'perplexity-ai/pplx-decider-v1.3',
];
export const GROQ_STT_MODELS: readonly string[] = ['whisper-large-v3-turbo', 'whisper-large-v3'];
/** Alibaba Model Studio / DashScope chat models — EMPTY since
 * the 0.47.0 demotion (2026-12-22). The 2026-12-21 increment
 * registered qwen3.8-max / qwen3.8-flash here on the strength of
 * Alibaba's documented new-account grant (1M tokens per model,
 * Singapore), but the VERIFIED Free Quota read of the owner's
 * console on 2026-12-22 shows no quota row for any Qwen chat
 * model („No data found") — there is no row on which
 * Stop-on-Exhaust could be enabled, so a call could be billed
 * pay-as-you-go from the first token, and the one live turn
 * observed (0.44.0) was refused by Alibaba with HTTP 403
 * anyway. Owner decision 2026-12-22: only verified-free
 * Alibaba models enter CORE. The chat destination below is
 * therefore REMOVED (resolveChatDestination('qwen') === null)
 * and this list stays empty as the executable record of the
 * demotion; the registry's verified Alibaba entries (embedding,
 * Wan image, qwen-audio TTS/realtime, fun-asr) are executive
 * reserve without an egress shape yet. Restoration requires a
 * re-verified Free Quota row with Stop-on-Exhaust ENABLED. */
export const QWEN_CHAT_MODELS: readonly string[] = [];

export function resolveChatDestination(env: Env, providerId: string): ChatDestination | null {
  switch (providerId) {
    case 'groq':
      return {
        providerId,
        baseUrl: base(env.GROQ_BASE_URL, 'https://api.groq.com'),
        credential: 'GROQ_API_KEY',
        models: GROQ_CHAT_MODELS,
      };
    // 'mistral' REMOVED 2026-12-22 (0.48.0): brak destynacji
    // czatu dla trasy wyłączonej decyzją właściciela (martwy
    // billing 402). Switch spada na null, a bramka odrzuca
    // dostawcę uczciwie (egress_destination_denied). Patrz
    // pustą listę MISTRAL_CHAT_MODELS wyżej. 'gemini' wróciło
    // tego samego dnia przyrostem 0.49.0 — destynacja niżej.
    case 'openrouter':
      return {
        providerId,
        baseUrl: base(env.OPENROUTER_BASE_URL, 'https://openrouter.ai/api'),
        credential: 'OPENROUTER_API_KEY',
        models: OPENROUTER_CHAT_MODELS,
      };
    case 'nvidia':
      return {
        providerId,
        baseUrl: base(env.NVIDIA_BASE_URL, 'https://integrate.api.nvidia.com'),
        credential: 'NVIDIA_API_KEY',
        models: NVIDIA_CHAT_MODELS,
      };
    // 'gemini' PRZYWRÓCONE 2026-12-22 (0.49.0-gemini-wizja):
    // destynacja wraca po żywym dowodzie klucza AI Studio
    // właściciela (patrz GEMINI_CHAT_MODELS wyżej). Endpoint
    // zgodności OpenAI Gemini żyje pod /v1beta/openai/ —
    // ścieżkę dokleja callChatCompletion, jak przed democją.
    case 'gemini':
      return {
        providerId,
        baseUrl: base(env.GEMINI_BASE_URL, 'https://generativelanguage.googleapis.com'),
        credential: 'GEMINI_API_KEY',
        models: GEMINI_CHAT_MODELS,
      };
    // 'qwen' REMOVED 2026-12-22 (0.47.0): no DashScope chat
    // destination exists while the Qwen chat models carry no
    // verified Free Quota row — the switch falls through to
    // null and the gateway refuses the provider honestly
    // (egress_destination_denied) instead of calling an
    // unverified-free route. See QWEN_CHAT_MODELS above.
    default:
      return null;
  }
}

function chatTimeoutMs(env: Env): number {
  const n = Number(env.CORE_PROVIDER_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 && n <= 60_000 ? Math.floor(n) : 20_000;
}

export interface ChatCompletionResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
  httpStatus: number;
  /** CF-12: tool calls the model requested (empty when the model
   * answered with plain text). */
  toolCalls?: ChatToolCall[];
}

/**
 * The chat model_call operation (CF-11): a conversation, not a
 * mission payload. The conversation is the user's own session text —
 * it is built by CoreBrainDO from the session's turns and the CORE
 * system prompt template in code (src/core-models.ts); profiles,
 * person facts and organizational memory are never conversation
 * material (the CF-8 rule stands: memory has no channel into a
 * model call — the summary flows the other way, from the session
 * into memory, after the session ends).
 */
export type ChatCompletionRequest = { providerId: string; modelId: string; messages: ChatMessage[]; policyDecisionId?: string; maxOutputTokens?: number; tools?: ChatToolDef[]; credentialName?: string };

interface PreparedChatRequest {
  destination: ChatDestination;
  url: string;
  payload: Record<string, unknown>;
  headers: Record<string, string>;
  quotaApplies: boolean;
  beginBase: BeginEgressInput;
}

/**
 * 0.72.0: wspólny pre-flight operacji czatu — rejestr destynacji,
 * twardy stop strażnika pul, walidacja ładunku (w tym części
 * obrazowych CF-22 i skan identyfikatorów), bramka polityki
 * i wstrzyknięcie poświadczenia. Korzystają z niego obie postacie
 * wywołania: klasyczna (callChatCompletion) i strumieniowa
 * (callChatCompletionStream) — jedna bramka, dwa transporty,
 * nigdy dwie logiki walidacji.
 */
async function prepareChatRequest(env: Env, ctx: EgressContext, request: ChatCompletionRequest): Promise<PreparedChatRequest> {
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: request.providerId,
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: 0,
    policyDecisionId: request.policyDecisionId ?? null,
  };
  const fail = async (code: string, message: string, httpStatus: number | null, failover: boolean): Promise<never> => {
    try {
      await blockEgress(env, ctx, beginBase, code, message);
    } catch (e) {
      if (e instanceof ProviderError) throw new ChatProviderError(e.code, e.message, httpStatus, failover);
      throw e;
    }
    throw new ChatProviderError(code, message, httpStatus, failover);
  };
  const destination = resolveChatDestination(env, request.providerId);
  if (!destination) {
    return fail('egress_destination_denied', `Chat provider '${request.providerId}' is not in the egress registry`, null, false);
  }
  beginBase.destinationHost = hostOf(destination.baseUrl);
  if (!destination.models.includes(request.modelId)) {
    return fail('egress_destination_denied', `Model '${request.modelId}' is not registered for chat provider '${request.providerId}'`, null, false);
  }
  // Owner rule (2026-12-15), enforced independently of the
  // registry: OpenRouter is free-endpoints-only. A model id that
  // does not end in `:free` is refused before any policy or
  // connection work, so no configuration can turn this gateway
  // into a paid OpenRouter channel.
  if (request.providerId === 'openrouter' && !request.modelId.endsWith(':free')) {
    return fail('egress_destination_denied', `OpenRouter model '${request.modelId}' is not a free endpoint (':free'); paid OpenRouter models are refused by owner rule`, null, false);
  }
  // HARD STOP (owner requirement 2026-12-16): the deterministic
  // free-quota guard runs BEFORE any policy or network work. An
  // exhausted provider is cut off until its window resets
  // (quota_free_exhausted) and the chain falls to the next FREE
  // candidate — never to a paid call; a pacing refusal
  // (quota_pacing, the Groq anti-429 spacing) likewise fails over
  // instead of bursting the free tier. Guard failures never mask
  // the call: a broken counter must not take the brain down.
  const quotaApplies = env.DB && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(resolveChatDestination(env, request.providerId)?.baseUrl ?? '');
  if (quotaApplies) {
    const quota = await checkFreeQuota(env.DB, request.providerId, new Date(), request.modelId).catch(() => ({ allowed: true }) as Awaited<ReturnType<typeof checkFreeQuota>>);
    if (!quota.allowed) {
      return fail(
        quota.reason ?? 'quota_free_exhausted',
        quota.reason === 'quota_pacing'
          ? `${request.providerId} pacing: free-tier calls are spaced (anti-429); retry after ${quota.retryAfterMs ?? 0} ms or fail over`
          : `${request.providerId} free quota exhausted — provider cut off until ${quota.blockedUntil ?? 'window reset'} (hard stop; no paid fallback exists)`,
        429,
        true,
      );
    }
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0 || request.messages.some((m) => typeof m?.content !== 'string' || m.content.length > 20_000)) {
    return fail('egress_payload_denied', 'chat messages must be a non-empty list of texts of at most 20000 characters', null, false);
  }
  // CF-22: image parts ride ONLY on user messages, only as JPEG /
  // PNG data URLs, capped well under the provider request limits
  // (a 480px camera frame is ~40-90 KB; the cap is a guard rail,
  // not a target). 0.73.0-ocr: the guard rises to 1 400 000 chars
  // so the health-booklet OCR turn can carry a 1 MB page photo
  // (src/ocr.ts MAX_OCR_IMAGE_BYTES); the chat-attachment cap
  // (500 KB, src/attachments.ts) and the video endpoint cap
  // (700 000 chars, src/index.ts) stay at their own lower limits.
  for (const m of request.messages) {
    if (m.imageDataUrl === undefined) continue;
    if (m.role !== 'user' || typeof m.imageDataUrl !== 'string' || m.imageDataUrl.length > 1_400_000 || !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(m.imageDataUrl)) {
      return fail('egress_payload_denied', 'an image part must be a user-message JPEG/PNG data URL of at most 1400000 characters', null, false);
    }
  }
  // The identifier scan from the CF-8 payload contract applies to
  // conversation text too: credentials and PESEL numbers are refused
  // before any provider sees them.
  for (const m of request.messages) {
    try {
      scanForIdentifiers(m.content, 'chat message');
    } catch (e) {
      if (e instanceof ProviderError) return fail(e.code, e.message, null, false);
      throw e;
    }
  }
  if (!(await validatePolicyDecision(env, ctx, request.providerId, request.modelId, request.policyDecisionId))) {
    return fail('egress_policy_denied', 'No fresh approved policy decision for this chat provider, model and organization — the CF-7 policy gate must decide first', null, true);
  }
  // Multi-account rotation (mechanizm ogólny; historycznie dwa
  // konta Mistrala — po democji Mistrala 0.48.0 żaden aktywny
  // adapter nie nazywa drugiego sekretu): the
  // caller may name the provider's SECOND secret (`<CREDENTIAL>_2`)
  // — and nothing else. The gateway still injects the value itself;
  // callers pass secret NAMES only, exactly like integrations.
  const credentialName = request.credentialName ?? destination.credential;
  if (credentialName !== destination.credential && credentialName !== `${destination.credential}_2`) {
    return fail('egress_destination_denied', `Credential '${credentialName}' is not a registered secret name for chat provider '${request.providerId}'`, null, false);
  }
  const apiKey = (env as unknown as Record<string, string | undefined>)[credentialName];
  if (!apiKey) {
    return fail('unconfigured', `${request.providerId} API key is not configured (${credentialName} secret missing); nothing was called`, null, true);
  }
  const maxTokens = request.maxOutputTokens ?? 512;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const tools = request.tools && request.tools.length > 0 ? request.tools : undefined;
  const url = request.providerId === 'groq' ? `${destination.baseUrl}/openai/v1/chat/completions` : request.providerId === 'gemini' ? `${destination.baseUrl}/v1beta/openai/chat/completions` : `${destination.baseUrl}/v1/chat/completions`;
  const payload: Record<string, unknown> = {
    model: request.modelId,
    messages: request.messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content };
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
        };
      }
      if (m.imageDataUrl) {
        // CF-22 vision: OpenAI-style content parts — kształt,
        // który przyjmują endpointy zgodności OpenAI dostawców
        // wizji (od 0.72.0: Groq i Gemini, od 0.72.1 model
        // Groq to qwen/qwen3.8-27b —
        // VISION_PROVIDERS w src/core-models.ts; router kieruje
        // obrazy wyłącznie do nich).
        return {
          role: m.role,
          content: [
            { type: 'text', text: m.content },
            { type: 'image_url', image_url: { url: m.imageDataUrl } },
          ],
        };
      }
      return { role: m.role, content: m.content };
    }),
    max_tokens: maxTokens,
    ...(tools ? { tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
  };
  headers['authorization'] = `Bearer ${apiKey}`;
  return { destination, url, payload, headers, quotaApplies, beginBase };
}

export async function callChatCompletion(
  env: Env,
  ctx: EgressContext,
  request: ChatCompletionRequest,
): Promise<ChatCompletionResult> {
  const prep = await prepareChatRequest(env, ctx, request);
  const { url, headers, quotaApplies } = prep;
  const body = JSON.stringify(prep.payload);
  prep.beginBase.requestBytes = new TextEncoder().encode(body).byteLength;
  const handle = await beginEgress(env, ctx, prep.beginBase);
  const started = Date.now();
  const timeoutMs = chatTimeoutMs(env);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
    await settleEgress(env, handle, res.ok ? 'completed' : 'failed', {
      httpStatus: res.status,
      responseBytes: bytes,
      errorCode: res.ok ? null : 'http_error',
      latencyMs: Date.now() - started,
    });
    if (!res.ok) {
      // 0.71.0: licznik per model (panel admina) — błąd HTTP
      // dostawcy zapisuje się jako błąd, a 429 dostawcy osobno
      // jako rate_limited z czasem wystąpienia. Blokady własnego
      // strażnika (quota_*) NIE są błędami dostawcy i tu nie
      // trafiają — odchodzą wcześniej ścieżką fail().
      if (quotaApplies) {
        await recordProviderModelUsage(env.DB, {
          provider: request.providerId,
          model: request.modelId,
          outcome: res.status === 429 ? 'rate_limited' : 'error',
        }).catch(() => undefined);
      }
      // NAPRAWA 0.38.0 (pomiar 0.37.0-ekonomia): KAŻDY błąd HTTP
      // dostawcy — także 402 płatniczy i inne 4xx — jest
      // failover=true. Wcześniej failover obejmował tylko 429/5xx,
      // więc 402 z primary (Mistral z kontem 0 €) kończył turę
      // czatu błędem 502 zamiast przejść w TEJ SAMEJ turze na
      // kolejną skonfigurowaną trasę (podłoga Workers AI). Błąd
      // HTTP dostawcy mówi o STANIE DOSTAWCY (billing, odmowa,
      // limit), nie o naszym żądaniu — inne trasy mają własne
      // konta i limity, więc drabina idzie dalej; dopiero
      // wyczerpanie całej drabiny kończy turę (szczeble
      // cache/rules w runChatTurn). Błędy LOKALNE bramki
      // (destination/payload/policy denied) zostają bez zmian —
      // one nazywają naszą konfigurację, nie dostawcę.
      throw new ChatProviderError('http_error', `${request.providerId} returned HTTP ${res.status}`, res.status, true);
    }
    let json: {
      choices?: { message?: { content?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      if (quotaApplies) {
        await recordProviderModelUsage(env.DB, { provider: request.providerId, model: request.modelId, outcome: 'error' }).catch(() => undefined);
      }
      throw new ChatProviderError('bad_json', `${request.providerId} response is not JSON`, res.status, true);
    }
    const outText = json.choices?.[0]?.message?.content ?? '';
    // HARD STOP bookkeeping: the completed call consumes free
    // quota (and stamps the pacing clock). Best-effort by design —
    // a counter write failure must not fail a served answer.
    if (quotaApplies) {
      await recordFreeQuotaUsage(env.DB, request.providerId, json.usage?.prompt_tokens ?? 0, new Date(), request.modelId).catch(() => undefined);
      // 0.71.0: ten sam fakt do licznika per model (panel
      // admina) — z tokenami wyjścia, których licznik strażnika
      // nie zbiera.
      await recordProviderModelUsage(env.DB, {
        provider: request.providerId,
        model: request.modelId,
        tokensIn: json.usage?.prompt_tokens ?? 0,
        tokensOut: json.usage?.completion_tokens ?? 0,
        outcome: 'ok',
      }).catch(() => undefined);
    }
    // CF-12: normalize the providers' tool-call shapes into one.
    const toolCalls: ChatToolCall[] = [];
    for (const [i, call] of (json.choices?.[0]?.message?.tool_calls ?? []).entries()) {
      if (call.function?.name) {
        toolCalls.push({ id: call.id ?? `call_${i}`, name: call.function.name, arguments: call.function.arguments ?? '{}' });
      }
    }
    return {
      text: outText,
      usage: {
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      },
      httpStatus: res.status,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  } catch (e) {
    if (e instanceof ChatProviderError) throw e; // settled above where applicable
    // 0.71.0: timeout / błąd sieci to błąd dostawcy w liczniku
    // per model (bez statusu HTTP — nie jest to 429).
    if (quotaApplies) {
      await recordProviderModelUsage(env.DB, { provider: request.providerId, model: request.modelId, outcome: 'error' }).catch(() => undefined);
    }
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const code = isTimeout ? 'timeout' : e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    throw new ChatProviderError(code, isTimeout ? `${request.providerId} timed out after ${timeoutMs} ms` : `${request.providerId} request failed: ${e instanceof Error ? e.message : String(e)}`, null, true);
  }
}

/**
 * 0.72.0-multimodalny-czat: strumieniowa postać operacji czatu —
 * ten sam pre-flight co callChatCompletion (prepareChatRequest:
 * rejestr, twardy stop pul, polityka, poświadczenie), ale
 * odpowiedź dostawcy płynie jako SSE (stream: true), a każdy
 * fragment tekstu trafia od razu do `onDelta` (czat pokazuje
 * odpowiedź W TRAKCIE generowania). Wynik końcowy ma ten sam
 * kształt co postać klasyczna — tekst, usage i wywołania
 * narzędzi są akumulowane z delt, więc księgowość (pule,
 * licznik per model, audyt egress) jest identyczna. Awaria
 * w połowie strumienia to zwykły błąd failover bramki: router
 * decyduje, co dalej (i czyści częściowy tekst po stronie
 * klienta zdarzeniem reset). Gemini nie dostaje stream_options
 * (jego endpoint zgodności OpenAI raportuje usage w deltach
 * albo wcale — wtedy liczymy usage z tekstu jak podłoga
 * Workers AI); pozostali dostawcy OpenAI-compatible dostają
 * include_usage.
 */
export async function callChatCompletionStream(
  env: Env,
  ctx: EgressContext,
  request: ChatCompletionRequest & { onDelta: (delta: string) => void | Promise<void> },
): Promise<ChatCompletionResult> {
  const prep = await prepareChatRequest(env, ctx, request);
  const { url, headers, quotaApplies } = prep;
  const payload: Record<string, unknown> = {
    ...prep.payload,
    stream: true,
    ...(request.providerId !== 'gemini' ? { stream_options: { include_usage: true } } : {}),
  };
  const body = JSON.stringify(payload);
  prep.beginBase.requestBytes = new TextEncoder().encode(body).byteLength;
  const handle = await beginEgress(env, ctx, prep.beginBase);
  const started = Date.now();
  const idleMs = chatTimeoutMs(env);
  const ctrl = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ctrl.abort(), idleMs);
  };
  try {
    armIdle();
    const res = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: ctrl.signal });
    if (!res.ok) {
      const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
      void text;
      await settleEgress(env, handle, 'failed', { httpStatus: res.status, responseBytes: bytes, errorCode: 'http_error', latencyMs: Date.now() - started });
      if (quotaApplies) {
        await recordProviderModelUsage(env.DB, {
          provider: request.providerId,
          model: request.modelId,
          outcome: res.status === 429 ? 'rate_limited' : 'error',
        }).catch(() => undefined);
      }
      // Jak postać klasyczna (naprawa 0.38.0): każdy błąd HTTP
      // dostawcy jest failover — drabina idzie dalej.
      throw new ChatProviderError('http_error', `${request.providerId} returned HTTP ${res.status}`, res.status, true);
    }
    if (!res.body) {
      throw new ChatProviderError('network_error', `${request.providerId} returned no stream body`, res.status, true);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let responseBytes = 0;
    let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
    const toolAcc = new Map<number, { id?: string; name?: string; args: string }>();
    const handleData = async (data: string): Promise<void> => {
      if (data === '[DONE]') return;
      let json: {
        choices?: { delta?: { content?: string; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      try {
        json = JSON.parse(data) as typeof json;
      } catch {
        return; // linia keep-alive / częściowy JSON między chunkami — pomijamy
      }
      if (json.usage) usage = json.usage;
      const delta = json.choices?.[0]?.delta;
      if (delta?.content) {
        text += delta.content;
        if (text.length > 2_000_000) throw new ChatProviderError('provider_error', `${request.providerId} stream exceeded the 2M character safety cap`, res.status, true);
        await request.onDelta(delta.content);
      }
      for (const tc of delta?.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const acc = toolAcc.get(idx) ?? { args: '' };
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name = tc.function.name;
        if (tc.function?.arguments) acc.args += tc.function.arguments;
        toolAcc.set(idx, acc);
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armIdle();
      responseBytes += value?.byteLength ?? 0;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.startsWith('data:')) await handleData(line.slice(5).trim());
        nl = buffer.indexOf('\n');
      }
      if (Date.now() - started > 300_000) {
        throw new ChatProviderError('timeout', `${request.providerId} stream exceeded the 300 s hard cap`, null, true);
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith('data:')) await handleData(tail.slice(5).trim());
    await settleEgress(env, handle, 'completed', { httpStatus: res.status, responseBytes, errorCode: null, latencyMs: Date.now() - started });
    const inputTokens = usage?.prompt_tokens ?? Math.max(1, Math.ceil(request.messages.reduce((s, m) => s + m.content.length, 0) / 4));
    const outputTokens = usage?.completion_tokens ?? Math.max(1, Math.ceil(text.length / 4));
    if (quotaApplies) {
      await recordFreeQuotaUsage(env.DB, request.providerId, inputTokens, new Date(), request.modelId).catch(() => undefined);
      await recordProviderModelUsage(env.DB, {
        provider: request.providerId,
        model: request.modelId,
        tokensIn: inputTokens,
        tokensOut: outputTokens,
        outcome: 'ok',
      }).catch(() => undefined);
    }
    const toolCalls: ChatToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, acc]) => acc.name)
      .map(([idx, acc]) => ({ id: acc.id ?? `call_${idx}`, name: acc.name!, arguments: acc.args || '{}' }));
    return {
      text,
      usage: { inputTokens, outputTokens },
      httpStatus: res.status,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  } catch (e) {
    if (e instanceof ChatProviderError) throw e;
    if (quotaApplies) {
      await recordProviderModelUsage(env.DB, { provider: request.providerId, model: request.modelId, outcome: 'error' }).catch(() => undefined);
    }
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const code = isTimeout ? 'timeout' : e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started }).catch(() => undefined);
    throw new ChatProviderError(code, isTimeout ? `${request.providerId} stream idle for ${idleMs} ms` : `${request.providerId} stream failed: ${e instanceof Error ? e.message : String(e)}`, null, true);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
}

/**
 * Server-side speech-to-text (CF-11 VoiceProvider): Groq's Whisper
 * endpoint, verified in Groq's public Speech-to-Text documentation
 * (POST {base}/openai/v1/audio/transcriptions, multipart form with
 * `file` and `model`). The audio bytes are the caller's own session
 * material; the gateway builds the multipart body itself, injects
 * the key after the host check and audits before connecting, like
 * every other operation.
 */
export async function transcribeAudio(
  env: Env,
  ctx: EgressContext,
  request: { audio: Uint8Array; filename: string; contentType: string; modelId: string; language?: string },
): Promise<{ text: string }> {
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: 'groq-stt',
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: request.audio.byteLength,
  };
  const fail = async (code: string, message: string): Promise<never> => {
    try {
      await blockEgress(env, ctx, beginBase, code, message);
    } catch (e) {
      if (e instanceof ProviderError) throw new ChatProviderError(e.code, e.message, null, true);
      throw e;
    }
    throw new ChatProviderError(code, message, null, true);
  };
  const destination = resolveChatDestination(env, 'groq');
  if (!destination) return fail('egress_destination_denied', 'groq destination is not registered');
  beginBase.destinationHost = hostOf(destination.baseUrl);
  if (!GROQ_STT_MODELS.includes(request.modelId)) {
    return fail('egress_destination_denied', `STT model '${request.modelId}' is not registered for groq`);
  }
  if (request.audio.byteLength === 0 || request.audio.byteLength > 25_000_000) {
    return fail('egress_payload_denied', 'audio must be between 1 byte and 25 MB (the provider documented file limit)');
  }
  const apiKey = env.GROQ_API_KEY;
  if (!apiKey) {
    return fail('unconfigured', 'Groq API key is not configured (GROQ_API_KEY secret missing); speech-to-text is unavailable');
  }
  const form = new FormData();
  form.append('file', new Blob([request.audio.slice().buffer as ArrayBuffer], { type: request.contentType }), request.filename);
  form.append('model', request.modelId);
  form.append('response_format', 'json');
  if (request.language) form.append('language', request.language);
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(`${destination.baseUrl}/openai/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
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
    if (!res.ok) throw new ChatProviderError('http_error', `groq STT returned HTTP ${res.status}`, res.status, res.status === 429 || res.status >= 500);
    const json = JSON.parse(text) as { text?: string };
    return { text: json.text ?? '' };
  } catch (e) {
    if (e instanceof ChatProviderError) throw e;
    await settleEgress(env, handle, 'failed', { errorCode: 'network_error', latencyMs: Date.now() - started });
    throw new ChatProviderError('network_error', `groq STT request failed: ${e instanceof Error ? e.message : String(e)}`, null, true);
  }
}

// ------------------------------------------------------------ NVIDIA speech (owner increment 2026-12-15)
/**
 * NVIDIA hosted speech (build.nvidia.com / NVCF), verified against
 * NVIDIA's public Speech NIM documentation and the models' API
 * pages on 2026-12-15:
 *  - ASR: Parakeet TDT 0.6b (25 European locales) — POST
 *    https://{function-id}.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions,
 *    multipart form (`file`, `language`), Bearer nvapi key.
 *  - TTS: Magpie TTS Multilingual — POST
 *    https://{function-id}.invocation.api.nvcf.nvidia.com/v1/audio/synthesize,
 *    multipart form (`text`, `language`, optional `voice`), returns
 *    a complete WAV file; documented cap 2,000 characters of text.
 * Function ids are code constants (they rotate on NVIDIA's side;
 * the operator overrides NVIDIA_STT_FUNCTION_ID /
 * NVIDIA_TTS_FUNCTION_ID or the *_BASE_URL pair repoint without a
 * code change). The same NVIDIA_API_KEY as the chat provider is
 * used — and the same TRIAL TERMS apply: testing/evaluation only,
 * never production (see NVIDIA_CHAT_MODELS).
 */
export const NVIDIA_STT_MODEL = 'parakeet-tdt-0.6b';
export const NVIDIA_TTS_MODEL = 'magpie-tts-multilingual';
export const NVIDIA_STT_FUNCTION_ID = '2b940e91-a70e-4483-a958-d50408b96589';
export const NVIDIA_TTS_FUNCTION_ID = '877104f7-e885-42b9-8de8-f6e4c6303969';
/** Default per-request cap (Magpie). Chatterbox TTS Multilingual —
 * the NVIDIA-hosted model that DOES speak Polish (pl-PL) — caps at
 * 500; the operator selects that function via
 * NVIDIA_TTS_FUNCTION_ID and lowers the cap via NVIDIA_TTS_MAX_CHARS.
 * Chatterbox's hosted access is documented as gRPC-only, so its
 * HTTP invocation URL is unverified until the deploy live check. */
export const NVIDIA_TTS_MAX_CHARS = 2_000;
const MAX_SPEECH_RESPONSE_BYTES = 10_000_000;

function nvidiaSpeechBase(env: Env, kind: 'stt' | 'tts'): string {
  const override = kind === 'stt' ? env.NVIDIA_STT_BASE_URL : env.NVIDIA_TTS_BASE_URL;
  if (override) return base(override, '');
  const fnId = kind === 'stt' ? (env.NVIDIA_STT_FUNCTION_ID ?? NVIDIA_STT_FUNCTION_ID) : (env.NVIDIA_TTS_FUNCTION_ID ?? NVIDIA_TTS_FUNCTION_ID);
  return `https://${fnId}.invocation.api.nvcf.nvidia.com`;
}

async function readBinaryCapped(res: Response, maxBytes: number): Promise<{ data: Uint8Array; bytes: number }> {
  if (!res.body) return { data: new Uint8Array(0), bytes: 0 };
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
  const data = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.byteLength;
  }
  return { data, bytes: total };
}

export async function transcribeAudioNvidia(
  env: Env,
  ctx: EgressContext,
  request: { audio: Uint8Array; filename: string; contentType: string; language?: string },
): Promise<{ text: string }> {
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: 'nvidia-stt',
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: request.audio.byteLength,
  };
  const fail = async (code: string, message: string): Promise<never> => {
    try {
      await blockEgress(env, ctx, beginBase, code, message);
    } catch (e) {
      if (e instanceof ProviderError) throw new ChatProviderError(e.code, e.message, null, true);
      throw e;
    }
    throw new ChatProviderError(code, message, null, true);
  };
  const destinationBase = nvidiaSpeechBase(env, 'stt');
  beginBase.destinationHost = hostOf(destinationBase);
  if (request.audio.byteLength === 0 || request.audio.byteLength > 25_000_000) {
    return fail('egress_payload_denied', 'audio must be between 1 byte and 25 MB');
  }
  const apiKey = env.NVIDIA_API_KEY;
  if (!apiKey) {
    return fail('unconfigured', 'NVIDIA API key is not configured (NVIDIA_API_KEY secret missing); NVIDIA speech-to-text is unavailable');
  }
  const form = new FormData();
  form.append('file', new Blob([request.audio.slice().buffer as ArrayBuffer], { type: request.contentType }), request.filename);
  form.append('language', request.language ?? 'pl-PL');
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(`${destinationBase}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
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
    if (!res.ok) throw new ChatProviderError('http_error', `nvidia STT returned HTTP ${res.status}`, res.status, res.status === 429 || res.status >= 500);
    const json = JSON.parse(text) as { text?: string };
    return { text: json.text ?? '' };
  } catch (e) {
    if (e instanceof ChatProviderError) throw e;
    await settleEgress(env, handle, 'failed', { errorCode: 'network_error', latencyMs: Date.now() - started });
    throw new ChatProviderError('network_error', `nvidia STT request failed: ${e instanceof Error ? e.message : String(e)}`, null, true);
  }
}

export async function synthesizeSpeechNvidia(
  env: Env,
  ctx: EgressContext,
  request: { text: string; language?: string; voice?: string },
): Promise<{ audio: Uint8Array; contentType: string }> {
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: 'nvidia-tts',
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: request.text.length,
  };
  const fail = async (code: string, message: string): Promise<never> => {
    try {
      await blockEgress(env, ctx, beginBase, code, message);
    } catch (e) {
      if (e instanceof ProviderError) throw new ChatProviderError(e.code, e.message, null, true);
      throw e;
    }
    throw new ChatProviderError(code, message, null, true);
  };
  const destinationBase = nvidiaSpeechBase(env, 'tts');
  beginBase.destinationHost = hostOf(destinationBase);
  const ttsCap = (() => {
    const parsed = Number(env.NVIDIA_TTS_MAX_CHARS);
    return Number.isFinite(parsed) && parsed >= 50 && parsed <= NVIDIA_TTS_MAX_CHARS ? Math.floor(parsed) : NVIDIA_TTS_MAX_CHARS;
  })();
  if (request.text.trim().length === 0 || request.text.length > ttsCap) {
    return fail('egress_payload_denied', `text must be 1..${ttsCap} characters (the selected TTS function's per-request cap)`);
  }
  const apiKey = env.NVIDIA_API_KEY;
  if (!apiKey) {
    return fail('unconfigured', 'NVIDIA API key is not configured (NVIDIA_API_KEY secret missing); server-side text-to-speech is unavailable');
  }
  const form = new FormData();
  form.append('text', request.text);
  form.append('language', request.language ?? env.NVIDIA_TTS_LANGUAGE ?? 'pl-PL');
  const voice = request.voice ?? env.NVIDIA_TTS_VOICE;
  if (voice) form.append('voice', voice);
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(`${destinationBase}/v1/audio/synthesize`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const { data, bytes } = await readBinaryCapped(res, MAX_SPEECH_RESPONSE_BYTES);
    await settleEgress(env, handle, res.ok ? 'completed' : 'failed', {
      httpStatus: res.status,
      responseBytes: bytes,
      errorCode: res.ok ? null : 'http_error',
      latencyMs: Date.now() - started,
    });
    if (!res.ok) throw new ChatProviderError('http_error', `nvidia TTS returned HTTP ${res.status}`, res.status, res.status === 429 || res.status >= 500);
    return { audio: data, contentType: res.headers.get('content-type') ?? 'audio/wav' };
  } catch (e) {
    if (e instanceof ChatProviderError) throw e;
    await settleEgress(env, handle, 'failed', { errorCode: 'network_error', latencyMs: Date.now() - started });
    throw new ChatProviderError('network_error', `nvidia TTS request failed: ${e instanceof Error ? e.message : String(e)}`, null, true);
  }
}

// ------------------------------------------------------------ Google Cloud speech (owner increment 2026-12-15)
/**
 * Google Cloud Speech-to-Text / Text-to-Speech — the Polish
 * server voice. Separate contract from Gemini (Google Cloud
 * terms: customer content is not used to train models; free
 * monthly quotas — STT 60 minutes, TTS 4M Standard / 1M Neural2
 * characters). REST shapes from Google's public API references:
 *  - STT: POST {base}/v1/speech:recognize, JSON
 *    {config:{encoding, languageCode}, audio:{content: base64}},
 *    synchronous recognition (inline audio, ~1 minute / 10 MB).
 *  - TTS: POST {base}/v1/text:synthesize, JSON
 *    {input:{text}, voice:{languageCode, name?},
 *    audioConfig:{audioEncoding:'MP3'}} → {audioContent: base64};
 *    the documented per-request cap is 5,000 BYTES of text.
 * The API key travels in the `x-goog-api-key` header — never in
 * the URL. pl-PL is a first-class language of both APIs.
 */
export const GOOGLE_STT_MODEL = 'google-cloud-speech-recognize';
export const GOOGLE_TTS_MODEL = 'google-cloud-tts';
const GOOGLE_STT_MAX_BYTES = 10_000_000;
const GOOGLE_TTS_MAX_TEXT_BYTES = 4_500;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function googleSttEncoding(contentType: string): string {
  if (contentType.includes('ogg')) return 'OGG_OPUS';
  if (contentType.includes('wav')) return 'LINEAR16';
  if (contentType.includes('flac')) return 'FLAC';
  if (contentType.includes('mp3') || contentType.includes('mpeg')) return 'MP3';
  return 'WEBM_OPUS';
}

export async function transcribeAudioGoogle(
  env: Env,
  ctx: EgressContext,
  request: { audio: Uint8Array; filename: string; contentType: string; language?: string },
): Promise<{ text: string }> {
  const destinationBase = base(env.GOOGLE_STT_BASE_URL, 'https://speech.googleapis.com');
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: 'google-stt',
    destinationHost: hostOf(destinationBase),
    method: 'POST',
    requestBytes: request.audio.byteLength,
  };
  const fail = async (code: string, message: string): Promise<never> => {
    try {
      await blockEgress(env, ctx, beginBase, code, message);
    } catch (e) {
      if (e instanceof ProviderError) throw new ChatProviderError(e.code, e.message, null, true);
      throw e;
    }
    throw new ChatProviderError(code, message, null, true);
  };
  if (request.audio.byteLength === 0 || request.audio.byteLength > GOOGLE_STT_MAX_BYTES) {
    return fail('egress_payload_denied', 'audio must be between 1 byte and 10 MB for synchronous Google recognition');
  }
  const apiKey = env.GOOGLE_CLOUD_API_KEY;
  if (!apiKey) {
    return fail('unconfigured', 'Google Cloud API key is not configured (GOOGLE_CLOUD_API_KEY secret missing); Google speech-to-text is unavailable');
  }
  const body = JSON.stringify({
    config: {
      encoding: googleSttEncoding(request.contentType),
      languageCode: request.language ?? 'pl-PL',
      enableAutomaticPunctuation: true,
    },
    audio: { content: bytesToBase64(request.audio) },
  });
  beginBase.requestBytes = body.length;
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(`${destinationBase}/v1/speech:recognize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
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
    if (!res.ok) throw new ChatProviderError('http_error', `google STT returned HTTP ${res.status}`, res.status, res.status === 429 || res.status >= 500);
    const json = JSON.parse(text) as { results?: { alternatives?: { transcript?: string }[] }[] };
    const transcript = (json.results ?? [])
      .map((r) => r.alternatives?.[0]?.transcript ?? '')
      .filter((t) => t.length > 0)
      .join(' ');
    return { text: transcript };
  } catch (e) {
    if (e instanceof ChatProviderError) throw e;
    await settleEgress(env, handle, 'failed', { errorCode: 'network_error', latencyMs: Date.now() - started });
    throw new ChatProviderError('network_error', `google STT request failed: ${e instanceof Error ? e.message : String(e)}`, null, true);
  }
}

// ------------------------------------------------------------ Google TTS voice configuration (owner decision 2026-12-18)
/**
 * Chirp 3: HD is the ecosystem's server voice generation (research:
 * ~/workspace/proactivity/TTS-GLOSY-KLONOWANIE-research-2026-12-18.md):
 * conversational Polish voices on the SAME API key and the SAME
 * text:synthesize endpoint as Wavenet — no new provider, no new
 * key. Ecosystem roles (ECOSYSTEM_IDENTITY.md §8): CORE speaks
 * MALE — pl-PL-Chirp3-HD-Charon; HALO, the female secretary,
 * speaks FEMALE — pl-PL-Chirp3-HD-Kore — requested through the
 * `halo` persona (HALO never holds a Google key; it synthesizes
 * through CORE, like everything else). Wavenet stays as the
 * AUTOMATIC fallback: when a Chirp 3: HD voice is refused or
 * unavailable, the same request is retried ONCE with the matching
 * Wavenet voice (male line G, female line F) before the failure
 * is allowed to surface.
 *
 * Streaming, honestly: Chirp 3: HD's low-latency streaming exists
 * only on Google's bidirectional gRPC StreamingSynthesize API.
 * The REST text:synthesize endpoint used here returns the whole
 * MP3 in one response, so this adapter does NOT stream — the
 * typed mode ("Piszesz — system mówi") works on short phrases,
 * where the full-response latency is the measured budget, and
 * the repair phrases are pre-synthesized at conversation start.
 */
export const GOOGLE_TTS_VOICE_CORE = 'pl-PL-Chirp3-HD-Charon';
export const GOOGLE_TTS_VOICE_HALO = 'pl-PL-Chirp3-HD-Kore';
const GOOGLE_TTS_WAVENET_FALLBACKS: Record<string, string> = {
  // Polish Chirp 3: HD voices (Google voice list, verified in the
  // 2026-12-18 research): female → Wavenet F, male → Wavenet G.
  'pl-PL-Chirp3-HD-Kore': 'pl-PL-Wavenet-F',
  'pl-PL-Chirp3-HD-Aoede': 'pl-PL-Wavenet-F',
  'pl-PL-Chirp3-HD-Leda': 'pl-PL-Wavenet-F',
  'pl-PL-Chirp3-HD-Zephyr': 'pl-PL-Wavenet-F',
  'pl-PL-Chirp3-HD-Despina': 'pl-PL-Wavenet-F',
  'pl-PL-Chirp3-HD-Erinome': 'pl-PL-Wavenet-F',
  'pl-PL-Chirp3-HD-Charon': 'pl-PL-Wavenet-G',
  'pl-PL-Chirp3-HD-Fenrir': 'pl-PL-Wavenet-G',
  'pl-PL-Chirp3-HD-Puck': 'pl-PL-Wavenet-G',
  'pl-PL-Chirp3-HD-Orus': 'pl-PL-Wavenet-G',
  'pl-PL-Chirp3-HD-Algenib': 'pl-PL-Wavenet-G',
  'pl-PL-Chirp3-HD-Enceladus': 'pl-PL-Wavenet-G',
};

export type GoogleTtsPersona = 'core' | 'halo';

/** Ordered voices for one synthesis request: the resolved primary
 * voice, then its Wavenet fallback when the primary is a Chirp
 * 3: HD voice. Resolution order: explicit per-request voice →
 * persona env override (GOOGLE_TTS_VOICE_HALO for the halo
 * persona) → GOOGLE_TTS_VOICE → the ecosystem default for the
 * persona. */
export function resolveGoogleTtsVoices(
  env: Env,
  request: { voice?: string; persona?: GoogleTtsPersona },
): string[] {
  let primary: string;
  if (request.voice) primary = request.voice;
  else if (request.persona === 'halo') primary = env.GOOGLE_TTS_VOICE_HALO ?? GOOGLE_TTS_VOICE_HALO;
  else primary = env.GOOGLE_TTS_VOICE ?? GOOGLE_TTS_VOICE_CORE;
  const fallback = GOOGLE_TTS_WAVENET_FALLBACKS[primary];
  return fallback && fallback !== primary ? [primary, fallback] : [primary];
}

export async function synthesizeSpeechGoogle(
  env: Env,
  ctx: EgressContext,
  request: { text: string; language?: string; voice?: string; persona?: GoogleTtsPersona; ssml?: string },
): Promise<{ audio: Uint8Array; contentType: string; voice: string }> {
  const destinationBase = base(env.GOOGLE_TTS_BASE_URL, 'https://texttospeech.googleapis.com');
  const beginBase: BeginEgressInput = {
    egressClass: 'model_call',
    destinationId: 'google-tts',
    destinationHost: hostOf(destinationBase),
    method: 'POST',
    requestBytes: request.text.length,
  };
  const fail = async (code: string, message: string): Promise<never> => {
    try {
      await blockEgress(env, ctx, beginBase, code, message);
    } catch (e) {
      if (e instanceof ProviderError) throw new ChatProviderError(e.code, e.message, null, true);
      throw e;
    }
    throw new ChatProviderError(code, message, null, true);
  };
  const payloadText = request.ssml ?? request.text;
  if (payloadText.trim().length === 0 || new TextEncoder().encode(payloadText).byteLength > GOOGLE_TTS_MAX_TEXT_BYTES) {
    return fail('egress_payload_denied', `text must be 1..${GOOGLE_TTS_MAX_TEXT_BYTES} UTF-8 bytes (Google's documented per-request cap is 5,000 bytes)`);
  }
  const apiKey = env.GOOGLE_CLOUD_API_KEY;
  if (!apiKey) {
    return fail('unconfigured', 'Google Cloud API key is not configured (GOOGLE_CLOUD_API_KEY secret missing); Google text-to-speech is unavailable');
  }
  const voices = resolveGoogleTtsVoices(env, request);
  let lastError: unknown = null;
  for (const voiceName of voices) {
    try {
      const audio = await synthesizeSpeechGoogleOnce(env, ctx, {
        destinationBase,
        beginBase,
        apiKey,
        text: request.text,
        ...(request.ssml ? { ssml: request.ssml } : {}),
        language: request.language ?? env.GOOGLE_TTS_LANGUAGE ?? 'pl-PL',
        voiceName,
      });
      return { audio, contentType: 'audio/mpeg', voice: voiceName };
    } catch (e) {
      lastError = e;
      // A payload refusal is not a voice problem — retrying with
      // another voice cannot help, so it surfaces immediately.
      if (e instanceof ChatProviderError && e.code === 'egress_payload_denied') throw e;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new ChatProviderError('provider_error', 'google TTS failed on every configured voice', null, true);
}

/** One text:synthesize attempt with one voice. Every attempt is
 * its own egress-audited call, so a Wavenet fallback shows up in
 * the audit trail as a second, separate request. */
async function synthesizeSpeechGoogleOnce(
  env: Env,
  ctx: EgressContext,
  attempt: {
    destinationBase: string;
    beginBase: BeginEgressInput;
    apiKey: string;
    text: string;
    /** Warstwa C (tryb pisany): SSML z pauzami — Chirp 3: HD
     * przyjmuje <break>/<prosody> wyłącznie w syntezie
     * synchronicznej, a tryb pisany syntetyzuje całe krótkie
     * wypowiedzi, więc to wystarcza. Gdy pole jest obecne,
     * jedzie jako input.ssml zamiast input.text. */
    ssml?: string;
    language: string;
    voiceName: string;
  },
): Promise<Uint8Array> {
  const body = JSON.stringify({
    input: attempt.ssml ? { ssml: attempt.ssml } : { text: attempt.text },
    voice: {
      languageCode: attempt.language,
      name: attempt.voiceName,
    },
    audioConfig: { audioEncoding: 'MP3' },
  });
  const handle = await beginEgress(env, ctx, { ...attempt.beginBase, requestBytes: body.length });
  const started = Date.now();
  try {
    const res = await fetch(`${attempt.destinationBase}/v1/text:synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': attempt.apiKey },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_SPEECH_RESPONSE_BYTES);
    await settleEgress(env, handle, res.ok ? 'completed' : 'failed', {
      httpStatus: res.status,
      responseBytes: bytes,
      errorCode: res.ok ? null : 'http_error',
      latencyMs: Date.now() - started,
    });
    if (!res.ok) throw new ChatProviderError('http_error', `google TTS returned HTTP ${res.status}`, res.status, res.status === 429 || res.status >= 500);
    const json = JSON.parse(text) as { audioContent?: string };
    if (!json.audioContent) throw new ChatProviderError('provider_error', 'google TTS returned no audioContent', res.status, true);
    return base64ToBytes(json.audioContent);
  } catch (e) {
    if (e instanceof ChatProviderError) throw e;
    await settleEgress(env, handle, 'failed', { errorCode: 'network_error', latencyMs: Date.now() - started });
    throw new ChatProviderError('network_error', `google TTS request failed: ${e instanceof Error ? e.message : String(e)}`, null, true);
  }
}

// ------------------------------------------------------------ CF-11 integration_call
export interface IntegrationRowLike {
  id: string;
  organization_id: string;
  tool_name: string;
  endpoint_url: string;
  method: string;
  auth_secret_name: string | null;
  timeout_ms: number;
  status: string;
}

export interface IntegrationCallResult {
  httpStatus: number;
  text: string;
  latencyMs: number;
}

/**
 * The integration_call operation (CF-11) — the fortress's fourth
 * class, and the only one whose destinations are data rather than
 * code. That is safe here for exactly one reason: the row is loaded
 * from D1 by id + organization, and rows are created only by the
 * organization owner's own API keys (the registry IS the owner's
 * decision, recorded and auditable). The caller passes an
 * integration id — never a URL, never headers. Rules:
 *  - the integration must exist in the caller's organization and be
 *    active; the HTTP method is the registered one;
 *  - the endpoint passes the same SSRF guard as every dynamic
 *    target (https, no private/metadata addresses; the local-test
 *    override ALLOW_PRIVATE_TARGETS works exactly as elsewhere);
 *  - auth is the VALUE of the Worker secret whose NAME is
 *    registered — the value exists only in this function, injected
 *    after the URL check, as `Authorization: Bearer`;
 *  - the audit entry is written before connecting (fail closed);
 *  - no redirects are followed (a redirect would leave the
 *    registered endpoint); the response is capped.
 */
export async function callIntegration(
  env: Env,
  ctx: EgressContext,
  request: { integrationId: string; organizationId: string; params: Record<string, unknown> },
): Promise<IntegrationCallResult> {
  const beginBase: BeginEgressInput = {
    egressClass: 'integration_call',
    destinationId: request.integrationId,
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: 0,
  };
  const fail = async (code: string, message: string): Promise<never> => blockEgress(env, ctx, beginBase, code, message);
  if (!env.DB) {
    throw new ProviderError('no_provider', 'callIntegration requires the D1 binding to load the registered endpoint');
  }
  const row = await env.DB
    .prepare(
      'SELECT id, organization_id, tool_name, endpoint_url, method, auth_secret_name, timeout_ms, status FROM core_integrations WHERE id = ? AND organization_id = ?',
    )
    .bind(request.integrationId, request.organizationId)
    .first<IntegrationRowLike>();
  if (!row) {
    return fail('egress_destination_denied', 'Integration not found in this organization — no endpoint was contacted');
  }
  beginBase.destinationId = `integration:${row.tool_name}`;
  beginBase.method = row.method;
  if (row.status !== 'active') {
    return fail('egress_destination_denied', `Integration '${row.tool_name}' is disabled — no endpoint was contacted`);
  }
  // CF-27 circuit breaker per integration: a streak of transport
  // or 5xx failures opens the circuit and later calls are refused
  // before any connection (the caller degrades instead of waiting
  // out a dead endpoint on every call). Any HTTP answer below 500
  // — even a 4xx — proves the service is alive and closes it.
  const fusesOn = failsafeEnabled(env as { CF_TEST_MODE?: string });
  const circuitKey = `integration:${row.id}`;
  if (fusesOn) {
    const gate = await breakerGate(env.DB, circuitKey);
    if (!gate.allowed) {
      return fail('circuit_open', `Integration '${row.tool_name}' circuit is open after repeated failures; the endpoint was not contacted (CF-27 failsafe)`);
    }
  }
  let endpoint: URL;
  try {
    endpoint = new URL(row.endpoint_url);
  } catch {
    return fail('invalid_url', 'Registered integration endpoint is not a valid URL');
  }
  beginBase.destinationHost = endpoint.host;
  if (env.ALLOW_PRIVATE_TARGETS !== 'true') {
    try {
      assertPublicUrl(row.endpoint_url, env);
    } catch (e) {
      if (e instanceof ProviderError) return fail(e.code, e.message);
      throw e;
    }
  } else if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    return fail('blocked_scheme', `Blocked integration endpoint scheme: ${endpoint.protocol}`);
  }
  const headers: Record<string, string> = { 'user-agent': DEFAULT_USER_AGENT };
  let body: string | undefined;
  if (row.method !== 'GET') {
    body = JSON.stringify(request.params ?? {});
    headers['content-type'] = 'application/json';
    beginBase.requestBytes = new TextEncoder().encode(body).byteLength;
  }
  if (row.auth_secret_name) {
    const secret = (env as unknown as Record<string, unknown>)[row.auth_secret_name];
    if (typeof secret !== 'string' || !secret) {
      return fail('unconfigured', `Integration '${row.tool_name}' names the Worker secret '${row.auth_secret_name}', which is not set`);
    }
    headers['authorization'] = `Bearer ${secret}`;
  }
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  const timeoutMs = Math.min(30_000, Math.max(250, row.timeout_ms || 10_000));
  try {
    const res = await fetch(endpoint.toString(), {
      method: row.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
    const latencyMs = Date.now() - started;
    await settleEgress(env, handle, 'completed', { httpStatus: res.status, responseBytes: bytes, latencyMs });
    if (fusesOn) {
      if (res.status >= 500) await breakerFailure(env.DB, circuitKey, `HTTP ${res.status} from integration '${row.tool_name}'`);
      else await breakerSuccess(env.DB, circuitKey);
    }
    return { httpStatus: res.status, text, latencyMs };
  } catch (e) {
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const code = isTimeout ? 'timeout' : e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    if (fusesOn) await breakerFailure(env.DB, circuitKey, `${code}: integration '${row.tool_name}' call failed`);
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(code, isTimeout ? `Integration '${row.tool_name}' timed out after ${timeoutMs} ms` : `Integration '${row.tool_name}' request failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface IntentHandlerCallResult {
  httpStatus: number;
  text: string;
  latencyMs: number;
}

interface IntentHandlerRowLike {
  id: string;
  endpoint_url: string;
}

/**
 * The intent app-handler dispatch (0.34) — the ONE network call of the
 * intent language's application contracts. Like callIntegration, the
 * destination is never caller-supplied: the endpoint is loaded from
 * the registered row in intent_app_handlers for (organization,
 * capability), the egress audit entry is written before connecting
 * (fail closed), private targets are refused unless the operator
 * explicitly allows them (dev loopback), and the CF-27 circuit
 * breaker guards a dead application endpoint. The request body and
 * the HMAC signature headers are prepared by the caller (intent.ts)
 * because the signature covers the exact body bytes; this function
 * owns the connection, the timeout (10 s contract) and the audit.
 * HTTP answers — even errors — are returned, not thrown; transport
 * failures throw ProviderError, mirroring callIntegration.
 */
export async function callIntentHandler(
  env: Env,
  ctx: EgressContext,
  request: { organizationId: string; capabilityId: string; bodyText: string; headers: Record<string, string> },
): Promise<IntentHandlerCallResult> {
  const beginBase: BeginEgressInput = {
    egressClass: 'integration_call',
    destinationId: `intent-handler:${request.capabilityId}`,
    destinationHost: 'unknown',
    method: 'POST',
    requestBytes: new TextEncoder().encode(request.bodyText).byteLength,
  };
  const fail = async (code: string, message: string): Promise<never> => blockEgress(env, ctx, beginBase, code, message);
  if (!env.DB) {
    throw new ProviderError('no_provider', 'callIntentHandler requires the D1 binding to load the registered handler endpoint');
  }
  const row = await env.DB
    .prepare('SELECT id, endpoint_url FROM intent_app_handlers WHERE org_id = ? AND capability_id = ?')
    .bind(request.organizationId, request.capabilityId)
    .first<IntentHandlerRowLike>();
  if (!row) {
    return fail('egress_destination_denied', 'Intent handler not registered in this organization — no endpoint was contacted');
  }
  const fusesOn = failsafeEnabled(env as { CF_TEST_MODE?: string });
  const circuitKey = `intent-handler:${row.id}`;
  if (fusesOn) {
    const gate = await breakerGate(env.DB, circuitKey);
    if (!gate.allowed) {
      return fail('circuit_open', `Intent handler '${request.capabilityId}' circuit is open after repeated failures; the endpoint was not contacted (CF-27 failsafe)`);
    }
  }
  let endpoint: URL;
  try {
    endpoint = new URL(row.endpoint_url);
  } catch {
    return fail('invalid_url', 'Registered intent handler endpoint is not a valid URL');
  }
  beginBase.destinationHost = endpoint.host;
  if (env.ALLOW_PRIVATE_TARGETS !== 'true') {
    try {
      assertPublicUrl(row.endpoint_url, env);
    } catch (e) {
      if (e instanceof ProviderError) return fail(e.code, e.message);
      throw e;
    }
  } else if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    return fail('blocked_scheme', `Blocked intent handler endpoint scheme: ${endpoint.protocol}`);
  }
  const headers: Record<string, string> = {
    'user-agent': DEFAULT_USER_AGENT,
    'content-type': 'application/json',
    ...request.headers,
  };
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  const timeoutMs = 10_000;
  try {
    const res = await fetch(endpoint.toString(), {
      method: 'POST',
      headers,
      body: request.bodyText,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
    const latencyMs = Date.now() - started;
    await settleEgress(env, handle, 'completed', { httpStatus: res.status, responseBytes: bytes, latencyMs });
    if (fusesOn) {
      if (res.status >= 500) await breakerFailure(env.DB, circuitKey, `HTTP ${res.status} from intent handler '${request.capabilityId}'`);
      else await breakerSuccess(env.DB, circuitKey);
    }
    return { httpStatus: res.status, text, latencyMs };
  } catch (e) {
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const code = isTimeout ? 'timeout' : e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    if (fusesOn) await breakerFailure(env.DB, circuitKey, `${code}: intent handler '${request.capabilityId}' call failed`);
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(code, isTimeout ? `Intent handler '${request.capabilityId}' timed out after ${timeoutMs} ms` : `Intent handler '${request.capabilityId}' request failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ------------------------------------------------------------ CF-15 provider_api (Zadarma)
export interface ZadarmaApiResult {
  httpStatus: number;
  json: unknown;
  latencyMs: number;
}

/**
 * The provider_api operation (CF-15) — signed calls to the ONE
 * telephony provider API, Zadarma. Like every fixed destination,
 * the host resolves from the operator's env base URL (or the
 * production default https://api.zadarma.com) and the request path
 * must stay under /v1/ — the caller names a method path from the
 * documented set, never a URL. The API secret exists only inside
 * this function: the Zadarma signature (HMAC-SHA1 over
 * path + query + md5(query), per the official API documentation)
 * is computed here, after the destination check, and the audit
 * entry is written before connecting (fail closed). Absent
 * credentials = 'unconfigured', blocked before any connection.
 */
export async function callZadarmaApi(
  env: Env,
  ctx: EgressContext,
  request: { method: 'GET' | 'POST' | 'PUT'; path: string; params: Record<string, string> },
): Promise<ZadarmaApiResult> {
  const baseUrl = base(env.ZADARMA_BASE_URL, 'https://api.zadarma.com');
  let host = 'unknown';
  try {
    host = hostOf(baseUrl);
  } catch {
    /* the fixed-host derivation below reports it */
  }
  const beginBase: BeginEgressInput = {
    egressClass: 'provider_api',
    destinationId: 'zadarma',
    destinationHost: host,
    method: request.method,
    requestBytes: 0,
  };
  const fail = async (code: string, message: string): Promise<never> => blockEgress(env, ctx, beginBase, code, message);
  if (!request.path.startsWith('/v1/') || request.path.includes('..') || request.path.includes('?') || request.path.includes('#')) {
    return fail('egress_destination_denied', `Zadarma path '${request.path}' is outside the documented /v1/ API — no connection was made`);
  }
  const resolved = await resolveZadarmaCredentials(env, ctx.organizationId);
  if (!resolved) {
    return fail('unconfigured', 'Zadarma API credentials are not set (Worker secrets ZADARMA_API_KEY / ZADARMA_API_SECRET, or the admin-panel credential vault) — telephony provisioning is unconfigured');
  }
  const apiKey = resolved.apiKey;
  const apiSecret = resolved.apiSecret;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return fail('invalid_url', 'ZADARMA_BASE_URL is not a valid URL');
  }
  if (url.protocol !== 'https:' && env.ALLOW_PRIVATE_TARGETS !== 'true') {
    return fail('blocked_scheme', `Zadarma base URL must use https (got ${url.protocol})`);
  }
  const query = buildZadarmaQuery(request.params);
  const signature = await zadarmaSignature(apiSecret, request.path, query);
  const headers: Record<string, string> = {
    'user-agent': DEFAULT_USER_AGENT,
    authorization: `${apiKey}:${signature}`,
  };
  let target = `${baseUrl}${request.path}`;
  let body: string | undefined;
  if (request.method === 'GET') {
    if (query) target += `?${query}`;
  } else {
    body = query;
    headers['content-type'] = 'application/x-www-form-urlencoded';
    beginBase.requestBytes = new TextEncoder().encode(body).byteLength;
  }
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(target, {
      method: request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
    const latencyMs = Date.now() - started;
    await settleEgress(env, handle, 'completed', { httpStatus: res.status, responseBytes: bytes, latencyMs });
    let json: unknown = null;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      throw new ProviderError('invalid_response', 'Zadarma returned a non-JSON response');
    }
    return { httpStatus: res.status, json, latencyMs };
  } catch (e) {
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const code = isTimeout ? 'timeout' : e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(code, isTimeout ? 'Zadarma request timed out after 15000 ms' : `Zadarma request failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ------------------------------------------------------------ stripe transport
export interface StripeApiResult {
  httpStatus: number;
  json: unknown;
  latencyMs: number;
}

/**
 * The Stripe operation (CF-20): POSTs to the operator-configured
 * Stripe base URL (default https://api.stripe.com) with the Worker
 * secret STRIPE_SECRET_KEY injected HERE — callers (src/stripe.ts)
 * pass only a /v1/ path and form fields, never a host or a header.
 * Without the secret the gateway refuses as unconfigured and no
 * connection is made.
 */
export async function callStripeApi(
  env: Env,
  ctx: EgressContext,
  request: { path: string; form: Record<string, string> },
): Promise<StripeApiResult> {
  const baseUrl = base(env.STRIPE_BASE_URL, 'https://api.stripe.com');
  let host = 'unknown';
  try {
    host = hostOf(baseUrl);
  } catch {
    /* the fixed-host derivation below reports it */
  }
  const beginBase: BeginEgressInput = {
    egressClass: 'provider_api',
    destinationId: 'stripe',
    destinationHost: host,
    method: 'POST',
    requestBytes: 0,
  };
  const fail = async (code: string, message: string): Promise<never> => blockEgress(env, ctx, beginBase, code, message);
  if (!request.path.startsWith('/v1/') || request.path.includes('..') || request.path.includes('?') || request.path.includes('#')) {
    return fail('egress_destination_denied', `Stripe path '${request.path}' is outside the /v1/ API — no connection was made`);
  }
  const apiKey = env.STRIPE_SECRET_KEY;
  if (!apiKey) {
    return fail('unconfigured', 'Stripe secret key is not set (Worker secret STRIPE_SECRET_KEY) — payments are unconfigured');
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return fail('invalid_url', 'STRIPE_BASE_URL is not a valid URL');
  }
  if (url.protocol !== 'https:' && env.ALLOW_PRIVATE_TARGETS !== 'true') {
    return fail('blocked_scheme', `Stripe base URL must use https (got ${url.protocol})`);
  }
  const body = new URLSearchParams(request.form).toString();
  beginBase.requestBytes = new TextEncoder().encode(body).byteLength;
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(`${baseUrl}${request.path}`, {
      method: 'POST',
      headers: {
        'user-agent': DEFAULT_USER_AGENT,
        authorization: ['Bearer', apiKey].join(' '),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
    const latencyMs = Date.now() - started;
    await settleEgress(env, handle, 'completed', { httpStatus: res.status, responseBytes: bytes, latencyMs });
    let json: unknown = null;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      throw new ProviderError('invalid_response', 'Stripe returned a non-JSON response');
    }
    return { httpStatus: res.status, json, latencyMs };
  } catch (e) {
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const code = isTimeout ? 'timeout' : e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(code, isTimeout ? 'Stripe request timed out after 15000 ms' : `Stripe request failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ------------------------------------------------------------ gus bir transport
export interface GusBirApiResult {
  httpStatus: number;
  text: string;
  latencyMs: number;
}

/**
 * The GUS BIR operation (CF-21): SOAP 1.2 POSTs to the Polish Central
 * Statistical Office REGON service (pattern ported from SALDO's CRM
 * registry client). The destination is fixed: the host resolves from
 * the operator's GUS_BIR_URL override or the caller's environment URL
 * (production / public test service), and the caller (src/gus.ts)
 * passes only a SOAP action name, an envelope body it built for that
 * action and — after login — the session id header. The user key
 * travels inside the Zaloguj envelope body, exactly as the BIR
 * protocol defines; it can only ever reach this one registered host.
 * Absent key (production environment) = 'unconfigured', blocked
 * before any connection — the registration form then honestly shows
 * gus_unconfigured and falls back to manual entry.
 */
export async function callGusBirApi(
  env: Env,
  ctx: EgressContext,
  request: { url: string; action: string; envelope: string; sid?: string },
): Promise<GusBirApiResult> {
  let host = 'unknown';
  try {
    host = hostOf(request.url);
  } catch {
    /* the URL validation below reports it */
  }
  const beginBase: BeginEgressInput = {
    egressClass: 'provider_api',
    destinationId: 'gus-bir',
    destinationHost: host,
    method: 'POST',
    requestBytes: new TextEncoder().encode(request.envelope).byteLength,
  };
  const fail = async (code: string, message: string): Promise<never> => blockEgress(env, ctx, beginBase, code, message);
  const allowedHosts = new Set(['wyszukiwarkaregon.stat.gov.pl', 'wyszukiwarkaregontest.stat.gov.pl']);
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return fail('invalid_url', 'GUS BIR service URL is not valid');
  }
  if (!allowedHosts.has(url.host) && env.ALLOW_PRIVATE_TARGETS !== 'true') {
    return fail('egress_destination_denied', `GUS BIR URL host '${url.host}' is not the registered GUS service — no connection was made`);
  }
  if (url.protocol !== 'https:' && env.ALLOW_PRIVATE_TARGETS !== 'true') {
    return fail('blocked_scheme', `GUS BIR service URL must use https (got ${url.protocol})`);
  }
  const handle = await beginEgress(env, ctx, beginBase);
  const started = Date.now();
  try {
    const res = await fetch(request.url, {
      method: 'POST',
      headers: {
        'user-agent': DEFAULT_USER_AGENT,
        'content-type': 'application/soap+xml;charset=UTF-8',
        ...(request.sid ? { sid: request.sid } : {}),
      },
      body: request.envelope,
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const { text, bytes } = await readBodyCapped(res, MAX_MODEL_BYTES);
    const latencyMs = Date.now() - started;
    await settleEgress(env, handle, 'completed', { httpStatus: res.status, responseBytes: bytes, latencyMs });
    return { httpStatus: res.status, text, latencyMs };
  } catch (e) {
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const code = isTimeout ? 'timeout' : e instanceof ProviderError ? e.code : 'network_error';
    await settleEgress(env, handle, 'failed', { errorCode: code, latencyMs: Date.now() - started });
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(code, isTimeout ? 'GUS BIR request timed out after 20000 ms' : `GUS BIR request failed: ${e instanceof Error ? e.message : String(e)}`);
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
