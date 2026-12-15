import { HttpError, requireApiKey, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import { canonicalJson, sha256Hex } from './util.js';
import { createMissionRecord, loadMission, loadSteps, missionDto } from './missions.js';
import { startMissionExecutor } from './executor.js';
import { findingDto, listFindings } from './findings.js';
import { recordExperience, recordFailure } from './learning.js';
import { createIncident } from './incidents.js';
import { recordResolution } from './reliability.js';
import { addFact, loadPerson, SOURCE_PRECEDENCE, validateFactInput, type BrainApplicationRow } from './people.js';
import type { Env } from './providers.js';

/**
 * CF-8b — Brain Core (design: docs/CF8_BRAIN_DESIGN.md §3) plus the
 * FORECAST layer (owner directive 2026-12-15).
 *
 * Tenant model (design §3.1): the ORGANIZATION is the data boundary;
 * an application is an actor inside it, identified by the key's
 * application_id. There are no webhooks and no callbacks — an
 * application polls for its result with its own request.
 *
 * FORECAST: before a task executes, the brain writes a FROZEN
 * forecast — possible outcomes with probabilities, predicted
 * consequences and risks (migration 0010 protects the prediction
 * columns with triggers; the hash makes any tampering detectable).
 * Feedback settles the forecast with a deterministic Brier score.
 * Until an organization has FORECAST_MIN_SAMPLE settled forecasts
 * for a task type, the calibration status is `insufficient_data`
 * and every forecast carries that label — a probability from this
 * system is never presented as certainty.
 */

export const BRAIN_CONTRACT = 'radar-brain/1';
export const FORECAST_MIN_SAMPLE = 10;
export const FORECAST_OUTCOMES = ['success', 'partial', 'failure'] as const;
export type ForecastOutcome = (typeof FORECAST_OUTCOMES)[number];

// ------------------------------------------------------------ applications
/** Resolve the Brain application for a key. Pre-CF-8 keys (and keys
 * seeded out of band) are lazily attached to their organization's
 * 'legacy' application — the same deterministic id migration 0009
 * used — WITHOUT gaining any Brain scope (scopes live on the key). */
export async function ensureApplication(db: D1Database, key: ApiKeyContext): Promise<BrainApplicationRow> {
  if (key.applicationId) {
    const app = await db
      .prepare('SELECT * FROM brain_applications WHERE id = ? AND organization_id = ?')
      .bind(key.applicationId, key.organizationId)
      .first<BrainApplicationRow>();
    if (app) {
      if (app.status === 'disabled') {
        throw new HttpError(403, 'application_disabled', 'This Brain application is disabled; its keys are refused on every Brain route');
      }
      return app;
    }
  }
  const legacyId = `legacy-${key.organizationId}`;
  const now = nowIso();
  await db
    .prepare(
      `INSERT OR IGNORE INTO brain_applications (id, organization_id, name, status, created_at, updated_at)
       VALUES (?, ?, 'legacy', 'active', ?, ?)`,
    )
    .bind(legacyId, key.organizationId, now, now)
    .run();
  await db.prepare('UPDATE api_keys SET application_id = ? WHERE id = ?').bind(legacyId, key.keyId).run();
  const app = await db.prepare('SELECT * FROM brain_applications WHERE id = ?').bind(legacyId).first<BrainApplicationRow>();
  if (!app) throw new HttpError(500, 'internal_error', 'application attachment failed');
  if (app.status === 'disabled') {
    throw new HttpError(403, 'application_disabled', 'This Brain application is disabled; its keys are refused on every Brain route');
  }
  return app;
}

export async function requireBrain(env: Env, req: Request, scope: string): Promise<{ key: ApiKeyContext; app: BrainApplicationRow }> {
  const key = await requireApiKey(env, req, scope);
  const app = await ensureApplication(env.DB, key);
  return { key, app };
}

// ------------------------------------------------------------ envelope
export function brainEnvelope(
  data: unknown,
  ctx: { organizationId: string; applicationId: string },
  extra: { sources?: unknown[]; generatedBy?: unknown[]; verification?: Record<string, unknown> } = {},
): Record<string, unknown> {
  return {
    contract: BRAIN_CONTRACT,
    request_id: newId(),
    data,
    provenance: {
      organization_id: ctx.organizationId,
      application_id: ctx.applicationId,
      sources: extra.sources ?? [],
      generated_by: extra.generatedBy ?? [],
      verification: extra.verification ?? { status: 'not_applicable' },
    },
  };
}

// ------------------------------------------------------------ forecast
export interface ForecastRow {
  id: string;
  organization_id: string;
  application_id: string;
  brain_task_id: string;
  task_type: string;
  outcomes_json: string;
  consequences_json: string;
  risks_json: string;
  forecast_hash: string;
  calibration_status: string;
  history_sample: number;
  status: string;
  settled_outcome_key: string | null;
  brier_score: number | null;
  settled_at: string | null;
  created_at: string;
}

export interface ForecastOutcomeProb {
  key: ForecastOutcome;
  probability: number;
}

const FORECAST_CONSEQUENCES: Record<ForecastOutcome, string> = {
  success:
    'The verified result becomes available to the calling application through the Brain API. CORE itself takes no external action — drafts stay drafts until a human approval gate.',
  partial:
    'The result is incomplete: findings may carry unverified claims and the application must treat the output as a draft, not as a settled fact.',
  failure:
    'No verified result is produced. The failure is recorded in Failure Memory; a repeated identical attempt can be blocked by the anti-repeat gate until a human justifies a retry.',
};

/** Deterministic forecast (no model involved): outcome base rates
 * from this organization's OWN settled forecast history for the task
 * type, Laplace-smoothed; before any history exists, a declared
 * prior. Risks come from the organization's Failure Memory. The
 * forecast is a probability statement with a calibration label —
 * never a promise. */
export async function generateForecast(
  db: D1Database,
  input: { organizationId: string; applicationId: string; brainTaskId: string; taskType: string },
): Promise<ForecastRow> {
  const { results: history } = await db
    .prepare(
      `SELECT settled_outcome_key, COUNT(*) AS n FROM brain_forecasts
        WHERE organization_id = ? AND task_type = ? AND status = 'settled' GROUP BY settled_outcome_key`,
    )
    .bind(input.organizationId, input.taskType)
    .all<{ settled_outcome_key: string; n: number }>();
  const counts: Record<ForecastOutcome, number> = { success: 0, partial: 0, failure: 0 };
  let sample = 0;
  for (const row of history) {
    if ((FORECAST_OUTCOMES as readonly string[]).includes(row.settled_outcome_key)) {
      counts[row.settled_outcome_key as ForecastOutcome] += row.n;
      sample += row.n;
    }
  }
  let outcomes: ForecastOutcomeProb[];
  if (sample === 0) {
    outcomes = [
      { key: 'success', probability: 0.5 },
      { key: 'partial', probability: 0.3 },
      { key: 'failure', probability: 0.2 },
    ];
  } else {
    const total = sample + FORECAST_OUTCOMES.length;
    outcomes = FORECAST_OUTCOMES.map((key) => ({
      key,
      probability: Math.round(((counts[key] + 1) / total) * 10_000) / 10_000,
    }));
    const drift = 1 - outcomes.reduce((acc, o) => acc + o.probability, 0);
    outcomes[0]!.probability = Math.round((outcomes[0]!.probability + drift) * 10_000) / 10_000;
  }
  const consequences = FORECAST_OUTCOMES.map((key) => ({ outcome: key, consequence: FORECAST_CONSEQUENCES[key] }));
  const { results: failureClasses } = await db
    .prepare('SELECT error_class, occurrences FROM failures WHERE org_id = ? ORDER BY occurrences DESC LIMIT 3')
    .bind(input.organizationId)
    .all<{ error_class: string; occurrences: number }>();
  const risks =
    failureClasses.length > 0
      ? failureClasses.map((f) => ({
          code: `failure_class:${f.error_class}`,
          description: `Failure Memory holds ${f.occurrences} occurrence(s) of '${f.error_class}' in this organization; a similar failure is the most likely failure mode of this task.`,
        }))
      : [
          {
            code: 'insufficient_history',
            description: 'No failure history exists for this organization yet; the risk profile of this task type is unknown, not low.',
          },
        ];
  const calibrationStatus = sample >= FORECAST_MIN_SAMPLE ? 'tracking' : 'insufficient_data';
  const hash = await sha256Hex(canonicalJson({ task_type: input.taskType, outcomes, consequences, risks }));
  const id = newId();
  await db
    .prepare(
      `INSERT INTO brain_forecasts (id, organization_id, application_id, brain_task_id, task_type, outcomes_json,
         consequences_json, risks_json, forecast_hash, calibration_status, history_sample, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    )
    .bind(
      id,
      input.organizationId,
      input.applicationId,
      input.brainTaskId,
      input.taskType,
      JSON.stringify(outcomes),
      JSON.stringify(consequences),
      JSON.stringify(risks),
      hash,
      calibrationStatus,
      sample,
      nowIso(),
    )
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'api_key',
    action: 'brain.forecast_created',
    entityType: 'brain_task',
    entityId: input.brainTaskId,
    metadata: { forecast_id: id, forecast_hash: hash, calibration_status: calibrationStatus, history_sample: sample },
  });
  const row = await db.prepare('SELECT * FROM brain_forecasts WHERE id = ?').bind(id).first<ForecastRow>();
  if (!row) throw new HttpError(500, 'internal_error', 'forecast insert returned no row');
  return row;
}

export function forecastDto(f: ForecastRow): Record<string, unknown> {
  return {
    id: f.id,
    task_type: f.task_type,
    outcomes: JSON.parse(f.outcomes_json) as unknown,
    consequences: JSON.parse(f.consequences_json) as unknown,
    risks: JSON.parse(f.risks_json) as unknown,
    forecast_hash: f.forecast_hash,
    calibration_status: f.calibration_status,
    history_sample: f.history_sample,
    status: f.status,
    settled_outcome_key: f.settled_outcome_key,
    brier_score: f.brier_score,
    settled_at: f.settled_at,
    created_at: f.created_at,
  };
}

/** Brier score for a multiclass forecast: sum over outcomes of
 * (p_i - o_i)^2, o = 1 for the realized outcome. Deterministic;
 * lower is better (0 = perfect, 2 = worst). */
export function brierScore(outcomes: ForecastOutcomeProb[], actual: ForecastOutcome): number {
  const raw = outcomes.reduce((acc, o) => acc + (o.probability - (o.key === actual ? 1 : 0)) ** 2, 0);
  return Math.round(raw * 1_000_000) / 1_000_000;
}

export async function forecastAccuracy(db: D1Database, organizationId: string): Promise<Record<string, unknown>> {
  const { results } = await db
    .prepare(
      `SELECT task_type, COUNT(*) AS settled, AVG(brier_score) AS mean_brier
         FROM brain_forecasts WHERE organization_id = ? AND status = 'settled' GROUP BY task_type ORDER BY task_type ASC`,
    )
    .bind(organizationId)
    .all<{ task_type: string; settled: number; mean_brier: number }>();
  const byType = results.map((r) => ({
    task_type: r.task_type,
    settled_count: r.settled,
    mean_brier_score: Math.round((r.mean_brier ?? 0) * 1_000_000) / 1_000_000,
    calibration_status: r.settled >= FORECAST_MIN_SAMPLE ? 'tracking' : 'insufficient_data',
  }));
  const totalSettled = byType.reduce((acc, t) => acc + t.settled_count, 0);
  return {
    by_task_type: byType,
    total_settled: totalSettled,
    min_sample_for_calibration: FORECAST_MIN_SAMPLE,
    note:
      totalSettled >= FORECAST_MIN_SAMPLE
        ? 'Calibration is tracked per task type; a type below the minimum sample still reports insufficient_data.'
        : 'insufficient_data: fewer than the minimum settled forecasts exist — probabilities are priors/base rates, not calibrated estimates.',
  };
}

// ------------------------------------------------------------ tasks
export interface BrainTaskRow {
  id: string;
  organization_id: string;
  application_id: string;
  api_key_id: string;
  mission_id: string | null;
  contract_version: string;
  template_key: string;
  template_version: number;
  goal: string;
  input_json: string;
  input_data_class: string;
  person_links_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

async function loadBrainTask(db: D1Database, organizationId: string, taskId: string): Promise<BrainTaskRow> {
  const row = await db
    .prepare('SELECT * FROM brain_tasks WHERE organization_id = ? AND id = ?')
    .bind(organizationId, taskId)
    .first<BrainTaskRow>();
  if (!row) throw new HttpError(404, 'not_found', 'Brain task not found');
  return row;
}

export async function brainTaskDto(
  db: D1Database,
  task: BrainTaskRow,
): Promise<{ dto: Record<string, unknown>; verification: Record<string, unknown> }> {
  const forecast = await db
    .prepare('SELECT * FROM brain_forecasts WHERE brain_task_id = ?')
    .bind(task.id)
    .first<ForecastRow>();
  let mission: Record<string, unknown> | null = null;
  let findings: Record<string, unknown>[] = [];
  let verification: Record<string, unknown> = { status: 'pending' };
  if (task.mission_id) {
    const missionRow = await loadMission(db, task.organization_id, task.mission_id).catch(() => null);
    if (missionRow) {
      const steps = await loadSteps(db, task.mission_id);
      mission = missionDto(missionRow, steps);
      const rows = await listFindings(db, task.organization_id, task.mission_id);
      findings = rows.map(findingDto);
      verification =
        findings.length === 0
          ? { status: 'unverified', reason: 'no findings recorded — a result without claims is never presented as verified' }
          : findings.some((f) => f.status === 'verified')
            ? { status: 'verified', verified_findings: findings.filter((f) => f.status === 'verified').length }
            : { status: 'unverified', reason: 'findings exist but none has been verified' };
    }
  }
  return {
    dto: {
      id: task.id,
      template_key: task.template_key,
      template_version: task.template_version,
      goal: task.goal,
      input_data_class: task.input_data_class,
      person_links: JSON.parse(task.person_links_json) as string[],
      status: mission ? String((mission as { status?: unknown }).status ?? task.status) : task.status,
      mission,
      findings,
      forecast: forecast ? forecastDto(forecast) : null,
      created_at: task.created_at,
      updated_at: task.updated_at,
    },
    verification,
  };
}

export async function createBrainTask(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  body: Record<string, unknown>,
  idempotencyKey: string,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ status: number; dto: Record<string, unknown>; verification: Record<string, unknown> }> {
  const db = env.DB;
  if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    throw new HttpError(400, 'invalid_idempotency_key', 'Idempotency-Key header is required for Brain task creation (8-128 chars)');
  }
  const existing = await db
    .prepare('SELECT * FROM brain_tasks WHERE organization_id = ? AND api_key_id = ? AND idempotency_key = ?')
    .bind(key.organizationId, key.keyId, idempotencyKey)
    .first<BrainTaskRow>();
  if (existing) {
    const { dto, verification } = await brainTaskDto(db, existing);
    return { status: 200, dto, verification };
  }
  const templateKey = typeof body['template_key'] === 'string' ? body['template_key'] : '';
  if (!templateKey) throw new HttpError(400, 'invalid_task', 'template_key is required');
  const goal = typeof body['goal'] === 'string' ? body['goal'] : '';
  const input = (body['input'] ?? {}) as Record<string, unknown>;
  const dataClass = typeof input['data_class'] === 'string' ? String(input['data_class']) : 'public';
  const personLinks = Array.isArray(body['person_links']) ? (body['person_links'] as unknown[]).map(String) : [];
  for (const personId of personLinks) {
    await loadPerson(db, key.organizationId, personId); // 404 for foreign/unknown persons
  }
  if (app.tasks_daily_limit !== null && app.tasks_daily_limit !== undefined) {
    const dayStart = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const row = await db
      .prepare('SELECT COUNT(*) AS n FROM brain_tasks WHERE application_id = ? AND created_at >= ?')
      .bind(app.id, dayStart)
      .first<{ n: number }>();
    if ((row?.n ?? 0) >= app.tasks_daily_limit) {
      throw new HttpError(
        429,
        'application_task_quota_exceeded',
        `Application '${app.name}' reached its daily Brain task limit (${app.tasks_daily_limit}); no mission was created`,
      );
    }
  }
  const template = await db
    .prepare("SELECT version FROM workflow_templates WHERE key = ? AND status = 'active' ORDER BY version DESC LIMIT 1")
    .bind(templateKey)
    .first<{ version: number }>();
  if (!template) throw new HttpError(404, 'template_not_found', `Workflow template '${templateKey}' not found`);
  const missionInput: Record<string, unknown> = { ...input };
  if (personLinks.length > 0) missionInput['brain_person_linked'] = true;
  const { mission } = await createMissionRecord(env, key, {
    templateKey,
    goal,
    title: typeof body['title'] === 'string' ? body['title'] : '',
    input: missionInput,
  });
  const taskId = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO brain_tasks (id, organization_id, application_id, api_key_id, mission_id, contract_version,
         template_key, template_version, goal, input_json, input_data_class, person_links_json, status,
         idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      taskId,
      key.organizationId,
      app.id,
      key.keyId,
      mission.id,
      BRAIN_CONTRACT,
      templateKey,
      template.version,
      goal,
      JSON.stringify(input),
      dataClass,
      JSON.stringify(personLinks),
      mission.status,
      idempotencyKey,
      now,
      now,
    )
    .run();
  // FORECAST — written after the task exists and BEFORE the executor
  // starts: the prediction is frozen before execution, never after.
  await generateForecast(db, {
    organizationId: key.organizationId,
    applicationId: app.id,
    brainTaskId: taskId,
    taskType: templateKey,
  });
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.task_created',
    entityType: 'brain_task',
    entityId: taskId,
    metadata: { application_id: app.id, template_key: templateKey, mission_id: mission.id, person_links: personLinks.length },
  });
  // The task, forecast and audit entry are committed above; an
  // executor start failure must not turn this creation into a 500
  // (the idempotent replay would then contradict it). Record the
  // failure and surface it — the mission stays queued for requeue.
  const executorStart = await startMissionExecutor(env, mission.id, waitUntil);
  if (!executorStart.started) {
    await appendAudit(db, {
      organizationId: key.organizationId,
      actorType: 'api_key',
      action: 'brain.task_executor_start_failed',
      entityType: 'brain_task',
      entityId: taskId,
      metadata: { mission_id: mission.id, executor: executorStart.kind, error: executorStart.error ?? 'unknown' },
    });
  }
  const task = await loadBrainTask(db, key.organizationId, taskId);
  const { dto, verification } = await brainTaskDto(db, task);
  dto['executor'] = {
    kind: executorStart.kind,
    started: executorStart.started,
    ...(executorStart.error ? { error: executorStart.error } : {}),
  };
  return { status: 201, dto, verification };
}

export async function getBrainTask(db: D1Database, organizationId: string, taskId: string) {
  const task = await loadBrainTask(db, organizationId, taskId);
  return brainTaskDto(db, task);
}

export async function listBrainTasks(db: D1Database, organizationId: string, status?: string): Promise<Record<string, unknown>[]> {
  const { results } = status
    ? await db
        .prepare('SELECT * FROM brain_tasks WHERE organization_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100')
        .bind(organizationId, status)
        .all<BrainTaskRow>()
    : await db
        .prepare('SELECT * FROM brain_tasks WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(organizationId)
        .all<BrainTaskRow>();
  const out: Record<string, unknown>[] = [];
  for (const task of results) {
    const { dto } = await brainTaskDto(db, task);
    out.push(dto);
  }
  return out;
}

// ------------------------------------------------------------ feedback
export async function submitFeedback(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const taskId = typeof body['task_id'] === 'string' ? body['task_id'] : '';
  const outcome = typeof body['outcome'] === 'string' ? body['outcome'] : '';
  const idempotencyKey = typeof body['idempotency_key'] === 'string' ? body['idempotency_key'] : '';
  if (!taskId || !FORECAST_OUTCOMES.includes(outcome as ForecastOutcome)) {
    throw new HttpError(400, 'invalid_feedback', "task_id and outcome ('success' | 'partial' | 'failure') are required");
  }
  if (!idempotencyKey || idempotencyKey.length < 8) {
    throw new HttpError(400, 'invalid_idempotency_key', 'idempotency_key is required in the feedback body (min 8 chars)');
  }
  const replay = await db
    .prepare('SELECT id FROM brain_feedback WHERE organization_id = ? AND api_key_id = ? AND idempotency_key = ?')
    .bind(key.organizationId, key.keyId, idempotencyKey)
    .first<{ id: string }>();
  if (replay) return { feedback_id: replay.id, replayed: true };
  const task = await loadBrainTask(db, key.organizationId, taskId); // 404 — foreign tasks teach nothing
  const personUpdates = Array.isArray(body['person_updates']) ? (body['person_updates'] as Record<string, unknown>[]) : [];
  // Validate every person update BEFORE anything is recorded:
  // feedback is evidence, and invalid evidence changes nothing.
  for (const update of personUpdates) {
    validateFactInput({
      category: String(update['category'] ?? ''),
      predicate: String(update['predicate'] ?? ''),
      value: update['value'],
      sourceKind: 'feedback',
      confidence: typeof update['confidence'] === 'number' ? update['confidence'] : undefined,
    });
    await loadPerson(db, key.organizationId, String(update['person_id'] ?? ''));
  }
  const feedbackId = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO brain_feedback (id, organization_id, application_id, api_key_id, brain_task_id, outcome,
         outcome_code, actual_result_json, person_updates_json, observed_at, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      feedbackId,
      key.organizationId,
      app.id,
      key.keyId,
      taskId,
      outcome,
      typeof body['outcome_code'] === 'string' ? body['outcome_code'] : null,
      body['actual_result'] !== undefined ? JSON.stringify(body['actual_result']) : null,
      JSON.stringify(personUpdates),
      typeof body['observed_at'] === 'string' ? body['observed_at'] : now,
      idempotencyKey,
      now,
    )
    .run();
  for (const update of personUpdates) {
    await addFact(env, key, app, String(update['person_id']), {
      category: String(update['category']),
      predicate: String(update['predicate']),
      value: update['value'],
      sourceKind: 'feedback',
      confidence: typeof update['confidence'] === 'number' ? update['confidence'] : undefined,
      sourceRef: feedbackId,
    });
  }
  // Settle the frozen forecast (settlement columns only — the
  // prediction itself is trigger-frozen in migration 0010).
  let settlement: Record<string, unknown> | null = null;
  const forecast = await db
    .prepare('SELECT * FROM brain_forecasts WHERE brain_task_id = ?')
    .bind(taskId)
    .first<ForecastRow>();
  if (forecast && forecast.status === 'open') {
    const outcomes = JSON.parse(forecast.outcomes_json) as ForecastOutcomeProb[];
    const score = brierScore(outcomes, outcome as ForecastOutcome);
    await db
      .prepare("UPDATE brain_forecasts SET status = 'settled', settled_outcome_key = ?, brier_score = ?, settled_at = ? WHERE id = ? AND status = 'open'")
      .bind(outcome, score, now, forecast.id)
      .run();
    settlement = {
      forecast_id: forecast.id,
      brier_score: score,
      calibration_status: forecast.calibration_status,
      note:
        forecast.calibration_status === 'insufficient_data'
          ? 'This settlement counts toward calibration, but the task type is still below the minimum sample — probabilities remain uncalibrated.'
          : 'Settled against the frozen forecast.',
    };
  }
  await recordExperience(db, {
    organizationId: key.organizationId,
    kind: 'brain_task_outcome',
    subjectKey: task.template_key,
    outcome: outcome === 'success' ? 'confirmed' : outcome === 'failure' ? 'refuted' : 'partial',
    payload: { brain_task_id: taskId, feedback_id: feedbackId },
  });
  let failureRecorded = false;
  if (outcome === 'failure') {
    const failure = await recordFailure(db, {
      organizationId: key.organizationId,
      agentId: 'BRAIN',
      stepKey: task.template_key,
      kind: 'brain_task',
      errorClass: typeof body['outcome_code'] === 'string' && body['outcome_code'] ? body['outcome_code'] : 'task_failure',
      errorMessage: `Brain feedback: application reported failure for task type '${task.template_key}'`,
      missionId: task.mission_id,
    });
    failureRecorded = true;
    // CF-10 (§9/§10): a post-facto failure is an INCIDENT (an
    // organizational event, not just a technical failure) and a
    // resolution that burns the agent's error budget — it passed
    // every gate, so it was NOT caught before effect.
    await createIncident(db, {
      orgId: key.organizationId,
      detectedVia: 'feedback',
      taskId,
      failureFingerprint: failure.fingerprint,
      impact: typeof body['actual_result'] === 'string' ? (body['actual_result'] as string).slice(0, 500) : `Brain task '${task.template_key}' reported as failed by the application`,
    }).catch(() => undefined);
    await recordResolution(db, {
      orgId: key.organizationId,
      agentId: 'BRAIN',
      taskType: task.template_key,
      correct: false,
      caughtBeforeEffect: false,
      source: 'feedback',
    }).catch(() => undefined);
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.feedback_recorded',
    entityType: 'brain_task',
    entityId: taskId,
    metadata: {
      application_id: app.id,
      outcome,
      forecast_settled: settlement !== null,
      failure_recorded: failureRecorded,
      person_updates: personUpdates.length,
    },
  });
  return {
    feedback_id: feedbackId,
    task_id: taskId,
    outcome,
    forecast_settlement: settlement,
    learning: {
      experience_recorded: true,
      failure_recorded: failureRecorded,
      strategy_changed: false,
      note: 'Feedback feeds Failure Memory, experiences and scorecards. It never changes a strategy, policy or budget by itself — learning proposals still pass the CF-7 evidence gates.',
    },
  };
}

// ------------------------------------------------------------ memory
export interface BrainMemoryRow {
  id: string;
  organization_id: string;
  kind: string;
  subject_key: string;
  content_json: string;
  confidence: number;
  status: string;
  source_kind: string;
  source_application_id: string | null;
  source_ref: string | null;
  evidence_json: string;
  created_at: string;
  updated_at: string;
  review_after: string | null;
}

export function memoryDto(m: BrainMemoryRow): Record<string, unknown> {
  return {
    id: m.id,
    kind: m.kind,
    subject_key: m.subject_key,
    content: JSON.parse(m.content_json) as unknown,
    confidence: m.confidence,
    status: m.status,
    provenance: {
      source_kind: m.source_kind,
      source_application_id: m.source_application_id,
      source_ref: m.source_ref,
      evidence: JSON.parse(m.evidence_json) as unknown,
    },
    created_at: m.created_at,
    updated_at: m.updated_at,
    review_after: m.review_after,
  };
}

export async function proposeMemory(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  body: Record<string, unknown>,
): Promise<BrainMemoryRow> {
  const db = env.DB;
  const kind = typeof body['kind'] === 'string' ? body['kind'] : '';
  const subjectKey = typeof body['subject_key'] === 'string' ? body['subject_key'] : '';
  if (!kind || !subjectKey || body['content'] === undefined) {
    throw new HttpError(400, 'invalid_memory', 'kind, subject_key and content are required');
  }
  const sourceKind = typeof body['source_kind'] === 'string' ? body['source_kind'] : 'application_event';
  // Promotion rule (design §3.7): only an explicit statement by an
  // authorized application activates a memory directly. Everything
  // else is a PROPOSAL — it does not influence decisions until the
  // CF-7 learning cycle or an explicit statement promotes it.
  const status = sourceKind === 'explicit_statement' ? 'active' : 'proposed';
  const confidenceRaw = typeof body['confidence'] === 'number' ? body['confidence'] : 0.5;
  const confidence = Math.min(1, Math.max(0, confidenceRaw));
  const now = nowIso();
  const id = newId();
  const existing = await db
    .prepare(
      "SELECT id FROM brain_memories WHERE organization_id = ? AND kind = ? AND subject_key = ? AND status IN ('active','proposed') ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(key.organizationId, kind, subjectKey)
    .first<{ id: string }>();
  if (existing) {
    // Supersede in two steps: the status change must precede the
    // insert (partial unique index on current rows), but the
    // superseded_by FK can only point at the new row once it exists.
    await db
      .prepare("UPDATE brain_memories SET status = 'superseded', updated_at = ? WHERE id = ?")
      .bind(now, existing.id)
      .run();
  }
  await db
    .prepare(
      `INSERT INTO brain_memories (id, organization_id, kind, subject_key, content_json, confidence, status,
         source_kind, source_application_id, source_ref, evidence_json, created_at, updated_at, review_after)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      key.organizationId,
      kind,
      subjectKey,
      JSON.stringify(body['content']),
      confidence,
      status,
      sourceKind,
      app.id,
      typeof body['source_ref'] === 'string' ? body['source_ref'] : null,
      JSON.stringify(Array.isArray(body['evidence']) ? body['evidence'] : []),
      now,
      now,
      typeof body['review_after'] === 'string' ? body['review_after'] : null,
    )
    .run();
  if (existing) {
    await db.prepare('UPDATE brain_memories SET superseded_by = ? WHERE id = ?').bind(id, existing.id).run();
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.memory_proposed',
    entityType: 'brain_memory',
    entityId: id,
    metadata: { application_id: app.id, kind, subject_key: subjectKey, status },
  });
  const row = await db.prepare('SELECT * FROM brain_memories WHERE id = ?').bind(id).first<BrainMemoryRow>();
  if (!row) throw new HttpError(500, 'internal_error', 'memory insert returned no row');
  return row;
}

export async function listMemory(
  db: D1Database,
  organizationId: string,
  filters: { kind?: string; subjectKey?: string; status?: string; limit?: number; offset?: number } = {},
): Promise<BrainMemoryRow[]> {
  const clauses = ['organization_id = ?'];
  const binds: unknown[] = [organizationId];
  if (filters.kind) {
    clauses.push('kind = ?');
    binds.push(filters.kind);
  }
  if (filters.subjectKey) {
    clauses.push('subject_key = ?');
    binds.push(filters.subjectKey);
  }
  if (filters.status) {
    clauses.push('status = ?');
    binds.push(filters.status);
  }
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  const offset = Math.max(0, filters.offset ?? 0);
  const { results } = await db
    .prepare(`SELECT * FROM brain_memories WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, limit, offset)
    .all<BrainMemoryRow>();
  return results;
}

// ------------------------------------------------------------ decide
export const DECISION_TYPES = ['task_route', 'fact_precedence', 'memory_retrieval', 'notification_priority'] as const;
export const DECIDE_RULES_VERSION = 'brain-decide/1';

/**
 * POST /v1/brain/decide (design §3.8): registered decision types
 * only, deterministic rules over THIS organization's data, a full
 * rationale trace — and the decision itself executes nothing.
 */
export async function decide(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const decisionType = typeof body['decision_type'] === 'string' ? body['decision_type'] : '';
  if (!(DECISION_TYPES as readonly string[]).includes(decisionType)) {
    throw new HttpError(
      422,
      'unregistered_decision_type',
      `decision_type must be one of: ${DECISION_TYPES.join(', ')} — Brain decides only registered types, never arbitrary questions`,
    );
  }
  const input = (body['input'] ?? {}) as Record<string, unknown>;
  const rationale: string[] = [];
  const evidence: unknown[] = [];
  let decision: Record<string, unknown> | null = null;
  let abstained = false;
  let confidence: number | null = null;

  if (decisionType === 'task_route') {
    const personLinked = input['person_linked'] === true;
    const dataClass = typeof input['data_class'] === 'string' ? input['data_class'] : 'public';
    if (personLinked) {
      decision = { route: 'deterministic_only', external_models: 'forbidden', workers_ai: 'policy_default' };
      rationale.push('person_linked_no_external_model');
    } else if (dataClass === 'confidential' || dataClass === 'task_internal') {
      decision = { route: 'internal_only', external_models: 'policy_default', workers_ai: 'policy_default' };
      rationale.push('internal_data_class_no_external_models');
    } else {
      decision = { route: 'pyramid_default', external_models: 'policy_default', workers_ai: 'policy_default' };
      rationale.push('public_task_default_route');
    }
    confidence = 0.9;
  } else if (decisionType === 'fact_precedence') {
    const personId = String(input['person_id'] ?? '');
    const predicate = String(input['predicate'] ?? '');
    if (!personId || !predicate) throw new HttpError(400, 'invalid_decision_input', 'fact_precedence requires person_id and predicate');
    await loadPerson(db, key.organizationId, personId);
    const { results: facts } = await db
      .prepare(
        `SELECT * FROM person_facts WHERE organization_id = ? AND person_id = ? AND predicate = ? AND status = 'active'
          ORDER BY recorded_at DESC`,
      )
      .bind(key.organizationId, personId, predicate)
      .all<Record<string, unknown>>();
    if (facts.length === 0) {
      abstained = true;
      rationale.push('no_active_facts');
    } else {
      const ranked = [...facts].sort((a, b) => {
        const pa = SOURCE_PRECEDENCE[String(a['source_kind']) as keyof typeof SOURCE_PRECEDENCE] ?? 0;
        const pb = SOURCE_PRECEDENCE[String(b['source_kind']) as keyof typeof SOURCE_PRECEDENCE] ?? 0;
        if (pb !== pa) return pb - pa;
        const ca = Number(a['confidence'] ?? 0);
        const cb = Number(b['confidence'] ?? 0);
        if (cb !== ca) return cb - ca;
        return String(b['recorded_at']).localeCompare(String(a['recorded_at']));
      });
      const winner = ranked[0]!;
      evidence.push(...ranked.map((f) => ({ fact_id: f['id'], source_kind: f['source_kind'], confidence: f['confidence'] })));
      if (winner['assertion_state'] === 'contested') {
        abstained = true;
        rationale.push('contested_evidence');
      } else {
        decision = {
          fact_id: winner['id'],
          value: JSON.parse(String(winner['value_json'])) as unknown,
          source_kind: winner['source_kind'],
        };
        rationale.push('highest_provenance_precedence_wins');
        confidence = Number(winner['confidence'] ?? 0);
      }
    }
  } else if (decisionType === 'memory_retrieval') {
    const subjectKey = String(input['subject_key'] ?? '');
    if (!subjectKey) throw new HttpError(400, 'invalid_decision_input', 'memory_retrieval requires subject_key');
    const rows = await listMemory(db, key.organizationId, {
      subjectKey,
      kind: typeof input['kind'] === 'string' ? input['kind'] : undefined,
      limit: 20,
    });
    const usable = rows.filter((m) => m.status === 'active');
    evidence.push(...rows.map((m) => ({ memory_id: m.id, status: m.status })));
    if (usable.length === 0) {
      abstained = true;
      rationale.push(rows.length === 0 ? 'no_memory_for_subject' : 'no_active_memory');
    } else {
      decision = { memory_ids: usable.map((m) => m.id), count: usable.length };
      rationale.push('only_active_memory_is_decision_grade');
      confidence = Math.max(...usable.map((m) => m.confidence));
    }
  } else {
    // notification_priority
    const severity = typeof input['severity'] === 'string' ? input['severity'] : 'normal';
    const baseMap: Record<string, string> = { critical: 'urgent', high: 'high', normal: 'normal', low: 'low' };
    let priority = baseMap[severity] ?? 'normal';
    rationale.push('severity_base_priority');
    const personId = typeof input['person_id'] === 'string' ? input['person_id'] : '';
    if (personId) {
      await loadPerson(db, key.organizationId, personId);
      const pref = await db
        .prepare(
          `SELECT value_json FROM person_preferences WHERE organization_id = ? AND person_id = ? AND preference_key = 'notification.min_severity' AND status = 'active'`,
        )
        .bind(key.organizationId, personId)
        .first<{ value_json: string }>();
      if (pref) {
        const minSeverity = String(JSON.parse(pref.value_json) as unknown);
        const order = ['low', 'normal', 'high', 'critical'];
        if (order.indexOf(severity) < order.indexOf(minSeverity)) {
          priority = 'suppressed';
          rationale.push('explicit_preference_min_severity');
        }
      }
    }
    decision = { priority };
    confidence = 0.85;
  }

  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO brain_decisions (id, organization_id, application_id, decision_type, request_json, decision_json,
         rationale_codes_json, evidence_json, confidence, abstained, model_used, rules_version, trace_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    )
    .bind(
      id,
      key.organizationId,
      app.id,
      decisionType,
      JSON.stringify(body),
      decision ? JSON.stringify(decision) : null,
      JSON.stringify(rationale),
      JSON.stringify(evidence),
      confidence,
      abstained ? 1 : 0,
      DECIDE_RULES_VERSION,
      id,
      now,
    )
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'brain.decision_made',
    entityType: 'brain_decision',
    entityId: id,
    metadata: { application_id: app.id, decision_type: decisionType, abstained },
  });
  return {
    decision_id: id,
    trace_id: id,
    decision_type: decisionType,
    decision,
    abstained,
    rationale_codes: rationale,
    evidence,
    confidence,
    model_used: false,
    rules_version: DECIDE_RULES_VERSION,
    note: 'A Brain decision executes nothing. Execution requires a task, the CF-7 gates and, where applicable, human approval.',
  };
}
