import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import { callIntegration } from './egress.js';
import { ProviderError, type Env } from './providers.js';
import { buildCoreSystemPrompt, runChatTurn, VISION_MODELS, VISION_PROVIDERS, type ChatTurnResult } from './core-models.js';
import { contentCarriesAttachmentText, prepareAttachments, type AttachmentMeta, type PreparedAttachments } from './attachments.js';
import { chatTurnTailFacts, schedulePredictionTail } from './scenarios.js';
import { getActiveTestPlan, assertTestQueryBudget } from './testplan.js';
import { assembleContextPack } from './context.js';
import type { ChatMessage, ChatToolCall, ChatToolDef } from './egress.js';
import { applyFieldMapping, parseIcsEvents, shapeFirecrawlScrapeResult, shapeTavilySearchResult } from './presets.js';
import { BUILTIN_TOOL_DEFINITIONS, dispatchToolCall, listTools, resolveTool, syncIntegrationTools, type ToolRegistryRow } from './tool-registry.js';
import { CLOUDFLARE_WORKER_DEPLOY_TOOL, CLOUDFLARE_WORKERS_LIST_TOOL, getCloudflareDeployState, isDeployPlaneOwner, requestCloudflareWorkerDeploy } from './cloudflare-deploy.js';
import { PHONE_TOOL_NAMES, loadAccountByOrganization, toolCallMe, toolHaloCallMe, toolPhoneStatus, toolTransferToHalo } from './phonebook.js';
import { recordCapabilityGap, shapeFromArgs } from './capability-gaps.js';
import { hasAdminAccess } from './stripe.js';
import { adminOverview, apiUsageReport } from './api-usage.js';
import type { BrainApplicationRow } from './people.js';

/**
 * CF-11 — CORE domain logic (the talking assistant joined into this
 * application): agents & minutes, conversation sessions, the
 * integration registry and its executor, and session summaries.
 *
 * Minutes (owner's FINAL model, 2026-12-15, superseding the
 * master prompt's 300-minute pool and the intermediate 30+30 /
 * 600-min / 750-min versions): one CORE agent costs 99 PLN
 * gross/month and carries TWO pools — 60 LANDLINE minutes + 60
 * MOBILE minutes; every additional agent adds another 99 PLN and
 * another 60+60. The ADD-ON pack costs 49 PLN gross and carries
 * at most 300 minutes in two sub-pools — 200 MOBILE + 100
 * LANDLINE — consumed only AFTER the agent pools of the same call
 * type. Every session is classified by call type ('landline' |
 * 'mobile': declared at session start; the default is the
 * channel — voice sessions default to 'mobile', text sessions to
 * 'landline'). The balance is DERIVED (agent packages + pack
 * purchases - ledger charges, per pool and call type), checked
 * BEFORE a session and BEFORE every turn FOR THAT CALL TYPE —
 * exhausting the landline pool never blocks a mobile session —
 * and charged AFTER a session ends with the real duration rounded
 * up to whole minutes, allocated agent-pool-first, then pack.
 * Exhaustion of a call type is a hard 402 with the buy-more offers
 * in the body.
 *
 * Owner decision 2026-12-16 (supersedes the gating half of the
 * model above): the minute pools gate VOICE ONLY — in-app voice
 * sessions and PSTN telephony (the bridge declares the number's
 * call type on a voice session). TEXT sessions (the in-app /
 * browser chat) are NEVER gated by the pools and NEVER charged:
 * since 2026-12-16 09:51 the conversation with CORE is the
 * ecosystem's only control panel (there is no settings screen),
 * so a text chat must not die on a telephony balance. The single
 * seam is minutesGateApplies() + requireTurnMinutes() below; the
 * test plan's daily query cap (src/testplan.ts) is a separate
 * mechanism and still applies to text turns.
 *
 * CF-23 monthly renewal (the owner's subscription truth, now true
 * in code, not just in the price list): AGENT pools are MONTHLY —
 * agent-pool charges count only from the start of the current
 * Warsaw calendar month (warsawMonthStartIso), so the pools renew
 * on the 1st, exactly as the subscription copy says. PACK charges
 * count all-time: the pack is a one-time purchase and its minutes
 * never renew and never expire. An organization on an active TEST
 * plan (src/testplan.ts) has no minute pools at all — requireMinutes
 * lets it in on the test's own terms, and the daily query cap is
 * its hard limit instead. The payment itself does not exist here: purchases
 * are recorded with payment_status 'payment_unconfigured' and a
 * manual activation label — nothing pretends a Stripe charge
 * happened.
 *
 * Sessions: the live state lives in CoreBrainDO (src/do/
 * CoreBrainDO.ts); the functions in this module are the shared
 * domain core the DO calls, AND the complete fallback path (D1
 * state) used when the CORE_BRAIN binding is absent — the fallback
 * is named in every response it serves (session_engine:
 * 'd1_fallback'), never silent.
 *
 * Summaries: when a session ends, a `session_summary` event goes to
 * the core-events queue (or the D1 outbox + inline processing when
 * the queue binding is absent). The consumer extracts ONLY explicit
 * statements and agreements from the user's own turns (lines the
 * user marked with "Zapamiętaj:" / "Ustaliliśmy:" / "Zapamietaj:")
 * into brain_memories with provenance 'session_summary' — the
 * CF-8 rule: memory activates from explicit statements, and the
 * flow is session -> memory, never memory -> model prompt.
 */

export const CORE_AGENT_PRICE_PLN_GROSS = 99;
/** Per-agent pools (owner's final model): 60 landline + 60 mobile. */
export const CORE_AGENT_LANDLINE_MINUTES = 60;
export const CORE_AGENT_MOBILE_MINUTES = 60;
/** Legacy single number (landline + mobile) kept for DTO compat. */
export const CORE_AGENT_MINUTES_PACKAGE = CORE_AGENT_LANDLINE_MINUTES + CORE_AGENT_MOBILE_MINUTES;
/** Add-on pack (owner's final correction): at most 300 minutes
 * total for 49 PLN gross = 200 mobile + 100 landline, two
 * sub-pools with their own limits, consumed after agent pools. */
export const CORE_PACK_PRICE_PLN_GROSS = 49;
export const CORE_PACK_MOBILE_MINUTES = 200;
export const CORE_PACK_LANDLINE_MINUTES = 100;
export const CORE_PACK_TOTAL_MINUTES = CORE_PACK_MOBILE_MINUTES + CORE_PACK_LANDLINE_MINUTES;
export const CORE_CONTRACT = 'core/1';

export type CoreCallType = 'landline' | 'mobile';
export const CORE_CALL_TYPES: readonly CoreCallType[] = ['landline', 'mobile'];

/** Session classification (documented rule): an explicit call_type
 * declared at session start wins (the telephony bridge declares
 * the number type); otherwise the channel decides — a voice
 * session defaults to 'mobile', a text session to 'landline'. */
export function resolveCallType(mode: 'voice' | 'text', declared?: unknown): CoreCallType {
  if (declared === 'landline' || declared === 'mobile') return declared;
  return mode === 'voice' ? 'mobile' : 'landline';
}

export interface CoreEventMessage {
  kind: 'session_summary' | 'integration_call' | 'dream_chunk' | 'number_order';
  organization_id: string | null;
  session_id?: string;
  tool_call_id?: string;
  /** CF-9: one DREAMS consolidation chunk (one organization, one
   * section) — see src/dreams.ts. */
  run_id?: string;
  section?: string;
  /** CF-15: one number order to execute (src/numbers.ts) — the
   * consumer settles the order row exactly like a tool call. */
  order_id?: string;
}

// ------------------------------------------------------------ balance, agents & packs
export interface CoreAgentRow {
  id: string;
  organization_id: string;
  label: string;
  status: string;
  price_pln_gross: number;
  minutes_package: number;
  landline_minutes_package: number;
  mobile_minutes_package: number;
  payment_status: string;
  activation: string;
  created_at: string;
  updated_at: string;
}

export interface CoreMinutePackRow {
  id: string;
  organization_id: string;
  mobile_minutes: number;
  landline_minutes: number;
  price_pln_gross: number;
  payment_status: string;
  activation: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface CorePoolBalance {
  call_type: CoreCallType;
  agent_limit: number;
  pack_limit: number;
  limit_total: number;
  agent_used: number;
  pack_used: number;
  used_total: number;
  remaining: number;
}

export interface CoreBalance {
  agents_active: number;
  monthly_price_pln_gross: number;
  packs_active: number;
  /** CF-23: agent-pool charges count only from this instant (the
   * start of the current Warsaw calendar month) — agent pools
   * renew monthly; pack charges count all-time. */
  minutes_period_start: string;
  pools: { landline: CorePoolBalance; mobile: CorePoolBalance };
  /** Legacy combined view (both call types, both pool kinds). */
  minutes_limit_total: number;
  minutes_used_total: number;
  minutes_remaining: number;
  pack_offer: {
    price_pln_gross: number;
    mobile_minutes: number;
    landline_minutes: number;
    total_minutes: number;
    payment_status: 'payment_unconfigured';
    note: string;
  };
}

/** The UTC instant of Warsaw-local midnight on the 1st of the
 * current Warsaw month — the renewal boundary of the agent pools.
 * Computed by reading the Warsaw wall clock at a UTC guess and
 * shifting by the difference (two passes settle the DST offset;
 * EU clock changes never happen at midnight on the 1st). */
export function warsawMonthStartIso(at: Date = new Date()): string {
  const fmt = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Warsaw',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
  const num = (parts: Intl.DateTimeFormatPart[], type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const head = fmt(at);
  const year = num(head, 'year');
  const month = num(head, 'month');
  const target = Date.UTC(year, month - 1, 1, 0, 0, 0);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const wall = fmt(new Date(guess));
    const wallAsUtc = Date.UTC(num(wall, 'year'), num(wall, 'month') - 1, num(wall, 'day'), num(wall, 'hour') % 24, num(wall, 'minute'), num(wall, 'second'));
    guess += target - wallAsUtc;
  }
  return new Date(guess).toISOString();
}

export async function getCoreBalance(db: D1Database, organizationId: string): Promise<CoreBalance> {
  const agents = await db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(landline_minutes_package), 0) AS landline,
              COALESCE(SUM(mobile_minutes_package), 0) AS mobile
         FROM core_agents WHERE organization_id = ? AND status = 'active'`,
    )
    .bind(organizationId)
    .first<{ n: number; landline: number; mobile: number }>();
  const packs = await db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(landline_minutes), 0) AS landline,
              COALESCE(SUM(mobile_minutes), 0) AS mobile
         FROM core_minute_packs WHERE organization_id = ? AND status = 'active'`,
    )
    .bind(organizationId)
    .first<{ n: number; landline: number; mobile: number }>();
  const periodStart = warsawMonthStartIso();
  const { results: usedRows } = await db
    .prepare(
      `SELECT pool, call_type,
              COALESCE(SUM(minutes), 0) AS minutes_all,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN minutes ELSE 0 END), 0) AS minutes_period
         FROM core_minutes_ledger WHERE organization_id = ? AND kind = 'session_charge'
        GROUP BY pool, call_type`,
    )
    .bind(periodStart, organizationId)
    .all<{ pool: string; call_type: string; minutes_all: number; minutes_period: number }>();
  // CF-23: the agent pool reads the CURRENT month (it renews on
  // the 1st); the pack pool reads all-time (one-time purchase).
  const used = (pool: 'agent' | 'pack', callType: CoreCallType): number => {
    const row = usedRows.find((r) => r.pool === pool && r.call_type === callType);
    if (!row) return 0;
    return pool === 'agent' ? row.minutes_period : row.minutes_all;
  };
  const pool = (callType: CoreCallType, agentLimit: number, packLimit: number): CorePoolBalance => {
    const agentUsed = used('agent', callType);
    const packUsed = used('pack', callType);
    return {
      call_type: callType,
      agent_limit: agentLimit,
      pack_limit: packLimit,
      limit_total: agentLimit + packLimit,
      agent_used: agentUsed,
      pack_used: packUsed,
      used_total: agentUsed + packUsed,
      remaining: Math.max(0, agentLimit + packLimit - agentUsed - packUsed),
    };
  };
  const landline = pool('landline', agents?.landline ?? 0, packs?.landline ?? 0);
  const mobile = pool('mobile', agents?.mobile ?? 0, packs?.mobile ?? 0);
  return {
    agents_active: agents?.n ?? 0,
    monthly_price_pln_gross: (agents?.n ?? 0) * CORE_AGENT_PRICE_PLN_GROSS,
    packs_active: packs?.n ?? 0,
    minutes_period_start: periodStart,
    pools: { landline, mobile },
    minutes_limit_total: landline.limit_total + mobile.limit_total,
    minutes_used_total: landline.used_total + mobile.used_total,
    minutes_remaining: landline.remaining + mobile.remaining,
    pack_offer: {
      price_pln_gross: CORE_PACK_PRICE_PLN_GROSS,
      mobile_minutes: CORE_PACK_MOBILE_MINUTES,
      landline_minutes: CORE_PACK_LANDLINE_MINUTES,
      total_minutes: CORE_PACK_TOTAL_MINUTES,
      payment_status: 'payment_unconfigured',
      note: `Pakiet dodatkowy: maks. ${CORE_PACK_TOTAL_MINUTES} minut za ${CORE_PACK_PRICE_PLN_GROSS} zł brutto (${CORE_PACK_MOBILE_MINUTES} komórkowych + ${CORE_PACK_LANDLINE_MINUTES} stacjonarnych), zużywany po pulach agentów.`,
    },
  };
}

export function agentDto(a: CoreAgentRow): Record<string, unknown> {
  return {
    id: a.id,
    label: a.label,
    status: a.status,
    price_pln_gross: a.price_pln_gross,
    minutes_package: a.minutes_package,
    landline_minutes_package: a.landline_minutes_package,
    mobile_minutes_package: a.mobile_minutes_package,
    payment_status: a.payment_status,
    activation: a.activation,
    created_at: a.created_at,
  };
}

export function packDto(p: CoreMinutePackRow): Record<string, unknown> {
  return {
    id: p.id,
    mobile_minutes: p.mobile_minutes,
    landline_minutes: p.landline_minutes,
    total_minutes: p.mobile_minutes + p.landline_minutes,
    price_pln_gross: p.price_pln_gross,
    payment_status: p.payment_status,
    activation: p.activation,
    status: p.status,
    created_at: p.created_at,
  };
}

/** Buy one more CORE agent: +99 PLN gross/month, +60 landline and
 * +60 mobile minutes. The charge itself is payment_unconfigured —
 * the agent is activated manually and the record says so. */
export interface PurchaseProvenance {
  paymentStatus: string;
  activation: string;
  /** External reference (e.g. the Stripe Checkout Session id). */
  ref?: string;
}

const MANUAL_PROVENANCE: PurchaseProvenance = { paymentStatus: 'payment_unconfigured', activation: 'manual' };

export async function buyCoreAgent(
  env: Env,
  key: ApiKeyContext,
  input: { label?: string },
  via: PurchaseProvenance = MANUAL_PROVENANCE,
): Promise<{ agent: CoreAgentRow; balance: CoreBalance }> {
  const db = env.DB;
  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO core_agents (id, organization_id, label, status, price_pln_gross, minutes_package, landline_minutes_package, mobile_minutes_package, payment_status, activation, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, key.organizationId, input.label?.slice(0, 120) ?? '', CORE_AGENT_PRICE_PLN_GROSS, CORE_AGENT_MINUTES_PACKAGE, CORE_AGENT_LANDLINE_MINUTES, CORE_AGENT_MOBILE_MINUTES, via.paymentStatus, via.activation, now, now)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'core.agent_purchased',
    entityType: 'core_agent',
    entityId: id,
    metadata: {
      price_pln_gross: CORE_AGENT_PRICE_PLN_GROSS,
      landline_minutes_package: CORE_AGENT_LANDLINE_MINUTES,
      mobile_minutes_package: CORE_AGENT_MOBILE_MINUTES,
      payment_status: via.paymentStatus,
      activation: via.activation,
      ...(via.ref ? { payment_ref: via.ref } : {}),
    },
  });
  const agent = await db.prepare('SELECT * FROM core_agents WHERE id = ?').bind(id).first<CoreAgentRow>();
  return { agent: agent!, balance: await getCoreBalance(db, key.organizationId) };
}

/** Buy the add-on minute pack: 49 PLN gross for at most 300
 * minutes (200 mobile + 100 landline sub-pools), consumed after
 * the agent pools. Same honesty as agents: payment_unconfigured,
 * manual activation, the record says so. */
export async function buyMinutePack(
  env: Env,
  key: ApiKeyContext,
  via: PurchaseProvenance = MANUAL_PROVENANCE,
): Promise<{ pack: CoreMinutePackRow; balance: CoreBalance }> {
  const db = env.DB;
  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO core_minute_packs (id, organization_id, mobile_minutes, landline_minutes, price_pln_gross, payment_status, activation, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(id, key.organizationId, CORE_PACK_MOBILE_MINUTES, CORE_PACK_LANDLINE_MINUTES, CORE_PACK_PRICE_PLN_GROSS, via.paymentStatus, via.activation, now, now)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'core.minute_pack_purchased',
    entityType: 'core_minute_pack',
    entityId: id,
    metadata: {
      price_pln_gross: CORE_PACK_PRICE_PLN_GROSS,
      mobile_minutes: CORE_PACK_MOBILE_MINUTES,
      landline_minutes: CORE_PACK_LANDLINE_MINUTES,
      payment_status: via.paymentStatus,
      activation: via.activation,
      ...(via.ref ? { payment_ref: via.ref } : {}),
    },
  });
  const pack = await db.prepare('SELECT * FROM core_minute_packs WHERE id = ?').bind(id).first<CoreMinutePackRow>();
  return { pack: pack!, balance: await getCoreBalance(db, key.organizationId) };
}

/** Owner decision 2026-12-16: do the minute pools gate this
 * session mode? Only VOICE draws from the pools (in-app voice and
 * PSTN telephony alike); TEXT chat is outside the pools entirely —
 * it is the ecosystem's control panel and is never gated or
 * charged. Every gate/charge site goes through this predicate. */
export function minutesGateApplies(mode: string): boolean {
  return mode === 'voice';
}

/** The status surface's name for the gate, so apps and the PWA can
 * show that text chat does not depend on the pools. */
export const CORE_MINUTES_GATE = { text: 'not_required', voice: 'required', telephony: 'required' } as const;

/** The per-call-type gate: a session/turn of `callType` needs a
 * positive remaining balance IN THAT TYPE's pools (agent first,
 * then pack). Exhaustion is a hard 402 naming the pool and both
 * buy-more offers. VOICE ONLY — call sites gate on
 * minutesGateApplies() (or use requireTurnMinutes). */
export async function requireMinutes(db: D1Database, organizationId: string, callType: CoreCallType = 'landline'): Promise<CoreBalance> {
  const balance = await getCoreBalance(db, organizationId);
  const poolBalance = balance.pools[callType];
  if (poolBalance.remaining <= 0) {
    // CF-23: an active TEST plan is the other way in — the test
    // carries no minute pools; its hard cap is the daily query
    // limit enforced per turn (src/testplan.ts). Its sessions
    // settle as overage against the empty pools, exactly like a
    // session that outran its balance.
    if (await getActiveTestPlan(db, organizationId)) return balance;
    const label = callType === 'mobile' ? 'komórkowych' : 'stacjonarnych';
    throw new HttpError(
      402,
      'minutes_exhausted',
      `CORE ${callType} minutes exhausted for this account (${poolBalance.used_total}/${poolBalance.limit_total} used in the ${callType} pools). Buy another CORE agent (+${CORE_AGENT_PRICE_PLN_GROSS} PLN gross/month, +${CORE_AGENT_LANDLINE_MINUTES} landline +${CORE_AGENT_MOBILE_MINUTES} mobile minutes) via POST /v1/core/agents, or the add-on pack (+${CORE_PACK_PRICE_PLN_GROSS} PLN gross, +${CORE_PACK_MOBILE_MINUTES} mobile +${CORE_PACK_LANDLINE_MINUTES} landline minutes) via POST /v1/core/minute-packs — payment is payment_unconfigured, activation is manual. (Minuty ${label} wyczerpane.)`,
    );
  }
  return balance;
}

/** The before-a-turn balance seam for BOTH turn paths (DO and D1
 * fallback): voice turns pass through the per-call-type gate
 * (requireMinutes, hard 402 on exhaustion); text turns are never
 * gated (owner decision 2026-12-16) — the balance is still read,
 * because turn responses and the context pack report it. */
export async function requireTurnMinutes(
  db: D1Database,
  organizationId: string,
  mode: string,
  callType: CoreCallType,
): Promise<CoreBalance> {
  if (!minutesGateApplies(mode)) return getCoreBalance(db, organizationId);
  return requireMinutes(db, organizationId, callType);
}

// ------------------------------------------------------------ sessions
export interface CoreSessionRow {
  id: string;
  organization_id: string;
  application_id: string;
  api_key_id: string;
  mode: string;
  /** CF-12: which minute pools this session draws from. */
  call_type: CoreCallType;
  status: string;
  generation: number;
  barge_generation: number;
  started_at: string;
  ended_at: string | null;
  charged_minutes: number | null;
  summary_status: string;
  created_at: string;
  updated_at: string;
}

export interface CoreTurnRow {
  id: string;
  session_id: string;
  organization_id: string;
  generation: number;
  role: string;
  content: string;
  provider: string | null;
  model: string | null;
  attempts_json: string | null;
  filler_phrase: string | null;
  /** 0.72.0: metadane załączników tury (migracja 0054) — JSON
   * listy AttachmentMeta albo null dla tur bez załączników
   * i dla wierszy sprzed migracji. */
  attachments_json: string | null;
  created_at: string;
}

export async function createCoreSession(
  db: D1Database,
  input: { organizationId: string; applicationId: string; apiKeyId: string; mode: 'voice' | 'text'; callType?: CoreCallType; id?: string },
): Promise<CoreSessionRow> {
  const id = input.id ?? newId();
  const now = nowIso();
  const callType = input.callType ?? resolveCallType(input.mode);
  await db
    .prepare(
      `INSERT INTO core_sessions (id, organization_id, application_id, api_key_id, mode, call_type, status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    )
    .bind(id, input.organizationId, input.applicationId, input.apiKeyId, input.mode, callType, now, now, now)
    .run();
  const row = await db.prepare('SELECT * FROM core_sessions WHERE id = ?').bind(id).first<CoreSessionRow>();
  return row!;
}

export async function loadCoreSession(db: D1Database, organizationId: string, sessionId: string): Promise<CoreSessionRow> {
  const row = await db
    .prepare('SELECT * FROM core_sessions WHERE organization_id = ? AND id = ?')
    .bind(organizationId, sessionId)
    .first<CoreSessionRow>();
  if (!row) throw new HttpError(404, 'not_found', 'CORE session not found');
  return row;
}

export async function listCoreTurns(db: D1Database, sessionId: string): Promise<CoreTurnRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM core_turns WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
    .bind(sessionId)
    .all<CoreTurnRow>();
  return results;
}

export async function appendCoreTurn(
  db: D1Database,
  input: {
    sessionId: string;
    organizationId: string;
    generation: number;
    role: 'user' | 'assistant' | 'tool';
    content: string;
    provider?: string | null;
    model?: string | null;
    attempts?: unknown;
    fillerPhrase?: string | null;
    /** 0.72.0: metadane załączników (src/attachments.ts) —
     * zapisywane jako attachments_json (migracja 0054). */
    attachments?: AttachmentMeta[] | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO core_turns (id, session_id, organization_id, generation, role, content, provider, model, attempts_json, filler_phrase, attachments_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId(),
      input.sessionId,
      input.organizationId,
      input.generation,
      input.role,
      input.content,
      input.provider ?? null,
      input.model ?? null,
      input.attempts ? JSON.stringify(input.attempts) : null,
      input.fillerPhrase ?? null,
      input.attachments ? JSON.stringify(input.attachments) : null,
      nowIso(),
    )
    .run();
}

/** 0.72.0: bezpieczny odczyt metadanych załączników z wiersza
 * tury — uszkodzony JSON degraduje do pustej listy, nigdy do
 * błędu odczytu sesji. */
export function safeParseAttachments(json: string | null): AttachmentMeta[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as AttachmentMeta[]) : [];
  } catch {
    return [];
  }
}

export function sessionDto(s: CoreSessionRow, turns?: CoreTurnRow[]): Record<string, unknown> {
  return {
    id: s.id,
    mode: s.mode,
    call_type: s.call_type ?? 'landline',
    status: s.status,
    generation: s.generation,
    started_at: s.started_at,
    ended_at: s.ended_at,
    charged_minutes: s.charged_minutes,
    summary_status: s.summary_status,
    ...(turns
      ? {
          turns: turns.map((t) => ({
            generation: t.generation,
            role: t.role,
            content: t.content,
            provider: t.provider,
            model: t.model,
            filler_phrase: t.filler_phrase,
            created_at: t.created_at,
            // 0.72.0: załączniki tury widoczne w rozmowie —
            // metadane z attachments_json (bez treści ponad to,
            // co niesie sama treść tury).
            ...(t.attachments_json
              ? { attachments: safeParseAttachments(t.attachments_json) }
              : {}),
          })),
        }
      : {}),
  };
}

// ------------------------------------------------------------ integrations
export interface CoreIntegrationRow {
  id: string;
  organization_id: string;
  application_id: string | null;
  app_key: string;
  tool_name: string;
  description: string;
  parameters_json: string;
  endpoint_url: string;
  method: string;
  auth_secret_name: string | null;
  filler_phrase: string | null;
  async_queue_after: number;
  /** CF-9 / CORE PWA master prompt: calls to this integration park
   * in pending_approvals until a human resolves them. */
  requires_approval: number;
  /** CF-12: the preset this integration was activated from
   * (null for hand-registered integrations) and its config
   * (ICS format marker / CRM field mapping). */
  preset_key: string | null;
  config_json: string;
  timeout_ms: number;
  status: string;
  created_at: string;
  updated_at: string;
}

export function integrationDto(r: CoreIntegrationRow): Record<string, unknown> {
  return {
    id: r.id,
    app_key: r.app_key,
    tool_name: r.tool_name,
    description: r.description,
    parameters: JSON.parse(r.parameters_json) as unknown,
    endpoint_url: r.endpoint_url,
    method: r.method,
    // Only the NAME of the Worker secret is ever exposed — the
    // value exists solely inside the egress gateway at call time.
    auth_secret_name: r.auth_secret_name,
    filler_phrase: r.filler_phrase,
    async_queue_after: r.async_queue_after === 1,
    requires_approval: r.requires_approval === 1,
    preset_key: r.preset_key ?? null,
    config: (() => { try { return JSON.parse(r.config_json ?? '{}') as Record<string, unknown>; } catch { return {}; } })(),
    timeout_ms: r.timeout_ms,
    status: r.status,
    created_at: r.created_at,
  };
}

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

export async function createIntegration(
  env: Env,
  key: ApiKeyContext,
  app: BrainApplicationRow,
  body: Record<string, unknown>,
): Promise<CoreIntegrationRow> {
  const db = env.DB;
  const toolName = String(body['tool_name'] ?? '');
  if (!TOOL_NAME_RE.test(toolName)) {
    throw new HttpError(400, 'invalid_integration', 'tool_name must match [a-z][a-z0-9_]{1,63}');
  }
  const appKey = body['app_key'] === undefined ? '*' : String(body['app_key']);
  if (appKey !== '*' && appKey !== app.id && appKey !== app.name) {
    throw new HttpError(400, 'invalid_integration', "app_key must be '*' or the calling application's own id/name — an application registers tools for itself or for all, never for another application");
  }
  const endpointUrl = String(body['endpoint_url'] ?? '');
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new HttpError(400, 'invalid_integration', 'endpoint_url must be a valid URL');
  }
  if (parsed.protocol !== 'https:' && !(env.ALLOW_PRIVATE_TARGETS === 'true' && parsed.protocol === 'http:')) {
    throw new HttpError(400, 'invalid_integration', 'endpoint_url must be https (http is accepted only in the local-test mode)');
  }
  const method = String(body['method'] ?? 'POST').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new HttpError(400, 'invalid_integration', 'method must be one of GET, POST, PUT, PATCH, DELETE');
  }
  const authSecretName = body['auth_secret_name'] === undefined || body['auth_secret_name'] === null ? null : String(body['auth_secret_name']);
  if (authSecretName !== null && !SECRET_NAME_RE.test(authSecretName)) {
    throw new HttpError(400, 'invalid_integration', 'auth_secret_name must be a Worker secret NAME (uppercase, e.g. CRM_API_TOKEN) — secret values are never stored in the registry');
  }
  if (body['auth_headers'] !== undefined || body['headers'] !== undefined) {
    throw new HttpError(400, 'invalid_integration', 'raw auth headers are not accepted: register auth_secret_name (the NAME of a Worker secret) instead — values never enter D1');
  }
  const parameters = (body['parameters'] ?? { type: 'object', properties: {} }) as Record<string, unknown>;
  if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) {
    throw new HttpError(400, 'invalid_integration', 'parameters must be a JSON Schema object');
  }
  const timeoutMs = Math.min(30_000, Math.max(250, Math.floor(Number(body['timeout_ms'] ?? 10_000)) || 10_000));
  const id = newId();
  const now = nowIso();
  try {
    await db
      .prepare(
        `INSERT INTO core_integrations (id, organization_id, application_id, app_key, tool_name, description, parameters_json,
           endpoint_url, method, auth_secret_name, filler_phrase, async_queue_after, requires_approval, timeout_ms, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .bind(
        id,
        key.organizationId,
        app.id,
        appKey,
        toolName,
        String(body['description'] ?? '').slice(0, 500),
        JSON.stringify(parameters),
        endpointUrl,
        method,
        authSecretName,
        typeof body['filler_phrase'] === 'string' ? body['filler_phrase'].slice(0, 200) : null,
        body['async_queue_after'] === true ? 1 : 0,
        body['requires_approval'] === true ? 1 : 0,
        timeoutMs,
        now,
        now,
      )
      .run();
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) {
      throw new HttpError(409, 'integration_exists', `tool '${toolName}' is already registered for app_key '${appKey}' in this organization`);
    }
    throw e;
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'core.integration_created',
    entityType: 'core_integration',
    entityId: id,
    metadata: { tool_name: toolName, app_key: appKey, method, endpoint_host: parsed.host, auth_secret_name: authSecretName },
  });
  const row = await db.prepare('SELECT * FROM core_integrations WHERE id = ?').bind(id).first<CoreIntegrationRow>();
  return row!;
}

export async function loadIntegration(db: D1Database, organizationId: string, id: string): Promise<CoreIntegrationRow> {
  const row = await db
    .prepare('SELECT * FROM core_integrations WHERE organization_id = ? AND id = ?')
    .bind(organizationId, id)
    .first<CoreIntegrationRow>();
  if (!row) throw new HttpError(404, 'not_found', 'Integration not found');
  return row;
}

export async function findIntegrationForApp(
  db: D1Database,
  organizationId: string,
  applicationId: string,
  toolName: string,
): Promise<CoreIntegrationRow | null> {
  const { results } = await db
    .prepare("SELECT * FROM core_integrations WHERE organization_id = ? AND tool_name = ? AND status = 'active'")
    .bind(organizationId, toolName)
    .all<CoreIntegrationRow>();
  // A tool registered for this application wins over the '*' one.
  return results.find((r) => r.application_id === applicationId) ?? results.find((r) => r.app_key === '*') ?? results.find((r) => r.application_id === null) ?? null;
}

// ------------------------------------------------------------ JSON Schema validation (subset)
/**
 * A small, deterministic JSON Schema validator for integration
 * parameters — the subset integration schemas realistically use:
 * type (object/string/number/integer/boolean/array), required,
 * properties, additionalProperties:false, items, enum, min/max,
 * minLength/maxLength, nested objects/arrays. Validation runs
 * BEFORE any network call: an invalid payload is a 400 and the
 * endpoint is never contacted (proved in the CF-11 tests by the
 * fixture's call counter).
 */
export function validateAgainstSchema(schema: unknown, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (typeof schema !== 'object' || schema === null) return errors;
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s['enum'])) {
    if (!s['enum'].some((e) => JSON.stringify(e) === JSON.stringify(value))) {
      errors.push(`${path}: value is not one of the allowed enum values`);
    }
  }
  const type = typeof s['type'] === 'string' ? (s['type'] as string) : undefined;
  if (type) {
    const ok =
      type === 'object'
        ? typeof value === 'object' && value !== null && !Array.isArray(value)
        : type === 'array'
          ? Array.isArray(value)
          : type === 'string'
            ? typeof value === 'string'
            : type === 'number'
              ? typeof value === 'number' && Number.isFinite(value)
              : type === 'integer'
                ? typeof value === 'number' && Number.isInteger(value)
                : type === 'boolean'
                  ? typeof value === 'boolean'
                  : true;
    if (!ok) {
      errors.push(`${path}: expected type ${type}`);
      return errors;
    }
  }
  if (typeof value === 'string') {
    if (typeof s['minLength'] === 'number' && value.length < s['minLength']) errors.push(`${path}: shorter than minLength ${s['minLength']}`);
    if (typeof s['maxLength'] === 'number' && value.length > s['maxLength']) errors.push(`${path}: longer than maxLength ${s['maxLength']}`);
  }
  if (typeof value === 'number') {
    if (typeof s['minimum'] === 'number' && value < s['minimum']) errors.push(`${path}: below minimum ${s['minimum']}`);
    if (typeof s['maximum'] === 'number' && value > s['maximum']) errors.push(`${path}: above maximum ${s['maximum']}`);
  }
  if (Array.isArray(value) && s['items'] !== undefined) {
    value.forEach((item, i) => errors.push(...validateAgainstSchema(s['items'], item, `${path}[${i}]`)));
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (s['properties'] ?? {}) as Record<string, unknown>;
    if (Array.isArray(s['required'])) {
      for (const req of s['required']) {
        if (typeof req === 'string' && !(req in obj)) errors.push(`${path}: missing required property '${req}'`);
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (props[k] !== undefined) {
        errors.push(...validateAgainstSchema(props[k], v, `${path}.${k}`));
      } else if (s['additionalProperties'] === false) {
        errors.push(`${path}: additional property '${k}' is not allowed`);
      }
    }
  }
  return errors;
}

// ------------------------------------------------------------ integration executor
export interface CoreToolCallRow {
  id: string;
  organization_id: string;
  application_id: string | null;
  integration_id: string;
  session_id: string | null;
  tool_name: string;
  params_json: string;
  status: string;
  http_status: number | null;
  response_excerpt: string | null;
  error_code: string | null;
  latency_ms: number | null;
  created_at: string;
  updated_at: string;
}

export function toolCallDto(r: CoreToolCallRow): Record<string, unknown> {
  return {
    id: r.id,
    tool_name: r.tool_name,
    integration_id: r.integration_id,
    session_id: r.session_id,
    params: JSON.parse(r.params_json) as unknown,
    status: r.status,
    http_status: r.http_status,
    response_excerpt: r.response_excerpt,
    error_code: r.error_code,
    latency_ms: r.latency_ms,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

async function settleToolCall(
  db: D1Database,
  id: string,
  fields: { status: string; httpStatus?: number | null; responseExcerpt?: string | null; errorCode?: string | null; latencyMs?: number | null },
): Promise<void> {
  await db
    .prepare('UPDATE core_tool_calls SET status = ?, http_status = ?, response_excerpt = ?, error_code = ?, latency_ms = ?, updated_at = ? WHERE id = ?')
    .bind(fields.status, fields.httpStatus ?? null, fields.responseExcerpt ?? null, fields.errorCode ?? null, fields.latencyMs ?? null, nowIso(), id)
    .run();
}

/** Execute one tool call NOW (the synchronous path): schema
 * validation first (no call on failure), then the egress gateway's
 * callIntegration — the only network exit — then settlement on the
 * tool_calls row with status, latency and a capped response
 * excerpt. */
export async function executeToolCallNow(
  env: Env,
  input: { organizationId: string; applicationId?: string | null; toolCallId: string; actorId: string },
): Promise<CoreToolCallRow> {
  const db = env.DB;
  const call = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(input.toolCallId).first<CoreToolCallRow>();
  if (!call) throw new HttpError(404, 'not_found', 'Tool call not found');
  const integration = await loadIntegration(db, input.organizationId, call.integration_id);
  const params = JSON.parse(call.params_json) as Record<string, unknown>;
  const schemaErrors = validateAgainstSchema(JSON.parse(integration.parameters_json) as unknown, params);
  if (schemaErrors.length > 0) {
    await settleToolCall(db, call.id, { status: 'blocked', errorCode: 'schema_validation_failed' });
    throw new HttpError(400, 'invalid_tool_params', `parameters failed schema validation: ${schemaErrors.join('; ')}`);
  }
  // CF-12 preset wire behaviour, driven by the preset's config
  // (data, not code paths per preset): the CRM preset renames the
  // parameter keys per config.mapping before the call (the stored
  // row keeps the original parameters); the calendar preset parses
  // the fetched ICS feed into structured events after the call.
  const integrationConfig = (() => { try { return JSON.parse(integration.config_json ?? '{}') as Record<string, unknown>; } catch { return {}; } })();
  const wireParams = integration.preset_key === 'crm_generic' ? applyFieldMapping(params, integrationConfig['mapping']) : params;
  await db.prepare("UPDATE core_tool_calls SET status = 'running', updated_at = ? WHERE id = ?").bind(nowIso(), call.id).run();
  try {
    const result = await callIntegration(
      env,
      {
        organizationId: input.organizationId,
        actorType: 'api_key',
        actorId: input.actorId,
        applicationId: input.applicationId ?? null,
        ...(call.session_id ? { stepId: call.session_id } : {}),
        purpose: 'core_integration_call',
      },
      { integrationId: integration.id, organizationId: input.organizationId, params: wireParams },
    );
    let responseExcerpt = result.text.slice(0, 2000);
    if (integration.preset_key === 'calendar_ics' && result.httpStatus >= 200 && result.httpStatus < 300) {
      const events = parseIcsEvents(result.text);
      responseExcerpt = JSON.stringify({ format: 'ics', events }).slice(0, 2000);
    }
    // DOWODY presets (migration 0035): the ledger excerpt is
    // shaped into the evidence form (citations first) that
    // src/evidence.ts assembles into evidence packages — the
    // raw provider JSON is not stored.
    if (integration.preset_key === 'evidence_tavily' && result.httpStatus >= 200 && result.httpStatus < 300) {
      const shaped = shapeTavilySearchResult(result.text);
      if (shaped) responseExcerpt = shaped.slice(0, 2000);
    }
    if (integration.preset_key === 'evidence_firecrawl' && result.httpStatus >= 200 && result.httpStatus < 300) {
      const shaped = shapeFirecrawlScrapeResult(result.text);
      if (shaped) responseExcerpt = shaped.slice(0, 2000);
    }
    await settleToolCall(db, call.id, {
      status: result.httpStatus >= 200 && result.httpStatus < 300 ? 'completed' : 'failed',
      httpStatus: result.httpStatus,
      responseExcerpt,
      errorCode: result.httpStatus >= 200 && result.httpStatus < 300 ? null : 'http_error',
      latencyMs: result.latencyMs,
    });
  } catch (e) {
    const code = e instanceof ProviderError ? e.code : 'network_error';
    await settleToolCall(db, call.id, { status: code === 'timeout' ? 'timeout' : 'failed', errorCode: code });
    if (e instanceof ProviderError && (code === 'egress_destination_denied' || code === 'unconfigured')) {
      throw new HttpError(409, code, e.message);
    }
    if (e instanceof ProviderError && code === 'timeout') {
      const settled = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(call.id).first<CoreToolCallRow>();
      return settled!;
    }
    throw e;
  }
  const settled = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(call.id).first<CoreToolCallRow>();
  return settled!;
}

/** Create a tool call and run it per the integration's mode:
 * async_queue_after -> the row is queued and a core-events message
 * (or the outbox fallback) carries it; otherwise it executes
 * synchronously. Returns the row and the integration's filler
 * phrase — the phrase the assistant says/shows while the tool runs
 * (owner's CORE master prompt §1). */
export async function invokeIntegration(
  env: Env,
  input: {
    organizationId: string;
    applicationId: string;
    actorId: string;
    integration: CoreIntegrationRow;
    params: Record<string, unknown>;
    sessionId?: string | null;
  },
): Promise<{ toolCall: CoreToolCallRow; mode: 'sync' | 'queued' | 'approval'; fillerPhrase: string | null }> {
  const db = env.DB;
  // CF-12: an 'unconfigured' integration (a preset activated
  // without its required data) can never be invoked — it exists to
  // be completed, not to be called. ('disabled' rows were already
  // unreachable through findIntegrationForApp; the gateway refuses
  // them too.)
  if (input.integration.status === 'unconfigured') {
    throw new HttpError(409, 'integration_unconfigured', `Integration '${input.integration.tool_name}' is unconfigured (a preset activated without its required data) — complete its configuration before calling it`);
  }
  if (input.integration.status !== 'active') {
    throw new HttpError(409, 'integration_disabled', `Integration '${input.integration.tool_name}' is disabled`);
  }
  // Validate BEFORE creating anything executable: a schema failure
  // is a 400 and no row ever reaches the executor or the queue.
  const schemaErrors = validateAgainstSchema(JSON.parse(input.integration.parameters_json) as unknown, input.params);
  if (schemaErrors.length > 0) {
    throw new HttpError(400, 'invalid_tool_params', `parameters failed schema validation: ${schemaErrors.join('; ')}`);
  }
  const id = newId();
  const now = nowIso();
  const queued = input.integration.async_queue_after === 1;
  // CF-9 confirmation gate: an integration registered with
  // requires_approval parks the call in 'awaiting_approval' and a
  // pending_approvals row is created — NOTHING is executed (and
  // nothing is queued) until a human resolves it through
  // src/approvals.ts. The row insert lives here (not in
  // approvals.ts) to keep the module graph acyclic: approvals.ts
  // imports the executor from this module.
  const gated = input.integration.requires_approval === 1;
  await db
    .prepare(
      `INSERT INTO core_tool_calls (id, organization_id, application_id, integration_id, session_id, tool_name, params_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, input.organizationId, input.applicationId, input.integration.id, input.sessionId ?? null, input.integration.tool_name, JSON.stringify(input.params), gated ? 'awaiting_approval' : queued ? 'queued' : 'pending', now, now)
    .run();
  if (gated) {
    await db
      .prepare(
        `INSERT INTO pending_approvals (id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, created_at, updated_at)
         VALUES (?, ?, 'integration_call', ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .bind(
        newId(),
        input.organizationId,
        `Wywołanie integracji ${input.integration.tool_name} wymaga potwierdzenia`,
        JSON.stringify({
          tool_name: input.integration.tool_name,
          endpoint_host: (() => { try { return new URL(input.integration.endpoint_url).host; } catch { return 'unknown'; } })(),
          method: input.integration.method,
          params: input.params,
          session_id: input.sessionId ?? null,
        }),
        input.integration.id,
        id,
        now,
        now,
      )
      .run();
    await appendAudit(db, {
      organizationId: input.organizationId,
      actorType: 'api_key',
      action: 'core.approval_requested',
      entityType: 'core_tool_call',
      entityId: id,
      metadata: { tool_name: input.integration.tool_name, integration_id: input.integration.id },
    }).catch(() => undefined);
    const row = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(id).first<CoreToolCallRow>();
    return { toolCall: row!, mode: 'approval', fillerPhrase: input.integration.filler_phrase };
  }
  if (queued) {
    await emitCoreEvent(env, {
      kind: 'integration_call',
      organization_id: input.organizationId,
      tool_call_id: id,
    });
    const row = await db.prepare('SELECT * FROM core_tool_calls WHERE id = ?').bind(id).first<CoreToolCallRow>();
    return { toolCall: row!, mode: 'queued', fillerPhrase: input.integration.filler_phrase };
  }
  const settled = await executeToolCallNow(env, {
    organizationId: input.organizationId,
    applicationId: input.applicationId,
    toolCallId: id,
    actorId: input.actorId,
  });
  return { toolCall: settled, mode: 'sync', fillerPhrase: input.integration.filler_phrase };
}

// ------------------------------------------------------------ CF-12: model-driven function calling
/** The internal, read-only tool every organization gets: the
 * account's own CORE status (agents, pools, packs). It reads D1
 * only — no egress, no side effects — which is what "safe
 * internal tools" means here. */
export const CORE_INTERNAL_TOOL_STATUS = 'core_account_status';

/** The tool definitions offered to the model in a turn: the
 * organization's ACTIVE integrations visible to this application
 * (its own + '*'), plus the internal status tool. Unconfigured or
 * disabled integrations are never offered — the model cannot ask
 * for what cannot run. */
/** 0.71.0: narzędzia administracyjne panelu (zużycie API
 * i dzisiejszy obraz ekosystemu). Jedno źródło danych z panelem
 * admina: src/api-usage.ts. Oferta istnieje WYŁĄCZNIE dla sesji
 * z odblokowanym panelem admina (hasAdminAccess: klucz ze scope
 * admin ALBO sesja ownera po step-upie) — dla zwykłych kont
 * narzędzia nie ma w ofercie, a handler w executeCoreToolCall
 * i tak odmawia bez tego samego warunku (obrona w głąb). */
export const CORE_ADMIN_API_USAGE_TOOL = 'core_admin_api_usage';
export const CORE_ADMIN_TODAY_TOOL = 'core_admin_today';
export const ADMIN_TOOL_NAMES = [CORE_ADMIN_API_USAGE_TOOL, CORE_ADMIN_TODAY_TOOL] as const;

export async function buildCoreTools(db: D1Database, organizationId: string, applicationId: string, adminEmail?: string, adminSession?: { isAdmin: boolean }): Promise<ChatToolDef[]> {
  const { results } = await db
    .prepare("SELECT * FROM core_integrations WHERE organization_id = ? AND status = 'active' ORDER BY tool_name ASC")
    .bind(organizationId)
    .all<CoreIntegrationRow>();
  const tools: ChatToolDef[] = [];
  const seen = new Set<string>();
  for (const row of results) {
    const visible = row.application_id === applicationId || row.app_key === '*' || row.application_id === null;
    if (!visible || seen.has(row.tool_name)) continue;
    seen.add(row.tool_name);
    tools.push({
      name: row.tool_name,
      description: row.description || `Integration ${row.tool_name}`,
      parameters: JSON.parse(row.parameters_json) as Record<string, unknown>,
    });
  }
  // E1 (rejestr narzędzi): integracje organizacji lądują jako
  // wpisy rejestru, a narzędzia dodane WYŁĄCZNIE wpisem rejestru
  // (handler_kind 'registry') są oferowane modelowi dokładnie tak
  // samo jak integracje — to jest dowód, że nowe narzędzie nie
  // wymaga przebudowy mózgu. Awaria rejestru nie wywraca czatu:
  // oferty wracają do stanu sprzed E1 (integracje + status).
  try {
    await syncIntegrationTools(db, organizationId);
    const registryTools = await listTools(db, organizationId);
    for (const regTool of registryTools) {
      if (regTool.handler_kind !== 'registry' || seen.has(regTool.name)) continue;
      seen.add(regTool.name);
      tools.push({
        name: regTool.name,
        description: regTool.description || `Registry tool ${regTool.name}`,
        parameters: JSON.parse(regTool.input_schema_json) as Record<string, unknown>,
      });
    }
  } catch (e) {
    console.error('tool registry offer sync failed:', e instanceof Error ? e.message : String(e));
  }
  // CF-34: narzędzia płaszczyzny deployu Cloudflare (tryb
  // „CORE decyduje — Muse wykonuje") są narzędziami
  // WEWNĘTRZNYMI rejestru, ale — inaczej niż status konta —
  // niosą skutki w świecie (parkowanie deployu za bramką
  // akceptacji), więc model dostaje je BEZ znacznika internal:
  // tura, która ich używa, nie jest klasą lekką. Płaszczyzna
  // jest narzędziem OPERATORA ekosystemu: ofertę dostaje
  // wyłącznie organizacja z kontem ekosystemu o roli 'owner'
  // (isDeployPlaneOwner) — pozostałe organizacje zachowują
  // ofertę sprzed CF-34 (sam status wewnętrzny), więc reguły
  // klasy lekkiej są dla nich nietknięte, a handlery deployu
  // i tak odmawiają im wykonania (owner_only). Definicje
  // pochodzą wprost z BUILTIN_TOOL_DEFINITIONS, żeby oferta
  // dla modelu i kontrakt rejestru były jednym źródłem.
  if (await isDeployPlaneOwner(db, organizationId, adminEmail)) {
    for (const def of BUILTIN_TOOL_DEFINITIONS) {
      if (def.name !== CLOUDFLARE_WORKERS_LIST_TOOL && def.name !== CLOUDFLARE_WORKER_DEPLOY_TOOL) continue;
      if (seen.has(def.name)) continue;
      seen.add(def.name);
      tools.push({ name: def.name, description: def.description, parameters: def.inputSchema });
    }
  }
  // CF-35: narzędzia bazy numerów AXUI (model WhatsApp) — ofertę
  // dostaje każda organizacja, za którą stoi konto ekosystemu
  // (narzędzia działają na koncie właściciela tej rozmowy:
  // „zadzwoń do mnie", „zadzwoń do #ID / na numer", status
  // własnego numeru). Organizacje bez konta ekosystemu zachowują
  // ofertę sprzed CF-35, a handlery i tak odmawiają im wykonania.
  if (await loadAccountByOrganization(db, organizationId).catch(() => null)) {
    for (const def of BUILTIN_TOOL_DEFINITIONS) {
      if (!(PHONE_TOOL_NAMES as readonly string[]).includes(def.name)) continue;
      if (seen.has(def.name)) continue;
      seen.add(def.name);
      tools.push({ name: def.name, description: def.description, parameters: def.inputSchema });
    }
  }
  // 0.71.0: narzędzia administracyjne — tylko sesja
  // z odblokowanym panelem admina (patrz ADMIN_TOOL_NAMES).
  if (adminSession?.isAdmin) {
    for (const def of BUILTIN_TOOL_DEFINITIONS) {
      if (!(ADMIN_TOOL_NAMES as readonly string[]).includes(def.name)) continue;
      if (seen.has(def.name)) continue;
      seen.add(def.name);
      tools.push({ name: def.name, description: def.description, parameters: def.inputSchema });
    }
  }
  tools.push({
    name: CORE_INTERNAL_TOOL_STATUS,
    description: 'Read-only: the CORE account status for this organization (active agents, minute pools per call type, add-on packs). No parameters.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    // EKONOMIA TOKENÓW — naprawa klasy lekkiej (audyt 2026-12-22,
    // L2): this tool is INTERNAL (read-only, D1-only, no egress,
    // no side effects). Marking it is what lets a session turn
    // with no real integrations classify LIGHT — before the mark,
    // this always-present tool made every session turn "have
    // tools" and the light class never fired (see
    // hasMainClassTools in src/token-economy.ts).
    internal: true,
  });
  return tools;
}

/** Execute ONE model-requested tool call. This is the gated path
 * the router's loop calls: schema validation happens inside
 * invokeIntegration BEFORE any row or network call exists (bad
 * parameters come back as model-facing content with status
 * 'invalid_params' — the endpoint is never contacted), the
 * requires_approval gate parks the call in pending_approvals
 * (status 'awaiting_approval', nothing executed), and execution
 * itself is the existing egress executor. Every outcome is also
 * audit-appended by the underlying paths. */
export async function executeCoreToolCall(
  env: Env,
  input: {
    organizationId: string;
    applicationId: string;
    actorId: string;
    sessionId: string;
    call: ChatToolCall;
    /** E1: scope'y kontekstu wywołującego (klucz API tury).
     * Brak = ścieżka sesji po autoryzacji trasy (DO/D1) — rejestr
     * traktuje ją jako niosącą wyłącznie 'core:write'
     * (patrz dispatchToolCall w src/tool-registry.ts). */
    scopes?: string[];
    /** 0.71.0: czy wywołująca sesja ma odblokowany panel
     * admina (hasAdminAccess). Bramka narzędzi administracyjnych
     * — handler odmawia bez niej, nawet gdyby narzędzie jakimś
     * cudem trafiło do oferty. */
    adminSession?: { isAdmin: boolean };
  },
): Promise<{ content: string; status: string; fillerPhrase: string | null }> {
  const db = env.DB;
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(input.call.arguments) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    return { content: `Tool '${input.call.name}': the model produced arguments that are not valid JSON; the tool was not executed.`, status: 'invalid_params', fillerPhrase: null };
  }
  // E1: KAŻDE wywołanie narzędzia czatu przechodzi bramkę
  // rejestru (scope → limit dobowy → pełny schemat wejścia →
  // handler), a każde odrzucenie z bramki jest logowane w
  // tool_rejections przed zwróceniem. Handlery poniżej to
  // DOKŁADNIE dotychczasowe ścieżki wykonania (status wewnętrzny
  // i executor integracji), więc zachowanie narzędzi sprzed E1
  // się nie zmienia — zmienia się tylko to, że przed wykonaniem
  // stoi rejestr.
  const registryTool: ToolRegistryRow | null = await resolveTool(db, input.organizationId, input.call.name).catch(() => null);
  if (!registryTool) {
    // Wpis rejestru nie istnieje (np. baza sprzed migracji 0040
    // albo integracja jeszcze niezsychronizowana): dawna ścieżka
    // bez zmian, żeby czat nigdy nie stracił narzędzia przez
    // rejestr. Synchronizacja w buildCoreTools domyka ten stan
    // przy następnej turze.
    if (input.call.name === CORE_INTERNAL_TOOL_STATUS) {
      const balance = await getCoreBalance(db, input.organizationId);
      return { content: JSON.stringify({ tool: CORE_INTERNAL_TOOL_STATUS, balance }), status: 'completed', fillerPhrase: null };
    }
    const integration = await findIntegrationForApp(db, input.organizationId, input.applicationId, input.call.name);
    if (!integration) {
      // SKOK 1 (rejestr braków, src/capability-gaps.ts): żądanie
      // narzędzia, którego system nie ma, NIE znika już bez
      // śladu — staje się propozycją nowej zdolności z kształtem
      // argumentów (nazwy kluczy + typy, zero wartości) i licznikiem
      // wystąpień. Wewnętrzne narzędzie statusu jest wyłączone:
      // jego brak wpisu to stan sprzed migracji, nie brak zdolności.
      if (input.call.name !== CORE_INTERNAL_TOOL_STATUS) {
        await recordCapabilityGap(db, {
          organizationId: input.organizationId,
          source: 'missing_tool',
          proposedName: input.call.name,
          shape: shapeFromArgs(args),
          actorId: input.actorId,
          sessionId: input.sessionId,
        }).catch(() => undefined);
      }
      return { content: `Tool '${input.call.name}' is not registered for this application in this organization; it was not executed.`, status: 'not_registered', fillerPhrase: null };
    }
    return invokeIntegrationAsToolResult(env, input, integration, args);
  }
  const dispatched = await dispatchToolCall(
    db,
    {
      organizationId: input.organizationId,
      toolName: input.call.name,
      args,
      ...(input.scopes ? { presentedScopes: input.scopes } : {}),
      actorId: input.actorId,
      sessionId: input.sessionId,
    },
    {
      internal: async (name, args) => {
        if (name === CORE_INTERNAL_TOOL_STATUS) {
          const balance = await getCoreBalance(db, input.organizationId);
          return { content: JSON.stringify({ tool: CORE_INTERNAL_TOOL_STATUS, balance }), status: 'completed' };
        }
        if (name === CLOUDFLARE_WORKERS_LIST_TOOL) {
          return getCloudflareDeployState(env, { organizationId: input.organizationId });
        }
        if (name === CLOUDFLARE_WORKER_DEPLOY_TOOL) {
          return requestCloudflareWorkerDeploy(env, {
            organizationId: input.organizationId,
            actorId: input.actorId,
            sessionId: input.sessionId,
            args,
          });
        }
        if (name === 'core_phone_status') {
          return toolPhoneStatus(env, { organizationId: input.organizationId });
        }
        if (name === 'core_call_me') {
          return toolCallMe(env, { organizationId: input.organizationId });
        }
        if (name === 'core_halo_call_me') {
          return toolHaloCallMe(env, { organizationId: input.organizationId });
        }
        if (name === 'core_transfer_to_halo') {
          return toolTransferToHalo(env, { organizationId: input.organizationId, args });
        }
        if (name === CORE_ADMIN_API_USAGE_TOOL || name === CORE_ADMIN_TODAY_TOOL) {
          if (!input.adminSession?.isAdmin) {
            return {
              content: JSON.stringify({
                tool: name,
                error: 'admin_required',
                message: 'To narzędzie działa tylko dla właściciela po odblokowaniu Panelu admina hasłem (step-up). Powiedz użytkownikowi, że dane zużycia API pokaże Panel admina po odblokowaniu — nie zgaduj żadnych liczb.',
              }),
              status: 'admin_required',
            };
          }
          if (name === CORE_ADMIN_TODAY_TOOL) {
            const overview = await adminOverview(db, env, input.organizationId);
            return {
              content: JSON.stringify({
                tool: CORE_ADMIN_TODAY_TOOL,
                generated_at: overview.generated_at,
                accounts: overview.accounts,
                calls: overview.calls,
                api: overview.api,
                deploy_packages_pending: overview.deploy_packages_pending,
              }),
              status: 'completed',
            };
          }
          const report = await apiUsageReport(db, env);
          const period = args['period'] === 'days7' || args['period'] === 'days30' ? args['period'] : 'today';
          const providerFilter = typeof args['provider'] === 'string' ? args['provider'].toLowerCase() : null;
          const modelFilter = typeof args['model'] === 'string' ? args['model'] : null;
          const providers = report.providers
            .filter((p) => !providerFilter || p.provider === providerFilter)
            .map((p) => ({
              provider: p.provider,
              calls: p.periods[period].calls,
              tokens_in: p.periods[period].tokens_in,
              percent_of_daily_limit_today: p.periods.today.percent_of_daily_limit,
              daily_limit_requests: p.daily_limit_requests,
              daily_limit_basis: p.daily_limit_basis,
              errors: p.errors[period],
              rate_limited: p.rate_limited[period],
              last_rate_limited_at: p.last_rate_limited_at,
              blocked_until: p.blocked_until,
              models_available: p.models_available,
              models: p.models
                .filter((m) => !modelFilter || m.model === modelFilter)
                .map((m) => ({
                  model: m.model,
                  calls: m.periods[period].calls,
                  tokens_in: m.periods[period].tokens_in,
                  tokens_out: m.periods[period].tokens_out,
                  errors: m.periods[period].errors,
                  rate_limited: m.periods[period].rate_limited,
                })),
            }));
          return {
            content: JSON.stringify({
              tool: CORE_ADMIN_API_USAGE_TOOL,
              period,
              models_since: report.models_since,
              totals: report.totals[period],
              providers,
              sms: report.sms,
              phones: report.phones,
            }),
            status: 'completed',
          };
        }
        return { content: `Tool '${name}' is an internal tool with no handler in this build; it was not executed.`, status: 'not_registered' };
      },
      integration: async (tool, handlerArgs) => {
        const integration =
          (tool.handler_ref ? await loadIntegration(db, input.organizationId, tool.handler_ref).catch(() => null) : null) ??
          (await findIntegrationForApp(db, input.organizationId, input.applicationId, tool.name));
        if (!integration) {
          // SKOK 1: wpis rejestru istnieje (np. preset globalny),
          // ale organizacja nie ma za nim żadnej integracji —
          // zdolność jest nazwana, lecz niedostarczona. Ten sam
          // rejestr braków, to samo źródło 'missing_tool'.
          await recordCapabilityGap(db, {
            organizationId: input.organizationId,
            source: 'missing_tool',
            proposedName: tool.name,
            shape: shapeFromArgs(handlerArgs),
            actorId: input.actorId,
            sessionId: input.sessionId,
          }).catch(() => undefined);
          return { content: `Tool '${tool.name}' is not registered for this application in this organization; it was not executed.`, status: 'not_registered', fillerPhrase: null };
        }
        return invokeIntegrationAsToolResult(env, input, integration, handlerArgs);
      },
    },
  );
  return { content: dispatched.content, status: dispatched.status, fillerPhrase: dispatched.fillerPhrase };
}

/** Dotychczasowe wykonanie integracji jako wynik narzędzia —
 * wyciągnięte bez zmiany zachowania z executeCoreToolCall sprzed
 * E1: bramka approval parkuje w pending_approvals, tryb queued
 * kolejkuje, sync zwraca fragment odpowiedzi; walidacja schematu
 * wewnątrz invokeIntegration nadal broni endpointu przed złymi
 * parametrami (rejestr waliduje wcześniej tą samą regułą). */
async function invokeIntegrationAsToolResult(
  env: Env,
  input: { organizationId: string; applicationId: string; actorId: string; sessionId: string },
  integration: CoreIntegrationRow,
  args: Record<string, unknown>,
): Promise<{ content: string; status: string; fillerPhrase: string | null }> {
  try {
    const invoked = await invokeIntegration(env, {
      organizationId: input.organizationId,
      applicationId: input.applicationId,
      actorId: input.actorId,
      integration,
      params: args,
      sessionId: input.sessionId,
    });
    if (invoked.mode === 'approval') {
      return {
        content: `Tool '${integration.tool_name}' requires human approval: the call is parked in pending_approvals (id ${invoked.toolCall.id}) and has NOT been executed. Tell the user it waits for their confirmation.`,
        status: 'awaiting_approval',
        fillerPhrase: invoked.fillerPhrase,
      };
    }
    if (invoked.mode === 'queued') {
      return {
        content: `Tool '${integration.tool_name}' was queued for asynchronous execution (tool call ${invoked.toolCall.id}); its result is not available yet.`,
        status: 'queued',
        fillerPhrase: invoked.fillerPhrase,
      };
    }
    const excerpt = (invoked.toolCall.response_excerpt ?? '').slice(0, 1500);
    return {
      content: `Tool '${integration.tool_name}' finished with status ${invoked.toolCall.status}${invoked.toolCall.http_status ? ` (HTTP ${invoked.toolCall.http_status})` : ''}. Result: ${excerpt}`,
      status: invoked.toolCall.status,
      fillerPhrase: invoked.fillerPhrase,
    };
  } catch (e) {
    if (e instanceof HttpError && e.code === 'invalid_tool_params') {
      // Schema validation failed BEFORE any call: the endpoint was
      // never contacted (the fixture-counter tests prove this).
      return { content: `Tool '${integration.tool_name}': ${e.message} The tool was not executed.`, status: 'invalid_params', fillerPhrase: null };
    }
    if (e instanceof HttpError) {
      return { content: `Tool '${integration.tool_name}' could not be executed (${e.code}): ${e.message}`, status: e.code, fillerPhrase: null };
    }
    throw e;
  }
}

// ------------------------------------------------------------ events (queue + outbox fallback)
/** Emit a core event: the real queue when bound, otherwise the D1
 * outbox — and the caller learns which happened (the fallback is
 * named, per this edition's rule). Session-end uses the return
 * value to decide whether to process the summary inline. */
export async function emitCoreEvent(env: Env, message: CoreEventMessage): Promise<'queue' | 'outbox'> {
  if (env.CORE_EVENTS_QUEUE) {
    await env.CORE_EVENTS_QUEUE.send(message);
    return 'queue';
  }
  await env.DB
    .prepare('INSERT INTO core_events_outbox (id, organization_id, kind, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(newId(), message.organization_id, message.kind, JSON.stringify(message), 'pending', nowIso())
    .run();
  return 'outbox';
}

// ------------------------------------------------------------ session summary -> brain memory
const SUMMARY_MARKERS = [/^\s*zapamiętaj\s*:\s*(.+)$/im, /^\s*zapamietaj\s*:\s*(.+)$/im, /^\s*ustaliliśmy\s*:\s*(.+)$/im, /^\s*ustalilismy\s*:\s*(.+)$/im];

/** Extract the explicit statements/agreements from the USER's own
 * turns — nothing else becomes memory. Assistant text is never a
 * source of facts about the user (it would be the model teaching
 * itself its own guesses). */
export function extractSessionFacts(turns: CoreTurnRow[]): string[] {
  const facts: string[] = [];
  for (const turn of turns) {
    if (turn.role !== 'user') continue;
    for (const line of turn.content.split('\n')) {
      for (const marker of SUMMARY_MARKERS) {
        const m = marker.exec(line);
        if (m && m[1] && m[1].trim().length >= 3) {
          facts.push(m[1].trim().slice(0, 1000));
          break;
        }
      }
    }
  }
  return facts.slice(0, 20);
}

/** Process one session_summary event: extract explicit facts into
 * brain_memories (provenance 'session_summary', status 'active' —
 * an explicit statement by the user in their own session is the
 * strongest memory source CF-8 has) and settle the session row.
 * Idempotent: a redelivered event re-derives the same subject keys
 * and the partial unique index keeps one current row per fact. */
export async function processSessionSummary(env: Env, sessionId: string): Promise<{ facts: number }> {
  const db = env.DB;
  const session = await db.prepare('SELECT * FROM core_sessions WHERE id = ?').bind(sessionId).first<CoreSessionRow>();
  if (!session) return { facts: 0 };
  const turns = await listCoreTurns(db, sessionId);
  const facts = extractSessionFacts(turns);
  const now = nowIso();
  for (const [i, fact] of facts.entries()) {
    const subjectKey = `session:${sessionId}:fact:${i + 1}`;
    const existing = await db
      .prepare("SELECT id FROM brain_memories WHERE organization_id = ? AND kind = 'session_fact' AND subject_key = ? AND status IN ('active','proposed')")
      .bind(session.organization_id, subjectKey)
      .first<{ id: string }>();
    if (existing) continue;
    await db
      .prepare(
        `INSERT INTO brain_memories (id, organization_id, kind, subject_key, content_json, confidence, status, source_kind, source_application_id, source_ref, evidence_json, created_at, updated_at)
         VALUES (?, ?, 'session_fact', ?, ?, 0.95, 'active', 'session_summary', ?, ?, '[]', ?, ?)`,
      )
      .bind(newId(), session.organization_id, subjectKey, JSON.stringify({ text: fact, session_id: sessionId }), session.application_id, sessionId, now, now)
      .run();
  }
  await db
    .prepare('UPDATE core_sessions SET summary_status = ?, updated_at = ? WHERE id = ?')
    .bind(facts.length > 0 ? 'processed' : 'no_facts', now, sessionId)
    .run();
  await appendAudit(db, {
    organizationId: session.organization_id,
    actorType: 'queue',
    action: 'core.session_summary_processed',
    entityType: 'core_session',
    entityId: sessionId,
    metadata: { facts_extracted: facts.length, turns: turns.length },
  }).catch(() => undefined);
  return { facts: facts.length };
}

/** End a session: close it, charge the real duration (rounded up
 * to whole minutes, exactly once — the ledger's unique index is
 * the second line of defence), then emit the summary event. When
 * the queue binding is absent the summary is processed INLINE by
 * the same consumer code and the session says so
 * (summary_status 'inline_processed' path via processSessionSummary
 * settling it to processed/no_facts). */
export async function endCoreSession(
  env: Env,
  session: CoreSessionRow,
): Promise<{ session: CoreSessionRow; chargedMinutes: number; summaryMode: 'queue' | 'inline_fallback' }> {
  const db = env.DB;
  if (session.status === 'ended') {
    return { session, chargedMinutes: session.charged_minutes ?? 0, summaryMode: session.summary_status === 'queued' ? 'queue' : 'inline_fallback' };
  }
  const endedAt = nowIso();
  const durationMs = Math.max(0, new Date(endedAt).getTime() - new Date(session.started_at).getTime());
  // Owner decision 2026-12-16: TEXT sessions never draw from the
  // minute pools — they settle at 0 and write no ledger rows (the
  // allocation below is skipped entirely when chargedMinutes is
  // 0). Voice sessions (in-app voice + PSTN) charge as before.
  const chargedMinutes = !minutesGateApplies(session.mode) || durationMs === 0 ? 0 : Math.max(1, Math.ceil(durationMs / 60_000));
  await db
    .prepare('UPDATE core_sessions SET status = ?, ended_at = ?, charged_minutes = ?, updated_at = ? WHERE id = ?')
    .bind('ended', endedAt, chargedMinutes, endedAt, session.id)
    .run();
  if (chargedMinutes > 0) {
    // CF-12 allocation: the charge draws from the session's call
    // type, AGENT pool first, then the PACK sub-pool of the same
    // type; any remainder is an overage (the session ran past the
    // balance it started with — recorded, and the derived balance
    // clamps at zero exactly as the single-pool model did). One
    // ledger row per pool; the (session_id, pool) unique index
    // keeps a double end idempotent.
    const callType: CoreCallType = session.call_type === 'mobile' ? 'mobile' : 'landline';
    const before = await getCoreBalance(db, session.organization_id);
    const poolBefore = before.pools[callType];
    const agentPart = Math.min(chargedMinutes, Math.max(0, poolBefore.agent_limit - poolBefore.agent_used));
    const packPart = Math.min(chargedMinutes - agentPart, Math.max(0, poolBefore.pack_limit - poolBefore.pack_used));
    const overage = chargedMinutes - agentPart - packPart;
    const detail = JSON.stringify({
      started_at: session.started_at,
      ended_at: endedAt,
      call_type: callType,
      allocation: { agent: agentPart, pack: packPart, overage },
    });
    if (agentPart > 0) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, detail_json, created_at)
           VALUES (?, ?, ?, 'session_charge', 'agent', ?, ?, ?, ?)`,
        )
        .bind(newId(), session.organization_id, session.id, callType, agentPart, detail, endedAt)
        .run();
    }
    if (packPart > 0) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO core_minutes_ledger (id, organization_id, session_id, kind, pool, call_type, minutes, detail_json, created_at)
           VALUES (?, ?, ?, 'session_charge', 'pack', ?, ?, ?, ?)`,
        )
        .bind(newId(), session.organization_id, session.id, callType, packPart, detail, endedAt)
        .run();
    }
  }
  const emitted = await emitCoreEvent(env, { kind: 'session_summary', organization_id: session.organization_id, session_id: session.id });
  let summaryMode: 'queue' | 'inline_fallback';
  if (emitted === 'queue') {
    await db.prepare("UPDATE core_sessions SET summary_status = 'queued', updated_at = ? WHERE id = ?").bind(nowIso(), session.id).run();
    summaryMode = 'queue';
  } else {
    await processSessionSummary(env, session.id);
    await db
      .prepare(
        `UPDATE core_events_outbox SET status = 'processed', processed_at = ? WHERE organization_id IS ? AND kind = 'session_summary' AND status = 'pending' AND payload_json LIKE ?`,
      )
      .bind(nowIso(), session.organization_id, `%${session.id}%`)
      .run()
      .catch(() => undefined);
    summaryMode = 'inline_fallback';
  }
  await appendAudit(db, {
    organizationId: session.organization_id,
    actorType: 'api_key',
    action: 'core.session_ended',
    entityType: 'core_session',
    entityId: session.id,
    metadata: { charged_minutes: chargedMinutes, summary_mode: summaryMode },
  });
  const settled = await db.prepare('SELECT * FROM core_sessions WHERE id = ?').bind(session.id).first<CoreSessionRow>();
  return { session: settled!, chargedMinutes, summaryMode };
}

// ------------------------------------------------------------ the D1-fallback turn
/**
 * One turn on the D1 fallback path (no CoreBrainDO binding): the
 * same domain rules as the DO path — minutes checked before the
 * turn, history from core_turns, the CORE system prompt by mode,
 * an optional explicit tool_call executed first (its result joins
 * the conversation as a tool turn and its filler phrase is
 * returned), then the model chain. Barge-in on this path is the
 * D1 flag: barge_generation is compared before the model result is
 * appended; a turn that lost the race is discarded, exactly like
 * the DO path.
 */
export async function runCoreTurnD1(
  env: Env,
  input: {
    key: ApiKeyContext;
    app: BrainApplicationRow;
    session: CoreSessionRow;
    text: string;
    toolCall?: { tool_name: string; arguments?: Record<string, unknown> };
    preferredProvider?: string;
    /** 0.72.0: surowe pole `attachments` z body tury — walidacja
     * i przygotowanie (src/attachments.ts) dzieje się TU, przed
     * zapisem tury, więc odrzucony załącznik nie zostawia śladu. */
    attachmentsRaw?: unknown;
    /** 0.72.0: strumień odpowiedzi na żywo (SSE w warstwie HTTP)
     * — patrz runChatTurn w src/core-models.ts. */
    onTextDelta?: (delta: string) => void | Promise<void>;
    onStreamReset?: () => void | Promise<void>;
    /** Prediction-tail scheduling (owner decision 2026-12-22
     * 13:32): the HTTP caller passes ctx.waitUntil so the tail
     * pass survives the response; direct callers (tests) omit
     * it and the tail promise floats with its own catch. */
    waitUntil?: (promise: Promise<unknown>) => void;
  },
): Promise<{ result: ChatTurnResult; generation: number; fillerPhrase: string | null; toolResult: Record<string, unknown> | null; balance: CoreBalance }> {
  const db = env.DB;
  const session = input.session;
  if (session.status !== 'open') throw new HttpError(409, 'session_ended', 'This CORE session has ended; start a new one');
  const balance = await requireTurnMinutes(db, session.organization_id, session.mode, session.call_type === 'mobile' ? 'mobile' : 'landline');
  // CF-23: the test plan's daily query fuse (a no-op returning
  // null for every organization without an active test plan).
  await assertTestQueryBudget(db, session.organization_id);
  // 0.72.0: załączniki PRZED zapisem tury — walidacja, ekstrakcja
  // tekstu dokumentów i transkrypcja nagrań (brama egress, pula
  // Groq ze strażnikiem). Błąd przygotowania = HttpError i tura
  // nie istnieje: zero śladu w sesji, zero zużytej generacji.
  const prepared: PreparedAttachments | null = input.attachmentsRaw !== undefined
    ? await prepareAttachments(env, { organizationId: session.organization_id, actorId: input.key.keyId, sessionId: session.id }, input.attachmentsRaw)
    : null;
  const userContent = input.text + (prepared?.persistedSuffix ?? '');
  const generation = session.generation + 1;
  await db
    .prepare('UPDATE core_sessions SET generation = ?, updated_at = ? WHERE id = ?')
    .bind(generation, nowIso(), session.id)
    .run();
  await appendCoreTurn(db, {
    sessionId: session.id,
    organizationId: session.organization_id,
    generation,
    role: 'user',
    content: userContent,
    ...(prepared ? { attachments: prepared.metas } : {}),
  });

  let fillerPhrase: string | null = null;
  let toolResult: Record<string, unknown> | null = null;
  if (input.toolCall) {
    const integration = await findIntegrationForApp(db, session.organization_id, input.app.id, input.toolCall.tool_name);
    if (!integration) {
      throw new HttpError(404, 'tool_not_registered', `Tool '${input.toolCall.tool_name}' is not registered for this application in this organization`);
    }
    const invoked = await invokeIntegration(env, {
      organizationId: session.organization_id,
      applicationId: input.app.id,
      actorId: input.key.keyId,
      integration,
      params: input.toolCall.arguments ?? {},
      sessionId: session.id,
    });
    fillerPhrase = invoked.fillerPhrase;
    toolResult = { ...toolCallDto(invoked.toolCall), mode: invoked.mode };
    await appendCoreTurn(db, {
      sessionId: session.id,
      organizationId: session.organization_id,
      generation,
      role: 'tool',
      content: `[integration ${integration.tool_name} status=${invoked.toolCall.status}] ${(invoked.toolCall.response_excerpt ?? '').slice(0, 1000)}`,
      fillerPhrase,
    });
  }

  const turns = await listCoreTurns(db, session.id);
  // CF-18 CONTEXT: same pack assembly as the DO path (one engine,
  // two call sites) — brief + learn deltas + per-question
  // retrieval + live counters, right after the system prompt.
  let contextPackText: string | null = null;
  try {
    const balance = await getCoreBalance(db, session.organization_id).catch(() => null);
    const pack = await assembleContextPack(db, {
      organizationId: session.organization_id,
      userText: input.text,
      sessionId: session.id,
      runId: `turn:${session.id}:${generation}`,
      live: balance
        ? { agentsActive: balance.agents_active, minutesLimitTotal: balance.minutes_limit_total, minutesUsedTotal: balance.minutes_used_total }
        : null,
    });
    if (pack.items.length > 0) contextPackText = pack.text;
  } catch (e) {
    console.error('context pack assembly failed:', e instanceof Error ? e.message : String(e));
  }
  const messages: ChatMessage[] = [
    { role: 'system' as const, content: buildCoreSystemPrompt(session.mode === 'voice' ? 'voice' : 'text') },
    ...(contextPackText ? [{ role: 'system' as const, content: contextPackText }] : []),
    ...turns.map((t) => ({
      role: t.role === 'assistant' ? ('assistant' as const) : ('user' as const),
      content: t.role === 'tool' ? t.content : t.content,
    })),
  ];
  // 0.72.0: zdjęcie bieżącej tury dokleja się do OSTATNIEJ
  // wiadomości użytkownika jako część obrazowa (ulotnie — historia
  // zapisana w D1 niesie tylko znacznik [Załączone zdjęcie: …],
  // wzór CF-22). Pusta treść tekstowa przy samym zdjęciu dostaje
  // domyślne polecenie opisania obrazu.
  if (prepared?.imageDataUrl) {
    const lastUser = [...messages].reverse().find((mm) => mm.role === 'user');
    if (lastUser) {
      lastUser.imageDataUrl = prepared.imageDataUrl;
      if (!input.text.trim()) {
        lastUser.content = 'Przyjrzyj się załączonemu zdjęciu i opowiedz, co na nim widać. Jeśli widać na nim tekst, przeczytaj go wprost.';
      }
    }
  }
  // 0.72.0: strażnik treści załączników — gdy ta tura albo
  // historia sesji niesie tekst dokumentu/transkrypcję, trasa
  // nvidia wypada z łańcucha, a płatny fallback jest wyłączony
  // (zasada właściciela: treści użytkownika nie idą do NVIDIA;
  // tylko darmowe tiery).
  const attachmentGuard = Boolean(prepared?.carriesUserContent) || turns.some((t) => contentCarriesAttachmentText(t.content));
  // CF-12: offer the organization's tools to the model (unless the
  // caller already drove an explicit tool call this turn — the
  // CF-11 path — in which case the turn stays explicit).
  // 0.71.0: kontekst admina tury — narzędzia administracyjne
  // panelu istnieją w ofercie tylko dla sesji z odblokowanym
  // panelem (owner po step-upie albo klucz ze scope admin).
  const adminSession = { isAdmin: hasAdminAccess(env, input.key) };
  // 0.72.0: tura ze zdjęciem jedzie trasą wizji bez narzędzi
  // (jak tryb wideo CF-22) — model ma patrzeć, nie działać.
  const tools = input.toolCall || prepared?.visionOnly ? [] : await buildCoreTools(db, session.organization_id, input.app.id, env.ADMIN_EMAIL, adminSession);
  const result = await runChatTurn(env, {
    organizationId: session.organization_id,
    sessionId: session.id,
    generation,
    messages,
    voiceMode: session.mode === 'voice',
    ...(input.preferredProvider ? { preferredProvider: input.preferredProvider } : {}),
    ...(prepared?.visionOnly ? { onlyProviders: VISION_PROVIDERS, modelOverrides: VISION_MODELS } : {}),
    ...(attachmentGuard ? { excludeProviders: ['nvidia'] as const, freeOnly: true } : {}),
    ...(input.onTextDelta ? { onTextDelta: input.onTextDelta } : {}),
    ...(input.onStreamReset ? { onStreamReset: input.onStreamReset } : {}),
    ...(tools.length > 0
      ? {
          tools,
          executeTool: (call: ChatToolCall) =>
            executeCoreToolCall(env, {
              organizationId: session.organization_id,
              applicationId: input.app.id,
              actorId: input.key.keyId,
              sessionId: session.id,
              call,
              scopes: input.key.scopes,
              adminSession,
            }),
        }
      : {}),
    isCancelled: async () => {
      const row = await db.prepare('SELECT barge_generation FROM core_sessions WHERE id = ?').bind(session.id).first<{ barge_generation: number }>();
      return (row?.barge_generation ?? -1) >= generation;
    },
  });
  // Persist the model-driven tool turns (the explicit CF-11 tool
  // turn above already persisted its own).
  for (const toolTurn of result.toolTurns ?? []) {
    await appendCoreTurn(db, {
      sessionId: session.id,
      organizationId: session.organization_id,
      generation,
      role: 'tool',
      content: `[integration ${toolTurn.name}] ${toolTurn.content.slice(0, 1000)}`,
      fillerPhrase,
    });
  }
  if (result.status === 'completed' && result.text !== undefined) {
    await appendCoreTurn(db, {
      sessionId: session.id,
      organizationId: session.organization_id,
      generation,
      role: 'assistant',
      content: result.text,
      provider: result.provider ?? null,
      model: result.model ?? null,
      attempts: result.attempts,
      fillerPhrase,
    });
  }
  // OGON PRZEWIDYWANIA (decyzja właściciela 2026-12-22 13:32):
  // ta sama końcówka przepływu co ścieżka DO — po zapisaniu
  // tury, nigdy w jej trakcie. Ogon zapisuje wyłącznie
  // propozycje scenariuszy (proposed) i niczego nie wykonuje;
  // jego porażka nie dotyka tury (schedulePredictionTail nie
  // rzuca), a odpowiedź nie czeka na przebieg ogona.
  const tail = schedulePredictionTail(env, session.organization_id, {
    source: 'chat_turn',
    sourceId: session.id,
    contextFacts: chatTurnTailFacts(result),
  });
  if (input.waitUntil) input.waitUntil(tail);
  return { result, generation, fillerPhrase, toolResult, balance: await getCoreBalance(db, session.organization_id) };
}
