import { HttpError } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import type { Env } from './providers.js';
import { sha256Hex, timingSafeEqualHex } from './util.js';
import { createSession, listAppLinks } from './accounts.js';
import { identityTheme, type IdentityId } from './identity.js';

/**
 * CF-22 — AppLink: the ecosystem environment, live
 * (docs/ECOSYSTEM_IDENTITY.md §7 and §7a).
 *
 * One account, every app: a signed-in user moves CORE -> SALDO /
 * HALO (or arrives at CORE from a sibling app) WITHOUT a second
 * login. The mechanism (§7a):
 *
 *  - the token is issued by the identity home (CORE) for the
 *    caller's own organization only — never for another one;
 *  - format `ap1.<payload>.<signature>`: the payload is JSON
 *    {v, jti, sub (account id or null), org, app, iat, exp}; the
 *    signature is HMAC-SHA256 keyed with APPLINK_SECRET, the ONE
 *    secret shared by all three apps (each app holds the same
 *    value as its own Worker secret, so a sibling can verify a
 *    token locally; CORE additionally enforces single use here);
 *  - TTL 5 minutes; single use enforced in D1 (migration 0026:
 *    only the token's SHA-256 hash is stored, with used_at);
 *  - the exchange returns the account/organization claims; when
 *    the target is CORE itself and the token names an ecosystem
 *    account, the exchange also mints that account's ecosystem
 *    session, so the arriving browser lands signed in;
 *  - without APPLINK_SECRET every AppLink surface answers the
 *    honest status `applink_unconfigured` — nothing is issued,
 *    nothing is faked.
 *
 * The secret's VALUE never leaves the operator channel: it is
 * generated at deploy time, set as a Worker secret and kept in
 * ~/workspace/core-keys/applink.env (outside the repo) for SALDO
 * and HALO to paste into their own secret stores.
 */

export const APPLINK_TOKEN_TTL_SECONDS = 300;

export type ApplinkAppKey = 'core' | 'saldo' | 'halo';

export interface ApplinkApp {
  key: ApplinkAppKey;
  name: string;
  role: string;
  identity: IdentityId;
}

export const APPLINK_APPS: readonly ApplinkApp[] = [
  { key: 'core', name: 'CORE', role: 'Mózg ekosystemu — rozmowa, pamięć, decyzje', identity: 'CORE' },
  { key: 'saldo', name: 'SALDO', role: 'Finanse i księgowość', identity: 'SALDO_PRIVATE' },
  { key: 'halo', name: 'HALO', role: 'Sekretarka głosowa', identity: 'HALO' },
];

export function applinkConfigured(env: Env): boolean {
  return typeof env.APPLINK_SECRET === 'string' && env.APPLINK_SECRET.length >= 32;
}

/** Public base URL of a family app. CORE defaults to the request
 * origin (it serves /applink itself); HALO's production Worker is
 * the known default; SALDO has no default — until its production
 * address is configured (APPLINK_SALDO_URL) the entry honestly
 * reports app_url_unconfigured instead of inventing an address. */
export function applinkBaseUrl(env: Env, app: ApplinkAppKey, requestOrigin: string): string | null {
  if (app === 'core') return (env.APPLINK_CORE_URL ?? requestOrigin).replace(/\/$/, '');
  if (app === 'halo') return (env.APPLINK_HALO_URL ?? 'https://halo.axelgadomski.workers.dev').replace(/\/$/, '');
  return env.APPLINK_SALDO_URL ? env.APPLINK_SALDO_URL.replace(/\/$/, '') : null;
}

function b64urlEncode(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlEncodeBytes(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return b64urlEncode(bin);
}
function b64urlDecode(text: string): string {
  const pad = text.length % 4 === 0 ? '' : '='.repeat(4 - (text.length % 4));
  return atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

async function hmacSign(secret: string, payloadB64: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return b64urlEncodeBytes(new Uint8Array(sig));
}

interface ApplinkPayload {
  v: 1;
  jti: string;
  sub: string | null;
  org: string;
  app: ApplinkAppKey;
  iat: number;
  exp: number;
}

export interface IssuedApplinkToken {
  token: string;
  target_app: ApplinkAppKey;
  expires_at: string;
  /** Where the browser goes next; null when the target app's
   * public address is not configured (status says why). */
  url: string | null;
  url_status: 'ready' | 'app_url_unconfigured';
}

export async function issueApplinkToken(
  env: Env,
  input: { accountId: string | null; organizationId: string; targetApp: string; requestOrigin: string; actorType: string },
): Promise<IssuedApplinkToken> {
  if (!applinkConfigured(env)) {
    throw new HttpError(503, 'applink_unconfigured', 'AppLink nie jest skonfigurowane: brak sekretu APPLINK_SECRET w Workerze CORE. Przejścia między aplikacjami są wyłączone do czasu jego ustawienia.');
  }
  const app = APPLINK_APPS.find((a) => a.key === input.targetApp);
  if (!app) throw new HttpError(400, 'unknown_app', `Nieznana aplikacja ekosystemu: '${input.targetApp}'. Dozwolone: core, saldo, halo.`);
  const now = Date.now();
  const payload: ApplinkPayload = {
    v: 1,
    jti: newId(),
    sub: input.accountId,
    org: input.organizationId,
    app: app.key,
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + APPLINK_TOKEN_TTL_SECONDS,
  };
  const payloadB64 = b64urlEncode(JSON.stringify(payload));
  const signature = await hmacSign(env.APPLINK_SECRET!, payloadB64);
  const token = `ap1.${payloadB64}.${signature}`;
  const expiresAt = new Date(payload.exp * 1000).toISOString();
  await env.DB.prepare(
    'INSERT INTO applink_tokens (id, token_hash, account_id, organization_id, target_app, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
  )
    .bind(payload.jti, await sha256Hex(token), input.accountId, input.organizationId, app.key, nowIso(), expiresAt)
    .run();
  await appendAudit(env.DB, {
    organizationId: input.organizationId,
    userId: input.accountId,
    actorType: input.actorType,
    action: 'applink.token_issued',
    entityType: 'applink_token',
    entityId: payload.jti,
    metadata: { target_app: app.key, expires_at: expiresAt },
  }).catch(() => undefined);
  const base = applinkBaseUrl(env, app.key, input.requestOrigin);
  // Plain concatenation on purpose: nested template literals here
  // would desync the lexical egress scan in the test suite.
  const url = base === null ? null : app.key === 'core' ? base + '/applink#t=' + token : base + '/?applink_token=' + encodeURIComponent(token);
  return { token, target_app: app.key, expires_at: expiresAt, url, url_status: base === null ? 'app_url_unconfigured' : 'ready' };
}

export interface ExchangedApplinkToken {
  account_id: string | null;
  organization_id: string;
  target_app: ApplinkAppKey;
  /** Present only when the target is CORE and the token names an
   * ecosystem account: a fresh ecosystem session for the arriving
   * browser (the /applink page stores it like a login). */
  session_token?: string;
}

export async function exchangeApplinkToken(env: Env, token: string): Promise<ExchangedApplinkToken> {
  if (!applinkConfigured(env)) {
    throw new HttpError(503, 'applink_unconfigured', 'AppLink nie jest skonfigurowane: brak sekretu APPLINK_SECRET w Workerze CORE.');
  }
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3 || parts[0] !== 'ap1') {
    throw new HttpError(401, 'applink_token_invalid', 'Token AppLink ma nieprawidłowy format.');
  }
  const expected = await hmacSign(env.APPLINK_SECRET!, parts[1]!);
  if (!timingSafeEqualHex(await sha256Hex(expected), await sha256Hex(parts[2]!))) {
    throw new HttpError(401, 'applink_token_invalid', 'Podpis tokenu AppLink jest nieprawidłowy.');
  }
  let payload: ApplinkPayload;
  try {
    payload = JSON.parse(b64urlDecode(parts[1]!)) as ApplinkPayload;
  } catch {
    throw new HttpError(401, 'applink_token_invalid', 'Token AppLink jest uszkodzony.');
  }
  if (payload.v !== 1 || !payload.jti || !payload.org || !APPLINK_APPS.some((a) => a.key === payload.app)) {
    throw new HttpError(401, 'applink_token_invalid', 'Token AppLink jest uszkodzony.');
  }
  if (payload.exp * 1000 <= Date.now()) {
    throw new HttpError(401, 'applink_token_expired', 'Token AppLink wygasł (ważność 5 minut) — poproś o nowy link w aplikacji, z której wychodzisz.');
  }
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT id, used_at FROM applink_tokens WHERE token_hash = ?')
    .bind(tokenHash)
    .first<{ id: string; used_at: string | null }>();
  if (!row) throw new HttpError(401, 'applink_token_invalid', 'Token AppLink nie istnieje w rejestrze CORE.');
  if (row.used_at) throw new HttpError(409, 'applink_token_used', 'Ten token AppLink został już wykorzystany — przejścia są jednorazowe. Poproś o nowy link.');
  // Single use, race-safe: the consume only lands when nobody
  // else consumed the token first.
  const consumed = await env.DB.prepare('UPDATE applink_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
    .bind(nowIso(), tokenHash)
    .run();
  if (!consumed.meta || consumed.meta.changes === 0) {
    throw new HttpError(409, 'applink_token_used', 'Ten token AppLink został już wykorzystany — przejścia są jednorazowe. Poproś o nowy link.');
  }
  await appendAudit(env.DB, {
    organizationId: payload.org,
    userId: payload.sub,
    actorType: 'applink',
    action: 'applink.token_exchanged',
    entityType: 'applink_token',
    entityId: payload.jti,
    metadata: { target_app: payload.app },
  }).catch(() => undefined);
  const out: ExchangedApplinkToken = { account_id: payload.sub, organization_id: payload.org, target_app: payload.app };
  if (payload.app === 'core' && payload.sub) {
    out.session_token = await createSession(env.DB, payload.sub);
  }
  return out;
}

export interface ApplinkLinksView {
  status: 'ready' | 'applink_unconfigured';
  organization_id: string;
  apps: {
    key: ApplinkAppKey;
    name: string;
    role: string;
    link_status: string;
    base_url: string | null;
    url_status: 'ready' | 'app_url_unconfigured';
    is_here: boolean;
  }[];
}

export async function applinkLinks(env: Env, organizationId: string, requestOrigin: string): Promise<ApplinkLinksView> {
  const links = await listAppLinks(env.DB, organizationId).catch(() => []);
  const byKey = new Map(links.map((l) => [l.app_key, l.status]));
  return {
    status: applinkConfigured(env) ? 'ready' : 'applink_unconfigured',
    organization_id: organizationId,
    apps: APPLINK_APPS.map((app) => {
      const base = applinkBaseUrl(env, app.key, requestOrigin);
      return {
        key: app.key,
        name: app.name,
        role: app.role,
        link_status: byKey.get(app.key) ?? 'not_linked',
        base_url: base,
        url_status: base === null ? ('app_url_unconfigured' as const) : ('ready' as const),
        is_here: app.key === 'core',
      };
    }),
  };
}

// ------------------------------------------------------------ the public /applink page
// The ecosystem's front door (ECOSYSTEM_IDENTITY §7): a public
// start page on CORE's own address. It explains the one-account
// rule, carries the hero triangle (UI_SYSTEM §11 moment 13 — the
// light point travelling the SALDO–CORE–HALO triangle), exchanges
// an arriving token (#t=…) into a session, and hands the user to
// the apps. Registration itself lives in the PWA (one form for
// the whole ecosystem); this page's single register button leads
// exactly there.
const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escHtml(s: string): string {
  // Char-by-char on purpose: a regex character class holding both
  // quote characters would desync the lexical egress scan.
  let out = '';
  for (const ch of s) out += HTML_ESCAPES[ch] ?? ch;
  return out;
}

export function renderApplinkPage(env: Env, requestOrigin: string): string {
  const configured = applinkConfigured(env);
  const core = identityTheme('CORE');
  const saldo = identityTheme('SALDO_PRIVATE');
  const halo = identityTheme('HALO');
  const saldoBase = applinkBaseUrl(env, 'saldo', requestOrigin);
  const haloBase = applinkBaseUrl(env, 'halo', requestOrigin);
  // The action HTML is composed with plain strings, not a nested
  // template literal — nesting would desync the lexical egress scan.
  const appCard = (app: ApplinkApp, accent: string, href: string | null, here: boolean): string => {
    const action = here
      ? '<span class="app-state">Jesteś tutaj — to dom Twojego konta</span>'
      : href
        ? '<a class="app-go" href="' + escHtml(href) + '">Otwórz ' + app.name + '</a>'
        : '<span class="app-state">Adres aplikacji nie jest jeszcze skonfigurowany (app_url_unconfigured)</span>';
    return `
    <div class="app" style="--app-acc:${accent}">
      <div class="app-head"><span class="app-icon" aria-hidden="true">${identityTheme(app.identity).icon}</span><b>${app.name}</b></div>
      <p>${app.role}</p>
      ${action}
    </div>`;
  };
  return `<!DOCTYPE html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AppLink — jeden ekosystem: CORE · SALDO · HALO</title>
<style>
  :root { color-scheme: dark; --bg:#0b0e13; --panel:#12161d; --line:#2b3648; --txt:#eef3f9; --mut:#a9b6c6; --acc:${core.accentDark}; }
  * { box-sizing: border-box; }
  body { margin:0; background: radial-gradient(120% 340px at 50% -80px, rgba(165,160,255,.10), rgba(11,14,19,0) 70%), var(--bg); color:var(--txt); font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  main { max-width: 880px; margin: 0 auto; padding: 28px 18px 48px; }
  h1 { font-size: 30px; letter-spacing:.02em; margin: 6px 0 8px; }
  .lead { color: var(--mut); font-size: 17px; max-width: 62ch; }
  .tri { display:block; width: min(520px, 100%); margin: 18px auto 4px; }
  .tri-axis { stroke: var(--line); stroke-width: 1.5; }
  .tri-node { fill: var(--panel); stroke-width: 2.5; }
  .tri-label { fill: var(--txt); font-size: 13px; font-weight: 650; text-anchor: middle; letter-spacing: .08em; }
  .tri-sub { fill: var(--mut); font-size: 10.5px; text-anchor: middle; }
  #triDot { filter: drop-shadow(0 0 7px var(--acc)); }
  .apps { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; margin-top: 20px; }
  .app { background: linear-gradient(180deg, rgba(255,255,255,.05), rgba(255,255,255,.015) 42%, var(--panel)); border:1px solid var(--line); border-top: 3px solid var(--app-acc); border-radius: 14px; padding: 16px; }
  .app-head { display:flex; align-items:center; gap:10px; font-size: 18px; }
  .app-icon { color: var(--app-acc); font-size: 20px; }
  .app p { color: var(--mut); margin: 8px 0 12px; }
  .app-go { display:inline-block; min-height:44px; padding: 10px 16px; border-radius: 8px; background: var(--app-acc); color: #101828; font-weight: 650; text-decoration: none; }
  .app-state { color: var(--mut); font-size: 14.5px; }
  .cta { margin-top: 26px; text-align: center; }
  .cta a { display:inline-block; min-height: 48px; padding: 12px 26px; border-radius: 10px; background: var(--acc); color: #241d5e; font-weight: 700; font-size: 17px; text-decoration: none; box-shadow: 0 0 18px rgba(165,160,255,.35); }
  .status { margin-top: 18px; padding: 12px 14px; border: 1px dashed var(--line); border-radius: 10px; color: var(--mut); font-size: 14.5px; }
  .status b { color: var(--txt); }
  footer { margin-top: 34px; color: var(--mut); font-size: 13.5px; text-align: center; }
  footer a { color: var(--acc); }
  @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
</style>
</head>
<body>
<main>
  <p style="color:var(--acc);letter-spacing:.14em;font-weight:650;margin:0">APPLINK · EKOSYSTEM</p>
  <h1>Jedno konto. Cały ekosystem.</h1>
  <p class="lead"><b>CORE to podstawa ekosystemu</b> — mózg, na którym stoją SALDO (finanse i księgowość) i HALO (sekretarka głosowa). Konto zakładasz raz, tutaj w CORE, a potem przechodzisz między aplikacjami bez ponownego logowania: AppLink niesie Cię bezpiecznie, jednorazowym tokenem ważnym 5 minut.</p>
  <svg class="tri" viewBox="0 0 520 240" role="img" aria-label="Trójkąt ekosystemu: SALDO, CORE i HALO połączone wokół jednego konta">
    <path class="tri-axis" d="M110,190 L260,50 L410,190 Z" fill="none"/>
    <circle class="tri-node" cx="110" cy="190" r="17" stroke="${saldo.accentDark}"/>
    <circle class="tri-node" cx="260" cy="50" r="20" stroke="${core.accentDark}"/>
    <circle class="tri-node" cx="410" cy="190" r="17" stroke="${halo.accentDark}"/>
    <text class="tri-label" x="110" y="226">SALDO</text>
    <text class="tri-sub" x="110" y="240">finanse</text>
    <text class="tri-label" x="260" y="24">CORE</text>
    <text class="tri-sub" x="260" y="88">podstawa · mózg</text>
    <text class="tri-label" x="410" y="226">HALO</text>
    <text class="tri-sub" x="410" y="240">sekretarka</text>
    <circle id="triDot" r="5.5" fill="${core.accentDark}" cx="260" cy="50">
      <animateMotion dur="7s" repeatCount="indefinite" path="M260,50 L410,190 L110,190 Z"/>
    </circle>
  </svg>
  <div class="apps">
    ${appCard(APPLINK_APPS[1]!, saldo.accentDark, saldoBase, false)}
    ${appCard(APPLINK_APPS[0]!, core.accentDark, '/', true)}
    ${appCard(APPLINK_APPS[2]!, halo.accentDark, haloBase, false)}
  </div>
  <div class="cta"><a href="/">Załóż konto ekosystemu</a></div>
  <div class="status" id="applinkStatus">${configured ? 'AppLink: <b>gotowe</b> — przejścia między aplikacjami działają na jednorazowych tokenach (5 minut, jeden raz).' : 'AppLink: <b>applink_unconfigured</b> — serwer nie ma jeszcze ustawionego wspólnego sekretu ekosystemu, więc przejścia bez logowania są wyłączone. Konta i aplikacje działają jak dotąd; każda aplikacja prosi o własne logowanie.'}</div>
  <footer>CORE · SALDO · HALO — jeden ekosystem Axela Gadomskiego. Dokumenty prawne znajdziesz w aplikacji CORE w zakładce „RODO i prawo".</footer>
</main>
<script>
(function () {
  var m = /(?:^#|&)t=([^&]+)/.exec(location.hash || '');
  if (!m) return;
  var token = decodeURIComponent(m[1]);
  history.replaceState(null, '', location.pathname);
  var box = document.getElementById('applinkStatus');
  box.innerHTML = 'Sprawdzam jednorazowy token przejścia…';
  fetch('/v1/applink/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: token }) })
    .then(function (res) { return res.json().then(function (body) { return { status: res.status, body: body }; }); })
    .then(function (r) {
      if (r.status === 200 && r.body.session_token) {
        try { localStorage.setItem('core_api_key', r.body.session_token); } catch (e) {}
        box.innerHTML = '<b>Przejście przyjęte.</b> Jesteś w CORE na swoim koncie ekosystemu — bez drugiego logowania. <a href="/">Otwórz aplikację</a>';
      } else if (r.status === 200) {
        box.innerHTML = '<b>Przejście przyjęte.</b> Token był ważny i został wykorzystany (jednorazowo).';
      } else {
        box.innerHTML = 'Token przejścia nie zadziałał: <b>' + (r.body.error ? r.body.error.code : ('HTTP ' + r.status)) + '</b> — poproś o nowy link w aplikacji, z której wychodzisz.';
      }
    })
    .catch(function () { box.innerHTML = 'Nie udało się sprawdzić tokenu przejścia — brak połączenia z serwerem.'; });
})();
</script>
</body>
</html>`;
}
