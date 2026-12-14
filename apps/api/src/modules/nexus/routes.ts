import {
  autonomySettingsSchema,
  createProposalSchema,
  decideApprovalSchema,
  decideProposalSchema,
  killSwitchSchema,
  modelTestRunSchema,
  upsertBudgetSchema,
} from '@radar/contracts';
import { err } from '@radar/domain';
import {
  BudgetExceededError,
  ProviderNotConfiguredError,
  agentRegistry,
  contractToDto,
  getOrgSettings,
  planningStrategyConfigSchema,
  DEFAULT_STRATEGY_CONFIG,
  type PlanningStrategyConfig,
} from '@radar/agents';
import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../../audit.js';
import { requireAuth, resolveOrganization } from '../../auth.js';
import type { Env } from '../../config.js';
import { withTransaction, type Db } from '../../db/pool.js';
import { buildRouter, getRouterSettings, orgMonthModelSpend } from '../../nexus.js';
import { enqueueMissionRun } from '../missions/routes.js';

export function registerNexusRoutes(app: FastifyInstance, db: Db, env: Env): void {
  // ---------------- Agents ----------------
  app.get('/v1/agents', { preHandler: requireAuth(db) }, async (req) => {
    await resolveOrganization(db, req, 'viewer');
    const rows = await db.query<{ id: string; runtime_status: string; enabled: boolean }>(
      'SELECT id, runtime_status, enabled FROM agents',
    );
    const dbState = new Map(rows.rows.map((r) => [r.id, r]));
    return {
      items: agentRegistry.list().map((contract) => {
        const state = dbState.get(contract.id);
        return {
          ...contractToDto(contract),
          enabled: state?.enabled ?? true,
          ...(state && state.runtime_status !== contract.runtimeStatus
            ? { runtime_status: state.runtime_status as typeof contract.runtimeStatus }
            : {}),
        };
      }),
    };
  });

  app.get('/v1/agents/:id/runs', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    if (!agentRegistry.has(id)) throw err.notFound('Agent not found');
    const rows = await db.query(
      `SELECT r.id, r.task_id, t.mission_id, r.status, r.cost_amount, r.latency_ms, r.error, r.created_at
         FROM agent_runs r
         JOIN tasks t ON t.id = r.task_id
         JOIN missions m ON m.id = t.mission_id
        WHERE m.organization_id = $1 AND r.agent_id = $2
        ORDER BY r.created_at DESC LIMIT 100`,
      [org.id, id],
    );
    return {
      items: rows.rows.map((r) => ({
        id: r.id,
        task_id: r.task_id,
        mission_id: r.mission_id,
        agent_id: id,
        status: r.status,
        cost_amount: r.cost_amount,
        latency_ms: r.latency_ms,
        error: r.error,
        created_at: (r.created_at as Date).toISOString(),
      })),
    };
  });

  // ---------------- Models / Arena ----------------
  app.get('/v1/models', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const router = buildRouter(db, env, { organizationId: org.id }, await getRouterSettings(db, org.id));
    let models: Awaited<ReturnType<typeof router.catalog>> = [];
    let catalogStatus: 'ok' | 'unavailable' = 'ok';
    try {
      models = await router.catalog();
      // Persist the seen catalog (models table) for reference.
      for (const m of models.slice(0, 500)) {
        await db.query(
          `INSERT INTO models (provider, model_ref, capabilities, pricing, context_window, last_seen_at)
           VALUES ($1,$2,$3,$4,$5,now())
           ON CONFLICT (provider, model_ref) DO UPDATE SET capabilities = $3, pricing = $4, context_window = $5, last_seen_at = now()`,
          [
            m.provider,
            m.id,
            JSON.stringify(m.capabilities),
            JSON.stringify({ prompt_per_token: m.promptPricePerToken, completion_per_token: m.completionPricePerToken }),
            m.contextWindow ?? null,
          ],
        );
      }
    } catch {
      catalogStatus = 'unavailable';
    }
    return {
      configured: router.configured,
      catalog_status: catalogStatus,
      providers: router.providerStatus(),
      models: models.map((m) => ({
        id: m.id,
        provider: m.provider,
        name: m.name ?? null,
        context_window: m.contextWindow ?? null,
        free: m.free,
        pricing: { prompt_per_token: m.promptPricePerToken, completion_per_token: m.completionPricePerToken },
        capabilities: m.capabilities,
      })),
      note: router.configured
        ? 'Catalog is fetched live from the provider and cached; model IDs are never hardcoded.'
        : 'No model provider is configured (no API key). The catalog may still list public models, but chat calls return provider_not_configured and missions run in no-AI mode.',
    };
  });

  app.get('/v1/model-arena', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const routerSettings = await getRouterSettings(db, org.id);
    const router = buildRouter(db, env, { organizationId: org.id }, routerSettings);
    const calls = await db.query<{ count: string; total: string }>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(cost_amount),0) AS total FROM model_calls WHERE organization_id = $1`,
      [org.id],
    );
    return {
      status: router.configured ? 'configured' : 'unconfigured',
      router_mode: routerSettings.mode,
      paid_budget_usd: String(routerSettings.paidBudgetUsd),
      paid_adapter: {
        provider: 'meta-muse',
        status: 'unverified_unconfigured',
        note: 'Meta Muse Model API slot (Autonomy prompt §7): no verified public API documentation, key or pricing in this environment — nothing is invented and no paid call can use it.',
      },
      strategy: ['free', 'validation', 'critic', 'premium'],
      strategy_description:
        'FREE-FIRST -> VALIDATION -> CRITIC -> PREMIUM ESCALATION (MODEL_ROUTING §2). Confidential data never goes to free models.',
      providers: router.providerStatus(),
      model_calls_total: Number(calls.rows[0]?.count ?? 0),
      model_cost_total: calls.rows[0]?.total ?? '0',
      benchmarks: [],
      benchmarks_note:
        'No benchmark results exist yet. Benchmarks run only with a configured provider and a budget; results are never fabricated.',
    };
  });

  app.post('/v1/model-arena/test-run', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'member');
    const body = modelTestRunSchema.parse(req.body);
    const router = buildRouter(db, env, { organizationId: org.id, agentId: 'PLANNER' }, await getRouterSettings(db, org.id));
    if (!router.configured) {
      throw err.providerNotConfigured(
        'Model router is unconfigured: set OPENROUTER_API_KEY or OPENAI_API_KEY (BYOK) to run model calls. Nothing was called and no cost was incurred.',
      );
    }
    try {
      const result = await router.chat({
        purpose: body.purpose,
        dataClass: body.data_class,
        requiresJson: body.requires_json,
        maxTokens: 512,
        messages: [{ role: 'user', content: body.prompt }],
      });
      return {
        text: result.text,
        provider: result.provider,
        model: result.model,
        stage: result.stage,
        tokens_in: result.tokensIn,
        tokens_out: result.tokensOut,
        cost_amount: result.costAmount,
        latency_ms: result.latencyMs,
        selection_reason: result.selectionReason,
      };
    } catch (e) {
      if (e instanceof BudgetExceededError) throw err.budgetExceeded(e.message);
      if (e instanceof ProviderNotConfiguredError) throw err.providerNotConfigured(e.message);
      throw err.providerNotConfigured(e instanceof Error ? e.message : 'provider unavailable', undefined);
    }
  });

  // ---------------- Approvals ----------------
  app.get('/v1/approvals', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const status = (req.query as { status?: string }).status;
    const rows = await db.query(
      `SELECT * FROM approvals WHERE organization_id = $1 AND ($2::text IS NULL OR status = $2)
        ORDER BY created_at DESC LIMIT 100`,
      [org.id, status ?? null],
    );
    return {
      items: rows.rows.map((a) => ({
        id: a.id,
        mission_id: a.mission_id,
        task_id: a.task_id,
        action_type: a.action_type,
        payload: a.payload,
        requested_by: a.requested_by,
        status: a.status,
        decided_by: a.decided_by,
        decided_at: a.decided_at ? (a.decided_at as Date).toISOString() : null,
        decision_note: a.decision_note,
        created_at: (a.created_at as Date).toISOString(),
      })),
    };
  });

  app.post('/v1/approvals/:id/decide', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    const body = decideApprovalSchema.parse(req.body);
    const result = await withTransaction(db, async (client) => {
      const rows = await client.query(
        'SELECT * FROM approvals WHERE organization_id = $1 AND id = $2 FOR UPDATE',
        [org.id, id],
      );
      const approval = rows.rows[0];
      if (!approval) throw err.notFound('Approval not found');
      if (approval.status !== 'pending') throw err.conflict(`Approval already decided (${approval.status})`);
      const updated = await client.query(
        `UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4
          WHERE id = $1 RETURNING *`,
        [id, body.decision, req.auth!.userId, body.note ?? null],
      );
      if (approval.mission_id && approval.task_id) {
        if (body.decision === 'approved') {
          await client.query(`UPDATE tasks SET status = 'queued' WHERE id = $1 AND status = 'awaiting_approval'`, [
            approval.task_id,
          ]);
        } else {
          await client.query(
            `UPDATE tasks SET status = 'skipped', finished_at = now(),
                    output = $2
              WHERE id = $1 AND status = 'awaiting_approval'`,
            [approval.task_id, JSON.stringify({ summary: 'Step skipped: approval rejected by a user. Nothing was sent.' })],
          );
        }
        // On rejection the engine marks the step skipped when it resumes;
        // either way the mission is resumable now.
        await client.query(
          `UPDATE missions SET status = 'running' WHERE id = $1 AND status = 'awaiting_approval'`,
          [approval.mission_id],
        );
        await enqueueMissionRun(client as unknown as Db, org.id, approval.mission_id as string);
      }
      await writeAudit(client, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: `approval.${body.decision}`,
        entityType: 'approval',
        entityId: id,
        metadata: { mission_id: approval.mission_id, action_type: approval.action_type },
      });
      return updated.rows[0];
    });
    return {
      id: result.id,
      status: result.status,
      decided_at: (result.decided_at as Date).toISOString(),
      note:
        body.decision === 'approved'
          ? 'Step approved and re-queued. In Phase 3 an approved external step prepares a draft only — nothing is sent.'
          : 'Step rejected: the engine will skip it. Nothing was sent.',
    };
  });

  // ---------------- Usage / budgets ----------------
  app.get('/v1/usage', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const totals = await db.query<{ count: string; cost: string; tokens_in: string; tokens_out: string }>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(cost_amount),0) AS cost,
              COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out
         FROM model_calls WHERE organization_id = $1 AND status = 'succeeded' AND created_at >= date_trunc('month', now())`,
      [org.id],
    );
    const budgets = await db.query(
      `SELECT id, scope, scope_ref, period, limit_amount, currency, hard_stop FROM budgets WHERE organization_id = $1 ORDER BY scope, period`,
      [org.id],
    );
    const missions = await db.query<{ total: string }>(
      `SELECT COALESCE(SUM(cost_spent),0) AS total FROM missions WHERE organization_id = $1`,
      [org.id],
    );
    const monthSpend = await orgMonthModelSpend(db, org.id);
    return {
      period: 'current_month',
      model_calls: {
        count: Number(totals.rows[0]?.count ?? 0),
        cost_amount: totals.rows[0]?.cost ?? '0',
        tokens_in: Number(totals.rows[0]?.tokens_in ?? 0),
        tokens_out: Number(totals.rows[0]?.tokens_out ?? 0),
      },
      missions_cost_total: missions.rows[0]?.total ?? '0',
      org_month_model_spend: String(monthSpend),
      budgets: budgets.rows.map((b) => ({ ...b, spent: b.scope === 'org' ? String(monthSpend) : undefined })),
      router_configured: buildRouter(db, env, { organizationId: org.id }).configured,
      router_mode: (await getRouterSettings(db, org.id)).mode,
    };
  });

  app.get('/v1/usage/budgets', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query(
      `SELECT id, scope, scope_ref, period, limit_amount, currency, hard_stop, created_at, updated_at
         FROM budgets WHERE organization_id = $1 ORDER BY scope, period`,
      [org.id],
    );
    return { items: rows.rows };
  });

  app.put('/v1/usage/budgets', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const body = upsertBudgetSchema.parse(req.body);
    const rows = await db.query(
      `INSERT INTO budgets (organization_id, scope, scope_ref, period, limit_amount, currency, hard_stop)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (organization_id, scope, scope_ref, period)
       DO UPDATE SET limit_amount = $5, currency = $6, hard_stop = $7, updated_at = now()
       RETURNING id, scope, scope_ref, period, limit_amount, currency, hard_stop`,
      [org.id, body.scope, body.scope_ref ?? '', body.period, body.limit_amount, body.currency, body.hard_stop],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'budget.upsert',
      entityType: 'budget',
      entityId: rows.rows[0]!.id as string,
      metadata: { scope: body.scope, limit_amount: body.limit_amount, currency: body.currency, set_by: 'user' },
    });
    return rows.rows[0];
  });

  // ---------------- Autonomy + kill switch ----------------
  app.get('/v1/security/autonomy', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const settings = await getOrgSettings(db, org.id);
    return {
      autonomy_level: settings.autonomy_level,
      kill_switch: settings.kill_switch,
      router_mode: settings.router_mode,
      paid_budget_usd: settings.paid_budget_usd,
      note: 'Levels 0-5: 0 = execution off, 1 = planning only, 2 = research autonomy (default), 3-5 = reserved higher research autonomy. External actions require approval at every level. Router modes: ZERO_COST (default; free models only), EMERGENCY, AUTONOMOUS_BUDGET — paid model calls stay blocked while paid_budget_usd is 0, in every mode.',
    };
  });

  app.put('/v1/security/autonomy', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const body = autonomySettingsSchema.parse(req.body);
    await db.query(
      `INSERT INTO organization_settings (organization_id, autonomy_level, router_mode, paid_budget_usd, updated_by, updated_at)
       VALUES ($1,$2,COALESCE($4,'ZERO_COST'),COALESCE($5,0),$3,now())
       ON CONFLICT (organization_id) DO UPDATE SET
         autonomy_level = $2,
         router_mode = COALESCE($4, organization_settings.router_mode),
         paid_budget_usd = COALESCE($5, organization_settings.paid_budget_usd),
         updated_by = $3, updated_at = now()`,
      [org.id, body.autonomy_level, req.auth!.userId, body.router_mode ?? null, body.paid_budget_usd ?? null],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'security.autonomy_set',
      entityType: 'organization',
      entityId: org.id,
      metadata: {
        autonomy_level: body.autonomy_level,
        router_mode: body.router_mode ?? null,
        paid_budget_usd: body.paid_budget_usd ?? null,
      },
    });
    const settings = await getOrgSettings(db, org.id);
    return {
      autonomy_level: settings.autonomy_level,
      kill_switch: settings.kill_switch,
      router_mode: settings.router_mode,
      paid_budget_usd: settings.paid_budget_usd,
    };
  });

  app.post('/v1/security/kill-switch', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'owner');
    const body = killSwitchSchema.parse(req.body);
    await withTransaction(db, async (client) => {
      await client.query(
        `INSERT INTO organization_settings (organization_id, kill_switch, updated_by, updated_at)
         VALUES ($1,$2,$3,now())
         ON CONFLICT (organization_id) DO UPDATE SET kill_switch = $2, updated_by = $3, updated_at = now()`,
        [org.id, body.active, req.auth!.userId],
      );
      if (body.active) {
        // Emergency stop: running missions pause immediately; queued run
        // jobs are cancelled so nothing starts while the switch is on.
        await client.query(
          `UPDATE missions SET status = 'paused' WHERE organization_id = $1 AND status IN ('running','verifying')`,
          [org.id],
        );
        await client.query(
          `UPDATE jobs SET status = 'cancelled', cancel_requested_at = now()
            WHERE organization_id = $1 AND type = 'mission.run' AND status = 'queued'`,
          [org.id],
        );
      }
      await writeAudit(client, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: body.active ? 'security.kill_switch_on' : 'security.kill_switch_off',
        entityType: 'organization',
        entityId: org.id,
      });
    });
    const settings = await getOrgSettings(db, org.id);
    return { kill_switch: settings.kill_switch, autonomy_level: settings.autonomy_level };
  });

  // ---------------- Controlled learning ----------------
  app.get('/v1/learning/proposals', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query(
      `SELECT * FROM experiments WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [org.id],
    );
    return {
      items: rows.rows.map((e) => ({
        id: e.id,
        name: e.name,
        hypothesis: e.hypothesis,
        kind: e.kind,
        config: e.config,
        status: e.status,
        risk: e.risk,
        rollback_plan: e.rollback_plan,
        proposed_by: e.proposed_by,
        decided_by: e.decided_by,
        created_at: (e.created_at as Date).toISOString(),
      })),
    };
  });

  app.post('/v1/learning/proposals', { preHandler: requireAuth(db) }, async (req, reply) => {
    const org = await resolveOrganization(db, req, 'member');
    const body = createProposalSchema.parse(req.body);
    const rows = await db.query(
      `INSERT INTO experiments (organization_id, name, hypothesis, kind, config, status, risk, rollback_plan, proposed_by)
       VALUES ($1,$2,$3,'planning_strategy',$4,'proposed',$5,$6,'LEARNING') RETURNING *`,
      [
        org.id,
        body.name,
        body.hypothesis,
        JSON.stringify(body.config),
        body.risk,
        body.rollback_plan || 'Restore the previous planning strategy version (POST /v1/learning/strategies/rollback).',
      ],
    );
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      actorType: 'agent',
      action: 'learning.proposal_create',
      entityType: 'experiment',
      entityId: rows.rows[0]!.id as string,
      metadata: { proposed_by: 'LEARNING', changes_nothing_until_approved: true },
    });
    reply.status(201);
    const e = rows.rows[0]!;
    return {
      id: e.id,
      status: e.status,
      note: 'Proposal recorded with status proposed. It changes nothing until a user approves it; budgets, permissions and security policy are outside the proposal schema.',
    };
  });

  app.post('/v1/learning/proposals/:id/decide', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const { id } = req.params as { id: string };
    const body = decideProposalSchema.parse(req.body);
    const result = await withTransaction(db, async (client) => {
      const rows = await client.query('SELECT * FROM experiments WHERE organization_id = $1 AND id = $2 FOR UPDATE', [
        org.id,
        id,
      ]);
      const experiment = rows.rows[0];
      if (!experiment) throw err.notFound('Proposal not found');
      if (experiment.status !== 'proposed') throw err.conflict(`Proposal already decided (${experiment.status})`);
      if (body.decision === 'rejected') {
        const updated = await client.query(
          `UPDATE experiments SET status = 'rejected', decided_by = $2, decided_at = now() WHERE id = $1 RETURNING *`,
          [id, req.auth!.userId],
        );
        return { experiment: updated.rows[0], strategy_version: null as number | null };
      }
      // Approved: apply as a NEW planning strategy version (config merged
      // over the active one). The previous version is superseded, never
      // edited — rollback restores it.
      const active = await client.query<{ config: unknown; version: number }>(
        `SELECT config, version FROM planning_strategies WHERE organization_id = $1 AND status = 'active' ORDER BY version DESC LIMIT 1`,
        [org.id],
      );
      const baseConfig: PlanningStrategyConfig = active.rows[0]
        ? planningStrategyConfigSchema.parse(active.rows[0].config)
        : DEFAULT_STRATEGY_CONFIG;
      const merged = planningStrategyConfigSchema.parse({ ...baseConfig, ...(experiment.config as object) });
      // Version numbers are monotonic per organization across ALL rows
      // (including rolled_back ones) to respect UNIQUE(org, version); the
      // implicit default counts as version 1, so the first applied is 2.
      const maxRows = await client.query<{ max: number | null }>(
        `SELECT MAX(version) AS max FROM planning_strategies WHERE organization_id = $1`,
        [org.id],
      );
      const version = Math.max(maxRows.rows[0]?.max ?? 0, active.rows[0]?.version ?? 0, 1) + 1;
      await client.query(
        `UPDATE planning_strategies SET status = 'superseded' WHERE organization_id = $1 AND status = 'active'`,
        [org.id],
      );
      // First application when no strategy row exists yet: the implicit
      // default counts as version 1, so the first applied version is 2.
      await client.query(
        `INSERT INTO planning_strategies (organization_id, version, config, status, source_experiment_id, created_by)
         VALUES ($1,$2,$3,'active',$4,$5)`,
        [org.id, version, JSON.stringify(merged), id, req.auth!.userId],
      );
      const updated = await client.query(
        `UPDATE experiments SET status = 'applied', decided_by = $2, decided_at = now() WHERE id = $1 RETURNING *`,
        [id, req.auth!.userId],
      );
      await writeAudit(client, {
        organizationId: org.id,
        userId: req.auth!.userId,
        action: 'learning.proposal_applied',
        entityType: 'experiment',
        entityId: id,
        metadata: { strategy_version: version },
      });
      return { experiment: updated.rows[0], strategy_version: version as number | null };
    });
    return {
      id: result.experiment.id,
      status: result.experiment.status,
      strategy_version: result.strategy_version,
      note:
        body.decision === 'approved'
          ? 'Proposal applied as a new planning strategy version. Only the planning strategy changed — no budgets, permissions or security policy.'
          : 'Proposal rejected; the planning strategy is unchanged.',
    };
  });

  app.get('/v1/learning/strategies', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'viewer');
    const rows = await db.query(
      `SELECT id, version, config, status, source_experiment_id, created_at FROM planning_strategies
        WHERE organization_id = $1 ORDER BY version DESC`,
      [org.id],
    );
    const items = rows.rows.map((s) => ({
      id: s.id,
      version: s.version,
      config: s.config,
      status: s.status,
      source_experiment_id: s.source_experiment_id,
      created_at: (s.created_at as Date).toISOString(),
    }));
    if (items.length === 0) {
      items.push({
        id: 'default',
        version: 1,
        config: DEFAULT_STRATEGY_CONFIG,
        status: 'active',
        source_experiment_id: null,
        created_at: new Date(0).toISOString(),
      } as (typeof items)[number]);
    }
    return { items };
  });

  app.post('/v1/learning/strategies/rollback', { preHandler: requireAuth(db) }, async (req) => {
    const org = await resolveOrganization(db, req, 'admin');
    const result = await withTransaction(db, async (client) => {
      const active = await client.query<{ id: string; version: number; source_experiment_id: string | null }>(
        `SELECT id, version, source_experiment_id FROM planning_strategies
          WHERE organization_id = $1 AND status = 'active' ORDER BY version DESC LIMIT 1 FOR UPDATE`,
        [org.id],
      );
      const current = active.rows[0];
      if (!current) throw err.conflict('No applied strategy version to roll back (the default strategy is active)');
      const previous = await client.query<{ id: string; version: number; config: unknown }>(
        `SELECT id, version, config FROM planning_strategies
          WHERE organization_id = $1 AND status = 'superseded' ORDER BY version DESC LIMIT 1`,
        [org.id],
      );
      await client.query(`UPDATE planning_strategies SET status = 'rolled_back' WHERE id = $1`, [current.id]);
      if (current.source_experiment_id) {
        await client.query(`UPDATE experiments SET status = 'rolled_back' WHERE id = $1`, [current.source_experiment_id]);
      }
      if (previous.rows[0]) {
        await client.query(`UPDATE planning_strategies SET status = 'active' WHERE id = $1`, [previous.rows[0].id]);
        return { version: previous.rows[0].version, config: previous.rows[0].config };
      }
      // No stored previous version: the built-in default (v1) is active again.
      return { version: 1, config: DEFAULT_STRATEGY_CONFIG };
    });
    await writeAudit(db, {
      organizationId: org.id,
      userId: req.auth!.userId,
      action: 'learning.strategy_rollback',
      entityType: 'organization',
      entityId: org.id,
      metadata: { active_version: result.version },
    });
    return { active_version: result.version, config: result.config };
  });
}
