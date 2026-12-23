import { HttpError } from './auth.js';

/**
 * CF-28 "EPICKA REJESTRACJA — FUNDAMENT" (2026-12-23): numer ID
 * użytkownika ekosystemu AXUI, wg projektu EPICKI-PROFIL-AXUI
 * (~/workspace/proactivity/EPICKI-PROFIL-AXUI-projekt-2026-12-23.md §2).
 *
 * Decyzja właściciela 2026-12-23 00:22: JEDEN numer ID na wszystko —
 * ID konta AXUI jest jednocześnie ID postaci w Concordii (to samo
 * pole powiązane z kontem; gra własnej numeracji nie prowadzi).
 * Korekta właściciela 2026-12-23 02:12–02:13: DARMOWE ID LOSOWE
 * ZACZYNAJĄ SIĘ OD 100 — zakres poniżej 100 jest zastrzeżony
 * (1 oraz numery systemowe/specjalne) i nigdy nie jest losowany.
 *
 * Zasady rejestru:
 *  - losowy przydział wyłącznie z puli 100–999999 (górna granica
 *    zgodna z decyzją o zakresie ID postaci w Concordii);
 *  - unikalność w całym ekosystemie: UNIQUE INDEX z migracji 0043
 *    jest ostatecznym arbitrem, także przy równoległych
 *    rejestracjach (przegrany wyścigu losuje kolejny numer);
 *  - numer jest WIECZNY i NIEZMIENNY: nadawany raz — przy
 *    rejestracji albo backfillem kontom sprzed migracji 0043 —
 *    i nigdy nie zmieniany;
 *  - SPALANIE: po zamknięciu konta numer NIE wraca do puli i nie
 *    jest nigdy przydzielany ponownie. Konta nie są kasowane
 *    fizycznie (zamknięcie = status 'deleted', wiersz z numerem
 *    zostaje), a przydział sprawdza zajętość po CAŁEJ tabeli bez
 *    filtra statusu — numer zamkniętego konta jest więc zajęty
 *    na zawsze i nikt nie podszyje się pod byłego właściciela;
 *  - reguła kolizji nazw: duplikat imienia i nazwiska jest
 *    DOZWOLONY i kont nie blokuje — konta o tej samej nazwie
 *    rozróżnia wyłącznie ten numer (adres pocztowy 0036 ma własną
 *    regułę sufiksów; to dwie różne warstwy tożsamości);
 *  - wyświetlanie wszędzie tak samo: `#100`, `#1234` — zawsze
 *    z kratką (formatPublicId), we wszystkich aplikacjach
 *    i w Concordii.
 *
 * Własny, wybrany numer za 29 zł to PÓŹNIEJSZY krok (płatność,
 * poza tym przyrostem) — ten moduł zna tylko przydział losowy
 * z puli darmowej; wybrane numery spoza niej będą miały własną
 * drogę walidacji, bez zmiany schematu.
 */

/** Dolna granica darmowej puli losowej (decyzja właściciela 2026-12-23 02:12). */
export const PUBLIC_ID_MIN = 100;
/** Górna granica zakresu ID (zgodna z decyzją o ID postaci w Concordii). */
export const PUBLIC_ID_MAX = 999_999;
/** Strefa zastrzeżona 1–99: 1 oraz numery systemowe/specjalne — nigdy nie losowana. */
export const PUBLIC_ID_RESERVED_MAX = 99;

const RANGE_SIZE = PUBLIC_ID_MAX - PUBLIC_ID_MIN + 1;
/** Ile losowań pod rząd wolno wykonać, zanim przydział uzna pulę
 * za praktycznie pełną (przy ~999 900 numerach i garści kont to
 * wyłącznie bezpiecznik przed pętlą bez końca). */
const MAX_DRAWS = 50;

/** Wyświetlanie numeru: zawsze z kratką, wszędzie tak samo (`#100`). */
export function formatPublicId(id: number): string {
  return `#${id}`;
}

/**
 * Jeden losowy kandydat z darmowej puli [PUBLIC_ID_MIN, PUBLIC_ID_MAX],
 * bez obciążenia modulo: odrzucamy losowania spoza największej
 * pełnej wielokrotności zakresu w przestrzeni uint32.
 */
export function randomPublicIdCandidate(): number {
  const limit = Math.floor(0x1_0000_0000 / RANGE_SIZE) * RANGE_SIZE;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const v = buf[0] ?? 0;
    if (v < limit) return PUBLIC_ID_MIN + (v % RANGE_SIZE);
  }
}

/**
 * Propozycja wolnego numeru: losuje kandydatów, aż `isTaken` powie,
 * że numer jest wolny. `isTaken` wstrzykuje rejestr zajętości (D1
 * w produkcji, zbiór w testach) — funkcja jest czysta poza tym
 * zapytaniem (wzorzec proposeMailAddress z mail-identity.ts).
 */
export async function proposePublicId(isTaken: (id: number) => Promise<boolean>): Promise<number> {
  for (let draw = 0; draw < MAX_DRAWS; draw++) {
    const candidate = randomPublicIdCandidate();
    if (!(await isTaken(candidate))) return candidate;
  }
  throw new HttpError(
    500,
    'public_id_unavailable',
    'Nie udało się przydzielić numeru ID — pula numerów jest praktycznie pełna. Spróbuj ponownie za chwilę.',
  );
}

/** Czy numer mieści się w darmowej puli losowej (strefa 1–99 jest zastrzeżona). */
export function isAllocatablePublicId(id: number): boolean {
  return Number.isInteger(id) && id >= PUBLIC_ID_MIN && id <= PUBLIC_ID_MAX;
}

/**
 * Przydział numeru dla konta: propozycja na bazie rejestru D1.
 * Zajętość sprawdzana po CAŁEJ tabeli, bez filtra statusu —
 * numery kont zamkniętych (status 'deleted') zostają zajęte
 * na zawsze (spalanie, patrz nagłówek modułu).
 */
export async function allocatePublicId(db: D1Database): Promise<number> {
  return proposePublicId(async (id) => {
    const row = await db
      .prepare('SELECT public_id FROM ecosystem_accounts WHERE public_id = ?')
      .bind(id)
      .first<{ public_id: number }>();
    return row !== null;
  });
}

/**
 * Backfill: nadaje numery kontom sprzed migracji 0043 (public_id
 * IS NULL), po jednym koncie na raz, każde z własnym losowaniem
 * i zapisem. Idempotentny: konta z numerem są pomijane, ponowne
 * uruchomienie dokańcza tylko brakujące. Wyścig na pojedynczym
 * UPDATE (ktoś zdążył nadać ten sam numer równolegle) jest
 * ponawiany z nowym losowaniem — indeks UNIQUE jest arbitrem.
 * Zwraca liczniki do raportu shipa (uczciwie: ile kont jest,
 * ile dostało numer, ile już go miało).
 */
export async function backfillPublicIds(
  db: D1Database,
): Promise<{ total: number; alreadyHad: number; assigned: number }> {
  const totalRow = await db
    .prepare('SELECT COUNT(*) AS n FROM ecosystem_accounts')
    .first<{ n: number }>();
  const missing = await db
    .prepare('SELECT id FROM ecosystem_accounts WHERE public_id IS NULL ORDER BY created_at ASC')
    .all<{ id: string }>();
  const rows = missing.results ?? [];
  let assigned = 0;
  for (const row of rows) {
    for (let attempt = 0; attempt < MAX_DRAWS; attempt++) {
      const candidate = await allocatePublicId(db);
      try {
        const res = await db
          .prepare('UPDATE ecosystem_accounts SET public_id = ? WHERE id = ? AND public_id IS NULL')
          .bind(candidate, row.id)
          .run();
        if ((res.meta?.changes ?? 0) > 0) assigned += 1;
        break;
      } catch (e) {
        if (!/UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))) throw e;
        // Numer zdążył zająć ktoś inny — losujemy kolejny.
      }
    }
  }
  const total = totalRow?.n ?? 0;
  return { total, alreadyHad: total - rows.length, assigned };
}
