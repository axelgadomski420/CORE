import { createMissionSchema, decodeCursor, encodeCursor, paginationSchema } from '@radar/contracts';
import { PHASE2_MISSION_TRANSITIONS, err } from '@radar/domain';
import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import { withTransaction, type Db } from '../../db/pool.js';

interface MissionRow {
  id: string;
  organization_id: string;
  project_id: string | null;
  user_id: string;
  goal: string;
  status: string;
  plan: unknown;
  budget_amount: string | null;
  budget_currency: string | null;
  cost_spent: string;
  autonomy_level: string;
  cancel_requested_at: Date | null;
  created_at: Date;
  finished_at: Date | null;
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
    finished_at: m.finished_at ? m.finished_at.toISOString() : null,
  };
}

export function registerMissionRoutes(app: FastifyInstance, db: Db): void {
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

    const dto = await withTransaction(db, async (client) => {
      const inserted = await client.query<MissionRow>(
        `INSERT INTO missions (organization_id, project_id, user_id, goal, status, budget_amount, budget_currency, autonomy_level)
         VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7) RETURNING *`,
        [
          org.id,
          body.project_id ?? null,
          req.auth!.userId,
          body.goal,
          body.budget?.amount ?? null,
          body.budget?.currency ?? null,
          body.autonomy,
        ],
      );
      const mission = inserted.rows[0]!;
      // Foundation queue entry: the Phase 2 worker acknowledges skeleton jobs
      // without planning or executing the mission (NEXUS is Phase 3). The job
      // exists so heartbeat/cancellation plumbing is real and tested.
      await client.query(
        `INSERT INTO jobs (type, payload, organization_id, mission_id, idempotency_key)
         VALUES ('mission.skeleton', $1, $2, $3, $4)`,
        [JSON.stringify({ mission_id: mission.id }), org.id, mission.id, `mission-skeleton:${mission.id}`],
      );
      const missionDto = {
        ...toDto(mission),
        notice:
          'Mission created as a draft skeleton. NEXUS planning and execution arrive in Phase 3; nothing has been searched or executed.',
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
      `SELECT id, agent_id, status, attempt, error, created_at FROM tasks WHERE mission_id = $1 ORDER BY created_at ASC`,
      [id],
    );
    return {
      ...toDto(rows.rows[0]),
      tasks: tasks.rows.map((t) => ({
        id: t.id,
        agent_id: t.agent_id,
        status: t.status,
        attempt: t.attempt,
        error: t.error,
        created_at: (t.created_at as Date).toISOString(),
      })),
    };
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
      const allowed = PHASE2_MISSION_TRANSITIONS[mission.status] ?? [];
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
        `UPDATE tasks SET status = 'cancelled' WHERE mission_id = $1 AND status IN ('queued','running')`,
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
}
