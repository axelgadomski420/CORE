/**
 * CF-33 (FAZA 0 komfortowych przejść — projekt
 * ~/workspace/SSO-PRZEJSCIA-projekt.md §3.2): nośnik sesji
 * ekosystemu. Sesja `eco_…` z src/accounts.ts zostaje tym samym
 * mechanizmem (losowy token, w bazie wyłącznie hash SHA-256,
 * 30 dni, unieważnianie kasowaniem wiersza) — zmienia się tylko
 * nośnik: z localStorage + Bearer na httpOnly cookie na domenie
 * `.axui.pl`, żeby ta sama sesja działała na każdej subdomenie
 * rodziny (core/saldo/halo/lens/legal/concordia) bez tokenów
 * w adresie i bez kluczy na powierzchni użytkownika.
 *
 * SameSite=Lax: cookie płynie przy nawigacjach GET (wejście
 * z linku wchodzi zalogowane), nie płynie przy obcych POST-ach;
 * SameSite liczy WITRYNĘ (axui.pl), nie subdomenę — żądania
 * między subdomenami rodziny są same-site, o co chodzi.
 * Mutacje uwierzytelnione tym cookie dostają dodatkowo kontrolę
 * Origin w src/index.ts (strażnik CSRF fazy 0).
 */

export const SESSION_COOKIE_NAME = 'axui_session';

/** Max-Age zgodny z SESSION_TTL_MS w src/accounts.ts (30 dni).
 * Serwerowy limit bezczynności (7 dni) żyje w resolveSession —
 * cookie samo w sobie niczego nie przedłuża. */
export const SESSION_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}; Domain=.axui.pl; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_S}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; Domain=.axui.pl; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/** Token sesji z nagłówka Cookie żądania (albo null). Czyta
 * wyłącznie nasze cookie; inne cookie rodziny (host-only, np.
 * saldo_session) go nie interesują. */
export function sessionTokenFromCookie(req: Request): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE_NAME) continue;
    const value = part.slice(eq + 1).trim();
    return value ? decodeURIComponent(value) : null;
  }
  return null;
}

/** Token sesji z żądania niezależnie od nośnika: najpierw
 * `Authorization: Bearer eco_…` (droga maszynowa i przejściowa),
 * potem cookie `axui_session` (droga użytkownika). Klucze `rdr_…`
 * świadomie NIE są tu rozpoznawane jako sesja — to poświadczenie
 * maszynowe/operatorskie, nie logowanie użytkownika. */
export function sessionTokenFromRequest(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (header?.startsWith('Bearer ')) {
    const raw = header.slice('Bearer '.length).trim();
    if (raw.startsWith('eco_')) return raw;
  }
  return sessionTokenFromCookie(req);
}

/** Czy żądanie niesie sesję ekosystemu na nośniku cookie (a nie
 * Bearer)? Strażnik Origin w src/index.ts stosuje się tylko do
 * tej drogi: Bearer jest świadomym poświadczeniem maszynowym,
 * cookie przeglądarka dokleja sama — także do żądań wywołanych
 * przez obce witryny. */
export function sessionArrivesByCookie(req: Request): boolean {
  const header = req.headers.get('authorization');
  if (header?.startsWith('Bearer ')) return false;
  return sessionTokenFromCookie(req) !== null;
}

/** Kontrola Origin dla mutacji z cookie: dozwolone są wyłącznie
 * originy rodziny axui.pl (ta sama subdomena albo siostrzana —
 * aplikacje rodziny wołają CORE z własnego frontu) oraz brak
 * nagłówka Origin (klienci niesprzeglądarkowi cookie nie noszą;
 * SameSite=Lax i tak nie puści obcego POST-a z cookie).
 * Zwraca true, gdy żądanie wolno obsłużyć. */
export function originAllowedForCookieMutation(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  return host === 'axui.pl' || host.endsWith('.axui.pl');
}
