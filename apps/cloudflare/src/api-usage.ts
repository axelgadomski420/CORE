import { nowIso } from './db.js';
import { FREE_QUOTA_LIMITS, freeQuotaStatus } from './free-quota.js';
import { providerDailyCeiling } from './free-budget.js';
import { smsConfigured, smsUsage } from './phone-sms.js';
import type { Env } from './providers.js';

/**
 * ZUŻYCIE API — prawdziwe liczby dla panelu admina i narzędzi
 * czatu ownera (przyrost 0.71.0, polecenie właściciela
 * 2026-12-30 09:05: „Chciałbym widzieć ile api zużywam
 * i czego"; 09:06: panel klasy mainstream; 09:09: panel + czat
 * = jedno źródło danych).
 *
 * Źródła — wyłącznie istniejące liczniki, zero szacunków:
 *  - provider_quota_windows (0033): wywołania i tokeny wejścia
 *    per dostawca z okien strażnika darmowych limitów — te same
 *    liczby, które widzi budżet (src/free-budget.ts) i na
 *    których strażnik podejmuje decyzje o odcięciu.
 *  - provider_model_usage_daily (0053): per dostawca + model —
 *    wywołania, tokeny wejścia/wyjścia, błędy i odmowy 429
 *    dostawcy, zapisywane w bramce wyjściowej (src/egress.ts)
 *    obok licznika strażnika. Licznik działa od 0.71.0; okres
 *    wcześniejszy raportuje models_since = null i panel mówi
 *    wprost „brak danych per model" zamiast cokolwiek wymyślać.
 *  - sms_attempts (0051): rozpoczęcia wysyłki kodów SMS wobec
 *    limitu puli Firebase (10/dobę).
 *  - phone_registry + call_log (0050): rejestr numerów
 *    i rozmowy w aplikacji.
 *
 * Procent dziennego limitu liczy się do sufitu strażnika
 * (providerDailyCeiling z free-budget: kapa RPD albo sufit
 * RPM × 1440) — podstawa (basis) jedzie w odpowiedzi, żeby
 * panel mógł ją nazwać, a nie udawać obietnicę dostawcy.
 */

function dayKeyTz(d: Date, tz: string): string {
  if (tz === 'UTC') return d.toISOString().slice(0, 10);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 24 * 3600_000);
}

// ------------------------------------------------------------ zapis per model

export type ModelUsageOutcome = 'ok' | 'error' | 'rate_limited';

/** Zapis jednego wywołania czatu do licznika per model.
 * Wołana z bramki wyjściowej obok recordFreeQuotaUsage —
 * best-effort z definicji: awaria licznika nigdy nie wywraca
 * odpowiedzi modelu (wywołujący łapie błąd). */
export async function recordProviderModelUsage(
  db: D1Database,
  input: { provider: string; model: string; tokensIn?: number; tokensOut?: number; outcome: ModelUsageOutcome; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const day = utcDay(now);
  const ts = nowIso();
  const isError = input.outcome !== 'ok';
  const isRate = input.outcome === 'rate_limited';
  await db
    .prepare(
      `INSERT INTO provider_model_usage_daily (provider, model, day, calls, tokens_in, tokens_out, errors, rate_limited, last_rate_limited_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, model, day) DO UPDATE SET
         calls = calls + excluded.calls,
         tokens_in = tokens_in + excluded.tokens_in,
         tokens_out = tokens_out + excluded.tokens_out,
         errors = errors + excluded.errors,
         rate_limited = rate_limited + excluded.rate_limited,
         last_rate_limited_at = COALESCE(excluded.last_rate_limited_at, provider_model_usage_daily.last_rate_limited_at),
         updated_at = excluded.updated_at`,
    )
    .bind(
      input.provider,
      input.model,
      day,
      input.outcome === 'ok' ? 1 : 0,
      Math.max(0, Math.floor(input.tokensIn ?? 0)),
      Math.max(0, Math.floor(input.tokensOut ?? 0)),
      isError ? 1 : 0,
      isRate ? 1 : 0,
      isRate ? now.toISOString() : null,
      ts,
    )
    .run();
}

// ------------------------------------------------------------ raport zużycia

export interface UsagePeriod {
  calls: number;
  tokens_in: number;
}

export interface ModelPeriod extends UsagePeriod {
  tokens_out: number;
  errors: number;
  rate_limited: number;
}

export interface ProviderUsageRow {
  provider: string;
  day_tz: string;
  daily_limit_requests: number;
  daily_limit_basis: 'rpd_cap' | 'rpm_ceiling';
  periods: { today: UsagePeriod & { percent_of_daily_limit: number }; days7: UsagePeriod; days30: UsagePeriod };
  errors: { today: number; days7: number; days30: number };
  rate_limited: { today: number; days7: number; days30: number };
  last_rate_limited_at: string | null;
  blocked_until: string | null;
  block_reason: string | null;
  models_available: boolean;
  models: { model: string; periods: { today: ModelPeriod; days7: ModelPeriod; days30: ModelPeriod } }[];
}

export interface ApiUsageReport {
  generated_at: string;
  /** Pierwszy dzień z danymi per model (NULL = licznik per
   * model jeszcze niczego nie zapisał; działa od 0.71.0). */
  models_since: string | null;
  providers: ProviderUsageRow[];
  totals: {
    today: UsagePeriod & { errors: number; rate_limited: number };
    days7: UsagePeriod & { errors: number; rate_limited: number };
    days30: UsagePeriod & { errors: number; rate_limited: number };
  };
  last_rate_limited_at: string | null;
  sms: { configured: boolean; sent_last_24h: number; limit_per_day: number };
  phones: { accounts_with_number: number; reachable: number; declared: number; calls_today: number; voice_seconds_today: number };
}

const emptyModelPeriod = (): ModelPeriod => ({ calls: 0, tokens_in: 0, tokens_out: 0, errors: 0, rate_limited: 0 });

export async function apiUsageReport(db: D1Database, env: Env, now: Date = new Date()): Promise<ApiUsageReport> {
  const statuses = await freeQuotaStatus(db, now).catch(() => []);
  const statusByProvider = new Map(statuses.filter((s) => !s.provider.includes('/')).map((s) => [s.provider, s]));

  // Wiersze per model z ostatnich 30 dni (dzień UTC) — jedno
  // zapytanie, agregacja w pamięci.
  interface ModelRow { provider: string; model: string; day: string; calls: number; tokens_in: number; tokens_out: number; errors: number; rate_limited: number }
  const modelRows = await db
    .prepare('SELECT provider, model, day, calls, tokens_in, tokens_out, errors, rate_limited FROM provider_model_usage_daily WHERE day >= ?')
    .bind(utcDay(addDays(now, -29)))
    .all<ModelRow>()
    .catch(() => ({ results: [] as ModelRow[] }));
  const modelsSinceRow = await db
    .prepare('SELECT MIN(day) AS d FROM provider_model_usage_daily')
    .first<{ d: string | null }>()
    .catch(() => null);
  const modelsSince = modelsSinceRow?.d ?? null;

  const todayUtc = utcDay(now);
  const cutoff7Utc = utcDay(addDays(now, -6));
  const inPeriod = (day: string, period: 'today' | 'days7' | 'days30') => (period === 'today' ? day === todayUtc : period === 'days7' ? day >= cutoff7Utc : true);

  const lastRateByProvider = new Map<string, string>();
  {
    const rows = await db
      .prepare('SELECT provider, MAX(last_rate_limited_at) AS last_at FROM provider_model_usage_daily WHERE last_rate_limited_at IS NOT NULL GROUP BY provider')
      .all<{ provider: string; last_at: string }>()
      .catch(() => ({ results: [] as { provider: string; last_at: string }[] }));
    for (const r of rows.results) lastRateByProvider.set(r.provider, r.last_at);
  }

  const providers: ProviderUsageRow[] = [];
  const totals = {
    today: { calls: 0, tokens_in: 0, errors: 0, rate_limited: 0 },
    days7: { calls: 0, tokens_in: 0, errors: 0, rate_limited: 0 },
    days30: { calls: 0, tokens_in: 0, errors: 0, rate_limited: 0 },
  };

  for (const [provider, limits] of Object.entries(FREE_QUOTA_LIMITS)) {
    const status = statusByProvider.get(provider);
    const todayKey = dayKeyTz(now, limits.dayTz);
    const todayRow = await db
      .prepare("SELECT calls, tokens_in FROM provider_quota_windows WHERE provider = ? AND window_kind = 'day' AND window_key = ?")
      .bind(provider, todayKey)
      .first<{ calls: number; tokens_in: number }>()
      .catch(() => null);
    const sumPeriod = async (cutoffKey: string): Promise<UsagePeriod> => {
      const row = await db
        .prepare("SELECT COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(tokens_in), 0) AS tokens_in FROM provider_quota_windows WHERE provider = ? AND window_kind = 'day' AND window_key >= ?")
        .bind(provider, cutoffKey)
        .first<{ calls: number; tokens_in: number }>()
        .catch(() => null);
      return { calls: row?.calls ?? 0, tokens_in: row?.tokens_in ?? 0 };
    };
    const days7 = await sumPeriod(dayKeyTz(addDays(now, -6), limits.dayTz));
    const days30 = await sumPeriod(dayKeyTz(addDays(now, -29), limits.dayTz));
    const ceiling = providerDailyCeiling(provider, limits);
    const todayCalls = status?.calls_today ?? todayRow?.calls ?? 0;
    const today: UsagePeriod & { percent_of_daily_limit: number } = {
      calls: todayCalls,
      tokens_in: todayRow?.tokens_in ?? 0,
      percent_of_daily_limit: ceiling.requests > 0 ? Math.round((todayCalls / ceiling.requests) * 1000) / 10 : 0,
    };

    // Modele i błędy tego dostawcy z licznika per model.
    const rows = modelRows.results.filter((r) => r.provider === provider);
    const modelMap = new Map<string, { model: string; periods: { today: ModelPeriod; days7: ModelPeriod; days30: ModelPeriod } }>();
    const errors = { today: 0, days7: 0, days30: 0 };
    const rate = { today: 0, days7: 0, days30: 0 };
    for (const r of rows) {
      let entry = modelMap.get(r.model);
      if (!entry) {
        entry = { model: r.model, periods: { today: emptyModelPeriod(), days7: emptyModelPeriod(), days30: emptyModelPeriod() } };
        modelMap.set(r.model, entry);
      }
      for (const period of ['today', 'days7', 'days30'] as const) {
        if (!inPeriod(r.day, period)) continue;
        const p = entry.periods[period];
        p.calls += r.calls;
        p.tokens_in += r.tokens_in;
        p.tokens_out += r.tokens_out;
        p.errors += r.errors;
        p.rate_limited += r.rate_limited;
        errors[period] += r.errors;
        rate[period] += r.rate_limited;
      }
    }

    providers.push({
      provider,
      day_tz: limits.dayTz,
      daily_limit_requests: ceiling.requests,
      daily_limit_basis: ceiling.basis,
      periods: { today, days7, days30 },
      errors,
      rate_limited: rate,
      last_rate_limited_at: lastRateByProvider.get(provider) ?? null,
      blocked_until: status?.blocked_until ?? null,
      block_reason: status?.block_reason ?? null,
      models_available: rows.length > 0,
      models: [...modelMap.values()].sort((a, b) => b.periods.days30.calls + b.periods.days30.errors - (a.periods.days30.calls + a.periods.days30.errors)),
    });

    totals.today.calls += today.calls;
    totals.today.tokens_in += today.tokens_in;
    totals.days7.calls += days7.calls;
    totals.days7.tokens_in += days7.tokens_in;
    totals.days30.calls += days30.calls;
    totals.days30.tokens_in += days30.tokens_in;
    totals.today.errors += errors.today;
    totals.today.rate_limited += rate.today;
    totals.days7.errors += errors.days7;
    totals.days7.rate_limited += rate.days7;
    totals.days30.errors += errors.days30;
    totals.days30.rate_limited += rate.days30;
  }

  providers.sort((a, b) => b.periods.today.percent_of_daily_limit - a.periods.today.percent_of_daily_limit);
  const lastRateAll = [...lastRateByProvider.values()].sort().pop() ?? null;

  const sms = await smsUsage(db).catch(() => ({ sent_last_24h: 0, limit_per_day: 10 }));
  const phones = await phoneStats(db, now).catch(() => ({ accounts_with_number: 0, reachable: 0, declared: 0, calls_today: 0, voice_seconds_today: 0 }));

  return {
    generated_at: now.toISOString(),
    models_since: modelsSince,
    providers,
    totals,
    last_rate_limited_at: lastRateAll,
    sms: { configured: smsConfigured(env), sent_last_24h: sms.sent_last_24h, limit_per_day: sms.limit_per_day },
    phones,
  };
}

async function phoneStats(db: D1Database, now: Date): Promise<ApiUsageReport['phones']> {
  const total = await db.prepare('SELECT COUNT(*) AS n FROM phone_registry').first<{ n: number }>();
  const reachable = await db.prepare("SELECT COUNT(*) AS n FROM phone_registry WHERE status = 'reachable'").first<{ n: number }>();
  const declared = await db.prepare("SELECT COUNT(*) AS n FROM phone_registry WHERE status = 'declared'").first<{ n: number }>();
  const dayStart = `${utcDay(now)}T00:00:00`;
  const calls = await db
    .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(duration_s), 0) AS secs FROM call_log WHERE created_at >= ?')
    .bind(dayStart)
    .first<{ n: number; secs: number }>();
  return {
    accounts_with_number: total?.n ?? 0,
    reachable: reachable?.n ?? 0,
    declared: declared?.n ?? 0,
    calls_today: calls?.n ?? 0,
    voice_seconds_today: calls?.secs ?? 0,
  };
}

// ------------------------------------------------------------ przegląd panelu

export interface AdminOverview {
  generated_at: string;
  accounts: { total: number; new_today: number; full: number; free: number };
  calls: { today: number; missed_today: number; voice_seconds_today: number };
  api: { calls_today: number; tokens_in_today: number; errors_today: number; rate_limited_today: number; last_rate_limited_at: string | null; providers_near_limit: number };
  integrations: { tool_name: string; description: string | null; status: string; last_call_status: string | null; last_http_status: number | null; last_call_at: string | null }[];
  deploy_packages_pending: { count: number; items: { script_name: string; created_at: string }[] };
  series14: { day: string; api_calls: number; registrations: number }[];
}

export async function adminOverview(db: D1Database, env: Env, organizationId: string, now: Date = new Date()): Promise<AdminOverview> {
  const dayStart = `${utcDay(now)}T00:00:00`;
  const accountsRow = await db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_today,
              SUM(CASE WHEN registration_stage = 'full' THEN 1 ELSE 0 END) AS full_count,
              SUM(CASE WHEN registration_stage = 'free' THEN 1 ELSE 0 END) AS free_count
       FROM ecosystem_accounts WHERE status != 'deleted'`,
    )
    .bind(dayStart)
    .first<{ total: number; new_today: number | null; full_count: number | null; free_count: number | null }>()
    .catch(() => null);
  const callsRow = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(duration_s), 0) AS secs,
              SUM(CASE WHEN status = 'missed' THEN 1 ELSE 0 END) AS missed
       FROM call_log WHERE created_at >= ?`,
    )
    .bind(dayStart)
    .first<{ n: number; secs: number; missed: number | null }>()
    .catch(() => null);

  const usage = await apiUsageReport(db, env, now);
  const integrations = await db
    .prepare(
      `SELECT i.tool_name, i.description, i.status,
              (SELECT tc.status FROM core_tool_calls tc WHERE tc.integration_id = i.id ORDER BY tc.created_at DESC LIMIT 1) AS last_call_status,
              (SELECT tc.http_status FROM core_tool_calls tc WHERE tc.integration_id = i.id ORDER BY tc.created_at DESC LIMIT 1) AS last_http_status,
              (SELECT tc.created_at FROM core_tool_calls tc WHERE tc.integration_id = i.id ORDER BY tc.created_at DESC LIMIT 1) AS last_call_at
       FROM core_integrations i WHERE i.organization_id = ? ORDER BY i.tool_name ASC LIMIT 50`,
    )
    .bind(organizationId)
    .all<AdminOverview['integrations'][number]>()
    .catch(() => ({ results: [] as AdminOverview['integrations'] }));

  const packages = await db
    .prepare("SELECT script_name, created_at FROM cloudflare_deploy_packages WHERE organization_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 5")
    .bind(organizationId)
    .all<{ script_name: string; created_at: string }>()
    .catch(() => ({ results: [] as { script_name: string; created_at: string }[] }));
  const packagesCount = await db
    .prepare("SELECT COUNT(*) AS n FROM cloudflare_deploy_packages WHERE organization_id = ? AND status = 'pending'")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);

  // Serie 14 dni: wywołania API z dziennych okien strażnika
  // (klucz dnia wg strefy dostawcy — data kalendarzowa okna,
  // sumowana po dostawcach) + rejestracje z created_at kont.
  const apiByDay = new Map<string, number>();
  {
    const providerKeys = Object.keys(FREE_QUOTA_LIMITS);
    const placeholders = providerKeys.map(() => '?').join(',');
    const rows = await db
      .prepare(`SELECT window_key, COALESCE(SUM(calls), 0) AS calls FROM provider_quota_windows WHERE window_kind = 'day' AND provider IN (${placeholders}) GROUP BY window_key`)
      .bind(...providerKeys)
      .all<{ window_key: string; calls: number }>()
      .catch(() => ({ results: [] as { window_key: string; calls: number }[] }));
    for (const r of rows.results) apiByDay.set(r.window_key, r.calls);
  }
  const regByDay = new Map<string, number>();
  {
    const rows = await db
      .prepare('SELECT substr(created_at, 1, 10) AS d, COUNT(*) AS n FROM ecosystem_accounts WHERE created_at >= ? GROUP BY d')
      .bind(`${utcDay(addDays(now, -14))}T00:00:00`)
      .all<{ d: string; n: number }>()
      .catch(() => ({ results: [] as { d: string; n: number }[] }));
    for (const r of rows.results) regByDay.set(r.d, r.n);
  }
  const series14: AdminOverview['series14'] = [];
  for (let i = 13; i >= 0; i--) {
    const day = utcDay(addDays(now, -i));
    series14.push({ day, api_calls: apiByDay.get(day) ?? 0, registrations: regByDay.get(day) ?? 0 });
  }

  return {
    generated_at: now.toISOString(),
    accounts: {
      total: accountsRow?.total ?? 0,
      new_today: accountsRow?.new_today ?? 0,
      full: accountsRow?.full_count ?? 0,
      free: accountsRow?.free_count ?? 0,
    },
    calls: { today: callsRow?.n ?? 0, missed_today: callsRow?.missed ?? 0, voice_seconds_today: callsRow?.secs ?? 0 },
    api: {
      calls_today: usage.totals.today.calls,
      tokens_in_today: usage.totals.today.tokens_in,
      errors_today: usage.totals.today.errors,
      rate_limited_today: usage.totals.today.rate_limited,
      last_rate_limited_at: usage.last_rate_limited_at,
      providers_near_limit: usage.providers.filter((p) => p.periods.today.percent_of_daily_limit >= 80).length,
    },
    integrations: integrations.results,
    deploy_packages_pending: { count: packagesCount?.n ?? 0, items: packages.results },
    series14,
  };
}

// ------------------------------------------------------------ użytkownicy

export interface AdminUserRow {
  public_id: number | null;
  display_name: string;
  email: string;
  stage: 'free' | 'full';
  account_status: string;
  phone_status: 'reachable' | 'declared' | 'brak';
  phone_masked: string | null;
  created_at: string;
  last_activity_at: string | null;
}

export async function adminUsers(
  db: D1Database,
  opts: { q?: string; page?: number; pageSize?: number },
): Promise<{ total: number; page: number; page_size: number; items: AdminUserRow[] }> {
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize ?? 25)));
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const q = (opts.q ?? '').trim();
  const where = q ? "WHERE a.status != 'deleted' AND (a.display_name LIKE ? OR a.email LIKE ? OR CAST(a.public_id AS TEXT) = ?)" : "WHERE a.status != 'deleted'";
  const params: unknown[] = q ? [`%${q}%`, `%${q}%`, q] : [];
  const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM ecosystem_accounts a ${where}`).bind(...params).first<{ n: number }>();
  const rows = await db
    .prepare(
      `SELECT a.public_id, a.display_name, a.email, a.registration_stage, a.status, a.created_at,
              p.phone_e164, p.status AS phone_status,
              (SELECT MAX(s.last_used_at) FROM ecosystem_sessions s WHERE s.account_id = a.id) AS last_activity_at
       FROM ecosystem_accounts a
       LEFT JOIN phone_registry p ON p.account_id = a.id
       ${where}
       ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(...params, pageSize, (page - 1) * pageSize)
    .all<{ public_id: number | null; display_name: string; email: string; registration_stage: string; status: string; created_at: string; phone_e164: string | null; phone_status: string | null; last_activity_at: string | null }>();
  return {
    total: totalRow?.n ?? 0,
    page,
    page_size: pageSize,
    items: rows.results.map((r) => ({
      public_id: r.public_id,
      display_name: r.display_name,
      email: r.email,
      stage: r.registration_stage === 'full' ? ('full' as const) : ('free' as const),
      account_status: r.status,
      phone_status: r.phone_status === 'reachable' ? ('reachable' as const) : r.phone_status === 'declared' ? ('declared' as const) : ('brak' as const),
      phone_masked: r.phone_e164 ? `•••${r.phone_e164.slice(-3)}` : null,
      created_at: r.created_at,
      last_activity_at: r.last_activity_at,
    })),
  };
}

// ------------------------------------------------------------ połączenia

export interface AdminCallRow {
  id: string;
  created_at: string;
  public_id: number | null;
  direction: string;
  persona: string;
  kind: string;
  status: string;
  duration_s: number | null;
  transferred_to: string | null;
}

export async function adminCalls(
  db: D1Database,
  opts: { period?: 'today' | '7d'; persona?: string; missedOnly?: boolean; page?: number; pageSize?: number; now?: Date },
): Promise<{ total: number; page: number; page_size: number; items: AdminCallRow[] }> {
  const now = opts.now ?? new Date();
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize ?? 25)));
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const since = opts.period === '7d' ? addDays(now, -7).toISOString() : `${utcDay(now)}T00:00:00`;
  const conditions = ['cl.created_at >= ?'];
  const params: unknown[] = [since];
  if (opts.persona === 'core' || opts.persona === 'halo') {
    conditions.push('cl.persona = ?');
    params.push(opts.persona);
  }
  if (opts.missedOnly) conditions.push("cl.status = 'missed'");
  const where = conditions.join(' AND ');
  const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM call_log cl WHERE ${where}`).bind(...params).first<{ n: number }>();
  const rows = await db
    .prepare(
      `SELECT cl.id, cl.created_at, cl.direction, cl.persona, cl.kind, cl.status, cl.duration_s, cl.transferred_to, a.public_id
       FROM call_log cl LEFT JOIN ecosystem_accounts a ON a.id = cl.account_id
       WHERE ${where} ORDER BY cl.created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(...params, pageSize, (page - 1) * pageSize)
    .all<AdminCallRow>();
  return { total: totalRow?.n ?? 0, page, page_size: pageSize, items: rows.results };
}
