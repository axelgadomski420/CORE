import {
  BudgetExceededError,
  ModelRouter,
  createOpenAiAdapter,
  createOpenRouterAdapter,
  insertModelCall,
  planningStrategyConfigSchema,
  DEFAULT_STRATEGY_CONFIG,
  type LedgerEntry,
  type PlanningStrategyConfig,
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

export function makeBudgetGuard(db: Db, organizationId: string, missionId?: string | null) {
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
    const budgets = await db.query<{ limit_amount: string; hard_stop: boolean }>(
      `SELECT limit_amount, hard_stop FROM budgets
        WHERE organization_id = $1 AND scope = 'org' AND period IN ('monthly','total') ORDER BY period ASC LIMIT 1`,
      [organizationId],
    );
    const budget = budgets.rows[0];
    if (budget && budget.hard_stop) {
      const spent = await orgMonthModelSpend(db, organizationId);
      if (spent + estimate.costAmount > Number(budget.limit_amount)) {
        throw new BudgetExceededError(
          `Organization model budget would be exceeded: spent ${spent.toFixed(6)} + estimate ${estimate.costAmount.toFixed(6)} > limit ${budget.limit_amount}`,
        );
      }
    }
  };
}

export function buildRouter(
  db: Db,
  env: Env,
  ctx: { organizationId: string; missionId?: string | null; agentId?: string | null },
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
    });
  };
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
    ],
    catalogTtlMs: env.MODEL_CATALOG_TTL_MS,
    budgetGuard: makeBudgetGuard(db, ctx.organizationId, ctx.missionId),
    ledger,
  });
}
