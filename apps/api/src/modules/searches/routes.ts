import { createSearchSchema, decodeCursor, encodeCursor, paginationSchema } from '@radar/contracts';
import { err } from '@radar/domain';
import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Db } from '../../db/pool.js';

export const SEARCH_PHASE2_NOTICE =
  'Query recorded. Multi-source search execution arrives in Phase 4; no results have been fetched yet.';

interface SearchRow {
  id: string;
  organization_id: string;
  user_id: string;
  project_id: string | null;
  query: string;
  intent: string | null;
  status: string;
  cost_amount: string;
  cost_currency: string;
  created_at: Date;
}

function toDto(row: SearchRow) {
  return {
    id: row.id,
    organization_id: row.organization_id,
    user_id: row.user_id,
    project_id: row.project_id,
    query: row.query,
    intent: row.intent,
    status: row.status,
    cost_amount: row.cost_amount,
    cost_currency: row.cost_currency,
    created_at: row.created_at.toISOString(),
    results: [],
    notice: SEARCH_PHASE2_NOTICE,
  };
}

export function registerSearchRoutes(app: FastifyInstance, db: Db): void {
  app.post('/v1/searches', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const body = createSearchSchema.parse(req.body);
    if (body.project_id) {
      const project = await db.query('SELECT id FROM projects WHERE organization_id = $1 AND id = $2', [
        org.id,
        body.project_id,
      ]);
      if (!project.rows[0]) throw err.validation('Project does not exist in this organization');
    }
    const inserted = await db.query<SearchRow>(
      `INSERT INTO searches (organization_id, user_id, project_id, query, planner, status)
       VALUES ($1, $2, $3, $4, $5, 'recorded') RETURNING *`,
      [
        org.id,
        req.auth!.userId,
        body.project_id ?? null,
        body.query,
        JSON.stringify({
          phase: 2,
          categories: body.categories ?? [],
          region: body.region ?? null,
          languages: body.languages ?? [],
          execution: 'deferred_to_phase_4',
        }),
      ],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'search.record',
      entityType: 'search',
      entityId: inserted.rows[0]!.id,
    });
    reply.status(201);
    return toDto(inserted.rows[0]!);
  });

  app.get('/v1/searches', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const page = paginationSchema.parse(req.query);
    const cursor = page.cursor ? decodeCursor(page.cursor) : null;
    const rows = await db.query<SearchRow>(
      `SELECT * FROM searches
        WHERE organization_id = $1
          AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC, id DESC
        LIMIT $4`,
      [org.id, cursor?.c ?? null, cursor?.i ?? null, page.limit + 1],
    );
    const items = rows.rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return {
      items: items.map(toDto),
      next_cursor:
        rows.rows.length > page.limit && last ? encodeCursor(last.created_at.toISOString(), last.id) : null,
    };
  });

  app.get('/v1/searches/:id', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    const rows = await db.query<SearchRow>('SELECT * FROM searches WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!rows.rows[0]) throw err.notFound('Search not found');
    return toDto(rows.rows[0]);
  });
}
