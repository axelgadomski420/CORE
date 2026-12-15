import { HttpError } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import type { PurchaseProvenance } from './core.js';
import { phoneNumberDto, requestNumberOrder, type PhoneNumberRow } from './numbers.js';
import type { Env } from './providers.js';

/**
 * CF-23 — the TEST plan (owner's model, 2026-12-15): 15 PLN gross
 * one-time for 30 days of CORE, with a phone number assigned
 * through the CF-15 workflow and a hard cap of 30 AI queries a day.
 * Plus the 5 PLN gross top-up: +7 days of test (and number)
 * validity. The full economics — Zadarma's official price list,
 * the Stripe PL fee, why the number must sit on Zadarma's ANNUAL
 * billing in a shared pool for the numbers to work, and why 5 PLN
 * buys a week and never a month — live in
 * core-media/CF23_ANALIZA.md; nothing here re-argues them.
 *
 * The test is NOT free for a reason the product states out loud:
 * CORE learns from conversations. That learning is a SEPARATE,
 * voluntary consent stored on the plan row: with it, the account's
 * conversations may feed LEARN / Failure Memory; without it, the
 * test works identically but src/learn.ts skips the organization
 * (learningAllowed below). The consent is never bundled into the
 * purchase — the checkout takes it as its own explicit flag.
 *
 * Activation honesty matches the other plans: with Stripe
 * configured, activation happens ONLY in the verified webhook
 * (src/stripe.ts); without it, checkout reports
 * payment_unconfigured and the manual path labels itself manual.
 * Telephony honesty likewise: the number goes through the CF-15
 * order workflow with its approval and budget gates untouched, and
 * without Zadarma keys the order simply never executes — the plan
 * says telephony_unconfigured, never inventing a number.
 */

export const TEST_PLAN_PRICE_PLN_GROSS = 15;
export const TEST_PLAN_DAYS = 30;
export const TEST_DAILY_QUERY_LIMIT = 30;
export const TEST_TOPUP_PRICE_PLN_GROSS = 5;
export const TEST_TOPUP_DAYS = 7;
/** The CF-15 order estimate for the test's number: Zadarma's
 * published monthly list price for a Polish geographic number
 * (14 PLN — core-media/CF23_ANALIZA.md §1). The budget gate sees
 * the honest list price, not the annual-billing pool cost. */
export const TEST_NUMBER_EST_MONTHLY_MINOR = 1400;

export interface CoreTestPlanRow {
  id: string;
  organization_id: string;
  status: string;
  price_pln_gross: number;
  starts_at: string;
  ends_at: string;
  number_order_id: string | null;
  learning_consent: number;
  payment_status: string;
  activation: string;
  created_at: string;
  updated_at: string;
}

export interface CoreTestTopupRow {
  id: string;
  organization_id: string;
  test_plan_id: string;
  days_added: number;
  price_pln_gross: number;
  payment_status: string;
  activation: string;
  created_at: string;
}

/** Warsaw calendar day (YYYY-MM-DD) — the daily query cap is a
 * Warsaw day, like every other clock in this product. */
export function warsawDayKey(at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export async function getActiveTestPlan(db: D1Database, organizationId: string, at: Date = new Date()): Promise<CoreTestPlanRow | null> {
  const row = await db
    .prepare("SELECT * FROM core_test_plans WHERE organization_id = ? AND status = 'active' AND ends_at > ? ORDER BY ends_at DESC LIMIT 1")
    .bind(organizationId, at.toISOString())
    .first<CoreTestPlanRow>();
  return row ?? null;
}

export async function getLatestTestPlan(db: D1Database, organizationId: string): Promise<CoreTestPlanRow | null> {
  const row = await db
    .prepare('SELECT * FROM core_test_plans WHERE organization_id = ? ORDER BY created_at DESC LIMIT 1')
    .bind(organizationId)
    .first<CoreTestPlanRow>();
  return row ?? null;
}

export async function getQueriesToday(db: D1Database, organizationId: string, at: Date = new Date()): Promise<number> {
  const row = await db
    .prepare('SELECT queries FROM core_query_usage WHERE organization_id = ? AND day_key = ?')
    .bind(organizationId, warsawDayKey(at))
    .first<{ queries: number }>();
  return row?.queries ?? 0;
}

async function assignedMainNumber(db: D1Database, organizationId: string): Promise<PhoneNumberRow | null> {
  const row = await db
    .prepare("SELECT * FROM phone_numbers WHERE organization_id = ? AND role = 'core_main' AND status IN ('active','provisioning') ORDER BY created_at ASC LIMIT 1")
    .bind(organizationId)
    .first<PhoneNumberRow>();
  return row ?? null;
}

export function testPlanDto(p: CoreTestPlanRow, at: Date = new Date()): Record<string, unknown> {
  const endsMs = new Date(p.ends_at).getTime();
  const active = p.status === 'active' && endsMs > at.getTime();
  return {
    id: p.id,
    status: active ? 'active' : p.status === 'active' ? 'expired' : p.status,
    price_pln_gross: p.price_pln_gross,
    starts_at: p.starts_at,
    ends_at: p.ends_at,
    days_left: active ? Math.max(0, Math.ceil((endsMs - at.getTime()) / 86_400_000)) : 0,
    learning_consent: p.learning_consent === 1,
    payment_status: p.payment_status,
    activation: p.activation,
    number_order_id: p.number_order_id,
  };
}

export interface TestStatus {
  offer: {
    price_pln_gross: number;
    days: number;
    daily_query_limit: number;
    topup_price_pln_gross: number;
    topup_days: number;
    note: string;
  };
  active: boolean;
  plan: Record<string, unknown> | null;
  queries_today: number;
  daily_query_limit: number;
  queries_remaining_today: number | null;
  number: Record<string, unknown> | null;
  telephony_status: 'assigned' | 'ordered' | 'telephony_unconfigured';
}

export async function getTestStatus(env: Env, organizationId: string): Promise<TestStatus> {
  const db = env.DB;
  const plan = await getLatestTestPlan(db, organizationId);
  const activePlan = plan ? await getActiveTestPlan(db, organizationId) : null;
  const number = await assignedMainNumber(db, organizationId);
  const queriesToday = await getQueriesToday(db, organizationId);
  return {
    offer: {
      price_pln_gross: TEST_PLAN_PRICE_PLN_GROSS,
      days: TEST_PLAN_DAYS,
      daily_query_limit: TEST_DAILY_QUERY_LIMIT,
      topup_price_pln_gross: TEST_TOPUP_PRICE_PLN_GROSS,
      topup_days: TEST_TOPUP_DAYS,
      note: `Test CORE: ${TEST_PLAN_DAYS} dni za ${TEST_PLAN_PRICE_PLN_GROSS} zł brutto — numer z workflow numerów, maks. ${TEST_DAILY_QUERY_LIMIT} zapytań AI dziennie (czat i głos razem). Doładowanie numeru: +${TEST_TOPUP_DAYS} dni za ${TEST_TOPUP_PRICE_PLN_GROSS} zł brutto (pełny miesiąc numeru to osobne zamówienie — 5 zł go nie pokrywa).`,
    },
    active: Boolean(activePlan),
    plan: plan ? testPlanDto(plan) : null,
    queries_today: queriesToday,
    daily_query_limit: TEST_DAILY_QUERY_LIMIT,
    queries_remaining_today: activePlan ? Math.max(0, TEST_DAILY_QUERY_LIMIT - queriesToday) : null,
    number: number ? phoneNumberDto(number) : null,
    telephony_status: number ? 'assigned' : plan?.number_order_id ? 'ordered' : 'telephony_unconfigured',
  };
}

const MANUAL_PROVENANCE: PurchaseProvenance = { paymentStatus: 'payment_unconfigured', activation: 'manual' };

/**
 * Activate a test plan for an organization: 30 days from now, the
 * learning consent exactly as the buyer set it, and the number
 * filed into the CF-15 workflow (kind 'order', role 'core_main',
 * 1 month) with its approval/budget gates untouched. A filing
 * failure never kills the activation — the plan records no order
 * and the status honestly stays telephony_unconfigured.
 */
export async function activateTestPlan(
  env: Env,
  actor: { keyId: string; organizationId: string },
  input: { learningConsent: boolean },
  via: PurchaseProvenance = MANUAL_PROVENANCE,
): Promise<{ plan: CoreTestPlanRow; numberOrder: Record<string, unknown> | null }> {
  const db = env.DB;
  const existing = await getActiveTestPlan(db, actor.organizationId);
  if (existing) {
    throw new HttpError(409, 'test_already_active', 'Ta organizacja ma już aktywny test CORE — kolejny test można kupić po jego zakończeniu (albo przedłużyć obecny doładowaniem numeru).');
  }
  const now = new Date();
  const id = newId();
  const startsAt = now.toISOString();
  const endsAt = new Date(now.getTime() + TEST_PLAN_DAYS * 86_400_000).toISOString();
  let numberOrder: Record<string, unknown> | null = null;
  let numberOrderId: string | null = null;
  try {
    const outcome = await requestNumberOrder(env, actor.organizationId, {
      kind: 'order',
      role: 'core_main',
      months: 1,
      estMonthlyMinor: TEST_NUMBER_EST_MONTHLY_MINOR,
      currency: 'PLN',
      actorId: actor.keyId,
    });
    numberOrder = outcome as unknown as Record<string, unknown>;
    const order = (outcome as { order?: { id?: string } }).order;
    numberOrderId = typeof order?.id === 'string' ? order.id : null;
  } catch (e) {
    numberOrder = { outcome: 'filing_failed', error: e instanceof Error ? e.message : String(e) };
  }
  await db
    .prepare(
      `INSERT INTO core_test_plans (id, organization_id, status, price_pln_gross, starts_at, ends_at, number_order_id, learning_consent, payment_status, activation, created_at, updated_at)
       VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, actor.organizationId, TEST_PLAN_PRICE_PLN_GROSS, startsAt, endsAt, numberOrderId, input.learningConsent ? 1 : 0, via.paymentStatus, via.activation, startsAt, startsAt)
    .run();
  await appendAudit(db, {
    organizationId: actor.organizationId,
    actorType: 'api_key',
    action: 'core.test_activated',
    entityType: 'core_test_plan',
    entityId: id,
    metadata: {
      price_pln_gross: TEST_PLAN_PRICE_PLN_GROSS,
      days: TEST_PLAN_DAYS,
      daily_query_limit: TEST_DAILY_QUERY_LIMIT,
      learning_consent: input.learningConsent,
      number_order_id: numberOrderId,
      payment_status: via.paymentStatus,
      activation: via.activation,
      ...(via.ref ? { payment_ref: via.ref } : {}),
    },
  });
  const plan = await db.prepare('SELECT * FROM core_test_plans WHERE id = ?').bind(id).first<CoreTestPlanRow>();
  return { plan: plan!, numberOrder };
}

/**
 * Apply one verified 5 PLN top-up: +7 days on the active test's
 * end. If the assigned number's paid period would lapse before
 * the new end, a CF-15 'prolong' order (1 month) is filed through
 * the same gates as every number order — the 5 PLN never silently
 * buys a month of number rental (the analysis shows it cannot).
 */
export async function applyTestTopup(
  env: Env,
  actor: { keyId: string; organizationId: string },
  via: PurchaseProvenance = MANUAL_PROVENANCE,
): Promise<{ plan: CoreTestPlanRow; topup: CoreTestTopupRow; prolongOrder: Record<string, unknown> | null }> {
  const db = env.DB;
  const plan = await getActiveTestPlan(db, actor.organizationId);
  if (!plan) {
    throw new HttpError(409, 'test_not_active', 'Doładowanie działa tylko przy aktywnym teście CORE — ta organizacja nie ma aktywnego testu (kup test albo pełnego agenta 99 zł brutto/mies.).');
  }
  const newEndsAt = new Date(new Date(plan.ends_at).getTime() + TEST_TOPUP_DAYS * 86_400_000).toISOString();
  const now = nowIso();
  const topupId = newId();
  await db
    .prepare(
      `INSERT INTO core_test_topups (id, organization_id, test_plan_id, days_added, price_pln_gross, payment_status, activation, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(topupId, actor.organizationId, plan.id, TEST_TOPUP_DAYS, TEST_TOPUP_PRICE_PLN_GROSS, via.paymentStatus, via.activation, now)
    .run();
  await db.prepare('UPDATE core_test_plans SET ends_at = ?, updated_at = ? WHERE id = ?').bind(newEndsAt, now, plan.id).run();

  let prolongOrder: Record<string, unknown> | null = null;
  const number = await assignedMainNumber(db, actor.organizationId);
  if (number && number.period_end && new Date(number.period_end).getTime() < new Date(newEndsAt).getTime()) {
    try {
      const outcome = await requestNumberOrder(env, actor.organizationId, {
        kind: 'prolong',
        phoneNumberId: number.id,
        number: number.number,
        months: 1,
        estMonthlyMinor: TEST_NUMBER_EST_MONTHLY_MINOR,
        currency: 'PLN',
        actorId: actor.keyId,
      });
      prolongOrder = outcome as unknown as Record<string, unknown>;
    } catch (e) {
      prolongOrder = { outcome: 'filing_failed', error: e instanceof Error ? e.message : String(e) };
    }
  }
  await appendAudit(db, {
    organizationId: actor.organizationId,
    actorType: 'api_key',
    action: 'core.test_topup_applied',
    entityType: 'core_test_plan',
    entityId: plan.id,
    metadata: {
      price_pln_gross: TEST_TOPUP_PRICE_PLN_GROSS,
      days_added: TEST_TOPUP_DAYS,
      new_ends_at: newEndsAt,
      prolong_filed: prolongOrder !== null,
      payment_status: via.paymentStatus,
      activation: via.activation,
      ...(via.ref ? { payment_ref: via.ref } : {}),
    },
  });
  const updated = await db.prepare('SELECT * FROM core_test_plans WHERE id = ?').bind(plan.id).first<CoreTestPlanRow>();
  const topup = await db.prepare('SELECT * FROM core_test_topups WHERE id = ?').bind(topupId).first<CoreTestTopupRow>();
  return { plan: updated!, topup: topup!, prolongOrder };
}

/**
 * The test's hard cost fuse, called before every conversational
 * turn (chat and voice count together — the caller is the shared
 * turn path of both engines). Organizations without an active test
 * plan are not counted and never limited here. The counter
 * increments BEFORE the model runs: an attempt counts, so retries
 * cannot launder the cap; the 31st attempt of a Warsaw day is a
 * 429 with the way out named (the full agent).
 */
export async function assertTestQueryBudget(db: D1Database, organizationId: string): Promise<{ used: number; limit: number; remaining: number } | null> {
  const plan = await getActiveTestPlan(db, organizationId);
  if (!plan) return null;
  const dayKey = warsawDayKey();
  const row = await db
    .prepare(
      `INSERT INTO core_query_usage (organization_id, day_key, queries) VALUES (?, ?, 1)
       ON CONFLICT (organization_id, day_key) DO UPDATE SET queries = queries + 1
       RETURNING queries`,
    )
    .bind(organizationId, dayKey)
    .first<{ queries: number }>();
  const used = row?.queries ?? 1;
  if (used > TEST_DAILY_QUERY_LIMIT) {
    throw new HttpError(
      429,
      'test_daily_query_limit',
      `Dzienny limit testu osiągnięty: ${TEST_DAILY_QUERY_LIMIT} zapytań AI na dobę (czat i głos razem). Test wraca jutro — albo przejdź na pełnego agenta CORE (99 zł brutto/mies., bez dziennego limitu zapytań) w Liczniku.`,
    );
  }
  return { used, limit: TEST_DAILY_QUERY_LIMIT, remaining: TEST_DAILY_QUERY_LIMIT - used };
}

/**
 * The learning gate of the test deal: an organization whose access
 * is a test bought WITHOUT the learning consent teaches CORE
 * nothing — src/learn.ts skips it. Buying a full agent ends the
 * test regime (the account leaves the test deal), and accounts
 * that never had a test are untouched.
 */
export async function learningAllowed(db: D1Database, organizationId: string): Promise<boolean> {
  const plan = await db
    .prepare('SELECT learning_consent FROM core_test_plans WHERE organization_id = ? ORDER BY created_at DESC LIMIT 1')
    .bind(organizationId)
    .first<{ learning_consent: number }>();
  if (!plan || plan.learning_consent === 1) return true;
  const agents = await db
    .prepare("SELECT COUNT(*) AS n FROM core_agents WHERE organization_id = ? AND status = 'active'")
    .bind(organizationId)
    .first<{ n: number }>();
  return (agents?.n ?? 0) > 0;
}
