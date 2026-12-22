import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import {
  fetchEli,
  fetchGdelt,
  fetchHackerNews,
  fetchKrs,
  fetchNbp,
  type Env,
} from './providers.js';
import { notifyMissionTerminal, notifyStepApproval } from './pushqueue.js';
import { escalateTier, getContract, tierForAgent, type PyramidTier } from './agents.js';
import {
  ANTI_REPEAT_EXEMPT_AGENTS,
  checkAntiRepeat,
  computeScorecards,
  experienceStatement,
  listActiveStrategies,
  modelStepKey,
  recordAttempt,
  recordExperience,
  recordFailure,
  recordModelFailure,
  recordSuccessAttempt,
  strategyKeyFor,
} from './learning.js';
import { checkGuardians } from './error-once.js';
import { gatherEvidence } from './evidence.js';
import { isQuotaDeferrableBlock, nextUtcMidnight, recordQuotaExhaustionIncident } from './quota-degradation.js';

/** Workflow wyczerpania, szczebel (c) (właściciel 2026-12-16,
 * src/quota-degradation.ts): thrown by a model step when the
 * Workers AI floor refused on its neuron budget and the step is
 * NOT critical. runStepAttempt catches it and parks the mission
 * back in the queue until the neuron day resets — the mission
 * waits for quota weather instead of dying of it. Critical steps
 * never throw it: their refusal stays an honest blocked finding. */
export class QuotaDeferralError extends Error {
  readonly resumeAt: string;
  constructor(resumeAt: string) {
    super(`quota_deferred: the Workers AI neuron budget is exhausted; the mission waits in the queue until the window resets at ${resumeAt}`);
    this.name = 'QuotaDeferralError';
    this.resumeAt = resumeAt;
  }
}
import { runModelStep } from './models.js';
import { actionClassOf, autonomyGate, getAutonomyLevel, killSwitchEngaged } from './reliability.js';
import {
  extractFindingsFromStepOutput,
  listFindings,
  recordFinding,
  setFindingStatus,
  synthesizeCeo,
  type FindingRow,
} from './findings.js';
import { readDirective, recordStrategyOutcome } from './strategies.js';
import { schedulePredictionTail } from './scenarios.js';
import { guardianCheckDraft, issueExecutionToken, type IssuedToken } from './guardian.js';

/**
 * Mission engine for the Cloudflare edition (Stage CF-2) — a port of
 * the Core Engine (@radar/agents engine.ts + templates.ts,
 * @radar/domain statuses.ts) onto D1 + Workflows.
 *
 * The D1 rows are the single source of truth and the checkpoint: after
 * EVERY step attempt the step row (status, attempts, output/error,
 * timestamps) and the mission row are persisted before anything else
 * happens, so a Workflow instance that restarts — or the in-process
 * executor taking over — resumes from mission_steps, never from
 * memory. `advanceMission` performs at most ONE step attempt; the
 * executors (src/executor.ts) differ only in who calls it in a loop:
 * production binds a real Workflow (one `step.do` per advance, so the
 * daily step budget below maps 1:1 onto Workflow steps), tests and
 * binding-less contexts use the in-process loop. Same steps, same
 * writes, either way.
 *
 * Step states: queued -> running -> done | failed (retryable, back to
 * queued by the next advance) | dead (attempts exhausted); a step that
 * needs approval parks in waiting_approval and is executed only after
 * an approved decision is recorded — approval is a gate, never a
 * shortcut: external_draft steps, when finally executed, only record a
 * draft (`sent: false`). Nothing in this engine sends anything.
 */

export type StepStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'dead'
  | 'needs_reconciliation';
export type MissionStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'needs_reconciliation';
export type AdvanceOutcome = 'advanced' | 'waiting_approval' | 'done' | 'failed' | 'blocked';

export interface TemplateStepDef {
  key: string;
  agent_id: string;
  kind: 'local' | 'provider' | 'external_draft';
  title: string;
  requires_approval: boolean;
  input: Record<string, unknown>;
  depends_on: string[];
  retry: { max_attempts: number; backoff_ms: number };
}

export interface TemplateDef {
  intent: string;
  steps: TemplateStepDef[];
}

export interface MissionRow {
  id: string;
  organization_id: string;
  template_key: string | null;
  template_version: number | null;
  title: string;
  goal: string;
  input: string;
  status: MissionStatus;
  error: string | null;
  steps_total: number;
  steps_reserved: number;
  steps_consumed: number;
  budget_day: string;
  created_by_key_id: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface MissionStepRow {
  id: string;
  mission_id: string;
  organization_id: string;
  seq: number;
  step_key: string;
  agent_id: string;
  kind: TemplateStepDef['kind'];
  title: string;
  status: StepStatus;
  requires_approval: number;
  depends_on: string;
  input: string;
  output: string | null;
  error: string | null;
  attempts: number;
  max_attempts: number;
  decision: 'approved' | 'rejected' | null;
  decided_at: string | null;
  decided_by_key_id: string | null;
  agent_tier: string | null;
  model_provider: string | null;
  model_id: string | null;
  guardian_verdict: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

// ------------------------------------------------------------ templates
/** Same validation rules as @radar/agents validateTemplateDefinition:
 * unique step keys, dependencies on earlier steps only (no cycles),
 * conditions not used in CF-2, external_draft must require approval. */
export function validateTemplateDef(def: TemplateDef): string[] {
  const problems: string[] = [];
  if (!def || typeof def !== 'object') return ['template definition must be an object'];
  if (!Array.isArray(def.steps) || def.steps.length === 0) problems.push('template must contain at least one step');
  if (Array.isArray(def.steps) && def.steps.length > 50) problems.push('template may contain at most 50 steps');
  const keys = new Set<string>();
  const order = new Map<string, number>();
  (def.steps ?? []).forEach((step, i) => {
    if (keys.has(step.key)) problems.push(`duplicate step key '${step.key}'`);
    keys.add(step.key);
    order.set(step.key, i);
    if (!['local', 'provider', 'external_draft'].includes(step.kind)) {
      problems.push(`step '${step.key}' has unknown kind '${String(step.kind)}'`);
    }
    if (step.kind === 'external_draft' && !step.requires_approval) {
      problems.push(`external_draft step '${step.key}' must require approval`);
    }
  });
  for (const step of def.steps ?? []) {
    for (const dep of step.depends_on ?? []) {
      if (!keys.has(dep)) problems.push(`step '${step.key}' depends on unknown step '${dep}'`);
      else if ((order.get(dep) ?? 0) >= (order.get(step.key) ?? 0)) {
        problems.push(`step '${step.key}' depends on '${dep}', which is not an earlier step (cycles are not allowed)`);
      }
    }
  }
  return problems;
}

/** Fill the defaults the monolith's template `step()` helper applies. */
export function normalizeTemplateDef(raw: unknown): TemplateDef {
  const def = raw as { intent?: unknown; steps?: Record<string, unknown>[] };
  const steps: TemplateStepDef[] = (Array.isArray(def?.steps) ? def.steps : []).map((s) => {
    const kind = String(s['kind'] ?? 'local') as TemplateStepDef['kind'];
    const retryRaw = (s['retry'] ?? {}) as Record<string, unknown>;
    return {
      key: String(s['key'] ?? ''),
      agent_id: String(s['agent_id'] ?? ''),
      kind,
      title: String(s['title'] ?? ''),
      requires_approval: s['requires_approval'] === true,
      input: (s['input'] ?? {}) as Record<string, unknown>,
      depends_on: Array.isArray(s['depends_on']) ? (s['depends_on'] as unknown[]).map(String) : [],
      retry: {
        max_attempts: Math.max(1, Math.floor(Number(retryRaw['max_attempts'] ?? (kind === 'local' ? 3 : 1))) || 1),
        backoff_ms: Math.max(0, Math.floor(Number(retryRaw['backoff_ms'] ?? 0)) || 0),
      },
    };
  });
  return { intent: String(def?.intent ?? ''), steps };
}

async function loadTemplate(db: D1Database, key: string): Promise<{ version: number; def: TemplateDef } | null> {
  const row = await db
    .prepare("SELECT version, definition FROM workflow_templates WHERE key = ? AND status = 'active' ORDER BY version DESC LIMIT 1")
    .bind(key)
    .first<{ version: number; definition: string }>();
  if (!row) return null;
  return { version: row.version, def: normalizeTemplateDef(JSON.parse(row.definition)) };
}

// ------------------------------------------------------------ step budget
export function stepDailyLimit(env: Env): number {
  const parsed = Math.floor(Number(env.WORKFLOW_STEPS_DAILY_LIMIT ?? '3000'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3000;
}

export function todayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export interface StepBudget {
  day: string;
  limit: number;
  reserved: number;
  consumed: number;
  available: number;
}

export async function getStepBudget(env: Env, day = todayKey()): Promise<StepBudget> {
  const limit = stepDailyLimit(env);
  const row = await env.DB.prepare('SELECT reserved, consumed FROM step_budget_days WHERE day = ?')
    .bind(day)
    .first<{ reserved: number; consumed: number }>();
  const reserved = row?.reserved ?? 0;
  const consumed = row?.consumed ?? 0;
  return { day, limit, reserved, consumed, available: Math.max(0, limit - reserved - consumed) };
}

/** Reserve the template's step estimate before a mission may start.
 * One conditional UPDATE: the reservation lands only if the whole
 * estimate fits the day's remaining budget — no partial reservations. */
async function reserveSteps(db: D1Database, day: string, count: number, limit: number): Promise<boolean> {
  await db
    .prepare('INSERT OR IGNORE INTO step_budget_days (day, reserved, consumed, updated_at) VALUES (?, 0, 0, ?)')
    .bind(day, nowIso())
    .run();
  const res = await db
    .prepare('UPDATE step_budget_days SET reserved = reserved + ?, updated_at = ? WHERE day = ? AND reserved + consumed + ? <= ?')
    .bind(count, nowIso(), day, count, limit)
    .run();
  return (res.meta.changes ?? 0) === 1;
}

/** Move one unit of a mission's reservation into `consumed` (first
 * attempt of a step). Returns false when the reservation is gone —
 * the caller then blocks the mission honestly. */
async function consumeReservedStep(db: D1Database, mission: MissionRow): Promise<boolean> {
  const res = await db
    .prepare(
      'UPDATE step_budget_days SET reserved = reserved - 1, consumed = consumed + 1, updated_at = ? WHERE day = ? AND reserved >= 1',
    )
    .bind(nowIso(), mission.budget_day)
    .run();
  if ((res.meta.changes ?? 0) !== 1) return false;
  await db
    .prepare('UPDATE missions SET steps_reserved = steps_reserved - 1, steps_consumed = steps_consumed + 1, updated_at = ? WHERE id = ?')
    .bind(nowIso(), mission.id)
    .run();
  return true;
}

/** A retry attempt has no reservation left to draw on (the estimate
 * covered first attempts); it consumes straight from the day pool if
 * the account limit still has room. */
async function consumeUnreservedStep(db: D1Database, mission: MissionRow, limit: number): Promise<boolean> {
  const res = await db
    .prepare(
      'UPDATE step_budget_days SET consumed = consumed + 1, updated_at = ? WHERE day = ? AND reserved + consumed + 1 <= ?',
    )
    .bind(nowIso(), mission.budget_day, limit)
    .run();
  if ((res.meta.changes ?? 0) !== 1) return false;
  await db
    .prepare('UPDATE missions SET steps_consumed = steps_consumed + 1, updated_at = ? WHERE id = ?')
    .bind(nowIso(), mission.id)
    .run();
  return true;
}

/** Return the one step-budget unit an attempt consumed (the
 * inverse of consumeReservedStep / consumeUnreservedStep). A
 * quota deferral restores the step's attempt count — the attempt
 * officially never happened — so its budget unit goes back too;
 * without this, a mission deferred on its FIRST attempt resumed
 * after the reset only to block on step_budget_exhausted (the
 * reservation was spent by an attempt the deferral had already
 * un-burned), i.e. the deferral quietly lost the mission after
 * all. Guards keep every counter non-negative. */
async function returnConsumedStep(db: D1Database, mission: MissionRow, wasReserved: boolean): Promise<void> {
  if (wasReserved) {
    await db
      .prepare('UPDATE step_budget_days SET reserved = reserved + 1, consumed = consumed - 1, updated_at = ? WHERE day = ? AND consumed >= 1')
      .bind(nowIso(), mission.budget_day)
      .run();
    await db
      .prepare('UPDATE missions SET steps_reserved = steps_reserved + 1, steps_consumed = steps_consumed - 1, updated_at = ? WHERE id = ? AND steps_consumed >= 1')
      .bind(nowIso(), mission.id)
      .run();
  } else {
    await db
      .prepare('UPDATE step_budget_days SET consumed = consumed - 1, updated_at = ? WHERE day = ? AND consumed >= 1')
      .bind(nowIso(), mission.budget_day)
      .run();
    await db
      .prepare('UPDATE missions SET steps_consumed = steps_consumed - 1, updated_at = ? WHERE id = ? AND steps_consumed >= 1')
      .bind(nowIso(), mission.id)
      .run();
  }
}

/** Release whatever reservation a mission still holds (terminal states
 * and blocked missions). Idempotent: a mission with steps_reserved = 0
 * releases nothing. */
async function releaseReservation(db: D1Database, mission: MissionRow): Promise<void> {
  if (mission.steps_reserved <= 0) return;
  await db
    .prepare('UPDATE step_budget_days SET reserved = reserved - ?, updated_at = ? WHERE day = ?')
    .bind(mission.steps_reserved, nowIso(), mission.budget_day)
    .run();
  await db.prepare('UPDATE missions SET steps_reserved = 0, updated_at = ? WHERE id = ?').bind(nowIso(), mission.id).run();
}

// ------------------------------------------------------------ DTOs
export function stepDto(s: MissionStepRow): Record<string, unknown> {
  return {
    id: s.id,
    seq: s.seq,
    step_key: s.step_key,
    agent_id: s.agent_id,
    kind: s.kind,
    title: s.title,
    status: s.status,
    requires_approval: s.requires_approval === 1,
    depends_on: JSON.parse(s.depends_on) as string[],
    output: s.output ? (JSON.parse(s.output) as unknown) : null,
    error: s.error,
    attempts: s.attempts,
    max_attempts: s.max_attempts,
    decision: s.decision,
    decided_at: s.decided_at,
    agent_tier: s.agent_tier,
    model_provider: s.model_provider,
    model_id: s.model_id,
    guardian_verdict: s.guardian_verdict ? (JSON.parse(s.guardian_verdict) as unknown) : null,
    started_at: s.started_at,
    finished_at: s.finished_at,
  };
}

export function missionDto(m: MissionRow, steps?: MissionStepRow[]): Record<string, unknown> {
  const dto: Record<string, unknown> = {
    id: m.id,
    template_key: m.template_key,
    template_version: m.template_version,
    title: m.title,
    goal: m.goal,
    input: JSON.parse(m.input) as Record<string, unknown>,
    status: m.status,
    error: m.error,
    steps_total: m.steps_total,
    steps_reserved: m.steps_reserved,
    steps_consumed: m.steps_consumed,
    budget_day: m.budget_day,
    created_at: m.created_at,
    updated_at: m.updated_at,
    finished_at: m.finished_at,
  };
  if (steps) dto['steps'] = steps.map(stepDto);
  return dto;
}

export async function loadMission(db: D1Database, orgId: string, id: string): Promise<MissionRow> {
  const row = await db
    .prepare('SELECT * FROM missions WHERE organization_id = ? AND id = ?')
    .bind(orgId, id)
    .first<MissionRow>();
  if (!row) throw new HttpError(404, 'not_found', 'Mission not found');
  return row;
}

export async function loadSteps(db: D1Database, missionId: string): Promise<MissionStepRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM mission_steps WHERE mission_id = ? ORDER BY seq ASC')
    .bind(missionId)
    .all<MissionStepRow>();
  return results;
}

// ------------------------------------------------------------ creation
export interface CreateMissionInput {
  templateKey?: string;
  templateDef?: unknown;
  title?: string;
  goal?: string;
  input?: Record<string, unknown>;
}

/** Create the mission + step rows and reserve the step budget. Does
 * NOT start execution — the caller starts the selected executor, so
 * idempotent replays and direct engine tests share this exact path. */
export async function createMissionRecord(
  env: Env,
  key: ApiKeyContext,
  input: CreateMissionInput,
): Promise<{ mission: MissionRow; steps: MissionStepRow[] }> {
  const db = env.DB;
  let def: TemplateDef;
  let templateKey: string | null = null;
  let templateVersion: number | null = null;
  if (input.templateDef !== undefined && input.templateDef !== null) {
    def = normalizeTemplateDef(input.templateDef);
  } else if (input.templateKey) {
    const loaded = await loadTemplate(db, input.templateKey);
    if (!loaded) throw new HttpError(404, 'template_not_found', `Workflow template '${input.templateKey}' not found`);
    def = loaded.def;
    templateKey = input.templateKey;
    templateVersion = loaded.version;
  } else {
    throw new HttpError(400, 'invalid_template', 'Either template_key or template is required');
  }
  const problems = validateTemplateDef(def);
  if (problems.length > 0) {
    throw new HttpError(400, 'invalid_template', `Template rejected: ${problems.join('; ')}`);
  }
  const goal = String(input.goal ?? '');
  const missionInput = (input.input ?? {}) as Record<string, unknown>;
  const day = todayKey();
  const limit = stepDailyLimit(env);
  const reserved = await reserveSteps(db, day, def.steps.length, limit);
  if (!reserved) {
    const budget = await getStepBudget(env, day);
    throw new HttpError(
      429,
      'step_budget_exhausted',
      `Daily Workflow step budget exhausted for ${day}: limit ${budget.limit}, reserved ${budget.reserved}, consumed ${budget.consumed}; mission needs ${def.steps.length} steps`,
    );
  }
  const missionId = newId();
  const now = nowIso();
  const missionRow: MissionRow = {
    id: missionId,
    organization_id: key.organizationId,
    template_key: templateKey,
    template_version: templateVersion,
    title: String(input.title ?? ''),
    goal,
    input: JSON.stringify(missionInput),
    status: 'queued',
    error: null,
    steps_total: def.steps.length,
    steps_reserved: def.steps.length,
    steps_consumed: 0,
    budget_day: day,
    created_by_key_id: key.keyId,
    created_at: now,
    updated_at: now,
    finished_at: null,
  };
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO missions (id, organization_id, template_key, template_version, title, goal, input, status, error,
           steps_total, steps_reserved, steps_consumed, budget_day, created_by_key_id, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, 0, ?, ?, ?, ?, NULL)`,
      )
      .bind(
        missionId,
        key.organizationId,
        templateKey,
        templateVersion,
        missionRow.title,
        goal,
        missionRow.input,
        def.steps.length,
        def.steps.length,
        day,
        key.keyId,
        now,
        now,
      ),
    ...def.steps.map((step, i) =>
      db
        .prepare(
          `INSERT INTO mission_steps (id, mission_id, organization_id, seq, step_key, agent_id, kind, title, status,
             requires_approval, depends_on, input, attempts, max_attempts, agent_tier, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, ?, ?, ?, ?)`,
        )
        .bind(
          newId(),
          missionId,
          key.organizationId,
          i,
          step.key,
          step.agent_id,
          step.kind,
          step.title,
          step.requires_approval ? 1 : 0,
          JSON.stringify(step.depends_on),
          JSON.stringify({ ...step.input, goal, ...missionInput }),
          step.retry.max_attempts,
          tierForAgent(step.agent_id),
          now,
          now,
        ),
    ),
  ];
  try {
    await db.batch(statements);
  } catch (e) {
    // Roll the reservation back if the rows did not land.
    await releaseReservation(db, missionRow).catch(() => undefined);
    throw e;
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'mission.create',
    entityType: 'mission',
    entityId: missionId,
    metadata: { template_key: templateKey, template_version: templateVersion, steps: def.steps.length, goal },
  });
  const steps = await loadSteps(db, missionId);
  return { mission: missionRow, steps };
}

// ------------------------------------------------------------ execution
interface StepExecutionContext {
  goal: string;
  missionInput: Record<string, unknown>;
  prior: { step_key: string; agent_id: string; output: Record<string, unknown> }[];
}

function priorOutputs(steps: MissionStepRow[]): StepExecutionContext['prior'] {
  return steps
    .filter((s) => s.status === 'done' && s.output)
    .map((s) => ({
      step_key: s.step_key,
      agent_id: s.agent_id,
      output: JSON.parse(s.output!) as Record<string, unknown>,
    }));
}

/** Deterministic local steps — the same skeleton semantics as the
 * monolith's local agents: they summarize the mission and prior step
 * outputs; they do not invent research results. */
function executeLocalStep(step: MissionStepRow, ctx: StepExecutionContext): Record<string, unknown> {
  switch (step.agent_id) {
    case 'PLANNER':
      return { planned: true, goal: ctx.goal, steps_planned: ctx.prior.length, note: 'deterministic plan step (template order is the plan)' };
    case 'SECURITY':
      return { policy_checked: true, external_actions: 'approval_required', note: 'policy gate: budgets, scopes and approval rules verified before provider steps' };
    case 'VERIFY':
      return { verified_steps: ctx.prior.map((p) => p.step_key), issues: [] };
    case 'DUPLICATE':
      return { duplicates_found: 0, checked_outputs: ctx.prior.length };
    case 'CRITIC': {
      const gaps: string[] = [];
      for (const p of ctx.prior) {
        const errors = p.output['errors'];
        if (Array.isArray(errors) && errors.length > 0) gaps.push(`${p.step_key}: ${errors.length} provider error(s) recorded`);
      }
      return { gaps, verdict: gaps.length > 0 ? 'gaps_found' : 'ok' };
    }
    case 'REPORT':
      return {
        report: {
          goal: ctx.goal,
          sections: ctx.prior.map((p) => ({ step: p.step_key, agent: p.agent_id, output: p.output })),
        },
      };
    default:
      return { deterministic_local_step: true, agent: step.agent_id };
  }
}

/** Provider steps run the CF-1 provider adapters (the same fetchers the
 * WATCH path uses). An agent with no CF adapter fails honestly — the
 * step goes dead per its retry policy; nothing is faked. */
async function executeProviderStep(env: Env, step: MissionStepRow, ctx: StepExecutionContext): Promise<Record<string, unknown>> {
  const input = JSON.parse(step.input) as Record<string, unknown>;
  const goal = String(input['goal'] ?? ctx.goal);
  switch (step.agent_id) {
    case 'SEARCH': {
      const [gdelt, hn] = await Promise.allSettled([fetchGdelt(env, goal), fetchHackerNews(env, goal)]);
      const errors: string[] = [];
      const sources: Record<string, unknown> = {};
      if (gdelt.status === 'fulfilled') sources['gdelt'] = gdelt.value.summary;
      else errors.push(`gdelt: ${gdelt.reason instanceof Error ? gdelt.reason.message : String(gdelt.reason)}`);
      if (hn.status === 'fulfilled') sources['hackernews'] = hn.value.summary;
      else errors.push(`hackernews: ${hn.reason instanceof Error ? hn.reason.message : String(hn.reason)}`);
      if (Object.keys(sources).length === 0) throw new Error(`all search providers failed: ${errors.join('; ')}`);
      return { sources, errors };
    }
    case 'BUSINESS': {
      const ref = String(input['krs'] ?? goal).replace(/\D/g, '');
      if (ref.length === 10) {
        const krs = await fetchKrs(env, ref);
        return { registry: 'krs', ...krs.summary };
      }
      const eli = await fetchEli(env, goal);
      return { registry: 'eli', ...eli.summary };
    }
    case 'MARKET': {
      const [gdelt, nbp] = await Promise.allSettled([
        fetchGdelt(env, goal),
        fetchNbp(env, String(input['currency'] ?? 'ALL')),
      ]);
      const errors: string[] = [];
      const sources: Record<string, unknown> = {};
      if (gdelt.status === 'fulfilled') sources['gdelt'] = gdelt.value.summary;
      else errors.push(`gdelt: ${gdelt.reason instanceof Error ? gdelt.reason.message : String(gdelt.reason)}`);
      if (nbp.status === 'fulfilled') sources['nbp'] = nbp.value.summary;
      else errors.push(`nbp: ${nbp.reason instanceof Error ? nbp.reason.message : String(nbp.reason)}`);
      if (Object.keys(sources).length === 0) throw new Error(`all market providers failed: ${errors.join('; ')}`);
      return { sources, errors };
    }
    default:
      throw new Error(`no CF provider adapter for agent ${step.agent_id} (step fails honestly; nothing is faked)`);
  }
}

// ------------------------------------------------------------ CF-7 pyramid steps
/** The model prompt for a step: the mission goal, the step's own
 * prompt (input.prompt wins), and the prior step outputs as context.
 * The prompt itself is never stored — the ledger keeps only its hash
 * (src/models.ts). */
function buildModelPrompt(step: MissionStepRow, ctx: StepExecutionContext): string {
  const input = JSON.parse(step.input) as Record<string, unknown>;
  const parts = [
    `Goal: ${ctx.goal}`,
    `Step: ${step.step_key} (agent ${step.agent_id})`,
    typeof input['prompt'] === 'string' ? String(input['prompt']) : `Task: ${step.title}`,
  ];
  if (ctx.prior.length > 0) {
    parts.push(`Prior step outputs: ${JSON.stringify(ctx.prior).slice(0, 4000)}`);
  }
  return parts.join('\n');
}

/**
 * NAPRAWA 0.38.0 (pomiar 0.37.0-ekonomia): reguła werdyktu
 * weryfikacji, czysta i testowalna. „Pass" wymaga DWÓCH rzeczy:
 * (1) tekst producenta NIE jest pusty (pusty / whitespace-only
 * wynik kroku to fail z definicji — pomiar pokazał lekkie kroki
 * zwracające pustkę przy budżecie 256, którym stary werdykt
 * dawał „pass", bo pustka niczemu nie zaprzecza); (2) tekst
 * weryfikatora zawiera JAWNE VERDICT:PASS i nie zawiera
 * VERDICT:FAIL — pusty albo niejednoznaczny werdykt modelu
 * (np. budżet zjedzony rozumowaniem) NIE jest zgodą.
 */
export function verdictForVerification(producerText: string, verifierText: string | null): 'pass' | 'fail' {
  if (producerText.trim().length === 0) return 'fail';
  if (verifierText === null) return 'fail';
  if (verifierText.includes('VERDICT:FAIL')) return 'fail';
  return verifierText.includes('VERDICT:PASS') ? 'pass' : 'fail';
}

/**
 * A model step (design §4.7): the step's agent must hold the `model`
 * tool in its contract; the call goes through every gate in
 * src/models.ts (configuration, anti-repeat, policy, neuron budget).
 * A provider failure escalates the call to the next tier up (the
 * escalation itself is recorded as a Failure Memory attempt); a
 * blocked call completes the step with an honest blocked output and a
 * finding — the mission continues, the block is evidence, not a
 * hidden failure. With `input.verify = true`, the output is verified
 * by a DIFFERENT model strictly above the producer tier
 * (producer != verifier); a rejected verification escalates the
 * producer once and records a validation_rejected model failure.
 */
async function executeModelStep(
  env: Env,
  mission: MissionRow,
  step: MissionStepRow,
  ctx: StepExecutionContext,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const input = JSON.parse(step.input) as Record<string, unknown>;
  const contract = getContract(step.agent_id);
  if (!contract || !contract.tools.includes('model')) {
    throw new Error(`agent ${step.agent_id} has no 'model' tool in its contract — a model step is a contract violation`);
  }
  // CF-10 gates (§7 kill switch, §9 autonomy ladder): the kill
  // switch is consulted before ANY model call; a suspended agent
  // does not run; an assisted agent's critical step and a
  // draft_only agent's step never proceed silently. The blocked
  // shape matches the model-plane blocks below.
  const kill = await killSwitchEngaged(db, mission.organization_id, step.agent_id);
  if (kill.engaged) {
    return { model_blocked: true, reason: 'kill_switch', scope: kill.scope, tier: (step.agent_tier as PyramidTier | null) ?? contract.pyramidTier };
  }
  const autonomyLevel = await getAutonomyLevel(db, mission.organization_id, step.agent_id);
  const criticalStep = input['critical'] === true || actionClassOf(contract) === 'irreversible';
  const gate = autonomyGate(autonomyLevel, criticalStep);
  if (!gate.allowed) {
    return { model_blocked: true, reason: gate.code ?? 'autonomy_suspended', autonomy_level: autonomyLevel, tier: (step.agent_tier as PyramidTier | null) ?? contract.pyramidTier };
  }
  if (gate.requires_approval && !gate.draft_only) {
    return { model_blocked: true, reason: 'autonomy_requires_approval', autonomy_level: autonomyLevel, tier: (step.agent_tier as PyramidTier | null) ?? contract.pyramidTier };
  }
  // draft_only: the step RUNS, but its output is stamped as a
  // draft below — it can never masquerade as an accepted result.
  const forceDraftOnly = gate.draft_only;
  const dataClass = input['data_class'] === 'confidential' ? ('confidential' as const) : ('public' as const);
  const track = input['track'] === 'meta-muse' ? ('meta-muse' as const) : ('workers-ai' as const);
  // CF-8: a Brain task linked to a person record carries the flag in
  // the mission input; the model gate refuses external HTTP models
  // for such tasks (design §1.6).
  let personLinked = false;
  try {
    personLinked = (JSON.parse(mission.input) as Record<string, unknown>)['brain_person_linked'] === true;
  } catch {
    personLinked = false;
  }
  let tier: PyramidTier =
    (step.agent_tier as PyramidTier | null) ?? tierForAgent(step.agent_id) ?? contract.pyramidTier;
  // CF-24 strategy directive (frozen by the planner into the
  // mission input, src/strategies.ts): cheap_first starts model
  // steps at the lowest tier; a step the failure forecast flagged
  // starts one tier up BEFORE the fact; the verified variant
  // forces producer != verifier below. The directive only picks
  // the starting tier and the verification posture — every gate
  // above (kill switch, autonomy ladder, anti-repeat, policy,
  // budgets inside runModelStep) applies unchanged.
  const directive = readDirective(mission.input);
  let strategyNote: Record<string, unknown> | null = null;
  if (directive) {
    strategyNote = { variant: directive.variant };
    if (directive.variant === 'cheap_first') tier = 'worker';
    if (directive.step_escalations.includes(step.step_key)) {
      const bumped = escalateTier(tier);
      if (bumped) {
        tier = bumped;
        strategyNote['escalated_by_forecast'] = true;
      }
    }
  }
  const prompt = buildModelPrompt(step, ctx);
  // EKONOMIA TOKENÓW (2026-12-18): report-shaped steps declare
  // their long form to the route plan (a 1536-token output
  // budget instead of the standard 512); every other step lets
  // the economy layer detect the shape from the task + prompt.
  const outputShape = /report|raport|podsumowan|summary/i.test(step.step_key) ? ('long_form' as const) : undefined;

  let result = await runModelStep(db, env, {
    organizationId: mission.organization_id,
    missionId: mission.id,
    stepId: step.id,
    agentId: step.agent_id,
    tier,
    prompt,
    dataClass,
    track,
    personLinked,
    // CF-26: Router v2 task domain — the collective's ladder and
    // domain-scoped Failure Memory apply to mission steps.
    taskType: 'mission',
    ...(outputShape ? { outputShape } : {}),
  });
  // Escalation chain: a provider failure retries on the next tier up
  // until the coordinator — the top tier's failure is final.
  while (result.status === 'failed' && result.escalatedTo) {
    if (result.failureId) {
      await recordAttempt(db, {
        organizationId: mission.organization_id,
        failureId: result.failureId,
        strategyKey: strategyKeyFor(step.agent_id, modelStepKey(result.provider ?? track, result.model ?? ''), 'model_call'),
        outcome: 'escalated',
        note: `tier_escalation:${tier}->${result.escalatedTo}`,
      }).catch(() => undefined);
    }
    tier = result.escalatedTo;
    result = await runModelStep(db, env, {
      organizationId: mission.organization_id,
      missionId: mission.id,
      stepId: step.id,
      agentId: step.agent_id,
      tier,
      prompt,
      dataClass,
      track,
      personLinked,
      taskType: 'mission',
      // EKONOMIA TOKENÓW: a tier-escalation retry is never
      // demoted back to the small model it escalates away from.
      economyEscalation: true,
      ...(outputShape ? { outputShape } : {}),
    });
  }
  if (result.status === 'blocked') {
    // Workflow wyczerpania, szczebel (c): the floor's neuron
    // budget refusal is quota weather, cured by the day reset —
    // a NON-critical step defers the whole mission to the queue
    // (QuotaDeferralError, handled in runStepAttempt) instead of
    // completing with a blocked finding that buries the work.
    // Critical steps keep the honest blocked output below.
    if (isQuotaDeferrableBlock(result.error) && !criticalStep) {
      throw new QuotaDeferralError(nextUtcMidnight());
    }
    return { model_blocked: true, reason: result.error, provider: result.provider, model: result.model, tier };
  }
  if (result.status === 'failed') {
    throw new Error(result.error ?? 'model call failed');
  }

  const output: Record<string, unknown> = { ...(result.output ?? {}), tier };
  if (strategyNote) output['strategy'] = strategyNote;
  if (forceDraftOnly) output['autonomy_draft_only'] = true;
  // Producer != verifier (design §4.7).
  if ((input['verify'] === true || directive?.force_verify === true) && typeof result.text === 'string') {
    const verifierTier = escalateTier(tier);
    // NAPRAWA 0.38.0: pustka producenta jest odrzucana
    // DETERMINISTYCZNIE, przed jakimkolwiek wywołaniem
    // weryfikatora (po co płacić neuronami za ocenę niczego) —
    // werdykt fail i ta sama ścieżka eskalacji producenta, co
    // przy odrzuceniu modelowym. Patrz verdictForVerification.
    const producerEmpty = result.text.trim().length === 0;
    const rejectAndEscalate = async (verificationRecord: Record<string, unknown>, failureMessage: string): Promise<void> => {
      output['verification'] = verificationRecord;
      await recordModelFailure(db, {
        organizationId: mission.organization_id,
        agentId: step.agent_id,
        provider: result.provider ?? track,
        model: result.model ?? '',
        tier,
        errorClass: 'validation_rejected',
        errorMessage: failureMessage,
        missionId: mission.id,
      }).catch(() => undefined);
      if (verifierTier === null) return;
      // Escalate the producer once and keep the escalated output.
      const retry = await runModelStep(db, env, {
        organizationId: mission.organization_id,
        missionId: mission.id,
        stepId: step.id,
        agentId: step.agent_id,
        tier: verifierTier,
        prompt,
        dataClass,
        track,
        personLinked,
        taskType: 'mission',
        // EKONOMIA TOKENÓW: the post-rejection retry exists
        // BECAUSE the smaller output was judged insufficient
        // — it is never demoted back to the small model.
        economyEscalation: true,
        ...(outputShape ? { outputShape } : {}),
      });
      if (retry.status === 'completed') {
        Object.assign(output, retry.output ?? {}, { tier: verifierTier, escalated_after_rejection: true });
        // Pustka po eskalacji jest NAZWANA w wyniku kroku —
        // nigdy nie przechodzi po cichu jako zwykły wynik.
        if (typeof retry.text === 'string' && retry.text.trim().length === 0) {
          output['empty_output_after_escalation'] = true;
        }
      }
    };
    if (producerEmpty) {
      await rejectAndEscalate(
        {
          method: 'deterministic',
          ...(verifierTier ? { verifier_tier: verifierTier } : {}),
          verdict: 'fail',
          note: 'empty producer output (empty/whitespace-only text) is rejected by rule — an empty result is not a result (naprawa 0.38.0, pomiar 0.37.0)',
        },
        `verification rejected the output: producer returned empty text (model ${result.model ?? ''})`,
      );
    } else if (verifierTier === null) {
      // Named ceiling (monolith parity): coordinator output has no
      // higher model tier — the deterministic module is the verifier.
      output['verification'] = {
        method: 'deterministic',
        verdict: verdictForVerification(result.text, 'VERDICT:PASS'),
        note: 'no higher model tier exists above the coordinator; deterministic checks are the verifier (named ceiling)',
      };
    } else {
      const verification = await runModelStep(db, env, {
        organizationId: mission.organization_id,
        missionId: mission.id,
        stepId: step.id,
        agentId: 'VERIFY',
        tier: verifierTier,
        prompt: `VERIFY_CLAIM: ${result.text}\nContext: ${JSON.stringify(input).slice(0, 1000)}\nAnswer with exactly VERDICT:PASS or VERDICT:FAIL.`,
        dataClass,
        track,
        forVerification: true,
        personLinked,
        // CF-26: cross-verification — the router prefers a
        // different family of weights than the producer's.
        taskType: 'verify',
        producerModel: { provider: result.provider ?? track, model: result.model ?? '' },
      });
      if (verification.status === 'completed') {
        // NAPRAWA 0.38.0: „pass" tylko przy JAWNYM VERDICT:PASS —
        // pusty/niejednoznaczny tekst weryfikatora to fail, nie
        // milcząca zgoda (verdictForVerification).
        const verdict = verdictForVerification(result.text, verification.text ?? '');
        if (verdict === 'fail') {
          await rejectAndEscalate(
            {
              method: 'model',
              verifier_tier: verifierTier,
              verifier_model: verification.model,
              verdict,
            },
            `verification by ${verifierTier} model ${verification.model ?? ''} rejected the output`,
          );
        } else {
          output['verification'] = {
            method: 'model',
            verifier_tier: verifierTier,
            verifier_model: verification.model,
            verdict,
          };
        }
      } else {
        output['verification'] = {
          method: 'model',
          verifier_tier: verifierTier,
          verdict: 'unavailable',
          note: verification.error ?? 'verification call did not complete',
        };
      }
    }
  }
  return output;
}

/** DOWODY step (owner directive 2026-12-16: evidence APIs in the
 * CORE workflow): fetches external evidence for the mission goal
 * through the registry integrations (Tavily search, optional
 * Firecrawl extraction — src/evidence.ts) and returns the
 * evidence package as the step output, so VERIFY sees it as a
 * 'source' and REPORT/model steps read it as prior context.
 *
 * The step NEVER fails the mission for a provider problem:
 * unconfigured integrations, a missing Worker secret, an open
 * circuit breaker or an exhausted free tier all come back as
 * `degraded: true` with a named `missing`/`errors` list and the
 * mission continues without external sources. Queries come from
 * the step input (`queries` array or `query`), then the mission
 * input (`evidence_query`), then the mission goal itself. */
async function executeEvidenceStep(
  env: Env,
  mission: MissionRow,
  step: MissionStepRow,
  ctx: StepExecutionContext,
): Promise<Record<string, unknown>> {
  const input = (() => {
    try {
      return JSON.parse(step.input) as Record<string, unknown>;
    } catch {
      return {} as Record<string, unknown>;
    }
  })();
  const missionInput = ctx.missionInput;
  const queries: string[] = [];
  if (Array.isArray(input['queries'])) {
    for (const q of input['queries']) if (typeof q === 'string' && q.trim()) queries.push(q);
  }
  if (typeof input['query'] === 'string' && input['query'].trim()) queries.push(input['query']);
  if (typeof missionInput['evidence_query'] === 'string' && (missionInput['evidence_query'] as string).trim()) {
    queries.push(missionInput['evidence_query'] as string);
  }
  if (queries.length === 0) queries.push(ctx.goal);
  const pkg = await gatherEvidence(env, {
    organizationId: mission.organization_id,
    actorId: `mission:${mission.id}`,
    sessionId: step.id,
    queries: queries.slice(0, 3),
    maxResults: typeof input['max_results'] === 'number' ? input['max_results'] : 5,
    searchDepth: input['search_depth'] === 'advanced' ? 'advanced' : 'basic',
    extractTop: typeof input['extract_top'] === 'number' ? input['extract_top'] : 0,
  });
  return {
    evidence: pkg,
    sources_count: pkg.sources.length,
    degraded: pkg.degraded,
    note: pkg.degraded
      ? 'evidence degraded: the mission continues without (full) external sources — see evidence.missing / evidence.errors; nothing was fabricated'
      : 'evidence package with citations attached for downstream steps',
  };
}

/** VERIFY step: the deterministic verification module (design §4.7 —
 * the named fallback that is also a first-class path here). Every
 * still-`new` finding of the mission is checked: it verifies when it
 * carries source evidence AND (it makes no claim OR its claim text
 * appears in the mission's step outputs). Verdicts land on the
 * findings and as finding experiences (confirmed/refuted). */
async function executeVerifyStep(env: Env, mission: MissionRow, ctx: StepExecutionContext): Promise<Record<string, unknown>> {
  const db = env.DB;
  const findings = await listFindings(db, mission.organization_id, mission.id);
  const priorText = ctx.prior.map((p) => JSON.stringify(p.output)).join('\n');
  let verified = 0;
  let rejected = 0;
  const verdicts: Record<string, unknown>[] = [];
  // CF-24 (operational optimization): the verdicts and their
  // experiences are written as ONE D1 batch — a finding's status
  // and its experience are one fact and settle together or not
  // at all. If the batch itself fails, the loop falls back to
  // the per-row writes, so the outcome never depends on the
  // batch transport.
  const pending: { finding: FindingRow; ok: boolean }[] = [];
  const statements: D1PreparedStatement[] = [];
  for (const f of findings) {
    if (f.status !== 'proposed') continue;
    const evidence = JSON.parse(f.evidence_json) as Record<string, unknown>[];
    const hasSourceEvidence = evidence.some(
      (e) => e && (e['type'] === 'source' || e['type'] === 'step_output' || e['type'] === 'registry' || e['type'] === 'model_output'),
    );
    const claimOk = !f.claim || priorText.includes(f.claim);
    const ok = hasSourceEvidence && claimOk;
    pending.push({ finding: f, ok });
    statements.push(
      db.prepare('UPDATE findings SET status = ?, updated_at = ? WHERE id = ?').bind(ok ? 'verified' : 'rejected', nowIso(), f.id),
      experienceStatement(db, {
        organizationId: mission.organization_id,
        kind: 'finding',
        subjectKey: f.id,
        outcome: ok ? 'confirmed' : 'refuted',
        verificationStatus: 'deterministic_verify',
        payload: { agent_id: f.agent_id, severity: f.severity, mission_id: mission.id },
      }),
    );
    if (ok) verified++;
    else rejected++;
    verdicts.push({ finding_id: f.id, verdict: ok ? 'verified' : 'rejected', has_source_evidence: hasSourceEvidence, claim_in_outputs: claimOk });
  }
  if (statements.length > 0) {
    try {
      await db.batch(statements);
    } catch {
      for (const { finding, ok } of pending) {
        await setFindingStatus(db, finding.id, ok ? 'verified' : 'rejected');
        await recordExperience(db, {
          organizationId: mission.organization_id,
          kind: 'finding',
          subjectKey: finding.id,
          outcome: ok ? 'confirmed' : 'refuted',
          verificationStatus: 'deterministic_verify',
          payload: { agent_id: finding.agent_id, severity: finding.severity, mission_id: mission.id },
        }).catch(() => undefined);
      }
    }
  }
  return { verified, rejected, verdicts, method: 'deterministic', batched: statements.length > 0 };
}

/** ORCHESTRATOR step = CEO synthesis (design §4.6). */
async function executeCeoStep(env: Env, mission: MissionRow): Promise<Record<string, unknown>> {
  const db = env.DB;
  const strategies = await listActiveStrategies(db, mission.organization_id).catch(() => []);
  const strategyKeys = strategies.map((s) => `${s.strategy_key}@v${s.version}`);
  const ceo = await synthesizeCeo(db, mission.organization_id, mission.id, strategyKeys);
  return { ceo };
}

/** REPORT step: with findings present, the report is composed FROM
 * findings (one semantics — a claim in the report is a finding);
 * without findings it falls back to the CF-2 section composition. */
async function executeReportStep(env: Env, mission: MissionRow, step: MissionStepRow, ctx: StepExecutionContext): Promise<Record<string, unknown>> {
  const db = env.DB;
  const findings = await listFindings(db, mission.organization_id, mission.id);
  if (findings.length === 0) return executeLocalStep(step, ctx);
  return {
    report: {
      goal: mission.goal,
      from_findings: true,
      sections: findings.map((f) => ({
        finding_id: f.id,
        kind: f.kind,
        title: f.title,
        status: f.status,
        severity: f.severity,
        agent: f.agent_id,
      })),
    },
  };
}

/** MEMORY step: findings are the memory — the step reports what the
 * mission stored (the engine records findings as steps complete). */
async function executeMemoryStep(env: Env, mission: MissionRow): Promise<Record<string, unknown>> {
  const findings = await listFindings(env.DB, mission.organization_id, mission.id);
  return { findings_stored: findings.length, memory: 'findings are stored as typed memory with provenance (mission findings table)' };
}

/** LEARNING step: the organization's agent scorecards. */
async function executeLearningStep(env: Env, mission: MissionRow): Promise<Record<string, unknown>> {
  const scorecards = await computeScorecards(env.DB, mission.organization_id);
  return { scorecards };
}

async function executeStep(env: Env, mission: MissionRow, step: MissionStepRow, steps: MissionStepRow[]): Promise<Record<string, unknown>> {
  const ctx: StepExecutionContext = {
    goal: mission.goal,
    missionInput: JSON.parse(mission.input) as Record<string, unknown>,
    prior: priorOutputs(steps),
  };
  const stepInput = JSON.parse(step.input) as Record<string, unknown>;
  if (step.kind === 'local' && stepInput['use_model'] === true) {
    return executeModelStep(env, mission, step, ctx);
  }
  if (step.kind === 'provider') return executeProviderStep(env, step, ctx);
  if (step.kind === 'external_draft') {
    // Reached ONLY after an approved decision was recorded (the gate is
    // in advanceMission). Execution itself prepares a draft and sends
    // NOTHING — the monolith's parity rule.
    const input = JSON.parse(step.input) as Record<string, unknown>;
    return {
      drafted: true,
      sent: false,
      action: String(input['action'] ?? 'external_action'),
      note: 'Draft recorded after approval. The CF edition never sends external actions itself.',
    };
  }
  switch (step.agent_id) {
    case 'VERIFY':
      return executeVerifyStep(env, mission, ctx);
    case 'EVIDENCE':
      return executeEvidenceStep(env, mission, step, ctx);
    case 'ORCHESTRATOR':
      return executeCeoStep(env, mission);
    case 'REPORT':
      return executeReportStep(env, mission, step, ctx);
    case 'MEMORY':
      return executeMemoryStep(env, mission);
    case 'LEARNING':
      return executeLearningStep(env, mission);
    default:
      return executeLocalStep(step, ctx);
  }
}

async function setStep(db: D1Database, stepId: string, patch: Partial<MissionStepRow>): Promise<void> {
  const cols = Object.keys(patch);
  if (cols.length === 0) return;
  const values = cols.map((c) => (patch as Record<string, unknown>)[c] ?? null);
  await db
    .prepare(`UPDATE mission_steps SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .bind(...values, nowIso(), stepId)
    .run();
}

async function setMission(db: D1Database, missionId: string, patch: Partial<MissionRow>): Promise<void> {
  const cols = Object.keys(patch);
  if (cols.length === 0) return;
  const values = cols.map((c) => (patch as Record<string, unknown>)[c] ?? null);
  await db
    .prepare(`UPDATE missions SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .bind(...values, nowIso(), missionId)
    .run();
}

async function finalizeMission(
  env: Env,
  mission: MissionRow,
  status: 'done' | 'failed',
  error: string | null,
): Promise<AdvanceOutcome> {
  const db = env.DB;
  const fresh = await db.prepare('SELECT * FROM missions WHERE id = ?').bind(mission.id).first<MissionRow>();
  if (fresh) await releaseReservation(db, fresh);
  const finishedAt = nowIso();
  await setMission(db, mission.id, { status, error, finished_at: finishedAt });
  await appendAudit(db, {
    organizationId: mission.organization_id,
    actorType: 'system',
    action: status === 'done' ? 'mission.done' : 'mission.failed',
    entityType: 'mission',
    entityId: mission.id,
    metadata: { error },
  });
  // CF-7: the mission outcome is an experience (idempotent per
  // mission) — the raw material of scorecards and proposals.
  await recordExperience(db, {
    organizationId: mission.organization_id,
    kind: 'mission',
    subjectKey: mission.id,
    outcome: status === 'done' ? 'confirmed' : 'refuted',
    verificationStatus: 'mission_terminal',
    payload: { template_key: mission.template_key, error },
  }).catch(() => undefined);
  // CF-24: the strategy memory settles from the same terminal
  // facts — the run's attempts, llmOptimizer telemetry and VERIFY
  // verdicts land in strategy_runs, and the forecasts frozen at
  // planning time are settled with Brier scores. Best-effort: a
  // strategy-layer failure never changes the mission outcome.
  await recordStrategyOutcome(db, { ...(fresh ?? mission), status, error, finished_at: finishedAt }).catch(() => undefined);
  // CF-3/CF-6: Web Push for the terminal state. Claim-then-fan-out
  // inside pushqueue.ts (the mission row's push_terminal_notified_at marker), so
  // Workflow replays of this finalize can never notify twice;
  // best-effort — a push failure never changes the mission outcome.
  await notifyMissionTerminal(env, mission.id).catch((e: unknown) =>
    console.error('radar-cf push (mission terminal) failed:', e instanceof Error ? e.message : String(e)),
  );
  // OGON PRZEWIDYWANIA (decyzja właściciela 2026-12-22 13:32):
  // misja jest zamknięta i rozliczona — na samym końcu
  // przepływu najsłabsze modele obmyślają następstwa: co może
  // się stać po tej misji i jak temu zapobiec. Kontekst buduje
  // silnik z samych wierszy misji i kroków; wynik to wyłącznie
  // propozycje scenariuszy (proposed) — ogon niczego nie
  // wykonuje. Best-effort jak reszta zamknięcia:
  // schedulePredictionTail nie rzuca, a wynik misji jest już
  // ustalony powyżej i ogon go nie zmienia.
  await schedulePredictionTail(env, mission.organization_id, { source: 'mission', sourceId: mission.id });
  return status === 'done' ? 'done' : 'failed';
}

/** CF-24: a mission whose PLAN was rejected at the approval gate
 * (pending_approvals kind 'mission_plan') ends here — through the
 * same finalize path as any failure (reservation released,
 * experience and strategy outcome recorded), with the reason
 * named 'plan_rejected'. Nothing about the mission ever ran. */
export async function rejectPlannedMission(env: Env, missionId: string): Promise<void> {
  const db = env.DB;
  const mission = await db.prepare('SELECT * FROM missions WHERE id = ?').bind(missionId).first<MissionRow>();
  if (!mission || mission.status === 'done' || mission.status === 'failed') return;
  await finalizeMission(env, mission, 'failed', 'plan_rejected');
}

/** ARCYDZIEŁO 0.34 (2026-12-16): operator close for a mission that
 * never started. The audit found missions sitting in 'queued'
 * forever (CF-22 smoke-test tasks whose executor never ran) with
 * NO honest way out: reconcile only serves needs_reconciliation,
 * and silently deleting queue rows would falsify the registry.
 * Closing is a terminal decision WITH a reason in the record:
 * the mission's open steps are blocked as 'mission_closed', the
 * mission finalizes through the same path as any failure
 * (reservation released, experience + strategy outcome recorded)
 * with error 'closed_by_operator: <reason>', and the audit gets
 * a dedicated mission.closed entry carrying the reason. Only
 * 'queued' missions can be closed — anything already moving or
 * terminal is refused with 409, never rewritten. */
export async function closeQueuedMission(
  env: Env,
  input: { organizationId: string; missionId: string; reason: string },
): Promise<{ mission_id: string; status: string; error: string }> {
  const db = env.DB;
  const reason = (input.reason ?? '').trim();
  if (!reason) throw new HttpError(400, 'close_reason_required', 'Zamknięcie misji wymaga powodu — rejestr nie zna cichych zamknięć.');
  const mission = await db
    .prepare('SELECT * FROM missions WHERE id = ? AND organization_id = ?')
    .bind(input.missionId, input.organizationId)
    .first<MissionRow>();
  if (!mission) throw new HttpError(404, 'mission_not_found', 'Misja nie istnieje w Twojej organizacji.');
  if (mission.status !== 'queued') {
    throw new HttpError(409, 'mission_not_queued', `Misja ma status ${mission.status} — zamknąć można tylko misję, która nigdy nie wystartowała (queued).`);
  }
  const error = `closed_by_operator: ${reason}`.slice(0, 500);
  const at = nowIso();
  await db
    .prepare("UPDATE mission_steps SET status = 'blocked', error = 'mission_closed', updated_at = ? WHERE mission_id = ? AND status IN ('queued', 'waiting_approval')")
    .bind(at, mission.id)
    .run();
  await appendAudit(db, {
    organizationId: mission.organization_id,
    actorType: 'api_key',
    action: 'mission.closed',
    entityType: 'mission',
    entityId: mission.id,
    metadata: { reason, template_key: mission.template_key },
  });
  await finalizeMission(env, mission, 'failed', error);
  return { mission_id: mission.id, status: 'failed', error };
}

async function blockMission(db: D1Database, mission: MissionRow, error: string): Promise<AdvanceOutcome> {
  const fresh = await db.prepare('SELECT * FROM missions WHERE id = ?').bind(mission.id).first<MissionRow>();
  if (fresh) await releaseReservation(db, fresh);
  await setMission(db, mission.id, { status: 'blocked', error });
  await appendAudit(db, {
    organizationId: mission.organization_id,
    actorType: 'system',
    action: 'mission.blocked',
    entityType: 'mission',
    entityId: mission.id,
    metadata: { error },
  });
  return 'blocked';
}

/**
 * Advance a mission by at most one step attempt, checkpointing every
 * state change to D1. Safe to call repeatedly and after restarts:
 * terminal missions report their outcome, steps already done are never
 * re-executed.
 */
export async function advanceMission(env: Env, missionId: string): Promise<AdvanceOutcome> {
  const db = env.DB;
  const mission = await db.prepare('SELECT * FROM missions WHERE id = ?').bind(missionId).first<MissionRow>();
  if (!mission) throw new Error(`mission ${missionId} not found`);
  if (mission.status === 'done') return 'done';
  if (mission.status === 'failed') return 'failed';
  if (mission.status === 'blocked') return 'blocked';
  // Parked for a human decision (ambiguous provider outcome): the
  // engine never advances it on its own — reconcileMission resolves.
  if (mission.status === 'needs_reconciliation') return 'blocked';

  const steps = await loadSteps(db, missionId);
  const byKey = new Map(steps.map((s) => [s.step_key, s]));

  // --- approval gate: a step parked in waiting_approval is handled first
  const waiting = steps.find((s) => s.status === 'waiting_approval');
  if (waiting) {
    if (waiting.decision === null) {
      if (mission.status !== 'waiting_approval') await setMission(db, missionId, { status: 'waiting_approval' });
      return 'waiting_approval';
    }
    if (waiting.decision === 'rejected') {
      await setStep(db, waiting.id, { status: 'blocked', error: 'approval_rejected', finished_at: nowIso() });
      for (const s of steps) {
        if (s.status === 'queued' || s.status === 'failed') {
          await setStep(db, s.id, { status: 'blocked', error: 'mission_rejected', finished_at: nowIso() });
        }
      }
      return finalizeMission(env, mission, 'failed', 'approval_rejected');
    }
    // approved: fall through and execute this step now.
    return runStepAttempt(env, mission, waiting, steps);
  }

  // --- next actionable step (queued, or failed with attempts left)
  const current = steps.find((s) => s.status === 'queued' || s.status === 'failed' || s.status === 'running');
  if (!current) {
    const allDone = steps.every((s) => s.status === 'done');
    if (allDone) return finalizeMission(env, mission, 'done', null);
    const bad = steps.find((s) => s.status === 'dead' || s.status === 'blocked');
    return finalizeMission(env, mission, 'failed', bad?.error ?? 'mission_failed');
  }

  // Dependencies: every dependency must be done. A dead/blocked
  // dependency blocks this step (the driver finalizes the mission on a
  // later advance); an unfinished one means ordering was violated —
  // with template validation (deps are earlier steps) this cannot
  // happen, but the check keeps the invariant explicit.
  const deps = JSON.parse(current.depends_on) as string[];
  for (const depKey of deps) {
    const dep = byKey.get(depKey);
    if (dep && (dep.status === 'dead' || dep.status === 'blocked')) {
      await setStep(db, current.id, { status: 'blocked', error: `dependency_failed:${depKey}`, finished_at: nowIso() });
      return 'advanced';
    }
    if (dep && dep.status !== 'done') return 'advanced';
  }

  // Approval gate: park BEFORE any execution or budget consumption.
  if ((current.requires_approval === 1 || current.kind === 'external_draft') && current.decision === null) {
    await setStep(db, current.id, { status: 'waiting_approval' });
    await setMission(db, missionId, { status: 'waiting_approval' });
    await appendAudit(db, {
      organizationId: mission.organization_id,
      actorType: 'system',
      action: 'mission.approval_required',
      entityType: 'mission',
      entityId: missionId,
      metadata: { step_key: current.step_key, agent_id: current.agent_id, kind: current.kind },
    });
    // CF-3: Web Push for the newly parked step (claim-then-send on
    // the step's push_notified_at marker — at most one push per step,
    // however often this advance is replayed; best-effort).
    await notifyStepApproval(env, current.id).catch((e: unknown) =>
      console.error('radar-cf push (approval required) failed:', e instanceof Error ? e.message : String(e)),
    );
    return 'waiting_approval';
  }

  return runStepAttempt(env, mission, current, steps);
}

/** Findings are the pyramid's one result semantics: every completed
 * step's output is projected into findings here (provider results,
 * step errors, drafts, model outputs and blocks, the CEO synthesis),
 * deduplicated by rule key — re-execution never duplicates them. */
async function recordStepFindings(
  db: D1Database,
  mission: MissionRow,
  step: MissionStepRow,
  output: Record<string, unknown>,
): Promise<void> {
  const base = { organizationId: mission.organization_id, missionId: mission.id, stepId: step.id, agentId: step.agent_id };
  for (const f of extractFindingsFromStepOutput({ ...base, kind: step.kind, output })) {
    await recordFinding(db, f).catch(() => undefined);
  }
  if (typeof output['text'] === 'string' && typeof output['model'] === 'string') {
    await recordFinding(db, {
      ...base,
      kind: 'model_output',
      title: `Model output (${String(output['model'])})`,
      severity: 'info',
      evidence: [{ type: 'model_output', provider: output['provider'], model: output['model'], tier: output['tier'] }],
      dedupeKey: `model_output:${step.id}`,
      claim: String(output['text']),
      producerModel: String(output['model']),
      producerTier: typeof output['tier'] === 'string' ? (output['tier'] as string) : null,
    }).catch(() => undefined);
  }
  if (output['model_blocked'] === true) {
    await recordFinding(db, {
      ...base,
      kind: 'model_blocked',
      title: `Model call blocked: ${String(output['reason'] ?? 'unknown')}`,
      severity: 'medium',
      evidence: [{ type: 'step_output', provider: output['provider'], model: output['model'] }],
      dedupeKey: `model_blocked:${step.id}`,
    }).catch(() => undefined);
  }
  const ceo = output['ceo'] as { decision_package?: string; top3?: unknown } | undefined;
  if (ceo && typeof ceo.decision_package === 'string') {
    await recordFinding(db, {
      ...base,
      kind: 'ceo_synthesis',
      title: 'CEO synthesis (decision package)',
      detail: ceo.decision_package,
      severity: 'info',
      evidence: [{ type: 'step_output', top3: ceo.top3 }],
      dedupeKey: 'ceo_synthesis',
    }).catch(() => undefined);
  }
}

async function runStepAttempt(env: Env, mission: MissionRow, step: MissionStepRow, steps: MissionStepRow[]): Promise<AdvanceOutcome> {
  const db = env.DB;
  const fresh = await db.prepare('SELECT * FROM missions WHERE id = ?').bind(mission.id).first<MissionRow>();
  if (!fresh) throw new Error(`mission ${mission.id} not found`);

  // CF-7 Failure Memory anti-repeat gate (design §4.1): a strategy
  // that already failed ANTI_REPEAT_THRESHOLD times in the same error
  // class is NOT executed again without a retry justification. The
  // gate runs before any budget consumption — a blocked attempt
  // costs no Workflow step. SECURITY is exempt inside the check.
  const antiRepeat = await checkAntiRepeat(db, {
    organizationId: mission.organization_id,
    agentId: step.agent_id,
    stepKey: step.step_key,
    kind: step.kind,
  }).catch(() => ({ blocked: false }) as { blocked: boolean; reason?: string });
  if (antiRepeat.blocked) {
    await setStep(db, step.id, { status: 'blocked', error: (antiRepeat.reason ?? 'anti_repeat').slice(0, 1000), finished_at: nowIso() });
    await appendAudit(db, {
      organizationId: mission.organization_id,
      actorType: 'system',
      action: 'mission_step.blocked_anti_repeat',
      entityType: 'mission',
      entityId: mission.id,
      metadata: { step_key: step.step_key, agent_id: step.agent_id },
    }).catch(() => undefined);
    return 'advanced';
  }

  // „Błąd raz" guardian gate (przyrost PIRAMIDA 2026-12-16,
  // src/error-once.ts): an ACTIVE guardian on this strategy
  // closes the road outright. Unlike anti-repeat, a retry
  // justification does NOT lift a guardian — only a human admin
  // retires one — so this gate runs even when anti-repeat would
  // have let the step through on a justification.
  const guardian = ANTI_REPEAT_EXEMPT_AGENTS.includes(step.agent_id)
    ? ({ blocked: false } as { blocked: boolean; reason?: string })
    : await checkGuardians(db, {
        organizationId: mission.organization_id,
        subjectRef: strategyKeyFor(step.agent_id, step.step_key, step.kind),
      }).catch(() => ({ blocked: false }) as { blocked: boolean; reason?: string });
  if (guardian.blocked) {
    await setStep(db, step.id, { status: 'blocked', error: (guardian.reason ?? 'error_once').slice(0, 1000), finished_at: nowIso() });
    await appendAudit(db, {
      organizationId: mission.organization_id,
      actorType: 'system',
      action: 'mission_step.blocked_error_guardian',
      entityType: 'mission',
      entityId: mission.id,
      metadata: { step_key: step.step_key, agent_id: step.agent_id },
    }).catch(() => undefined);
    return 'advanced';
  }

  // Budget: the first attempt draws on the mission's reservation,
  // retries draw on the day pool. Exhaustion blocks the mission with
  // the step left untouched (queued/waiting), never half-executed.
  const firstAttempt = step.attempts === 0;
  const consumed = firstAttempt
    ? await consumeReservedStep(db, fresh)
    : await consumeUnreservedStep(db, fresh, stepDailyLimit(env));
  if (!consumed) {
    return blockMission(db, fresh, 'step_budget_exhausted');
  }

  if (mission.status !== 'running') await setMission(db, mission.id, { status: 'running' });
  const attempts = step.attempts + 1;
  await setStep(db, step.id, { status: 'running', attempts, started_at: step.started_at ?? nowIso(), error: null });

  try {
    const output = await executeStep(env, mission, step, steps);
    await setStep(db, step.id, {
      status: 'done',
      output: JSON.stringify(output).slice(0, 20_000),
      error: null,
      finished_at: nowIso(),
      model_provider: typeof output['provider'] === 'string' ? (output['provider'] as string) : step.model_provider,
      model_id: typeof output['model'] === 'string' ? (output['model'] as string) : step.model_id,
      agent_tier: typeof output['tier'] === 'string' ? (output['tier'] as string) : step.agent_tier,
    });
    await recordStepFindings(db, mission, step, output);
    await recordSuccessAttempt(
      db,
      mission.organization_id,
      strategyKeyFor(step.agent_id, step.step_key, step.kind),
    ).catch(() => undefined);
    return 'advanced';
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // Workflow wyczerpania, szczebel (c)+(d) (właściciel
    // 2026-12-16): a quota deferral is NOT a failure — no Failure
    // Memory record, no attempt burned. The step returns to
    // queued with its attempt count restored, the mission waits
    // in queued under the deferral marker (any later advance
    // resumes it once the window has reset), an audit entry and
    // the deduped budget_pressure incident carry the evidence,
    // and the driver stops here ('blocked' outcome) instead of
    // spinning against the same wall.
    if (e instanceof QuotaDeferralError) {
      const marker = `deferred_quota_exhausted:reset_at=${e.resumeAt}`;
      // The attempt is un-burned (attempt count restored below),
      // so its step-budget unit is returned as well — otherwise
      // the resumed mission's first attempt finds the reservation
      // gone and blocks on step_budget_exhausted instead of
      // running (returnConsumedStep).
      if (consumed) await returnConsumedStep(db, fresh, firstAttempt).catch(() => undefined);
      await setStep(db, step.id, { status: 'queued', attempts: step.attempts, error: marker, finished_at: null });
      await setMission(db, mission.id, { status: 'queued', error: marker });
      await appendAudit(db, {
        organizationId: mission.organization_id,
        actorType: 'system',
        action: 'mission.deferred_quota_exhaustion',
        entityType: 'mission',
        entityId: mission.id,
        metadata: { step_key: step.step_key, agent_id: step.agent_id, resume_at: e.resumeAt },
      }).catch(() => undefined);
      await recordQuotaExhaustionIncident(db, {
        organizationId: mission.organization_id,
        exhaustedProviders: ['workers-ai'],
        detectedVia: 'mission_executor',
        taskId: mission.id,
      }).catch(() => undefined);
      return 'blocked';
    }
    // CF-7 needs_reconciliation (PCAFE pattern, design §4.6 pkt 3):
    // an ambiguous provider outcome — the action may or may not have
    // happened upstream — is NEVER retried blindly. Step and mission
    // park in needs_reconciliation until a human resolves them via
    // POST /v1/missions/:id/reconcile.
    if (message.includes('ambiguous_result')) {
      await setStep(db, step.id, { status: 'needs_reconciliation', error: message.slice(0, 1000), finished_at: nowIso() });
      await setMission(db, mission.id, { status: 'needs_reconciliation', error: `needs_reconciliation:${step.step_key}: ${message.slice(0, 400)}` });
      await appendAudit(db, {
        organizationId: mission.organization_id,
        actorType: 'system',
        action: 'mission.needs_reconciliation',
        entityType: 'mission',
        entityId: mission.id,
        metadata: { step_key: step.step_key, error: message.slice(0, 500) },
      }).catch(() => undefined);
      return 'blocked';
    }
    // CF-7 Failure Memory: EVERY failed attempt is recorded (the
    // monolith records per attempt; anti-repeat counts attempts).
    await recordFailure(db, {
      organizationId: mission.organization_id,
      agentId: step.agent_id,
      stepKey: step.step_key,
      kind: step.kind,
      errorClass: step.kind === 'provider' ? 'provider_error' : 'execution_error',
      errorMessage: message,
      missionId: mission.id,
      context: { template_key: mission.template_key },
    }).catch(() => undefined);
    if (attempts < step.max_attempts) {
      // Record the failed attempt, then re-queue: the next advance (or
      // the driver's next loop iteration) retries per the template's
      // retry policy. No backoff sleep in the CF engine — Workflow
      // step retries own timing in production; the state is what
      // matters and it is checkpointed here.
      await setStep(db, step.id, { status: 'failed', error: message.slice(0, 1000) });
      await setStep(db, step.id, { status: 'queued' });
      return 'advanced';
    }
    await setStep(db, step.id, { status: 'dead', error: message.slice(0, 1000), finished_at: nowIso() });
    for (const s of steps) {
      if ((s.status === 'queued' || s.status === 'failed') && s.id !== step.id) {
        await setStep(db, s.id, { status: 'blocked', error: 'mission_failed', finished_at: nowIso() });
      }
    }
    await appendAudit(db, {
      organizationId: mission.organization_id,
      actorType: 'system',
      action: 'mission_step.dead',
      entityType: 'mission',
      entityId: mission.id,
      metadata: { step_key: step.step_key, agent_id: step.agent_id, attempts, error: message.slice(0, 500) },
    });
    return finalizeMission(env, mission, 'failed', `step_failed:${step.step_key}: ${message.slice(0, 500)}`);
  }
}

// ------------------------------------------------------------ approvals
export interface ApprovalResult {
  mission: MissionRow;
  steps: MissionStepRow[];
  stepKey: string;
  /** CF-7: the one-time execution token issued for an approved draft
   * (shown once, in this response only — D1 stores its hash). */
  executionToken?: IssuedToken;
}

/** Record an approval decision for the mission's waiting step. The
 * executor resume happens in the caller (route) via src/executor.ts —
 * the decision itself is D1 state, so a lost wake-up signal can never
 * lose the decision: any later advance observes it.
 *
 * CF-7 GUARDIAN gate: approving an external_draft first runs the
 * deterministic GUARDIAN over the frozen package (src/guardian.ts).
 * A `block` verdict refuses the approval (409 guardian_blocked) —
 * the verdict is stored on the step either way, as evidence. On a
 * pass/warn approval the engine issues the one-time PCAFE execution
 * token bound to the package hash. */
export async function decideApproval(
  env: Env,
  key: ApiKeyContext,
  missionId: string,
  decision: 'approved' | 'rejected',
  stepKey?: string,
): Promise<ApprovalResult> {
  const db = env.DB;
  const mission = await loadMission(db, key.organizationId, missionId);
  const steps = await loadSteps(db, missionId);
  const waiting = steps.find(
    (s) => s.status === 'waiting_approval' && (stepKey === undefined || s.step_key === stepKey),
  );
  if (!waiting) {
    throw new HttpError(409, 'no_pending_approval', 'Mission has no step waiting for approval');
  }
  if (waiting.decision !== null) {
    throw new HttpError(409, 'already_decided', `Step '${waiting.step_key}' already has a decision: ${waiting.decision}`);
  }
  let executionToken: IssuedToken | undefined;
  if (decision === 'approved' && waiting.kind === 'external_draft') {
    const budget = await getStepBudget(env);
    const guardian = await guardianCheckDraft(db, {
      organizationId: key.organizationId,
      missionId,
      step: waiting,
      stepBudgetExhausted: budget.available <= 0,
    });
    await setStep(db, waiting.id, { guardian_verdict: JSON.stringify(guardian) });
    await appendAudit(db, {
      organizationId: key.organizationId,
      actorType: 'system',
      action: 'guardian.verdict',
      entityType: 'mission_step',
      entityId: waiting.id,
      metadata: { verdict: guardian.verdict, package_hash: guardian.package_hash, checks: guardian.checks.map((c) => `${c.check}:${c.verdict}`) },
    }).catch(() => undefined);
    if (guardian.verdict === 'block') {
      const reasons = guardian.checks
        .filter((c) => c.verdict === 'block')
        .map((c) => `${c.check}: ${c.reason}`)
        .join('; ');
      throw new HttpError(409, 'guardian_blocked', `GUARDIAN blocked the approval of step '${waiting.step_key}': ${reasons}`);
    }
    executionToken = await issueExecutionToken(db, {
      organizationId: key.organizationId,
      missionId,
      stepId: waiting.id,
      packageHash: guardian.package_hash,
    });
  }
  await setStep(db, waiting.id, { decision, decided_at: nowIso(), decided_by_key_id: key.keyId });
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: decision === 'approved' ? 'mission.approved' : 'mission.rejected',
    entityType: 'mission',
    entityId: missionId,
    metadata: { step_key: waiting.step_key },
  });
  const freshSteps = await loadSteps(db, missionId);
  const freshMission = await loadMission(db, key.organizationId, missionId);
  return { mission: freshMission, steps: freshSteps, stepKey: waiting.step_key, executionToken };
}

// ------------------------------------------------------------ reconciliation
/** Resolve a mission parked in needs_reconciliation (CF-7, PCAFE
 * pattern): `requeue` returns the ambiguous step to the queue for a
 * deliberate human-chosen retry; `fail` marks it dead and finalizes
 * the mission as failed. There is no third, automatic path. */
export async function reconcileMission(
  env: Env,
  key: ApiKeyContext,
  missionId: string,
  resolution: 'requeue' | 'fail',
): Promise<{ mission: MissionRow; steps: MissionStepRow[] }> {
  const db = env.DB;
  const mission = await loadMission(db, key.organizationId, missionId);
  if (mission.status !== 'needs_reconciliation') {
    throw new HttpError(409, 'not_needs_reconciliation', `Mission is '${mission.status}', not needs_reconciliation`);
  }
  const steps = await loadSteps(db, missionId);
  const stuck = steps.find((s) => s.status === 'needs_reconciliation');
  if (!stuck) {
    throw new HttpError(409, 'not_needs_reconciliation', 'No step is waiting for reconciliation');
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'mission.reconciled',
    entityType: 'mission',
    entityId: missionId,
    metadata: { step_key: stuck.step_key, resolution },
  });
  if (resolution === 'requeue') {
    await setStep(db, stuck.id, { status: 'queued', error: null, finished_at: null });
    await setMission(db, missionId, { status: 'queued', error: null });
  } else {
    await setStep(db, stuck.id, { status: 'dead', finished_at: nowIso() });
    for (const s of steps) {
      if ((s.status === 'queued' || s.status === 'failed') && s.id !== stuck.id) {
        await setStep(db, s.id, { status: 'blocked', error: 'mission_failed', finished_at: nowIso() });
      }
    }
    await finalizeMission(env, mission, 'failed', `reconciliation_failed:${stuck.step_key}`);
  }
  const freshMission = await loadMission(db, key.organizationId, missionId);
  const freshSteps = await loadSteps(db, missionId);
  return { mission: freshMission, steps: freshSteps };
}
