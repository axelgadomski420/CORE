import { HttpError } from './auth.js';
import type { Env } from './providers.js';

/**
 * POCZTA-AXUI (2026-12-18): przydział adresu pocztowego tożsamości
 * `imienazwisko@axui.pl` przy rejestracji konta ekosystemu.
 *
 * To jest port logiki modułu ~/workspace/axui-identity
 * (src/tozsamosc.mjs, testy 14/14) do CORE — zasada właściciela:
 * rejestracja tworzy atomowo trójkę tożsamości (konto + adres e-mail
 * + numer z puli operatora), a niepowodzenie dowolnego kroku cofa
 * całość. Numer Zadarma ma w CORE własny, późniejszy przepływ
 * (src/numbers.ts — zamówienie za bramkami), więc ten moduł domyka
 * brakujący element adresu: `registerAccount` liczy adres PRZED
 * batchem i dokłada INSERT do tego samego batcha D1 — błąd przydziału
 * = brak konta, adresu i klucza (pełny rollback).
 *
 * Reguły adresu (jak w module źródłowym):
 *  - imię i nazwisko PISANE ŁĄCZNIE, małe litery, polskie znaki
 *    transliterowane (łą → la; ł nie rozkłada się w NFD, stąd mapa),
 *    separatory (spacje, myślniki, apostrofy, kropki) znikają;
 *  - kolizje: sufiks liczbowy od 2 (jankowalski2@, jankowalski3@…),
 *    liczony od rejestru zajętych adresów w D1;
 *  - domena: env MAIL_DOMAIN, domyślnie axui.pl (decyzja właściciela
 *    2026-12-17: lumlist.pl wykreślona z domen poczty tożsamości).
 *
 * Świadoma adaptacja wobec modułu źródłowego: moduł odrzuca nazwy ze
 * znakami spoza a–z (np. cyfry w nazwie firmy). CORE przyjmuje też
 * podmioty (JDG, spółki, fundacje), więc źródłem adresu jest
 * display_name konta, a znaki niedozwolone są ODRZUCANE z zapisu
 * (transliteracja → tylko litery a–z), zamiast blokować rejestrację
 * firmy „Studio 24". Błąd zostaje tylko dla nazwy, po której nie
 * zostaje ŻADNA litera — wtedy adres nie może powstać i rejestracja
 * pada w całości (mail_address_unavailable), zgodnie ze specyfikacją.
 */

export const DEFAULT_MAIL_DOMAIN = 'axui.pl';

/** Domena pocztowa tożsamości z env (MAIL_DOMAIN), domyślnie axui.pl. */
export function mailDomainOf(env: Pick<Env, 'MAIL_DOMAIN'>): string {
  const d = (env.MAIL_DOMAIN ?? '').trim().toLowerCase().replace(/\.$/, '');
  return d || DEFAULT_MAIL_DOMAIN;
}

// Polska transliteracja — kopia mapy z axui-identity (ł/Ł nie mają
// rozkładu NFD, więc mapa jest konieczna; resztę diakrytyków zdejmuje NFD).
const MAPA_PL: Record<string, string> = {
  ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z',
  Ą: 'A', Ć: 'C', Ę: 'E', Ł: 'L', Ń: 'N', Ó: 'O', Ś: 'S', Ź: 'Z', Ż: 'Z',
};

function transliteruj(tekst: string): string {
  let wynik = '';
  for (const znak of tekst) wynik += MAPA_PL[znak] ?? znak;
  return wynik.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Lokalna część adresu z nazwy wyświetlanej: transliteracja, małe
 * litery, wyłącznie a–z, wszystko pisane łącznie. Zwraca '' gdy po
 * nazwie nie zostaje żadna litera (wołający zamienia to na błąd
 * przydziału i rollback rejestracji).
 */
export function localPartFromName(displayName: string): string {
  return transliteruj(displayName).toLowerCase().replace(/[^a-z]/g, '');
}

/**
 * Propozycja wolnego adresu dla nazwy: adres bazowy albo pierwszy
 * wolny sufiks od 2. `isTaken` wstrzykuje rejestr zajętości (D1
 * w produkcji, zbiór w testach) — funkcja jest czysta poza tym
 * zapytaniem.
 */
export async function proposeMailAddress(
  displayName: string,
  domain: string,
  isTaken: (address: string) => Promise<boolean>,
): Promise<string> {
  const lokalna = localPartFromName(displayName);
  if (!lokalna) {
    throw new HttpError(
      400,
      'mail_address_unavailable',
      'Z podanej nazwy nie da się utworzyć adresu pocztowego tożsamości — podaj nazwę zawierającą litery.',
    );
  }
  let kandydat = `${lokalna}@${domain}`;
  let sufiks = 2;
  while (await isTaken(kandydat)) {
    kandydat = `${lokalna}${sufiks}@${domain}`;
    sufiks += 1;
  }
  return kandydat;
}

/** Przydział adresu dla konta: propozycja na bazie rejestru D1. */
export async function allocateMailAddress(db: D1Database, displayName: string, domain: string): Promise<string> {
  return proposeMailAddress(displayName, domain, async (address) => {
    const row = await db
      .prepare('SELECT address FROM ecosystem_mail_addresses WHERE address = ?')
      .bind(address)
      .first<{ address: string }>();
    return row !== null;
  });
}

/** Adres tożsamości konta albo null (konta sprzed migracji 0036). */
export async function loadMailAddress(db: D1Database, accountId: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT address FROM ecosystem_mail_addresses WHERE account_id = ?')
    .bind(accountId)
    .first<{ address: string }>();
  return row?.address ?? null;
}

// ------------------------------------------------------------ CF-32: zawieszenie adresu
//
// Pełna rejestracja jest ABONAMENTEM (0.62.0): gdy subskrypcja
// Stripe się kończy, konto wraca do etapu 'free', a adres
// @axui.pl zostaje ZAWIESZONY — wiersz zostaje w rejestrze
// (nikt inny go nie przejmie), a po wznowieniu abonamentu ten
// sam adres wraca do działania. UWAGA (granica uczciwości):
// fizyczne trasowanie poczty @axui.pl robi Worker lumen —
// zawieszenie w rejestrze CORE nie odcina dostarczania poczty
// w lumen; twarda blokada poczty to osobny przyrost w lumen.

/** Pełny wiersz adresu konta: adres + znacznik zawieszenia. */
export async function loadMailAddressRow(
  db: D1Database,
  accountId: string,
): Promise<{ address: string; suspended_at: string | null } | null> {
  return db
    .prepare('SELECT address, suspended_at FROM ecosystem_mail_addresses WHERE account_id = ?')
    .bind(accountId)
    .first<{ address: string; suspended_at: string | null }>();
}

/** Zawieszenie adresu konta (koniec abonamentu pełnej rejestracji). */
export async function suspendMailAddress(db: D1Database, accountId: string, atIso: string): Promise<void> {
  await db
    .prepare('UPDATE ecosystem_mail_addresses SET suspended_at = ? WHERE account_id = ?')
    .bind(atIso, accountId)
    .run();
}

/** Zdjęcie zawieszenia adresu (wznowienie / aktywacja abonamentu). */
export async function resumeMailAddress(db: D1Database, accountId: string): Promise<void> {
  await db
    .prepare('UPDATE ecosystem_mail_addresses SET suspended_at = NULL WHERE account_id = ?')
    .bind(accountId)
    .run();
}

// ------------------------------------------------------------ CF-30: przydział odporny na wyścigi
//
// Lekcja z przyrostu 0.58 (ostrzeżenie czatu głównego 2026-12-23
// 02:46): samo sprawdzenie zajętości PRZED zapisem nie wystarcza —
// dwie równoległe aktywacje kont o nazwiskach równych po
// transliteracji proponują ten sam adres, a przegrany wywraca się
// na PRIMARY KEY tabeli adresów. Numer ID ma na to retry (indeks
// UNIQUE jako arbiter); adres dostaje tu ten sam wzorzec:
//   1. propozycja z rejestru zajętości (sufiks od 2, jak dotąd);
//   2. przy kolizji na INSERT — ponowna propozycja (rejestr już
//      widzi zajęty adres, więc sufiks rośnie);
//   3. po drugiej kolizji — wariant rozróżniony NUMEREM ID
//      (imięnazwisko<ID>@…): public_id jest unikalny z definicji
//      rejestru, więc ten wariant nie może kolidować z kontem
//      o innym numerze;
//   4. nazwa bez żadnej litery (np. sama cyfra) — baza 'konto'
//      z numerem ID, żeby aktywacja pełnego konta nigdy nie
//      wisiała na adresie, którego nie da się utworzyć.

/** Wariant adresu rozróżniony numerem ID konta (CF-30). Zwraca
 * null, gdy z nazwy nie zostaje żadna litera — wołający używa
 * wtedy bazy 'konto' (patrz insertMailAddressResilient). */
export function mailAddressWithIdSuffix(displayName: string, domain: string, publicId: number): string | null {
  const lokalna = localPartFromName(displayName);
  if (!lokalna) return null;
  return `${lokalna}${publicId}@${domain}`;
}

async function isMailAddressTaken(db: D1Database, address: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT address FROM ecosystem_mail_addresses WHERE address = ?')
    .bind(address)
    .first<{ address: string }>();
  return row !== null;
}

/**
 * Przydział adresu WŁAŚCIWY dla aktywacji pełnego konta (CF-30):
 * wstawia wiersz adresu dla konta, ponawiając przydział przy
 * kolizjach zamiast wywracać operację. Zwraca adres, który konto
 * ostatecznie dostało. Idempotentny po stronie wołającego:
 * wołający najpierw sprawdza loadMailAddress.
 */
export async function insertMailAddressResilient(
  db: D1Database,
  account: { id: string; organizationId: string; displayName: string; publicId: number | null },
  domain: string,
  createdAt: string,
): Promise<string> {
  const insert = async (address: string): Promise<boolean> => {
    try {
      await db
        .prepare('INSERT INTO ecosystem_mail_addresses (address, account_id, organization_id, created_at) VALUES (?, ?, ?, ?)')
        .bind(address, account.id, account.organizationId, createdAt)
        .run();
      return true;
    } catch (e) {
      if (/UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))) return false;
      throw e;
    }
  };
  let candidate = await allocateMailAddress(db, account.displayName, domain).catch((e: unknown) => {
    // Nazwa bez liter: przy rejestracji darmowej to nie błąd
    // (adres powstaje dopiero przy aktywacji) — tu, przy
    // aktywacji, ratunkiem jest baza 'konto' z numerem ID.
    if (e instanceof HttpError && e.code === 'mail_address_unavailable' && account.publicId !== null) return null;
    throw e;
  });
  if (candidate === null) {
    candidate = `konto${account.publicId}@${domain}`;
  }
  let collisions = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (await insert(candidate)) return candidate;
    collisions += 1;
    if (collisions >= 2 && account.publicId !== null) {
      // Wariant z numerem ID: unikalny z definicji rejestru ID.
      const withId = mailAddressWithIdSuffix(account.displayName, domain, account.publicId)
        ?? `konto${account.publicId}@${domain}`;
      if (!(await isMailAddressTaken(db, withId))) {
        candidate = withId;
        continue;
      }
    }
    candidate = await allocateMailAddress(db, account.displayName, domain);
  }
  throw new HttpError(
    500,
    'mail_address_unavailable',
    'Nie udało się przydzielić adresu @axui.pl — spróbuj ponownie za chwilę.',
  );
}
