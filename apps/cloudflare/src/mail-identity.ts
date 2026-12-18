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
