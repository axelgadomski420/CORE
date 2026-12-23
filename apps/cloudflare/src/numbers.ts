import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import { emitCoreEvent } from './core.js';
import { callZadarmaApi } from './egress.js';
import { ProviderError, type Env } from './providers.js';
import { makeZadarmaClient, ZadarmaError, type ZadarmaClient } from './zadarma.js';
import { zadarmaConfiguredFor, zadarmaCredentialStatus } from './vault.js';
import { zadarmaWebhookIpAllowlist } from './zadarma-net.js';

/**
 * CF-15 — NUMBERS: automated phone-number provisioning for CORE.
 *
 * The owner's model (CF-14, corrected to Zadarma on 2026-12-15):
 * one main number for CORE (`core_main`) and one number per user
 * (`user_did`), bought and renewed automatically through the
 * provider's API. Buying a number spends real money, so the engine
 * is built around three hard rules:
 *
 *  1. APPROVAL FIRST by default. An order parks in
 *     pending_approvals (kind 'number_order') and executes exactly
 *     once when a human approves it — the same gate as integration
 *     calls. The owner can relax it per organization
 *     (telephony_settings.require_approval = 0), and an optional
 *     monthly budget cap re-imposes the gate whenever an order
 *     would cross it or its cost is unknown.
 *  2. NO DOUBLE BUYS. Before creating an order the engine checks
 *     for an already-assigned number and for an already-open order
 *     for the same (role, person); execution itself claims the
 *     order row with a conditional UPDATE, so an approval plus a
 *     queue redelivery can never buy twice.
 *  3. HONEST STATES. Without the Zadarma secrets the provider is
 *     'unconfigured' and no order executes; a provider refusal
 *     settles the order 'failed' with the provider's own message;
 *     nothing here invents a number, a price or a status.
 *
 * All provider traffic goes through egress.callZadarmaApi (the one
 * exit, signed there). This module never touches the network
 * directly.
 */

export const TELEPHONY_PROVIDER = 'zadarma';
export const RENEWAL_WINDOW_DAYS = 7;

export async function zadarmaConfigured(env: Env, organizationId: string | null): Promise<boolean> {
  return zadarmaConfiguredFor(env, organizationId);
}

export function zadarmaClient(env: Env, ctx: { organizationId: string | null; actorId: string; actorType: 'api_key' | 'system' | 'queue' | 'cron' }): ZadarmaClient {
  return makeZadarmaClient(async (req) => {
    const res = await callZadarmaApi(
      env,
      { organizationId: ctx.organizationId, actorType: ctx.actorType === 'cron' ? 'system' : ctx.actorType, actorId: ctx.actorId, purpose: 'telephony_numbers' },
      req,
    );
    return { httpStatus: res.httpStatus, json: res.json };
  });
}

// ------------------------------------------------------------ settings
export interface TelephonySettings {
  organization_id: string;
  provider: string;
  country: string;
  require_approval: boolean;
  auto_provision_users: boolean;
  auto_renew: boolean;
  monthly_budget_minor: number | null;
  currency: string;
  sip_id: string | null;
  /** CF-14 stage 1 (migration 0037): IVR configuration — the
   * owner's forwarding number + PBX extension (menu digit 0) and
   * the PBX audio file ids the webhook plays (the protocol has
   * no free-text TTS; files are generated/uploaded in the
   * provider panel). All nullable: unset means the degraded
   * behaviour named in src/telephony.ts. */
  owner_forward_number: string | null;
  ivr_owner_extension: string | null;
  ivr_menu_file_id: string | null;
  ivr_case_file_id: string | null;
  ivr_pin_file_id: string | null;
  created_at: string;
  updated_at: string;
}

interface TelephonySettingsRow {
  organization_id: string;
  provider: string;
  country: string;
  require_approval: number;
  auto_provision_users: number;
  auto_renew: number;
  monthly_budget_minor: number | null;
  currency: string;
  sip_id: string | null;
  owner_forward_number: string | null;
  ivr_owner_extension: string | null;
  ivr_menu_file_id: string | null;
  ivr_case_file_id: string | null;
  ivr_pin_file_id: string | null;
  created_at: string;
  updated_at: string;
}

function settingsDto(r: TelephonySettingsRow): TelephonySettings {
  return {
    organization_id: r.organization_id,
    provider: r.provider,
    country: r.country,
    require_approval: r.require_approval === 1,
    auto_provision_users: r.auto_provision_users === 1,
    auto_renew: r.auto_renew === 1,
    monthly_budget_minor: r.monthly_budget_minor,
    currency: r.currency,
    sip_id: r.sip_id,
    owner_forward_number: r.owner_forward_number ?? null,
    ivr_owner_extension: r.ivr_owner_extension ?? null,
    ivr_menu_file_id: r.ivr_menu_file_id ?? null,
    ivr_case_file_id: r.ivr_case_file_id ?? null,
    ivr_pin_file_id: r.ivr_pin_file_id ?? null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export async function getTelephonySettings(db: D1Database, organizationId: string): Promise<TelephonySettings> {
  const row = await db.prepare('SELECT * FROM telephony_settings WHERE organization_id = ?').bind(organizationId).first<TelephonySettingsRow>();
  if (row) return settingsDto(row);
  const now = nowIso();
  return {
    organization_id: organizationId,
    provider: TELEPHONY_PROVIDER,
    country: 'PL',
    require_approval: true,
    auto_provision_users: false,
    auto_renew: false,
    monthly_budget_minor: null,
    currency: 'PLN',
    sip_id: null,
    owner_forward_number: null,
    ivr_owner_extension: null,
    ivr_menu_file_id: null,
    ivr_case_file_id: null,
    ivr_pin_file_id: null,
    created_at: now,
    updated_at: now,
  };
}

export async function updateTelephonySettings(
  db: D1Database,
  key: ApiKeyContext,
  patch: Record<string, unknown>,
): Promise<TelephonySettings> {
  const current = await getTelephonySettings(db, key.organizationId);
  const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
  const next: TelephonySettings = {
    ...current,
    country: typeof patch['country'] === 'string' && /^[A-Z]{2}$/.test(patch['country']) ? patch['country'] : current.country,
    require_approval: bool(patch['require_approval'], current.require_approval),
    auto_provision_users: bool(patch['auto_provision_users'], current.auto_provision_users),
    auto_renew: bool(patch['auto_renew'], current.auto_renew),
    monthly_budget_minor:
      patch['monthly_budget_minor'] === null
        ? null
        : typeof patch['monthly_budget_minor'] === 'number' && Number.isFinite(patch['monthly_budget_minor']) && patch['monthly_budget_minor'] >= 0
          ? Math.round(patch['monthly_budget_minor'])
          : current.monthly_budget_minor,
    currency: typeof patch['currency'] === 'string' && /^[A-Z]{3}$/.test(patch['currency']) ? patch['currency'] : current.currency,
    sip_id: patch['sip_id'] === null ? null : typeof patch['sip_id'] === 'string' && patch['sip_id'].length <= 200 ? patch['sip_id'] : current.sip_id,
    owner_forward_number:
      patch['owner_forward_number'] === null
        ? null
        : typeof patch['owner_forward_number'] === 'string' && /^\+?[0-9 ]{6,20}$/.test(patch['owner_forward_number'])
          ? patch['owner_forward_number'].replace(/ /g, '')
          : current.owner_forward_number,
    ivr_owner_extension: patch['ivr_owner_extension'] === null ? null : typeof patch['ivr_owner_extension'] === 'string' && patch['ivr_owner_extension'].length <= 50 ? patch['ivr_owner_extension'] : current.ivr_owner_extension,
    ivr_menu_file_id: patch['ivr_menu_file_id'] === null ? null : typeof patch['ivr_menu_file_id'] === 'string' && patch['ivr_menu_file_id'].length <= 200 ? patch['ivr_menu_file_id'] : current.ivr_menu_file_id,
    ivr_case_file_id: patch['ivr_case_file_id'] === null ? null : typeof patch['ivr_case_file_id'] === 'string' && patch['ivr_case_file_id'].length <= 200 ? patch['ivr_case_file_id'] : current.ivr_case_file_id,
    ivr_pin_file_id: patch['ivr_pin_file_id'] === null ? null : typeof patch['ivr_pin_file_id'] === 'string' && patch['ivr_pin_file_id'].length <= 200 ? patch['ivr_pin_file_id'] : current.ivr_pin_file_id,
    updated_at: nowIso(),
  };
  await db
    .prepare(
      `INSERT INTO telephony_settings (organization_id, provider, country, require_approval, auto_provision_users, auto_renew, monthly_budget_minor, currency, sip_id, owner_forward_number, ivr_owner_extension, ivr_menu_file_id, ivr_case_file_id, ivr_pin_file_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(organization_id) DO UPDATE SET country = excluded.country, require_approval = excluded.require_approval,
         auto_provision_users = excluded.auto_provision_users, auto_renew = excluded.auto_renew,
         monthly_budget_minor = excluded.monthly_budget_minor, currency = excluded.currency, sip_id = excluded.sip_id,
         owner_forward_number = excluded.owner_forward_number, ivr_owner_extension = excluded.ivr_owner_extension,
         ivr_menu_file_id = excluded.ivr_menu_file_id, ivr_case_file_id = excluded.ivr_case_file_id,
         ivr_pin_file_id = excluded.ivr_pin_file_id, updated_at = excluded.updated_at`,
    )
    .bind(
      key.organizationId,
      TELEPHONY_PROVIDER,
      next.country,
      next.require_approval ? 1 : 0,
      next.auto_provision_users ? 1 : 0,
      next.auto_renew ? 1 : 0,
      next.monthly_budget_minor,
      next.currency,
      next.sip_id,
      next.owner_forward_number,
      next.ivr_owner_extension,
      next.ivr_menu_file_id,
      next.ivr_case_file_id,
      next.ivr_pin_file_id,
      current.created_at,
      next.updated_at,
    )
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'numbers.settings_updated',
    entityType: 'telephony_settings',
    entityId: key.organizationId,
    metadata: {
      actor: key.keyId,
      country: next.country,
      require_approval: next.require_approval,
      auto_provision_users: next.auto_provision_users,
      auto_renew: next.auto_renew,
      monthly_budget_minor: next.monthly_budget_minor,
      sip_id_set: next.sip_id !== null,
    },
  });
  return next;
}

// ------------------------------------------------------------ rows & DTOs
export interface PhoneNumberRow {
  id: string;
  organization_id: string;
  provider: string;
  number: string;
  role: string;
  person_id: string | null;
  status: string;
  monthly_minor: number | null;
  currency: string | null;
  sip_id: string | null;
  period_end: string | null;
  provider_json: string;
  created_at: string;
  updated_at: string;
}

export interface NumberOrderRow {
  id: string;
  organization_id: string;
  provider: string;
  kind: string;
  status: string;
  role: string | null;
  person_id: string | null;
  phone_number_id: string | null;
  direction_id: string | null;
  number: string | null;
  months: number;
  est_monthly_minor: number | null;
  currency: string | null;
  approval_id: string | null;
  idempotency_key: string;
  error: string | null;
  result_json: string;
  requested_by: string;
  created_at: string;
  updated_at: string;
}

export function phoneNumberDto(r: PhoneNumberRow): Record<string, unknown> {
  return {
    id: r.id,
    provider: r.provider,
    number: r.number,
    role: r.role,
    person_id: r.person_id,
    status: r.status,
    monthly_minor: r.monthly_minor,
    currency: r.currency,
    sip_id: r.sip_id,
    period_end: r.period_end,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function numberOrderDto(r: NumberOrderRow): Record<string, unknown> {
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    role: r.role,
    person_id: r.person_id,
    phone_number_id: r.phone_number_id,
    direction_id: r.direction_id,
    number: r.number,
    months: r.months,
    est_monthly_minor: r.est_monthly_minor,
    currency: r.currency,
    approval_id: r.approval_id,
    error: r.error,
    result: JSON.parse(r.result_json) as unknown,
    requested_by: r.requested_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

async function loadOrder(db: D1Database, orderId: string): Promise<NumberOrderRow | null> {
  return db.prepare('SELECT * FROM number_orders WHERE id = ?').bind(orderId).first<NumberOrderRow>();
}

async function monthlySpendMinor(db: D1Database, organizationId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COALESCE(SUM(monthly_minor), 0) AS total FROM phone_numbers WHERE organization_id = ? AND status IN ('active','provisioning')")
    .bind(organizationId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

// ------------------------------------------------------------ order intake
export interface RequestOrderInput {
  kind: 'order' | 'prolong';
  role?: 'core_main' | 'user_did';
  personId?: string | null;
  phoneNumberId?: string | null;
  directionId?: string | null;
  number?: string | null;
  months?: number;
  estMonthlyMinor?: number | null;
  currency?: string | null;
  actorId: string;
}

export type RequestOrderOutcome =
  | { outcome: 'already_assigned'; number: Record<string, unknown> }
  | { outcome: 'already_open'; order: Record<string, unknown> }
  | { outcome: 'pending_approval'; order: Record<string, unknown>; approval_id: string }
  | { outcome: 'queued'; order: Record<string, unknown> };

/**
 * Create a number order under the approval/budget rules. Never
 * executes anything itself: the order either parks for a human
 * (pending_approvals) or is handed to the core-events queue, whose
 * consumer settles it through executeNumberOrder.
 */
export async function requestNumberOrder(env: Env, organizationId: string, input: RequestOrderInput): Promise<RequestOrderOutcome> {
  const db = env.DB;
  const settings = await getTelephonySettings(db, organizationId);
  const months = Math.min(12, Math.max(1, Math.floor(input.months ?? 1)));

  if (input.kind === 'order') {
    // Dedupe 1: an assigned number for this role/person already exists.
    const assigned = await db
      .prepare(
        `SELECT * FROM phone_numbers WHERE organization_id = ? AND role = ? AND status IN ('active','provisioning')
           AND (person_id IS ? OR person_id = ?) ORDER BY created_at ASC LIMIT 1`,
      )
      .bind(organizationId, input.role ?? 'core_main', input.personId ?? null, input.personId ?? null)
      .first<PhoneNumberRow>();
    if (assigned && (input.role !== 'user_did' || assigned.person_id === (input.personId ?? null))) {
      return { outcome: 'already_assigned', number: phoneNumberDto(assigned) };
    }
    // Dedupe 2: an open order for the same role/person exists.
    const open = await db
      .prepare(
        `SELECT * FROM number_orders WHERE organization_id = ? AND kind = 'order' AND role IS ?
           AND (person_id IS ? OR person_id = ?) AND status IN ('pending_approval','queued','running')
         ORDER BY created_at ASC LIMIT 1`,
      )
      .bind(organizationId, input.role ?? 'core_main', input.personId ?? null, input.personId ?? null)
      .first<NumberOrderRow>();
    if (open && (input.role !== 'user_did' || open.person_id === (input.personId ?? null))) {
      return { outcome: 'already_open', order: numberOrderDto(open) };
    }
  } else {
    const open = await db
      .prepare(
        `SELECT * FROM number_orders WHERE organization_id = ? AND kind = 'prolong' AND phone_number_id IS ?
           AND status IN ('pending_approval','queued','running') ORDER BY created_at ASC LIMIT 1`,
      )
      .bind(organizationId, input.phoneNumberId ?? null)
      .first<NumberOrderRow>();
    if (open) return { outcome: 'already_open', order: numberOrderDto(open) };
  }

  // Budget gate: an order whose cost is unknown, or that would push
  // the known monthly spend over the cap, ALWAYS needs a human —
  // even when the organization relaxed the default approval rule.
  let budgetForced = false;
  if (settings.monthly_budget_minor !== null) {
    const spend = await monthlySpendMinor(db, organizationId);
    if (input.estMonthlyMinor === null || input.estMonthlyMinor === undefined || spend + input.estMonthlyMinor > settings.monthly_budget_minor) {
      budgetForced = true;
    }
  }
  const needsApproval = settings.require_approval || budgetForced;

  const now = nowIso();
  const orderId = newId();
  const approvalId = needsApproval ? newId() : null;
  await db
    .prepare(
      `INSERT INTO number_orders (id, organization_id, provider, kind, status, role, person_id, phone_number_id, direction_id, number, months,
         est_monthly_minor, currency, approval_id, idempotency_key, error, result_json, requested_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '{}', ?, ?, ?)`,
    )
    .bind(
      orderId,
      organizationId,
      TELEPHONY_PROVIDER,
      input.kind,
      needsApproval ? 'pending_approval' : 'queued',
      input.role ?? null,
      input.personId ?? null,
      input.phoneNumberId ?? null,
      input.directionId ?? null,
      input.number ?? null,
      months,
      input.estMonthlyMinor ?? null,
      input.currency ?? settings.currency,
      approvalId,
      `${organizationId}:${input.kind}:${input.role ?? ''}:${input.personId ?? ''}:${input.phoneNumberId ?? ''}:${orderId}`,
      input.actorId,
      now,
      now,
    )
    .run();

  if (needsApproval && approvalId) {
    const title =
      input.kind === 'prolong'
        ? `Przedłużenie numeru ${input.number ?? ''} o ${months} mies.`
        : input.role === 'user_did'
          ? `Zakup numeru Zadarma dla użytkownika${input.personId ? ` (${input.personId})` : ''}`
          : 'Zakup głównego numeru CORE (Zadarma)';
    await db
      .prepare(
        `INSERT INTO pending_approvals (id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, decision, decided_at, decided_by_key_id, execution_json, created_at, updated_at)
         VALUES (?, ?, 'number_order', ?, ?, NULL, NULL, 'pending', NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(
        approvalId,
        organizationId,
        title,
        JSON.stringify({
          order_id: orderId,
          order_kind: input.kind,
          role: input.role ?? null,
          person_id: input.personId ?? null,
          number: input.number ?? null,
          direction_id: input.directionId ?? null,
          months,
          est_monthly_minor: input.estMonthlyMinor ?? null,
          currency: input.currency ?? settings.currency,
          budget_forced: budgetForced,
        }),
        now,
        now,
      )
      .run();
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'numbers.order_pending_approval',
      entityType: 'number_order',
      entityId: orderId,
      metadata: { kind: input.kind, role: input.role ?? null, budget_forced: budgetForced, actor: input.actorId },
    });
    const order = await loadOrder(db, orderId);
    return { outcome: 'pending_approval', order: numberOrderDto(order!), approval_id: approvalId };
  }

  await appendAudit(db, {
    organizationId,
    actorType: 'system',
    action: 'numbers.order_queued',
    entityType: 'number_order',
    entityId: orderId,
    metadata: { kind: input.kind, role: input.role ?? null, actor: input.actorId },
  });
  await emitCoreEvent(env, { kind: 'number_order', organization_id: organizationId, order_id: orderId });
  const order = await loadOrder(db, orderId);
  return { outcome: 'queued', order: numberOrderDto(order!) };
}

// ------------------------------------------------------------ execution
async function settleOrder(db: D1Database, orderId: string, status: 'done' | 'failed', patch: { error?: string; result?: Record<string, unknown> }): Promise<NumberOrderRow> {
  await db
    .prepare('UPDATE number_orders SET status = ?, error = ?, result_json = ?, updated_at = ? WHERE id = ?')
    .bind(status, patch.error ?? null, JSON.stringify(patch.result ?? {}), nowIso(), orderId)
    .run();
  return (await loadOrder(db, orderId))!;
}

function addMonths(iso: string, months: number): string {
  const d = new Date(iso);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString();
}

/**
 * Execute one order exactly once. The claim is a conditional UPDATE
 * (status queued|pending_approval -> running): a second caller
 * (approval + queue redelivery, a retried consumer) observes the
 * claim of the first and returns the settled row without touching
 * the provider. Domain failures settle the row 'failed' with the
 * provider's message — they are facts, not exceptions.
 */
export async function executeNumberOrder(env: Env, orderId: string, actorId: string): Promise<NumberOrderRow> {
  const db = env.DB;
  const existing = await loadOrder(db, orderId);
  if (!existing) throw new HttpError(404, 'not_found', 'Number order not found');
  if (existing.status === 'done' || existing.status === 'failed' || existing.status === 'rejected') return existing;
  const claim = await db
    .prepare("UPDATE number_orders SET status = 'running', updated_at = ? WHERE id = ? AND status IN ('queued','pending_approval')")
    .bind(nowIso(), orderId)
    .run();
  if ((claim.meta.changes ?? 0) === 0) {
    const current = await loadOrder(db, orderId);
    return current ?? existing;
  }
  const order = (await loadOrder(db, orderId))!;
  const organizationId = order.organization_id;
  const settings = await getTelephonySettings(db, organizationId);

  if (!(await zadarmaConfigured(env, organizationId))) {
    const settled = await settleOrder(db, orderId, 'failed', {
      error: 'unconfigured: Zadarma API credentials are not set (Worker secrets or the admin-panel vault) — no number was bought',
    });
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'numbers.order_failed',
      entityType: 'number_order',
      entityId: orderId,
      metadata: { error_code: 'unconfigured', actor: actorId },
    });
    return settled;
  }

  const client = zadarmaClient(env, { organizationId, actorId, actorType: 'system' });
  try {
    if (order.kind === 'prolong') {
      const target = order.phone_number_id
        ? await db.prepare('SELECT * FROM phone_numbers WHERE id = ? AND organization_id = ?').bind(order.phone_number_id, organizationId).first<PhoneNumberRow>()
        : null;
      if (!target) return settleOrder(db, orderId, 'failed', { error: 'prolong target number not found in the registry' });
      const raw = await client.prolong(target.number, order.months);
      const base = target.period_end && target.period_end > nowIso() ? target.period_end : nowIso();
      await db
        .prepare('UPDATE phone_numbers SET period_end = ?, updated_at = ? WHERE id = ?')
        .bind(addMonths(base, order.months), nowIso(), target.id)
        .run();
      const settled = await settleOrder(db, orderId, 'done', { result: { number: target.number, months: order.months, provider: raw } });
      await appendAudit(db, {
        organizationId,
        actorType: 'system',
        action: 'numbers.order_executed',
        entityType: 'number_order',
        entityId: orderId,
        metadata: { kind: 'prolong', number: target.number, months: order.months, actor: actorId },
      });
      return settled;
    }

    // kind === 'order': choose the number if the order did not name one.
    let chosen = order.number;
    let directionId = order.direction_id;
    let monthlyMinor = order.est_monthly_minor;
    let currency = order.currency ?? settings.currency;
    if (!chosen) {
      if (!directionId) {
        const destinations = await client.destinations(settings.country);
        if (destinations.length === 0) {
          return settleOrder(db, orderId, 'failed', { error: `no Zadarma destinations available for country ${settings.country}` });
        }
        directionId = destinations[0]!.id;
        monthlyMinor = monthlyMinor ?? destinations[0]!.monthlyMinor;
        currency = destinations[0]!.currency ?? currency;
      }
      const available = await client.available(directionId);
      // Never re-buy a number this organization already holds: the
      // provider's available list is account-wide truth, the
      // registry is ours — the first number that is not already in
      // the registry wins.
      const { results: held } = await db
        .prepare("SELECT number FROM phone_numbers WHERE organization_id = ? AND provider = ? AND status != 'released'")
        .bind(organizationId, TELEPHONY_PROVIDER)
        .all<{ number: string }>();
      const heldSet = new Set(held.map((h) => h.number));
      chosen = available.find((n) => !heldSet.has(n)) ?? null;
      if (!chosen) {
        return settleOrder(db, orderId, 'failed', { error: `no numbers available in Zadarma direction ${directionId} that this organization does not already hold` });
      }
    }
    const raw = await client.order(chosen, order.months);
    const now = nowIso();
    const numberId = newId();
    await db
      .prepare(
        `INSERT INTO phone_numbers (id, organization_id, provider, number, role, person_id, status, monthly_minor, currency, sip_id, period_end, provider_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id, provider, number) DO UPDATE SET role = excluded.role, person_id = excluded.person_id,
           status = 'active', monthly_minor = excluded.monthly_minor, currency = excluded.currency, period_end = excluded.period_end, updated_at = excluded.updated_at`,
      )
      .bind(numberId, organizationId, TELEPHONY_PROVIDER, chosen, order.role ?? 'unassigned', order.person_id, monthlyMinor, currency, settings.sip_id, addMonths(now, order.months), JSON.stringify(raw), now, now)
      .run();
    const stored = await db
      .prepare('SELECT * FROM phone_numbers WHERE organization_id = ? AND provider = ? AND number = ?')
      .bind(organizationId, TELEPHONY_PROVIDER, chosen)
      .first<PhoneNumberRow>();
    // Route the number to the organization's SIP target when one is
    // configured. A routing failure is a warning on the order, not a
    // failed purchase — the number exists and can be re-routed.
    let routing: Record<string, unknown> = { status: 'not_configured' };
    if (settings.sip_id) {
      try {
        await client.setSipId('phone', chosen, settings.sip_id);
        routing = { status: 'routed', sip_id: settings.sip_id };
      } catch (e) {
        routing = { status: 'failed', error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
      }
    }
    const settled = await settleOrder(db, orderId, 'done', {
      result: { number: chosen, phone_number_id: stored?.id ?? numberId, direction_id: directionId, routing },
    });
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'numbers.order_executed',
      entityType: 'number_order',
      entityId: orderId,
      metadata: { kind: 'order', role: order.role, number: chosen, months: order.months, actor: actorId },
    });
    return settled;
  } catch (e) {
    const code = e instanceof ZadarmaError ? e.code : e instanceof ProviderError ? e.code : 'provider_error';
    const message = e instanceof Error ? e.message.slice(0, 300) : String(e);
    const settled = await settleOrder(db, orderId, 'failed', { error: `${code}: ${message}` });
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'numbers.order_failed',
      entityType: 'number_order',
      entityId: orderId,
      metadata: { error_code: code, actor: actorId },
    });
    return settled;
  }
}

/** Rejection path (approvals): the order closes without executing. */
export async function rejectNumberOrder(db: D1Database, orderId: string): Promise<void> {
  await db
    .prepare("UPDATE number_orders SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'pending_approval'")
    .bind(nowIso(), orderId)
    .run();
}

// ------------------------------------------------------------ automation entry points
/** Ensure the organization owns its one CORE main number. Called
 * by the settings flow and the numbers panel; safe to call any
 * number of times (dedupe in requestNumberOrder). */
export async function ensureCoreMainNumber(env: Env, organizationId: string, actorId: string, months = 1): Promise<RequestOrderOutcome> {
  return requestNumberOrder(env, organizationId, { kind: 'order', role: 'core_main', actorId, months });
}

/** Auto-provision a number for a person when the organization
 * turned the switch on. A no-op (named outcome) when it did not. */
export async function provisionNumberForPerson(
  env: Env,
  organizationId: string,
  personId: string,
  actorId: string,
  months = 1,
): Promise<RequestOrderOutcome | { outcome: 'disabled' }> {
  const settings = await getTelephonySettings(env.DB, organizationId);
  if (!settings.auto_provision_users) return { outcome: 'disabled' };
  return requestNumberOrder(env, organizationId, { kind: 'order', role: 'user_did', personId, actorId, months });
}

export interface RenewalScanResult {
  expiring: number;
  renewal_orders_created: number;
  needs_attention: string[];
  provider_configured: boolean;
}

/** The nightly renewal scan (DREAMS 'numbers' section + a manual
 * route): numbers whose paid period ends within RENEWAL_WINDOW_DAYS
 * either get a prolong order (auto_renew on — the order itself
 * still passes the approval/budget gates) or are reported as
 * needing a human decision. Never silently lets a number lapse
 * without a trace: every expiring number appears in the result. */
export async function scanNumberRenewals(env: Env, organizationId: string, now: Date = new Date()): Promise<RenewalScanResult> {
  const db = env.DB;
  const settings = await getTelephonySettings(db, organizationId);
  const horizon = new Date(now.getTime() + RENEWAL_WINDOW_DAYS * 86_400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT * FROM phone_numbers WHERE organization_id = ? AND status = 'active' AND period_end IS NOT NULL AND period_end <= ?
       ORDER BY period_end ASC LIMIT 100`,
    )
    .bind(organizationId, horizon)
    .all<PhoneNumberRow>();
  let created = 0;
  const attention: string[] = [];
  for (const num of results) {
    if (settings.auto_renew) {
      const res = await requestNumberOrder(env, organizationId, {
        kind: 'prolong',
        phoneNumberId: num.id,
        number: num.number,
        months: 1,
        estMonthlyMinor: num.monthly_minor,
        currency: num.currency,
        actorId: 'numbers-renewal-scan',
      });
      if (res.outcome === 'queued' || res.outcome === 'pending_approval') created++;
    } else {
      attention.push(num.id);
    }
  }
  return { expiring: results.length, renewal_orders_created: created, needs_attention: attention, provider_configured: await zadarmaConfigured(env, organizationId) };
}

// ------------------------------------------------------------ reconciliation
/** Pull the provider's connected numbers into the registry. Rows
 * the provider no longer reports are NOT deleted (history and
 * assignments matter) — sync only adds/refreshes, and reports the
 * counts honestly. */
export async function syncNumbersFromProvider(env: Env, organizationId: string, actorId: string): Promise<{ imported: number; refreshed: number; total_reported: number }> {
  const db = env.DB;
  const client = zadarmaClient(env, { organizationId, actorId, actorType: 'api_key' });
  const connected = await client.connected();
  let imported = 0;
  let refreshed = 0;
  const now = nowIso();
  for (const entry of connected) {
    const existing = await db
      .prepare('SELECT id FROM phone_numbers WHERE organization_id = ? AND provider = ? AND number = ?')
      .bind(organizationId, TELEPHONY_PROVIDER, entry.number)
      .first<{ id: string }>();
    if (existing) {
      await db
        .prepare("UPDATE phone_numbers SET status = CASE WHEN status = 'released' THEN status ELSE 'active' END, provider_json = ?, updated_at = ? WHERE id = ?")
        .bind(JSON.stringify(entry.raw), now, existing.id)
        .run();
      refreshed++;
    } else {
      await db
        .prepare(
          `INSERT INTO phone_numbers (id, organization_id, provider, number, role, person_id, status, monthly_minor, currency, sip_id, period_end, provider_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'unassigned', NULL, 'active', NULL, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .bind(newId(), organizationId, TELEPHONY_PROVIDER, entry.number, JSON.stringify(entry.raw), now, now)
        .run();
      imported++;
    }
  }
  await appendAudit(db, {
    organizationId,
    actorType: 'api_key',
    action: 'numbers.sync',
    entityType: 'phone_numbers',
    entityId: organizationId,
    metadata: { imported, refreshed, total_reported: connected.length, actor: actorId },
  });
  return { imported, refreshed, total_reported: connected.length };
}

// ------------------------------------------------------------ reads
export async function listPhoneNumbers(db: D1Database, organizationId: string): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare('SELECT * FROM phone_numbers WHERE organization_id = ? ORDER BY created_at DESC LIMIT 200')
    .bind(organizationId)
    .all<PhoneNumberRow>();
  return results.map(phoneNumberDto);
}

export async function listNumberOrders(db: D1Database, organizationId: string): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare('SELECT * FROM number_orders WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100')
    .bind(organizationId)
    .all<NumberOrderRow>();
  return results.map(numberOrderDto);
}

export async function numbersStatus(env: Env, organizationId: string): Promise<Record<string, unknown>> {
  const db = env.DB;
  const settings = await getTelephonySettings(db, organizationId);
  const numbers = await listPhoneNumbers(db, organizationId);
  const orders = await listNumberOrders(db, organizationId);
  const horizon = new Date(Date.now() + RENEWAL_WINDOW_DAYS * 86_400_000).toISOString();
  const credStatus = await zadarmaCredentialStatus(env, organizationId);
  const expiring = numbers.filter((n) => n['status'] === 'active' && typeof n['period_end'] === 'string' && (n['period_end'] as string) <= horizon).length;
  // CF-14 stage 1: the calling surface's honest state — the
  // webhook + IVR registry (src/telephony.ts). Counts come from
  // the registry tables themselves (migration 0037); when the
  // migration is not applied yet the block degrades to
  // 'registry_unavailable' instead of failing the whole status.
  let telephony: Record<string, unknown>;
  try {
    const calls = await db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN disposition = 'answered' THEN 1 ELSE 0 END), 0) AS answered,
                COALESCE(SUM(settled_minutes), 0) AS settled_minutes,
                MAX(created_at) AS last_call_at
           FROM telephony_calls WHERE organization_id = ?`,
      )
      .bind(organizationId)
      .first<{ total: number; answered: number; settled_minutes: number; last_call_at: string | null }>();
    const cases = await db
      .prepare("SELECT COUNT(*) AS n FROM telephony_cases WHERE organization_id = ? AND status = 'new'")
      .bind(organizationId)
      .first<{ n: number }>();
    const ipAllowlist = zadarmaWebhookIpAllowlist(env);
    telephony = {
      stage: 'stage1_ivr_dtmf',
      voice_conversation: 'stage2_not_built',
      webhook: {
        path: '/v1/telephony/zadarma/webhook',
        signature: 'required',
        configured: credStatus.configured,
        ip_allowlist: { enabled: ipAllowlist.enabled, source: ipAllowlist.source, cidrs: ipAllowlist.cidrs },
      },
      ivr: {
        menu_file_configured: settings.ivr_menu_file_id !== null,
        forward_to_owner_configured: settings.owner_forward_number !== null && settings.ivr_owner_extension !== null,
        note: 'Stage 1 speaks data (numbers/digits) and PBX audio files by id; free-form voice conversation is stage 2.',
      },
      calls_total: calls?.total ?? 0,
      calls_answered: calls?.answered ?? 0,
      minutes_settled: calls?.settled_minutes ?? 0,
      cases_new: cases?.n ?? 0,
      last_call_at: calls?.last_call_at ?? null,
    };
  } catch {
    telephony = { stage: 'stage1_ivr_dtmf', registry: 'registry_unavailable', note: 'Migration 0037 (telephony registry) is not applied on this database yet.' };
  }
  return {
    provider: TELEPHONY_PROVIDER,
    status: credStatus.configured ? 'configured' : 'unconfigured',
    credential_source: credStatus.source,
    note: credStatus.configured
      ? `Zadarma API credentials are set (source: ${credStatus.source === 'env' ? 'Worker secrets' : 'admin-panel vault'}); orders execute through the egress gateway.`
      : 'Zadarma API credentials are not set: paste them in the admin panel (Panel admina → API Zadarma) or set the Worker secrets ZADARMA_API_KEY / ZADARMA_API_SECRET. The registry, settings and approval flow work, but no order can execute and no number can be bought.',
    settings,
    numbers,
    orders,
    telephony,
    monthly_spend_minor: await monthlySpendMinor(db, organizationId),
    expiring_soon: expiring,
  };
}
