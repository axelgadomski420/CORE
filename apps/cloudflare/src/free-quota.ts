import { nowIso } from './db.js';

/**
 * HARD STOP darmowych limitów (wymóg właściciela 2026-12-16):
 * a deterministic per-provider counter of FREE-tier usage in D1.
 * When a provider reaches its free limit, it is CUT OFF until the
 * window resets (state row with block_reason
 * 'quota_free_exhausted') — the router then serves the next free
 * candidate. There is NO path from this guard to a paid call: the
 * guard only ever blocks, and the registry's free-only rule keeps
 * paid entries disabled independently.
 *
 * Enforcement point: src/egress.ts callChatCompletion — the single
 * choke point every HTTP model call travels — checks BEFORE any
 * network work and records usage after a completed call. A call
 * that would cross the limit never leaves the machine (the unit
 * tests prove the block happens before fetch).
 *
 * Limits and their sources (2026-12-16):
 *  - nvidia: ~40 requests/min on the free Developer Program key
 *    under API Trial Terms (custom.nvidia connector doc, verified
 *    live 2026-12-16).
 *  - groq: free-tier per-model daily caps live in the llm pool
 *    (src/llm-optimizer.ts); this guard adds the provider-level
 *    minute ceiling and the PACING rule the sealed benchmark
 *    measured: parallel Groq free calls eat HTTP 429 (15/25 and
 *    9/25 first-run failures), sequential calls with gaps eat
 *    none — so Groq calls are spaced by minIntervalMs.
 *  - gemini: Google's official rate-limits page (crawled
 *    2026-12-16) measures the free tier in RPM / TPM (input) /
 *    RPD per PROJECT, RPD resetting at midnight Pacific; the page
 *    no longer publishes a static table for the Flash text
 *    models (per-project values live in AI Studio), so the
 *    numbers here are CORE's own conservative safety caps, NOT
 *    Google figures: 15 RPM and 500 RPD per model line, accounted
 *    provider-wide at 1000 RPD for the two registered Flash
 *    models. The owner asked about "monthly tokens": the Gemini
 *    free tier has NO monthly token pool — it is rate windows
 *    (minute/day), which is exactly what this guard counts.
 *  - openrouter: `:free` endpoints carry low global free caps;
 *    conservative CORE caps below.
 *  - mistral: a plain minute ceiling; the account is currently
 *    billing-blocked (HTTP 402) anyway, so the cap is a seatbelt,
 *    not the constraint.
 *  - workers-ai: not counted here — the platform neuron budget
 *    (WORKERS_AI_NEURONS_DAILY_LIMIT, CF-7/CF-27) is its hard
 *    stop already.
 */

export interface FreeQuotaLimits {
  /** Requests per minute ceiling (provider-wide), or null. */
  rpm: number | null;
  /** Requests per day ceiling (provider-wide), or null. */
  rpd: number | null;
  /** Minimum spacing between calls (pacing), ms. 0 = none. */
  minIntervalMs: number;
  /** IANA timezone whose calendar day bounds the RPD window. */
  dayTz: string;
}

export const FREE_QUOTA_LIMITS: Record<string, FreeQuotaLimits> = {
  groq: { rpm: 30, rpd: null, minIntervalMs: 1200, dayTz: 'UTC' },
  nvidia: { rpm: 40, rpd: null, minIntervalMs: 0, dayTz: 'UTC' },
  // gemini: po democji 0.48.0 (2026-12-22) wiersz był pasem
  // ewidencyjnym mierzącym zero wywołań; od przywrócenia
  // 0.49.0 tego samego dnia (klucz AI Studio właściciela
  // zweryfikowany na żywo) pas ZNÓW JEST ŻYWYM HAMULCEM
  // trasy Gemini — to on trzyma twardy stop, gdy API nie
  // raportuje tieru klucza. mistral: wiersz ZOSTAJE po
  // democji 0.48.0 wyłącznie jako pas ewidencyjny strażnika
  // (trasa zdjęta, mierzy zero wywołań) — wzór wiersza qwen
  // z 0.47.0 poniżej.
  gemini: { rpm: 15, rpd: 1000, minIntervalMs: 0, dayTz: 'America/Los_Angeles' },
  openrouter: { rpm: 20, rpd: 50, minIntervalMs: 0, dayTz: 'UTC' },
  mistral: { rpm: 30, rpd: null, minIntervalMs: 0, dayTz: 'UTC' },
  // qwen (Alibaba Model Studio / DashScope): the row SURVIVES
  // the 0.47.0 demotion (2026-12-22) as a provider-level minute
  // seatbelt ONLY. The Qwen CHAT route it originally guarded is
  // gone (no verified Free Quota row for the chat models — see
  // src/egress.ts QWEN_CHAT_MODELS), and the verified Alibaba
  // entries of 0.47.0 are executive reserve with no egress
  // shape, so today this row meters nothing and exists so the
  // provider stays inside the guard's accounting/status
  // surface for the future DashScope adapter increment. It is
  // NOT a usage cap for the reserve entries — a cap without
  // calls would pretend consumption that does not exist.
  qwen: { rpm: 60, rpd: null, minIntervalMs: 0, dayTz: 'UTC' },
};

/** Per-MODEL free caps, keyed `provider/model`, for models whose
 * free quota is far tighter than their provider's. Jedyny wpis:
 * gemini-4-hydrogen — historyczna głowa piramidy. Po
 * przywróceniu Gemini (0.49.0, 2026-12-22) hydrogen NIE
 * wraca do rejestru ani do żadnej trasy (głową zostaje
 * Nemotron 3 Ultra), więc kap zostaje pasem strażniczym dla
 * identyfikatora, którego CORE nie woła — mierzy zero
 * wywołań, a gdyby identyfikator kiedykolwiek wrócił do
 * fortecy, jego twardy stop już stoi.
 * Google's docs publish NO static rate table for this model
 * (per-project values live in AI Studio); a measured project
 * console (November 2026) showed 5 RPM / 250k TPM / 20 RPD, and
 * those measured values are the caps below until the owner's own
 * AI Studio page says otherwise. */
export const MODEL_FREE_QUOTA_LIMITS: Record<string, FreeQuotaLimits> = {
  'gemini/gemini-4-hydrogen': { rpm: 5, rpd: 20, minIntervalMs: 0, dayTz: 'America/Los_Angeles' },
};

export type QuotaBlockReason = 'quota_free_exhausted' | 'quota_pacing';

export interface QuotaDecision {
  allowed: boolean;
  reason?: QuotaBlockReason;
  /** When the block lifts (ISO), for quota_free_exhausted. */
  blockedUntil?: string;
  /** Suggested wait before retrying THIS provider, for pacing. */
  retryAfterMs?: number;
}

interface QuotaStateRow {
  last_call_at: string | null;
  blocked_until: string | null;
  block_reason: string | null;
}

function minuteKey(d: Date): string {
  return d.toISOString().slice(0, 16); // YYYY-MM-DDTHH:MM (UTC)
}

function dayKey(d: Date, tz: string): string {
  if (tz === 'UTC') return d.toISOString().slice(0, 10);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Start (UTC instant) of the next calendar day in tz after the
 * day containing d. Computed by formatting d in tz, taking the
 * next local date, and resolving that local midnight back to UTC
 * with the zone offset at that approximate instant — accurate to
 * the minute, which is all a quota reset needs. */
function nextDayStartUtc(d: Date, tz: string): Date {
  if (tz === 'UTC') {
    const out = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
    return out;
  }
  const key = dayKey(d, tz); // YYYY-MM-DD in tz
  const [y, m, dd] = key.split('-').map(Number) as [number, number, number];
  const nextLocal = new Date(Date.UTC(y, m - 1, dd + 1));
  // Offset of tz at that approximate instant:
  const probe = new Date(nextLocal.getTime());
  const tzParts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(probe);
  const get = (t: string) => Number(tzParts.find((p) => p.type === t)?.value ?? '0');
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  const offsetMs = asUtc - probe.getTime();
  return new Date(nextLocal.getTime() - offsetMs);
}

async function windowCalls(db: D1Database, provider: string, kind: 'minute' | 'day', key: string): Promise<number> {
  const row = await db
    .prepare('SELECT calls FROM provider_quota_windows WHERE provider = ? AND window_kind = ? AND window_key = ?')
    .bind(provider, kind, key)
    .first<{ calls: number }>();
  return row?.calls ?? 0;
}

async function setBlock(db: D1Database, provider: string, until: Date): Promise<void> {
  await db
    .prepare(
      `INSERT INTO provider_quota_state (provider, last_call_at, blocked_until, block_reason, updated_at)
       VALUES (?, NULL, ?, 'quota_free_exhausted', ?)
       ON CONFLICT (provider) DO UPDATE SET blocked_until = excluded.blocked_until, block_reason = 'quota_free_exhausted', updated_at = excluded.updated_at`,
    )
    .bind(provider, until.toISOString(), nowIso())
    .run();
}

async function checkScope(db: D1Database, scope: string, limits: FreeQuotaLimits, now: Date): Promise<QuotaDecision> {
  const state = await db
    .prepare('SELECT last_call_at, blocked_until, block_reason FROM provider_quota_state WHERE provider = ?')
    .bind(scope)
    .first<QuotaStateRow>()
    .catch(() => null);
  if (state?.blocked_until && new Date(state.blocked_until).getTime() > now.getTime()) {
    return { allowed: false, reason: 'quota_free_exhausted', blockedUntil: state.blocked_until };
  }
  if (limits.rpm !== null) {
    const calls = await windowCalls(db, scope, 'minute', minuteKey(now));
    if (calls >= limits.rpm) {
      const until = new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 60_000);
      await setBlock(db, scope, until);
      return { allowed: false, reason: 'quota_free_exhausted', blockedUntil: until.toISOString() };
    }
  }
  if (limits.rpd !== null) {
    const calls = await windowCalls(db, scope, 'day', dayKey(now, limits.dayTz));
    if (calls >= limits.rpd) {
      const until = nextDayStartUtc(now, limits.dayTz);
      await setBlock(db, scope, until);
      return { allowed: false, reason: 'quota_free_exhausted', blockedUntil: until.toISOString() };
    }
  }
  if (limits.minIntervalMs > 0 && state?.last_call_at) {
    const elapsed = now.getTime() - new Date(state.last_call_at).getTime();
    if (elapsed < limits.minIntervalMs) {
      return { allowed: false, reason: 'quota_pacing', retryAfterMs: limits.minIntervalMs - elapsed };
    }
  }
  return { allowed: true };
}

/** The HARD STOP check. Purely deterministic: same counters in,
 * same decision out. Returns allowed for providers without a
 * configured limit and whenever the quota tables are absent
 * (hand-built test envs) — the guard never invents a block. When
 * a model is named, its per-model caps (MODEL_FREE_QUOTA_LIMITS)
 * are checked after the provider's, in their own window scope. */
export async function checkFreeQuota(db: D1Database, provider: string, now: Date = new Date(), model?: string): Promise<QuotaDecision> {
  const limits = FREE_QUOTA_LIMITS[provider];
  if (limits) {
    const decision = await checkScope(db, provider, limits, now);
    if (!decision.allowed) return decision;
  }
  if (model) {
    const modelLimits = MODEL_FREE_QUOTA_LIMITS[`${provider}/${model}`];
    if (modelLimits) return checkScope(db, `${provider}/${model}`, modelLimits, now);
  }
  return { allowed: true };
}

async function recordScope(db: D1Database, scope: string, limits: FreeQuotaLimits, tokensIn: number, now: Date): Promise<void> {
  const ts = nowIso();
  const upsert = async (kind: 'minute' | 'day', key: string) => {
    await db
      .prepare(
        `INSERT INTO provider_quota_windows (provider, window_kind, window_key, calls, tokens_in, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (provider, window_kind, window_key) DO UPDATE SET calls = calls + 1, tokens_in = tokens_in + excluded.tokens_in, updated_at = excluded.updated_at`,
      )
      .bind(scope, kind, key, Math.max(0, Math.floor(tokensIn)), ts)
      .run();
  };
  await upsert('minute', minuteKey(now));
  await upsert('day', dayKey(now, limits.dayTz));
  await db
    .prepare(
      `INSERT INTO provider_quota_state (provider, last_call_at, blocked_until, block_reason, updated_at)
       VALUES (?, ?, NULL, NULL, ?)
       ON CONFLICT (provider) DO UPDATE SET last_call_at = excluded.last_call_at, updated_at = excluded.updated_at`,
    )
    .bind(scope, now.toISOString(), ts)
    .run();
}

/** Record one completed provider call: minute + day windows and
 * the pacing timestamp, in the provider scope and — when the
 * model carries its own caps — in the model scope too. Called
 * AFTER the call completes (a call that never happened consumes
 * no quota beyond the provider's own error accounting
 * elsewhere). */
export async function recordFreeQuotaUsage(db: D1Database, provider: string, tokensIn: number, now: Date = new Date(), model?: string): Promise<void> {
  const limits = FREE_QUOTA_LIMITS[provider];
  if (limits) await recordScope(db, provider, limits, tokensIn, now);
  if (model) {
    const modelLimits = MODEL_FREE_QUOTA_LIMITS[`${provider}/${model}`];
    if (modelLimits) await recordScope(db, `${provider}/${model}`, modelLimits, tokensIn, now);
  }
}

export interface ProviderQuotaStatus {
  provider: string;
  limits: FreeQuotaLimits;
  calls_last_minute: number;
  calls_today: number;
  /** Calls left in the current minute window (null = no RPM cap). */
  remaining_minute: number | null;
  /** Calls left in the current day window (null = no RPD cap). */
  remaining_day: number | null;
  /** When the binding window next resets (ISO): the active block's
   * end when cut off, else the day-window rollover when an RPD cap
   * exists, else the next minute boundary. The admin panel shows
   * this as "reset o …" — computed here so the panel never guesses. */
  resets_at: string;
  blocked_until: string | null;
  block_reason: string | null;
}

/** Admin/status view: today's and this minute's consumption per
 * guarded provider plus any active hard-stop block. */
export async function freeQuotaStatus(db: D1Database, now: Date = new Date()): Promise<ProviderQuotaStatus[]> {
  const out: ProviderQuotaStatus[] = [];
  for (const [provider, limits] of Object.entries({ ...FREE_QUOTA_LIMITS, ...MODEL_FREE_QUOTA_LIMITS })) {
    const state = await db
      .prepare('SELECT blocked_until, block_reason FROM provider_quota_state WHERE provider = ?')
      .bind(provider)
      .first<{ blocked_until: string | null; block_reason: string | null }>()
      .catch(() => null);
    const callsMinute = await windowCalls(db, provider, 'minute', minuteKey(now));
    const callsDay = await windowCalls(db, provider, 'day', dayKey(now, limits.dayTz));
    const blockedUntil = state?.blocked_until ?? null;
    const nextMinute = new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 60_000).toISOString();
    out.push({
      provider,
      limits,
      calls_last_minute: callsMinute,
      calls_today: callsDay,
      remaining_minute: limits.rpm === null ? null : Math.max(0, limits.rpm - callsMinute),
      remaining_day: limits.rpd === null ? null : Math.max(0, limits.rpd - callsDay),
      resets_at: blockedUntil && new Date(blockedUntil).getTime() > now.getTime() ? blockedUntil : limits.rpd !== null ? nextDayStartUtc(now, limits.dayTz).toISOString() : nextMinute,
      blocked_until: blockedUntil,
      block_reason: state?.block_reason ?? null,
    });
  }
  return out;
}
