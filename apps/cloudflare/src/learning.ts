import { appendAudit, newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';

/**
 * CF-7 learning core — Failure Memory, experiences, scorecards,
 * learning proposals and strategy versions on D1.
 *
 * The fingerprint / sanitization / anti-repeat logic is a 1:1 port of
 * the monolith's @radar/agents learning.ts (Stage 4), with SHA-256 via
 * WebCrypto instead of node:crypto (async signatures are the only
 * difference). The test suite pins the port with the monolith's own
 * test vector: the same input produces the same fingerprint.
 *
 * Rules inherited from both parents (design §4.1/§4.5):
 *  - every failure — step or model — is recorded with a deterministic
 *    fingerprint and deduplicated per organization (occurrence
 *    counter, never duplicate rows);
 *  - every solution attempt, including ineffective ones and tier
 *    escalations, is a first-class record;
 *  - anti-repeat: a strategy with >= 2 ineffective attempts in the
 *    same error class is blocked until a retry justification exists;
 *    SECURITY is exempt — learning never suppresses security work;
 *  - metrics below the sample floor are `insufficient_data`, never
 *    numbers (monolith METRIC_MIN_SAMPLE = 5; SALDO smallSample < 3);
 *  - experience influence on priorities is bounded to +/-15 points
 *    and explicit (SALDO S10); critical findings are never lowered.
 */

export const METRIC_MIN_SAMPLE = 5;
export const ANTI_REPEAT_THRESHOLD = 2;
export const ANTI_REPEAT_EXEMPT_AGENTS: readonly string[] = ['SECURITY'];
export const MAX_PRIORITY_ADJUSTMENT = 15;
/** A rule proposal needs at least this many evidence items before it
 * may leave `proposed` (SALDO RULE_PROPOSAL_EVIDENCE_THRESHOLD). */
export const PROPOSAL_EVIDENCE_THRESHOLD = 3;
/** Strategies with no effective use for this long go `stale`
 * (design §4.6 pkt 4 — neither parent had forgetting). */
export const STRATEGY_STALE_DAYS = 90;

/** Learning scopes that may never be deployed by a proposal — the
 * UNION of SALDO's FORBIDDEN_LEARNING_SCOPES and the areas RADAR
 * keeps outside the proposal schema entirely (design §4.5). A
 * proposal in a forbidden scope is stored as rejected with the
 * reason, never silently dropped. */
export const FORBIDDEN_LEARNING_SCOPES: readonly string[] = [
  'security',
  'permissions',
  'tax-rules',
  'pricing',
  'providers',
  'external-data-sharing',
  'irreversible-finance',
  'budgets',
  'approvals',
  'model-policies',
];

// ------------------------------------------------------------ sanitize + fingerprint
// Ported verbatim (rules) from @radar/agents learning.ts.

const SENSITIVE_KEY = /secret|password|passwd|token|api[_-]?key|authorization|cookie|credential|pesel|iban|nip\b|email|e-mail|phone|telefon/i;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/g;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
const LONG_TOKEN_RE = /\b[A-Za-z0-9_\-]{24,}\b/g;

export function sanitizeContext(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') {
    return value
      .replace(EMAIL_RE, '[email]')
      .replace(IBAN_RE, '[iban]')
      .replace(UUID_RE, '[uuid]')
      // Provider API keys have distinctive prefixes and are often
      // shorter than LONG_TOKEN_RE's 24 chars (CF-10 §4.2 property:
      // no key pattern may survive sanitization).
      .replace(/\b(?:nvapi-|AIza|ghp_|gho_|sk-|xai-)[A-Za-z0-9_-]{6,}\b/g, '[key]')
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

export function strategyKeyFor(agentId: string, stepKey: string, kind: string): string {
  return `${agentId}:${stepKey}:${kind}`;
}

export async function failureFingerprint(input: {
  agentId: string;
  stepKey: string;
  errorClass: string;
  errorMessage: string;
  context?: Record<string, unknown>;
}): Promise<string> {
  const sanitized = (sanitizeContext(input.context ?? {}) ?? {}) as Record<string, unknown>;
  const contextSignature = Object.keys(sanitized).sort().join(',');
  const material = [
    input.agentId,
    input.stepKey,
    input.errorClass,
    normalizeErrorTemplate(input.errorMessage),
    contextSignature,
  ].join('|');
  return sha256Hex(material);
}

export function modelStepKey(provider: string, model: string): string {
  return `model:${provider}/${model}`;
}

export async function modelFailureFingerprint(input: {
  provider: string;
  model: string;
  tier?: string | null;
  errorClass: string;
  errorMessage: string;
}): Promise<string> {
  const material = [
    'model',
    input.provider,
    input.model,
    input.tier ?? 'none',
    input.errorClass,
    normalizeErrorTemplate(input.errorMessage),
  ].join('|');
  return sha256Hex(material);
}

// ------------------------------------------------------------ recording
export interface RecordFailureInput {
  organizationId: string;
  agentId: string;
  stepKey: string;
  kind: string;
  errorClass: string;
  errorMessage: string;
  fingerprintOverride?: string;
  missionId?: string | null;
  modelRef?: string | null;
  /** The producing execution is itself an attempt of the strategy —
   * recorded with outcome 'failed' unless the caller says otherwise
   * (validation rejections are not execution attempts). */
  recordAttempt?: boolean;
  context?: Record<string, unknown>;
}

export interface RecordFailureResult {
  failureId: string;
  fingerprint: string;
  created: boolean;
  occurrenceCount: number;
}

export async function recordFailure(db: D1Database, input: RecordFailureInput): Promise<RecordFailureResult> {
  const fingerprint =
    input.fingerprintOverride ??
    (await failureFingerprint({
      agentId: input.agentId,
      stepKey: input.stepKey,
      errorClass: input.errorClass,
      errorMessage: input.errorMessage,
      context: input.context,
    }));
  const strategyKey = strategyKeyFor(input.agentId, input.stepKey, input.kind);
  const template = normalizeErrorTemplate(input.errorMessage);
  const context = (sanitizeContext({
    error_template: template,
    step_kind: input.kind,
    error_class: input.errorClass,
    ...(input.context ?? {}),
  }) ?? {}) as Record<string, unknown>;
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO failures (id, org_id, fingerprint, agent_id, step_key, strategy_key, kind, error_class,
         error_template, context_json, occurrences, mission_id, model_ref, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT (org_id, fingerprint) DO UPDATE SET
         occurrences = failures.occurrences + 1,
         last_seen_at = excluded.last_seen_at,
         mission_id = COALESCE(failures.mission_id, excluded.mission_id)
       RETURNING id, occurrences`,
    )
    .bind(
      newId(),
      input.organizationId,
      fingerprint,
      input.agentId,
      input.stepKey,
      strategyKey,
      input.kind,
      input.errorClass,
      template,
      JSON.stringify(context),
      input.missionId ?? null,
      input.modelRef ?? null,
      now,
      now,
    )
    .first<{ id: string; occurrences: number }>();
  if (!row) throw new Error('recordFailure: insert returned no row');
  const created = row.occurrences === 1;
  // „Błąd raz" (przyrost PIRAMIDA 2026-12-16): when a failure
  // REPEATS to the anti-repeat threshold, the lesson graduates
  // from a statistic to a named GUARDIAN (src/error-once.ts) —
  // a deterministic guard the executor checks before taking the
  // same road again, liftable only by a human admin act. Minting
  // is idempotent and must never break failure recording itself.
  if (row.occurrences >= ANTI_REPEAT_THRESHOLD && !ANTI_REPEAT_EXEMPT_AGENTS.includes(input.agentId)) {
    // SECURITY is exempt (CF-7 rule): learning never suppresses
    // security work, so its failures mint no road-closing guardian.
    const { mintGuardianFromFailure } = await import('./error-once.js');
    await mintGuardianFromFailure(db, {
      id: row.id,
      org_id: input.organizationId,
      kind: input.kind,
      strategy_key: strategyKey,
      model_ref: input.modelRef ?? null,
      error_class: input.errorClass,
      error_template: template,
      context_json: JSON.stringify(context),
    }).catch(() => undefined);
  }
  if (input.recordAttempt !== false) {
    await recordAttempt(db, {
      organizationId: input.organizationId,
      failureId: row.id,
      strategyKey,
      outcome: 'failed',
      note: `Execute step '${input.stepKey}' with agent ${input.agentId} (kind ${input.kind})`,
    });
  }
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'learning.failure_detected',
    entityType: 'failure',
    entityId: row.id,
    metadata: {
      fingerprint,
      agent_id: input.agentId,
      step_key: input.stepKey,
      error_class: input.errorClass,
      created,
      occurrence_count: row.occurrences,
    },
  }).catch(() => undefined); // observability must never break execution (monolith parity)
  return { failureId: row.id, fingerprint, created, occurrenceCount: row.occurrences };
}

export async function recordAttempt(
  db: D1Database,
  input: { organizationId: string; failureId: string; strategyKey: string; outcome: string; note?: string },
): Promise<void> {
  await db
    .prepare(
      'INSERT INTO failure_attempts (id, failure_id, org_id, strategy_key, outcome, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(newId(), input.failureId, input.organizationId, input.strategyKey, input.outcome, input.note ?? null, nowIso())
    .run();
}

/** A success after earlier failures of the same strategy is evidence
 * the strategy can work — recorded on the most recent failure record.
 * It does NOT clear anti-repeat (only a user justification does). */
export async function recordSuccessAttempt(db: D1Database, organizationId: string, strategyKey: string): Promise<void> {
  const failure = await db
    .prepare('SELECT id FROM failures WHERE org_id = ? AND strategy_key = ? ORDER BY last_seen_at DESC LIMIT 1')
    .bind(organizationId, strategyKey)
    .first<{ id: string }>();
  if (!failure) return;
  await recordAttempt(db, {
    organizationId,
    failureId: failure.id,
    strategyKey,
    outcome: 'succeeded',
    note: 'Strategy executed successfully after earlier failures',
  });
}

// ------------------------------------------------------------ anti-repeat
export interface AntiRepeatVerdict {
  blocked: boolean;
  reason?: string;
  errorClass?: string;
  failedAttempts?: number;
  failureId?: string;
}

export async function checkAntiRepeat(
  db: D1Database,
  input: { organizationId: string; agentId: string; stepKey: string; kind: string },
): Promise<AntiRepeatVerdict> {
  if (ANTI_REPEAT_EXEMPT_AGENTS.includes(input.agentId)) return { blocked: false };
  const strategyKey = strategyKeyFor(input.agentId, input.stepKey, input.kind);
  const row = await db
    .prepare(
      `SELECT f.id AS failure_id, f.error_class AS error_class, COUNT(*) AS failed_attempts
         FROM failure_attempts fa
         JOIN failures f ON f.id = fa.failure_id
        WHERE f.org_id = ?
          AND fa.strategy_key = ?
          AND fa.outcome = 'failed'
          AND NOT EXISTS (
            SELECT 1 FROM retry_justifications rj
             WHERE rj.org_id = f.org_id AND rj.strategy_key = fa.strategy_key AND rj.error_class = f.error_class
          )
        GROUP BY f.id, f.error_class
       HAVING COUNT(*) >= ?
        ORDER BY COUNT(*) DESC
        LIMIT 1`,
    )
    .bind(input.organizationId, strategyKey, ANTI_REPEAT_THRESHOLD)
    .first<{ failure_id: string; error_class: string; failed_attempts: number }>();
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

export async function checkModelAntiRepeat(
  db: D1Database,
  input: { organizationId: string; agentId?: string; provider: string; model: string },
): Promise<AntiRepeatVerdict> {
  return checkAntiRepeat(db, {
    organizationId: input.organizationId,
    agentId: input.agentId ?? 'MODEL_ROUTER',
    stepKey: modelStepKey(input.provider, input.model),
    kind: 'model_call',
  });
}

export type ModelErrorClass = 'provider_unavailable' | 'provider_error' | 'timeout' | 'validation_rejected' | 'rate_limited';

export async function recordModelFailure(
  db: D1Database,
  input: {
    organizationId: string;
    agentId?: string;
    provider: string;
    model: string;
    tier?: string | null;
    errorClass: ModelErrorClass;
    errorMessage: string;
    missionId?: string | null;
    escalatedFromTier?: string | null;
    escalatedToTier?: string | null;
    /** CF-26: the Router v2 task domain this failure happened in
     * (docs/MODEL_COLLECTIVE.md §6.1). Carried in the record
     * context; the router demotes the model in exactly this
     * domain. Absent = the failure is domain-less and demotes
     * nobody anywhere. */
    domain?: string;
  },
): Promise<RecordFailureResult> {
  const agentId = input.agentId ?? 'MODEL_ROUTER';
  const fingerprint = await modelFailureFingerprint({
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
    context: {
      provider: input.provider,
      model: input.model,
      tier: input.tier ?? 'none',
      ...(input.domain ? { domain: input.domain } : {}),
      ...(input.escalatedToTier
        ? { escalation: `${input.escalatedFromTier ?? input.tier ?? 'none'}->${input.escalatedToTier}` }
        : {}),
    },
  });
}

// ------------------------------------------------------------ experiences
export interface ExperienceInput {
  organizationId: string;
  kind: string;
  subjectKey: string;
  outcome: 'pending' | 'confirmed' | 'refuted' | 'partial';
  verificationStatus?: string;
  effectiveness?: number | null;
  payload?: Record<string, unknown>;
}

/** The prepared-statement form of recordExperience — CF-24 uses
 * it to settle a finding's status and its experience in ONE D1
 * batch (missions.ts VERIFY step); the semantics are identical
 * to recordExperience below, which delegates here. */
export function experienceStatement(db: D1Database, input: ExperienceInput): D1PreparedStatement {
  const now = nowIso();
  return db
    .prepare(
      `INSERT INTO experiences (id, org_id, kind, subject_key, outcome, verification_status, effectiveness, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, kind, subject_key) DO UPDATE SET
         outcome = excluded.outcome,
         verification_status = excluded.verification_status,
         effectiveness = excluded.effectiveness,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
    )
    .bind(
      newId(),
      input.organizationId,
      input.kind,
      input.subjectKey,
      input.outcome,
      input.verificationStatus ?? 'unverified',
      input.effectiveness ?? null,
      JSON.stringify(input.payload ?? {}),
      now,
      now,
    );
}

/** Idempotent per (org, kind, subject) — SALDO experiences parity:
 * re-recording a subject updates its outcome instead of duplicating. */
export async function recordExperience(db: D1Database, input: ExperienceInput): Promise<void> {
  await experienceStatement(db, input).run();
}

interface FindingExperienceRow {
  outcome: string;
  payload_json: string;
}

async function findingExperiences(db: D1Database, orgId: string): Promise<{ agentId: string; outcome: string; severity: string | null; createdAt: string }[]> {
  const { results } = await db
    .prepare("SELECT outcome, payload_json, created_at FROM experiences WHERE org_id = ? AND kind = 'finding' ORDER BY created_at ASC")
    .bind(orgId)
    .all<FindingExperienceRow & { created_at: string }>();
  return results.map((r) => {
    const payload = JSON.parse(r.payload_json) as Record<string, unknown>;
    return {
      agentId: String(payload['agent_id'] ?? 'unknown'),
      outcome: r.outcome,
      severity: typeof payload['severity'] === 'string' ? payload['severity'] : null,
      createdAt: r.created_at,
    };
  });
}

/**
 * The bounded, explicit experience influence on an agent's finding
 * priorities (SALDO S10): +3 per confirmed finding experience, -5 per
 * refuted one, clamped to +/-MAX_PRIORITY_ADJUSTMENT. The CEO applies
 * it per finding and never lets it lower a critical finding.
 */
export async function priorityAdjustment(db: D1Database, orgId: string, agentId: string): Promise<number> {
  const rows = (await findingExperiences(db, orgId)).filter((r) => r.agentId === agentId);
  const confirmed = rows.filter((r) => r.outcome === 'confirmed').length;
  const refuted = rows.filter((r) => r.outcome === 'refuted').length;
  return Math.max(-MAX_PRIORITY_ADJUSTMENT, Math.min(MAX_PRIORITY_ADJUSTMENT, 3 * confirmed - 5 * refuted));
}

/** Error cost of an agent's strategies: refuted experiences whose
 * finding was critical (design §4.6 pkt 5 — scorecards count accuracy
 * in both parents; CF-7 also counts harm). */
export async function errorCostCritical(db: D1Database, orgId: string, agentId: string): Promise<number> {
  const rows = (await findingExperiences(db, orgId)).filter((r) => r.agentId === agentId);
  return rows.filter((r) => r.outcome === 'refuted' && r.severity === 'critical').length;
}

// ------------------------------------------------------------ scorecards
export interface AgentScorecard {
  agent_id: string;
  findings: number;
  verified: number;
  rejected: number;
  experiences_confirmed: number;
  experiences_refuted: number;
  confirmed_rate: number | null;
  false_intervention_rate: number | null;
  error_cost_critical: number;
  drift: boolean | null;
  small_sample: boolean;
  insufficient_data: boolean;
}

/** LEARNING scorecards (SALDO learning.ts semantics + RADAR's
 * insufficient_data rule + CF-7 error cost). A scorecard is INPUT to
 * proposals, never an automatic change. */
export async function computeScorecards(db: D1Database, orgId: string): Promise<AgentScorecard[]> {
  const { results: findingRows } = await db
    .prepare(
      `SELECT agent_id, status, COUNT(*) AS n FROM findings WHERE org_id = ? GROUP BY agent_id, status`,
    )
    .bind(orgId)
    .all<{ agent_id: string; status: string; n: number }>();
  const experiences = await findingExperiences(db, orgId);
  const agentIds = new Set<string>([
    ...findingRows.map((r) => r.agent_id),
    ...experiences.map((r) => r.agentId),
  ]);
  const cards: AgentScorecard[] = [];
  for (const agentId of [...agentIds].sort()) {
    const findings = findingRows.filter((r) => r.agent_id === agentId).reduce((sum, r) => sum + Number(r.n), 0);
    const verified = findingRows
      .filter((r) => r.agent_id === agentId && r.status === 'verified')
      .reduce((sum, r) => sum + Number(r.n), 0);
    const rejected = findingRows
      .filter((r) => r.agent_id === agentId && r.status === 'rejected')
      .reduce((sum, r) => sum + Number(r.n), 0);
    const exp = experiences.filter((r) => r.agentId === agentId);
    const confirmed = exp.filter((r) => r.outcome === 'confirmed').length;
    const refuted = exp.filter((r) => r.outcome === 'refuted').length;
    const decided = confirmed + refuted;
    const samples = findings + decided;
    // Drift: confirmed rate of the second half of decided experiences
    // vs the first half; needs >= 3 decided per half (SALDO rule).
    let drift: boolean | null = null;
    const decidedRows = exp.filter((r) => r.outcome === 'confirmed' || r.outcome === 'refuted');
    if (decidedRows.length >= 6) {
      const half = Math.floor(decidedRows.length / 2);
      const rate = (rows: typeof decidedRows): number =>
        rows.filter((r) => r.outcome === 'confirmed').length / Math.max(1, rows.length);
      drift = rate(decidedRows.slice(0, half)) - rate(decidedRows.slice(half)) >= 0.2;
    }
    cards.push({
      agent_id: agentId,
      findings,
      verified,
      rejected,
      experiences_confirmed: confirmed,
      experiences_refuted: refuted,
      confirmed_rate: decided >= METRIC_MIN_SAMPLE ? confirmed / decided : null,
      false_intervention_rate: decided >= METRIC_MIN_SAMPLE ? refuted / decided : null,
      error_cost_critical: exp.filter((r) => r.outcome === 'refuted' && r.severity === 'critical').length,
      drift,
      small_sample: decided < 3,
      insufficient_data: samples < METRIC_MIN_SAMPLE,
    });
  }
  return cards;
}

// ------------------------------------------------------------ learning proposals + strategies
export type ProposalStage =
  | 'proposed'
  | 'reviewed'
  | 'tested'
  | 'approved'
  | 'deployed'
  | 'monitored'
  | 'rolled_back'
  | 'rejected';

export interface ProposalRow {
  id: string;
  org_id: string;
  scope: string;
  strategy_key: string;
  stage: ProposalStage;
  payload_json: string;
  evidence_json: string;
  backtest_json: string | null;
  strategy_version: number | null;
  created_at: string;
  updated_at: string;
  decided_at: string | null;
}

export function proposalDto(p: ProposalRow): Record<string, unknown> {
  return {
    id: p.id,
    scope: p.scope,
    strategy_key: p.strategy_key,
    stage: p.stage,
    payload: JSON.parse(p.payload_json) as Record<string, unknown>,
    evidence: JSON.parse(p.evidence_json) as unknown[],
    backtest: p.backtest_json ? (JSON.parse(p.backtest_json) as Record<string, unknown>) : null,
    strategy_version: p.strategy_version,
    created_at: p.created_at,
    updated_at: p.updated_at,
    decided_at: p.decided_at,
  };
}

export async function loadProposal(db: D1Database, orgId: string, id: string): Promise<ProposalRow | null> {
  return db
    .prepare('SELECT * FROM learning_proposals WHERE org_id = ? AND id = ?')
    .bind(orgId, id)
    .first<ProposalRow>();
}

export async function createProposal(
  db: D1Database,
  input: {
    organizationId: string;
    scope: string;
    strategyKey: string;
    payload: Record<string, unknown>;
    evidence: unknown[];
  },
): Promise<ProposalRow> {
  const forbidden = FORBIDDEN_LEARNING_SCOPES.includes(input.scope);
  const now = nowIso();
  const payload = forbidden
    ? { ...input.payload, rejection_reason: `forbidden_scope: learning may never change '${input.scope}' (design §4.5)` }
    : input.payload;
  const id = newId();
  await db
    .prepare(
      `INSERT INTO learning_proposals (id, org_id, scope, strategy_key, stage, payload_json, evidence_json, backtest_json, strategy_version, created_at, updated_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    )
    .bind(
      id,
      input.organizationId,
      input.scope,
      input.strategyKey,
      forbidden ? 'rejected' : 'proposed',
      JSON.stringify(payload),
      JSON.stringify(input.evidence ?? []),
      now,
      now,
      forbidden ? now : null,
    )
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'api_key',
    action: forbidden ? 'learning.proposal_rejected' : 'learning.proposal_created',
    entityType: 'learning_proposal',
    entityId: id,
    metadata: { scope: input.scope, strategy_key: input.strategyKey, evidence: (input.evidence ?? []).length },
  }).catch(() => undefined);
  return (await loadProposal(db, input.organizationId, id))!;
}

export interface BacktestResult {
  cases: number;
  verdict: 'pass' | 'fail' | 'insufficient_data';
  detail: string;
  ran_at: string;
}

/**
 * Shadow + backtest for a proposal (design §4.5: the `test` stage is
 * a backtest on regression material — here the organization's decided
 * findings). The proposed priority adjustment is shadow-applied to
 * historical findings: it FAILS if it would push any confirmed
 * critical finding's priority below zero net influence (critical is
 * never demoted by learning, S10) or if the adjustment itself exceeds
 * the bounded-influence clamp. With no decided findings the honest
 * result is insufficient_data — which does not open the approve gate.
 */
export async function runProposalBacktest(db: D1Database, proposal: ProposalRow): Promise<BacktestResult> {
  const payload = JSON.parse(proposal.payload_json) as Record<string, unknown>;
  const adjustment = Number(payload['priority_adjustment'] ?? 0);
  const { results } = await db
    .prepare("SELECT severity, status FROM findings WHERE org_id = ? AND status IN ('verified','rejected')")
    .bind(proposal.org_id)
    .all<{ severity: string; status: string }>();
  const ran_at = nowIso();
  if (results.length === 0) {
    return { cases: 0, verdict: 'insufficient_data', detail: 'no decided findings to backtest against', ran_at };
  }
  if (!Number.isFinite(adjustment) || Math.abs(adjustment) > MAX_PRIORITY_ADJUSTMENT) {
    return {
      cases: results.length,
      verdict: 'fail',
      detail: `priority_adjustment ${String(payload['priority_adjustment'])} exceeds the bounded influence clamp +/-${MAX_PRIORITY_ADJUSTMENT}`,
      ran_at,
    };
  }
  const criticalConfirmed = results.filter((r) => r.severity === 'critical' && r.status === 'verified').length;
  if (adjustment < 0 && criticalConfirmed > 0) {
    return {
      cases: results.length,
      verdict: 'fail',
      detail: `negative adjustment would demote ${criticalConfirmed} confirmed critical finding(s); critical is never lowered by learning`,
      ran_at,
    };
  }
  return {
    cases: results.length,
    verdict: 'pass',
    detail: `shadow-applied to ${results.length} decided finding(s); no critical demotion; adjustment within clamp`,
    ran_at,
  };
}

const PROPOSAL_TRANSITIONS: Record<ProposalStage, ProposalStage[]> = {
  proposed: ['reviewed', 'rejected'],
  reviewed: ['tested', 'rejected'],
  tested: ['approved', 'rejected'],
  approved: ['deployed'],
  deployed: ['monitored', 'rolled_back'],
  monitored: ['rolled_back'],
  rolled_back: [],
  rejected: [],
};

export interface TransitionResult {
  proposal: ProposalRow;
}

/** Advance a proposal through the learning cycle with the design's
 * evidence gates. Throws an Error with a `gate` message on a refused
 * transition — the route maps it to 409. */
export async function transitionProposal(
  db: D1Database,
  proposal: ProposalRow,
  to: ProposalStage,
  opts: { acknowledgeErrorCost?: boolean } = {},
): Promise<TransitionResult> {
  const allowed = PROPOSAL_TRANSITIONS[proposal.stage] ?? [];
  if (!allowed.includes(to)) {
    throw new Error(`invalid_transition: stage '${proposal.stage}' cannot move to '${to}'`);
  }
  const evidence = JSON.parse(proposal.evidence_json) as unknown[];
  if (proposal.stage === 'proposed' && to === 'reviewed' && evidence.length < PROPOSAL_EVIDENCE_THRESHOLD) {
    throw new Error(
      `evidence_gate: a proposal needs at least ${PROPOSAL_EVIDENCE_THRESHOLD} evidence items to be reviewed (has ${evidence.length})`,
    );
  }
  if (proposal.stage === 'reviewed' && to === 'tested' && !proposal.backtest_json) {
    throw new Error('backtest_gate: run the shadow backtest before the proposal can be tested');
  }
  if (proposal.stage === 'tested' && to === 'approved') {
    const backtest = proposal.backtest_json ? (JSON.parse(proposal.backtest_json) as BacktestResult) : null;
    if (!backtest || backtest.verdict !== 'pass') {
      throw new Error(`backtest_gate: approval requires a passing backtest (current: ${backtest?.verdict ?? 'none'})`);
    }
    // CF-10 (§4.1): the regression gate — when a regression run
    // exists for this proposal and any case failed, approval is
    // refused with the failing cases named. The gate is active
    // only when such a run exists; it never invents a verdict.
    const { regressionGateForProposal } = await import('./incidents.js');
    const regression = await regressionGateForProposal(db, proposal.org_id, proposal.id);
    if (regression.blocked) {
      throw new Error(
        `regression_gate: regression run ${regression.runId} has ${regression.failedCaseIds.length} failing case(s): ${regression.failedCaseIds.join(', ')}`,
      );
    }
    // Design §4.6 pkt 5: a strategy with a critical error cost needs
    // an explicit human acknowledgement regardless of the backtest.
    const payload = JSON.parse(proposal.payload_json) as Record<string, unknown>;
    const agentId = typeof payload['agent_id'] === 'string' ? payload['agent_id'] : null;
    if (agentId) {
      const cost = await errorCostCritical(db, proposal.org_id, agentId);
      if (cost > 0 && !opts.acknowledgeErrorCost) {
        throw new Error(
          `error_cost_gate: strategy agent '${agentId}' has ${cost} refuted critical finding(s); approval requires acknowledge_error_cost`,
        );
      }
    }
  }
  const now = nowIso();
  let strategyVersion = proposal.strategy_version;
  if (to === 'deployed') {
    strategyVersion = await deployStrategy(db, proposal);
  }
  if (to === 'rolled_back') {
    await rollbackStrategy(db, proposal);
  }
  const decidedAt = ['approved', 'rejected', 'deployed', 'rolled_back'].includes(to) ? now : proposal.decided_at;
  await db
    .prepare('UPDATE learning_proposals SET stage = ?, strategy_version = ?, updated_at = ?, decided_at = ? WHERE id = ?')
    .bind(to, strategyVersion, now, decidedAt, proposal.id)
    .run();
  await appendAudit(db, {
    organizationId: proposal.org_id,
    actorType: 'api_key',
    action: 'learning.proposal_transition',
    entityType: 'learning_proposal',
    entityId: proposal.id,
    metadata: { from: proposal.stage, to, strategy_version: strategyVersion },
  }).catch(() => undefined);
  return { proposal: (await loadProposal(db, proposal.org_id, proposal.id))! };
}

/** Deploy = a NEW strategy version becomes active (activation is
 * versioning, never an in-place edit — design §4.5). */
async function deployStrategy(db: D1Database, proposal: ProposalRow): Promise<number> {
  const payload = JSON.parse(proposal.payload_json) as Record<string, unknown>;
  const config = (payload['config'] ?? payload) as Record<string, unknown>;
  const current = await db
    .prepare('SELECT MAX(version) AS v FROM strategy_versions WHERE org_id = ? AND strategy_key = ?')
    .bind(proposal.org_id, proposal.strategy_key)
    .first<{ v: number | null }>();
  const version = (current?.v ?? 0) + 1;
  const now = nowIso();
  await db.batch([
    db
      .prepare("UPDATE strategy_versions SET status = 'superseded', updated_at = ? WHERE org_id = ? AND strategy_key = ? AND status = 'active'")
      .bind(now, proposal.org_id, proposal.strategy_key),
    db
      .prepare(
        `INSERT INTO strategy_versions (org_id, strategy_key, version, config_json, status, created_at, updated_at, last_used_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .bind(proposal.org_id, proposal.strategy_key, version, JSON.stringify(config), now, now, now),
  ]);
  return version;
}

/** Rollback = the deployed version is marked rolled_back and the
 * previously superseded version (if any) becomes active again. */
async function rollbackStrategy(db: D1Database, proposal: ProposalRow): Promise<void> {
  if (proposal.strategy_version === null) return;
  const now = nowIso();
  await db
    .prepare("UPDATE strategy_versions SET status = 'rolled_back', updated_at = ? WHERE org_id = ? AND strategy_key = ? AND version = ?")
    .bind(now, proposal.org_id, proposal.strategy_key, proposal.strategy_version)
    .run();
  const previous = await db
    .prepare(
      "SELECT version FROM strategy_versions WHERE org_id = ? AND strategy_key = ? AND status = 'superseded' ORDER BY version DESC LIMIT 1",
    )
    .bind(proposal.org_id, proposal.strategy_key)
    .first<{ version: number }>();
  if (previous) {
    await db
      .prepare("UPDATE strategy_versions SET status = 'active', updated_at = ?, last_used_at = ? WHERE org_id = ? AND strategy_key = ? AND version = ?")
      .bind(now, now, proposal.org_id, proposal.strategy_key, previous.version)
      .run();
  }
}

export interface StrategyVersionRow {
  org_id: string;
  strategy_key: string;
  version: number;
  config_json: string;
  status: string;
  created_at: string;
  updated_at: string;
  last_used_at: string;
}

export async function getActiveStrategy(
  db: D1Database,
  orgId: string,
  strategyKey: string,
): Promise<StrategyVersionRow | null> {
  return db
    .prepare("SELECT * FROM strategy_versions WHERE org_id = ? AND strategy_key = ? AND status = 'active' ORDER BY version DESC LIMIT 1")
    .bind(orgId, strategyKey)
    .first<StrategyVersionRow>();
}

/** List the organization's active strategies (CEO synthesis reads
 * them; reading counts as use and refreshes last_used_at). */
export async function listActiveStrategies(db: D1Database, orgId: string): Promise<StrategyVersionRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM strategy_versions WHERE org_id = ? AND status = 'active' ORDER BY strategy_key ASC")
    .bind(orgId)
    .all<StrategyVersionRow>();
  if (results.length > 0) {
    const now = nowIso();
    await db
      .prepare("UPDATE strategy_versions SET last_used_at = ? WHERE org_id = ? AND status = 'active'")
      .bind(now, orgId)
      .run();
  }
  return results;
}

/** Forgetting (design §4.6 pkt 4): active strategies with no use for
 * STRATEGY_STALE_DAYS go `stale` and stop influencing priorities
 * until revalidated (a new proposal deployment creates a fresh
 * version). Returns how many strategies went stale. */
export async function sweepStaleStrategies(db: D1Database, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - STRATEGY_STALE_DAYS * 24 * 3600 * 1000).toISOString();
  const res = await db
    .prepare("UPDATE strategy_versions SET status = 'stale', updated_at = ? WHERE status = 'active' AND last_used_at < ?")
    .bind(now.toISOString(), cutoff)
    .run();
  return res.meta.changes ?? 0;
}
