import { createHash } from 'node:crypto';
import { buildChainedAuditInsert } from '@radar/domain';
import type { SqlExecutor } from './engine.js';

/**
 * NEXUS LEARNING ENGINE (master prompt §6) — Failure Memory core.
 *
 * Real learning, not log-keeping:
 *  - every dead/failed step and every CRITIC/VERIFY-rejected validation is
 *    recorded as a failure with a DETERMINISTIC fingerprint, deduplicated
 *    per organization (occurrence counter, never duplicate rows);
 *  - every solution attempt — including ineffective ones — is a
 *    first-class record (failure_attempts);
 *  - before a step executes, the engine consults Failure Memory
 *    (anti-repeat): a strategy with >= 2 ineffective attempts in comparable
 *    conditions (same strategy key + error class) is blocked until a user
 *    records a retry justification. SECURITY steps are exempt — learning
 *    never suppresses security-critical work (SALDO bounded-influence rule).
 *
 * No LLM is involved: the router is unconfigured in this environment, so
 * classification is rule-based (error class from the engine's classifier)
 * and hypotheses come from users or explicit rules, stamped with provenance.
 */

export const LEARNING_SYSTEM_VERSION = 'radar@0.1.0';

/** Minimum sample size before a metric may be presented as a number
 * rather than "insufficient data" (SALDO scorecard rule). */
export const METRIC_MIN_SAMPLE = 5;

const SENSITIVE_KEY = /secret|password|passwd|token|api[_-]?key|authorization|cookie|credential|pesel|iban|nip\b|email|e-mail|phone|telefon/i;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/g;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
const LONG_TOKEN_RE = /\b[A-Za-z0-9_\-]{24,}\b/g;

/**
 * Sanitize a context object before it may enter Failure Memory: keys that
 * look sensitive are dropped entirely; string values have emails, UUIDs,
 * IBANs and long tokens replaced; strings are truncated; depth and breadth
 * are bounded. The fingerprint and stored context are built ONLY from
 * sanitized data.
 */
export function sanitizeContext(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') {
    return value
      .replace(EMAIL_RE, '[email]')
      .replace(IBAN_RE, '[iban]')
      .replace(UUID_RE, '[uuid]')
      .replace(LONG_TOKEN_RE, '[token]')
      .slice(0, 200);
  }
  if (Array.isArray(value)) return value.slice(0, 10).map((v) => sanitizeContext(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>).slice(0, 24)) {
      if (SENSITIVE_KEY.test(key)) continue;
      out[key] = sanitizeContext(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return String(value).slice(0, 200);
}

/** Normalize an error message into a stable template: case, numbers, ids
 * and quoted fragments are collapsed so the same failure class produces
 * the same fingerprint across missions and users. */
export function normalizeErrorTemplate(message: string): string {
  return String(message)
    .toLowerCase()
    .replace(EMAIL_RE, '[email]')
    .replace(UUID_RE, '[uuid]')
    .replace(IBAN_RE, '[iban]')
    .replace(/'[^']*'|"[^"]*"/g, "'[text]'")
    .replace(/\d+(?:[.,]\d+)?/g, '[n]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/** The comparable-conditions key of a step strategy: agent + step + kind.
 * Anti-repeat groups attempts by this key (plus error class). */
export function strategyKeyFor(agentId: string, stepKey: string, kind: string): string {
  return `${agentId}:${stepKey}:${kind}`;
}

/** Deterministic failure fingerprint: agent + step + error class +
 * normalized context signature (sanitized key names + error template).
 * Contains no user content and no secret/PII values. */
export function failureFingerprint(input: {
  agentId: string;
  stepKey: string;
  errorClass: string;
  errorMessage: string;
  context?: Record<string, unknown>;
}): string {
  const sanitized = (sanitizeContext(input.context ?? {}) ?? {}) as Record<string, unknown>;
  const contextSignature = Object.keys(sanitized).sort().join(',');
  const material = [
    input.agentId,
    input.stepKey,
    input.errorClass,
    normalizeErrorTemplate(input.errorMessage),
    contextSignature,
  ].join('|');
  return createHash('sha256').update(material).digest('hex');
}

export interface RecordFailureInput {
  organizationId: string;
  agentId: string;
  stepKey: string;
  kind: string;
  errorClass: string;
  errorMessage: string;
  /** Precomputed fingerprint (model failures include provider/model/tier
   * VALUES in the fingerprint material — see modelFailureFingerprint).
   * When absent, the step fingerprint (key names only) is used. */
  fingerprintOverride?: string;
  missionId?: string | null;
  taskId?: string | null;
  modelRef?: string | null;
  /** The execution that produced this failure is itself an attempt of the
   * step's strategy — recorded with outcome 'failed' unless the caller
   * says the failure was not an execution attempt (e.g. validation). */
  recordAttempt?: boolean;
  attemptCount?: number;
  durationMs?: number;
  costAmount?: number;
  context?: Record<string, unknown>;
}

export interface RecordFailureResult {
  failureId: string;
  fingerprint: string;
  created: boolean;
  occurrenceCount: number;
}

/**
 * Record (or dedupe) a failure in Failure Memory. On a fingerprint hit the
 * existing row's occurrence counter and totals grow — never a duplicate.
 * Also writes the 'failure' memory-layer view row on first sight and an
 * audit event. Returns the failure identity.
 */
export async function recordFailure(db: SqlExecutor, input: RecordFailureInput): Promise<RecordFailureResult> {
  const fingerprint =
    input.fingerprintOverride ??
    failureFingerprint({
      agentId: input.agentId,
      stepKey: input.stepKey,
      errorClass: input.errorClass,
      errorMessage: input.errorMessage,
      context: input.context,
    });
  const strategyKey = strategyKeyFor(input.agentId, input.stepKey, input.kind);
  const template = normalizeErrorTemplate(input.errorMessage);
  const context = (sanitizeContext({
    error_template: template,
    step_kind: input.kind,
    error_class: input.errorClass,
    ...(input.context ?? {}),
  }) ?? {}) as Record<string, unknown>;
  const description = `Step '${input.stepKey}' (${input.agentId}) failed [${input.errorClass}]: ${template}`.slice(0, 500);

  const rows = await db.query<{ id: string; occurrence_count: number; created: boolean }>(
    `INSERT INTO failures (
       organization_id, fingerprint, agent_id, step_key, strategy_key, error_class,
       description, context, environment, system_version, model_ref, mission_id, task_id,
       total_cost_amount, total_duration_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (organization_id, fingerprint) DO UPDATE SET
       occurrence_count = failures.occurrence_count + 1,
       last_seen_at = now(),
       total_cost_amount = failures.total_cost_amount + EXCLUDED.total_cost_amount,
       total_duration_ms = failures.total_duration_ms + EXCLUDED.total_duration_ms,
       mission_id = COALESCE(failures.mission_id, EXCLUDED.mission_id),
       task_id = COALESCE(failures.task_id, EXCLUDED.task_id),
       cycle_state = CASE
         WHEN failures.cycle_state IN ('resolved','monitored') THEN 'detected'
         ELSE failures.cycle_state END,
       resolved_at = CASE
         WHEN failures.cycle_state IN ('resolved','monitored') THEN NULL
         ELSE failures.resolved_at END
     RETURNING id, occurrence_count, (xmax = 0) AS created`,
    [
      input.organizationId,
      fingerprint,
      input.agentId,
      input.stepKey,
      strategyKey,
      input.errorClass,
      description,
      JSON.stringify(context),
      JSON.stringify({ runtime: 'worker', node: process.version }),
      LEARNING_SYSTEM_VERSION,
      input.modelRef ?? null,
      input.missionId ?? null,
      input.taskId ?? null,
      input.costAmount ?? 0,
      input.durationMs ?? 0,
    ],
  );
  const row = rows.rows[0]!;
  const failureId = row.id;

  if (row.created) {
    await db.query(
      `INSERT INTO memories (organization_id, layer, kind, subject_key, content, provenance, source_failure_id)
       VALUES ($1,'failure','failure_detected',$2,$3,'system',$4)`,
      [
        input.organizationId,
        fingerprint,
        JSON.stringify({ fingerprint, agent_id: input.agentId, step_key: input.stepKey, error_class: input.errorClass, strategy_key: strategyKey }),
        failureId,
      ],
    );
  }

  if (input.recordAttempt !== false) {
    await db.query(
      `INSERT INTO failure_attempts (organization_id, failure_id, strategy_key, strategy, outcome, evidence, duration_ms, cost_amount, actor)
       VALUES ($1,$2,$3,$4,'failed',$5,$6,$7,'system')`,
      [
        input.organizationId,
        failureId,
        strategyKey,
        `Execute step '${input.stepKey}' with agent ${input.agentId} (kind ${input.kind})`,
        JSON.stringify({ error_template: template, attempts: input.attemptCount ?? 1, task_id: input.taskId ?? null, mission_id: input.missionId ?? null }),
        input.durationMs ?? 0,
        input.costAmount ?? 0,
      ],
    );
  }

  // Hash-chained audit insert (@radar/domain, migration 0010) — same
  // tamper-evident chain as the API and engine writers.
  const auditInsert = buildChainedAuditInsert({
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'learning.failure_detected',
    entityType: 'failure',
    entityId: failureId,
    metadata: {
      correlation_id: input.missionId ?? null,
      fingerprint,
      agent_id: input.agentId,
      step_key: input.stepKey,
      error_class: input.errorClass,
      created: row.created,
      occurrence_count: row.occurrence_count,
    },
  });
  await db.query(auditInsert.text, auditInsert.values).catch(() => undefined); // observability must never break execution

  return { failureId, fingerprint, created: row.created, occurrenceCount: row.occurrence_count };
}

/** Agents whose steps are never blocked by anti-repeat: learning must not
 * suppress security-critical work (bounded-influence rule). */
export const ANTI_REPEAT_EXEMPT_AGENTS = ['SECURITY'] as const;

/** Minimum ineffective attempts of one strategy in comparable conditions
 * (same strategy key + error class) before the strategy is blocked. */
export const ANTI_REPEAT_THRESHOLD = 2;

export interface AntiRepeatVerdict {
  blocked: boolean;
  reason?: string;
  errorClass?: string;
  failedAttempts?: number;
  failureId?: string;
}

/**
 * Consult Failure Memory before executing a step. Blocked when the step's
 * strategy already has >= ANTI_REPEAT_THRESHOLD ineffective attempts under
 * the same error class and no user-recorded retry justification covers
 * that failure record.
 */
export async function checkAntiRepeat(
  db: SqlExecutor,
  input: { organizationId: string; agentId: string; stepKey: string; kind: string },
): Promise<AntiRepeatVerdict> {
  if ((ANTI_REPEAT_EXEMPT_AGENTS as readonly string[]).includes(input.agentId)) return { blocked: false };
  const strategyKey = strategyKeyFor(input.agentId, input.stepKey, input.kind);
  const rows = await db.query<{ failure_id: string; error_class: string; failed_attempts: string }>(
    `SELECT f.id AS failure_id, f.error_class, COUNT(*) AS failed_attempts
       FROM failure_attempts fa
       JOIN failures f ON f.id = fa.failure_id
      WHERE f.organization_id = $1
        AND fa.strategy_key = $2
        AND fa.outcome = 'failed'
        AND (f.retry_justification IS NULL OR f.retry_justification = '')
      GROUP BY f.id, f.error_class
     HAVING COUNT(*) >= $3
      ORDER BY COUNT(*) DESC
      LIMIT 1`,
    [input.organizationId, strategyKey, ANTI_REPEAT_THRESHOLD],
  );
  const row = rows.rows[0];
  if (!row) return { blocked: false };
  return {
    blocked: true,
    errorClass: row.error_class,
    failedAttempts: Number(row.failed_attempts),
    failureId: row.failure_id,
    reason:
      `anti_repeat: strategy '${strategyKey}' already failed ${row.failed_attempts} time(s) with error class ` +
      `'${row.error_class}' in comparable conditions and has no retry justification. ` +
      'Record a retry justification on the failure record to run it again.',
  };
}

// ---------------------------------------------------------------------------
// MODEL FAILURES (Muse pyramid, PIRAMIDA-MUSE.md): a failed model call —
// provider error, timeout, verification rejection — is a Failure Memory
// record of its own, so anti-repeat and the learning cycle apply to model
// behaviour, not only to mission steps. The fingerprint includes the
// provider, the model AND the pyramid tier as VALUES (unlike step
// fingerprints, which fingerprint context key names only): the same error
// on Ember and on Wonder is a different failure. Context is sanitized by
// recordFailure as usual and never contains prompt content (the router
// hook passes metadata only).
// ---------------------------------------------------------------------------

export type ModelErrorClass = 'provider_unavailable' | 'provider_error' | 'timeout' | 'validation_rejected';

/** Step key under which a model's failures are recorded. */
export function modelStepKey(provider: string, model: string): string {
  return `model:${provider}/${model}`;
}

/** Deterministic fingerprint of a model failure: provider + model +
 * pyramid tier + error class + normalized error template. */
export function modelFailureFingerprint(input: {
  provider: string;
  model: string;
  tier?: string | null;
  errorClass: string;
  errorMessage: string;
}): string {
  const material = [
    'model',
    input.provider,
    input.model,
    input.tier ?? 'none',
    input.errorClass,
    normalizeErrorTemplate(input.errorMessage),
  ].join('|');
  return createHash('sha256').update(material).digest('hex');
}

export interface RecordModelFailureInput {
  organizationId: string;
  /** Agent that owned the call; defaults to the router pseudo-agent. The
   * anti-repeat SECURITY exemption applies when this is 'SECURITY'. */
  agentId?: string;
  provider: string;
  model: string;
  tier?: string | null;
  errorClass: ModelErrorClass;
  errorMessage: string;
  missionId?: string | null;
  durationMs?: number;
  costAmount?: number;
  /** Tier escalation attempted/planned for the retry (recorded as part of
   * the failure context and the attempt evidence). */
  escalatedFromTier?: string | null;
  escalatedToTier?: string | null;
}

export async function recordModelFailure(db: SqlExecutor, input: RecordModelFailureInput): Promise<RecordFailureResult> {
  const agentId = input.agentId ?? 'MODEL_ROUTER';
  const fingerprint = modelFailureFingerprint({
    provider: input.provider,
    model: input.model,
    tier: input.tier ?? null,
    errorClass: input.errorClass,
    errorMessage: input.errorMessage,
  });
  return recordFailure(db, {
    organizationId: input.organizationId,
    agentId,
    stepKey: modelStepKey(input.provider, input.model),
    kind: 'model_call',
    errorClass: input.errorClass,
    errorMessage: input.errorMessage,
    missionId: input.missionId ?? null,
    modelRef: `${input.provider}/${input.model}`,
    fingerprintOverride: fingerprint,
    durationMs: input.durationMs ?? 0,
    costAmount: input.costAmount ?? 0,
    context: {
      provider: input.provider,
      model: input.model,
      tier: input.tier ?? 'none',
      ...(input.escalatedToTier
        ? { escalation: `${input.escalatedFromTier ?? input.tier ?? 'none'}->${input.escalatedToTier}` }
        : {}),
    },
  });
}

/**
 * Anti-repeat for model calls: the same consultation as for steps, keyed
 * by (agent, model step key, 'model_call'). After >= ANTI_REPEAT_THRESHOLD
 * ineffective attempts of the same model failure, the next call is
 * blocked until a user records a retry justification; SECURITY-owned
 * calls are exempt via checkAntiRepeat.
 */
export async function checkModelAntiRepeat(
  db: SqlExecutor,
  input: { organizationId: string; agentId?: string; provider: string; model: string },
): Promise<AntiRepeatVerdict> {
  return checkAntiRepeat(db, {
    organizationId: input.organizationId,
    agentId: input.agentId ?? 'MODEL_ROUTER',
    stepKey: modelStepKey(input.provider, input.model),
    kind: 'model_call',
  });
}
