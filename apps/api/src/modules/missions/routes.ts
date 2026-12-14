import { randomUUID } from 'node:crypto';
import { createMissionSchema, decodeCursor, encodeCursor, paginationSchema } from '@radar/contracts';
import { MISSION_TRANSITIONS, err } from '@radar/domain';
import {
  INTENTS,
  INTENT_AGENTS,
  buildPlan,
  executionBlocked,
  getOrgSettings,
  type MissionPlan,
} from '@radar/agents';
import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Env } from '../../config.js';
import { withTransaction, type Db } from '../../db/pool.js';
import { buildRouter, getActiveStrategy } from '../../nexus.js';

interface MissionRow {
  id: string;
  organization_id: string;
  project_id: string | null;
  user_id: string;
  goal: string;
  status: string;
  plan: MissionPlan | null;
  budget_amount: string | null;
  budget_currency: string | null;
  cost_spent: string;
  autonomy_level: string;
  cancel_requested_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  report: unknown;
}

function toDto(m: MissionRow) {
  return {
    id: m.id,
    organization_id: m.organization_id,
    project_id: m.project_id,
    user_id: m.user_id,
    goal: m.goal,
    status: m.status,
    plan: m.plan ?? null,
    budget_amount: m.budget_amount,
    budget_currency: m.budget_currency,
    cost_spent: m.cost_spent,
    autonomy_level: m.autonomy_level,
    cancel_requested_at: m.cancel_requested_at ? m.cancel_requested_at.toISOString() : null,
    created_at: m.created_at.toISOString(),
    started_at: m.started_at ? m.started_at.toISOString() : null,
    finished_at: m.finished_at ? m.finished_at.toISOString() : null,
    report: m.report ?? null,
  };
}

export async function enqueueMissionRun(db: Db, organizationId: string, missionId: string): Promise<void> {
  await db.query(
    `INSERT INTO jobs (type, payload, organization_id, mission_id, idempotency_key)
     VALUES ('mission.run', $1, $2, $3, $4)`,
    [JSON.stringify({ mission_id: missionId }), organizationId, missionId, `mission-run:${missionId}:${randomUUID()}`],
  );
}

export function registerMissionRoutes(app: FastifyInstance, db: Db, env: Env): void {
  app.post('/v1/missions', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const idempotencyKey = req.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw err.validation('Idempotency-Key header is required for mission creation (8-128 chars)');
    }
    const body = createMissionSchema.parse(req.body);

    const replay = await db.query<{ response_status: number; response_body: unknown }>(
      `SELECT response_status, response_body FROM idempotency_keys
        WHERE organization_id = $1 AND user_id = $2 AND key = $3 AND endpoint = 'POST /v1/missions'`,
      [org.id, req.auth!.userId, idempotencyKey],
    );
    if (replay.rows[0]) {
      reply.status(replay.rows[0].response_status);
      return replay.rows[0].response_body;
    }

    if (body.project_id) {
      const project = await db.query('SELECT id FROM projects WHERE organization_id = $1 AND id = $2', [
        org.id,
        body.project_id,
      ]);
      if (!project.rows[0]) throw err.validation('Project does not exist in this organization');
    }

    // PLANNER (Phase 3): the deterministic rule-based plan is always built.
    // When the model router is configured, intent classification may be
    // enriched by a model; any router failure falls back to the rule plan —
    // the mission never fails and never pretends the model planned it.
    const strategy = await getActiveStrategy(db, org.id);
    let plan = buildPlan({ goal: body.goal, strategy: strategy.config, strategyVersion: strategy.version });
    const router = buildRouter(db, env, { organizationId: org.id, agentId: 'PLANNER' });
    if (router.configured) {
      try {
        const result = await router.chat({
          purpose: 'intent_classification',
          dataClass: 'user',
          maxTokens: 128,
          requiresJson: true,
          messages: [
            {
              role: 'system',
              content: `Classify the research goal into exactly one intent from: ${INTENTS.join(', ')}. Reply with JSON only: {"intent":"<intent>"}`,
            },
            { role: 'user', content: body.goal },
          ],
          validate: (text) => {
            try {
              const parsed = JSON.parse(text) as { intent?: string };
              return typeof parsed.intent === 'string' && (INTENTS as readonly string[]).includes(parsed.intent);
            } catch {
              return false;
            }
          },
        });
        const parsed = JSON.parse(result.text) as { intent: (typeof INTENTS)[number] };
        plan = buildPlan({
          goal: body.goal,
          strategy: strategy.config,
          strategyVersion: strategy.version,
          intentOverride: { intent: parsed.intent, agent: INTENT_AGENTS[parsed.intent], provenance: `model:${result.model}` },
        });
      } catch {
        // Router unavailable / over budget / invalid output: rule plan stands.
      }
    }

    const dto = await withTransaction(db, async (client) => {
      const inserted = await client.query<MissionRow>(
        `INSERT INTO missions (organization_id, project_id, user_id, goal, status, plan, budget_amount, budget_currency, autonomy_level)
         VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8) RETURNING *`,
        [
          org.id,
          body.project_id ?? null,
          req.auth!.userId,
          body.goal,
          JSON.stringify(plan),
          body.budget?.amount ?? null,
          body.budget?.currency ?? null,
          body.autonomy,
        ],
      );
      const mission = inserted.rows[0]!;
      for (const [index, step] of plan.steps.entries()) {
        await client.query(
          `INSERT INTO tasks (mission_id, organization_id, agent_id, status, step_key, step_order, input)
           VALUES ($1, $2, $3, 'queued', $4, $5, $6)`,
          [
            mission.id,
            org.id,
            step.agent_id,
            step.key,
            index,
            JSON.stringify({
              kind: step.kind,
              key: step.key,
              title: step.title,
              requires_approval: step.requires_approval,
              context: step.input,
            }),
          ],
        );
      }
      const missionDto = {
        ...toDto(mission),
        notice:
          plan.provenance === 'rule_based'
            ? 'Plan created by the deterministic rule-based planner (provenance: rule_based). Approve the plan, then start the mission. Provider-dependent steps stay blocked until Phase 4 adapters exist — nothing is faked.'
            : `Plan created with model enrichment (provenance: ${plan.provenance}); the rule-based planner remains the fallback. Approve the plan, then start the mission.`,
        requires_approval: true,
      };
      await client.query(
        `INSERT INTO idempotency_keys (organization_id, user_id, key, endpoint, response_status, response_body)
         VALUES ($1, $2, $3, 'POST /v1/missions', 201, $4)`,
        [org.id, req.auth!.userId, idempotencyKey, JSON.stringify(missionDto)],
      );
      await writeAudit(client, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: 'mission.create',
        entityType: 'mission',
        entityId: mission.id,
        metadata: { intent: plan.intent, provenance: plan.provenance, steps: plan.steps.length },
      });
      return missionDto;
    });
    reply.status(201);
    return dto;
  });

  app.get('/v1/missions', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const page = paginationSchema.parse(req.query);
    const cursor = page.cursor ? decodeCursor(page.cursor) : null;
    const rows = await db.query<MissionRow>(
      `SELECT * FROM missions
        WHERE organization_id = $1
          AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC, id DESC LIMIT $4`,
      [org.id, cursor?.c ?? null, cursor?.i ?? null, page.limit + 1],
    );
    const items = rows.rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return {
      items: items.map(toDto),
      next_cursor: rows.rows.length > page.limit && last ? encodeCursor(last.created_at.toISOString(), last.id) : null,
    };
  });

  app.get('/v1/missions/:id', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    const rows = await db.query<MissionRow>('SELECT * FROM missions WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!rows.rows[0]) throw err.notFound('Mission not found');
    const tasks = await db.query(
      `SELECT id, agent_id, status, step_key, step_order, input, output, attempt, error, blocked_reason, created_at, finished_at
         FROM tasks WHERE mission_id = $1 ORDER BY step_order ASC, created_at ASC`,
      [id],
    );
    const runs = await db.query(
      `SELECT r.id, r.task_id, r.agent_id, r.status, r.cost_amount, r.latency_ms, r.error, r.created_at
         FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE t.mission_id = $1 ORDER BY r.created_at ASC`,
      [id],
    );
    return {
      ...toDto(rows.rows[0]),
      tasks: tasks.rows.map((t) => ({
        id: t.id,
        agent_id: t.agent_id,
        status: t.status,
        step_key: t.step_key,
        step_order: t.step_order,
        kind: (t.input as { kind?: string })?.kind ?? null,
        title: (t.input as { title?: string })?.title ?? null,
        requires_approval: (t.input as { requires_approval?: boolean })?.requires_approval ?? false,
        output: t.output,
        attempt: t.attempt,
        error: t.error,
        blocked_reason: t.blocked_reason,
        created_at: (t.created_at as Date).toISOString(),
        finished_at: t.finished_at ? (t.finished_at as Date).toISOString() : null,
      })),
      agent_runs: runs.rows.map((r) => ({
        id: r.id,
        task_id: r.task_id,
        agent_id: r.agent_id,
        status: r.status,
        cost_amount: r.cost_amount,
        latency_ms: r.latency_ms,
        error: r.error,
        created_at: (r.created_at as Date).toISOString(),
      })),
    };
  });

  app.get('/v1/missions/:id/report', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    const rows = await db.query<MissionRow>('SELECT * FROM missions WHERE organization_id = $1 AND id = $2', [org.id, id]);
    const mission = rows.rows[0];
    if (!mission) throw err.notFound('Mission not found');
    if (!mission.report) throw err.notFound('Mission report is not ready yet');
    return { mission_id: mission.id, status: mission.status, report: mission.report };
  });

  app.post('/v1/missions/:id/approve-plan', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const dto = await withTransaction(db, async (client) => {
      const rows = await client.query<MissionRow>(
        'SELECT * FROM missions WHERE organization_id = $1 AND id = $2 FOR UPDATE',
        [org.id, id],
      );
      const mission = rows.rows[0];
      if (!mission) throw err.notFound('Mission not found');
      if (mission.status === 'planned' && mission.plan?.plan_approved) return toDto(mission);
      if (mission.status !== 'draft') {
        throw err.conflict(`Mission in status '${mission.status}' cannot have its plan approved`);
      }
      const plan: MissionPlan = { ...(mission.plan as MissionPlan), plan_approved: true };
      const updated = await client.query<MissionRow>(
        `UPDATE missions SET status = 'planned', plan = $2 WHERE id = $1 RETURNING *`,
        [id, JSON.stringify(plan)],
      );
      await writeAudit(client, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: 'mission.approve_plan',
        entityType: 'mission',
        entityId: id,
      });
      return toDto(updated.rows[0]!);
    });
    return dto;
  });

  app.post('/v1/missions/:id/start', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const blocked = await executionBlocked(db, org.id);
    if (blocked) throw err.killSwitchActive();
    const settings = await getOrgSettings(db, org.id);
    const dto = await withTransaction(db, async (client) => {
      const rows = await client.query<MissionRow>(
        'SELECT * FROM missions WHERE organization_id = $1 AND id = $2 FOR UPDATE',
        [org.id, id],
      );
      const mission = rows.rows[0];
      if (!mission) throw err.notFound('Mission not found');
      if (mission.status === 'draft') {
        throw err.approvalRequired('The mission plan has not been approved yet (POST /v1/missions/:id/approve-plan)');
      }
      if (mission.status === 'paused') {
        // Resume after a pause (kill switch released / autonomy raised).
      } else if (mission.status !== 'planned') {
        throw err.conflict(`Mission in status '${mission.status}' cannot be started`);
      }
      if (settings.autonomy_level === 1) {
        throw err.conflict('Autonomy level 1 is planning-only: raise the autonomy level to run missions');
      }
      const updated = await client.query<MissionRow>(
        `UPDATE missions SET status = 'running', started_at = COALESCE(started_at, now()), finished_at = NULL
          WHERE id = $1 RETURNING *`,
        [id],
      );
      await enqueueMissionRun(client as unknown as Db, org.id, id);
      await writeAudit(client, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: 'mission.start',
        entityType: 'mission',
        entityId: id,
      });
      return toDto(updated.rows[0]!);
    });
    return dto;
  });

  app.post('/v1/missions/:id/cancel', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    const dto = await withTransaction(db, async (client) => {
      const rows = await client.query<MissionRow>(
        'SELECT * FROM missions WHERE organization_id = $1 AND id = $2 FOR UPDATE',
        [org.id, id],
      );
      const mission = rows.rows[0];
      if (!mission) throw err.notFound('Mission not found');
      const allowed = MISSION_TRANSITIONS[mission.status] ?? [];
      if (!allowed.includes('cancelled')) {
        throw err.conflict(`Mission in status '${mission.status}' cannot be cancelled`);
      }
      const updated = await client.query<MissionRow>(
        `UPDATE missions SET status = 'cancelled', cancel_requested_at = now(), finished_at = now()
          WHERE id = $1 RETURNING *`,
        [id],
      );
      await client.query(
        `UPDATE jobs SET status = 'cancelled', cancel_requested_at = now()
          WHERE mission_id = $1 AND status IN ('queued','running')`,
        [id],
      );
      await client.query(
        `UPDATE tasks SET status = 'cancelled', finished_at = now()
          WHERE mission_id = $1 AND status IN ('queued','running','awaiting_approval')`,
        [id],
      );
      await writeAudit(client, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: 'mission.cancel',
        entityType: 'mission',
        entityId: id,
      });
      return toDto(updated.rows[0]!);
    });
    return dto;
  });

  /**
   * SSE progress stream (RADAR_API.md §5). Events carry only what the
   * mission owner can already read via REST. Polls the database (the
   * worker is a separate process), supports Last-Event-ID resume by
   * replaying the current snapshot, and closes on terminal status.
   */
  app.get('/v1/missions/:id/events', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    const exists = await db.query('SELECT id FROM missions WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!exists.rows[0]) throw err.notFound('Mission not found');

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let eventId = 0;
    let lastSnapshot = '';
    let closed = false;
    const send = (event: string, data: unknown) => {
      if (closed || raw.writableEnded) return;
      eventId += 1;
      raw.write(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const snapshot = async (): Promise<{ status: string; data: Record<string, unknown> } | null> => {
      const m = await db.query<{ status: string; cost_spent: string }>(
        'SELECT status, cost_spent FROM missions WHERE id = $1',
        [id],
      );
      if (!m.rows[0]) return null;
      const tasks = await db.query<{ id: string; agent_id: string; status: string }>(
        'SELECT id, agent_id, status FROM tasks WHERE mission_id = $1 ORDER BY step_order ASC',
        [id],
      );
      const approvals = await db.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM approvals WHERE mission_id = $1 AND status = 'pending'",
        [id],
      );
      return {
        status: m.rows[0].status,
        data: {
          mission_id: id,
          status: m.rows[0].status,
          cost_spent: m.rows[0].cost_spent,
          tasks: tasks.rows,
          pending_approvals: Number(approvals.rows[0]?.count ?? 0),
        },
      };
    };

    const tick = async () => {
      if (closed) return;
      try {
        const snap = await snapshot();
        if (!snap) {
          closed = true;
          raw.end();
          return;
        }
        const serialized = JSON.stringify(snap.data);
        if (serialized !== lastSnapshot) {
          lastSnapshot = serialized;
          send('mission.status', snap.data);
          if (Number(snap.data.pending_approvals) > 0) send('approval.required', snap.data);
        }
        if (['completed', 'failed', 'cancelled', 'budget_exceeded'].includes(snap.status)) {
          if (snap.status === 'completed') send('report.ready', snap.data);
          closed = true;
          raw.end();
        }
      } catch {
        closed = true;
        raw.end();
      }
    };

    await tick();
    const interval = setInterval(() => void tick(), 400);
    const heartbeat = setInterval(() => {
      if (!closed && !raw.writableEnded) raw.write(': heartbeat\n\n');
    }, 15_000);
    raw.on('close', () => {
      closed = true;
      clearInterval(interval);
      clearInterval(heartbeat);
    });
  });
}
