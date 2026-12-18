import { freeQuotaStatus } from './free-quota.js';
import { createIncident, type IncidentRow } from './incidents.js';

/**
 * WORKFLOW WYCZERPANIA DARMOWYCH LIMITÓW (rozszerzenie
 * właściciela 2026-12-16 07:18) — polityka, nie opis. Gdy darmowe
 * opcje kolektywu się wyczerpują, degradacja idzie ZAWSZE tą
 * drabiną i nigdy nie wychodzi poza nią:
 *
 *  (a) podłoga Workers AI w granicach budżetu neuronów — tabele
 *      ról kolektywu i łańcuch czatu kończą się na podłodze, więc
 *      ten szczebel jest konstrukcyjny (planModelRoute /
 *      CHAT_CHAIN), a ten moduł go nazywa i raportuje;
 *  (a2) kaskada kwotowa wewnątrz kroku misji (właściciel
 *      2026-12-18 02:47): odmowa budżetowa albo 429 wybranego
 *      modelu NIE odracza misji, dopóki inny skonfigurowany
 *      kandydat planu (ta sama płaszczyzna, zapora danych
 *      respektowana) ma kwotę — runModelStep w models.ts próbuje
 *      kolejnych kandydatów w tym samym kroku, a budżet podąża
 *      za modelem kandydata; dopiero wyczerpanie WSZYSTKICH
 *      kandydatów planu jest „wyczerpaniem podłogi" w sensie
 *      szczebla (c). Łańcuch czatu miał tę kaskadę od zawsze
 *      (egress rzuca failover-429, CHAT_CHAIN idzie dalej);
 *  (b) tryb regułowy deterministyczny (src/failsafe.ts
 *      rulesReply) dla zadań, które go obsługują — czat schodzi
 *      na szczebel cache→reguły, gdy żaden model nie może
 *      obsłużyć tury;
 *  (c) misje niekrytyczne, którym podłoga odmówiła z powodu
 *      budżetu neuronów, NIE umierają i nie kończą się błędem:
 *      wracają do kolejki ze znacznikiem
 *      `deferred_quota_exhausted` i czasem wznowienia (reset
 *      doby neuronowej, północ UTC) — patrz missions.ts,
 *      QuotaDeferralError. Kroki krytyczne zachowują dotychczasowe
 *      uczciwe zachowanie (blokada jako finding, misja idzie
 *      dalej), bo ich odroczenie ukryłoby odmowę, na której
 *      komuś zależy;
 *  (d) każde wyczerpanie zostawia ślad: rekord incydentu
 *      (cause 'budget_pressure', deduplikowany odciskiem na
 *      organizację i dobę) oraz stan w panelu admina
 *      (GET /v1/admin/free-quota: pole degradation + licznik
 *      misji odroczonych).
 *
 * NIGDY: automatyczne przejście na płatną trasę. Płatny fallback
 * llmOptimizer (starszy spec §2/§6) jest w tej polityce
 * ZABRONIONY dla każdej tury, w której którykolwiek strzeżony
 * dostawca jest odcięty kwotą — wyczerpanie darmowej puli nie
 * może być zdarzeniem, które wydaje pieniądze właściciela
 * (zasada darmowych API, 2026-12-16). Bramka stoi w
 * src/core-models.ts przed blokiem płatnego fallbacku.
 */

export const DEGRADATION_LADDER = ['workers_ai_floor', 'cache', 'rules', 'mission_deferral', 'incident_record'] as const;
export type DegradationRung = (typeof DEGRADATION_LADDER)[number];

export interface QuotaExhaustionState {
  /** Guarded providers (or model scopes) currently cut off by the
   * hard stop, with the instant their window resets. */
  exhausted: { provider: string; blocked_until: string }[];
  any_exhausted: boolean;
  /** Earliest reset among the exhausted scopes, or null. */
  next_reset_at: string | null;
}

/** Current exhaustion state, read from the same D1 counters the
 * guard writes — no separate bookkeeping to drift. */
export async function quotaExhaustion(db: D1Database, now: Date = new Date()): Promise<QuotaExhaustionState> {
  const status = await freeQuotaStatus(db, now).catch(() => []);
  const exhausted = status
    .filter((s) => s.blocked_until !== null && new Date(s.blocked_until).getTime() > now.getTime())
    .map((s) => ({ provider: s.provider, blocked_until: s.blocked_until! }));
  const next = exhausted.map((e) => e.blocked_until).sort()[0] ?? null;
  return { exhausted, any_exhausted: exhausted.length > 0, next_reset_at: next };
}

/** The neuron day is a UTC calendar day (ai_budget_days), so a
 * deferred mission resumes at the next UTC midnight. */
export function nextUtcMidnight(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

/** A model-step block defers a mission only when it is the FLOOR's
 * budget refusal — the one block that a window reset cures.
 * Policy blocks, anti-repeat blocks and configuration blocks are
 * not weather; deferring them would loop forever. */
export function isQuotaDeferrableBlock(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.startsWith('blocked_budget');
}

/** Rung (d): the incident record. One OPEN incident per
 * organization per UTC day per exhausted-provider set — a day of
 * bad weather is one incident, not a flood; a new day or a new
 * provider set opens a new one. Returns the row and whether this
 * call created it. */
export async function recordQuotaExhaustionIncident(
  db: D1Database,
  input: { organizationId: string; exhaustedProviders: string[]; detectedVia: string; taskId?: string },
  now: Date = new Date(),
): Promise<{ incident: IncidentRow; created: boolean }> {
  const day = now.toISOString().slice(0, 10);
  const fingerprint = `quota_exhausted:${[...input.exhaustedProviders].sort().join('+')}:${day}`;
  const existing = await db
    .prepare("SELECT * FROM incidents WHERE org_id = ? AND failure_fingerprint = ? AND status = 'open' LIMIT 1")
    .bind(input.organizationId, fingerprint)
    .first<IncidentRow>()
    .catch(() => null);
  if (existing) return { incident: existing, created: false };
  const incident = await createIncident(db, {
    orgId: input.organizationId,
    detectedVia: input.detectedVia,
    taskId: input.taskId,
    failureFingerprint: fingerprint,
    causeCategory: 'budget_pressure',
    impact: `Darmowe limity wyczerpane (${input.exhaustedProviders.join(', ')}): degradacja drabiną podłoga Workers AI → cache → tryb regułowy → kolejka misji do resetu okna. Płatna trasa nie została użyta (zasada darmowych API).`,
  });
  return { incident, created: true };
}

/** Missions currently parked by rung (c): status queued with the
 * deferral marker — the admin panel's count of work waiting for a
 * window reset instead of an error. */
export async function countDeferredMissions(db: D1Database, organizationId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM missions WHERE organization_id = ? AND status = 'queued' AND error LIKE 'deferred_quota_exhausted%'")
    .bind(organizationId)
    .first<{ n: number }>()
    .catch(() => null);
  return row?.n ?? 0;
}
