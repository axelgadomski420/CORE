import { createProjectSchema, paginationSchema } from '@radar/contracts';
import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Db } from '../../db/pool.js';

export function registerProjectRoutes(app: FastifyInstance, db: Db): void {
  app.post('/v1/projects', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const body = createProjectSchema.parse(req.body);
    const inserted = await db.query(
      `INSERT INTO projects (organization_id, name, description, created_by)
       VALUES ($1, $2, $3, $4) RETURNING id, name, description, status, created_at`,
      [org.id, body.name, body.description ?? '', req.auth!.userId],
    );
    const p = inserted.rows[0]!;
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'project.create',
      entityType: 'project',
      entityId: p.id,
    });
    reply.status(201);
    return {
      id: p.id,
      organization_id: org.id,
      name: p.name,
      description: p.description,
      status: p.status,
      created_at: (p.created_at as Date).toISOString(),
    };
  });

  app.get('/v1/projects', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const page = paginationSchema.parse(req.query);
    const rows = await db.query(
      `SELECT id, name, description, status, created_at FROM projects
        WHERE organization_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [org.id, page.limit],
    );
    return {
      items: rows.rows.map((p) => ({
        id: p.id,
        organization_id: org.id,
        name: p.name,
        description: p.description,
        status: p.status,
        created_at: (p.created_at as Date).toISOString(),
      })),
    };
  });
}
