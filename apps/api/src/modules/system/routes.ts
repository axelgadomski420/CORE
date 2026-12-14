import type { FastifyInstance } from 'fastify';
import { buildOpenApiSpec } from '@radar/contracts';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Db } from '../../db/pool.js';

export function registerSystemRoutes(app: FastifyInstance, db: Db): void {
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
