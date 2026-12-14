import { createWatchSchema, executeSearchSchema } from '@radar/contracts';
import { err } from '@radar/domain';
import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Env } from '../../config.js';
import type { Db } from '../../db/pool.js';
import { runSearchExecution, verifyProviders } from './service.js';

/**
 * Stage 5 INTELLIGENCE routes: real search execution (/v1/search),
 * provider registry with health evidence, knowledge entities and
 * RADAR WATCH monitors. Every response carries provenance; provider
 * failures are outcomes, not silent gaps.
 */

interface ResultRow {
  id: string;
  title: string;
  url: string;
  domain: string;
  published_at: Date | null;
  fetched_at: Date;
  snippet: string;
  category: string;
  verification_status: string;
  relevance_score: string;
  score_breakdown: Record<string, number>;
  is_primary_source: boolean;
  provider_code: string | null;
}

async function searchDetail(db: Db, orgId: string, searchId: string) {
  const search = await db.query(
    'SELECT * FROM searches WHERE organization_id = $1 AND id = $2',
    [orgId, searchId],
  );
  if (!search.rows[0]) throw err.notFound('Search not found');
  const results = await db.query<ResultRow>(
    `SELECT r.*, p.code AS provider_code FROM search_results r
       LEFT JOIN providers p ON p.id = r.provider_id
      WHERE r.search_id = $1 ORDER BY r.relevance_score DESC`,
    [searchId],
  );
  const claims = await db.query(
    `SELECT c.id, c.statement, c.field_key, c.claim_type, c.status, c.confidence,
            COALESCE(json_agg(json_build_object('fragment', ci.fragment, 'locator', ci.locator, 'search_result_id', ci.search_result_id)) FILTER (WHERE ci.id IS NOT NULL), '[]') AS citations
       FROM claims c LEFT JOIN citations ci ON ci.claim_id = c.id
      WHERE c.search_id = $1 GROUP BY c.id ORDER BY c.created_at ASC`,
    [searchId],
  );
  const s = search.rows[0];
  return {
    id: s.id,
    query: s.query,
    intent: s.intent,
    status: s.status,
    planner: s.planner,
    created_at: (s.created_at as Date).toISOString(),
    results: results.rows.map((r) => ({
      id: r.id,
      title: r.title,
      url: r.url,
      domain: r.domain,
      published_at: r.published_at ? r.published_at.toISOString() : null,
      fetched_at: r.fetched_at.toISOString(),
      snippet: r.snippet,
      category: r.category,
      provider: r.provider_code ?? 'unknown',
      verification_status: r.verification_status,
      relevance_score: Number(r.relevance_score),
      score_breakdown: r.score_breakdown,
      is_primary_source: r.is_primary_source,
    })),
    claims: claims.rows.map((c) => ({
      id: c.id,
      statement: c.statement,
      field_key: c.field_key,
      claim_type: c.claim_type,
      status: c.status,
      confidence: Number(c.confidence),
      citations: c.citations,
    })),
  };
}

export function registerIntelligenceRoutes(app: FastifyInstance, db: Db, env: Env): void {
  // ---------------------------------------------------------- search
  app.post('/v1/search', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const body = executeSearchSchema.parse(req.body);
    if (body.project_id) {
      const project = await db.query('SELECT id FROM projects WHERE organization_id = $1 AND id = $2', [org.id, body.project_id]);
      if (!project.rows[0]) throw err.validation('Project does not exist in this organization');
    }
    const { searchId, executed } = await runSearchExecution(db, env, {
      organizationId: org.id,
      userId: req.auth!.userId,
      projectId: body.project_id ?? null,
      query: body.query,
    });
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'search.execute',
      entityType: 'search',
      entityId: searchId,
      metadata: {
        kind: executed.plan.kind,
        providers: executed.outcomes.map((o) => ({ provider: o.providerId, status: o.status })),
        results: executed.results.length,
        duplicates_removed: executed.duplicatesRemoved,
      },
    });
    reply.status(201);
    const detail = await searchDetail(db, org.id, searchId);
    return {
      ...detail,
      provider_statuses: executed.outcomes.map((o) => ({
        provider: o.providerId,
        status: o.status,
        error: o.error ?? null,
        latency_ms: o.latencyMs,
        results: o.results.length,
      })),
      unavailable: executed.plan.unavailable,
      duplicates_removed: executed.duplicatesRemoved,
    };
  });

  app.get('/v1/search/:id', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    return searchDetail(db, org.id, id);
  });

  // ---------------------------------------------------------- providers
  app.get('/v1/providers', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    void org;
    const rows = await db.query(
      `SELECT p.code, p.name, p.category, p.docs_url, p.auth_method, p.pricing, p.limits,
              p.status, p.last_verified_at, p.last_checked_at, p.metadata,
              (SELECT json_build_object('ok', h.ok, 'checked_at', h.checked_at, 'latency_ms', h.latency_ms, 'error', h.error)
                 FROM provider_health h WHERE h.provider_id = p.id ORDER BY h.checked_at DESC LIMIT 1) AS latest_health
         FROM providers p ORDER BY p.category, p.code`,
    );
    return {
      items: rows.rows.map((p) => ({
        code: p.code,
        name: p.name,
        category: p.category,
        docs_url: p.docs_url,
        auth_method: p.auth_method,
        pricing: p.pricing,
        limits: p.limits,
        status: p.status,
        last_verified_at: p.last_verified_at,
        last_checked_at: p.last_checked_at ? (p.last_checked_at as Date).toISOString() : null,
        latest_health: p.latest_health,
        metadata: p.metadata,
      })),
    };
  });

  app.post('/v1/providers/verify', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const records = await verifyProviders(db, env);
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'providers.verify',
      entityType: 'provider',
      metadata: { outcomes: records.map((r) => ({ provider: r.provider, ok: r.ok, status: r.status_after })) },
    });
    return { items: records };
  });

  // ---------------------------------------------------------- knowledge
  app.get('/v1/knowledge/entities', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const query = req.query as { q?: string; type?: string; limit?: string };
    const q = (query.q ?? '').trim();
    const limit = Math.min(Number(query.limit ?? 25) || 25, 100);
    const rows = q
      ? await db.query(
          `SELECT *, similarity(name, $2) AS sim FROM entities
            WHERE organization_id = $1 AND ($3::text IS NULL OR type = $3)
              AND (name ILIKE '%' || $2 || '%' OR similarity(name, $2) > 0.2
                   OR identifiers::text ILIKE '%' || $2 || '%' OR attributes::text ILIKE '%' || $2 || '%')
            ORDER BY sim DESC, updated_at DESC LIMIT $4`,
          [org.id, q, query.type ?? null, limit],
        )
      : await db.query(
          `SELECT *, 0 AS sim FROM entities WHERE organization_id = $1 AND ($2::text IS NULL OR type = $2)
            ORDER BY updated_at DESC LIMIT $3`,
          [org.id, query.type ?? null, limit],
        );
    return {
      items: rows.rows.map((e) => ({
        id: e.id,
        type: e.type,
        name: e.name,
        identifiers: e.identifiers,
        attributes: e.attributes,
        provenance: e.provenance,
        updated_at: (e.updated_at as Date).toISOString(),
      })),
      search_method: 'full_text_trigram',
      note: 'No embeddings in Stage 5: no embedding model is configured; pgvector stays reserved for a future stage.',
    };
  });

  app.get('/v1/knowledge/entities/:id', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    const entity = await db.query('SELECT * FROM entities WHERE organization_id = $1 AND id = $2', [org.id, id]);
    if (!entity.rows[0]) throw err.notFound('Entity not found');
    const relations = await db.query(
      `SELECT r.id, r.type, r.confidence, r.provenance,
              r.from_entity_id, r.to_entity_id,
              fe.name AS from_name, te.name AS to_name
         FROM relations r
         JOIN entities fe ON fe.id = r.from_entity_id
         JOIN entities te ON te.id = r.to_entity_id
        WHERE r.organization_id = $1 AND (r.from_entity_id = $2 OR r.to_entity_id = $2)`,
      [org.id, id],
    );
    const e = entity.rows[0];
    return {
      id: e.id,
      type: e.type,
      name: e.name,
      identifiers: e.identifiers,
      attributes: e.attributes,
      provenance: e.provenance,
      created_at: (e.created_at as Date).toISOString(),
      updated_at: (e.updated_at as Date).toISOString(),
      relations: relations.rows,
    };
  });

  // ---------------------------------------------------------- WATCH
  const watchDto = (w: Record<string, unknown>) => ({
    id: w.id,
    type: w.type,
    target_ref: w.target_ref,
    title: w.title,
    schedule_minutes: w.schedule_minutes,
    significance_threshold: Number(w.significance_threshold),
    status: w.status,
    cost_per_run: w.cost_per_run,
    last_run_at: w.last_run_at ? (w.last_run_at as Date).toISOString() : null,
    next_run_at: (w.next_run_at as Date).toISOString(),
    last_hash: w.last_hash,
    last_error: w.last_error,
    created_at: (w.created_at as Date).toISOString(),
  });

  async function loadWatch(orgId: string, id: string) {
    const rows = await db.query('SELECT * FROM watches WHERE organization_id = $1 AND id = $2', [orgId, id]);
    if (!rows.rows[0]) throw err.notFound('Watch not found');
    return rows.rows[0] as Record<string, unknown>;
  }

  app.post('/v1/watch', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const body = createWatchSchema.parse(req.body);
    if (body.type !== 'registry_nip' && !/^https?:\/\//i.test(body.target_ref)) {
      throw err.validation('Watch target for url/rss must be an http(s) URL');
    }
    if (body.project_id) {
      const project = await db.query('SELECT id FROM projects WHERE organization_id = $1 AND id = $2', [org.id, body.project_id]);
      if (!project.rows[0]) throw err.validation('Project does not exist in this organization');
    }
    const inserted = await db.query(
      `INSERT INTO watches (organization_id, user_id, project_id, type, target_ref, title, schedule_minutes, significance_threshold)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [org.id, req.auth!.userId, body.project_id ?? null, body.type, body.target_ref, body.title, body.schedule_minutes, body.significance_threshold],
    );
    await writeAudit(db, {
      organizationId: org.id, userId: req.auth!.userId, action: 'watch.create',
      entityType: 'watch', entityId: inserted.rows[0].id,
      metadata: { type: body.type, schedule_minutes: body.schedule_minutes },
    });
    reply.status(201);
    return watchDto(inserted.rows[0]);
  });

  app.get('/v1/watch', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query('SELECT * FROM watches WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100', [org.id]);
    return { items: rows.rows.map(watchDto) };
  });

  app.get('/v1/watch/:id', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    return watchDto(await loadWatch(org.id, id));
  });

  app.post('/v1/watch/:id/pause', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    await loadWatch(org.id, id);
    const updated = await db.query(`UPDATE watches SET status = 'paused' WHERE id = $1 RETURNING *`, [id]);
    return watchDto(updated.rows[0]);
  });

  app.post('/v1/watch/:id/resume', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    await loadWatch(org.id, id);
    const updated = await db.query(
      `UPDATE watches SET status = 'active', next_run_at = now() WHERE id = $1 RETURNING *`,
      [id],
    );
    return watchDto(updated.rows[0]);
  });

  app.post('/v1/watch/:id/check', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const { id } = req.params as { id: string };
    await loadWatch(org.id, id);
    const job = await db.query(
      `INSERT INTO jobs (type, payload, organization_id, idempotency_key)
       VALUES ('watch.check', $1, $2, $3)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [JSON.stringify({ watch_id: id }), org.id, `watch-check:${id}:${Date.now()}`],
    );
    reply.status(202);
    return { enqueued: true, job_id: job.rows[0]?.id ?? null };
  });

  app.get('/v1/watch/:id/alerts', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    await loadWatch(org.id, id);
    const rows = await db.query(
      `SELECT a.*, ('Change detected: ' || w.target_ref) AS title
         FROM alerts a JOIN watches w ON w.id = a.watch_id
        WHERE a.watch_id = $1 ORDER BY a.created_at DESC LIMIT 100`,
      [id],
    );
    return { items: rows.rows };
  });

  app.get('/v1/watch/:id/snapshots', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    await loadWatch(org.id, id);
    const rows = await db.query(
      'SELECT id, content_hash, summary, fetched_at FROM watch_snapshots WHERE watch_id = $1 ORDER BY fetched_at DESC LIMIT 100',
      [id],
    );
    return { items: rows.rows };
  });

  app.get('/v1/alerts', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query(
      `SELECT a.*, ('Change detected: ' || w.target_ref) AS title
         FROM alerts a JOIN watches w ON w.id = a.watch_id
        WHERE a.organization_id = $1 ORDER BY a.created_at DESC LIMIT 100`,
      [org.id],
    );
    return { items: rows.rows };
  });
}
