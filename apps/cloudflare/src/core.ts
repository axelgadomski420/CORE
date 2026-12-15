import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import { callIntegration } from './egress.js';
import { ProviderError, type Env } from './providers.js';
import { buildCoreSystemPrompt, runChatTurn, type ChatTurnResult } from './core-models.js';
import type { BrainApplicationRow } from './people.js';

/**
 * CF-11 — CORE domain logic (the talking assistant joined into this
 * application): agents & minutes, conversation sessions, the
 * integration registry and its executor, and session summaries.
 *
 * Minutes (owner's CORE master prompt §3): one CORE agent costs
 * 99 PLN gross/month and carries a 300-minute package; every
 * additional agent adds another 99 PLN and another 300 minutes.
 * The balance is DERIVED (active agents x 300 - ledger charges),
 * checked BEFORE a session and BEFORE every turn, and charged AFTER
 * a session ends with the real duration rounded up to whole
 * minutes. Exhaustion is a hard 402 with the buy-more offer in the
 * body. The payment itself does not exist here: purchases are
 * recorded with payment_status 'payment_unconfigured' and a manual
 * activation label — nothing pretends a Stripe charge happened.
 *
 * Sessions: the live state lives in CoreBrainDO (src/do/
 * CoreBrainDO.ts); the functions in this module are the shared
 * domain core the DO calls, AND the complete fallback path (D1
 * state) used when the CORE_BRAIN binding is absent — the fallback
 * is named in every response it serves (session_engine:
 * 'd1_fallback'), never silent.
 *
 * Summaries: when a session ends, a `session_summary` event goes to
 * the core-events queue (or the D1 outbox + inline processing when
 * the queue binding is absent). The consumer extracts ONLY explicit
 * statements and agreements from the user's own turns (lines the
 * user marked with "Zapamiętaj:" / "Ustaliliśmy:" / "Zapamietaj:")
 * into brain_memories with provenance 'session_summary' — the
 * CF-8 rule: memory activates from explicit statements, and the
 * flow is session -> memory, never memory -> model prompt.
 */

export const CORE_AGENT_PRICE_PLN_GROSS = 99;
export const CORE_AGENT_MINUTES_PACKAGE = 300;
export const CORE_CONTRACT = 'core/1';

export interface CoreEventMessage {
  kind: 'session_summary' | 'integration_call';
  organization_id: string | null;
  session_id?: string;
  tool_call_id?: string;
}

// ------------------------------------------------------------ balance & agents
export interface CoreAgentRow {
  id: string;
  organization_id: string;
  label: string;
  status: string;
  price_pln_gross: number;
  minutes_package: number;
  payment_status: string;
  activation: string;
  created_at: string;
  updated_at: string;
}

export interface CoreBalance {
  agents_active: number;
  monthly_price_pln_gross: number;
  minutes_limit_total: number;
  minutes_used_total: number;
  minutes_remaining: number;
}

export async function getCoreBalance(db: D1Database, organizationId: string): Promise<CoreBalance> {
  const agents = await db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(minutes_package), 0) AS minutes FROM core_agents WHERE organization_id = ? AND status = 'active'")
    .bind(organizationId)
    .first<{ n: number; minutes: number }>();
  const used = await db
    .prepare("SELECT COALESCE(SUM(minutes), 0) AS minutes FROM core_minutes_ledger WHERE organization_id = ? AND kind = 'session_charge'")
    .bind(organizationId)
    .first<{ minutes: number }>();
  const limit = agents?.minutes ?? 0;
  const usedMinutes = used?.minutes ?? 0;
  return {
    agents_active: agents?.n ?? 0,
    monthly_price_pln_gross: (agents?.n ?? 0) * CORE_AGENT_PRICE_PLN_GROSS,
    minutes_limit_total: limit,
    minutes_used_total: usedMinutes,
    minutes_remaining: Math.max(0, limit - usedMinutes),
  };
}

export function agentDto(a: CoreAgentRow): Record<string, unknown> {
  return {
    id: a.id,
    label: a.label,
    status: a.status,
    price_pln_gross: a.price_pln_gross,
    minutes_package: a.minutes_package,
    payment_status: a.payment_status,
    activation: a.activation,
    created_at: a.created_at,
  };
}

/** Buy one more CORE agent: +99 PLN gross/month, +300 minutes.
 * The charge itself is payment_unconfigured — the agent is
 * activated manually and the record says so. */
export async function buyCoreAgent(
  env: Env,
  key: ApiKeyContext,
  input: { label?: string },
): Promise<{ agent: CoreAgentRow; balance: CoreBalance }> {
  const db = env.DB;
  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO core_agents (id, organization_id, label, status, price_pln_gross, minutes_package, payment_status, activation, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, 'payment_unconfigured', 'manual', ?, ?)`,
    )
    .bind(id, key.organizationId, input.label?.slice(0, 120) ?? '', CORE_AGENT_PRICE_PLN_GROSS, CORE_AGENT_MINUTES_PACKAGE, now, now)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'core.agent_purchased',
    entityType: 'core_agent',
    entityId: id,
    metadata: { price_pln_gross: CORE_AGENT_PRICE_PLN_GROSS, minutes_package: CORE_AGENT_MINUTES_PACKAGE, payment_status: 'payment_unconfigured', activation: 'manual' },
  });
  const agent = await db.prepare('SELECT * FROM core_agents WHERE id = ?').bind(id).first<CoreAgentRow>();
  return { agent: agent!, balance: await getCoreBalance(db, key.organizationId) };
}

export async function requireMinutes(db: D1Database, organizationId: string): Promise<CoreBalance> {
  const balance = await getCoreBalance(db, organizationId);
  if (balance.minutes_remaining <= 0) {
    throw new HttpError(
      402,
      'minutes_exhausted',
      `CORE minutes exhausted for this account (${balance.minutes_used_total}/${balance.minutes_limit_total} used). Buy another CORE agent (+${CORE_AGENT_PRICE_PLN_GROSS} PLN gross/month, +${CORE_AGENT_MINUTES_PACKAGE} minutes) via POST /v1/core/agents — payment is payment_unconfigured, activation is manual.`,
    );
  }
  return balance;
}

// ------------------------------------------------------------ sessions
export interface CoreSessionRow {
  id: string;
  organization_id: string;
  application_id: string;
  api_key_id: string;
  mode: string;
  status: string;
  generation: number;
  barge_generation: number;
  started_at: string;
  ended_at: string | null;
  charged_minutes: number | null;
  summary_status: string;
  created_at: string;
  updated_at: string;
}

export interface CoreTurnRow {
  id: string;
  session_id: string;
  organization_id: string;
  generation: number;
  role: string;
  content: string;
  provider: string | null;
  model: string | null;
  attempts_json: string | null;
  filler_phrase: string | null;
  created_at: string;
}

export async function createCoreSession(
  db: D1Database,
  input: { organizationId: string; applicationId: string; apiKeyId: string; mode: 'voice' | 'text'; id?: string },
): Promise<CoreSessionRow> {
  const id = input.id ?? newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO core_sessions (id, organization_id, application_id, api_key_id, mode, status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    )
    .bind(id, input.organizationId, input.applicationId, input.apiKeyId, input.mode, now, now, now)
    .run();
  const row = await db.prepare('SELECT * FROM core_sessions WHERE id = ?').bind(id).first<CoreSessionRow>();
  return row!;
}

export async function loadCoreSession(db: D1Database, organizationId: string, sessionId: string): Promise<CoreSessionRow> {
  const row = await db
    .prepare('SELECT * FROM core_sessions WHERE organization_id = ? AND id = ?')
    .bind(organizationId, sessionId)
    .first<CoreSessionRow>();
  if (!row) throw new HttpError(404, 'not_found', 'CORE session not found');
  return row;
}

export async function listCoreTurns(db: D1Database, sessionId: string): Promise<CoreTurnRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM core_turns WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
    .bind(sessionId)
    .all<CoreTurnRow>();
  return results;
}

export async function appendCoreTurn(
  db: D1Database,
  input: {
    sessionId: string;
    organizationId: string;
    generation: number;
    role: 'user' | 'assistant' | 'tool';
    content: string;
    provider?: string | null;
    model?: string | null;
    attempts?: unknown;
    fillerPhrase?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO core_turns (id, session_id, organization_id, generation, role, content, provider, model, attempts_json, filler_phrase, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId(),
      input.sessionId,
      input.organizationId,
      input.generation,
      input.role,
      input.content,
      input.provider ?? null,
      input.model ?? null,
      input.attempts ? JSON.stringify(input.attempts) : null,
      input.fillerPhrase ?? null,
      nowIso(),
    )
    .run();
}

export function sessionDto(s: CoreSessionRow, turns?: CoreTurnRow[]): Record<string, unknown> {
  return {
    id: s.id,
    mode: s.mode,
    status: s.status,
    generation: s.generation,
    started_at: s.started_at,
    ended_at: s.ended_at,
    charged_minutes: s.charged_minutes,
    summary_status: s.summary_status,
    ...(turns
      ? {
          turns: turns.map((t) => ({
            generation: t.generation,
            role: t.role,
            content: t.content,
            provider: t.provider,
            model: t.model,
            filler_phrase: t.filler_phrase,
            created_at: t.created_at,
          })),
        }
      : {}),
  };
}

// ------------------------------------------------------------ integrations
export interface CoreIntegrationRow {
  id: string;
  organization_id: string;
  application_id: string | null;
  app_key: string;
  tool_name: string;
  description: string;
  parameters_json: string;
  endpoint_url: string;
  method: string;
  auth_secret_name: string | null;
  filler_phrase: string | null;
  async_queue_after: number;
  timeout_ms: number;
  status: string;
  created_at: string;
  updated_at: string;
}

export function integrationDto(r: CoreIntegrationRow): Record<string, unknown> {
  return {
    id: r.id,
    app_key: r.app_key,
    tool_name: r.tool_name,
    description: r.description,
    parameters: JSON.parse(r.parameters_json) as unknown,
    endpoint_url: r.endpoint_url,
    method: r.method,
    // Only the NAME of the Worker secret is ever exposed — the
    // value exists solely inside the egress gateway at call time.
    auth_secret_name: r.auth_secret_name,
    filler_phrase: r.filler_phrase,
    async_queue_after: r.async_queue_after === 1,
    timeout_ms: r.timeout_ms,
    status: r.status,
    created_at: r.created_at,
  };
}

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

export async function createIntegration(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  body: Record<string, unknown>,
): Promise<CoreIntegrationRow> {
  const db = env.DB;
  const toolName = String(body['tool_name'] ?? '');
  if (!TOOL_NAME_RE.test(toolName)) {
    throw new HttpError(400, 'invalid_integration', 'tool_name must match [a-z][a-z0-9_]{1,63}');
  }
  const appKey = body['app_key'] === undefined ? '*' : String(body['app_key']);
  if (appKey !== '*' && appKey !== app.id && appKey !== app.name) {
    throw new HttpError(400, 'invalid_integration', "app_key must be '*' or the calling application's own id/name — an application registers tools for itself or for all, never for another application");
  }
  const endpointUrl = String(body['endpoint_url'] ?? '');
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new HttpError(400, 'invalid_integration', 'endpoint_url must be a valid URL');
  }
  if (parsed.protocol !== 'https:' && !(env.ALLOW_PRIVATE_TARGETS === 'true' && parsed.protocol === 'http:')) {
    throw new HttpError(400, 'invalid_integration', 'endpoint_url must be https (http is accepted only in the local-test mode)');
  }
  const method = String(body['method'] ?? 'POST').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new HttpError(400, 'invalid_integration', 'method must be one of GET, POST, PUT, PATCH, DELETE');
  }
  const authSecretName = body['auth_secret_name'] === undefined || body['auth_secret_name'] === null ? null : String(body['auth_secret_name']);
  if (authSecretName !== null && !SECRET_NAME_RE.test(authSecretName)) {
    throw new HttpError(400, 'invalid_integration', 'auth_secret_name must be a Worker secret NAME (uppercase, e.g. CRM_API_TOKEN) — secret values are never stored in the registry');
  }
  if (body['auth_headers'] !== undefined || body['headers'] !== undefined) {
    throw new HttpError(400, 'invalid_integration', 'raw auth headers are not accepted: register auth_secret_name (the NAME of a Worker secret) instead — values never enter D1');
  }
  const parameters = (body['parameters'] ?? { type: 'object', properties: {} }) as Record<string, unknown>;
  if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) {
    throw new HttpError(400, 'invalid_integration', 'parameters must be a JSON Schema object');
  }
  const timeoutMs = Math.min(30_000, Math.max(250, Math.floor(Number(body['timeout_ms'] ?? 10_000)) || 10_000));
  const id = newId();
  const now = nowIso();
  try {
    await db
      .prepare(
        `INSERT INTO core_integrations (id, organization_id, application_id, app_key, tool_name, description, parameters_json,
           endpoint_url, method, auth_secret_name, filler_phrase, async_queue_after, timeout_ms, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .bind(
        id,
        key.organizationId,
        app.id,
        appKey,
        toolName,
        String(body['description'] ?? '').slice(0, 500),
        JSON.stringify(parameters),
        endpointUrl,
        method,
        authSecretName,
        typeof body['filler_phrase'] === 'string' ? body['filler_phrase'].slice(0, 200) : null,
        body['async_queue_after'] === true ? 1 : 0,
        timeoutMs,
        now,
        now,
      )
      .run();
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) {
      throw new HttpError(409, 'integration_exists', `tool '${toolName}' is already registered for app_key '${appKey}' in this organization`);
    }
    throw e;
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'core.integration_created',
    entityType: 'core_integration',
    entityId: id,
    metadata: { tool_name: toolName, app_key: appKey, method, endpoint_host: parsed.host, auth_secret_name: authSecretName },
  });
  const row = await db.prepare('SELECT * FROM core_integrations WHERE id = ?').bind(id).first<CoreIntegrationRow>();
  return row!;
}

export async function loadIntegration(db: D1Database, organizationId: string, id: string): Promise<CoreIntegrationRow> {
  const row = await db
    .prepare('SELECT * FROM core_integrations WHERE organization_id = ? AND id = ?')
    .bind(organizationId, id)
    .first<CoreIntegrationRow>();
  if (!row) throw new HttpError(404, 'not_found', 'Integration not found');
  return row;
}

export async function findIntegrationForApp(
  db: D1Database,
  organizationId: string,
  applicationId: string,
  toolName: string,
): Promise<CoreIntegrationRow | null> {
  const { results } = await db
    .prepare("SELECT * FROM core_integrations WHERE organization_id = ? AND tool_name = ? AND status = 'active'")
    .bind(organizationId, toolName)
    .all<CoreIntegrationRow>();
  // A tool registered for this application wins over the '*' one.
  return results.find((r) => r.application_id === applicationId) ?? results.find((r) => r.app_key === '*') ?? results.find((r) => r.application_id === null) ?? null;
}

// ------------------------------------------------------------ JSON Schema validation (subset)
/**
 * A small, deterministic JSON Schema validator for integration
 * parameters — the subset integration schemas realistically use:
 * type (object/string/number/integer/boolean/array), required,
 * properties, additionalProperties:false, items, enum, min/max,
 * minLength/maxLength, nested objects/arrays. Validation runs
 * BEFORE any network call: an invalid payload is a 400 and the
 * endpoint is never contacted (proved in the CF-11 tests by the
 * fixture's call counter).
 */
export function validateAgainstSchema(schema: unknown, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (typeof schema !== 'object' || schema === null) return errors;
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s['enum'])) {
    if (!s['enum'].some((e) => JSON.stringify(e) === JSON.stringify(value))) {
      errors.push(`${path}: value is not one of the allowed enum values`);
    }
  }
  const type = typeof s['type'] === 'string' ? (s['type'] as string) : undefined;
  if (type) {
    const ok =
      type === 'object'
        ? typeof value === 'object' && value !== null && !Array.isArray(value)
        : type === 'array'
          ? Array.isArray(value)
          : type === 'string'
            ? typeof value === 'string'
            : type === 'number'
              ? typeof value === 'number' && Number.isFinite(value)
              : type === 'integer'
                ? typeof value === 'number' && Number.isInteger(value)
                : type === 'boolean'
                  ? typeof value === 'boolean'
                  : true;
    if (!ok) {
      errors.push(`${path}: expected type ${type}`);
      return errors;
    }
  }
  if (typeof value === 'string') {
    if (typeof s['minLength'] === 'number' && value.length < s['minLength']) errors.push(`${path}: shorter than minLength ${s['minLength']}`);
    if (typeof s['maxLength'] === 'number' && value.length > s['maxLength']) errors.push(`${path}: longer than maxLength ${s['maxLength']}`);
  }
  if (typeof value === 'number') {
    if (typeof s['minimum'] === 'number' && value < s['minimum']) errors.push(`${path}: below minimum ${s['minimum']}`);
    if (typeof s['maximum'] === 'number' && value > s['maximum']) errors.push(`${path}: above maximum ${s['maximum']}`);
  }
  if (Array.isArray(value) && s['items'] !== undefined) {
    value.forEach((item, i) => errors.push(...validateAgainstSchema(s['items'], item, `${path}[${i}]`)));
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (s['properties'] ?? {}) as Record<string, unknown>;
    if (Array.isArray(s['required'])) {
      for (const req of s['required']) {
        if (typeof req === 'string' && !(req in obj)) errors.push(`${path}: missing required property '${req}'`);
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (props[k] !== undefined) {
        errors.push(...validateAgainstSchema(props[k], v, `${path}.${k}`));
      } else if (s['additionalProperties'] === false) {
        errors.push(`${path}: additional property '${k}' is not allowed`);
      }
    }
  }
  return errors;
}

// ------------------------------------------------------------ integration executor
export interface CoreToolCallRow {
  id: string;
  organization_id: string;
  application_id: string | null;
  integration_id: string;
  session_id: string | null;
  tool_name: string;
  params_json: string;
  status: string;
  http_status: number | null;
  response_excerpt: string | null;
  error_code: string | null;
  latency_ms: number | null;
  created_at: string;
  updated_at: string;
}

export function toolCallDto(r: CoreToolCallRow): Record<string, unknown> {
  return {
    id: r.id,
    tool_name: r.tool_name,
    integration_id: r.integration_id,
    session_id: r.session_id,
    params: JSON.parse(r.params_json) as unknown,
    status: r.status,
    http_status: r.http_status,
    response_excerpt: r.response_excerpt,
    error_code: r.error_code,
    latency_ms: r.latency_ms,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

async function settleToolCall(
  db: D1Database,
  id: string,
  fields: { status: string; httpStatus?: number | null; responseExcerpt?: string | null; errorCode?: string | null; latencyMs?: number | null },
): Promise<void> {
  await db
    .prepare('UPDATE core_tool_calls SET status = ?, http_status = ?, response_excerpt = ?, error_code = ?, latency_ms = ?, updated_at = ? WHERE id = ?')
    .bind(fields.status, fields.httpStatus ?? null, fields.responseExcerpt ?? null, fields.errorCode ?? null, fields.latencyMs ?? null, nowIso(), id)
    .run();
}

/** Execute one tool call NOW (the synchronous path): schema
 * validation first (no call on failure), then the egress gateway's
 * callIntegration — the only network exit — then settlement on the
 * tool_calls row with status, latency and a capped response
 * excerpt. */
export async function executeToolCallNow(
  env: Env,
  input: { organizationId: string; applicationId?: string | null; toolCallId: string; actorId: string },
): Promise<CoreToolCallRow> {
  const db = env.DB;
  const call = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(input.toolCallId).first<CoreToolCallRow>();
  if (!call) throw new HttpError(404, 'not_found', 'Tool call not found');
  const integration = await loadIntegration(db, input.organizationId, call.integration_id);
  const params = JSON.parse(call.params_json) as Record<string, unknown>;
  const schemaErrors = validateAgainstSchema(JSON.parse(integration.parameters_json) as unknown, params);
  if (schemaErrors.length > 0) {
    await settleToolCall(db, call.id, { status: 'blocked', errorCode: 'schema_validation_failed' });
    throw new HttpError(400, 'invalid_tool_params', `parameters failed schema validation: ${schemaErrors.join('; ')}`);
  }
  await db.prepare("UPDATE core_tool_calls SET status = 'running', updated_at = ? WHERE id = ?").bind(nowIso(), call.id).run();
  try {
    const result = await callIntegration(
      env,
      {
        organizationId: input.organizationId,
        actorType: 'api_key',
        actorId: input.actorId,
        applicationId: input.applicationId ?? null,
        ...(call.session_id ? { stepId: call.session_id } : {}),
        purpose: 'core_integration_call',
      },
      { integrationId: integration.id, organizationId: input.organizationId, params },
    );
    await settleToolCall(db, call.id, {
      status: result.httpStatus >= 200 && result.httpStatus < 300 ? 'completed' : 'failed',
      httpStatus: result.httpStatus,
      responseExcerpt: result.text.slice(0, 2000),
      errorCode: result.httpStatus >= 200 && result.httpStatus < 300 ? null : 'http_error',
      latencyMs: result.latencyMs,
    });
  } catch (e) {
    const code = e instanceof ProviderError ? e.code : 'network_error';
    await settleToolCall(db, call.id, { status: code === 'timeout' ? 'timeout' : 'failed', errorCode: code });
    if (e instanceof ProviderError && (code === 'egress_destination_denied' || code === 'unconfigured')) {
      throw new HttpError(409, code, e.message);
    }
    if (e instanceof ProviderError && code === 'timeout') {
      const settled = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(call.id).first<CoreToolCallRow>();
      return settled!;
    }
    throw e;
  }
  const settled = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(call.id).first<CoreToolCallRow>();
  return settled!;
}

/** Create a tool call and run it per the integration's mode:
 * async_queue_after -> the row is queued and a core-events message
 * (or the outbox fallback) carries it; otherwise it executes
 * synchronously. Returns the row and the integration's filler
 * phrase — the phrase the assistant says/shows while the tool runs
 * (owner's CORE master prompt §1). */
export async function invokeIntegration(
  env: Env,
  input: {
    organizationId: string;
    applicationId: string;
    actorId: string;
    integration: CoreIntegrationRow;
    params: Record<string, unknown>;
    sessionId?: string | null;
  },
): Promise<{ toolCall: CoreToolCallRow; mode: 'sync' | 'queued'; fillerPhrase: string | null }> {
  const db = env.DB;
  // Validate BEFORE creating anything executable: a schema failure
  // is a 400 and no row ever reaches the executor or the queue.
  const schemaErrors = validateAgainstSchema(JSON.parse(input.integration.parameters_json) as unknown, input.params);
  if (schemaErrors.length > 0) {
    throw new HttpError(400, 'invalid_tool_params', `parameters failed schema validation: ${schemaErrors.join('; ')}`);
  }
  const id = newId();
  const now = nowIso();
  const queued = input.integration.async_queue_after === 1;
  await db
    .prepare(
      `INSERT INTO core_tool_calls (id, organization_id, application_id, integration_id, session_id, tool_name, params_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, input.organizationId, input.applicationId, input.integration.id, input.sessionId ?? null, input.integration.tool_name, JSON.stringify(input.params), queued ? 'queued' : 'pending', now, now)
    .run();
  if (queued) {
    await emitCoreEvent(env, {
      kind: 'integration_call',
      organization_id: input.organizationId,
      tool_call_id: id,
    });
    const row = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(id).first<CoreToolCallRow>();
    return { toolCall: row!, mode: 'queued', fillerPhrase: input.integration.filler_phrase };
  }
  const settled = await executeToolCallNow(env, {
    organizationId: input.organizationId,
    applicationId: input.applicationId,
    toolCallId: id,
    actorId: input.actorId,
  });
  return { toolCall: settled, mode: 'sync', fillerPhrase: input.integration.filler_phrase };
}

// ------------------------------------------------------------ events (queue + outbox fallback)
/** Emit a core event: the real queue when bound, otherwise the D1
 * outbox — and the caller learns which happened (the fallback is
 * named, per this edition's rule). Session-end uses the return
 * value to decide whether to process the summary inline. */
export async function emitCoreEvent(env: Env, message: CoreEventMessage): Promise<'queue' | 'outbox'> {
  if (env.CORE_EVENTS_QUEUE) {
    await env.CORE_EVENTS_QUEUE.send(message);
    return 'queue';
  }
  await env.DB
    .prepare('INSERT INTO core_events_outbox (id, organization_id, kind, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(newId(), message.organization_id, message.kind, JSON.stringify(message), 'pending', nowIso())
    .run();
  return 'outbox';
}

// ------------------------------------------------------------ session summary -> brain memory
const SUMMARY_MARKERS = [/^\s*zapamiętaj\s*:\s*(.+)$/im, /^\s*zapamietaj\s*:\s*(.+)$/im, /^\s*ustaliliśmy\s*:\s*(.+)$/im, /^\s*ustalilismy\s*:\s*(.+)$/im];

/** Extract the explicit statements/agreements from the USER's own
 * turns — nothing else becomes memory. Assistant text is never a
 * source of facts about the user (it would be the model teaching
 * itself its own guesses). */
export function extractSessionFacts(turns: CoreTurnRow[]): string[] {
  const facts: string[] = [];
  for (const turn of turns) {
    if (turn.role !== 'user') continue;
    for (const line of turn.content.split('\n')) {
      for (const marker of SUMMARY_MARKERS) {
        const m = marker.exec(line);
        if (m && m[1] && m[1].trim().length >= 3) {
          facts.push(m[1].trim().slice(0, 1000));
          break;
        }
      }
    }
  }
  return facts.slice(0, 20);
}

/** Process one session_summary event: extract explicit facts into
 * brain_memories (provenance 'session_summary', status 'active' —
 * an explicit statement by the user in their own session is the
 * strongest memory source CF-8 has) and settle the session row.
 * Idempotent: a redelivered event re-derives the same subject keys
 * and the partial unique index keeps one current row per fact. */
export async function processSessionSummary(env: Env, sessionId: string): Promise<{ facts: number }> {
  const db = env.DB;
  const session = await db.prepare('SELECT * FROM core_sessions WHERE id = ?').bind(sessionId).first<CoreSessionRow>();
  if (!session) return { facts: 0 };
  const turns = await listCoreTurns(db, sessionId);
  const facts = extractSessionFacts(turns);
  const now = nowIso();
  for (const [i, fact] of facts.entries()) {
    const subjectKey = `session:${sessionId}:fact:${i + 1}`;
    const existing = await db
      .prepare("SELECT id FROM brain_memories WHERE organization_id = ? AND kind = 'session_fact' AND subject_key = ? AND status IN ('active','proposed')")
      .bind(session.organization_id, subjectKey)
      .first<{ id: string }>();
    if (existing) continue;
    await db
      .prepare(
        `INSERT INTO brain_memories (id, organization_id, kind, subject_key, content_json, confidence, status, source_kind, source_application_id, source_ref, evidence_json, created_at, updated_at)
         VALUES (?, ?, 'session_fact', ?, ?, 0.95, 'active', 'session_summary', ?, ?, '[]', ?, ?)`,
      )
      .bind(newId(), session.organization_id, subjectKey, JSON.stringify({ text: fact, session_id: sessionId }), session.application_id, sessionId, now, now)
      .run();
  }
  await db
    .prepare('UPDATE core_sessions SET summary_status = ?, updated_at = ? WHERE id = ?')
    .bind(facts.length > 0 ? 'processed' : 'no_facts', now, sessionId)
    .run();
  await appendAudit(db, {
    organizationId: session.organization_id,
    actorType: 'queue',
    action: 'core.session_summary_processed',
    entityType: 'core_session',
    entityId: sessionId,
    metadata: { facts_extracted: facts.length, turns: turns.length },
  }).catch(() => undefined);
  return { facts: facts.length };
}

/** End a session: close it, charge the real duration (rounded up
 * to whole minutes, exactly once — the ledger's unique index is
 * the second line of defence), then emit the summary event. When
 * the queue binding is absent the summary is processed INLINE by
 * the same consumer code and the session says so
 * (summary_status 'inline_processed' path via processSessionSummary
 * settling it to processed/no_facts). */
export async function endCoreSession(
  env: Env,
  session: CoreSessionRow,
): Promise<{ session: CoreSessionRow; chargedMinutes: number; summaryMode: 'queue' | 'inline_fallback' }> {
  const db = env.DB;
  if (session.status === 'ended') {
    return { session, chargedMinutes: session.charged_minutes ?? 0, summaryMode: session.summary_status === 'queued' ? 'queue' : 'inline_fallback' };
  }
  const endedAt = nowIso();
  const durationMs = Math.max(0, new Date(endedAt).getTime() - new Date(session.started_at).getTime());
  const chargedMinutes = durationMs === 0 ? 0 : Math.max(1, Math.ceil(durationMs / 60_000));
  await db
    .prepare('UPDATE core_sessions SET status = ?, ended_at = ?, charged_minutes = ?, updated_at = ? WHERE id = ?')
    .bind('ended', endedAt, chargedMinutes, endedAt, session.id)
    .run();
  if (chargedMinutes > 0) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO core_minutes_ledger (id, organization_id, session_id, kind, minutes, detail_json, created_at)
         VALUES (?, ?, ?, 'session_charge', ?, ?, ?)`,
      )
      .bind(newId(), session.organization_id, session.id, chargedMinutes, JSON.stringify({ started_at: session.started_at, ended_at: endedAt }), endedAt)
      .run();
  }
  const emitted = await emitCoreEvent(env, { kind: 'session_summary', organization_id: session.organization_id, session_id: session.id });
  let summaryMode: 'queue' | 'inline_fallback';
  if (emitted === 'queue') {
    await db.prepare("UPDATE core_sessions SET summary_status = 'queued', updated_at = ? WHERE id = ?").bind(nowIso(), session.id).run();
    summaryMode = 'queue';
  } else {
    await processSessionSummary(env, session.id);
    await db
      .prepare(
        `UPDATE core_events_outbox SET status = 'processed', processed_at = ? WHERE organization_id IS ? AND kind = 'session_summary' AND status = 'pending' AND payload_json LIKE ?`,
      )
      .bind(nowIso(), session.organization_id, `%${session.id}%`)
      .run()
      .catch(() => undefined);
    summaryMode = 'inline_fallback';
  }
  await appendAudit(db, {
    organizationId: session.organization_id,
    actorType: 'api_key',
    action: 'core.session_ended',
    entityType: 'core_session',
    entityId: session.id,
    metadata: { charged_minutes: chargedMinutes, summary_mode: summaryMode },
  });
  const settled = await db.prepare('SELECT * FROM core_sessions WHERE id = ?').bind(session.id).first<CoreSessionRow>();
  return { session: settled!, chargedMinutes, summaryMode };
}

// ------------------------------------------------------------ the D1-fallback turn
/**
 * One turn on the D1 fallback path (no CoreBrainDO binding): the
 * same domain rules as the DO path — minutes checked before the
 * turn, history from core_turns, the CORE system prompt by mode,
 * an optional explicit tool_call executed first (its result joins
 * the conversation as a tool turn and its filler phrase is
 * returned), then the model chain. Barge-in on this path is the
 * D1 flag: barge_generation is compared before the model result is
 * appended; a turn that lost the race is discarded, exactly like
 * the DO path.
 */
export async function runCoreTurnD1(
  env: Env,
  input: {
    key: ApiKeyContext;
    app: BrainApplicationRow;
    session: CoreSessionRow;
    text: string;
    toolCall?: { tool_name: string; arguments?: Record<string, unknown> };
    preferredProvider?: string;
  },
): Promise<{ result: ChatTurnResult; generation: number; fillerPhrase: string | null; toolResult: Record<string, unknown> | null; balance: CoreBalance }> {
  const db = env.DB;
  const session = input.session;
  if (session.status !== 'open') throw new HttpError(409, 'session_ended', 'This CORE session has ended; start a new one');
  const balance = await requireMinutes(db, session.organization_id);
  const generation = session.generation + 1;
  await db
    .prepare('UPDATE core_sessions SET generation = ?, updated_at = ? WHERE id = ?')
    .bind(generation, nowIso(), session.id)
    .run();
  await appendCoreTurn(db, { sessionId: session.id, organizationId: session.organization_id, generation, role: 'user', content: input.text });

  let fillerPhrase: string | null = null;
  let toolResult: Record<string, unknown> | null = null;
  if (input.toolCall) {
    const integration = await findIntegrationForApp(db, session.organization_id, input.app.id, input.toolCall.tool_name);
    if (!integration) {
      throw new HttpError(404, 'tool_not_registered', `Tool '${input.toolCall.tool_name}' is not registered for this application in this organization`);
    }
    const invoked = await invokeIntegration(env, {
      organizationId: session.organization_id,
      applicationId: input.app.id,
      actorId: input.key.keyId,
      integration,
      params: input.toolCall.arguments ?? {},
      sessionId: session.id,
    });
    fillerPhrase = invoked.fillerPhrase;
    toolResult = { ...toolCallDto(invoked.toolCall), mode: invoked.mode };
    await appendCoreTurn(db, {
      sessionId: session.id,
      organizationId: session.organization_id,
      generation,
      role: 'tool',
      content: `[integration ${integration.tool_name} status=${invoked.toolCall.status}] ${(invoked.toolCall.response_excerpt ?? '').slice(0, 1000)}`,
      fillerPhrase,
    });
  }

  const turns = await listCoreTurns(db, session.id);
  const messages = [
    { role: 'system' as const, content: buildCoreSystemPrompt(session.mode === 'voice' ? 'voice' : 'text') },
    ...turns.map((t) => ({
      role: t.role === 'assistant' ? ('assistant' as const) : ('user' as const),
      content: t.role === 'tool' ? t.content : t.content,
    })),
  ];
  const result = await runChatTurn(env, {
    organizationId: session.organization_id,
    sessionId: session.id,
    generation,
    messages,
    ...(input.preferredProvider ? { preferredProvider: input.preferredProvider } : {}),
    isCancelled: async () => {
      const row = await db.prepare('SELECT barge_generation FROM core_sessions WHERE id = ?').bind(session.id).first<{ barge_generation: number }>();
      return (row?.barge_generation ?? -1) >= generation;
    },
  });
  if (result.status === 'completed' && result.text !== undefined) {
    await appendCoreTurn(db, {
      sessionId: session.id,
      organizationId: session.organization_id,
      generation,
      role: 'assistant',
      content: result.text,
      provider: result.provider ?? null,
      model: result.model ?? null,
      attempts: result.attempts,
      fillerPhrase,
    });
  }
  return { result, generation, fillerPhrase, toolResult, balance: await getCoreBalance(db, session.organization_id) };
}
