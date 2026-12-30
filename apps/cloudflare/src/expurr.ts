/**
 * 0.74.0-expurr-stream — dzienny limit pytań Expurra po stronie
 * CORE (trasa POST /v1/core/expurr/chat/stream w src/index.ts).
 *
 * Zasady 1:1 z logiką, którą Purre trzymało dotąd u siebie
 * (expurr-limit.js, decyzje właściciela): zwykły użytkownik
 * 5 darmowych pytań na dobę warszawską, konto PRO bez limitu,
 * licznik rośnie TYLKO po udanej odpowiedzi modelu (trasa
 * nalicza raz, przy zdarzeniu done — nigdy per token i nigdy
 * za odpowiedź błędną/przerwaną).
 *
 * Klucz licznika: organizacja i aplikacja klucza aplikacji
 * (backend Purre woła CORE własnym kluczem — aplikacja wynika
 * z klucza, nie z ciała żądania) + `user_key`, czyli nieprzejrzysty
 * identyfikator użytkownika końcowego przekazany przez backend
 * aplikacji. Status PRO deklaruje ten sam backend (`pro: true`) —
 * to on zna plan użytkownika; model zaufania jest ten sam, co
 * przy każdej trasie aplikacyjnej CORE. Bez user_key trasa
 * liczy per conversation_id, a w ostateczności per klucz
 * aplikacji — limit działa zawsze, zmienia się tylko jego
 * ziarnistość (nazwane w PROGRESS-STREAM.md i w raporcie shipa).
 */

export const EXPURR_DAILY_LIMIT = 5;

/** Komunikat blokady — to samo brzmienie, które Purre pokazuje
 * dziś (expurr-limit.js): neutralny, z liczbą, terminem odnowienia
 * i informacją o PRO, bez nacisku. */
export const EXPURR_LIMIT_MESSAGE =
  'Dzisiejszy limit 5 darmowych pytań do Expurra został wykorzystany. ' +
  'Limit odnawia się o północy (czasu warszawskiego). Konto PRO nie ma limitu pytań.';

export interface ExpurrLimitScope {
  organizationId: string;
  applicationId: string;
  userKey: string;
}

export interface ExpurrLimitState {
  pro: boolean;
  limit: number | null;
  used: number;
  remaining: number | null;
  blocked: boolean;
}

/** Dzień limitu w czasie warszawskim — ten sam kształt klucza
 * (YYYY-MM-DD) co po stronie Purre. */
export function warsawDayKey(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export async function getExpurrUsage(db: D1Database, scope: ExpurrLimitScope, day: string = warsawDayKey()): Promise<number> {
  const row = await db
    .prepare('SELECT used FROM expurr_daily_usage WHERE organization_id = ? AND application_id = ? AND user_key = ? AND day = ?')
    .bind(scope.organizationId, scope.applicationId, scope.userKey, day)
    .first<{ used: number }>()
    .catch(() => null);
  const used = row?.used ?? 0;
  return Number.isFinite(used) && used > 0 ? Math.floor(used) : 0;
}

/** Naliczenie jednego pytania po udanej odpowiedzi. UPSERT
 * atomowy (used = used + 1), więc równoległe strumienie tego
 * samego użytkownika nie zgubią naliczenia ani go nie podwoją. */
export async function consumeExpurrQuestion(db: D1Database, scope: ExpurrLimitScope, day: string = warsawDayKey()): Promise<number> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO expurr_daily_usage (organization_id, application_id, user_key, day, used, updated_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (organization_id, application_id, user_key, day)
       DO UPDATE SET used = used + 1, updated_at = excluded.updated_at`,
    )
    .bind(scope.organizationId, scope.applicationId, scope.userKey, day, now)
    .run();
  return getExpurrUsage(db, scope, day);
}

export async function expurrLimitState(
  db: D1Database,
  scope: ExpurrLimitScope,
  pro: boolean,
  day: string = warsawDayKey(),
): Promise<ExpurrLimitState> {
  if (pro) return { pro: true, limit: null, used: 0, remaining: null, blocked: false };
  const used = await getExpurrUsage(db, scope, day);
  return {
    pro: false,
    limit: EXPURR_DAILY_LIMIT,
    used,
    remaining: Math.max(0, EXPURR_DAILY_LIMIT - used),
    blocked: used >= EXPURR_DAILY_LIMIT,
  };
}

/** Kształt publiczny stanu limitu w zdarzeniach done/error i w
 * odpowiedzi 429 — ten sam, który zna klient Expurra
 * ({ pro, limit, used, remaining }); flaga blocked jest wewnętrzna. */
export function publicExpurrLimit(state: ExpurrLimitState): { pro: boolean; limit: number | null; used: number; remaining: number | null } {
  return { pro: state.pro, limit: state.limit, used: state.used, remaining: state.remaining };
}
