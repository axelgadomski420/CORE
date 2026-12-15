import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import { auditEntryHash, auditGenesisHash } from './util.js';
import { forecastAccuracy } from './brain.js';
import { getCoreBalance } from './core.js';
import { getStepBudget } from './missions.js';
import { aiUsage } from './models.js';
import { fanOutPushEvent, getQueueBudget } from './pushqueue.js';
import { getPushConfig } from './push.js';
import { PROPOSAL_EVIDENCE_THRESHOLD } from './learning.js';
import { invalidateContextCache } from './context.js';
import { runRetention } from './retention.js';
import { scanNumberRenewals } from './numbers.js';
import { qualityReport } from './incidents.js';
import { getWriteBudget } from './governor.js';
import type { Env } from './providers.js';

/**
 * CF-9 — DREAMS: the nightly, deterministic consolidation cycle
 * (design: docs/CF9_DREAMS_MISSION_CONTROL_DESIGN.md).
 *
 * The governing rule (design §0): DREAMS implements, sends and
 * changes NOTHING by itself. The night run reads existing tables,
 * computes deterministically (NO models in v1 — no section needs
 * one) and produces only:
 *   - dream_items: proposals behind the human accept gate
 *     (POST /v1/dreams/items/:id/decide records the decision and
 *     executes nothing — execution goes through the owning module's
 *     existing path), and
 *   - one morning_briefs row per organization, pushed after 07:00
 *     Warsaw time with a FULLY GENERIC push payload.
 *
 * Scheduling inside the Free limits: a second Cron Trigger
 * (30 1 * * * UTC) starts the run; Cloudflare cron has no timezone,
 * so the code re-checks the Europe/Warsaw wall clock and refuses to
 * start outside 01:00-05:00 local. Work is chunked per organization
 * and per section onto the existing core-events queue
 * (kind 'dream_chunk'); without the queue binding the dispatcher
 * processes chunks inline under a hard cap and the mode is named
 * ('inline_fallback'), exactly like the CF-11 session summaries.
 *
 * Privacy shape (design §4.2): dream_items detail/evidence carry
 * identifiers and counts ONLY. A sensitive person fact contributes
 * its id, person id and category — never its value, never even its
 * predicate. Nothing here opens a new egress path: the only network
 * effect in the whole slice is the morning-brief push through the
 * existing CF-3/CF-6 fan-out.
 */

export const DREAMS_CRON = '30 1 * * *';
export const DREAM_SECTIONS = [
  'memory',
  'people',
  'failures',
  'forecasts',
  'budgets',
  'integrations',
  'audit',
  'alerts',
  // CF-15: numbers — the renewal scan for phone numbers whose paid
  // period ends within the window. With auto_renew on it creates
  // prolong orders (which still pass the approval/budget gates in
  // src/numbers.ts); with it off it only reports the expiring
  // numbers as needing a human decision. It never buys anything by
  // itself beyond what the organization's own settings allow.
  'numbers',
  // CF-12: retention — the one section that DOES delete, under
  // the strict rules of src/retention.ts (never the newest
  // snapshot of a target, never an open session's turns, never
  // the middle of the audit chain; the audit prefix is pruned
  // only after link-by-link verification, with the head hash
  // retained in audit_archive_segments).
  'retention',
  // CF-10 (§8): quality — the nightly self-check. Exceptions and
  // counts only: audit-chain integrity, calibration drift,
  // failures older than 7 days without a regression case,
  // lowered autonomy levels, open incidents. A clean night
  // reports no items at all.
  'quality',
] as const;
export type DreamSection = (typeof DREAM_SECTIONS)[number];

const MAX_ORGS_PER_NIGHT = 25;
const DEFAULT_SECTION_ROW_CAP = 200;
const MAX_ITEMS_PER_SECTION = 50;
const INLINE_CHUNK_CAP = 64;
const PROPOSAL_EXPIRY_DAYS = 14;
const AUDIT_SEGMENT_PER_NIGHT = 200;
const FORECAST_MIN_SAMPLE = 5;
const FORECAST_DEVIATION_THRESHOLD = 0.25;
const BUDGET_WARN_FRACTION = 0.8;
/** Person-fact staleness thresholds in days, per category (design
 * §4.2: "wiek ponad próg per rodzaj"); a passed review_after always
 * makes a fact a review candidate regardless of age. */
const FACT_STALE_DAYS: Record<string, number> = { contact: 365, preference: 365 };
const FACT_STALE_DAYS_DEFAULT = 180;

// ------------------------------------------------------------ Warsaw clock
const warsawFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export interface WarsawClock {
  dateKey: string;
  hour: number;
  minute: number;
}

export function warsawClock(date: Date): WarsawClock {
  const parts = Object.fromEntries(warsawFmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    dateKey: `${parts['year']}-${parts['month']}-${parts['day']}`,
    hour: Number(parts['hour'] ?? '0'),
    minute: Number(parts['minute'] ?? '0'),
  };
}

/** The night window: 01:00-05:00 Europe/Warsaw (design §2). */
export function isDreamWindow(date: Date): boolean {
  const { hour } = warsawClock(date);
  return hour >= 1 && hour < 5;
}

// ------------------------------------------------------------ rows & DTOs
export interface DreamRunRow {
  id: string;
  organization_id: string;
  run_date: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  sections_json: string;
  error: string | null;
  created_at: string;
}

export interface DreamItemRow {
  id: string;
  organization_id: string;
  run_id: string;
  kind: string;
  title: string;
  detail_json: string;
  evidence_json: string;
  status: string;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export interface MorningBriefRow {
  id: string;
  organization_id: string;
  run_id: string;
  brief_date: string;
  status: string;
  body_json: string;
  pushed_at: string | null;
  read_at: string | null;
  created_at: string;
}

type SectionResult = {
  status: 'ok' | 'truncated' | 'failed';
  [key: string]: unknown;
};

export function dreamRunDto(r: DreamRunRow): Record<string, unknown> {
  return {
    id: r.id,
    run_date: r.run_date,
    status: r.status,
    started_at: r.started_at,
    finished_at: r.finished_at,
    sections: JSON.parse(r.sections_json) as Record<string, unknown>,
    error: r.error,
  };
}

export function dreamItemDto(r: DreamItemRow): Record<string, unknown> {
  return {
    id: r.id,
    run_id: r.run_id,
    kind: r.kind,
    title: r.title,
    detail: JSON.parse(r.detail_json) as Record<string, unknown>,
    evidence: JSON.parse(r.evidence_json) as unknown,
    status: r.status,
    created_at: r.created_at,
    decided_at: r.decided_at,
    decided_by: r.decided_by,
  };
}

export function briefDto(r: MorningBriefRow): Record<string, unknown> {
  return {
    id: r.id,
    run_id: r.run_id,
    brief_date: r.brief_date,
    status: r.status,
    body: JSON.parse(r.body_json) as Record<string, unknown>,
    pushed_at: r.pushed_at,
    read_at: r.read_at,
    created_at: r.created_at,
  };
}

// ------------------------------------------------------------ item creation (deduped)
/** Insert one proposal unless an identical one (same kind + same
 * evidence signature) is already waiting for a decision — the queue
 * must not grow duplicates night after night for the same fact. */
async function insertDreamItem(
  db: D1Database,
  input: {
    organizationId: string;
    runId: string;
    kind: string;
    title: string;
    detail: Record<string, unknown>;
    evidence: string[];
  },
): Promise<boolean> {
  const signature = `${input.kind}:${[...input.evidence].sort().join(',')}`;
  const { results: open } = await db
    .prepare("SELECT detail_json FROM dream_items WHERE organization_id = ? AND kind = ? AND status = 'proposed' LIMIT 200")
    .bind(input.organizationId, input.kind)
    .all<{ detail_json: string }>();
  for (const row of open) {
    try {
      if ((JSON.parse(row.detail_json) as Record<string, unknown>)['signature'] === signature) return false;
    } catch {
      /* a malformed historical row never blocks a new proposal */
    }
  }
  await db
    .prepare(
      `INSERT INTO dream_items (id, organization_id, run_id, kind, title, detail_json, evidence_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`,
    )
    .bind(
      newId(),
      input.organizationId,
      input.runId,
      input.kind,
      input.title.slice(0, 300),
      JSON.stringify({ ...input.detail, signature }),
      JSON.stringify(input.evidence.slice(0, 50)),
      nowIso(),
    )
    .run();
  return true;
}

// ------------------------------------------------------------ sections
interface SectionCtx {
  env: Env;
  db: D1Database;
  organizationId: string;
  run: DreamRunRow;
  now: Date;
  rowCap: number;
}

/** §4.1 Memory: contested rows, cross-kind subject divergence and
 * duplicate content among CURRENT memories. Proposals only — this
 * section never merges or deletes (design §8). */
async function sectionMemory(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, run, rowCap } = ctx;
  let created = 0;
  let truncated = false;
  const contested = await db
    .prepare("SELECT id, kind, subject_key FROM brain_memories WHERE organization_id = ? AND status = 'contested' ORDER BY updated_at ASC LIMIT ?")
    .bind(organizationId, rowCap + 1)
    .all<{ id: string; kind: string; subject_key: string }>();
  if (contested.results.length > rowCap) truncated = true;
  for (const row of contested.results.slice(0, rowCap)) {
    if (created >= MAX_ITEMS_PER_SECTION) { truncated = true; break; }
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'memory_conflict',
      title: `Sprzeczna pamięć mózgu (${row.kind} / ${row.subject_key}) czeka na rozstrzygnięcie`,
      detail: { memory_id: row.id, memory_kind: row.kind, subject_key: row.subject_key, reason: 'status_contested' },
      evidence: [row.id],
    })) created++;
  }
  const crossKind = await db
    .prepare(
      `SELECT subject_key, COUNT(DISTINCT kind) AS kinds, GROUP_CONCAT(id) AS ids
         FROM brain_memories WHERE organization_id = ? AND status IN ('active','proposed')
        GROUP BY subject_key HAVING kinds > 1 ORDER BY subject_key ASC LIMIT ?`,
    )
    .bind(organizationId, rowCap + 1)
    .all<{ subject_key: string; kinds: number; ids: string }>();
  if (crossKind.results.length > rowCap) truncated = true;
  for (const row of crossKind.results.slice(0, rowCap)) {
    if (created >= MAX_ITEMS_PER_SECTION) { truncated = true; break; }
    const ids = row.ids.split(',');
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'memory_conflict',
      title: `Ten sam temat (${row.subject_key}) ma bieżące wpisy w ${row.kinds} rodzajach pamięci`,
      detail: { subject_key: row.subject_key, kinds: row.kinds, memory_ids: ids, reason: 'cross_kind_divergence' },
      evidence: ids,
    })) created++;
  }
  const duplicates = await db
    .prepare(
      `SELECT COUNT(*) AS c, GROUP_CONCAT(id) AS ids, GROUP_CONCAT(subject_key) AS subjects
         FROM brain_memories WHERE organization_id = ? AND status IN ('active','proposed')
        GROUP BY content_json HAVING c > 1 ORDER BY c DESC LIMIT ?`,
    )
    .bind(organizationId, rowCap + 1)
    .all<{ c: number; ids: string; subjects: string }>();
  if (duplicates.results.length > rowCap) truncated = true;
  for (const row of duplicates.results.slice(0, rowCap)) {
    if (created >= MAX_ITEMS_PER_SECTION) { truncated = true; break; }
    const ids = row.ids.split(',');
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'memory_duplicate',
      title: `Identyczna treść pamięci występuje pod ${row.c} tematami`,
      detail: { copies: row.c, memory_ids: ids, subject_keys: row.subjects.split(',') },
      evidence: ids,
    })) created++;
  }
  return {
    status: truncated ? 'truncated' : 'ok',
    proposals_created: created,
    contested: contested.results.length,
    cross_kind_subjects: crossKind.results.length,
    duplicate_groups: duplicates.results.length,
    ...(truncated ? { skipped_beyond_cap: true } : {}),
  };
}

/** §4.2 People: stale or review-due facts. The item carries the
 * person id, the fact id and the category ONLY — for a sensitive
 * fact not even the predicate leaves this function (design §4.2). */
async function sectionPeople(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, run, now, rowCap } = ctx;
  const nowIsoStr = now.toISOString();
  const staleBefore = new Date(now.getTime() - 90 * 86_400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT id, person_id, category, predicate, sensitivity, observed_at, review_after
         FROM person_facts
        WHERE organization_id = ? AND status = 'active'
          AND ((review_after IS NOT NULL AND review_after < ?) OR observed_at < ?)
        ORDER BY observed_at ASC LIMIT ?`,
    )
    .bind(organizationId, nowIsoStr, staleBefore, rowCap + 1)
    .all<{ id: string; person_id: string; category: string; predicate: string; sensitivity: string; observed_at: string; review_after: string | null }>();
  let truncated = results.length > rowCap;
  let created = 0;
  let candidates = 0;
  for (const fact of results.slice(0, rowCap)) {
    const ageDays = Math.floor((now.getTime() - new Date(fact.observed_at).getTime()) / 86_400_000);
    const threshold = FACT_STALE_DAYS[fact.category] ?? FACT_STALE_DAYS_DEFAULT;
    const reviewDue = fact.review_after !== null && fact.review_after < nowIsoStr;
    if (!reviewDue && ageDays < threshold) continue;
    candidates++;
    if (created >= MAX_ITEMS_PER_SECTION) { truncated = true; break; }
    const detail: Record<string, unknown> = {
      person_id: fact.person_id,
      fact_id: fact.id,
      category: fact.category,
      sensitivity: fact.sensitivity,
      age_days: ageDays,
      reason: reviewDue ? 'review_after_passed' : 'stale_age',
    };
    // The predicate is a structural label, safe for standard facts;
    // for sensitive facts the category alone is the "rodzaj faktu".
    if (fact.sensitivity !== 'sensitive') detail['predicate'] = fact.predicate;
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'person_fact_stale',
      title: 'Fakt o osobie wymaga przeglądu (wiek lub termin przeglądu)',
      detail,
      evidence: [fact.id],
    })) created++;
  }
  return { status: truncated ? 'truncated' : 'ok', proposals_created: created, stale_candidates: candidates, scanned: results.length };
}

/** §4.3 Failures -> learning candidates: a Failure Memory cluster at
 * the CF-7 evidence threshold (>= 3 occurrences) is pointed at the
 * existing learning_proposals path. DREAMS never opens a parallel
 * learning channel. */
async function sectionFailures(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, run, rowCap } = ctx;
  const { results } = await db
    .prepare('SELECT id, fingerprint, strategy_key, error_class, occurrences FROM failures WHERE org_id = ? ORDER BY occurrences DESC, last_seen_at DESC LIMIT ?')
    .bind(organizationId, rowCap + 1)
    .all<{ id: string; fingerprint: string; strategy_key: string; error_class: string; occurrences: number }>();
  let created = 0;
  let truncated = results.length > rowCap;
  let clustersAtThreshold = 0;
  for (const failure of results.slice(0, rowCap)) {
    if (failure.occurrences < PROPOSAL_EVIDENCE_THRESHOLD) continue;
    clustersAtThreshold++;
    if (created >= MAX_ITEMS_PER_SECTION) { truncated = true; break; }
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'learning_candidate',
      title: `Klaster błędów "${failure.strategy_key}" osiągnął próg dowodów (${failure.occurrences})`,
      detail: { fingerprint: failure.fingerprint, strategy_key: failure.strategy_key, error_class: failure.error_class, occurrences: failure.occurrences, evidence_threshold: PROPOSAL_EVIDENCE_THRESHOLD },
      evidence: [failure.id],
    })) created++;
  }
  return {
    status: truncated ? 'truncated' : 'ok',
    proposals_created: created,
    failure_rows: results.length,
    clusters_at_threshold: clustersAtThreshold,
  };
}

/** §4.4 Forecasts: calibration deviation of forecasts settled since
 * the previous run, with the same arithmetic family as
 * GET /v1/brain/forecast/accuracy (which the brief also quotes). */
async function sectionForecasts(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, run } = ctx;
  const prev = await db
    .prepare('SELECT started_at FROM dream_runs WHERE organization_id = ? AND id != ? ORDER BY started_at DESC LIMIT 1')
    .bind(organizationId, run.id)
    .first<{ started_at: string }>();
  const since = prev?.started_at ?? '1970-01-01T00:00:00.000Z';
  const { results } = await db
    .prepare("SELECT id, task_type, outcomes_json, settled_outcome_key, brier_score FROM brain_forecasts WHERE organization_id = ? AND status = 'settled' AND settled_at > ?")
    .bind(organizationId, since)
    .all<{ id: string; task_type: string; outcomes_json: string; settled_outcome_key: string; brier_score: number | null }>();
  const byType = new Map<string, { n: number; predictedSuccess: number; observedSuccess: number; brier: number; ids: string[] }>();
  for (const row of results) {
    const outcomes = JSON.parse(row.outcomes_json) as { key: string; probability: number }[];
    const pSuccess = outcomes.find((o) => o.key === 'success')?.probability ?? 0;
    const agg = byType.get(row.task_type) ?? { n: 0, predictedSuccess: 0, observedSuccess: 0, brier: 0, ids: [] };
    agg.n++;
    agg.predictedSuccess += pSuccess;
    agg.observedSuccess += row.settled_outcome_key === 'success' ? 1 : 0;
    agg.brier += row.brier_score ?? 0;
    agg.ids.push(row.id);
    byType.set(row.task_type, agg);
  }
  let created = 0;
  const reviewed: Record<string, unknown>[] = [];
  for (const [taskType, agg] of byType) {
    const meanPredicted = agg.predictedSuccess / agg.n;
    const observedRate = agg.observedSuccess / agg.n;
    const deviation = Math.abs(meanPredicted - observedRate);
    reviewed.push({ task_type: taskType, settled: agg.n, deviation: Math.round(deviation * 1000) / 1000 });
    if (agg.n < FORECAST_MIN_SAMPLE || deviation < FORECAST_DEVIATION_THRESHOLD) continue;
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'forecast_review',
      title: `Kalibracja prognoz (${taskType}) odbiega od rzeczywistości o ${Math.round(deviation * 100)} pkt proc.`,
      detail: {
        task_type: taskType,
        sample: agg.n,
        mean_predicted_success: Math.round(meanPredicted * 1000) / 1000,
        observed_success_rate: Math.round(observedRate * 1000) / 1000,
        deviation: Math.round(deviation * 1000) / 1000,
        mean_brier: Math.round((agg.brier / agg.n) * 1000) / 1000,
      },
      evidence: agg.ids,
    })) created++;
  }
  const accuracy = await forecastAccuracy(db, organizationId);
  return {
    status: 'ok',
    proposals_created: created,
    settled_since_last_run: results.length,
    by_task_type: reviewed,
    total_settled: accuracy['total_settled'],
    calibration_status: (accuracy['total_settled'] as number) >= 10 ? 'tracking' : 'insufficient_data',
  };
}

/** §4.5 Budgets: CORE minutes per organization + the account-wide
 * neuron/step/queue budgets (the platform quotas are per account,
 * so their warnings are labelled scope 'account'). */
async function sectionBudgets(ctx: SectionCtx): Promise<SectionResult> {
  const { env, db, organizationId, run } = ctx;
  let created = 0;
  const warn = async (scope: string, title: string, detail: Record<string, unknown>): Promise<void> => {
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'budget_warning', title,
      detail: { scope, ...detail },
      evidence: [`budget:${scope}:${run.run_date}`],
    })) created++;
  };
  const balance = await getCoreBalance(db, organizationId);
  if (balance.minutes_limit_total > 0 && balance.minutes_remaining / balance.minutes_limit_total <= 1 - BUDGET_WARN_FRACTION) {
    await warn('core_minutes', `Minuty CORE bliskie wyczerpania (${balance.minutes_remaining}/${balance.minutes_limit_total} pozostało)`, {
      minutes_remaining: balance.minutes_remaining,
      minutes_limit_total: balance.minutes_limit_total,
      minutes_used_total: balance.minutes_used_total,
      agents_active: balance.agents_active,
    });
  }
  const usage = await aiUsage(db, env as unknown as Parameters<typeof aiUsage>[1]);
  const tiersOver: Record<string, unknown>[] = [];
  for (const tier of usage.tiers) {
    const spent = tier.used_neurons + tier.reserved_neurons;
    if (tier.budget_neurons > 0 && spent / tier.budget_neurons >= BUDGET_WARN_FRACTION) {
      tiersOver.push({ tier: tier.tier, spent_neurons: spent, budget_neurons: tier.budget_neurons });
    }
  }
  if (tiersOver.length > 0) {
    await warn('neurons', 'Budżet Neuronów Workers AI bliski dziennego limitu', { day: usage.day, pool: usage.pool, tiers_over: tiersOver });
  }
  const steps = await getStepBudget(env);
  const stepsUsed = steps.reserved + steps.consumed;
  if (steps.limit > 0 && stepsUsed / steps.limit >= BUDGET_WARN_FRACTION) {
    await warn('workflow_steps', 'Budżet kroków Workflow bliski dziennego limitu', { day: steps.day, used: stepsUsed, limit: steps.limit });
  }
  const queue = await getQueueBudget(env);
  if (queue.limit > 0 && queue.ops_reserved / queue.limit >= BUDGET_WARN_FRACTION) {
    await warn('queue_ops', 'Budżet operacji kolejki push bliski dziennego limitu', { day: queue.day, ops_reserved: queue.ops_reserved, limit: queue.limit });
  }
  return {
    status: 'ok',
    proposals_created: created,
    core_minutes: { remaining: balance.minutes_remaining, limit: balance.minutes_limit_total, used: balance.minutes_used_total },
    neurons_day: usage.day,
    steps: { used: stepsUsed, limit: steps.limit },
    queue_ops: { reserved: queue.ops_reserved, limit: queue.limit },
  };
}

/** §4.6 Integrations: failed/timed-out/blocked tool calls and
 * blocked egress of the last 24 h, grouped. A blocked exit is
 * REPORTED, never "fixed" by loosening the fortress. */
async function sectionIntegrations(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, run, now, rowCap } = ctx;
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT integration_id, tool_name, status, COUNT(*) AS c FROM core_tool_calls
        WHERE organization_id = ? AND created_at >= ? AND status IN ('failed','timeout','blocked')
        GROUP BY integration_id, tool_name, status ORDER BY c DESC LIMIT ?`,
    )
    .bind(organizationId, since, rowCap + 1)
    .all<{ integration_id: string; tool_name: string; status: string; c: number }>();
  let truncated = results.length > rowCap;
  const byIntegration = new Map<string, { tool_name: string; failed: number; timeout: number; blocked: number }>();
  for (const row of results.slice(0, rowCap)) {
    const agg = byIntegration.get(row.integration_id) ?? { tool_name: row.tool_name, failed: 0, timeout: 0, blocked: 0 };
    if (row.status === 'failed') agg.failed += row.c;
    if (row.status === 'timeout') agg.timeout += row.c;
    if (row.status === 'blocked') agg.blocked += row.c;
    byIntegration.set(row.integration_id, agg);
  }
  let created = 0;
  for (const [integrationId, agg] of byIntegration) {
    if (created >= MAX_ITEMS_PER_SECTION) { truncated = true; break; }
    const { results: ids } = await db
      .prepare("SELECT id FROM core_tool_calls WHERE organization_id = ? AND integration_id = ? AND created_at >= ? AND status IN ('failed','timeout','blocked') ORDER BY created_at DESC LIMIT 20")
      .bind(organizationId, integrationId, since)
      .all<{ id: string }>();
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'integration_health',
      title: `Integracja ${agg.tool_name}: ${agg.failed + agg.timeout + agg.blocked} nieudanych wywołań w dobie`,
      detail: { integration_id: integrationId, tool_name: agg.tool_name, failed: agg.failed, timeout: agg.timeout, blocked: agg.blocked, window_hours: 24 },
      evidence: ids.map((r) => r.id),
    })) created++;
  }
  const blocked = await db
    .prepare("SELECT destination_host, COUNT(*) AS c FROM egress_events WHERE organization_id = ? AND outcome = 'blocked' AND created_at >= ? GROUP BY destination_host ORDER BY c DESC LIMIT 20")
    .bind(organizationId, since)
    .all<{ destination_host: string; c: number }>();
  const blockedTotal = blocked.results.reduce((acc, r) => acc + r.c, 0);
  if (blockedTotal > 0 && created < MAX_ITEMS_PER_SECTION) {
    const { results: ids } = await db
      .prepare("SELECT id FROM egress_events WHERE organization_id = ? AND outcome = 'blocked' AND created_at >= ? ORDER BY created_at DESC LIMIT 20")
      .bind(organizationId, since)
      .all<{ id: string }>();
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'integration_health',
      title: `Forteca egress zablokowała ${blockedTotal} wyjść w dobie`,
      detail: { egress_blocked_total: blockedTotal, by_host: Object.fromEntries(blocked.results.map((r) => [r.destination_host, r.c])), window_hours: 24 },
      evidence: ids.map((r) => r.id),
    })) created++;
  }
  return {
    status: truncated ? 'truncated' : 'ok',
    proposals_created: created,
    unhealthy_integrations: byIntegration.size,
    egress_blocked_24h: blockedTotal,
  };
}

/** §4.7 Audit: rotational verification of one hash-chain segment
 * per night. The cursor lives in the previous run's sections (the
 * most recent run of ANY organization — the chain is one per
 * database). Full verification stays on GET /v1/audit/verify. */
async function sectionAudit(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, run } = ctx;
  const prevRun = await db
    .prepare('SELECT sections_json FROM dream_runs WHERE id != ? ORDER BY started_at DESC LIMIT 1')
    .bind(run.id)
    .first<{ sections_json: string }>();
  let cursor = 0;
  if (prevRun) {
    try {
      const sections = JSON.parse(prevRun.sections_json) as Record<string, Record<string, unknown>>;
      const next = sections['audit']?.['next_seq'];
      if (typeof next === 'number' && next > 0) cursor = next;
    } catch { /* a malformed historical sections blob restarts the rotation at 0 */ }
  }
  const genesis = await auditGenesisHash();
  let prevHash = genesis;
  if (cursor > 0) {
    const at = await db.prepare('SELECT entry_hash FROM audit_logs WHERE seq = ?').bind(cursor).first<{ entry_hash: string | null }>();
    if (at?.entry_hash) prevHash = at.entry_hash;
  }
  const { results } = await db
    .prepare('SELECT seq, organization_id, actor_type, action, entity_type, entity_id, metadata, prev_hash, entry_hash FROM audit_logs WHERE seq > ? ORDER BY seq ASC LIMIT ?')
    .bind(cursor, AUDIT_SEGMENT_PER_NIGHT)
    .all<Record<string, unknown>>();
  let checked = 0;
  let legacy = 0;
  let chainedSeen = 0;
  let exceptionSeq: number | null = null;
  for (const row of results) {
    const seq = Number(row['seq']);
    if (row['prev_hash'] === null || row['entry_hash'] === null) {
      legacy++;
      if (chainedSeen > 0 && exceptionSeq === null) exceptionSeq = seq;
      continue;
    }
    chainedSeen++;
    if (exceptionSeq !== null) break;
    if (row['prev_hash'] !== prevHash) { exceptionSeq = seq; break; }
    const expected = await auditEntryHash(prevHash, {
      organizationId: (row['organization_id'] as string | null) ?? null,
      actorType: String(row['actor_type']),
      action: String(row['action']),
      entityType: (row['entity_type'] as string | null) ?? null,
      entityId: (row['entity_id'] as string | null) ?? null,
      metadata: JSON.parse(String(row['metadata'] ?? '{}')) as Record<string, unknown>,
    });
    if (expected !== row['entry_hash']) { exceptionSeq = seq; break; }
    prevHash = String(row['entry_hash']);
    checked++;
  }
  const nextSeq = results.length > 0 ? Number(results[results.length - 1]!['seq']) : cursor;
  let created = 0;
  if (exceptionSeq !== null) {
    if (await insertDreamItem(db, {
      organizationId, runId: run.id, kind: 'audit_exception',
      title: `Rotacyjna weryfikacja łańcucha audytu znalazła rozjazd przy wpisie ${exceptionSeq}`,
      detail: { broken_at_seq: exceptionSeq, segment_from_seq: cursor, note: 'Pełna weryfikacja: GET /v1/audit/verify' },
      evidence: [`audit_seq:${exceptionSeq}`],
    })) created++;
  }
  return {
    status: 'ok',
    proposals_created: created,
    checked,
    legacy_entries: legacy,
    from_seq: cursor,
    next_seq: exceptionSeq !== null ? cursor : nextSeq,
    exception_seq: exceptionSeq,
  };
}

/** §4.8 Alert digest: counts only, into the brief — no proposals. */
async function sectionAlerts(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, now, rowCap } = ctx;
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const { results } = await db
    .prepare("SELECT watch_id, COUNT(*) AS c FROM alerts WHERE organization_id = ? AND status = 'new' AND created_at >= ? GROUP BY watch_id ORDER BY c DESC LIMIT ?")
    .bind(organizationId, since, rowCap + 1)
    .all<{ watch_id: string; c: number }>();
  const truncated = results.length > rowCap;
  const unread = results.slice(0, rowCap).reduce((acc, r) => acc + r.c, 0);
  return {
    status: truncated ? 'truncated' : 'ok',
    unread_24h: unread,
    by_target: results.slice(0, rowCap).map((r) => ({ watch_id: r.watch_id, count: r.c })),
  };
}

/** §4.9 (CF-12) Retention + governor readout: prunes what
 * src/retention.ts allows (database-global: whichever org chunk
 * runs first does the deleting; later chunks the same night
 * observe zeros) and reports the D1 write governor's level into
 * the run, so the morning brief carries the shared-pool state.
 * Retention creates NO proposals — it is maintenance with counts,
 * not a decision. */
async function sectionRetention(ctx: SectionCtx): Promise<SectionResult> {
  const { env, organizationId, now } = ctx;
  const result = await runRetention(env, organizationId, now);
  const budget = await getWriteBudget(env.DB, env).catch(() => null);
  return {
    status: 'ok',
    proposals_created: 0,
    window_days: result.window_days,
    snapshots_deleted: result.snapshots_deleted,
    core_turns_deleted: result.core_turns_deleted,
    audit_pruned_entries: result.audit.pruned_entries,
    audit_segment_id: result.audit.segment_id,
    audit_verified: result.audit.verified,
    ...(result.audit.skipped_reason ? { audit_skipped_reason: result.audit.skipped_reason } : {}),
    write_governor: budget
      ? { day: budget.day, writes: budget.writes, limit: budget.limit, level: budget.level }
      : { status: 'unavailable' },
  };
}

async function sectionNumbers(ctx: SectionCtx): Promise<SectionResult> {
  const { env, organizationId, now } = ctx;
  const scan = await scanNumberRenewals(env, organizationId, now);
  return {
    status: 'ok',
    proposals_created: 0,
    expiring_numbers: scan.expiring,
    renewal_orders_created: scan.renewal_orders_created,
    needs_attention: scan.needs_attention.length,
    provider_configured: scan.provider_configured,
  };
}

/** CF-10 (§8): the nightly quality self-check — exceptions only.
 * One dream item (an audit_exception) names every exception class
 * with its offenders; a clean organization produces none. The
 * section never breaks the run: its own failure settles as a
 * failed section, like any other. */
async function sectionQuality(ctx: SectionCtx): Promise<SectionResult> {
  const { db, organizationId, run } = ctx;
  try {
    const report = await qualityReport(db, organizationId);
    const exceptions = report['exceptions'] as string[];
    let created = 0;
    if (exceptions.length > 0) {
      const titles: Record<string, string> = {
        audit_chain_broken: 'Łańcuch audytu NIE przechodzi weryfikacji',
        calibration_drift: 'Dryf kalibracji pewności u agentów',
        failures_without_regression_case: 'Błędy starsze niż 7 dni bez przypadku regresyjnego',
        open_incidents: 'Otwarte incydenty niezawodności',
      };
      if (
        await insertDreamItem(db, {
          organizationId,
          runId: run.id,
          kind: 'audit_exception',
          title: `Wyjątki jakości CF-10: ${exceptions.map((e) => titles[e] ?? e).join('; ')}`,
          detail: { exceptions, report },
          evidence: [],
        })
      ) {
        created++;
      }
    }
    return {
      status: 'ok',
      proposals_created: 0,
      exceptions: exceptions.length,
      items_created: created,
      clean: report['clean'],
      open_incidents: report['open_incidents'],
    };
  } catch (e) {
    return { status: 'failed', error: e instanceof Error ? e.message : String(e), proposals_created: 0 };
  }
}

const SECTION_FNS: Record<DreamSection, (ctx: SectionCtx) => Promise<SectionResult>> = {
  memory: sectionMemory,
  people: sectionPeople,
  failures: sectionFailures,
  forecasts: sectionForecasts,
  budgets: sectionBudgets,
  integrations: sectionIntegrations,
  audit: sectionAudit,
  alerts: sectionAlerts,
  numbers: sectionNumbers,
  retention: sectionRetention,
  quality: sectionQuality,
};

// ------------------------------------------------------------ run lifecycle
async function loadRun(db: D1Database, runId: string): Promise<DreamRunRow | null> {
  return db.prepare('SELECT * FROM dream_runs WHERE id = ?').bind(runId).first<DreamRunRow>();
}

/** Proposals expire after 14 days without a decision (design §3),
 * so the decision queue cannot grow without bound. */
export async function expireDreamItems(db: D1Database, organizationId: string, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - PROPOSAL_EXPIRY_DAYS * 86_400_000).toISOString();
  const res = await db
    .prepare("UPDATE dream_items SET status = 'expired' WHERE organization_id = ? AND status = 'proposed' AND created_at < ?")
    .bind(organizationId, cutoff)
    .run();
  return res.meta.changes ?? 0;
}

/** Process ONE chunk (one organization, one section). Idempotent:
 * a section already settled in sections_json is never recomputed.
 * A failing section settles as 'failed' and does NOT kill the run
 * (design §4, test 7). When the last section settles, the run is
 * finalized and the morning brief is built. */
export async function processDreamChunk(
  env: Env,
  input: { organizationId: string; runId: string; section: string; now?: Date; rowCap?: number },
): Promise<{ section: string; status: string; finalized: boolean }> {
  const db = env.DB;
  const section = input.section as DreamSection;
  if (!DREAM_SECTIONS.includes(section)) return { section: input.section, status: 'unknown_section', finalized: false };
  const run = await loadRun(db, input.runId);
  if (!run || run.organization_id !== input.organizationId) return { section, status: 'run_not_found', finalized: false };
  if (run.status === 'done' || run.status === 'truncated') return { section, status: 'already_final', finalized: true };
  const sections = JSON.parse(run.sections_json) as Record<string, SectionResult>;
  if (sections[section] && sections[section].status !== undefined) {
    return { section, status: 'already_settled', finalized: false };
  }
  let result: SectionResult;
  try {
    result = await SECTION_FNS[section]({
      env,
      db,
      organizationId: input.organizationId,
      run,
      now: input.now ?? new Date(),
      rowCap: input.rowCap ?? DEFAULT_SECTION_ROW_CAP,
    });
  } catch (e) {
    // Section failures are data, not run failures: the raw error is
    // logged server-side, the run records only the generic marker
    // (the CF audit rule: no raw D1/SQLite text in stored output).
    console.error(`core dreams section ${section} failed:`, e instanceof Error ? e.message : String(e));
    result = { status: 'failed', error: 'section_failed' };
  }
  sections[section] = result;
  const allSettled = DREAM_SECTIONS.every((s) => sections[s]?.status !== undefined);
  await db
    .prepare('UPDATE dream_runs SET sections_json = ? WHERE id = ?')
    .bind(JSON.stringify(sections), run.id)
    .run();
  if (!allSettled) return { section, status: result.status, finalized: false };
  await finalizeDreamRun(env, run.id);
  return { section, status: result.status, finalized: true };
}

/** Finalize a run: status from its sections, then build the one
 * morning brief for the run's date (design §5). */
export async function finalizeDreamRun(env: Env, runId: string): Promise<DreamRunRow | null> {
  const db = env.DB;
  const run = await loadRun(db, runId);
  if (!run || run.status === 'done' || run.status === 'truncated') return run;
  const sections = JSON.parse(run.sections_json) as Record<string, SectionResult>;
  const truncated = DREAM_SECTIONS.some((s) => sections[s]?.status === 'truncated');
  const now = nowIso();
  await db
    .prepare('UPDATE dream_runs SET status = ?, finished_at = ? WHERE id = ?')
    .bind(truncated ? 'truncated' : 'done', now, runId)
    .run();
  const { results: byKind } = await db
    .prepare('SELECT kind, COUNT(*) AS c FROM dream_items WHERE run_id = ? GROUP BY kind ORDER BY kind ASC')
    .bind(runId)
    .all<{ kind: string; c: number }>();
  const proposalsTotal = byKind.reduce((acc, r) => acc + r.c, 0);
  const body = {
    run_id: runId,
    brief_date: run.run_date,
    proposals_total: proposalsTotal,
    proposals_by_kind: Object.fromEntries(byKind.map((r) => [r.kind, r.c])),
    alerts: sections['alerts'] ?? { status: 'failed' },
    budgets: sections['budgets'] ?? { status: 'failed' },
    forecasts: sections['forecasts'] ?? { status: 'failed' },
    sections: Object.fromEntries(DREAM_SECTIONS.map((s) => [s, sections[s]?.status ?? 'missing'])),
    note: 'Brief zawiera wyłącznie liczby i odnośniki do propozycji — decyzje należą do człowieka (bramka akceptacji DREAMS).',
  };
  await db
    .prepare(
      `INSERT INTO morning_briefs (id, organization_id, run_id, brief_date, status, body_json, created_at)
       VALUES (?, ?, ?, ?, 'ready', ?, ?) ON CONFLICT (organization_id, brief_date) DO NOTHING`,
    )
    .bind(newId(), run.organization_id, runId, run.run_date, JSON.stringify(body), now)
    .run();
  await appendAudit(db, {
    organizationId: run.organization_id,
    actorType: 'system',
    action: 'dreams.run_completed',
    entityType: 'dream_run',
    entityId: runId,
    metadata: { run_date: run.run_date, status: truncated ? 'truncated' : 'done', proposals: proposalsTotal },
  }).catch(() => undefined);
  // CF-24: a new brief is new L1 source data — drop the cached
  // brief section (the brief-row-id version tag already makes
  // the old entry unreachable; this frees it eagerly).
  await invalidateContextCache(db, run.organization_id, 'l1_brief').catch(() => undefined);
  return loadRun(db, runId);
}

export interface DreamsNightResult {
  status: 'completed' | 'refused_outside_window' | 'no_organizations';
  mode: 'queue' | 'inline_fallback' | null;
  warsaw: WarsawClock;
  organizations: number;
  organizations_truncated: number;
  runs: { organization_id: string; run_id: string; run_status: string }[];
}

/** The night dispatcher (second Cron Trigger, 30 1 * * * UTC).
 * Refuses outside the Warsaw night window; idempotent per
 * (organization, Warsaw date) via the UNIQUE constraint — a second
 * trigger the same night returns the existing runs. */
export async function runDreamsNight(
  env: Env,
  opts: { now?: Date; maxOrgs?: number; rowCap?: number; inlineChunkCap?: number; forceInline?: boolean } = {},
): Promise<DreamsNightResult> {
  const now = opts.now ?? new Date();
  const clock = warsawClock(now);
  if (!isDreamWindow(now)) {
    return { status: 'refused_outside_window', mode: null, warsaw: clock, organizations: 0, organizations_truncated: 0, runs: [] };
  }
  const db = env.DB;
  const { results: orgRows } = await db
    .prepare('SELECT organization_id FROM api_keys WHERE revoked_at IS NULL GROUP BY organization_id ORDER BY organization_id ASC')
    .all<{ organization_id: string }>();
  const maxOrgs = opts.maxOrgs ?? MAX_ORGS_PER_NIGHT;
  const orgs = orgRows.slice(0, maxOrgs);
  if (orgs.length === 0) {
    return { status: 'no_organizations', mode: null, warsaw: clock, organizations: 0, organizations_truncated: 0, runs: [] };
  }
  const useQueue = Boolean(env.CORE_EVENTS_QUEUE) && !opts.forceInline;
  const runs: DreamsNightResult['runs'] = [];
  let inlineBudget = opts.inlineChunkCap ?? INLINE_CHUNK_CAP;
  for (const { organization_id: orgId } of orgs) {
    await expireDreamItems(db, orgId, now);
    const runId = newId();
    await db
      .prepare(
        `INSERT INTO dream_runs (id, organization_id, run_date, status, started_at, sections_json, created_at)
         VALUES (?, ?, ?, 'running', ?, '{}', ?) ON CONFLICT (organization_id, run_date) DO NOTHING`,
      )
      .bind(runId, orgId, clock.dateKey, now.toISOString(), now.toISOString())
      .run();
    const run = await db
      .prepare('SELECT * FROM dream_runs WHERE organization_id = ? AND run_date = ?')
      .bind(orgId, clock.dateKey)
      .first<DreamRunRow>();
    if (!run) continue;
    runs.push({ organization_id: orgId, run_id: run.id, run_status: run.status });
    if (run.status === 'done' || run.status === 'truncated') continue;
    if (useQueue) {
      for (const section of DREAM_SECTIONS) {
        await env.CORE_EVENTS_QUEUE!.send({ kind: 'dream_chunk', organization_id: orgId, run_id: run.id, section });
      }
    } else {
      for (const section of DREAM_SECTIONS) {
        if (inlineBudget <= 0) break;
        inlineBudget--;
        await processDreamChunk(env, { organizationId: orgId, runId: run.id, section, now, ...(opts.rowCap !== undefined ? { rowCap: opts.rowCap } : {}) });
      }
    }
  }
  const refreshed: DreamsNightResult['runs'] = [];
  for (const r of runs) {
    const run = await loadRun(db, r.run_id);
    refreshed.push({ organization_id: r.organization_id, run_id: r.run_id, run_status: run?.status ?? r.run_status });
  }
  return {
    status: 'completed',
    mode: useQueue ? 'queue' : 'inline_fallback',
    warsaw: clock,
    organizations: orgs.length,
    organizations_truncated: Math.max(0, orgRows.length - orgs.length),
    runs: refreshed,
  };
}

// ------------------------------------------------------------ morning brief dispatch
/** Send due briefs through the existing push fan-out. Runs on the
 * 15-minute watch cron (design §2: no third trigger): before 07:00
 * Warsaw nothing is sent; without VAPID the brief is marked
 * push_unconfigured and waits in the API/PWA — a named state, not
 * a fake send. The push payload is the generic morning_brief text
 * (src/push.ts) — no brief content ever leaves in a payload. */
export async function dispatchMorningBriefs(
  env: Env,
  now: Date = new Date(),
): Promise<{ sent: number; unconfigured: number; reason?: string }> {
  const clock = warsawClock(now);
  if (clock.hour < 7) return { sent: 0, unconfigured: 0, reason: 'before_07_warsaw' };
  const db = env.DB;
  const { results } = await db
    .prepare("SELECT * FROM morning_briefs WHERE status IN ('ready','push_unconfigured') AND brief_date <= ? ORDER BY brief_date ASC LIMIT 50")
    .bind(clock.dateKey)
    .all<MorningBriefRow>();
  let sent = 0;
  let unconfigured = 0;
  const config = await getPushConfig(env);
  for (const brief of results) {
    if (!config) {
      if (brief.status === 'ready') {
        await db.prepare("UPDATE morning_briefs SET status = 'push_unconfigured' WHERE id = ?").bind(brief.id).run();
      }
      unconfigured++;
      continue;
    }
    // Claim-then-fan-out, the CF-3/CF-6 contract: the conditional
    // UPDATE is the one-shot marker, so a cron re-run never pushes
    // the same brief twice.
    const claimed = await db
      .prepare("UPDATE morning_briefs SET status = 'pushed', pushed_at = ? WHERE id = ? AND status IN ('ready','push_unconfigured') RETURNING organization_id")
      .bind(nowIso(), brief.id)
      .first<{ organization_id: string }>();
    if (!claimed) continue;
    await fanOutPushEvent(env, {
      organizationId: claimed.organization_id,
      type: 'morning_brief',
      eventKind: 'morning_brief',
      eventId: brief.id,
    });
    sent++;
  }
  return { sent, unconfigured };
}

// ------------------------------------------------------------ decisions & reads (API helpers)
const DECIDE_HINTS: Record<string, string> = {
  memory_conflict: 'Decyzja odnotowana. Wykonanie idzie istniejącą ścieżką pamięci mózgu (POST /v1/brain/memory) — DREAMS niczego nie scala ani nie kasuje samodzielnie.',
  memory_duplicate: 'Decyzja odnotowana. Wykonanie idzie istniejącą ścieżką pamięci mózgu — DREAMS niczego nie scala ani nie kasuje samodzielnie.',
  learning_candidate: 'Decyzja odnotowana. Wykonanie idzie bramką nauki CF-7 (POST /v1/learning/proposals: min. 3 dowody, backtest, akceptacja człowieka).',
  failure_cluster: 'Decyzja odnotowana. Wykonanie idzie bramką nauki CF-7 (POST /v1/learning/proposals).',
  person_fact_stale: 'Decyzja odnotowana. Wykonanie idzie ścieżką ludzi CF-8 (korekta faktu przez API people) — DREAMS nie aktualizuje faktów.',
  forecast_review: 'Decyzja odnotowana. Kalibracja prognoz zmienia się wyłącznie przez rozliczenia feedbacku (CF-8 FORECAST).',
  budget_warning: 'Decyzja odnotowana. Budżetów nie zmienia DREAMS — limity zmienia właściciel konfiguracją.',
  integration_health: 'Decyzja odnotowana. Forteca egress nie jest luzowana przez DREAMS; naprawa integracji należy do jej właściciela.',
  audit_exception: 'Decyzja odnotowana. Pełna weryfikacja łańcucha: GET /v1/audit/verify.',
};

/** Record the human decision on a DREAMS proposal. Accepting
 * EXECUTES NOTHING (design §5): it is a decision record; the
 * owning module's existing path performs any change. */
export async function decideDreamItem(
  db: D1Database,
  key: ApiKeyContext,
  itemId: string,
  decision: 'accept' | 'reject',
): Promise<{ item: DreamItemRow; execution_hint: string }> {
  const item = await db
    .prepare('SELECT * FROM dream_items WHERE organization_id = ? AND id = ?')
    .bind(key.organizationId, itemId)
    .first<DreamItemRow>();
  if (!item) throw new HttpError(404, 'not_found', 'Dream item not found');
  if (item.status !== 'proposed') {
    throw new HttpError(409, 'already_decided', `Dream item already has status '${item.status}'`);
  }
  const status = decision === 'accept' ? 'accepted' : 'rejected';
  await db
    .prepare('UPDATE dream_items SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?')
    .bind(status, nowIso(), key.keyId, itemId)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'dreams.item_decided',
    entityType: 'dream_item',
    entityId: itemId,
    metadata: { kind: item.kind, decision, executes: false },
  });
  const updated = await db.prepare('SELECT * FROM dream_items WHERE id = ?').bind(itemId).first<DreamItemRow>();
  return { item: updated!, execution_hint: DECIDE_HINTS[item.kind] ?? 'Decyzja odnotowana; wykonanie idzie istniejącą ścieżką modułu.' };
}

export async function loadBrief(db: D1Database, organizationId: string, briefId: string): Promise<MorningBriefRow> {
  const brief = await db
    .prepare('SELECT * FROM morning_briefs WHERE organization_id = ? AND id = ?')
    .bind(organizationId, briefId)
    .first<MorningBriefRow>();
  if (!brief) throw new HttpError(404, 'not_found', 'Morning brief not found');
  return brief;
}
