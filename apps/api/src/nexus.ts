import {
  BudgetExceededError,
  ModelRouter,
  checkModelAntiRepeat,
  computeModelStats,
  createMetaMuseAdapter,
  createOpenAiAdapter,
  createOpenRouterAdapter,
  evaluateModelPolicy,
  getOrgSettings,
  insertModelCall,
  planningStrategyConfigSchema,
  rankModels,
  recordModelFailure,
  DEFAULT_STRATEGY_CONFIG,
  type LedgerEntry,
  type ModelFailureInfo,
  type ModelInfo,
  type ModelPolicy,
  type ModelStats,
  type PlanningStrategyConfig,
  type RouterMode,
} from '@radar/agents';
import type { Env } from './config.js';
import type { Db } from './db/pool.js';

/**
 * API-side NEXUS wiring (Phase 3): planning strategy loading, the model
 * router built from env (unconfigured without keys — never invented), and
 * the budget guard the router consults BEFORE any paid call.
 */

export async function getActiveStrategy(
  db: Db,
  organizationId: string,
): Promise<{ config: PlanningStrategyConfig; version: number }> {
  const rows = await db.query<{ config: unknown; version: number }>(
    `SELECT config, version FROM planning_strategies
      WHERE organization_id = $1 AND status = 'active' ORDER BY version DESC LIMIT 1`,
    [organizationId],
  );
  const row = rows.rows[0];
  if (!row) return { config: DEFAULT_STRATEGY_CONFIG, version: 1 };
  const parsed = planningStrategyConfigSchema.safeParse(row.config);
  return { config: parsed.success ? parsed.data : DEFAULT_STRATEGY_CONFIG, version: row.version };
}

/** Sum of succeeded model-call costs for the organization this month. */
export async function orgMonthModelSpend(db: Db, organizationId: string): Promise<number> {
  const rows = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(cost_amount), 0) AS total FROM model_calls
      WHERE organization_id = $1 AND status = 'succeeded' AND created_at >= date_trunc('month', now())`,
    [organizationId],
  );
  return Number(rows.rows[0]?.total ?? 0);
}

export interface BudgetRow {
  id: string;
  scope: string;
  scope_ref: string;
  period: string;
  limit_amount: string;
  currency: string;
  hard_stop: boolean;
}

/**
 * Spend recorded in the ledger for one budget row, or null when the row
 * does not apply to the given call context (Stage 6: budgets are the
 * single budget_limits table — org / user / mission / agent / model; the
 * lowest applicable limit wins because EVERY applicable row is checked).
 * `user` budgets are not enforceable in the guard (model_calls carries no
 * user id) and are reported in usage only.
 */
export async function budgetSpendFor(
  db: Db,
  organizationId: string,
  budget: Pick<BudgetRow, 'scope' | 'scope_ref' | 'period'>,
  ctx: { missionId?: string | null; agentId?: string | null; provider?: string; model?: string },
): Promise<number | null> {
  const month = budget.period === 'monthly' ? `AND created_at >= date_trunc('month', now())` : '';
  const sum = async (where: string, params: unknown[]): Promise<number> => {
    const rows = await db.query<{ total: string }>(
      `SELECT COALESCE(SUM(cost_amount),0) AS total FROM model_calls
        WHERE organization_id = $1 AND status = 'succeeded' ${month} ${where}`,
      [organizationId, ...params],
    );
    return Number(rows.rows[0]?.total ?? 0);
  };
  switch (budget.scope) {
    case 'org':
      return sum('', []);
    case 'mission': {
      const missionId = budget.scope_ref || ctx.missionId || null;
      if (!missionId || (ctx.missionId && missionId !== ctx.missionId)) return null;
      return sum('AND mission_id = $2', [missionId]);
    }
    case 'agent': {
      const agentId = budget.scope_ref || ctx.agentId || null;
      if (!agentId || (ctx.agentId && agentId !== ctx.agentId)) return null;
      return sum('AND agent_id = $2', [agentId]);
    }
    case 'model': {
      const ref = budget.scope_ref;
      if (!ref.includes('/')) return null;
      const [provider, ...rest] = ref.split('/');
      const modelRef = rest.join('/');
      if (ctx.provider && (provider !== ctx.provider || modelRef !== ctx.model)) return null;
      return sum('AND provider = $2 AND model_ref = $3', [provider, modelRef]);
    }
    default:
      return null;
  }
}

export function makeBudgetGuard(db: Db, organizationId: string, missionId?: string | null, agentId?: string | null) {
  return async (estimate: { provider: string; model: string; costAmount: number; stage: string }): Promise<void> => {
    if (missionId) {
      const rows = await db.query<{ budget_amount: string | null; cost_spent: string }>(
        'SELECT budget_amount, cost_spent FROM missions WHERE id = $1',
        [missionId],
      );
      const mission = rows.rows[0];
      if (mission?.budget_amount !== null && mission?.budget_amount !== undefined) {
        const projected = Number(mission.cost_spent) + estimate.costAmount;
        if (projected > Number(mission.budget_amount)) {
          throw new BudgetExceededError(
            `Mission budget would be exceeded: spent ${mission.cost_spent} + estimate ${estimate.costAmount.toFixed(6)} > budget ${mission.budget_amount}`,
          );
        }
      }
    }
    const budgets = await db.query<BudgetRow>(
      `SELECT id, scope, scope_ref, period, limit_amount, currency, hard_stop FROM budgets
        WHERE organization_id = $1 AND hard_stop = true`,
      [organizationId],
    );
    for (const budget of budgets.rows) {
      const spent = await budgetSpendFor(db, organizationId, budget, {
        missionId,
        agentId,
        provider: estimate.provider,
        model: estimate.model,
      });
      if (spent === null) continue;
      if (spent + estimate.costAmount > Number(budget.limit_amount)) {
        throw new BudgetExceededError(
          `Budget exceeded at ${budget.scope} level (${budget.scope_ref || 'organization'}): spent ${spent.toFixed(6)} + estimate ${estimate.costAmount.toFixed(6)} > limit ${budget.limit_amount}`,
        );
      }
    }
  };
}

export const BUDGET_ALERT_THRESHOLDS = [70, 90, 100] as const;

/**
 * Threshold alerts (70/90/100%) for budget utilization, reusing the
 * Stage 5 alerts table with dedupe: one alert per budget, period and
 * threshold — re-checking never duplicates. Best-effort by design: it is
 * called after a ledger write and must never break the call itself.
 */
export async function maybeEmitBudgetAlerts(db: Db, organizationId: string): Promise<number> {
  let created = 0;
  const budgets = await db.query<BudgetRow & { created_at: Date }>(
    `SELECT id, scope, scope_ref, period, limit_amount, currency, hard_stop, created_at FROM budgets WHERE organization_id = $1`,
    [organizationId],
  );
  const monthKey = new Date().toISOString().slice(0, 7);
  for (const budget of budgets.rows) {
    const limit = Number(budget.limit_amount);
    if (!(limit > 0)) continue;
    const spent = await budgetSpendFor(db, organizationId, budget, {});
    if (spent === null) continue;
    const utilization = (spent / limit) * 100;
    const periodKey = budget.period === 'monthly' ? monthKey : budget.period === 'mission' ? `mission:${budget.scope_ref}` : 'total';
    for (const threshold of BUDGET_ALERT_THRESHOLDS) {
      if (utilization < threshold) continue;
      const dedupeKey = `budget:${budget.id}:${periodKey}:${threshold}`;
      const inserted = await db.query(
        `INSERT INTO alerts (watch_id, organization_id, change_type, classification, diff, dedupe_key)
         SELECT NULL, $1, 'budget_threshold', 'budget', $2::jsonb, $3
          WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE organization_id = $1 AND dedupe_key = $3 AND watch_id IS NULL)
         RETURNING id`,
        [
          organizationId,
          JSON.stringify({
            budget_id: budget.id,
            scope: budget.scope,
            scope_ref: budget.scope_ref,
            period: budget.period,
            threshold_pct: threshold,
            utilization_pct: Math.round(utilization * 10) / 10,
            spent: String(spent),
            limit_amount: budget.limit_amount,
            currency: budget.currency,
          }),
          dedupeKey,
        ],
      );
      created += inserted.rows.length;
    }
  }
  return created;
}

/** Per-model data-policy check backed by the model_policies register
 * (Stage 6). Policies are cached per router instance; a model with no
 * approved policy may receive public data only. */
export function makePolicyCheck(db: Db, organizationId: string) {
  const cache = new Map<string, ModelPolicy | null>();
  return async (
    model: ModelInfo,
    dataClass: 'public' | 'internal' | 'user' | 'confidential',
    stage: 'free' | 'validation' | 'critic' | 'premium',
  ): Promise<{ allowed: boolean; reason?: string }> => {
    const key = `${model.provider}/${model.id}`;
    if (!cache.has(key)) {
      const rows = await db.query<{
        decision: ModelPolicy['decision'];
        max_data_class: ModelPolicy['maxDataClass'];
        dpa_verified: boolean;
        allowed_stages: string[];
        active: boolean;
      }>(
        `SELECT decision, max_data_class, dpa_verified, allowed_stages, active FROM model_policies
          WHERE organization_id = $1 AND provider = $2 AND model_ref = $3`,
        [organizationId, model.provider, model.id],
      );
      const row = rows.rows[0];
      cache.set(
        key,
        row
          ? {
              provider: model.provider,
              modelRef: model.id,
              decision: row.decision,
              maxDataClass: row.max_data_class,
              dpaVerified: row.dpa_verified,
              allowedStages: row.allowed_stages as ModelPolicy['allowedStages'],
              active: row.active,
            }
          : null,
      );
    }
    const verdict = evaluateModelPolicy(cache.get(key) ?? null, model, dataClass, stage);
    return verdict.allowed ? { allowed: true } : { allowed: false, reason: verdict.reason ?? 'data policy' };
  };
}

/** Ledger statistics for the organization (Stage 6 scoring input). */
export async function loadModelStats(db: Db, organizationId: string): Promise<Map<string, ModelStats>> {
  const rows = await db.query<{ provider: string; model_ref: string | null; status: string; latency_ms: number; cost_amount: string; error_code: string | null }>(
    `SELECT provider, model_ref, status, latency_ms, cost_amount, error_code FROM model_calls
      WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 5000`,
    [organizationId],
  );
  return computeModelStats(
    rows.rows.map((r) => ({
      provider: r.provider,
      modelRef: r.model_ref,
      status: r.status,
      latencyMs: r.latency_ms,
      costAmount: Number(r.cost_amount),
      errorCode: r.error_code,
    })),
  );
}

/** Scores for the router: ranking computed from the ledger against the
 * live catalog (insufficient samples stay scoreless). */
export async function loadModelScores(
  db: Db,
  organizationId: string,
  models: ModelInfo[],
): Promise<Map<string, { score: number | null; sufficient: boolean }>> {
  const stats = await loadModelStats(db, organizationId);
  const ranked = rankModels(models, stats);
  return new Map(ranked.map((r) => [`${r.provider}/${r.modelRef}`, { score: r.score, sufficient: r.sufficient }]));
}

export interface RouterSettings {
  mode: RouterMode;
  paidBudgetUsd: number;
}

/** Router cost-mode settings of an organization (Core Engine): mode from
 * organization_settings (default ZERO_COST), paid budget default 0 USD.
 * The remaining paid budget subtracts this month's succeeded paid spend
 * recorded in the ledger, so the cap holds across router instances. */
export async function getRouterSettings(db: Db, organizationId: string): Promise<RouterSettings> {
  const settings = await getOrgSettings(db, organizationId);
  const mode = (['ZERO_COST', 'EMERGENCY', 'AUTONOMOUS_BUDGET'] as const).includes(settings.router_mode as RouterMode)
    ? (settings.router_mode as RouterMode)
    : 'ZERO_COST';
  const cap = Number(settings.paid_budget_usd ?? 0);
  if (cap <= 0) return { mode, paidBudgetUsd: 0 };
  const spent = await orgMonthModelSpend(db, organizationId);
  return { mode, paidBudgetUsd: Math.max(0, cap - spent) };
}

export function buildRouter(
  db: Db,
  env: Env,
  ctx: { organizationId: string; missionId?: string | null; agentId?: string | null },
  routerSettings: RouterSettings = { mode: 'ZERO_COST', paidBudgetUsd: 0 },
  opts: { modelScores?: Map<string, { score: number | null; sufficient: boolean }> } = {},
): ModelRouter {
  const ledger = async (entry: LedgerEntry): Promise<void> => {
    await insertModelCall(db, {
      organizationId: ctx.organizationId,
      missionId: ctx.missionId ?? null,
      agentId: ctx.agentId ?? null,
      provider: entry.provider,
      modelRef: entry.model,
      purpose: entry.purpose,
      stage: entry.stage,
      status: entry.status,
      tokensIn: entry.tokensIn,
      tokensOut: entry.tokensOut,
      costAmount: entry.costAmount,
      latencyMs: entry.latencyMs,
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      ...(entry.selectionReason ? { selectionReason: entry.selectionReason } : {}),
      routerMode: entry.mode ?? routerSettings.mode,
    });
    if (entry.status === 'succeeded') {
      // Budget threshold alerts (70/90/100%) — best effort, deduped.
      try {
        await maybeEmitBudgetAlerts(db, ctx.organizationId);
      } catch {
        /* alerts must never break a model call */
      }
    }
  };
  // Failure Memory wiring for model calls (Muse pyramid): every failed
  // call is recorded (fingerprinted per provider/model/tier, sanitized,
  // no prompt content), and Failure Memory is consulted BEFORE a call —
  // a repeatedly failing model is blocked until a user justifies a retry.
  const failureHook = async (info: ModelFailureInfo): Promise<void> => {
    try {
      await recordModelFailure(db, {
        organizationId: ctx.organizationId,
        agentId: info.agentId ?? ctx.agentId ?? undefined,
        provider: info.provider,
        model: info.model,
        tier: info.tier,
        errorClass: info.errorClass,
        errorMessage: info.errorMessage,
        missionId: ctx.missionId ?? null,
        durationMs: info.latencyMs,
        escalatedFromTier: info.escalatedFromTier ?? null,
        escalatedToTier: info.escalatedToTier ?? null,
      });
    } catch {
      /* Failure Memory must never break a model call */
    }
  };
  const antiRepeatCheck = async (model: ModelInfo, req: { agentId?: string }) => {
    try {
      const verdict = await checkModelAntiRepeat(db, {
        organizationId: ctx.organizationId,
        agentId: req.agentId ?? ctx.agentId ?? undefined,
        provider: model.provider,
        model: model.id,
      });
      return verdict.blocked ? { blocked: true, reason: verdict.reason ?? 'anti_repeat' } : { blocked: false };
    } catch {
      return { blocked: false };
    }
  };
  const metaApiKey = env.MODEL_API_KEY ?? env.META_MODEL_API_KEY;
  return new ModelRouter({
    adapters: [
      createOpenRouterAdapter({
        ...(env.OPENROUTER_API_KEY ? { apiKey: env.OPENROUTER_API_KEY } : {}),
        baseUrl: env.OPENROUTER_BASE_URL,
      }),
      createOpenAiAdapter({
        ...(env.OPENAI_API_KEY ? { apiKey: env.OPENAI_API_KEY } : {}),
        baseUrl: env.OPENAI_BASE_URL,
      }),
      // Meta Model API (Muse pyramid): verified contract (dev.meta.ai) —
      // three paid Standard models. Without MODEL_API_KEY the adapter is
      // unconfigured: never queried, never called. See router.ts.
      createMetaMuseAdapter({
        ...(metaApiKey ? { apiKey: metaApiKey } : {}),
        baseUrl: env.MODEL_API_BASE_URL,
      }),
    ],
    mode: routerSettings.mode,
    paidBudgetUsd: routerSettings.paidBudgetUsd,
    catalogTtlMs: env.MODEL_CATALOG_TTL_MS,
    budgetGuard: makeBudgetGuard(db, ctx.organizationId, ctx.missionId, ctx.agentId),
    policyCheck: makePolicyCheck(db, ctx.organizationId),
    failureHook,
    antiRepeatCheck,
    ...(opts.modelScores ? { modelScores: opts.modelScores } : {}),
    ledger,
  });
}
