import { appendAudit, newId, nowIso } from './db.js';
import { brierBinary } from './forecast.js';
import type { Env } from './providers.js';

/**
 * CF-26 — the MODEL COLLECTIVE (design: docs/MODEL_COLLECTIVE.md).
 *
 * One organism, not a zoo of APIs. This module is the executable
 * registry of the collective and the Router v2 that consults it:
 *
 *  - the registry (MODEL_COLLECTIVE) names every model CORE may
 *    route to, its family of weights, its roles, its license, the
 *    secret it needs (NAME only — values never live here) and its
 *    honest caveats. An unregistered model does not exist for the
 *    router, exactly like the egress registry and the CF-7 policy
 *    gate.
 *  - the foundation is Qwen3-30B-A3B on the Workers AI binding:
 *    configured by the platform itself, with NO external key, so
 *    CORE with zero model secrets still talks and still runs
 *    missions (the emergency floor). Everything else is capacity
 *    and quality ABOVE the floor, never a condition of it.
 *  - Router v2 (planModelRoute) orders candidates per task type:
 *    role table first, then configuration, then the two learning
 *    loops — Failure Memory demotes a model in the domain it
 *    failed in, and calibration capital (settled per-model
 *    forecasts, Brier-scored) promotes models whose predictions
 *    proved out. Verification routes to a DIFFERENT family than
 *    the producer whenever the ladder allows it.
 *
 * This module decides and records; it never connects anywhere.
 * Every call still travels the CF-7 gates and the CF-8 egress
 * fortress through src/models.ts / src/core-models.ts.
 */

export type ModelFamily = 'qwen3' | 'gpt-oss' | 'deepseek' | 'glm' | 'kimi';
export type CollectiveProvider = 'workers-ai' | 'groq' | 'openrouter';
export type ModelTaskType =
  | 'chat_fast'
  | 'chat_quality'
  | 'mission'
  | 'verify'
  | 'forecast'
  | 'code'
  | 'agent_tools'
  | 'agent_long';

/** Owner rule 2026-12-16: FREE APIs and free limits only. A route
 * is 'free' when it cannot bill the owner — the Workers AI neuron
 * pool, a verified free-tier provider account (calls past the free
 * limits are rate-limited, never charged), or an OpenRouter
 * `:free` endpoint (the egress fortress refuses paid ids). A
 * 'paid' entry stands DISABLED in this registry until the owner
 * explicitly approves paid use for it — never by default, never
 * retroactively. */
export const FREE_ONLY_RULE = 'zasada darmowych API (właściciel 2026-12-16)';

export interface CollectiveModelEntry {
  key: string;
  family: ModelFamily;
  provider: CollectiveProvider;
  model: string;
  roles: readonly ModelTaskType[];
  license: string;
  /** Secret NAME the Worker needs for this entry, or null when the
   * platform binding itself is the credential (Workers AI). */
  requiresSecret: 'GROQ_API_KEY' | 'OPENROUTER_API_KEY' | null;
  /** Free/paid classification under FREE_ONLY_RULE. 'paid' entries
   * are never configured and never serve (see disabledReason). */
  access: 'free' | 'paid';
  /** Why a 'paid' entry stands disabled. Required when
   * access === 'paid', absent otherwise. */
  disabledReason?: string;
  contextTokens: number | null;
  /** List-price valuation only (USD per 1M in/out tokens); null
   * when no price is published or the traffic rides the platform
   * neuron pool. Never a billing source. */
  costUsdPer1M: { in: number; out: number } | null;
  /** The always-available foundation entry. Exactly one. */
  base?: boolean;
  notes: string;
}

export const BASE_MODEL_KEY = 'qwen3-30b-a3b@workers-ai';
export const BASE_MODEL_ID = '@cf/qwen/qwen3-30b-a3b-fp8';

export const MODEL_COLLECTIVE: readonly CollectiveModelEntry[] = [
  {
    key: BASE_MODEL_KEY,
    family: 'qwen3',
    provider: 'workers-ai',
    model: BASE_MODEL_ID,
    roles: ['chat_fast', 'mission', 'forecast', 'verify'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    base: true,
    notes:
      'PODSTAWA RODZINY (werdykt właściciela 2026-12-15): natywny hosting Workers AI — działa bez żadnego zewnętrznego klucza, w puli neuronów konta. Tryb non-thinking do szybkiej rozmowy, thinking do rozumowania. Ten sam model jest poziomem worker piramidy misji i modelem czatu płaszczyzny Workers AI.',
  },
  {
    key: 'qwq-32b@workers-ai',
    family: 'qwen3',
    provider: 'workers-ai',
    model: '@cf/qwen/qwq-32b',
    roles: ['mission', 'forecast', 'code'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    notes:
      'Linia rozumująca Qwen na platformie: poziom supervisor piramidy misji. Bez klucza, jak podstawa — rozumowanie głębokie nie wymaga zewnętrznego dostawcy.',
  },
  {
    key: 'gpt-oss-120b@workers-ai',
    family: 'gpt-oss',
    provider: 'workers-ai',
    model: '@cf/openai/gpt-oss-120b',
    roles: ['verify', 'chat_quality', 'mission'],
    license: 'Apache 2.0',
    requiresSecret: null,
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: null,
    notes:
      'Zapas rodziny na platformie i poziom coordinator piramidy: inne wagi niż podstawa Qwen, więc z definicji weryfikuje jej pracę innym zestawem wag. Bez klucza.',
  },
  {
    key: 'gpt-oss-120b@groq',
    family: 'gpt-oss',
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    roles: ['verify', 'chat_quality', 'chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.15, out: 0.6 },
    notes:
      'Zapas rodziny na najszybszej inferencji (model produkcyjny Groq, nie preview). Regulowany poziom rozumowania low/medium/high, natywne function calling. Dostęp: free tier konta właściciela (zweryfikowano na żywo 2026-12-16: wywołanie funkcyjne OK; konto free tier nie billuje — po limitach zwraca 429, nie rachunek). Cena w costUsdPer1M to wyłącznie cennik listowy do wartościowania.',
  },
  {
    key: 'gpt-oss-20b@groq',
    family: 'gpt-oss',
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    roles: ['chat_fast'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.05, out: 0.2 },
    notes: 'Szybki, tani szczebel zapasu: klasyfikacje i krótkie odpowiedzi, gdy liczy się czas.',
  },
  {
    key: 'qwen3-32b@groq',
    family: 'qwen3',
    provider: 'groq',
    model: 'qwen/qwen3-32b',
    roles: ['chat_quality', 'mission', 'code'],
    license: 'Apache 2.0',
    requiresSecret: 'GROQ_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0.29, out: 0.59 },
    notes:
      'Poziom jakościowy rodziny Qwen3 na Groq; ten sam model jest bazą fine-tuningu eksperymentu wag (OpenThoughts3/OpenR1). Katalog Groq rotuje wariantami Qwen — niedostępność zgłasza się uczciwie i drabinka idzie dalej. STAN ŻYWY 2026-12-16: model NIEobecny w katalogu konta właściciela (404 model_not_found); konto serwuje za to qwen/qwen3.8-27b (wywołania funkcyjne zweryfikowane) — podmiana identyfikatora tego wpisu wymaga osobnego przyrostu (rejestr egress + polityki czatu), do tego czasu wpis uczciwie pada na drabince.',
  },
  {
    key: 'qwen3-32b@openrouter',
    family: 'qwen3',
    provider: 'openrouter',
    model: 'qwen/qwen3-32b:free',
    roles: ['chat_quality', 'mission', 'code', 'forecast'],
    license: 'Apache 2.0',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Darmowy endpoint OpenRouter (zasada właściciela: wyłącznie :free — bramka egress odrzuca płatne identyfikatory). Endpointy :free rotują co kilka tygodni: pojemność bonusowa, nigdy fundament.',
  },
  {
    key: 'qwen3-235b@openrouter',
    family: 'qwen3',
    provider: 'openrouter',
    model: 'qwen/qwen3-235b-a22b:free',
    roles: ['mission', 'forecast', 'verify', 'code'],
    license: 'Apache 2.0',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes: 'Sufit mocy rodziny Qwen3 (235B, 22B aktywnych). Tylko :free; rotacja endpointów jak wyżej.',
  },
  {
    key: 'deepseek-r1@openrouter',
    family: 'deepseek',
    provider: 'openrouter',
    model: 'deepseek/deepseek-r1:free',
    roles: ['mission', 'forecast'],
    license: 'MIT',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Ciężka artyleria rozumowania (matematyka, dowody, głęboka analiza). Dostępność API najcieńsza z czołówki — dlatego rola specjalistyczna, nie podstawa.',
  },
  {
    key: 'glm-4.5-air@openrouter',
    family: 'glm',
    provider: 'openrouter',
    model: 'z-ai/glm-4.5-air:free',
    roles: ['agent_tools', 'mission'],
    license: 'MIT',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes: 'Specjalista agentowy/tool-use (106B, 12B aktywnych) na darmowym endpoincie OpenRouter.',
  },
  {
    key: 'kimi-k2@openrouter',
    family: 'kimi',
    provider: 'openrouter',
    model: 'moonshotai/kimi-k2:free',
    roles: ['agent_long', 'agent_tools'],
    license: 'Modified MIT',
    requiresSecret: 'OPENROUTER_API_KEY',
    access: 'free',
    contextTokens: 131_072,
    costUsdPer1M: { in: 0, out: 0 },
    notes:
      'Długie łańcuchy agentowe (1T, 32B aktywnych) — najmocniejsze sekwencje narzędziowe z kolektywu, ale jeden rozmiar i zmodyfikowana licencja: rola specjalistyczna. Dostępność :free rotuje.',
  },
];

const ENTRY_BY_KEY = new Map(MODEL_COLLECTIVE.map((e) => [e.key, e]));

export function collectiveEntry(key: string): CollectiveModelEntry | null {
  return ENTRY_BY_KEY.get(key) ?? null;
}

export function familyOfModel(provider: string, model: string): ModelFamily | null {
  const entry = MODEL_COLLECTIVE.find((e) => e.provider === provider && e.model === model);
  if (entry) return entry.family;
  // Off-registry models still get a family reading from their id,
  // so cross-verification can reason about a producer the registry
  // does not carry (e.g. a legacy tier model): the id prefixes are
  // the providers' own naming, not a guess about capability.
  const id = model.toLowerCase();
  if (id.includes('qwen') || id.includes('qwq')) return 'qwen3';
  if (id.includes('gpt-oss')) return 'gpt-oss';
  if (id.includes('deepseek')) return 'deepseek';
  if (id.includes('glm')) return 'glm';
  if (id.includes('kimi')) return 'kimi';
  return null;
}

/** Base candidate order per task type (registry keys). This table
 * is the role assignment of the collective — Router v2 starts
 * here and only then applies configuration, Failure Memory and
 * calibration. Every list ends at the foundation or the platform
 * reserve, so a plan always contains the emergency floor. */
export const ROLE_TABLE: Record<ModelTaskType, readonly string[]> = {
  chat_fast: ['gpt-oss-120b@groq', 'gpt-oss-20b@groq', BASE_MODEL_KEY, 'gpt-oss-120b@workers-ai'],
  chat_quality: ['qwen3-32b@groq', 'qwen3-32b@openrouter', 'gpt-oss-120b@groq', 'gpt-oss-120b@workers-ai', BASE_MODEL_KEY],
  mission: [BASE_MODEL_KEY, 'qwq-32b@workers-ai', 'gpt-oss-120b@workers-ai', 'qwen3-32b@groq', 'qwen3-235b@openrouter', 'deepseek-r1@openrouter', 'glm-4.5-air@openrouter'],
  verify: ['gpt-oss-120b@workers-ai', 'gpt-oss-120b@groq', 'qwen3-235b@openrouter', 'qwq-32b@workers-ai', BASE_MODEL_KEY],
  forecast: [BASE_MODEL_KEY, 'qwq-32b@workers-ai', 'qwen3-235b@openrouter', 'deepseek-r1@openrouter', 'qwen3-32b@openrouter', 'gpt-oss-120b@workers-ai'],
  code: ['qwen3-32b@groq', 'qwq-32b@workers-ai', 'qwen3-235b@openrouter', BASE_MODEL_KEY],
  agent_tools: ['glm-4.5-air@openrouter', 'kimi-k2@openrouter', 'qwen3-32b@groq', BASE_MODEL_KEY],
  agent_long: ['kimi-k2@openrouter', 'glm-4.5-air@openrouter', 'qwen3-235b@openrouter', BASE_MODEL_KEY],
};

// ------------------------------------------------------------ configuration
export type CollectiveEntryStatus = 'ready' | 'unverified_live' | 'unconfigured' | 'disabled';

export function entryConfigured(env: Env, entry: CollectiveModelEntry): boolean {
  // FREE_ONLY_RULE: a paid entry is never configured, even when
  // its secret is present — the disable is a policy fact, not a
  // configuration gap, and only the owner can lift it.
  if (entry.access === 'paid') return false;
  if (env.CF_TEST_MODE === '1') return true; // deterministic fakes serve every slot in tests
  if (entry.provider === 'workers-ai') return Boolean(env.AI);
  if (entry.requiresSecret === 'GROQ_API_KEY') return Boolean(env.GROQ_API_KEY);
  if (entry.requiresSecret === 'OPENROUTER_API_KEY') return Boolean(env.OPENROUTER_API_KEY);
  return false;
}

export function entryStatus(env: Env, entry: CollectiveModelEntry): CollectiveEntryStatus {
  if (entry.access === 'paid') return 'disabled';
  if (!entryConfigured(env, entry)) return 'unconfigured';
  return env.CF_TEST_MODE === '1' ? 'ready' : 'unverified_live';
}

/** The status block for /v1/core/status and /v1/core/models: the
 * foundation, the emergency-floor flag and every entry's honest
 * configuration state. Nothing here is inferred — configured
 * means the binding or the secret is present. */
export function modelCollectiveStatus(env: Env): {
  base: { key: string; provider: string; model: string; family: ModelFamily; status: CollectiveEntryStatus };
  emergency_mode_capable: boolean;
  entries: { key: string; provider: string; model: string; family: ModelFamily; roles: readonly ModelTaskType[]; license: string; access: 'free' | 'paid'; disabled_reason: string | null; status: CollectiveEntryStatus }[];
} {
  const base = collectiveEntry(BASE_MODEL_KEY)!;
  const entries = MODEL_COLLECTIVE.map((e) => ({
    key: e.key,
    provider: e.provider,
    model: e.model,
    family: e.family,
    roles: e.roles,
    license: e.license,
    access: e.access,
    disabled_reason: e.access === 'paid' ? (e.disabledReason ?? FREE_ONLY_RULE) : null,
    status: entryStatus(env, e),
  }));
  return {
    base: { key: base.key, provider: base.provider, model: base.model, family: base.family, status: entryStatus(env, base) },
    emergency_mode_capable: entryConfigured(env, base),
    entries,
  };
}

// ------------------------------------------------------------ learning loop 1: Failure Memory demotion
/** A model with at least this many recorded failures in a domain
 * loses priority IN THAT DOMAIN (the CF-7 anti-repeat threshold,
 * applied per domain). Demotion is not exclusion: the model goes
 * to the end of the candidate list for the domain and can still
 * serve when the ladder above it is unavailable. */
export const DOMAIN_DEMOTION_THRESHOLD = 2;

/** Failure occurrences per `provider/model` in one domain, read
 * from the Failure Memory records (kind 'model_call', the domain
 * carried in the record context since CF-26). Records written
 * before CF-26 carry no domain and demote nobody — an unknown
 * domain is not evidence about any domain. */
export async function domainFailureCounts(
  db: D1Database,
  organizationId: string,
  domain: ModelTaskType,
): Promise<Map<string, number>> {
  const { results } = await db
    .prepare(
      `SELECT model_ref, SUM(occurrences) AS total FROM failures
        WHERE org_id = ? AND kind = 'model_call' AND model_ref IS NOT NULL
          AND context_json LIKE ?
        GROUP BY model_ref`,
    )
    .bind(organizationId, `%"domain":"${domain}"%`)
    .all<{ model_ref: string; total: number }>()
    .catch(() => ({ results: [] as { model_ref: string; total: number }[] }));
  return new Map(results.map((r) => [r.model_ref, Number(r.total)]));
}

// ------------------------------------------------------------ learning loop 2: calibration capital
/** Settled, scored forecasts needed before capital is a number
 * (below it the capital is null = unknown, never zero — absence
 * of evidence is not evidence of weakness; CF-24 parity). */
export const MODEL_FORECAST_MIN_SAMPLE = 5;

export interface CalibrationCapital {
  settled: number;
  scored: number;
  mean_brier: number | null;
  /** 0..100: 100 = perfect predictions, 0 = coin-flip (Brier
   * 0.25) or worse. Null while the sample is below the minimum. */
  capital: number | null;
  calibration_status: 'tracking' | 'insufficient_data';
}

export function capitalFromStats(settled: number, scored: number, meanBrier: number | null): CalibrationCapital {
  if (scored < MODEL_FORECAST_MIN_SAMPLE || meanBrier === null) {
    return { settled, scored, mean_brier: meanBrier, capital: null, calibration_status: 'insufficient_data' };
  }
  const capital = Math.max(0, Math.round(100 * (1 - meanBrier / 0.25)));
  return { settled, scored, mean_brier: Math.round(meanBrier * 10_000) / 10_000, capital, calibration_status: 'tracking' };
}

export interface ModelCapitalView {
  /** keyed `provider/model` */
  by_model: Record<string, CalibrationCapital>;
  /** keyed `provider/model|domain` */
  by_model_domain: Record<string, CalibrationCapital>;
  open_forecasts: number;
  overdue_forecasts: number;
}

export async function modelCalibrationCapital(db: D1Database, organizationId: string): Promise<ModelCapitalView> {
  const { results } = await db
    .prepare(
      `SELECT provider, model, domain, COUNT(*) AS settled,
              SUM(CASE WHEN brier_score IS NOT NULL THEN 1 ELSE 0 END) AS scored,
              AVG(brier_score) AS mean_brier
         FROM model_forecasts
        WHERE org_id = ? AND status = 'settled'
        GROUP BY provider, model, domain`,
    )
    .bind(organizationId)
    .all<{ provider: string; model: string; domain: string; settled: number; scored: number; mean_brier: number | null }>()
    .catch(() => ({ results: [] as { provider: string; model: string; domain: string; settled: number; scored: number; mean_brier: number | null }[] }));
  const byModelDomain: Record<string, CalibrationCapital> = {};
  const modelAgg = new Map<string, { settled: number; scored: number; brierSum: number }>();
  for (const r of results) {
    const ref = `${r.provider}/${r.model}`;
    byModelDomain[`${ref}|${r.domain}`] = capitalFromStats(Number(r.settled), Number(r.scored), r.mean_brier);
    const agg = modelAgg.get(ref) ?? { settled: 0, scored: 0, brierSum: 0 };
    agg.settled += Number(r.settled);
    agg.scored += Number(r.scored);
    if (r.mean_brier !== null && Number(r.scored) > 0) agg.brierSum += r.mean_brier * Number(r.scored);
    modelAgg.set(ref, agg);
  }
  const byModel: Record<string, CalibrationCapital> = {};
  for (const [ref, agg] of modelAgg) {
    byModel[ref] = capitalFromStats(agg.settled, agg.scored, agg.scored > 0 ? agg.brierSum / agg.scored : null);
  }
  const openRow = await db
    .prepare(
      `SELECT COUNT(*) AS open_count,
              SUM(CASE WHEN due_at < ? THEN 1 ELSE 0 END) AS overdue_count
         FROM model_forecasts WHERE org_id = ? AND status = 'open'`,
    )
    .bind(nowIso(), organizationId)
    .first<{ open_count: number; overdue_count: number | null }>()
    .catch(() => null);
  return {
    by_model: byModel,
    by_model_domain: byModelDomain,
    open_forecasts: Number(openRow?.open_count ?? 0),
    overdue_forecasts: Number(openRow?.overdue_count ?? 0),
  };
}

// ------------------------------------------------------------ forecasts (record + settle)
export interface ModelForecastRow {
  id: string;
  org_id: string;
  provider: string;
  model: string;
  domain: string;
  claim: string;
  probability: number;
  due_at: string;
  criterion: string;
  status: string;
  outcome: number | null;
  brier_score: number | null;
  created_at: string;
  settled_at: string | null;
}

/** Record a model-issued forecast. A forecast without a producer,
 * a probability, a due date or a judgement criterion is refused
 * — it could never be settled, and an unsettleable forecast is
 * decoration, not prediction (docs/MODEL_COLLECTIVE.md §6.2). */
export async function recordModelForecast(
  db: D1Database,
  input: {
    organizationId: string;
    provider: string;
    model: string;
    domain: string;
    claim: string;
    probability: number;
    dueAt: string;
    criterion: string;
  },
): Promise<ModelForecastRow> {
  const claim = (input.claim ?? '').trim();
  const criterion = (input.criterion ?? '').trim();
  const domain = (input.domain ?? '').trim();
  if (!input.provider || !input.model) throw new Error('model_forecast: provider and model (the producer) are required');
  if (!domain) throw new Error('model_forecast: domain is required — capital is earned per domain');
  if (!claim) throw new Error('model_forecast: claim is required');
  if (!criterion) throw new Error('model_forecast: criterion is required — a forecast nobody can judge can never be settled');
  if (typeof input.probability !== 'number' || !(input.probability >= 0 && input.probability <= 1)) {
    throw new Error('model_forecast: probability must be a number in [0, 1]');
  }
  if (!input.dueAt || Number.isNaN(Date.parse(input.dueAt))) {
    throw new Error('model_forecast: dueAt must be an ISO date — a forecast without a deadline is not a forecast');
  }
  const row: ModelForecastRow = {
    id: newId(),
    org_id: input.organizationId,
    provider: input.provider,
    model: input.model,
    domain,
    claim: claim.slice(0, 2000),
    probability: input.probability,
    due_at: new Date(input.dueAt).toISOString(),
    criterion: criterion.slice(0, 1000),
    status: 'open',
    outcome: null,
    brier_score: null,
    created_at: nowIso(),
    settled_at: null,
  };
  await db
    .prepare(
      `INSERT INTO model_forecasts (id, org_id, provider, model, domain, claim, probability, due_at, criterion, status, outcome, brier_score, created_at, settled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, NULL)`,
    )
    .bind(row.id, row.org_id, row.provider, row.model, row.domain, row.claim, row.probability, row.due_at, row.criterion, row.created_at)
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'model_forecast.recorded',
    entityType: 'model_forecast',
    entityId: row.id,
    metadata: { provider: row.provider, model: row.model, domain: row.domain, probability: row.probability, due_at: row.due_at },
  }).catch(() => undefined);
  return row;
}

/** Settle a forecast after its fact is known. outcome 1/0 scores
 * the Brier; outcome null settles as undecidable (counts as
 * settled, never as scored). Settling twice is refused. */
export async function settleModelForecast(
  db: D1Database,
  input: { organizationId: string; forecastId: string; outcome: 0 | 1 | null },
): Promise<ModelForecastRow> {
  const row = await db
    .prepare('SELECT * FROM model_forecasts WHERE org_id = ? AND id = ?')
    .bind(input.organizationId, input.forecastId)
    .first<ModelForecastRow>();
  if (!row) throw new Error('model_forecast: forecast not found');
  if (row.status !== 'open') throw new Error('model_forecast: forecast is already settled');
  const brier = input.outcome === null ? null : brierBinary(row.probability, input.outcome);
  const settledAt = nowIso();
  await db
    .prepare("UPDATE model_forecasts SET status = 'settled', outcome = ?, brier_score = ?, settled_at = ? WHERE id = ? AND status = 'open'")
    .bind(input.outcome, brier, settledAt, row.id)
    .run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'system',
    action: 'model_forecast.settled',
    entityType: 'model_forecast',
    entityId: row.id,
    metadata: { provider: row.provider, model: row.model, domain: row.domain, outcome: input.outcome, brier_score: brier },
  }).catch(() => undefined);
  return { ...row, status: 'settled', outcome: input.outcome, brier_score: brier, settled_at: settledAt };
}

export async function listModelForecasts(
  db: D1Database,
  organizationId: string,
  status?: 'open' | 'settled',
): Promise<ModelForecastRow[]> {
  const query = status
    ? db.prepare('SELECT * FROM model_forecasts WHERE org_id = ? AND status = ? ORDER BY due_at ASC LIMIT 200').bind(organizationId, status)
    : db.prepare('SELECT * FROM model_forecasts WHERE org_id = ? ORDER BY due_at ASC LIMIT 200').bind(organizationId);
  const { results } = await query.all<ModelForecastRow>();
  return results;
}

// ------------------------------------------------------------ Router v2
export interface RouteCandidate {
  key: string;
  provider: string;
  model: string;
  family: ModelFamily;
  configured: boolean;
  demoted_in_domain: boolean;
  domain_failures: number;
  capital: number | null;
  reasons: string[];
}

export interface ModelRoutePlan {
  task_type: ModelTaskType;
  candidates: RouteCandidate[];
  /** Registry key of the role table's first entry on this plane. */
  primary_key: string | null;
  /** Registry key that would serve first (first configured in the
   * final order), or null when nothing is configured. */
  serving_key: string | null;
  degraded: boolean;
  /** Why the route is what it is: every deviation from the naive
   * primary choice (unconfigured primary, demotion, calibration
   * reorder) plus the cross-verification fact when it applies. */
  degradation_reasons: string[];
}

/**
 * Router v2: order the collective for one task. Deterministic —
 * the same registry, Failure Memory and capital always produce
 * the same plan, and every reordering carries its reason:
 *  1. the role table's base order for the task type;
 *  2. `verify` with a known producer: other families first
 *     (cross-verification), then the producer's own family;
 *  3. `forecast`: calibration capital in the domain reorders
 *     (unknown capital counts as mid-scale 50, never as zero);
 *  4. Failure Memory demotion moves a model to the END of the
 *     list for the domain it failed in (never off the list);
 *  5. configuration is reported, not hidden: an unconfigured
 *     candidate stays in the plan with configured=false, so the
 *     trace shows what a pasted secret would unlock.
 * `plane: 'mission'` restricts the plan to the Workers AI track —
 * the only track the mission plane executes today.
 */
export async function planModelRoute(
  db: D1Database,
  env: Env,
  input: {
    organizationId: string;
    taskType: ModelTaskType;
    producerModel?: { provider: string; model: string };
    plane?: 'mission' | 'any';
  },
): Promise<ModelRoutePlan> {
  const taskType = input.taskType;
  let keys = [...(ROLE_TABLE[taskType] ?? ROLE_TABLE.mission)];
  if (input.plane === 'mission') {
    keys = keys.filter((k) => collectiveEntry(k)?.provider === 'workers-ai');
  }
  const entries = keys.map((k) => collectiveEntry(k)!).filter(Boolean);
  const primaryKey = entries[0]?.key ?? null;

  const failures = await domainFailureCounts(db, input.organizationId, taskType);
  const capitalView = taskType === 'forecast' || taskType === 'mission' ? await modelCalibrationCapital(db, input.organizationId) : null;

  interface Working {
    entry: CollectiveModelEntry;
    baseIndex: number;
    capital: number | null;
  }
  let working: Working[] = entries.map((entry, i) => {
    const ref = `${entry.provider}/${entry.model}`;
    return { entry, baseIndex: i, capital: capitalView?.by_model_domain[`${ref}|${taskType}`]?.capital ?? capitalView?.by_model[ref]?.capital ?? null };
  });

  const reasons = new Map<string, string[]>();
  const note = (key: string, reason: string): void => {
    const list = reasons.get(key) ?? [];
    list.push(reason);
    reasons.set(key, list);
  };
  const degradationReasons: string[] = [];

  // (2) cross-verification: a different family verifies.
  if (taskType === 'verify' && input.producerModel) {
    const producerFamily = familyOfModel(input.producerModel.provider, input.producerModel.model);
    if (producerFamily) {
      const other = working.filter((w) => w.entry.family !== producerFamily);
      const same = working.filter((w) => w.entry.family === producerFamily);
      for (const w of other) note(w.entry.key, `cross_verification: inna rodzina wag niż producent (${producerFamily})`);
      working = [...other, ...same];
      if (other.length > 0) {
        // Named whenever it is in effect — even when the role
        // table already put the other family first, the trace
        // says WHY this verifier serves (it is a routing fact,
        // not only a deviation).
        degradationReasons.push(`cross_verification: treść modelu ${input.producerModel.model} weryfikuje inna rodzina (${working[0]!.entry.family})`);
      }
    }
  }

  // (3) calibration capital reorders forecasts (and breaks ties
  // on missions): known capital first, unknown counts as 50.
  if (taskType === 'forecast') {
    const scored = [...working].sort((a, b) => {
      const ca = a.capital ?? 50;
      const cb = b.capital ?? 50;
      if (cb !== ca) return cb - ca;
      return a.baseIndex - b.baseIndex;
    });
    if (scored.some((w, i) => w.entry.key !== working[i]!.entry.key)) {
      degradationReasons.push('calibration_capital: kolejność wg kapitału kalibracji w domenie');
      for (const w of scored) if (w.capital !== null) note(w.entry.key, `calibration_capital: ${w.capital}`);
    }
    working = scored;
  }

  // (4) Failure Memory demotion: the end of the list, never off it.
  const demotedKeys = new Set<string>();
  const kept: Working[] = [];
  const demoted: Working[] = [];
  for (const w of working) {
    const count = failures.get(`${w.entry.provider}/${w.entry.model}`) ?? 0;
    if (count >= DOMAIN_DEMOTION_THRESHOLD) {
      demotedKeys.add(w.entry.key);
      demoted.push(w);
      note(w.entry.key, `failure_memory: ${count} porażek w domenie '${taskType}' — koniec kolejki w tej domenie`);
    } else {
      kept.push(w);
    }
  }
  working = [...kept, ...demoted];
  if (demotedKeys.has(primaryKey ?? '')) {
    degradationReasons.push(`failure_memory: model podstawowy dla zadania zdegradowany w domenie '${taskType}'`);
  }

  const candidates: RouteCandidate[] = working.map((w) => {
    const count = failures.get(`${w.entry.provider}/${w.entry.model}`) ?? 0;
    const configured = entryConfigured(env, w.entry);
    if (w.entry.access === 'paid') note(w.entry.key, `disabled: ${w.entry.disabledReason ?? FREE_ONLY_RULE} — wpis płatny wyłączony z wykonania`);
    else if (!configured) note(w.entry.key, 'unconfigured: brak sekretu/bindingu — pomijany w wykonaniu');
    if (w.entry.base) note(w.entry.key, 'foundation: podłoga awaryjna rodziny (Workers AI, bez klucza)');
    return {
      key: w.entry.key,
      provider: w.entry.provider,
      model: w.entry.model,
      family: w.entry.family,
      configured,
      demoted_in_domain: demotedKeys.has(w.entry.key),
      domain_failures: count,
      capital: w.capital,
      reasons: reasons.get(w.entry.key) ?? [],
    };
  });

  const serving = candidates.find((c) => c.configured) ?? null;
  if (serving && primaryKey && serving.key !== primaryKey && !degradationReasons.some((r) => r.startsWith('cross_verification'))) {
    const primary = candidates.find((c) => c.key === primaryKey);
    if (primary && !primary.configured) degradationReasons.push(`primary_unconfigured: ${primaryKey} niedostępny — ruch schodzi drabinką do ${serving.key}`);
    else if (primary && primary.demoted_in_domain) degradationReasons.push(`primary_demoted: ${primaryKey} zdegradowany przez Failure Memory w domenie '${taskType}'`);
  }
  if (!serving) degradationReasons.push('no_model_configured: żaden kandydat nie jest skonfigurowany na tej płaszczyźnie');

  return {
    task_type: taskType,
    candidates,
    primary_key: primaryKey,
    serving_key: serving?.key ?? null,
    degraded: serving !== null && serving.key !== primaryKey,
    degradation_reasons: degradationReasons,
  };
}
