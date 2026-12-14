import type { FastifyInstance } from 'fastify';
import { buildOpenApiSpec } from '@radar/contracts';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Env } from '../../config.js';
import type { Db } from '../../db/pool.js';
import { migrationStatus } from '../../db/migrate.js';

export function registerSystemRoutes(app: FastifyInstance, db: Db, env?: Env): void {
  const version = env?.APP_VERSION ?? '0.1.0';
  const commit = env?.GIT_SHA ?? 'dev';

  /**
   * Liveness (Stage 9): no dependencies on purpose — a process that can
   * answer /healthz is alive; dependency health belongs to /readyz.
   * Unversioned paths: probes are deployment tooling, not API contract.
   */
  app.get('/healthz', async () => ({ status: 'ok', version, commit }));

  /**
   * Readiness (Stage 9): ready only when the database answers AND every
   * migration file is applied. Queue metrics are informational (counts and
   * the age of the oldest queued job) — no payloads, no user data.
   */
  app.get('/readyz', async (_req, reply) => {
    let database: 'ok' | 'unavailable' = 'ok';
    let pending: string[] = [];
    let queue: { queued: number; oldest_queued_age_seconds: number | null } = { queued: 0, oldest_queued_age_seconds: null };
    try {
      await db.query('SELECT 1');
      const status = await migrationStatus(db);
      pending = status.filter((s) => !s.applied).map((s) => s.file);
    } catch {
      database = 'unavailable';
    }
    if (database === 'ok' && pending.length === 0) {
      try {
        const q = await db.query<{ queued: number; age: string | null }>(
          `SELECT count(*)::int AS queued,
                  EXTRACT(EPOCH FROM (now() - min(created_at)))::float AS age
             FROM jobs WHERE status = 'queued'`,
        );
        queue = {
          queued: q.rows[0]?.queued ?? 0,
          oldest_queued_age_seconds: q.rows[0]?.age != null ? Math.round(Number(q.rows[0].age)) : null,
        };
      } catch {
        // Queue metrics are informational; a metrics failure never flips
        // readiness on its own (the jobs table exists iff migrations ran).
      }
    }
    const ready = database === 'ok' && pending.length === 0;
    return reply.status(ready ? 200 : 503).send({
      status: ready ? 'ready' : 'not_ready',
      version,
      commit,
      checks: {
        database,
        migrations: { pending },
        queue,
      },
    });
  });

  app.get('/v1/health', async () => {
    try {
      await db.query('SELECT 1');
      return { status: 'ok', db: 'ok', phase: 3, services: { api: 'ok', worker: 'external-process' } };
    } catch {
      return { status: 'degraded', db: 'unavailable', phase: 3 };
    }
  });

  app.get('/v1/openapi.json', async () => buildOpenApiSpec());

  /**
   * Provider registry for RADAR HOME (real registry data, DATABASE.md §2.3).
   * Statuses are honest: Phase 2 implements no provider adapters, so search
   * providers report 'disabled' with the implementation phase in metadata.
   * When the caller is authenticated, per-organization connector rows are
   * merged in (defaulting to the registry status).
   */
  app.get('/v1/status/providers', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query(
      `SELECT p.code, p.name, p.category, p.docs_url, p.auth_method, p.pricing, p.limits,
              p.status AS registry_status, p.last_verified_at, p.metadata,
              c.status AS connector_status
         FROM providers p
         LEFT JOIN connectors c ON c.provider_id = p.id AND c.organization_id = $1
        ORDER BY p.category, p.code`,
      [org.id],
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
        status: p.connector_status ?? p.registry_status,
        last_verified_at: p.last_verified_at,
        metadata: p.metadata,
      })),
    };
  });
}
