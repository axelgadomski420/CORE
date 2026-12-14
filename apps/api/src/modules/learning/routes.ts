import {
  createAttemptSchema,
  createFailureSchema,
  createHypothesisSchema,
  createRegressionCaseSchema,
  decideHypothesisSchema,
  failureProposalSchema,
  failureTransitionSchema,
  missionFeedbackSchema,
  retryJustificationSchema,
} from '@radar/contracts';
import { IllegalTransitionError, assertFailureTransition, err } from '@radar/domain';
import { METRIC_MIN_SAMPLE, recordFailure, runRegressionCase, type RegressionCaseShape } from '@radar/agents';
import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import { withTransaction, type Db } from '../../db/pool.js';

/**
 * NEXUS LEARNING ENGINE API (Etap 4, master prompt §6).
 * Failure Memory is real: failures are auto-recorded by the mission engine
 * (dead steps, rejected validations) and may also be reported manually;
 * the learning cycle is an explicit state machine; ineffective attempts
 * are stored, never hidden; regression cases are executable DATA scenarios
 * run against the deterministic local step executor (not generated code);
 * promotion to the global engineering layer is anonymized and happens only
 * through this user action (the approval).
 */

interface FailureRow {
  id: string;
  organization_id: string;
  fingerprint: string;
  agent_id: string;
  step_key: string | null;
  strategy_key: string;
  error_class: string;
  description: string;
  context: Record<string, unknown>;
  root_cause: string | null;
  root_cause_status: string;
  environment: Record<string, unknown>;
  system_version: string;
  model_ref: string | null;
  mission_id: string | null;
  task_id: string | null;
  cycle_state: string;
  solution: string | null;
  retry_justification: string | null;
  occurrence_count: number;
  total_cost_amount: string;
  total_duration_ms: number;
  confidence: string | null;
  first_seen_at: Date;
  last_seen_at: Date;
  resolved_at: Date | null;
  created_at: Date;
}

function failureDto(f: FailureRow) {
  return {
    id: f.id,
    fingerprint: f.fingerprint,
    agent_id: f.agent_id,
    step_key: f.step_key,
    strategy_key: f.strategy_key,
    error_class: f.error_class,
    description: f.description,
    context: f.context,
    root_cause: f.root_cause,
    root_cause_status: f.root_cause_status,
    environment: f.environment,
    system_version: f.system_version,
    model_ref: f.model_ref,
    mission_id: f.mission_id,
    task_id: f.task_id,
    cycle_state: f.cycle_state,
    solution: f.solution,
    retry_justification: f.retry_justification,
    occurrence_count: f.occurrence_count,
    total_cost_amount: f.total_cost_amount,
    total_duration_ms: f.total_duration_ms,
    confidence: f.confidence,
    first_seen_at: f.first_seen_at.toISOString(),
    last_seen_at: f.last_seen_at.toISOString(),
    resolved_at: f.resolved_at ? f.resolved_at.toISOString() : null,
    created_at: f.created_at.toISOString(),
  };
}

function rate(value: number | null, sample: number) {
  return { value, sample, insufficient_data: sample < METRIC_MIN_SAMPLE };
}

export function registerLearningRoutes(app: FastifyInstance, db: Db): void {
  // ---------------- Failures ----------------
  app.get('/v1/learning/failures', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const q = req.query as { cycle_state?: string; agent_id?: string };
    const rows = await db.query<FailureRow>(
      `SELECT * FROM failures
        WHERE organization_id = $1
          AND ($2::text IS NULL OR cycle_state = $2)
          AND ($3::text IS NULL OR agent_id = $3)
        ORDER BY last_seen_at DESC LIMIT 100`,
      [org.id, q.cycle_state ?? null, q.agent_id ?? null],
    );
    return { items: rows.rows.map(failureDto) };
  });

  app.post('/v1/learning/failures', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const body = createFailureSchema.parse(req.body);
    if (body.mission_id) {
      const m = await db.query('SELECT id FROM missions WHERE organization_id = $1 AND id = $2', [org.id, body.mission_id]);
      if (!m.rows[0]) throw err.validation('Mission does not exist in this organization');
    }
    const result = await recordFailure(db, {
      organizationId: org.id,
      agentId: body.agent_id,
      stepKey: body.step_key,
      kind: body.kind,
      errorClass: body.error_class,
      errorMessage: body.error_message,
      missionId: body.mission_id ?? null,
      recordAttempt: false,
      context: { ...(body.context ?? {}), source: 'manual_report' },
    });
    const rows = await db.query<FailureRow>('SELECT * FROM failures WHERE id = $1', [result.failureId]);
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.failure_reported',
      entityType: 'failure',
      entityId: result.failureId,
      metadata: { fingerprint: result.fingerprint, created: result.created },
    });
    reply.status(201);
    return { ...failureDto(rows.rows[0]!), created: result.created };
  });

  app.get('/v1/learning/failures/:id', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    const rows = await db.query<FailureRow>('SELECT * FROM failures WHERE organization_id = $1 AND id = $2', [org.id, id]);
    const failure = rows.rows[0];
    if (!failure) throw err.notFound('Failure not found');
    const attempts = await db.query(
      'SELECT * FROM failure_attempts WHERE failure_id = $1 ORDER BY created_at ASC',
      [id],
    );
    const hypotheses = await db.query(
      'SELECT * FROM failure_hypotheses WHERE failure_id = $1 ORDER BY created_at ASC',
      [id],
    );
    const cases = await db.query('SELECT id, name, status, last_run_status, last_run_at FROM regression_cases WHERE failure_id = $1', [id]);
    return {
      ...failureDto(failure),
      attempts: attempts.rows.map((a) => ({
        id: a.id,
        strategy_key: a.strategy_key,
        strategy: a.strategy,
        outcome: a.outcome,
        evidence: a.evidence,
        duration_ms: a.duration_ms,
        cost_amount: a.cost_amount,
        actor: a.actor,
        created_at: (a.created_at as Date).toISOString(),
      })),
      hypotheses: hypotheses.rows.map((h) => ({
        id: h.id,
        text: h.text,
        provenance: h.provenance,
        status: h.status,
        created_at: (h.created_at as Date).toISOString(),
        decided_at: h.decided_at ? (h.decided_at as Date).toISOString() : null,
      })),
      regression_cases: cases.rows.map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status,
        last_run_status: c.last_run_status,
        last_run_at: c.last_run_at ? (c.last_run_at as Date).toISOString() : null,
      })),
    };
  });

  app.post('/v1/learning/failures/:id/transition', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const body = failureTransitionSchema.parse(req.body);
    const dto = await withTransaction(db, async (client) => {
      const rows = await client.query<FailureRow>(
        'SELECT * FROM failures WHERE organization_id = $1 AND id = $2 FOR UPDATE',
        [org.id, id],
      );
      const failure = rows.rows[0];
      if (!failure) throw err.notFound('Failure not found');
      try {
        assertFailureTransition(failure.cycle_state, body.to);
      } catch (e) {
        if (e instanceof IllegalTransitionError) {
          throw err.conflict(`Illegal failure cycle transition: ${failure.cycle_state} -> ${body.to}`);
        }
        throw e;
      }
      if (body.to === 'regression_created') {
        const cases = await client.query('SELECT 1 FROM regression_cases WHERE failure_id = $1 LIMIT 1', [id]);
        if (!cases.rows[0]) {
          throw err.conflict('A regression case must be created from this failure before the cycle can enter regression_created');
        }
      }
      if (body.to === 'verified') {
        const attempts = await client.query('SELECT 1 FROM failure_attempts WHERE failure_id = $1 LIMIT 1', [id]);
        if (!attempts.rows[0]) throw err.conflict('Verification requires at least one recorded solution attempt');
      }
      const solution = body.solution ?? failure.solution;
      if (body.to === 'resolved') {
        const ok = await client.query(
          "SELECT 1 FROM failure_attempts WHERE failure_id = $1 AND outcome = 'succeeded' LIMIT 1",
          [id],
        );
        if (!ok.rows[0]) throw err.conflict('Resolution requires a succeeded solution attempt as evidence');
        if (!solution) throw err.conflict('Resolution requires a solution description');
      }
      const updated = await client.query<FailureRow>(
        `UPDATE failures SET
           cycle_state = $2,
           root_cause = COALESCE($3, root_cause),
           root_cause_status = COALESCE($4, root_cause_status),
           solution = COALESCE($5, solution),
           confidence = COALESCE($6, confidence),
           resolved_at = CASE WHEN $2 = 'resolved' THEN now()
                              WHEN $2 = 'detected' THEN NULL
                              ELSE resolved_at END
         WHERE id = $1 RETURNING *`,
        [id, body.to, body.root_cause ?? null, body.root_cause_status ?? null, body.solution ?? null, body.confidence ?? null],
      );
      await writeAudit(client as unknown as Db, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: 'learning.failure_transition',
        entityType: 'failure',
        entityId: id,
        metadata: { from: failure.cycle_state, to: body.to, note: body.note ?? null },
      });
      return failureDto(updated.rows[0]!);
    });
    return dto;
  });

  app.post('/v1/learning/failures/:id/retry-justification', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    const body = retryJustificationSchema.parse(req.body);
    const rows = await db.query<FailureRow>(
      `UPDATE failures SET retry_justification = $2, retry_justified_by = $3, retry_justified_at = now()
        WHERE organization_id = $1 AND id = $4 RETURNING *`,
      [org.id, body.justification, req.auth!.userId, id],
    );
    if (!rows.rows[0]) throw err.notFound('Failure not found');
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.retry_justified',
      entityType: 'failure',
      entityId: id,
      metadata: { justification: body.justification },
    });
    return {
      ...failureDto(rows.rows[0]),
      note: 'Retry justification recorded: the anti-repeat guard no longer blocks this strategy for this failure. The justification is part of the audit trail.',
    };
  });

  // ---------------- Attempts ----------------
  app.get('/v1/learning/failures/:id/attempts', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    const failure = await db.query('SELECT id FROM failures WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!failure.rows[0]) throw err.notFound('Failure not found');
    const rows = await db.query('SELECT * FROM failure_attempts WHERE failure_id = $1 ORDER BY created_at ASC', [id]);
    return {
      items: rows.rows.map((a) => ({
        id: a.id,
        failure_id: a.failure_id,
        strategy_key: a.strategy_key,
        strategy: a.strategy,
        outcome: a.outcome,
        evidence: a.evidence,
        duration_ms: a.duration_ms,
        cost_amount: a.cost_amount,
        actor: a.actor,
        created_at: (a.created_at as Date).toISOString(),
      })),
    };
  });

  app.post('/v1/learning/failures/:id/attempts', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const body = createAttemptSchema.parse(req.body);
    const failure = await db.query<FailureRow>('SELECT * FROM failures WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!failure.rows[0]) throw err.notFound('Failure not found');
    const rows = await db.query(
      `INSERT INTO failure_attempts (organization_id, failure_id, strategy_key, strategy, outcome, evidence, duration_ms, cost_amount, actor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'user') RETURNING *`,
      [
        org.id,
        id,
        body.strategy_key ?? failure.rows[0].strategy_key,
        body.strategy,
        body.outcome,
        JSON.stringify(body.evidence ?? {}),
        body.duration_ms ?? 0,
        body.cost_amount ?? 0,
      ],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.attempt_recorded',
      entityType: 'failure',
      entityId: id,
      metadata: { outcome: body.outcome, strategy_key: body.strategy_key ?? failure.rows[0].strategy_key },
    });
    reply.status(201);
    const a = rows.rows[0]!;
    return { id: a.id, outcome: a.outcome, strategy_key: a.strategy_key, created_at: (a.created_at as Date).toISOString() };
  });

  // ---------------- Hypotheses ----------------
  app.post('/v1/learning/failures/:id/hypotheses', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const body = createHypothesisSchema.parse(req.body);
    const failure = await db.query('SELECT id FROM failures WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!failure.rows[0]) throw err.notFound('Failure not found');
    const rows = await db.query(
      `INSERT INTO failure_hypotheses (organization_id, failure_id, text, provenance, created_by)
       VALUES ($1,$2,$3,'user',$4) RETURNING *`,
      [org.id, id, body.text, req.auth!.userId],
    );
    reply.status(201);
    const h = rows.rows[0]!;
    return { id: h.id, text: h.text, provenance: h.provenance, status: h.status, created_at: (h.created_at as Date).toISOString() };
  });

  app.post('/v1/learning/hypotheses/:id/decide', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const body = decideHypothesisSchema.parse(req.body);
    const rows = await db.query(
      `UPDATE failure_hypotheses SET status = $2, decided_at = now()
        WHERE organization_id = $1 AND id = $3 AND status = 'proposed' RETURNING *`,
      [org.id, body.decision, id],
    );
    if (!rows.rows[0]) throw err.notFound('Hypothesis not found or already decided');
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.hypothesis_decided',
      entityType: 'failure_hypothesis',
      entityId: id,
      metadata: { decision: body.decision },
    });
    return { id, status: body.decision };
  });

  // ---------------- Global engineering memory (anonymized, approval-gated) ----------------
  app.post('/v1/learning/failures/:id/promote-global', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    const rows = await db.query<FailureRow>('SELECT * FROM failures WHERE organization_id = $1 AND id = $2', [org.id, id]);
    const failure = rows.rows[0];
    if (!failure) throw err.notFound('Failure not found');
    const existing = await db.query(
      "SELECT id FROM memories WHERE layer = 'global_engineering' AND subject_key = $1 LIMIT 1",
      [failure.fingerprint],
    );
    if (existing.rows[0]) {
      return { id: existing.rows[0].id, layer: 'global_engineering', already_promoted: true };
    }
    const attempts = await db.query<{ outcome: string; c: string }>(
      'SELECT outcome, COUNT(*) AS c FROM failure_attempts WHERE failure_id = $1 GROUP BY outcome',
      [id],
    );
    const byOutcome = Object.fromEntries(attempts.rows.map((r) => [r.outcome, Number(r.c)]));
    // Anonymized projection ONLY: fingerprint, class, strategy, aggregate
    // attempt outcomes. No description, no context, no goal, no org data.
    const content = {
      fingerprint: failure.fingerprint,
      agent_id: failure.agent_id,
      error_class: failure.error_class,
      strategy_key: failure.strategy_key,
      occurrences: failure.occurrence_count,
      attempts: {
        total: Object.values(byOutcome).reduce((a, b) => a + b, 0),
        succeeded: byOutcome.succeeded ?? 0,
        failed: byOutcome.failed ?? 0,
      },
      resolved: failure.cycle_state === 'resolved' || failure.cycle_state === 'monitored',
    };
    const inserted = await db.query(
      `INSERT INTO memories (organization_id, layer, kind, subject_key, content, provenance, created_by)
       VALUES (NULL, 'global_engineering', 'failure_pattern', $1, $2, 'user_approved', $3) RETURNING id`,
      [failure.fingerprint, JSON.stringify(content), req.auth!.userId],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.promoted_global',
      entityType: 'failure',
      entityId: id,
      metadata: { fingerprint: failure.fingerprint, anonymized: true },
    });
    return {
      id: inserted.rows[0]!.id,
      layer: 'global_engineering',
      already_promoted: false,
      content,
      note: 'Promoted by a user (the approval). The global record is anonymized: it carries no organization data and no user content.',
    };
  });

  // ---------------- Strategy proposals derived from failures ----------------
  app.post('/v1/learning/failures/:id/propose-strategy', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const body = failureProposalSchema.parse(req.body);
    const failure = await db.query<FailureRow>('SELECT * FROM failures WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!failure.rows[0]) throw err.notFound('Failure not found');
    const rows = await db.query(
      `INSERT INTO experiments (organization_id, name, hypothesis, kind, config, status, risk, rollback_plan, proposed_by, results)
       VALUES ($1,$2,$3,'planning_strategy',$4,'proposed',$5,$6,'LEARNING',$7) RETURNING id, status`,
      [
        org.id,
        body.name,
        body.hypothesis,
        JSON.stringify(body.config),
        body.risk,
        'Restore the previous planning strategy version (POST /v1/learning/strategies/rollback).',
        JSON.stringify({ source_failure_id: id, source_fingerprint: failure.rows[0].fingerprint }),
      ],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      actorType: 'agent',
      action: 'learning.proposal_create',
      entityType: 'experiment',
      entityId: rows.rows[0]!.id as string,
      metadata: { proposed_by: 'LEARNING', source_failure_id: id, changes_nothing_until_approved: true },
    });
    reply.status(201);
    return {
      id: rows.rows[0]!.id,
      status: rows.rows[0]!.status,
      note: 'Proposal derived from a failure, recorded with status proposed. It changes nothing until a user approves it via POST /v1/learning/proposals/:id/decide; budgets, permissions and security policy are outside the proposal schema.',
    };
  });

  // ---------------- Regression cases (executable data scenarios) ----------------
  app.get('/v1/learning/regression-cases', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query(
      'SELECT * FROM regression_cases WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100',
      [org.id],
    );
    return {
      items: rows.rows.map((c) => ({
        id: c.id,
        failure_id: c.failure_id,
        name: c.name,
        agent_id: c.agent_id,
        step_key: c.step_key,
        step_definition: c.step_definition,
        expected: c.expected,
        status: c.status,
        last_run_status: c.last_run_status,
        last_run_at: c.last_run_at ? (c.last_run_at as Date).toISOString() : null,
        created_at: (c.created_at as Date).toISOString(),
      })),
    };
  });

  app.post('/v1/learning/failures/:id/regression-case', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const body = createRegressionCaseSchema.parse(req.body ?? {});
    const failure = await db.query<FailureRow>('SELECT * FROM failures WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!failure.rows[0]) throw err.notFound('Failure not found');
    const f = failure.rows[0];
    const kind = typeof f.context.step_kind === 'string' ? f.context.step_kind : 'local';
    const expectedStatus = body.expected_status ?? (kind === 'provider' ? 'blocked' : 'succeeded');
    const rows = await db.query(
      `INSERT INTO regression_cases (organization_id, failure_id, name, agent_id, step_key, step_definition, expected)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        org.id,
        id,
        body.name ?? `Regression: ${f.agent_id}/${f.step_key ?? '-'} [${f.error_class}]`,
        f.agent_id,
        f.step_key,
        JSON.stringify({ agent_id: f.agent_id, kind, title: `regression for failure ${f.fingerprint.slice(0, 12)}`, input: {} }),
        JSON.stringify({ status: expectedStatus, output_subset: body.output_subset ?? {} }),
      ],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.regression_case_created',
      entityType: 'regression_case',
      entityId: rows.rows[0]!.id as string,
      metadata: { failure_id: id, kind: 'data_case', note: 'Executable data scenario; not generated code.' },
    });
    reply.status(201);
    const c = rows.rows[0]!;
    return { id: c.id, name: c.name, expected: c.expected, step_definition: c.step_definition, status: c.status };
  });

  async function executeCase(dbRef: Db, orgId: string, caseRow: RegressionCaseShape & { id: string }, ranBy: string) {
    const outcome = await runRegressionCase(caseRow);
    await dbRef.query(
      `INSERT INTO regression_runs (organization_id, case_id, status, detail, ran_by) VALUES ($1,$2,$3,$4,$5)`,
      [orgId, caseRow.id, outcome.status, JSON.stringify({ actual_status: outcome.actual_status, ...outcome.detail }), ranBy],
    );
    await dbRef.query(
      'UPDATE regression_cases SET last_run_status = $2, last_run_at = now() WHERE id = $1',
      [caseRow.id, outcome.status],
    );
    return { case_id: caseRow.id, status: outcome.status, actual_status: outcome.actual_status, detail: outcome.detail };
  }

  app.post('/v1/learning/regression-cases/run-suite', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const rows = await db.query<RegressionCaseShape & { id: string }>(
      "SELECT * FROM regression_cases WHERE organization_id = $1 AND status = 'active' ORDER BY created_at ASC",
      [org.id],
    );
    const results = [];
    for (const c of rows.rows) results.push(await executeCase(db, org.id, c, 'user'));
    const passed = results.filter((r) => r.status === 'pass').length;
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.regression_suite_run',
      entityType: 'organization',
      entityId: org.id,
      metadata: { total: results.length, passed, failed: results.length - passed },
    });
    return { total: results.length, passed, failed: results.length - passed, results };
  });

  app.post('/v1/learning/regression-cases/:id/run', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const rows = await db.query<RegressionCaseShape & { id: string }>(
      'SELECT * FROM regression_cases WHERE organization_id = $1 AND id = $2',
      [org.id, id],
    );
    if (!rows.rows[0]) throw err.notFound('Regression case not found');
    return executeCase(db, org.id, rows.rows[0], 'user');
  });

  // ---------------- Layered memory ----------------
  app.get('/v1/learning/memories', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const q = req.query as { layer?: string };
    const rows = await db.query(
      `SELECT * FROM memories
        WHERE (organization_id = $1 OR layer = 'global_engineering')
          AND ($2::text IS NULL OR layer = $2)
        ORDER BY created_at DESC LIMIT 100`,
      [org.id, q.layer ?? null],
    );
    return {
      items: rows.rows.map((m) => ({
        id: m.id,
        organization_id: m.organization_id,
        layer: m.layer,
        kind: m.kind,
        subject_key: m.subject_key,
        content: m.content,
        provenance: m.provenance,
        source_failure_id: m.source_failure_id,
        created_at: (m.created_at as Date).toISOString(),
      })),
    };
  });

  // ---------------- Metrics / evaluation ----------------
  app.get('/v1/learning/metrics', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const failures = await db.query<{
      total: string; resolved: string; recurrent: string; avg_resolution_seconds: string | null; total_cost: string;
    }>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE cycle_state IN ('resolved','monitored')) AS resolved,
              COUNT(*) FILTER (WHERE occurrence_count > 1) AS recurrent,
              AVG(EXTRACT(EPOCH FROM (resolved_at - first_seen_at))) FILTER (WHERE resolved_at IS NOT NULL) AS avg_resolution_seconds,
              COALESCE(SUM(total_cost_amount),0) AS total_cost
         FROM failures WHERE organization_id = $1`,
      [org.id],
    );
    const byState = await db.query<{ cycle_state: string; c: string }>(
      'SELECT cycle_state, COUNT(*) AS c FROM failures WHERE organization_id = $1 GROUP BY cycle_state',
      [org.id],
    );
    const attempts = await db.query<{ total: string; succeeded: string; failed: string }>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE outcome = 'succeeded') AS succeeded,
              COUNT(*) FILTER (WHERE outcome = 'failed') AS failed
         FROM failure_attempts WHERE organization_id = $1`,
      [org.id],
    );
    const hypotheses = await db.query<{ decided: string; rejected: string }>(
      `SELECT COUNT(*) FILTER (WHERE status <> 'proposed') AS decided,
              COUNT(*) FILTER (WHERE status = 'rejected') AS rejected
         FROM failure_hypotheses WHERE organization_id = $1`,
      [org.id],
    );
    const agents = await db.query<{ agent_id: string; runs: string; succeeded: string; avg_latency: string | null }>(
      `SELECT r.agent_id, COUNT(*) AS runs,
              COUNT(*) FILTER (WHERE r.status = 'succeeded') AS succeeded,
              AVG(r.latency_ms) AS avg_latency
         FROM agent_runs r JOIN tasks t ON t.id = r.task_id
        WHERE t.organization_id = $1 GROUP BY r.agent_id ORDER BY runs DESC`,
      [org.id],
    );
    const models = await db.query<{ provider: string; model_ref: string | null; calls: string; succeeded: string }>(
      `SELECT provider, model_ref, COUNT(*) AS calls,
              COUNT(*) FILTER (WHERE status = 'succeeded') AS succeeded
         FROM model_calls WHERE organization_id = $1 GROUP BY provider, model_ref ORDER BY calls DESC`,
      [org.id],
    );
    const regression = await db.query<{ cases: string; runs: string; failed_runs: string }>(
      `SELECT (SELECT COUNT(*) FROM regression_cases WHERE organization_id = $1) AS cases,
              (SELECT COUNT(*) FROM regression_runs WHERE organization_id = $1) AS runs,
              (SELECT COUNT(*) FROM regression_runs WHERE organization_id = $1 AND status = 'fail') AS failed_runs`,
      [org.id],
    );
    const templates = await db.query<{
      template: string; missions: string; completed: string; useful: string; feedback: string; avg_seconds: string | null;
    }>(
      `SELECT COALESCE(m.template_key, '(rule planner)') AS template,
              COUNT(DISTINCT m.id) AS missions,
              COUNT(DISTINCT m.id) FILTER (WHERE m.status = 'completed') AS completed,
              COUNT(fb.id) AS feedback,
              COUNT(fb.id) FILTER (WHERE fb.rating = 'useful') AS useful,
              AVG(EXTRACT(EPOCH FROM (m.finished_at - m.started_at))) FILTER (WHERE m.status = 'completed') AS avg_seconds
         FROM missions m
         LEFT JOIN mission_feedback fb ON fb.mission_id = m.id AND fb.organization_id = m.organization_id
        WHERE m.organization_id = $1
        GROUP BY COALESCE(m.template_key, '(rule planner)')`,
      [org.id],
    );

    const f = failures.rows[0]!;
    const a = attempts.rows[0]!;
    const h = hypotheses.rows[0]!;
    const rg = regression.rows[0]!;
    const attemptsTotal = Number(a.total);
    const failuresTotal = Number(f.total);
    return {
      min_sample: METRIC_MIN_SAMPLE,
      note: 'Metrics are computed only from recorded data (failures, attempts, agent_runs, model_calls, regression runs, feedback). Rates with a sample below min_sample are flagged insufficient_data and must not be read as percentages of record.',
      failures: {
        total: failuresTotal,
        resolved: Number(f.resolved),
        recurrent: Number(f.recurrent),
        by_state: Object.fromEntries(byState.rows.map((r) => [r.cycle_state, Number(r.c)])),
        total_cost_amount: f.total_cost,
        avg_resolution_seconds: f.avg_resolution_seconds != null ? Math.round(Number(f.avg_resolution_seconds) * 100) / 100 : null,
        recurrence_rate: rate(failuresTotal > 0 ? Number(f.recurrent) / failuresTotal : null, failuresTotal),
        attempts_per_failure: rate(failuresTotal > 0 ? attemptsTotal / failuresTotal : null, failuresTotal),
      },
      solutions: {
        attempts_total: attemptsTotal,
        attempts_succeeded: Number(a.succeeded),
        attempts_failed: Number(a.failed),
        success_rate: rate(attemptsTotal > 0 ? Number(a.succeeded) / attemptsTotal : null, attemptsTotal),
      },
      hypotheses: {
        decided: Number(h.decided),
        rejected: Number(h.rejected),
        false_hypothesis_rate: rate(Number(h.decided) > 0 ? Number(h.rejected) / Number(h.decided) : null, Number(h.decided)),
      },
      agents: agents.rows.map((r) => ({
        agent_id: r.agent_id,
        runs: Number(r.runs),
        succeeded: Number(r.succeeded),
        success_rate: rate(Number(r.runs) > 0 ? Number(r.succeeded) / Number(r.runs) : null, Number(r.runs)),
        avg_latency_ms: r.avg_latency != null ? Math.round(Number(r.avg_latency)) : null,
      })),
      models: models.rows.map((r) => ({
        provider: r.provider,
        model_ref: r.model_ref,
        calls: Number(r.calls),
        succeeded: Number(r.succeeded),
        success_rate: rate(Number(r.calls) > 0 ? Number(r.succeeded) / Number(r.calls) : null, Number(r.calls)),
      })),
      regression: {
        cases: Number(rg.cases),
        runs: Number(rg.runs),
        failed_runs: Number(rg.failed_runs),
        failure_rate: rate(Number(rg.runs) > 0 ? Number(rg.failed_runs) / Number(rg.runs) : null, Number(rg.runs)),
      },
      templates: templates.rows.map((r) => ({
        template: r.template,
        missions: Number(r.missions),
        completed: Number(r.completed),
        completion_rate: rate(Number(r.missions) > 0 ? Number(r.completed) / Number(r.missions) : null, Number(r.missions)),
        feedback_useful_rate: rate(Number(r.feedback) > 0 ? Number(r.useful) / Number(r.feedback) : null, Number(r.feedback)),
        avg_completed_seconds: r.avg_seconds != null ? Math.round(Number(r.avg_seconds) * 100) / 100 : null,
      })),
    };
  });

  // ---------------- Mission feedback (user_feedback layer) ----------------
  app.post('/v1/missions/:id/feedback', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const body = missionFeedbackSchema.parse(req.body);
    const mission = await db.query<{ id: string; template_key: string | null; status: string }>(
      'SELECT id, template_key, status FROM missions WHERE organization_id = $1 AND id = $2',
      [org.id, id],
    );
    if (!mission.rows[0]) throw err.notFound('Mission not found');
    const rows = await db.query(
      `INSERT INTO mission_feedback (organization_id, mission_id, user_id, rating, reason)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (organization_id, mission_id, user_id)
       DO UPDATE SET rating = $4, reason = $5, created_at = now()
       RETURNING id, rating, reason, created_at`,
      [org.id, id, req.auth!.userId, body.rating, body.reason],
    );
    await db.query(
      `INSERT INTO memories (organization_id, layer, kind, subject_key, content, provenance, created_by)
       VALUES ($1,'user_feedback','mission_feedback',$2,$3,'user',$4)`,
      [
        org.id,
        id,
        JSON.stringify({ rating: body.rating, reason: body.reason, template_key: mission.rows[0].template_key, mission_status: mission.rows[0].status }),
        req.auth!.userId,
      ],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.mission_feedback',
      entityType: 'mission',
      entityId: id,
      metadata: { rating: body.rating },
    });
    reply.status(201);
    const r = rows.rows[0]!;
    return { id: r.id, rating: r.rating, reason: r.reason, created_at: (r.created_at as Date).toISOString() };
  });
}
