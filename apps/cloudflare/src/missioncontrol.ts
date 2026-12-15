import { AGENT_CONTRACTS } from './agents.js';
import { forecastAccuracy } from './brain.js';
import { getCoreBalance } from './core.js';
import { getStepBudget } from './missions.js';
import { aiUsage } from './models.js';
import { getQueueBudget } from './pushqueue.js';
import { getPushConfig } from './push.js';
import { getWriteBudget } from './governor.js';
import { latestLearnStatus } from './learn.js';
import { missionControlStrategies } from './strategies.js';
import type { Env } from './providers.js';

/**
 * CF-9 — Mission Control (design §6): ONE read-only aggregation
 * over the existing tables of this same application. No new data
 * is collected and nothing is executed from here — actions live in
 * their modules; this panel only shows. Every section carries
 * `has_data`: a section with no source rows says so explicitly
 * instead of presenting zeros as measurements, and unconfigured
 * subsystems are named (push_unconfigured, ai unverified_live).
 */
export async function getMissionControl(env: Env, organizationId: string): Promise<Record<string, unknown>> {
  const db = env.DB;
  const generatedAt = new Date().toISOString();
  const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();

  // ---- pyramid (CF-7)
  const tiers: Record<string, number> = { worker: 0, supervisor: 0, coordinator: 0 };
  for (const contract of AGENT_CONTRACTS) tiers[contract.pyramidTier] = (tiers[contract.pyramidTier] ?? 0) + 1;
  const findingsOpen = await db
    .prepare("SELECT COUNT(*) AS n FROM findings WHERE org_id = ? AND status = 'proposed'")
    .bind(organizationId)
    .first<{ n: number }>();
  const missionsByStatus = await db
    .prepare('SELECT status, COUNT(*) AS n FROM missions WHERE organization_id = ? GROUP BY status')
    .bind(organizationId)
    .all<{ status: string; n: number }>();
  const missionCounts = Object.fromEntries(missionsByStatus.results.map((r) => [r.status, r.n]));
  const stepsWaiting = await db
    .prepare("SELECT COUNT(*) AS n FROM mission_steps WHERE organization_id = ? AND status = 'waiting_approval' AND decision IS NULL")
    .bind(organizationId)
    .first<{ n: number }>();
  const missionsTotal = Object.values(missionCounts).reduce((a, b) => a + b, 0);

  // ---- budgets
  const usage = await aiUsage(db, env as unknown as Parameters<typeof aiUsage>[1]);
  const steps = await getStepBudget(env);
  const queue = await getQueueBudget(env);
  const writeBudget = await getWriteBudget(db, env).catch(() => null);

  // ---- forecasts (CF-8)
  const forecastCounts = await db
    .prepare('SELECT status, COUNT(*) AS n FROM brain_forecasts WHERE organization_id = ? GROUP BY status')
    .bind(organizationId)
    .all<{ status: string; n: number }>();
  const forecastByStatus = Object.fromEntries(forecastCounts.results.map((r) => [r.status, r.n]));
  const accuracy = await forecastAccuracy(db, organizationId);

  // ---- fortress (CF-8 egress)
  const egress = await db
    .prepare('SELECT outcome, COUNT(*) AS n FROM egress_events WHERE organization_id = ? AND created_at >= ? GROUP BY outcome')
    .bind(organizationId, dayAgo)
    .all<{ outcome: string; n: number }>();
  const egressByOutcome = Object.fromEntries(egress.results.map((r) => [r.outcome, r.n]));
  const egressTotal = Object.values(egressByOutcome).reduce((a, b) => a + b, 0);

  // ---- CORE (CF-11)
  const balance = await getCoreBalance(db, organizationId);
  const sessionsToday = await db
    .prepare('SELECT COUNT(*) AS n FROM core_sessions WHERE organization_id = ? AND created_at >= ?')
    .bind(organizationId, dayAgo)
    .first<{ n: number }>();
  const integrations = await db
    .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active FROM core_integrations WHERE organization_id = ?")
    .bind(organizationId)
    .first<{ total: number; active: number }>();
  const failedCalls = await db
    .prepare("SELECT COUNT(*) AS n FROM core_tool_calls WHERE organization_id = ? AND created_at >= ? AND status IN ('failed','timeout','blocked')")
    .bind(organizationId, dayAgo)
    .first<{ n: number }>();
  const pendingApprovalsCount = await db
    .prepare("SELECT COUNT(*) AS n FROM pending_approvals WHERE organization_id = ? AND status = 'pending'")
    .bind(organizationId)
    .first<{ n: number }>();

  // ---- DREAMS (CF-9)
  const lastRun = await db
    .prepare('SELECT id, run_date, status, finished_at FROM dream_runs WHERE organization_id = ? ORDER BY run_date DESC LIMIT 1')
    .bind(organizationId)
    .first<{ id: string; run_date: string; status: string; finished_at: string | null }>();
  const dreamPending = await db
    .prepare("SELECT COUNT(*) AS n FROM dream_items WHERE organization_id = ? AND status = 'proposed'")
    .bind(organizationId)
    .first<{ n: number }>();
  const latestBrief = await db
    .prepare('SELECT id, brief_date, status FROM morning_briefs WHERE organization_id = ? ORDER BY brief_date DESC LIMIT 1')
    .bind(organizationId)
    .first<{ id: string; brief_date: string; status: string }>();

  // ---- watch (CF-1..CF-6)
  const watchCounts = await db
    .prepare('SELECT status, COUNT(*) AS n FROM watch_targets WHERE organization_id = ? GROUP BY status')
    .bind(organizationId)
    .all<{ status: string; n: number }>();
  const watchByStatus = Object.fromEntries(watchCounts.results.map((r) => [r.status, r.n]));
  const unreadAlerts = await db
    .prepare("SELECT COUNT(*) AS n FROM alerts WHERE organization_id = ? AND status = 'new'")
    .bind(organizationId)
    .first<{ n: number }>();
  const pushConfig = await getPushConfig(env);

  return {
    generated_at: generatedAt,
    organization_id: organizationId,
    // CF-18: the hourly learning cycle's latest state.
    learn: await latestLearnStatus(db, organizationId).catch(() => null),
    pyramid: {
      has_data: missionsTotal > 0 || (findingsOpen?.n ?? 0) > 0,
      agents_by_tier: tiers,
      agents_total: AGENT_CONTRACTS.length,
      findings_open: findingsOpen?.n ?? 0,
      missions_by_status: missionCounts,
      missions_in_progress: (missionCounts['running'] ?? 0) + (missionCounts['waiting_approval'] ?? 0) + (missionCounts['needs_reconciliation'] ?? 0),
      steps_waiting_approval: stepsWaiting?.n ?? 0,
    },
    budgets: {
      has_data: true,
      neurons: { day: usage.day, pool: usage.pool, tiers: usage.tiers, status: 'unverified_live' },
      workflow_steps: { day: steps.day, limit: steps.limit, used: steps.reserved + steps.consumed, available: steps.available },
      queue_ops: { day: queue.day, limit: queue.limit, reserved: queue.ops_reserved, available: queue.ops_available },
      // CF-12: the global D1 write governor (src/governor.ts) —
      // the shared rows-written pool every slice draws from, with
      // its alert level (warn_70 / alert_90 / exhausted).
      d1_writes: writeBudget
        ? { day: writeBudget.day, writes: writeBudget.writes, limit: writeBudget.limit, fraction: writeBudget.fraction, level: writeBudget.level }
        : { status: 'unavailable' },
    },
    forecasts: {
      has_data: (forecastByStatus['open'] ?? 0) + (forecastByStatus['settled'] ?? 0) > 0,
      open: forecastByStatus['open'] ?? 0,
      settled: forecastByStatus['settled'] ?? 0,
      accuracy,
    },
    fortress: {
      has_data: egressTotal > 0,
      window_hours: 24,
      by_outcome: egressByOutcome,
      blocked: egressByOutcome['blocked'] ?? 0,
    },
    core: {
      has_data: balance.agents_active > 0 || (sessionsToday?.n ?? 0) > 0 || (integrations?.total ?? 0) > 0,
      agents_active: balance.agents_active,
      monthly_price_pln_gross: balance.monthly_price_pln_gross,
      minutes: { limit: balance.minutes_limit_total, used: balance.minutes_used_total, remaining: balance.minutes_remaining },
      // CF-12: the two call-type pools and the add-on packs.
      minute_pools: balance.pools,
      packs_active: balance.packs_active,
      pack_offer: balance.pack_offer,
      sessions_24h: sessionsToday?.n ?? 0,
      integrations: { total: integrations?.total ?? 0, active: integrations?.active ?? 0, failed_calls_24h: failedCalls?.n ?? 0 },
      pending_approvals: (pendingApprovalsCount?.n ?? 0) + (stepsWaiting?.n ?? 0),
    },
    dreams: {
      has_data: lastRun !== null,
      last_run: lastRun ? { id: lastRun.id, run_date: lastRun.run_date, status: lastRun.status, finished_at: lastRun.finished_at, items_open: dreamPending?.n ?? 0 } : null,
      proposals_waiting: dreamPending?.n ?? 0,
      latest_brief: latestBrief ? { id: latestBrief.id, brief_date: latestBrief.brief_date, status: latestBrief.status } : null,
    },
    watch: {
      has_data: Object.keys(watchByStatus).length > 0,
      targets_by_status: watchByStatus,
      alerts_unread: unreadAlerts?.n ?? 0,
      push_status: pushConfig ? 'configured' : 'push_unconfigured',
    },
    // CF-24: the strategy layer's summary — planned runs today,
    // plans held at the approval gate, deferred off-peak starts
    // and the strategy forecasts' calibration (labelled
    // ai_prediction inside; full detail on /v1/admin/strategies).
    strategies: await missionControlStrategies(db, organizationId).catch(() => ({ has_data: false, status: 'unavailable' })),
  };
}
