/**
 * CF-20 production closure — Stripe payments + admin identity.
 *
 * Money rules (owner's price list, unchanged): one CORE agent is
 * 99 PLN gross/month (subscription; +60 landline and +60 mobile
 * minutes), the add-on pack is 49 PLN gross one-time (at most 300
 * minutes = 200 mobile + 100 landline). Checkout Sessions are
 * created through the single egress gateway (src/egress.ts,
 * destination 'stripe'); activation happens ONLY in the webhook
 * handler, after the Stripe-Signature HMAC verifies against the
 * Worker secret STRIPE_WEBHOOK_SECRET. No other code path creates
 * a paid agent or pack: when Stripe is configured, the direct buy
 * endpoints refuse with payment_required (see assertPurchasable).
 * When Stripe is NOT configured, checkout honestly reports
 * payment_unconfigured and the legacy manual activation remains —
 * the record always says which path activated it.
 *
 * Admin identity (owner directive 2026-12-15): the admin is a
 * PERSON, declared server-side by the ADMIN_EMAIL Worker variable
 * (never in the repo, never a login). Enforcement rides on the
 * authenticated API key: a session is admin only when the key
 * carries administrative scopes ('admin' or '*') AND an admin
 * identity is declared. An e-mail typed anywhere in a browser
 * grants nothing — there is no e-mail login in this product.
 */
import { HttpError, type ApiKeyContext } from './auth.js';
import { activateFullRegistration, deactivateFullRegistration, loadAccountBySubscriptionId } from './accounts.js';
import { buyCoreAgent, buyMinutePack } from './core.js';
import { activateAppEntitlement } from './entitlements.js';
import { activateTestPlan, applyTestTopup } from './testplan.js';
import { callStripeApi, systemEgressContext } from './egress.js';
import type { Env } from './providers.js';
import { timingSafeEqualHex } from './util.js';

export type StripePurchaseKind = 'agent' | 'pack' | 'test' | 'test_topup' | 'lens' | 'pelna_rejestracja';

/** Stripe is usable only with the secret key AND both price ids. */
export function stripeConfigured(env: Env): boolean {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_AGENT && env.STRIPE_PRICE_PACK);
}

/** CF-23: per-kind configuration — the test plan and its top-up
 * have their own one-time prices, independent of the agent/pack
 * pair above (a deployment may wire the test before the rest). */
export function stripeKindConfigured(env: Env, kind: StripePurchaseKind): boolean {
  if (!env.STRIPE_SECRET_KEY) return false;
  switch (kind) {
    case 'agent':
      return Boolean(env.STRIPE_PRICE_AGENT);
    case 'pack':
      return Boolean(env.STRIPE_PRICE_PACK);
    case 'test':
      return Boolean(env.STRIPE_PRICE_TEST);
    case 'test_topup':
      return Boolean(env.STRIPE_PRICE_TEST_TOPUP);
    case 'lens':
      return Boolean(env.STRIPE_PRICE_LENS);
    case 'pelna_rejestracja':
      return Boolean(env.STRIPE_PRICE_REJESTRACJA);
  }
}

/**
 * The no-payment-no-activation gate for the direct buy endpoints:
 * in a Stripe-configured deployment the ONLY activation path is a
 * verified webhook, so a direct buy is refused, naming checkout.
 */
export function assertPurchasable(env: Env): void {
  if (stripeConfigured(env)) {
    throw new HttpError(
      409,
      'payment_required',
      'Payments are handled by Stripe in this deployment: start POST /v1/core/agents/checkout or POST /v1/core/minute-packs/checkout — activation happens only after the verified Stripe webhook. (Aktywacja wyłącznie po opłaceniu przez Stripe.)',
    );
  }
}

/** Admin = declared admin identity (ADMIN_EMAIL set) + a key with
 * administrative scopes. The e-mail itself is never a credential. */
export function isAdminKey(env: Env, key: ApiKeyContext): boolean {
  const declared = (env.ADMIN_EMAIL ?? '').trim();
  if (!declared) return false;
  return key.scopes.includes('admin') || key.scopes.includes('*');
}

/**
 * CF-33: full admin access for a request context — either the
 * operator's admin-scoped key (isAdminKey; machine/emergency path,
 * unchanged) or an ecosystem SESSION of the owner account that
 * completed the password step-up for this session (projekt SSO
 * §3.8). The session path never borrows the key's 'admin' scope:
 * role + step-up are separate, server-checked attributes
 * (src/accounts.ts: accountRole, stepUpAdmin).
 */
export function hasAdminAccess(env: Env, key: ApiKeyContext): boolean {
  if (isAdminKey(env, key)) return true;
  return key.ecosystem?.role === 'owner' && key.ecosystem.adminUnlocked === true;
}

export function requireAdmin(env: Env, key: ApiKeyContext): void {
  if (!hasAdminAccess(env, key)) {
    throw new HttpError(403, 'admin_required', 'This endpoint is available only to the administrator. (Tylko dla administratora.)');
  }
}

export async function createCheckoutSession(
  env: Env,
  key: ApiKeyContext,
  kind: StripePurchaseKind,
  origin: string,
  opts: { learningConsent?: boolean } = {},
): Promise<{ sessionId: string; checkoutUrl: string }> {
  if (!stripeKindConfigured(env, kind)) {
    const priceVar = kind === 'agent' ? 'STRIPE_PRICE_AGENT' : kind === 'pack' ? 'STRIPE_PRICE_PACK' : kind === 'test' ? 'STRIPE_PRICE_TEST' : kind === 'test_topup' ? 'STRIPE_PRICE_TEST_TOPUP' : kind === 'lens' ? 'STRIPE_PRICE_LENS' : 'STRIPE_PRICE_REJESTRACJA';
    throw new HttpError(
      409,
      'payment_unconfigured',
      `Stripe is not configured on this Worker for '${kind}' (STRIPE_SECRET_KEY / ${priceVar}) — no checkout can be created and no money can be taken. (Płatności Stripe nieskonfigurowane.)`,
    );
  }
  const price = kind === 'agent' ? env.STRIPE_PRICE_AGENT! : kind === 'pack' ? env.STRIPE_PRICE_PACK! : kind === 'test' ? env.STRIPE_PRICE_TEST! : kind === 'test_topup' ? env.STRIPE_PRICE_TEST_TOPUP! : kind === 'lens' ? env.STRIPE_PRICE_LENS! : env.STRIPE_PRICE_REJESTRACJA!;
  const form: Record<string, string> = {
    // 'lens' is LENS PRO: a monthly subscription like the agent
    // (49 PLN gross/month, price created in Stripe by the LENS
    // increment) — never a one-time payment. CF-32: 'pelna_rejestracja'
    // is a subscription too — full registration is 15 PLN gross/month
    // (owner decision 2026-12-23 03:36; it was one-time in CF-30).
    mode: kind === 'agent' || kind === 'lens' || kind === 'pelna_rejestracja' ? 'subscription' : 'payment',
    success_url: `${origin}/?platnosc=ok`,
    cancel_url: `${origin}/?platnosc=anulowano`,
    'line_items[0][price]': price,
    'line_items[0][quantity]': '1',
    'metadata[organization_id]': key.organizationId,
    'metadata[kind]': kind,
    client_reference_id: key.organizationId,
  };
  // CF-32: the registration subscription carries the organization
  // in its OWN metadata, so lifecycle events (invoice.paid,
  // customer.subscription.deleted) resolve the account without
  // guessing — the account also stores the subscription id.
  if (kind === 'pelna_rejestracja') {
    form['subscription_data[metadata][organization_id]'] = key.organizationId;
    form['subscription_data[metadata][kind]'] = 'pelna_rejestracja';
  }
  // CF-23: the test's learning consent travels in the session
  // metadata — it is the buyer's own explicit flag from the
  // checkout request, never inferred and never defaulted on.
  if (kind === 'test') form['metadata[learning_consent]'] = opts.learningConsent ? '1' : '0';
  const ctx = systemEgressContext('stripe_checkout', { organizationId: key.organizationId, actorId: key.keyId });
  const res = await callStripeApi(env, ctx, { path: '/v1/checkout/sessions', form });
  const body = res.json as { id?: string; url?: string; error?: { message?: string } } | null;
  if (res.httpStatus !== 200 || !body?.id || !body?.url) {
    throw new HttpError(502, 'stripe_error', `Stripe refused the checkout session (HTTP ${res.httpStatus}): ${body?.error?.message ?? 'no session url'}`);
  }
  return { sessionId: body.id, checkoutUrl: body.url };
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Stripe-Signature verification (t=...,v1=...) with a 5-minute
 * timestamp tolerance, exactly as Stripe documents it. */
export async function verifyStripeSignature(secret: string, payload: string, header: string | null, nowSeconds: number): Promise<boolean> {
  if (!header) return false;
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=', 2);
    if (k === 't') timestamp = v ?? '';
    if (k === 'v1' && v) signatures.push(v);
  }
  if (!timestamp || signatures.length === 0) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > 300) return false;
  const expected = await hmacSha256Hex(secret, `${timestamp}.${payload}`);
  return signatures.some((s) => s.length === expected.length && timingSafeEqualHex(s, expected));
}

interface StripeCheckoutSession {
  id: string;
  payment_status?: string;
  metadata?: Record<string, string>;
  /** CF-32: sesja w trybie subscription niesie utworzoną
   * subskrypcję i klienta — aktywacja zapisuje je na koncie. */
  subscription?: string | null;
  customer?: string | null;
}

/** CF-32: faktura abonamentu (invoice.paid) — odnawia okres
 * pełnej rejestracji albo reaktywuje konto po powrocie. */
interface StripeInvoice {
  id: string;
  subscription?: string | null;
  customer?: string | null;
  lines?: { data?: { period?: { end?: number } }[] };
}

/** CF-32: obiekt zdarzenia customer.subscription.deleted TO
 * jest subskrypcja — jej id wskazuje konto. */
interface StripeSubscriptionObject {
  id: string;
  metadata?: Record<string, string>;
}

/**
 * The webhook: POST /v1/stripe/webhook. No API key — the HMAC
 * signature IS the authentication. checkout.session.completed with
 * payment_status 'paid' activates exactly what the session's
 * metadata names, exactly once (stripe_events claim row first;
 * a failed activation releases the claim so Stripe's retry can
 * succeed).
 */
export async function handleStripeWebhook(env: Env, req: Request): Promise<Record<string, unknown>> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    throw new HttpError(409, 'payment_unconfigured', 'STRIPE_WEBHOOK_SECRET is not set on this Worker — webhooks cannot be verified, so nothing can be activated. (Brak sekretu webhooka Stripe.)');
  }
  const payload = await req.text();
  const ok = await verifyStripeSignature(secret, payload, req.headers.get('stripe-signature'), Math.floor(Date.now() / 1000));
  if (!ok) throw new HttpError(400, 'invalid_signature', 'Stripe-Signature verification failed. (Podpis webhooka Stripe nieprawidłowy.)');
  const event = JSON.parse(payload) as { id?: string; type?: string; data?: { object?: StripeCheckoutSession } };
  // CF-32: cykl życia abonamentu pełnej rejestracji ma własną
  // gałąź (odnowienie / reaktywacja / zakończenie) — checkout
  // zostaje jak był.
  if (event.type === 'invoice.paid' || event.type === 'customer.subscription.deleted') {
    return handleSubscriptionLifecycle(env, event.type, event.id ?? '', event.data?.object as unknown);
  }
  if (event.type !== 'checkout.session.completed') return { received: true, ignored: event.type ?? 'unknown' };
  const session = event.data?.object;
  if (!session?.id) return { received: true, ignored: 'no_session' };
  if (session.payment_status !== 'paid') return { received: true, ignored: 'not_paid' };
  const organizationId = session.metadata?.['organization_id'];
  const kind = session.metadata?.['kind'];
  if (!organizationId || (kind !== 'agent' && kind !== 'pack' && kind !== 'test' && kind !== 'test_topup' && kind !== 'lens' && kind !== 'pelna_rejestracja')) return { received: true, ignored: 'no_metadata' };

  const db = env.DB;
  const claim = await db
    .prepare('INSERT INTO stripe_events (session_id, event_id, organization_id, kind, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING')
    .bind(session.id, event.id ?? '', organizationId, kind, new Date().toISOString())
    .run();
  if (!claim.meta.changes) return { received: true, duplicate: true };
  const actor: ApiKeyContext = { keyId: 'stripe-webhook', organizationId, scopes: [], keyName: 'stripe-webhook', applicationId: null };
  try {
    if (kind === 'agent') {
      const { agent } = await buyCoreAgent(env, actor, { label: 'Agent CORE' }, { paymentStatus: 'paid', activation: 'stripe_webhook', ref: session.id });
      return { received: true, activated: 'agent', agent_id: agent.id };
    }
    if (kind === 'test') {
      const { plan } = await activateTestPlan(
        env,
        actor,
        { learningConsent: session.metadata?.['learning_consent'] === '1' },
        { paymentStatus: 'paid', activation: 'stripe_webhook', ref: session.id },
      );
      return { received: true, activated: 'test', test_plan_id: plan.id };
    }
    if (kind === 'test_topup') {
      const { plan } = await applyTestTopup(env, actor, { paymentStatus: 'paid', activation: 'stripe_webhook', ref: session.id });
      return { received: true, activated: 'test_topup', test_plan_id: plan.id };
    }
    if (kind === 'lens') {
      // CF-29: LENS PRO — the entitlement lands on the ecosystem
      // account's organization (app_entitlements, migracja 0044);
      // LENS reads the PRO status from CORE through the account.
      const entitlement = await activateAppEntitlement(env.DB, organizationId, 'lens', { source: 'stripe_webhook', ref: session.id });
      return { received: true, activated: 'lens', app_key: 'lens', entitlement_id: entitlement.id };
    }
    if (kind === 'pelna_rejestracja') {
      // CF-30/CF-32: PEŁNA rejestracja konta — ABONAMENT
      // 15 zł/mies. (model dwuetapowy właściciela 2026-12-23
      // 02:47; abonament decyzją 2026-12-23 03:36) — konto
      // wstępne przechodzi w pełne: adres @axui.pl przydzielony
      // odpornie na kolizje, status 'active', epicki profil
      // odblokowany. Sesja jest w trybie subscription, więc
      // aktywacja zapisuje na koncie identyfikatory subskrypcji
      // i klienta — po nich trafiają zdarzenia cyklu życia.
      // Dokładnie-raz: roszczenie stripe_events wyżej + idempotencja
      // samej aktywacji (drugie przejście zwraca alreadyActive).
      const result = await activateFullRegistration(env, organizationId, session.id, {
        subscriptionId: session.subscription ?? null,
        customerId: typeof session.customer === 'string' ? session.customer : null,
      });
      return { received: true, activated: 'pelna_rejestracja', account_id: result.account.id, mail_address: result.mailAddress, already_active: result.alreadyActive, numbers: result.numbers };
    }
    const { pack } = await buyMinutePack(env, actor, { paymentStatus: 'paid', activation: 'stripe_webhook', ref: session.id });
    return { received: true, activated: 'pack', pack_id: pack.id };
  } catch (e) {
    await db.prepare('DELETE FROM stripe_events WHERE session_id = ?').bind(session.id).run().catch(() => undefined);
    throw e;
  }
}

/**
 * CF-32: zdarzenia cyklu życia abonamentu PEŁNEJ rejestracji.
 *
 *  - invoice.paid — odnowienie: konto 'full' dostaje tylko nowy
 *    koniec okresu (registration_period_end z linii faktury);
 *    konto 'free' Z TĄ subskrypcją (powrót po zakończeniu) jest
 *    reaktywowane przez activateFullRegistration — ten sam
 *    adres wraca spod zawieszenia.
 *  - customer.subscription.deleted — zakończenie: Stripe wysyła
 *    je DOKŁADNIE z końcem opłaconego okresu (także przy
 *    cancel_at_period_end), więc konto wraca do etapu 'free'
 *    przez deactivateFullRegistration bez własnych timerów.
 *    Samo invoice.payment_failed świadomie niczego nie zmienia
 *    — dunning kończy się zdarzeniem deleted, które obsługujemy.
 *
 * Dokładnie-raz: roszczenie w stripe_subscription_events
 * (event_id jako PRIMARY KEY) PRZED obsługą; porażka obsługi
 * zwalnia roszczenie i rzuca wyjątek, żeby retry Stripe mógł
 * się udać. Zdarzenia subskrypcji, których nie znamy (agent,
 * LENS, cudze konta), są uczciwie ignorowane — nie nasza oś.
 */
async function handleSubscriptionLifecycle(
  env: Env,
  type: 'invoice.paid' | 'customer.subscription.deleted',
  eventId: string,
  object: unknown,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const subscriptionId = type === 'invoice.paid'
    ? ((object as StripeInvoice | undefined)?.subscription ?? null)
    : ((object as StripeSubscriptionObject | undefined)?.id ?? null);
  if (!subscriptionId) return { received: true, ignored: 'no_subscription' };
  const account = await loadAccountBySubscriptionId(db, subscriptionId);
  const claim = await db
    .prepare('INSERT INTO stripe_subscription_events (event_id, subscription_id, type, organization_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING')
    .bind(eventId, subscriptionId, type, account?.organization_id ?? null, new Date().toISOString())
    .run();
  if (!claim.meta.changes) return { received: true, duplicate: true };
  if (!account) return { received: true, ignored: 'unknown_subscription' };
  try {
    if (type === 'customer.subscription.deleted') {
      const result = await deactivateFullRegistration(env, subscriptionId, eventId);
      return { received: true, deactivated: 'pelna_rejestracja', account_id: result.account?.id, already_free: result.alreadyFree ?? false };
    }
    const invoice = object as StripeInvoice;
    if (account.registration_stage === 'free') {
      // Powrót po zakończeniu: opłacona faktura reaktywuje konto.
      const result = await activateFullRegistration(env, account.organization_id, eventId, {
        subscriptionId,
        customerId: typeof invoice.customer === 'string' ? invoice.customer : null,
      });
      await storeRegistrationPeriodEnd(env, subscriptionId, invoice);
      return { received: true, reactivated: 'pelna_rejestracja', account_id: result.account.id, mail_address: result.mailAddress };
    }
    await storeRegistrationPeriodEnd(env, subscriptionId, invoice);
    return { received: true, renewed: 'pelna_rejestracja', account_id: account.id };
  } catch (e) {
    await db.prepare('DELETE FROM stripe_subscription_events WHERE event_id = ?').bind(eventId).run().catch(() => undefined);
    throw e;
  }
}

/** Koniec bieżącego opłaconego okresu z linii faktury (epoch → ISO). */
async function storeRegistrationPeriodEnd(env: Env, subscriptionId: string, invoice: StripeInvoice): Promise<void> {
  const endEpoch = invoice.lines?.data?.[0]?.period?.end;
  if (typeof endEpoch !== 'number' || !Number.isFinite(endEpoch)) return;
  await env.DB
    .prepare('UPDATE ecosystem_accounts SET registration_period_end = ?, updated_at = ? WHERE stripe_subscription_id = ?')
    .bind(new Date(endEpoch * 1000).toISOString(), new Date().toISOString(), subscriptionId)
    .run();
}
