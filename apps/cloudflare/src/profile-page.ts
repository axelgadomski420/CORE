/**
 * CF-30 "EPICKI PROFIL" (2026-12-23): publiczna warstwa profilu
 * konta ekosystemu pod kanonicznym adresem /p/<ID>
 * (core.axui.pl/p/100; docelowo ten sam kształt na axui.pl/p/<ID>
 * wg projektu EPICKI-PROFIL-AXUI §10 pkt 11 — ID jest trwałe,
 * nazwy się zmieniają, więc adres jest po numerze).
 *
 * Strona jest renderowana serwerowo z PRAWDZIWYCH danych konta
 * i pokazuje wyłącznie warstwę publiczną z projektu §5: numer
 * ID, znak, nazwę wyświetlaną (jeśli właściciel jej nie ukrył —
 * profile_show_name) i datę dołączenia. Nic więcej tu nie ma:
 * żadnych danych kontaktowych, dokumentów ani aktywności.
 * Zasada ekosystemu: prywatne, dopóki sam nie opublikujesz;
 * numer jest publiczny z założenia, bo to on rozstrzyga, który
 * z wielu Janów Kowalskich jest który.
 *
 * Konto zamknięte ('deleted') i numer, który nigdy nie istniał,
 * odpowiadają tak samo: 404 bez szczegółów (numer spalony nie
 * zostawia publicznej tabliczki).
 */
import type { EcosystemAccountRow } from './accounts.js';
import { formatPublicId } from './account-id.js';

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

const MONTHS_PL = [
  'stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca',
  'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia',
];

/** "w miasteczku od grudnia 2026" — z prawdziwej daty utworzenia konta. */
export function joinedLabel(createdAtIso: string): string {
  const d = new Date(createdAtIso);
  if (Number.isNaN(d.getTime())) return '';
  return `od ${MONTHS_PL[d.getMonth()]} ${d.getFullYear()}`;
}

/** Znak AX (wariant B, te same dwa poligony co znak ekosystemu)
 * jako kafelek w kolorze profilu z białym znakiem — wzorzec
 * rodzinny: jeden kształt, zmienia się tylko kolor. */
function signTile(accent: string, size: number): string {
  return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 100 100" role="img" aria-label="Znak AXUI">'
    + '<rect width="100" height="100" rx="20" fill="' + accent + '"/>'
    + '<g transform="translate(8.96 19.00) scale(0.06200)"><g fill="#ffffff">'
    + '<path d="M615 0 L1280 1000 L1046 1000 L623 363 L231 1000 L0 1000 Z"/>'
    + '<path d="M1087 170 L1323 170 L684 1000 L445 1000 Z"/>'
    + '</g></g></svg>';
}

const PAGE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; background: #f6f6f4; color: #1c1c1e; }
  main { max-width: 560px; margin: 0 auto; padding: 48px 20px 64px; }
  .card { background: #ffffff; border: 1px solid #e4e4e0; border-radius: 20px; padding: 36px 28px; text-align: center; box-shadow: 0 8px 30px rgba(28,28,30,0.06); }
  .pid { font-size: 56px; font-weight: 800; letter-spacing: -0.02em; margin: 18px 0 2px; }
  .pname { font-size: 22px; font-weight: 600; margin: 2px 0 6px; }
  .pjoined { color: #6d6d72; font-size: 15px; margin: 0; }
  .note { color: #3a3a3c; font-size: 15px; line-height: 1.55; margin: 22px auto 0; max-width: 440px; }
  .foot { text-align: center; margin-top: 26px; color: #6d6d72; font-size: 13px; }
  .foot a { color: inherit; }
`;

export function renderPublicProfilePage(account: EcosystemAccountRow): string {
  const accent = account.profile_accent ?? '#3d348b';
  const idLabel = formatPublicId(account.public_id ?? 0);
  const nameHtml = account.profile_show_name === 1
    ? '\n      <p class="pname">' + escHtml(account.display_name) + '</p>'
    : '';
  const joined = joinedLabel(account.created_at);
  return '<!DOCTYPE html>\n'
    + '<html lang="pl">\n<head>\n<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + '<title>' + idLabel + ' — profil AXUI</title>\n'
    + '<meta name="description" content="Publiczny profil AXUI ' + idLabel + ': numer, znak i data dołączenia. Reszta profilu jest prywatna.">\n'
    + '<style>' + PAGE_CSS + '</style>\n</head>\n<body>\n<main>\n'
    + '  <div class="card">\n'
    + '    ' + signTile(accent, 96) + '\n'
    + '    <div class="pid">' + idLabel + '</div>'
    + nameHtml + '\n'
    + '    <p class="pjoined">W miasteczku AXUI ' + escHtml(joined) + '</p>\n'
    + '    <p class="note">To jest publiczna warstwa tego profilu — numer, znak i data dołączenia. '
    + 'Dane kontaktowe, dokumenty i aktywność w aplikacjach są prywatne i widzi je tylko właściciel konta. '
    + 'Tak działa całe AXUI: prywatne, dopóki sam nie opublikujesz.</p>\n'
    + '  </div>\n'
    + '  <p class="foot"><a href="https://axui.pl">axui.pl</a> — jedno konto do całego ekosystemu</p>\n'
    + '</main>\n</body>\n</html>';
}

export function renderProfileNotFoundPage(): string {
  return '<!DOCTYPE html>\n'
    + '<html lang="pl">\n<head>\n<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + '<title>Brak takiego profilu — AXUI</title>\n'
    + '<style>' + PAGE_CSS + '</style>\n</head>\n<body>\n<main>\n'
    + '  <div class="card">\n'
    + '    ' + signTile('#3d348b', 96) + '\n'
    + '    <div class="pid">404</div>\n'
    + '    <p class="note">Nie ma publicznego profilu o tym numerze. Numer mógł nigdy nie powstać '
    + 'albo konto zostało zamknięte — zamknięty numer jest spalany i nigdy nie wraca do obiegu.</p>\n'
    + '  </div>\n'
    + '  <p class="foot"><a href="https://axui.pl">axui.pl</a></p>\n'
    + '</main>\n</body>\n</html>';
}
