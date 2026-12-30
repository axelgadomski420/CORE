import { FREE_QUOTA_LIMITS, MODEL_FREE_QUOTA_LIMITS } from './free-quota.js';
import { WORKERS_AI_MODELS, neuronPool, type ModelEnv } from './models.js';

/**
 * DZIENNY BUDŻET DARMOWYCH LIMITÓW (rozszerzenie właściciela
 * 2026-12-16 07:18): ile zapytań i — przy jawnych scenariuszach —
 * ile tokenów dziennie ma CAŁY kolektyw, zanim workflow
 * wyczerpania (src/quota-degradation.ts) zacznie degradować.
 * Rachunek jest deterministyczny i oparty wyłącznie o kapy
 * strażnika (src/free-quota.ts) oraz pulę neuronów Workers AI —
 * te same liczby widzi panel admina (GET /v1/admin/free-quota,
 * pole daily_budget) i dokument docs/FREE_BUDGET.md. Żadna liczba
 * nie jest „szacowaniem rynku": każda linia nazywa swoją podstawę.
 *
 * Założenia (jawne, nie ukryte):
 *  - Dostawca z kapą RPD: dzienna pula = kapa (Gemini 1000,
 *    OpenRouter 50). Dostawca tylko z kapą RPM: sufit strażnika
 *    = RPM × 1440 (Groq dodatkowo pacing 1200 ms → 50/min > 30,
 *    więc wiąże RPM); to SUFIT CORE, nie obietnica dostawcy —
 *    realny free tier może odciąć wcześniej (429 jest pogodą,
 *    którą obsługują bezpieczniki i llmOptimizer).
 *  - Kapy per model (Gemini 4 Hydrogen 20 RPD) siedzą WEWNĄTRZ
 *    puli dostawcy — wymienione jako linie memo, nigdy dodawane.
 *  - Workers AI nie liczy zapytań, tylko neurony: pula dzienna
 *    (env WORKERS_AI_NEURONS_DAILY_LIMIT, domyślnie 10 000)
 *    przeliczana na zapytania ceną neuronową modelu podłogi
 *    (worker: 5100 wejście / 33500 wyjście za 1M tokenów) przy
 *    tokenach scenariusza — dlatego liczba zapytań podłogi
 *    zależy od scenariusza, a pozostałych nie.
 *  - Tokeny zapytania = wejście + wyjście scenariusza:
 *    niski 800/400, średni 2000/1000, wysoki 5000/3000. Gdy
 *    licznik D1 ma realne dane (provider_quota_windows,
 *    ostatnie 7 okien dziennych), raport pokazuje też ZMIERZONĄ
 *    średnią liczbę tokenów wejścia na wywołanie — scenariusz
 *    pozostaje wtedy tylko prognozą wyjścia.
 */

export interface BudgetScenario {
  key: 'low' | 'mid' | 'high';
  input_tokens: number;
  output_tokens: number;
}

export const BUDGET_SCENARIOS: readonly BudgetScenario[] = [
  { key: 'low', input_tokens: 800, output_tokens: 400 },
  { key: 'mid', input_tokens: 2000, output_tokens: 1000 },
  { key: 'high', input_tokens: 5000, output_tokens: 3000 },
];

export interface ProviderBudgetLine {
  provider: string;
  /** What bounds the line: a daily cap, a minute ceiling, or the
   * Workers AI neuron pool. */
  basis: 'rpd_cap' | 'rpm_ceiling' | 'neuron_pool';
  /** Guard ceiling of requests per day at the MID scenario (for
   * the neuron pool the count is scenario-dependent; the other
   * bases cap requests directly). */
  daily_requests: number;
  /** Per-model caps inside this provider's pool (memo lines —
   * already counted in the provider line, never added). */
  model_caps: { scope: string; rpd: number | null; rpm: number | null }[];
  note: string;
}

export interface DailyFreeBudget {
  generated_at: string;
  providers: ProviderBudgetLine[];
  /** Sum of provider lines at each scenario. */
  totals: { scenario: 'low' | 'mid' | 'high'; requests: number; tokens: number }[];
  /** Measured average INPUT tokens per guarded call over the
   * last 7 day-windows of the D1 counter, or null when the
   * counter has no data yet (the scenarios are then the only
   * basis, and the report says so). */
  measured_avg_input_tokens_per_call: number | null;
  assumptions: string[];
}

const PROVIDER_NOTES: Record<string, string> = {
  groq: 'Free tier konta właściciela; kapa CORE 30 RPM + pacing 1200 ms (anty-429 z bench-v1). Realne dzienne kapy per model żyją w puli llmOptimizer — sufit strażnika nie jest obietnicą Groq.',
  nvidia: 'Klucz Developer Program, warunki API Trial (~40 zapytań/min); tylko testy, bez danych klientów (polityka treningu may_train).',
  gemini: 'Free tier per projekt: okna RPM/RPD, reset RPD o północy czasu pacyficznego; kapa CORE 1000 RPD liczona łącznie dla linii Flash.',
  openrouter: 'Endpointy :free; kapa CORE 50 RPD — najciaśniejsza pula kolektywu, stąd rola ostatniej instancji.',
  mistral: 'Konto zablokowane billingiem (HTTP 402, decyzja właściciela: bez budżetu API) — linia ewidencyjna, realna pula dziś 0.',
  'workers-ai': 'Podłoga awaryjna: pula neuronów konta (domyślnie 10 000/dobę), nie zapytania. Mała z definicji — niesie misje i czat tylko, gdy reszta kolektywu stoi.',
};

export function providerDailyCeiling(provider: string, limits: { rpm: number | null; rpd: number | null; minIntervalMs: number }): { basis: 'rpd_cap' | 'rpm_ceiling'; requests: number } {
  if (limits.rpd !== null) return { basis: 'rpd_cap', requests: limits.rpd };
  const pacingPerMinute = limits.minIntervalMs > 0 ? Math.floor(60_000 / limits.minIntervalMs) : Number.POSITIVE_INFINITY;
  const perMinute = Math.min(limits.rpm ?? 0, pacingPerMinute);
  return { basis: 'rpm_ceiling', requests: perMinute * 1440 };
}

function floorRequestsPerDay(pool: number, scenario: BudgetScenario): number {
  const worker = WORKERS_AI_MODELS.worker;
  const neuronsPerRequest = (scenario.input_tokens * worker.inNeuronsPerM + scenario.output_tokens * worker.outNeuronsPerM) / 1_000_000;
  return Math.max(0, Math.floor(pool / Math.max(neuronsPerRequest, 0.0001)));
}

async function measuredAvgInputTokens(db: D1Database): Promise<number | null> {
  try {
    const rows = await db
      .prepare(
        `SELECT provider, window_key, calls, tokens_in FROM provider_quota_windows
         WHERE window_kind = 'day' ORDER BY window_key DESC LIMIT 200`,
      )
      .all<{ provider: string; window_key: string; calls: number; tokens_in: number }>();
    // Last 7 distinct day keys per provider scope, provider-level
    // scopes only (model scopes would double-count their calls).
    const byProvider = new Map<string, { days: Set<string>; calls: number; tokens: number }>();
    for (const r of rows.results) {
      if (!(r.provider in FREE_QUOTA_LIMITS)) continue;
      const acc = byProvider.get(r.provider) ?? { days: new Set<string>(), calls: 0, tokens: 0 };
      if (!acc.days.has(r.window_key) && acc.days.size >= 7) continue;
      acc.days.add(r.window_key);
      acc.calls += r.calls;
      acc.tokens += r.tokens_in;
      byProvider.set(r.provider, acc);
    }
    let calls = 0;
    let tokens = 0;
    for (const acc of byProvider.values()) {
      calls += acc.calls;
      tokens += acc.tokens;
    }
    if (calls === 0) return null;
    return Math.round((tokens / calls) * 10) / 10;
  } catch {
    return null;
  }
}

/** The collective's daily free budget. Pure arithmetic over the
 * guard's caps plus the one measured average the D1 counter can
 * honestly offer; safe to call from the admin endpoint per view. */
export async function dailyFreeBudget(db: D1Database, env: ModelEnv, now: Date = new Date()): Promise<DailyFreeBudget> {
  const mid = BUDGET_SCENARIOS[1]!;
  const pool = neuronPool(env);
  const providers: ProviderBudgetLine[] = [];
  for (const [provider, limits] of Object.entries(FREE_QUOTA_LIMITS)) {
    const ceiling = providerDailyCeiling(provider, limits);
    const modelCaps = Object.entries(MODEL_FREE_QUOTA_LIMITS)
      .filter(([scope]) => scope.startsWith(`${provider}/`))
      .map(([scope, l]) => ({ scope, rpd: l.rpd, rpm: l.rpm }));
    providers.push({
      provider,
      basis: ceiling.basis,
      daily_requests: ceiling.requests,
      model_caps: modelCaps,
      note: PROVIDER_NOTES[provider] ?? '',
    });
  }
  providers.push({
    provider: 'workers-ai',
    basis: 'neuron_pool',
    daily_requests: floorRequestsPerDay(pool, mid),
    model_caps: [],
    note: PROVIDER_NOTES['workers-ai']!,
  });
  const totals = BUDGET_SCENARIOS.map((s) => {
    let requests = 0;
    for (const line of providers) {
      requests += line.basis === 'neuron_pool' ? floorRequestsPerDay(pool, s) : line.daily_requests;
    }
    return { scenario: s.key, requests, tokens: requests * (s.input_tokens + s.output_tokens) };
  });
  return {
    generated_at: now.toISOString(),
    providers,
    totals,
    measured_avg_input_tokens_per_call: await measuredAvgInputTokens(db),
    assumptions: [
      'Pule dostawców = kapy strażnika CORE (src/free-quota.ts), nie obietnice dostawców; 429 dostawcy obsługują bezpieczniki i llmOptimizer.',
      'Scenariusze tokenów na zapytanie (wejście/wyjście): niski 800/400, średni 2000/1000, wysoki 5000/3000.',
      'Workers AI: pula neuronów przeliczana ceną modelu podłogi; liczba zapytań podłogi zależy od scenariusza.',
      'Kapy per model (np. Hydrogen 20 RPD) siedzą wewnątrz puli dostawcy i nie są dodawane drugi raz.',
      'Mistral stoi w rachunku z sufitem strażnika, ale jego realna pula to dziś 0 (konto zablokowane billingiem).',
    ],
  };
}
