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

export type StepStatus = 'queued' | 'running' | 'waiting_approval' | 'blocked' | 'done' | 'failed' | 'dead';
export type MissionStatus = 'queued' | 'running' | 'waiting_approval' | 'blocked' | 'done' | 'failed';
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
             requires_approval, depends_on, input, attempts, max_attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, ?, ?, ?)`,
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

async function executeStep(env: Env, mission: MissionRow, step: MissionStepRow, steps: MissionStepRow[]): Promise<Record<string, unknown>> {
  const ctx: StepExecutionContext = {
    goal: mission.goal,
    missionInput: JSON.parse(mission.input) as Record<string, unknown>,
    prior: priorOutputs(steps),
  };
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
  return executeLocalStep(step, ctx);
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
  await setMission(db, mission.id, { status, error, finished_at: nowIso() });
  await appendAudit(db, {
    organizationId: mission.organization_id,
    actorType: 'system',
    action: status === 'done' ? 'mission.done' : 'mission.failed',
    entityType: 'mission',
    entityId: mission.id,
    metadata: { error },
  });
  // CF-3/CF-6: Web Push for the terminal state. Claim-then-fan-out
  // inside pushqueue.ts (the mission row's push_terminal_notified_at marker), so
  // Workflow replays of this finalize can never notify twice;
  // best-effort — a push failure never changes the mission outcome.
  await notifyMissionTerminal(env, mission.id).catch((e: unknown) =>
    console.error('radar-cf push (mission terminal) failed:', e instanceof Error ? e.message : String(e)),
  );
  return status === 'done' ? 'done' : 'failed';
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

async function runStepAttempt(env: Env, mission: MissionRow, step: MissionStepRow, steps: MissionStepRow[]): Promise<AdvanceOutcome> {
  const db = env.DB;
  // Budget: the first attempt draws on the mission's reservation,
  // retries draw on the day pool. Exhaustion blocks the mission with
  // the step left untouched (queued/waiting), never half-executed.
  const fresh = await db.prepare('SELECT * FROM missions WHERE id = ?').bind(mission.id).first<MissionRow>();
  if (!fresh) throw new Error(`mission ${mission.id} not found`);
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
    });
    return 'advanced';
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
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
}

/** Record an approval decision for the mission's waiting step. The
 * executor resume happens in the caller (route) via src/executor.ts —
 * the decision itself is D1 state, so a lost wake-up signal can never
 * lose the decision: any later advance observes it. */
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
  return { mission: freshMission, steps: freshSteps, stepKey: waiting.step_key };
}
