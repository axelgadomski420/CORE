import {
  createApiKeySchema,
  createIntegrationAppSchema,
  createMissionSchema,
  createWatchSchema,
  createWebhookSchema,
  decodeCursor,
  encodeCursor,
  executeSearchSchema,
  paginationSchema,
} from '@radar/contracts';
import { encryptSecret, err, generateApiKey, generateWebhookSecret } from '@radar/domain';
import { agentRegistry, buildPlan, contractToDto } from '@radar/agents';
import type { FastifyInstance } from 'fastify';
import { verifyAuditChain, writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Env } from '../../config.js';
import { withTransaction, type Db } from '../../db/pool.js';
import { getActiveStrategy } from '../../nexus.js';
import { runSearchExecution } from '../intelligence/service.js';
import { requireApiKey } from './service.js';

/**
 * Stage 8 INTEGRATION READY routes.
 *
 * Two disjoint surfaces:
 *  - Management (session cookie + org role, /v1/integrations/*): apps,
 *    API keys (secret shown once), webhooks (signing secret shown once),
 *    delivery statuses. API keys can NEVER call these (guard in
 *    service.ts) — key management is a sensitive surface.
 *  - Integration API (Bearer API key, /v1/integration/*): the stable,
 *    scope-fenced surfaces a future external app/SDK consumes. Every
 *    query is pinned to the key's organization; there is no way to name
 *    another organization.
 */

interface AppRow {
  id: string;
  organization_id: string;
  name: string;
  description: string;
  status: string;
  created_at: Date;
}

interface KeyRow {
  id: string;
  app_id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  rate_limit_per_minute: number;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  usage_count: string;
  created_at: Date;
}

const appDto = (a: AppRow) => ({
  id: a.id,
  organization_id: a.organization_id,
  name: a.name,
  description: a.description,
  status: a.status,
  created_at: a.created_at.toISOString(),
});

const keyDto = (k: KeyRow) => ({
  id: k.id,
  app_id: k.app_id,
  name: k.name,
  key_prefix: k.key_prefix,
  scopes: k.scopes,
  rate_limit_per_minute: k.rate_limit_per_minute,
  expires_at: k.expires_at ? k.expires_at.toISOString() : null,
  revoked_at: k.revoked_at ? k.revoked_at.toISOString() : null,
  last_used_at: k.last_used_at ? k.last_used_at.toISOString() : null,
  usage_count: Number(k.usage_count),
  created_at: k.created_at.toISOString(),
});

interface WebhookRow {
  id: string;
  app_id: string;
  name: string;
  url: string;
  event_types: string[];
  status: string;
  created_at: Date;
}

const webhookDto = (w: WebhookRow) => ({
  id: w.id,
  app_id: w.app_id,
  name: w.name,
  url: w.url,
  event_types: w.event_types,
  status: w.status,
  created_at: w.created_at.toISOString(),
});

export function registerIntegrationRoutes(app: FastifyInstance, db: Db, env: Env): void {
  // NOTE: the API-key fence hook (registerApiKeyGuard) is registered in
  // app.ts BEFORE all modules, because Fastify applies hooks only to
  // routes registered afterwards in the same context.

  // ================= Management (session auth) =================

  app.post('/v1/integrations/apps', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'admin');
    const body = createIntegrationAppSchema.parse(req.body);
    const inserted = await db.query<AppRow>(
      `INSERT INTO integration_apps (organization_id, name, description, created_by)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [org.id, body.name, body.description, req.auth!.userId],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'integration.app.create',
      entityType: 'integration_app',
      entityId: inserted.rows[0]!.id,
      metadata: { name: body.name },
    });
    reply.status(201);
    return appDto(inserted.rows[0]!);
  });

  app.get('/v1/integrations/apps', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query<AppRow & { key_count: string; webhook_count: string }>(
      `SELECT a.*,
              (SELECT COUNT(*) FROM api_keys k WHERE k.app_id = a.id) AS key_count,
              (SELECT COUNT(*) FROM webhooks w WHERE w.app_id = a.id) AS webhook_count
         FROM integration_apps a
        WHERE a.organization_id = $1 ORDER BY a.created_at DESC`,
      [org.id],
    );
    return {
      items: rows.rows.map((a) => ({ ...appDto(a), key_count: Number(a.key_count), webhook_count: Number(a.webhook_count) })),
    };
  });

  async function loadApp(orgId: string, appId: string): Promise<AppRow> {
    const rows = await db.query<AppRow>('SELECT * FROM integration_apps WHERE organization_id = $1 AND id = $2', [orgId, appId]);
    if (!rows.rows[0]) throw err.notFound('Integration app not found');
    return rows.rows[0];
  }

  app.post('/v1/integrations/apps/:id/disable', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    await loadApp(org.id, id);
    const updated = await db.query<AppRow>(`UPDATE integration_apps SET status = 'disabled' WHERE id = $1 RETURNING *`, [id]);
    await writeAudit(db, {
      organizationId: org.id, userId: req.auth!.userId, action: 'integration.app.disable',
      entityType: 'integration_app', entityId: id,
    });
    return appDto(updated.rows[0]!);
  });

  app.post('/v1/integrations/apps/:id/enable', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    await loadApp(org.id, id);
    const updated = await db.query<AppRow>(`UPDATE integration_apps SET status = 'active' WHERE id = $1 RETURNING *`, [id]);
    return appDto(updated.rows[0]!);
  });

  // ---------- API keys ----------
  app.post('/v1/integrations/apps/:appId/keys', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { appId } = req.params as { appId: string };
    await loadApp(org.id, appId);
    const body = createApiKeySchema.parse(req.body);
    const generated = generateApiKey();
    const inserted = await db.query<KeyRow>(
      `INSERT INTO api_keys (organization_id, app_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, expires_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        org.id,
        appId,
        body.name,
        generated.prefix,
        generated.hash,
        body.scopes,
        body.rate_limit_per_minute ?? 600,
        body.expires_at ?? null,
        req.auth!.userId,
      ],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'integration.key.create',
      entityType: 'api_key',
      entityId: inserted.rows[0]!.id,
      // Prefix and scopes are safe metadata; the secret is NEVER audited.
      metadata: { app_id: appId, key_prefix: generated.prefix, scopes: body.scopes },
    });
    reply.status(201);
    // The raw key is returned exactly once, in this response only.
    return { ...keyDto(inserted.rows[0]!), key: generated.raw };
  });

  app.get('/v1/integrations/apps/:appId/keys', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { appId } = req.params as { appId: string };
    await loadApp(org.id, appId);
    const rows = await db.query<KeyRow>(
      'SELECT * FROM api_keys WHERE organization_id = $1 AND app_id = $2 ORDER BY created_at DESC',
      [org.id, appId],
    );
    return { items: rows.rows.map(keyDto) };
  });

  app.post('/v1/integrations/keys/:keyId/revoke', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { keyId } = req.params as { keyId: string };
    const updated = await db.query<KeyRow>(
      `UPDATE api_keys SET revoked_at = now() WHERE organization_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING *`,
      [org.id, keyId],
    );
    if (!updated.rows[0]) throw err.notFound('API key not found or already revoked');
    await writeAudit(db, {
      organizationId: org.id, userId: req.auth!.userId, action: 'integration.key.revoke',
      entityType: 'api_key', entityId: keyId, metadata: { key_prefix: updated.rows[0].key_prefix },
    });
    return keyDto(updated.rows[0]);
  });

  // ---------- Webhooks ----------
  app.post('/v1/integrations/apps/:appId/webhooks', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { appId } = req.params as { appId: string };
    await loadApp(org.id, appId);
    const body = createWebhookSchema.parse(req.body);
    const url = new URL(body.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw err.validation('Webhook URL must be http(s)');
    }
    // The signing secret is shown once here and stored only encrypted;
    // every delivery re-validates the target against SSRF rules.
    const secret = generateWebhookSecret();
    const inserted = await db.query<WebhookRow>(
      `INSERT INTO webhooks (organization_id, app_id, name, url, event_types, secret_ciphertext, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [org.id, appId, body.name, body.url, body.event_types, encryptSecret(secret, env.ENCRYPTION_KEY_HEX), req.auth!.userId],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'integration.webhook.create',
      entityType: 'webhook',
      entityId: inserted.rows[0]!.id,
      metadata: { app_id: appId, event_types: body.event_types },
    });
    reply.status(201);
    return { ...webhookDto(inserted.rows[0]!), secret };
  });

  app.get('/v1/integrations/apps/:appId/webhooks', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { appId } = req.params as { appId: string };
    await loadApp(org.id, appId);
    const rows = await db.query<WebhookRow>(
      'SELECT * FROM webhooks WHERE organization_id = $1 AND app_id = $2 ORDER BY created_at DESC',
      [org.id, appId],
    );
    return { items: rows.rows.map(webhookDto) };
  });

  async function loadWebhook(orgId: string, id: string): Promise<WebhookRow> {
    const rows = await db.query<WebhookRow>('SELECT * FROM webhooks WHERE organization_id = $1 AND id = $2', [orgId, id]);
    if (!rows.rows[0]) throw err.notFound('Webhook not found');
    return rows.rows[0];
  }

  app.post('/v1/integrations/webhooks/:id/pause', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    await loadWebhook(org.id, id);
    const updated = await db.query<WebhookRow>(`UPDATE webhooks SET status = 'paused' WHERE id = $1 RETURNING *`, [id]);
    return webhookDto(updated.rows[0]!);
  });

  app.post('/v1/integrations/webhooks/:id/resume', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    await loadWebhook(org.id, id);
    const updated = await db.query<WebhookRow>(`UPDATE webhooks SET status = 'active' WHERE id = $1 RETURNING *`, [id]);
    return webhookDto(updated.rows[0]!);
  });

  app.delete('/v1/integrations/webhooks/:id', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    await loadWebhook(org.id, id);
    await db.query('DELETE FROM webhooks WHERE organization_id = $1 AND id = $2', [org.id, id]);
    await writeAudit(db, {
      organizationId: org.id, userId: req.auth!.userId, action: 'integration.webhook.delete',
      entityType: 'webhook', entityId: id,
    });
    reply.status(204);
    return null;
  });

  app.get('/v1/integrations/webhooks/:id/deliveries', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const { id } = req.params as { id: string };
    await loadWebhook(org.id, id);
    const rows = await db.query(
      `SELECT d.*, e.event_type FROM webhook_deliveries d
         JOIN integration_events e ON e.id = d.event_id
        WHERE d.organization_id = $1 AND d.webhook_id = $2
        ORDER BY d.created_at DESC LIMIT 100`,
      [org.id, id],
    );
    return {
      items: rows.rows.map((d) => ({
        id: d.id,
        webhook_id: d.webhook_id,
        event_id: d.event_id,
        event_type: d.event_type,
        status: d.status,
        attempts: d.attempts,
        last_status_code: d.last_status_code,
        last_error: d.last_error,
        delivered_at: d.delivered_at ? (d.delivered_at as Date).toISOString() : null,
        created_at: (d.created_at as Date).toISOString(),
      })),
    };
  });

  // ---------- Audit chain (post-Stage-8 audit, migration 0010) ----------
  // The chain is global (one chain across organizations, like the audit
  // log itself); verification is an operator action, so it sits on the
  // session management surface behind the org admin role.
  app.get('/v1/integrations/audit-chain/verify', { preHandler: requireAuth(db) }, async (req) => {
    await resolveOrganization(db, req, 'admin');
    return verifyAuditChain(db);
  });

  // ================= Integration API (API key auth) =================

  const missionDto = (m: Record<string, unknown>) => ({
    id: m.id,
    organization_id: m.organization_id,
    project_id: m.project_id,
    goal: m.goal,
    status: m.status,
    plan: m.plan ?? null,
    budget_amount: m.budget_amount,
    budget_currency: m.budget_currency,
    cost_spent: m.cost_spent,
    priority: m.priority ?? 100,
    created_at: (m.created_at as Date).toISOString(),
    finished_at: m.finished_at ? (m.finished_at as Date).toISOString() : null,
    report: m.report ?? null,
  });

  async function loadMission(orgId: string, id: string) {
    const rows = await db.query('SELECT * FROM missions WHERE organization_id = $1 AND id = $2', [orgId, id]);
    if (!rows.rows[0]) throw err.notFound('Mission not found');
    return rows.rows[0] as Record<string, unknown>;
  }

  const taskDto = (t: Record<string, unknown>) => ({
    id: t.id,
    agent_id: t.agent_id,
    status: t.status,
    step_key: t.step_key,
    step_order: t.step_order,
    output: t.output,
    error: t.error,
    blocked_reason: t.blocked_reason,
    created_at: (t.created_at as Date).toISOString(),
    finished_at: t.finished_at ? (t.finished_at as Date).toISOString() : null,
  });

  async function loadTasks(missionId: string) {
    const rows = await db.query(
      `SELECT id, agent_id, status, step_key, step_order, output, error, blocked_reason, created_at, finished_at
         FROM tasks WHERE mission_id = $1 ORDER BY step_order ASC, created_at ASC`,
      [missionId],
    );
    return rows.rows as Record<string, unknown>[];
  }

  // ---- Workflow surface ----
  app.get('/v1/integration/missions', { preHandler: requireApiKey(db, 'missions:read') }, async (req) => {
    const orgId = req.apiKey!.organizationId;
    const page = paginationSchema.parse(req.query);
    const cursor = page.cursor ? decodeCursor(page.cursor) : null;
    const rows = await db.query(
      `SELECT * FROM missions WHERE organization_id = $1
         AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
       ORDER BY created_at DESC, id DESC LIMIT $4`,
      [orgId, cursor?.c ?? null, cursor?.i ?? null, page.limit + 1],
    );
    const items = rows.rows.slice(0, page.limit);
    const last = items[items.length - 1] as Record<string, unknown> | undefined;
    return {
      items: items.map((m) => missionDto(m as Record<string, unknown>)),
      next_cursor:
        rows.rows.length > page.limit && last
          ? encodeCursor((last.created_at as Date).toISOString(), last.id as string)
          : null,
    };
  });

  app.post('/v1/integration/missions', { preHandler: requireApiKey(db, 'missions:write') }, async (req, reply) => {
    const key = req.apiKey!;
    const idempotencyKey = req.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw err.validation('Idempotency-Key header is required for mission creation (8-128 chars)');
    }
    const body = createMissionSchema.parse(req.body);
    // The idempotency namespace is per API KEY (post-Stage-8 audit): the
    // shared table keys rows by (org, creator user), so the endpoint
    // discriminator carries the key id — two keys of the same creator
    // must never replay each other's responses.
    const endpoint = `POST /v1/integration/missions#key:${key.keyId}`;
    const findReplay = async () =>
      db.query<{ response_status: number; response_body: unknown }>(
        `SELECT response_status, response_body FROM idempotency_keys
          WHERE organization_id = $1 AND user_id = $2 AND key = $3 AND endpoint = $4`,
        [key.organizationId, key.createdBy, idempotencyKey, endpoint],
      );
    const replay = await findReplay();
    if (replay.rows[0]) {
      reply.status(replay.rows[0].response_status);
      return replay.rows[0].response_body;
    }
    if (body.project_id) {
      const project = await db.query('SELECT id FROM projects WHERE organization_id = $1 AND id = $2', [
        key.organizationId,
        body.project_id,
      ]);
      if (!project.rows[0]) throw err.validation('Project does not exist in this organization');
    }
    // Deterministic rule-based plan, exactly as the session path builds it
    // without a configured router. Model enrichment is NOT applied on the
    // API-key path (named in the response notice) — provenance stays
    // rule_based and nothing is faked.
    const strategy = await getActiveStrategy(db, key.organizationId);
    const plan = buildPlan({ goal: body.goal, strategy: strategy.config, strategyVersion: strategy.version });
    let dto: Awaited<ReturnType<typeof buildMissionDto>>;
    async function buildMissionDto() {
      return withTransaction(db, async (client) => {
      const inserted = await client.query(
        `INSERT INTO missions (organization_id, project_id, user_id, goal, status, plan, budget_amount, budget_currency, autonomy_level, priority)
         VALUES ($1,$2,$3,$4,'draft',$5,$6,$7,$8,$9) RETURNING *`,
        [
          key.organizationId,
          body.project_id ?? null,
          key.createdBy,
          body.goal,
          JSON.stringify(plan),
          body.budget?.amount ?? null,
          body.budget?.currency ?? null,
          body.autonomy,
          body.priority ?? 100,
        ],
      );
      const mission = inserted.rows[0] as Record<string, unknown>;
      for (const [index, step] of plan.steps.entries()) {
        await client.query(
          `INSERT INTO tasks (mission_id, organization_id, agent_id, status, step_key, step_order, input)
           VALUES ($1,$2,$3,'queued',$4,$5,$6)`,
          [
            mission.id,
            key.organizationId,
            step.agent_id,
            step.key,
            index,
            JSON.stringify({
              kind: step.kind,
              key: step.key,
              title: step.title,
              requires_approval: step.requires_approval,
              context: step.input,
              depends_on: step.depends_on,
              condition: step.condition ?? null,
              retry: step.retry,
            }),
          ],
        );
      }
      const out = {
        ...missionDto(mission),
        notice:
          'Plan created by the deterministic rule-based planner (provenance: rule_based) via the integration API. The mission is a draft: a user must approve the plan and start the mission in RADAR — API keys cannot approve or start missions.',
        requires_approval: true,
      };
      await client.query(
        `INSERT INTO idempotency_keys (organization_id, user_id, key, endpoint, response_status, response_body)
         VALUES ($1,$2,$3,$4,201,$5)`,
        [key.organizationId, key.createdBy, idempotencyKey, endpoint, JSON.stringify(out)],
      );
      await writeAudit(client, {
        organizationId: key.organizationId,
        userId: key.createdBy,
        action: 'mission.create',
        entityType: 'mission',
        entityId: mission.id as string,
        metadata: { via: 'api_key', key_id: key.keyId, app_id: key.appId, provenance: plan.provenance },
      });
      return out;
      });
    }
    try {
      dto = await buildMissionDto();
    } catch (e) {
      // Concurrent duplicate (post-Stage-8 audit): a parallel request
      // with the same Idempotency-Key committed its idempotency row
      // first; this transaction hit the primary key and rolled back
      // (no duplicate mission). Replay the winner's stored response
      // instead of surfacing a 500.
      if ((e as { code?: string }).code === '23505') {
        const winner = await findReplay();
        if (winner.rows[0]) {
          reply.status(winner.rows[0].response_status);
          return winner.rows[0].response_body;
        }
      }
      throw e;
    }
    reply.status(201);
    return dto;
  });

  app.get('/v1/integration/missions/:id', { preHandler: requireApiKey(db, 'missions:read') }, async (req) => {
    const { id } = req.params as { id: string };
    const mission = await loadMission(req.apiKey!.organizationId, id);
    const tasks = await loadTasks(id);
    return { ...missionDto(mission), tasks: tasks.map(taskDto) };
  });

  // ---- Task surface ----
  app.get('/v1/integration/missions/:id/tasks', { preHandler: requireApiKey(db, 'missions:read') }, async (req) => {
    const { id } = req.params as { id: string };
    await loadMission(req.apiKey!.organizationId, id);
    const tasks = await loadTasks(id);
    return { items: tasks.map(taskDto) };
  });

  // ---- Verification surface ----
  app.get('/v1/integration/missions/:id/verification', { preHandler: requireApiKey(db, 'missions:read') }, async (req) => {
    const { id } = req.params as { id: string };
    const mission = await loadMission(req.apiKey!.organizationId, id);
    const claims = await db.query(
      `SELECT c.id, c.statement, c.field_key, c.claim_type, c.status, c.confidence,
              COALESCE(json_agg(json_build_object('fragment', ci.fragment, 'locator', ci.locator, 'search_result_id', ci.search_result_id)) FILTER (WHERE ci.id IS NOT NULL), '[]') AS citations
         FROM claims c LEFT JOIN citations ci ON ci.claim_id = c.id
        WHERE c.organization_id = $1 AND c.mission_id = $2
        GROUP BY c.id ORDER BY c.created_at ASC`,
      [req.apiKey!.organizationId, id],
    );
    const report = (mission.report as { outcome?: string } | null) ?? null;
    return {
      mission_id: id,
      mission_status: mission.status,
      report_outcome: report?.outcome ?? null,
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
  });

  // ---- Agent surface (read-only contracts) ----
  app.get('/v1/integration/agents', { preHandler: requireApiKey(db, 'agents:read') }, async () => {
    return { items: agentRegistry.list().map((c) => contractToDto(c)) };
  });

  // ---- Search surface ----
  app.post('/v1/integration/search', { preHandler: requireApiKey(db, 'search:write') }, async (req, reply) => {
    const key = req.apiKey!;
    const body = executeSearchSchema.parse(req.body);
    if (body.project_id) {
      const project = await db.query('SELECT id FROM projects WHERE organization_id = $1 AND id = $2', [
        key.organizationId,
        body.project_id,
      ]);
      if (!project.rows[0]) throw err.validation('Project does not exist in this organization');
    }
    const { searchId, executed } = await runSearchExecution(db, env, {
      organizationId: key.organizationId,
      userId: key.createdBy,
      projectId: body.project_id ?? null,
      query: body.query,
    });
    await writeAudit(db, {
      organizationId: key.organizationId,
      userId: key.createdBy,
      action: 'search.execute',
      entityType: 'search',
      entityId: searchId,
      metadata: { via: 'api_key', key_id: key.keyId, results: executed.results.length },
    });
    reply.status(201);
    return {
      id: searchId,
      query: body.query,
      status: 'completed',
      results: executed.results.length,
      provider_statuses: executed.outcomes.map((o) => ({ provider: o.providerId, status: o.status, error: o.error ?? null })),
    };
  });

  app.get('/v1/integration/search/:id', { preHandler: requireApiKey(db, 'search:read') }, async (req) => {
    const { id } = req.params as { id: string };
    const orgId = req.apiKey!.organizationId;
    const search = await db.query('SELECT * FROM searches WHERE organization_id = $1 AND id = $2', [orgId, id]);
    if (!search.rows[0]) throw err.notFound('Search not found');
    const results = await db.query(
      `SELECT r.id, r.title, r.url, r.domain, r.snippet, r.category, r.verification_status, r.relevance_score
         FROM search_results r WHERE r.organization_id = $1 AND r.search_id = $2 ORDER BY r.relevance_score DESC`,
      [orgId, id],
    );
    const s = search.rows[0];
    return {
      id: s.id,
      query: s.query,
      intent: s.intent,
      status: s.status,
      created_at: (s.created_at as Date).toISOString(),
      results: results.rows.map((r) => ({ ...r, relevance_score: Number(r.relevance_score) })),
    };
  });

  // ---- Knowledge surface ----
  app.get('/v1/integration/knowledge/entities', { preHandler: requireApiKey(db, 'knowledge:read') }, async (req) => {
    const orgId = req.apiKey!.organizationId;
    const query = req.query as { q?: string; limit?: string };
    const q = (query.q ?? '').trim();
    const limit = Math.min(Number(query.limit ?? 25) || 25, 100);
    const rows = q
      ? await db.query(
          `SELECT *, similarity(name, $2) AS sim FROM entities
            WHERE organization_id = $1
              AND (name ILIKE '%' || $2 || '%' OR similarity(name, $2) > 0.2
                   OR identifiers::text ILIKE '%' || $2 || '%' OR attributes::text ILIKE '%' || $2 || '%')
            ORDER BY sim DESC, updated_at DESC LIMIT $3`,
          [orgId, q, limit],
        )
      : await db.query('SELECT *, 0 AS sim FROM entities WHERE organization_id = $1 ORDER BY updated_at DESC LIMIT $2', [orgId, limit]);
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
    };
  });

  // ---- Watch surface ----
  const watchDto = (w: Record<string, unknown>) => ({
    id: w.id,
    type: w.type,
    target_ref: w.target_ref,
    title: w.title,
    schedule_minutes: w.schedule_minutes,
    status: w.status,
    last_run_at: w.last_run_at ? (w.last_run_at as Date).toISOString() : null,
    next_run_at: (w.next_run_at as Date).toISOString(),
    last_error: w.last_error,
    created_at: (w.created_at as Date).toISOString(),
  });

  app.get('/v1/integration/watch', { preHandler: requireApiKey(db, 'watch:read') }, async (req) => {
    const rows = await db.query('SELECT * FROM watches WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100', [
      req.apiKey!.organizationId,
    ]);
    return { items: rows.rows.map((w) => watchDto(w as Record<string, unknown>)) };
  });

  app.post('/v1/integration/watch', { preHandler: requireApiKey(db, 'watch:write') }, async (req, reply) => {
    const key = req.apiKey!;
    const body = createWatchSchema.parse(req.body);
    if (body.type !== 'registry_nip' && !/^https?:\/\//i.test(body.target_ref)) {
      throw err.validation('Watch target for url/rss must be an http(s) URL');
    }
    // Post-Stage-8 audit: validate the project reference like the
    // mission/search paths do — a foreign project id used to surface as
    // a 500 from the composite FK instead of a clean 400.
    if (body.project_id) {
      const project = await db.query('SELECT id FROM projects WHERE organization_id = $1 AND id = $2', [
        key.organizationId,
        body.project_id,
      ]);
      if (!project.rows[0]) throw err.validation('Project does not exist in this organization');
    }
    const inserted = await db.query(
      `INSERT INTO watches (organization_id, user_id, project_id, type, target_ref, title, schedule_minutes, significance_threshold)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [key.organizationId, key.createdBy, body.project_id ?? null, body.type, body.target_ref, body.title, body.schedule_minutes, body.significance_threshold],
    );
    await writeAudit(db, {
      organizationId: key.organizationId, userId: key.createdBy, action: 'watch.create',
      entityType: 'watch', entityId: inserted.rows[0].id, metadata: { via: 'api_key', key_id: key.keyId },
    });
    reply.status(201);
    return watchDto(inserted.rows[0] as Record<string, unknown>);
  });

  // ---- Usage surface (totals only — budgets are a sensitive surface) ----
  app.get('/v1/integration/usage', { preHandler: requireApiKey(db, 'usage:read') }, async (req) => {
    const orgId = req.apiKey!.organizationId;
    const totals = await db.query<{ count: string; cost: string; tokens_in: string; tokens_out: string }>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(cost_amount),0) AS cost,
              COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out
         FROM model_calls WHERE organization_id = $1 AND status = 'succeeded' AND created_at >= date_trunc('month', now())`,
      [orgId],
    );
    const missions = await db.query<{ total: string; count: string }>(
      'SELECT COALESCE(SUM(cost_spent),0) AS total, COUNT(*) AS count FROM missions WHERE organization_id = $1',
      [orgId],
    );
    return {
      period: 'current_month',
      model_calls: {
        count: Number(totals.rows[0]?.count ?? 0),
        cost_amount: totals.rows[0]?.cost ?? '0',
        tokens_in: Number(totals.rows[0]?.tokens_in ?? 0),
        tokens_out: Number(totals.rows[0]?.tokens_out ?? 0),
      },
      missions: { count: Number(missions.rows[0]?.count ?? 0), cost_total: missions.rows[0]?.total ?? '0' },
    };
  });

  // ---- Event surface ----
  app.get('/v1/integration/events', { preHandler: requireApiKey(db, 'events:read') }, async (req) => {
    const orgId = req.apiKey!.organizationId;
    const page = paginationSchema.parse(req.query);
    const cursor = page.cursor ? decodeCursor(page.cursor) : null;
    const type = (req.query as { type?: string }).type;
    const rows = await db.query(
      `SELECT * FROM integration_events
        WHERE organization_id = $1 AND ($4::text IS NULL OR event_type = $4)
          AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC, id DESC LIMIT $5`,
      [orgId, cursor?.c ?? null, cursor?.i ?? null, type ?? null, page.limit + 1],
    );
    const items = rows.rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return {
      items: items.map((e) => ({
        id: e.id,
        event_type: e.event_type,
        entity_type: e.entity_type,
        entity_id: e.entity_id,
        payload: e.payload,
        created_at: (e.created_at as Date).toISOString(),
      })),
      next_cursor: rows.rows.length > page.limit && last ? encodeCursor((last.created_at as Date).toISOString(), last.id as string) : null,
    };
  });

  // ---- Audit surface (own organization only) ----
  app.get('/v1/integration/audit', { preHandler: requireApiKey(db, 'audit:read') }, async (req) => {
    const orgId = req.apiKey!.organizationId;
    const page = paginationSchema.parse(req.query);
    const cursor = page.cursor ? decodeCursor(page.cursor) : null;
    const rows = await db.query(
      `SELECT id, action, actor_type, entity_type, entity_id, metadata, created_at FROM audit_logs
        WHERE organization_id = $1
          AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC, id DESC LIMIT $4`,
      [orgId, cursor?.c ?? null, cursor?.i ?? null, page.limit + 1],
    );
    const items = rows.rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return {
      items: items.map((a) => ({
        id: a.id,
        action: a.action,
        actor_type: a.actor_type,
        entity_type: a.entity_type,
        entity_id: a.entity_id,
        metadata: a.metadata,
        created_at: (a.created_at as Date).toISOString(),
      })),
      next_cursor: rows.rows.length > page.limit && last ? encodeCursor((last.created_at as Date).toISOString(), last.id as string) : null,
    };
  });
}
