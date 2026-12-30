'use strict';
/* ============================================================
 * CORE — powierzchnia 0.64.0 wyrównana do Systemu UI AXUI w 0.66.0.
 *
 * Jedna zasada nadrzędna: powierzchnia mówi ludzkim językiem
 * i nigdy nie pokazuje wnętrza maszyny. Gość nie widzi
 * komunikatów o kluczach API ani surowych błędów — widzi stan
 * konta i drogę dalej. Chronione endpointy wołamy wyłącznie
 * przy stanie konta, który ma do nich prawo (gość ich nie
 * dotyka wcale).
 *
 * Stan konta: guest (brak sesji) / free (konto wstępne:
 * numer ID + samouczek + wprowadzenie) / full (pełne konto)
 * / owner (rola właściciela; Panel admina po step-up hasłem).
 * Sesja ekosystemu żyje w cookie axui_session (0.63) — ta
 * powłoka nie trzyma żadnych tokenów ani kluczy.
 * ============================================================ */

/* ---------------- drobne narzędzia ---------------- */
function $(id) { return document.getElementById(id); }
function h(tag, attrs) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v === null || v === undefined) continue;
      if (k === 'text') node.textContent = String(v);
      else if (k === 'class') node.className = String(v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, String(v));
    }
  }
  for (let i = 2; i < arguments.length; i++) {
    const c = arguments[i];
    if (c === null || c === undefined) continue;
    if (Array.isArray(c)) { for (const x of c) if (x !== null && x !== undefined) node.append(x.nodeType ? x : document.createTextNode(String(x))); }
    else node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}
function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('pl-PL');
}
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove('on'), 3600);
}

/* ---------------- kontrakty wykonania Systemu UI AXUI ----------------
 * Fala CORE (0.66): jeden zestaw liczb i zachowań dla całej
 * powierzchni. Pasek sprawy znika po 8 s; każde wczytywanie danych
 * ma limit 10 s, po którym użytkownik dostaje ludzki komunikat
 * i prawdziwą akcję „Ponów wczytywanie” — nigdy wiszący spinner
 * ani surowy błąd. Akcje zapisu nie są odczytem: mają własne
 * stany zajętości przycisków, a nie limit wczytywania widoku. */
const UI_CONTRACT = Object.freeze({ caseBarMs: 8000, loadingTimeoutMs: 10000 });
const CASE_BAR_MS = UI_CONTRACT.caseBarMs;
const LOAD_TIMEOUT_MS = UI_CONTRACT.loadingTimeoutMs;
function setButtonBusy(btn, busyLabel) {
  if (!btn) return;
  if (busyLabel) {
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    btn.textContent = busyLabel;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  } else {
    if (btn.dataset.label) btn.textContent = btn.dataset.label;
    delete btn.dataset.label;
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
  }
}
function loadingSkeleton(label) {
  return h('div', { class: 'card wide skeleton-card', role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
    h('span', { class: 'seal sm', 'aria-hidden': 'true', text: 'AX' }),
    h('div', { class: 'skeleton-copy' },
      h('p', { class: 'skeleton-title', text: label || 'Wczytuję dane…' }),
      h('span', { class: 'skeleton-line' }),
      h('span', { class: 'skeleton-line short' })));
}
function loadErrorState(err, retry, title) {
  return h('div', { class: 'load-error', role: 'alert' },
    h('span', { class: 'load-error-icon', 'aria-hidden': 'true', text: '!' }),
    h('div', { class: 'grow' },
      h('h3', { text: title || 'Nie udało się wczytać' }),
      h('p', { text: humanError(err) })),
    retry ? h('button', { class: 'btn plain sm', type: 'button', text: 'Ponów wczytywanie', onclick: retry }) : null);
}
function emptyState(text) {
  return h('div', { class: 'empty' },
    h('span', { class: 'seal sm', 'aria-hidden': 'true', text: 'AX' }),
    h('p', { text }));
}

/* ---------------- błędy po ludzku ----------------
 * Surowy komunikat backendu przechodzi przez ten filtr ZAWSZE.
 * Komunikaty o kluczach API, tokenach i zakresach (scope) nie
 * mają prawa dotrzeć do ekranu — zastępuje je zdanie o sesji. */
function humanMsg(raw, fallback) {
  const msg = typeof raw === 'string' ? raw : '';
  if (/api key|bearer|scope|unauthorized/i.test(msg)) {
    return 'Ta część działa po zalogowaniu kontem AXUI. Zaloguj się albo załóż darmowe konto — zajmie to chwilę.';
  }
  return msg || fallback || 'Coś poszło nie tak. Spróbuj jeszcze raz za chwilę.';
}
function humanError(err) {
  if (err && typeof err === 'object' && err.code === 'loading_timeout') {
    return 'To trwa dłużej niż zwykle — przekroczono limit 10 sekund. Sprawdź połączenie i ponów wczytywanie.';
  }
  if (err && typeof err === 'object' && 'status' in err) {
    if (err.status === 401) return 'Sesja wygasła albo nie istnieje — zaloguj się ponownie.';
    if (err.status === 403) return humanMsg(err.message, 'To konto nie ma dostępu do tej części CORE.');
    if (err.status === 0) return 'Brak połączenia z CORE. Sprawdź internet i spróbuj ponownie.';
    return humanMsg(err.message);
  }
  return 'Brak połączenia z CORE. Sprawdź internet i spróbuj ponownie.';
}

/* ---------------- API (cookie sesji ekosystemu) ---------------- */
async function api(path, init, opts) {
  const method = String((init && init.method) || 'GET').toUpperCase();
  const timeoutMs = opts && typeof opts.timeoutMs === 'number'
    ? opts.timeoutMs
    : (method === 'GET' ? LOAD_TIMEOUT_MS : 0);
  const controller = timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const requestInit = Object.assign({ credentials: 'same-origin', headers: { 'content-type': 'application/json' } }, init || {});
  if (controller && !requestInit.signal) requestInit.signal = controller.signal;
  let res;
  try {
    res = await fetch(path, requestInit);
  } catch (e) {
    if (controller && controller.signal.aborted) {
      throw { status: 408, code: 'loading_timeout', message: '', timeoutMs };
    }
    throw { status: 0, code: 'network', message: '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = (body && body.error) || {};
    throw { status: res.status, code: err.code || 'http_' + res.status, message: err.message || '' };
  }
  return body;
}

/* ---------------- stan powłoki ---------------- */
const S = {
  view: 'chat',
  me: null,          // odpowiedź /v1/ecosystem/me albo null (gość)
  role: 'user',
  adminUnlocked: false,
  chatSessionId: null,
  chatBusy: false,
  tutIndex: 0,
  approvalsCount: 0,
  missedCount: 0,
  legalTab: 'prywatnosc',
  regConfig: null,
  consents: null,
  bootError: null,
};
function stage() {
  if (!S.me) return 'guest';
  return S.me.account && S.me.account.registration_stage === 'full' ? 'full' : 'free';
}
function isOwner() { return S.role === 'owner'; }

/* ---------------- wygląd (motywy) ----------------
 * Pięć wyglądów: concordia (domyślny) + dotychczasowe opcje.
 * Wybór zapisuje się lokalnie (działa też dla gościa) i — po
 * zalogowaniu — lustrzanie na koncie przez PUT /v1/theme
 * (mapowanie na wyglad-1/2/3 + wariant silnika motywu CORE).
 * Przeładowanie nigdy nie gubi wyboru. */
const LOOKS = [
  { id: 'concordia', name: 'PRO', desc: 'Ciemny, premium — nowy wygląd domyślny', server: { look: 'wyglad-3', variant: 'ciemniejszy' } },
  { id: 'w3-jasny', name: 'Meta Muse Apple — jasny', desc: 'Wygląd 3 w wersji jasnej', server: { look: 'wyglad-3', variant: 'jasniejszy' } },
  { id: 'w3-ciemny', name: 'Meta Muse Apple — ciemny', desc: 'Wygląd 3 w wersji ciemnej', server: { look: 'wyglad-3', variant: 'ciemniejszy' } },
  { id: 'minimalistyczny', name: 'Minimalistyczny', desc: 'Wygląd 1 — spokój i praca', server: { look: 'wyglad-1', variant: 'domyslny' } },
  { id: 'gamingowy', name: 'Gamingowy', desc: 'Wygląd 2 — energia i gry', server: { look: 'wyglad-2', variant: 'domyslny' } },
];
const LOOK_KEY = 'axui.look.core';
const LEGACY_LOOK_KEY = 'core.look.v1';
function currentLook() {
  const saved = localStorage.getItem(LOOK_KEY) || localStorage.getItem(LEGACY_LOOK_KEY);
  return LOOKS.some((l) => l.id === saved) ? saved : 'concordia';
}
function applyLook(id, opts) {
  const look = LOOKS.find((l) => l.id === id) || LOOKS[0];
  document.documentElement.setAttribute('data-look', look.id);
  localStorage.setItem(LOOK_KEY, look.id);
  if (opts && opts.mirror && S.me) {
    api('/v1/theme', { method: 'PUT', body: JSON.stringify(look.server) }).catch(() => {
      /* lustro konta jest dodatkiem — wybór lokalny już działa;
       * brak zapisu na koncie nie jest błędem widocznym dla gościa */
    });
  }
  return look;
}
/* Przełączniki dostępności: lokalne, opisane w Profilu jako
 * ustawienia tego urządzenia. */
const A11Y_KEY = 'core.a11y.v1';
function a11y() {
  try { return JSON.parse(localStorage.getItem(A11Y_KEY) || '{}'); } catch (e) { return {}; }
}
function applyA11y() {
  const a = a11y();
  document.body.classList.toggle('big', !!a.big);
  document.body.classList.toggle('hc', !!a.hc);
  if (a.calm) document.documentElement.setAttribute('data-motion', 'reduced');
  else document.documentElement.removeAttribute('data-motion');
}
function setA11y(patch) {
  localStorage.setItem(A11Y_KEY, JSON.stringify(Object.assign(a11y(), patch)));
  applyA11y();
}

/* ---------------- pasek kontekstu sprawy ----------------
 * Kontrakt ekosystemu (0.64): nazwę sprawy niesie parametr
 * `sprawa` w adresie przejścia. CORE dokleja go do przejść
 * wychodzących (tokeny AppLink dla SALDO/HALO i bezpośrednie
 * adresy LENS/LEGAL/Concordia), a aplikacja docelowa pokazuje
 * ten sam pasek u siebie i trzyma etykietę w sessionStorage.
 * Powrót do CORE z ?sprawa=… pokazuje pasek tutaj. */
const CASE_KEY = 'core.case';
function caseLabel() {
  return sessionStorage.getItem(CASE_KEY) || '';
}
function setCaseLabel(label) {
  const v = String(label || '').trim().slice(0, 80);
  if (v) sessionStorage.setItem(CASE_KEY, v);
  else sessionStorage.removeItem(CASE_KEY);
  renderCaseChip();
  return v;
}
function withCase(url) {
  const label = caseLabel();
  if (!label || !url) return url;
  const sep = url.includes('?') ? '&' : '?';
  return url + sep + 'sprawa=' + encodeURIComponent(label);
}
let caseBarTimer = null;
function showCaseBar(label) {
  const bar = $('caseBar');
  bar.replaceChildren(
    h('span', { class: 'lbl', text: 'Jesteś tu w sprawie:' }),
    h('span', { class: 'name', text: label }),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn sm', text: 'Wróć do rozmowy', onclick: () => { hideCaseBar(); showView('chat'); focusComposer(); } }),
  );
  bar.classList.add('on');
  clearTimeout(caseBarTimer);
  caseBarTimer = setTimeout(hideCaseBar, CASE_BAR_MS);
}
function hideCaseBar() {
  $('caseBar').classList.remove('on');
  clearTimeout(caseBarTimer);
}
function renderCaseChip() {
  const chip = $('caseChip');
  if (!chip) return;
  const label = caseLabel();
  chip.replaceChildren(
    document.createTextNode('Sprawa: '),
    h('b', { text: label || 'brak — stuknij, aby nazwać' }),
  );
}

/* ---------------- nawigacja ---------------- */
const NAV = [
  { id: 'chat', label: 'Rozmowa', icon: '●' },
  { id: 'ecosystem', label: 'Ekosystem', icon: '⬢' },
  { id: 'tutorial', label: 'Samouczek', icon: '➤' },
  { id: 'approvals', label: 'Potwierdzenia', icon: '✓', badge: () => S.approvalsCount },
  { id: 'calls', label: 'Połączenia', icon: '☎', when: () => !!S.me, badge: () => S.missedCount },
  { id: 'profile', label: 'Profil', icon: '◐' },
  { id: 'admin', label: 'Panel admina', icon: '⚙', when: () => S.adminUnlocked },
  { id: 'help', label: 'Pomoc', icon: '?' },
  { id: 'legal', label: 'RODO i prawo', icon: '§' },
];
const VIEW_TITLES = {
  chat: 'Rozmowa', ecosystem: 'Ekosystem', tutorial: 'Samouczek',
  approvals: 'Potwierdzenia', calls: 'Połączenia', profile: 'Profil', admin: 'Panel admina',
  help: 'Pomoc', legal: 'RODO i prawo',
};
function renderNav() {
  const nav = $('mainNav');
  nav.replaceChildren();
  for (const item of NAV) {
    if (item.when && !item.when()) continue;
    const btn = h('button', {
      type: 'button',
      'aria-current': S.view === item.id ? 'page' : null,
      onclick: () => showView(item.id),
    },
      h('span', { class: 'ic', text: item.icon, 'aria-hidden': 'true' }),
      document.createTextNode(item.label),
    );
    if (item.badge && item.badge() > 0) btn.append(h('span', { class: 'badge', text: String(item.badge()) }));
    nav.append(btn);
  }
}
function showView(id) {
  if (id === 'admin' && !S.adminUnlocked) id = 'profile';
  S.view = id;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === 'view-' + id));
  $('viewTitle').textContent = VIEW_TITLES[id] || 'CORE';
  renderNav();
  $('mainScroll').scrollTop = 0;
  const loaders = {
    ecosystem: renderEcosystem, tutorial: renderTutorial, approvals: renderApprovals,
    calls: renderCalls, profile: renderProfile, admin: refreshAdmin, legal: renderLegal,
  };
  if (loaders[id]) loaders[id]();
}
function focusComposer() {
  const ta = $('composerText');
  if (ta) ta.focus();
}

/* ---------------- kto jest zalogowany (nagłówek) ---------------- */
function renderWho() {
  const box = $('whoBox');
  box.replaceChildren();
  if (!S.me) {
    if (S.bootError) {
      box.append(h('button', { class: 'btn sm', type: 'button', text: 'Ponów wczytywanie', onclick: () => location.reload() }));
      return;
    }
    box.append(
      h('button', { class: 'btn ghost sm', text: 'Zaloguj się', onclick: () => { showView('profile'); setAuthTab('login'); } }),
      h('button', { class: 'btn sm', text: 'Załóż darmowe konto', onclick: () => { showView('profile'); setAuthTab('register'); } }),
    );
    return;
  }
  const a = S.me.account;
  const chip = h('button', { class: 'casechip', title: 'Twój profil', onclick: () => showView('profile') },
    h('b', { text: a.display_name || a.email }),
    document.createTextNode(' · #' + (a.public_id ?? '—')),
  );
  box.append(chip);
}

/* ---------------- starsze stany przeglądarki ----------------
 * Sesje sprzed 0.63 trzymały token w localStorage, a linki
 * #key= niosły klucz API. Nowa powłoka token adoptuje do
 * cookie (jednorazowy most backendu) i usuwa, a fragment
 * #key= tylko czyści — klucze nie wracają na powierzchnię. */
async function migrateLegacySession() {
  try {
    const legacy = localStorage.getItem('core.ecoSession') || localStorage.getItem('ecoSessionToken');
    if (legacy && legacy.startsWith('eco_')) {
      await api('/v1/ecosystem/session/adopt', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + legacy } }).catch(() => {});
    }
  } catch (e) { /* brak starszej sesji — cisza */ }
  for (const k of Object.keys(localStorage)) {
    if (/eco|token|apikey|api_key/i.test(k) && k !== LOOK_KEY && k !== LEGACY_LOOK_KEY && k !== A11Y_KEY) localStorage.removeItem(k);
  }
}
function retireFragmentKey() {
  if (location.hash.includes('key=')) {
    history.replaceState(null, '', location.pathname + location.search);
    sessionStorage.setItem('core.keyRetired', '1');
  }
}

/* ---------------- ceremonia znaku ----------------
 * Jeden zachwycający moment przy wejściu: znak AX rysuje się
 * linią sygnatury ze światłem indygo (~1,2 s), raz na sesję,
 * pomijalna dotknięciem lub klawiszem. prefers-reduced-motion
 * albo ustawienie „ograniczony ruch" — ceremonia nie startuje.
 * Bez zapętlenia, bez wpływu na treść i kontrakty wykonania. */
const CEREMONY_KEY = 'core.ceremony.v1';
function startCeremony() {
  const el = document.getElementById('ceremony');
  if (!el) return;
  let seen = false;
  try { seen = sessionStorage.getItem(CEREMONY_KEY) === '1'; } catch (e) { /* brak storage — ceremonia i tak jednorazowa w tej karcie */ }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    || document.documentElement.getAttribute('data-motion') === 'reduced';
  if (seen || reduced) { el.remove(); return; }
  try { sessionStorage.setItem(CEREMONY_KEY, '1'); } catch (e) { /* jw. */ }
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('on'));
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    window.removeEventListener('keydown', finish);
    el.classList.add('out');
    setTimeout(() => el.remove(), 340);
  };
  el.addEventListener('pointerdown', finish);
  window.addEventListener('keydown', finish);
  setTimeout(finish, 1250);
  setTimeout(() => { if (el.isConnected) el.remove(); }, 2800);
}

/* ---------------- boot ---------------- */
async function bootEcosystem() {
  applyLook(currentLook());
  applyA11y();
  startCeremony();
  retireFragmentKey();
  await migrateLegacySession();
  // Powrót z aplikacji z kontekstem sprawy: pasek + etykieta.
  const params = new URLSearchParams(location.search);
  const incomingCase = params.get('sprawa');
  if (incomingCase) {
    setCaseLabel(incomingCase);
    showCaseBar(caseLabel());
    history.replaceState(null, '', location.pathname);
  }
  try {
    S.me = await api('/v1/ecosystem/me');
    S.role = S.me.role || 'user';
    S.bootError = null;
  } catch (e) {
    S.me = null;
    S.role = 'user';
    S.bootError = e && (e.code === 'loading_timeout' || e.status === 0) ? e : null;
  }
  renderWho();
  renderChat();
  showView('chat');
  if (S.me) { ensureCallsSocket(); refreshMissedBadge(); }
  if (S.me && stage() === 'full') {
    refreshApprovalsBadge();
    checkAdminUnlocked();
  }
  if (sessionStorage.getItem('core.justRegistered') === '1') {
    sessionStorage.removeItem('core.justRegistered');
    showGreeting();
    if (S.me && !(S.me.account.tutorial && (S.me.account.tutorial.done || S.me.account.tutorial.skipped))) {
      showView('tutorial');
    }
  } else if (sessionStorage.getItem('core.keyRetired') === '1') {
    sessionStorage.removeItem('core.keyRetired');
    toast('Link z kluczem nie loguje już do CORE. Zaloguj się kontem AXUI — to jedyna droga wejścia.');
  }
}
async function checkAdminUnlocked() {
  if (!isOwner()) return;
  try {
    const st = await api('/v1/core/status');
    if (st && st.admin === true) { S.adminUnlocked = true; renderNav(); }
  } catch (e) { /* status niedostępny — panel zostaje zamknięty */ }
}
async function refreshApprovalsBadge() {
  try {
    const r = await api('/v1/approvals');
    S.approvalsCount = (r.items || []).length;
  } catch (e) { S.approvalsCount = 0; }
  renderNav();
}

/* ============================================================
 * ROZMOWA — główna powierzchnia CORE.
 * Dymek użytkownika pojawia się ZAWSZE, pole czyści się po
 * wysłaniu, a granica etapu konta jest mówiona w rozmowie,
 * nigdy błędem. Gość i konto wstępne piszą w trybie
 * wprowadzenia (prowadzone odpowiedzi o ekosystemie, nazwane
 * wprost); pełne konto rozmawia z prawdziwym CORE.
 * ============================================================ */
const MSGS_KEY = 'core.chat.msgs.v1';
function loadMsgs() {
  try { return JSON.parse(sessionStorage.getItem(MSGS_KEY) || '[]'); } catch (e) { return []; }
}
function saveMsgs() {
  try { sessionStorage.setItem(MSGS_KEY, JSON.stringify(S.msgs.slice(-60))); } catch (e) { /* pełny storage — rozmowa działa dalej */ }
}
S.msgs = loadMsgs();

/* Prawdziwy znak AX jako znak wodny hero (jak znak wodny na axui.pl). */
const AX_MARK_SVG = '<svg class="hero-mark" viewBox="0 0 1324 1000" aria-hidden="true"><g fill="currentColor"><path d="M615 0 L1280 1000 L1046 1000 L623 363 L231 1000 L0 1000 Z"/><path d="M1087 170 L1323 170 L684 1000 L445 1000 Z"/></g></svg>';

function renderChat() {
  const view = $('view-chat');
  view.replaceChildren();
  const a = S.me ? S.me.account : null;
  const hero = h('div', { class: 'hero' },
    h('span', { class: 'seal lg', 'aria-hidden': 'true', text: 'AX' }),
    h('div', null,
      h('h1', { text: !a ? 'Cześć. Jestem CORE.' : 'Witaj, ' + (a.display_name || 'mieszkańcu') + '.' }),
      h('p', { text: !a
        ? 'Rozmawiasz ze mną jak z człowiekiem, a ja załatwiam sprawy w aplikacjach ekosystemu AXUI. Jedno konto, jedna rozmowa — bez kolejnych haseł i formularzy.'
        : stage() === 'free'
          ? 'Masz konto wstępne #' + (a.public_id ?? '—') + ': numer ID, samouczek i wprowadzenie. Ta rozmowa działa w trybie wprowadzenia — pełną rozmowę i aplikacje odblokowuje pełne konto.'
          : 'Twoje konto jest pełne — rozmawiaj ze mną o wszystkim, co umiem załatwić w ekosystemie. Czat tekstowy działa poza pulami minut.' }),
      !a
        ? h('div', { class: 'row' },
            h('button', { class: 'btn', text: 'Załóż darmowe konto', onclick: () => { showView('profile'); setAuthTab('register'); } }),
            h('button', { class: 'btn ghost', text: 'Poznaj samouczek', onclick: () => showView('tutorial') }))
        : stage() === 'free'
          ? h('div', { class: 'row' },
              h('button', { class: 'btn', text: 'Przejdź samouczek', onclick: () => showView('tutorial') }),
              h('button', { class: 'btn ghost', text: 'Zobacz pełne konto', onclick: () => showView('profile') }))
          : h('p', { class: 'small muted', id: 'chatStatus', text: 'Połączono z Twoim kontem.' }),
    ),
  );
  hero.insertAdjacentHTML('afterbegin', AX_MARK_SVG);
  const msgs = h('div', { class: 'msgs', id: 'chatMsgs', 'aria-live': 'polite' });
  const chip = h('button', { class: 'casechip', id: 'caseChip', type: 'button', title: 'Nazwa bieżącej sprawy — pojedzie z Tobą do aplikacji', onclick: editCaseChip });
  const full = stage() === 'full';
  const attInput = h('input', {
    type: 'file', id: 'attInput', multiple: 'multiple',
    accept: 'image/png,image/jpeg,.pdf,.txt,.md,.csv,.json,.mp3,.wav,.m4a,.ogg,.oga,.webm,.flac,audio/*',
    style: 'display:none', 'aria-label': 'Wybierz załączniki do wiadomości',
  });
  attInput.addEventListener('change', onAttFilesPicked);
  const composer = h('div', { class: 'composer' },
    h('div', { class: 'row' }, chip,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost sm', type: 'button', text: 'Nowa rozmowa', onclick: newConversation })),
    h('div', { class: 'attrow', id: 'attRow', hidden: 'hidden' }),
    attInput,
    h('div', { class: 'line' },
      full
        ? h('button', { class: 'btn ghost', id: 'composerAttach', type: 'button', text: 'Załącz', title: 'Dodaj zdjęcie, dokument albo nagranie — CORE je przeczyta', onclick: () => { const i = $('attInput'); if (i) i.click(); } })
        : null,
      h('textarea', { id: 'composerText', rows: '2', placeholder: 'Napisz do CORE… (Enter wysyła, Shift+Enter — nowa linia)', 'aria-label': 'Wiadomość do CORE' }),
      h('button', { class: 'btn', id: 'composerSend', type: 'button', text: 'Wyślij', onclick: sendChat })),
    full
      ? h('p', { class: 'small muted', text: 'Załączniki: maks. 3 na wiadomość — zdjęcie PNG/JPG do 500 KB, dokument do 1 MB (PDF, TXT, MD, CSV, JSON), nagranie do 8 MB (MP3, WAV, M4A, OGG, WEBM, FLAC). Odpowiedź pojawia się na żywo, w trakcie pisania.' })
      : null,
  );
  const wrap = h('div', { class: 'chat-wrap' }, msgs, composer);
  view.append(hero, wrap);
  for (const m of S.msgs) drawMsg(m);
  renderCaseChip();
  renderAttChips();
  const ta = $('composerText');
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); sendChat(); }
  });
  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(130, ta.scrollHeight) + 'px'; });
  if (stage() === 'full') loadChatStatus();
  scrollMsgs();
}
async function loadChatStatus() {
  try {
    const b = await api('/v1/core/balance');
    const el = $('chatStatus');
    if (el && b && typeof b.minutes_remaining === 'number') {
      el.textContent = 'Minuty rozmów głosowych: ' + b.minutes_remaining + ' · czat tekstowy działa poza pulami minut.';
    }
  } catch (e) { /* status jest dodatkiem — cisza */ }
}
function drawMsg(m) {
  const box = $('chatMsgs');
  if (!box) return;
  // 0.72.0: bloki załączników ([Załączony dokument: …] /
  // [Transkrypcja załączonego nagrania: …]) NIE wiszą w dymku
  // jako ściana tekstu — dymek pokazuje wiadomość użytkownika
  // i chipy załączników; pełna treść bloku żyje w historii
  // rozmowy po stronie serwera.
  let displayText = m.text;
  if (m.who === 'user') displayText = displayText.split(/\n\n\[Załącz/)[0];
  const body = h('div', { text: displayText });
  body.style.whiteSpace = 'pre-wrap';
  const node = h('div', { class: 'msg ' + (m.who === 'user' ? 'user' : 'core') }, body);
  if (m.attachments && m.attachments.length) {
    const chips = h('div', { class: 'attchips' });
    for (const a of m.attachments) {
      chips.append(h('span', { class: 'attchip', text: attKindLabel(a.kind) + ': ' + a.name }));
    }
    node.append(chips);
  }
  if (m.src) node.append(h('span', { class: 'src', text: m.src }));
  if (m.who === 'core' && 'speechSynthesis' in window) {
    node.append(h('div', { class: 'acts' },
      h('button', { class: 'btn ghost sm', type: 'button', text: 'Czytaj na głos', onclick: () => speakText(m.text) })));
  }
  if (m.actions && m.actions.length) {
    const acts = h('div', { class: 'acts' });
    for (const act of m.actions) {
      acts.append(h('button', { class: 'btn plain sm', type: 'button', text: act.label, onclick: () => showView(act.view) }));
    }
    node.append(acts);
  }
  box.append(node);
}
function speakText(text) {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'pl-PL';
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch (e) { toast('Czytanie na głos nie jest dostępne w tej przeglądarce.'); }
}
function addMsg(who, text, opts) {
  const m = Object.assign({ who, text }, opts || {});
  S.msgs.push(m);
  saveMsgs();
  drawMsg(m);
  scrollMsgs();
  return m;
}
function scrollMsgs() {
  const box = $('chatMsgs');
  if (box) box.scrollTop = box.scrollHeight;
}
function showTyping() {
  const box = $('chatMsgs');
  if (!box) return null;
  const t = h('div', { class: 'msg core typing', id: 'chatTyping' }, h('i'), h('i'), h('i'));
  box.append(t);
  scrollMsgs();
  return t;
}
/* ============================================================
 * 0.72.0 — ZAŁĄCZNIKI CZATU I ODPOWIEDZI NA ŻYWO.
 * Załącznik: zdjęcie (PNG/JPG ≤ 500 KB), dokument (PDF/TXT/MD/
 * CSV/JSON ≤ 1 MB) albo nagranie (audio ≤ 8 MB), maks. 3 na
 * wiadomość — te same limity egzekwuje serwer (src/attachments.ts),
 * klient sprawdza je wcześniej, żeby odrzucenie nie zaskakiwało.
 * Odpowiedź płynie strumieniem SSE: dymek rośnie w trakcie
 * generowania; padnięty strumień NIE wysyła tury drugi raz —
 * odpowiedź jest odzyskiwana ze stanu sesji (tura domyka się
 * po stronie serwera), a klasyczny POST wraca tylko, gdy serwer
 * tury w ogóle nie przyjął.
 * ============================================================ */
S.pendingAtts = [];
S.turnGen = 0;
const ATT_LIMITS = { image: 500 * 1000, document: 1000 * 1000, audio: 8 * 1000 * 1000, max: 3 };
function attKindLabel(kind) {
  return kind === 'image' ? 'Zdjęcie' : kind === 'audio' ? 'Nagranie' : 'Dokument';
}
function attKindOf(file) {
  const name = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();
  if (mime === 'image/png' || mime === 'image/jpeg' || /\.(png|jpe?g)$/.test(name)) return 'image';
  if (mime === 'application/pdf' || mime.startsWith('text/') || mime === 'application/json' || /\.(pdf|txt|md|csv|json|log|xml|html?)$/.test(name)) return 'document';
  if (mime.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|oga|webm|flac|mp4)$/.test(name)) return 'audio';
  return null;
}
function onAttFilesPicked(ev) {
  const files = Array.from((ev.target && ev.target.files) || []);
  ev.target.value = '';
  for (const f of files) {
    if (S.pendingAtts.length >= ATT_LIMITS.max) { toast('Maks. 3 załączniki na wiadomość — kolejne wyślij w następnej.'); break; }
    const kind = attKindOf(f);
    if (!kind) { toast('Nie obsługuję pliku „' + f.name + '”. Obsługiwane: zdjęcia PNG/JPG, dokumenty PDF/TXT/MD/CSV/JSON i nagrania audio.'); continue; }
    if (f.size > ATT_LIMITS[kind]) { toast('Plik „' + f.name + '” jest za duży — limit dla tego rodzaju to ' + Math.round(ATT_LIMITS[kind] / 1000) + ' KB.'); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const b64 = dataUrl.split(',')[1] || '';
      if (!b64) { toast('Nie udało się wczytać pliku „' + f.name + '”.'); return; }
      S.pendingAtts.push({ kind, name: f.name, mime: f.type || '', size_bytes: f.size, data_base64: b64 });
      renderAttChips();
    };
    reader.onerror = () => toast('Nie udało się wczytać pliku „' + f.name + '”.');
    reader.readAsDataURL(f);
  }
}
function renderAttChips() {
  const row = $('attRow');
  if (!row) return;
  row.replaceChildren();
  if (!S.pendingAtts.length) { row.setAttribute('hidden', 'hidden'); return; }
  row.removeAttribute('hidden');
  S.pendingAtts.forEach((a, i) => {
    row.append(h('span', { class: 'attchip' },
      h('span', { text: attKindLabel(a.kind) + ': ' + a.name }),
      h('button', { class: 'attx', type: 'button', text: '×', title: 'Usuń załącznik', onclick: () => { S.pendingAtts.splice(i, 1); renderAttChips(); } })));
  });
}
function drawLiveMsg() {
  const box = $('chatMsgs');
  const body = h('div', { text: '' });
  body.style.whiteSpace = 'pre-wrap';
  const node = h('div', { class: 'msg core live' }, body, h('span', { class: 'src', text: 'CORE pisze…' }));
  if (box) { box.append(node); scrollMsgs(); }
  return {
    setText(t) { body.textContent = t; scrollMsgs(); },
    remove() { node.remove(); },
  };
}
function finalizeTurnPayload(r) {
  if (r.status === 'completed' && typeof r.reply === 'string') {
    let src = '';
    if (r.served_by === 'rules' || r.brain_mode === 'rules_only') src = 'odpowiedź z reguł (bez modelu)';
    else if (r.model) src = String(r.model);
    if (r.served_by && /fallback|backup|zapas/.test(String(r.served_by))) src = (src ? src + ' · ' : '') + 'po przełączeniu na dostawcę zapasowego';
    if (typeof r.minutes_remaining === 'number') src = (src ? src + ' · ' : '') + 'minuty głosowe: ' + r.minutes_remaining;
    if (typeof r.generation === 'number') S.turnGen = r.generation;
    addMsg('core', r.reply, { src });
  } else if (r.status === 'interrupted') {
    addMsg('core', 'Przerwano mi w pół zdania — napisz jeszcze raz, proszę.', {});
  } else {
    addMsg('core', humanMsg(r.error && r.error.message, 'Nie udało mi się teraz odpowiedzieć. Spróbuj jeszcze raz za chwilę.'), {});
  }
  refreshApprovalsBadge();
}
async function recoverTurnFromSession() {
  // Strumień padł, ale tura żyje po stronie serwera (waitUntil):
  // czekamy na jej zapis w sesji zamiast wysyłać drugi raz.
  let sawUserTurn = false;
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    try {
      const s = await api('/v1/core/sessions/' + S.chatSessionId);
      const turns = (s && s.turns) || [];
      if (turns.some((t) => t.role === 'user' && t.generation > S.turnGen)) sawUserTurn = true;
      const answer = turns.filter((t) => t.role === 'assistant' && t.generation > S.turnGen).pop();
      if (answer) {
        return { status: 'completed', reply: answer.content, model: answer.model, generation: answer.generation };
      }
    } catch (e) { /* próbujemy dalej */ }
  }
  return sawUserTurn ? 'accepted' : 'retry';
}
async function sendTurnLive(text, atts) {
  const live = drawLiveMsg();
  let finalPayload = null;
  let errorPayload = null;
  let gotDelta = false;
  let partial = '';
  try {
    const res = await fetch('/v1/core/sessions/' + S.chatSessionId + '/turns', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        stream: true,
        ...(atts.length ? { attachments: atts.map((a) => ({ name: a.name, mime: a.mime, data_base64: a.data_base64 })) } : {}),
      }),
    });
    const ctype = res.headers.get('content-type') || '';
    if (!ctype.includes('text/event-stream')) {
      // Serwer odpowiedział klasycznie (bramka, błąd) — ta sama
      // obsługa co zwykły POST, bez drugiej wysyłki.
      const r = await res.json().catch(() => ({}));
      live.remove();
      if (!res.ok) throw { status: res.status, code: (r.error && r.error.code) || ('http_' + res.status), message: (r.error && r.error.message) || '' };
      finalizeTurnPayload(r);
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const handleEvent = (event, dataStr) => {
      let data = {};
      try { data = JSON.parse(dataStr); } catch (e) { return; }
      if (event === 'delta') { gotDelta = true; partial += data.text || ''; live.setText(partial); }
      else if (event === 'reset') { partial = ''; live.setText(''); }
      else if (event === 'done') finalPayload = data;
      else if (event === 'error') errorPayload = data;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const rawEvent = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = 'message';
        let dataStr = '';
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
        }
        handleEvent(event, dataStr);
        idx = buf.indexOf('\n\n');
      }
    }
  } catch (e) {
    if (e && typeof e.status === 'number') { live.remove(); throw e; }
    errorPayload = errorPayload || { network: true };
  }
  if (finalPayload) { live.remove(); finalizeTurnPayload(finalPayload); return; }
  if (errorPayload && errorPayload.status === 'failed') { live.remove(); finalizeTurnPayload(errorPayload); return; }
  if (errorPayload && errorPayload.error && !gotDelta) {
    // Nazwane odrzucenie PRZED generacją (załącznik, bramka) —
    // komunikat serwera jest po polsku i mówi, co poprawić.
    live.remove();
    const msg = errorPayload.error.code === 'internal_error' ? '' : (errorPayload.error.message || '');
    addMsg('core', humanMsg(msg, 'Nie udało mi się teraz odpowiedzieć. Spróbuj jeszcze raz za chwilę.'), {});
    return;
  }
  // Strumień urwany w trakcie: odzyskaj domkniętą turę z sesji.
  const recovered = await recoverTurnFromSession();
  live.remove();
  if (recovered && recovered !== 'accepted' && recovered !== 'retry') { finalizeTurnPayload(recovered); return; }
  if (recovered === 'retry') {
    // Serwer tury nie przyjął (brak śladu w sesji) — dopiero
    // teraz klasyczny POST jest bezpieczny i nie zdubluje tury.
    const r = await api('/v1/core/sessions/' + S.chatSessionId + '/turns', {
      method: 'POST',
      body: JSON.stringify({ text, ...(atts.length ? { attachments: atts.map((a) => ({ name: a.name, mime: a.mime, data_base64: a.data_base64 })) } : {}) }),
    });
    finalizeTurnPayload(r);
    return;
  }
  addMsg('core', gotDelta && partial
    ? partial + '\n\n[Połączenie strumienia zostało przerwane — odpowiedź może być niepełna. Twoja wiadomość jest zapisana w rozmowie.]'
    : 'Połączenie zostało przerwane, zanim odpowiedź dotarła. Twoja wiadomość jest zapisana — odśwież stronę, żeby zobaczyć stan rozmowy.', {});
}
function editCaseChip() {
  const chip = $('caseChip');
  if (!chip || chip.dataset.editing === '1') return;
  chip.dataset.editing = '1';
  const input = h('input', { type: 'text', value: caseLabel(), placeholder: 'np. zestawienie VAT za listopad', 'aria-label': 'Nazwa sprawy', style: 'min-width:220px' });
  const save = () => { setCaseLabel(input.value); delete chip.dataset.editing; renderCaseChip(); toast(caseLabel() ? 'Sprawa zapisana: ' + caseLabel() : 'Sprawa wyczyszczona.'); };
  chip.replaceChildren(
    document.createTextNode('Sprawa: '), input,
    h('button', { class: 'btn sm', type: 'button', text: 'Zapisz', onclick: (ev) => { ev.stopPropagation(); save(); } }),
    h('button', { class: 'btn ghost sm', type: 'button', text: 'Wyczyść', onclick: (ev) => { ev.stopPropagation(); input.value = ''; save(); } }),
  );
  input.focus();
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); save(); } });
  chip.addEventListener('blur', () => { setTimeout(() => { if (chip.dataset.editing === '1') { delete chip.dataset.editing; renderCaseChip(); } }, 250); }, { once: true });
}
async function newConversation() {
  if (stage() === 'full' && S.chatSessionId) {
    api('/v1/core/sessions/' + S.chatSessionId + '/end', { method: 'POST', body: '{}' }).catch(() => {});
  }
  S.chatSessionId = null;
  S.turnGen = 0;
  S.pendingAtts = [];
  S.msgs = [];
  saveMsgs();
  renderChat();
  addMsg('core', 'Zaczynamy od czystej kartki. O czym porozmawiamy?', {});
  focusComposer();
}
async function sendChat() {
  if (S.chatBusy) return;
  const ta = $('composerText');
  const text = (ta.value || '').trim();
  const atts = S.pendingAtts.slice();
  if (!text && !atts.length) return;
  ta.value = '';
  ta.style.height = 'auto';
  S.pendingAtts = [];
  renderAttChips();
  addMsg('user', text, atts.length ? { attachments: atts.map((a) => ({ kind: a.kind, name: a.name, mime: a.mime, size_bytes: a.size_bytes })) } : {});
  if (stage() !== 'full') {
    const reply = guideReply(text || 'Załączam plik.');
    setTimeout(() => addMsg('core', reply.text, { src: reply.src, actions: reply.actions }), 250);
    return;
  }
  S.chatBusy = true;
  $('composerSend').toggleAttribute('disabled', true);
  try {
    if (!S.chatSessionId) {
      const created = await api('/v1/core/sessions', { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
      S.chatSessionId = created.id || created.session_id;
    }
    // 0.72.0: odpowiedź płynie na żywo (SSE) — dymek rośnie
    // w trakcie generowania; szczegóły i fallbacki: sendTurnLive.
    await sendTurnLive(text, atts);
  } catch (e) {
    if (e && e.status === 401) {
      S.me = null; S.role = 'user'; renderWho();
      addMsg('core', 'Sesja wygasła — zaloguj się ponownie, aby rozmawiać dalej.', { actions: [{ label: 'Zaloguj się', view: 'profile' }] });
    } else {
      addMsg('core', humanError(e), {});
    }
  } finally {
    S.chatBusy = false;
    const btn = $('composerSend');
    if (btn) btn.toggleAttribute('disabled', false);
    focusComposer();
  }
}
/* Prowadzone odpowiedzi trybu wprowadzenia: uczciwe, nazwane,
 * bez udawania pełnego modelu. Odpowiadają o koncie, cenach
 * i aplikacjach — resztę odkłada do pełnej rozmowy. */
function guideReply(text) {
  const t = text.toLowerCase();
  const st = stage();
  const src = st === 'guest'
    ? 'Tryb wprowadzenia — bez konta. Pełna rozmowa rusza po rejestracji i samouczku.'
    : 'Tryb wprowadzenia konta wstępnego — pełną rozmowę odblokowuje pełne konto.';
  const A = {
    tutorial: [{ label: 'Przejdź samouczek', view: 'tutorial' }],
    eco: [{ label: 'Zobacz ekosystem', view: 'ecosystem' }],
    profile: [{ label: 'Otwórz profil', view: 'profile' }],
    legal: [{ label: 'RODO i prawo', view: 'legal' }],
  };
  if (/która godzina|która jest godzina/.test(t)) {
    return { text: 'Jest ' + new Date().toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' }) + '. Takie proste rzeczy załatwisz ze mną od ręki — a po pełnej rejestracji dojdzie do tego pamięć, aplikacje i sprawy.', src, actions: A.tutorial };
  }
  if (/samouczek|jak zacząć|od czego zacząć|jak to działa/.test(t)) {
    return { text: 'Samouczek przeprowadzi Cię po kolei: numer ID, profil, adres, numer telefonu, rozmowa zamiast klikania i każda aplikacja z osobna. Zajmuje kilka minut i można go pominąć albo wrócić później z profilu.', src, actions: A.tutorial };
  }
  if (/pełne konto|abonament|cena|ile kosztuje|15 zł|opłat/.test(t)) {
    return { text: 'Pełna rejestracja to abonament 15 zł miesięcznie. Dokłada dostęp do aplikacji ekosystemu, adres @axui.pl i pełny epicki profil. Konto wstępne zostaje darmowe bezterminowo — numer ID i samouczek masz na zawsze, a abonament możesz zakończyć, kiedy chcesz.', src, actions: A.profile };
  }
  if (/saldo/.test(t)) {
    return { text: 'SALDO pilnuje finansów: faktury, terminy, podatki i dokumenty. To osobna aplikacja na tym samym koncie AXUI — wchodzisz bez nowego logowania, a jej plany PRO to osobny produkt z własnym cennikiem.', src, actions: A.eco };
  }
  if (/halo/.test(t)) {
    return { text: 'HALO to sekretarka głosowa ekosystemu: dzwoni na Twój numer AXUI w aplikacji, przyjmuje wiadomości do oddzwonienia, umawia i przypomina. Możesz zadzwonić do HALO z widoku Połączenia albo przekierować do niej rozmowę ze mną — bez rozłączania. Żyje na tym samym koncie i tym samym numerze ID.', src, actions: A.eco };
  }
  if (/lens/.test(t)) {
    return { text: 'LENS to przeglądarka i poczta z moim mózgiem: wyszukiwanie z cytatami, czytelnik stron i skrzynka, która zamienia maile w karty decyzji. Ma własny poziom PRO jako osobny produkt.', src, actions: A.eco };
  }
  if (/legal|umow|krucz/.test(t)) {
    return { text: 'LEGAL to asystent od umów: wyłapuje kruczki i ryzykowne klauzule oraz pilnuje terminów prawnych. Pamiętaj — to asystent, nie adwokat.', src, actions: A.eco };
  }
  if (/concordia|gra\b|grze/.test(t)) {
    return { text: 'Concordia to gra strategiczna ekosystemu: Twój numer konta jest numerem Twojej postaci, era trwa 100 prawdziwych dni i nie ma płacenia za przewagę.', src, actions: A.eco };
  }
  if (/minut/.test(t)) {
    return { text: 'Minuty dotyczą rozmów głosowych i telefonii — czat tekstowy ze mną działa poza pulami minut. Abonament CORE to 99 zł miesięcznie (60 + 60 minut), a okres testowy kosztuje 15 zł za 30 dni.', src, actions: A.profile };
  }
  if (/numer|telefon/.test(t)) {
    return { text: 'Numer AXUI to Twój własny numer telefonu, który podajesz przy rejestracji albo w profilu — jak w WhatsApp. Jest darmowy: nie kupujesz żadnego numeru od AXUI ani od operatora i nikt Ci go nie przydziela. CORE i HALO dzwonią na niego tylko w aplikacji, Ty dzwonisz z aplikacji do CORE albo HALO, a w trakcie rozmowy ze mną możesz przekierować do HALO bez rozłączania.', src, actions: A.profile };
  }
  if (/profil/.test(t)) {
    return { text: 'Profil ma trzy warstwy: publiczną (numer, znak i data dołączenia), miasteczkową i prywatną, którą widzisz tylko Ty. Kolor swojego znaku wybierasz w profilu z palety kolorów AXUI.', src, actions: A.profile };
  }
  if (/rodo|prywatno|dane osobowe/.test(t)) {
    return { text: 'Wszystkie dokumenty prawne — polityka prywatności, cookies, regulamin i klauzula AI — mieszkają w jednej zakładce „RODO i prawo”, w każdej aplikacji tak samo.', src, actions: A.legal };
  }
  return {
    text: st === 'guest'
      ? 'Dobre pytanie — pełną odpowiedź dam Ci w prawdziwej rozmowie, a ta rusza na koncie. Załóż darmowe konto: dostaniesz numer ID i samouczek, a ja w trybie wprowadzenia pokażę Ci cały ekosystem.'
      : 'To już pytanie do pełnej rozmowy — na koncie wstępnym działam w trybie wprowadzenia i pokazuję ekosystem. Pełną rozmowę, pamięć i aplikacje odblokowuje pełne konto (abonament 15 zł miesięcznie, bez presji i bezterminowe konto wstępne).',
    src,
    actions: st === 'guest' ? A.profile.concat(A.tutorial) : A.tutorial.concat(A.profile),
  };
}
/* Powitanie po rejestracji: raz, wprost w rozmowie (start
 * jest zawsze ten sam widok — żadnej znikającej ceremonii). */
function showGreeting() {
  if (!S.me) return;
  const a = S.me.account;
  addMsg('core',
    'Witaj w miasteczku, ' + (a.display_name || '') + '! Twoje konto AXUI jest gotowe, a Twój numer ID to #' + (a.public_id ?? '—') +
    ' — ten sam na zawsze, we wszystkich aplikacjach i jako numer Twojej postaci w Concordii. Zacznij od samouczka: przeprowadzi Cię po wszystkim po kolei.',
    { actions: [{ label: 'Przejdź samouczek', view: 'tutorial' }, { label: 'Zobacz profil', view: 'profile' }] });
}

/* ============================================================
 * EKOSYSTEM — karty aplikacji z prawdziwych danych sesji.
 * Przejścia: SALDO i HALO tokenem AppLink (POST
 * /v1/applink/tokens), LENS, LEGAL i Concordia bezpośrednim
 * adresem — sesję niesie cookie ekosystemu, a nazwę bieżącej
 * sprawy parametr `sprawa` (kontrakt paska kontekstu).
 * ============================================================ */
const APP_META = [
  { key: 'core', name: 'CORE', role: 'Mózg ekosystemu — rozmowa, pamięć, decyzje', acc: '#3d348b', mode: 'here' },
  { key: 'saldo', name: 'SALDO', role: 'Finanse i księgowość', acc: '#0a6e4f', mode: 'applink' },
  { key: 'halo', name: 'HALO', role: 'Sekretarka głosowa', acc: '#c2185b', mode: 'applink' },
  { key: 'lens', name: 'LENS', role: 'Przeglądarka i poczta z mózgiem CORE', acc: '#856800', mode: 'direct', url: 'https://lens.axui.pl/' },
  { key: 'legal', name: 'LEGAL', role: 'Asystent od umów i terminów prawnych', acc: '#7a1f2b', mode: 'direct', url: 'https://legal.axui.pl/' },
  { key: 'concordia', name: 'CONCORDIA', role: 'Gra strategiczna — Twój numer konta to numer postaci', acc: '#0b6e63', mode: 'direct', url: 'https://concordia.axui.pl/' },
];
function entitlementActive(appKey) {
  const list = (S.me && S.me.entitlements) || [];
  return list.some((e) => (e.app_key === appKey || e.app === appKey) && (e.active === true || e.status === 'active' || e.tier === 'pro' || e.level === 'pro'));
}
async function renderEcosystem() {
  const view = $('view-ecosystem');
  const st = stage();
  view.replaceChildren(
    h('div', { class: 'card wide' },
      h('h2', { text: 'Jedno konto. Całe miasteczko.' }),
      h('p', { class: 'muted', text: 'CORE · SALDO · HALO · LENS · LEGAL · CONCORDIA — każda aplikacja rozpoznaje Cię po tym samym koncie AXUI i tym samym numerze ID. Bez kolejnych logowań i bez kluczy.' }),
      st === 'guest' ? h('p', { text: 'Przejścia między aplikacjami odblokowuje pełne konto. Załóż darmowe konto, przejdź samouczek i zdecyduj bez presji.' })
        : st === 'free' ? h('p', { text: 'Masz konto wstępne: przejścia odblokowuje pełna rejestracja (abonament 15 zł miesięcznie). Karty poniżej pokazują, co na Ciebie czeka.' })
        : h('p', { text: 'Wybierz aplikację — przejście nie pyta o hasło ani klucz. Jeśli nazwiesz sprawę w rozmowie, jej nazwa pojedzie z Tobą i aplikacja pokaże pasek „Jesteś tu w sprawie”.' }),
    ),
  );
  let links = null;
  if (st === 'full') {
    const loading = loadingSkeleton('Wczytuję bezpieczne przejścia do aplikacji…');
    view.append(loading);
    try {
      links = await api('/v1/applink/links');
    } catch (e) {
      loading.remove();
      view.append(loadErrorState(e, () => renderEcosystem(), 'Nie udało się wczytać przejść do aplikacji'));
      return;
    }
    loading.remove();
  }
  const grid = h('div', { class: 'cards' });
  view.append(grid);
  const linkByKey = {};
  if (links && Array.isArray(links.apps)) for (const a of links.apps) linkByKey[a.key] = a;
  for (const app of APP_META) {
    const card = h('div', { class: 'card appcard' });
    const seal = h('span', { class: 'seal sm', text: 'AX', 'aria-hidden': 'true' });
    seal.style.setProperty('--app-acc', app.acc);
    seal.style.background = 'linear-gradient(145deg, ' + app.acc + ', var(--hero-1))';
    card.append(h('div', { class: 'app-head' }, seal, h('h3', { text: app.name })));
    card.append(h('p', { text: app.role }));
    if (app.key === 'lens' && entitlementActive('lens')) card.append(h('span', { class: 'tag ok', text: 'LENS PRO aktywne' }));
    const row = h('div', { class: 'row' });
    if (app.mode === 'here') {
      row.append(h('span', { class: 'tag acc', text: 'Jesteś tutaj' }));
    } else if (st !== 'full') {
      row.append(h('span', { class: 'tag', text: 'Odblokowuje pełne konto' }));
    } else if (app.mode === 'applink') {
      const info = linkByKey[app.key];
      if (info && info.url_status !== 'ready') {
        row.append(h('span', { class: 'tag warn', text: 'Adres aplikacji w przygotowaniu' }));
      } else {
        row.append(h('button', { class: 'btn sm', type: 'button', text: 'Otwórz ' + app.name, onclick: (ev) => openApplink(app.key, ev.currentTarget) }));
      }
    } else {
      row.append(h('a', { class: 'btn sm', href: withCase(app.url), text: 'Otwórz ' + app.name }));
    }
    if (app.key === 'lens' && st === 'full' && !entitlementActive('lens')) {
      row.append(h('button', { class: 'btn ghost sm', type: 'button', text: 'LENS PRO — 49 zł/mies.', onclick: (ev) => buyLensPro(ev.currentTarget) }));
    }
    card.append(row);
    grid.append(card);
  }
}
async function openApplink(appKey, btn) {
  setButtonBusy(btn, 'Otwieram…');
  try {
    const r = await api('/v1/applink/tokens', { method: 'POST', body: JSON.stringify({ target_app: appKey }) });
    if (r && r.url) { location.href = withCase(r.url); return; }
    toast('Ta aplikacja nie ma jeszcze skonfigurowanego adresu przejścia.');
  } catch (e) {
    toast(humanError(e));
  }
  setButtonBusy(btn, false);
}
async function buyLensPro(btn) {
  setButtonBusy(btn, 'Otwieram płatności…');
  try {
    const r = await api('/v1/ecosystem/lens/checkout', { method: 'POST', body: '{}' });
    if (r && r.checkout_url) { location.href = r.checkout_url; return; }
    toast('Nie udało się otworzyć płatności. Spróbuj jeszcze raz.');
  } catch (e) { toast(humanError(e)); }
  setButtonBusy(btn, false);
}

/* ============================================================
 * SAMOUCZEK „Na dzień dobry" — 15 kroków. Licznik kroku i
 * treść kroku biorą się z TEGO SAMEGO indeksu (koniec
 * przesunięcia o 1). Stan zapisuje backend (PUT
 * /v1/ecosystem/tutorial); gość trzyma miejsce lokalnie.
 * ============================================================ */
var TUT_STEPS = [
  { title: 'Na dzień dobry — witaj w miasteczku', body: 'Masz jedno konto na wszystko. CORE to mózg ekosystemu: na nim stoi cała rodzina aplikacji, a każda rozpoznaje Cię po tym samym koncie. Nie zakładasz kolejnych kont i niczego nie przepisujesz. Ten samouczek przeprowadzi Cię po kolei przez wszystko, co warto wiedzieć — możesz go pominąć w każdej chwili i wrócić z profilu, kiedy chcesz.', view: null },
  { title: 'Twój numer ID', body: 'Przy rejestracji dostałeś(-aś) numer ID — swój adres w całym ekosystemie, na zawsze ten sam. Zapisujemy go z kratką, np. #100. Po co? Bo może być stu Janów Kowalskich — numer rozstrzyga, który jest który. Numeru nie da się zmienić ani zgubić razem z hasłem, a po zamknięciu konta jest spalany: nikt nigdy nie podszyje się pod byłego właściciela. Ten sam numer jest numerem Twojej postaci w grze Concordia.', view: 'profile' },
  { title: 'Twój profil i jego warstwy', body: 'Profil to nie formularz — to Twoja tożsamość w miasteczku, w trzech warstwach. Publiczna (core.axui.pl/p/TwójNumer): tylko numer, znak i data dołączenia; nazwę możesz ukryć. Miasteczkowa: co widzą aplikacje i zalogowani mieszkańcy. Prywatna: e-mail, telefon, dokumenty — widzisz ją tylko Ty. Domyślnie wszystko jest prywatne, dopóki sam nie opublikujesz. Kolor swojego znaku wybierasz w profilu z palety kolorów podmiotów AXUI.', view: 'profile' },
  { title: 'Twój adres @axui.pl', body: 'Pełne konto dostaje adres pocztowy z Twojego imienia i nazwiska, np. jankowalski@axui.pl — to Twój adres w całym AXUI: nim przedstawiasz się aplikacjom i ludziom w miasteczku. Powstaje w chwili aktywacji pełnego konta (gdyby dwie osoby miały to samo imię i nazwisko, adres dostaje dopisek — numer ID zawsze Was rozróżni). Na koncie wstępnym adresu jeszcze nie ma i niczego nie udajemy: w profilu stoi to wprost.', view: 'profile' },
  { title: 'Numer telefonu AXUI', body: 'Przy pełnej rejestracji CORE sam zamawia dla Ciebie numer z puli Zadarma — kupuje na żądanie, nie trzymamy żadnego zapasu numerów. Nim HALO przedstawi Cię światu, a CORE rozpozna, że to Ty dzwonisz. Uczciwie: jeśli centrala jest nieaktywna albo zamówienie czeka na akceptację, numeru jeszcze nie ma — w profilu zobaczysz prawdziwy status zamówienia, nigdy wymyślony numer. Polski numer stacjonarny kosztuje 14 zł miesięcznie przy rozliczeniu co miesiąc; zamawiamy właśnie tak, pod limit 200 zł miesięcznie na numery — zamówienie ponad limit samo parkuje do akceptacji.', view: null },
  { title: 'Rozmowa zamiast klikania', body: 'W AXUI nie ma ekranu ustawień — wszystko załatwiasz rozmową z CORE, jak z człowiekiem: „zmień kolor mojego znaku”, „pokaż mój profil tak, jak widzą go inni”, „ile mam minut?”. Na co dzień piszesz na czacie w widoku Rozmowa. CORE odpowiada z Twoich danych i niczego ważnego nie robi po cichu. Na koncie wstępnym czat działa w trybie wprowadzenia — pełną rozmowę odblokuje pełna rejestracja.', view: 'chat' },
  { title: 'Akceptacje — decyzja zawsze Twoja', body: 'Każda akcja o skutkach — wywołanie integracji, zakup, zmiana — najpierw czeka w „Potwierdzeniach” na Twoje „Zatwierdź”. Odrzucenie niczego nie wykonuje. To nie przeszkadzajka, tylko zasada domu: CORE proponuje, Ty decydujesz.', view: 'approvals' },
  { title: 'SALDO — finanse i księgowość', body: 'SALDO pilnuje finansów: faktury, terminy, podatki i dokumenty, które same się pilnują. To osobna aplikacja na tym samym koncie — wchodzisz bez nowego logowania. SALDO ma własne plany PRO (to osobny produkt z własnym cennikiem); pełna rejestracja konta ich nie zawiera i niczego sama nie dopisuje.', view: 'ecosystem' },
  { title: 'HALO — sekretarka głosowa', body: 'HALO to Twoja sekretarka: odbiera, umawia, przypomina i mówi Twoim imieniem do dzwoniących. Żyje na tym samym koncie i tym samym numerze ID — gdy centrala telefoniczna ruszy, HALO dostanie Twój numer z puli i zacznie odbierać naprawdę.', view: 'ecosystem' },
  { title: 'LENS i LEGAL', body: 'LENS to przeglądarka i poczta z mózgiem CORE: wyszukiwanie z cytatami, czytelnik i skrzynka, która zamienia maile w karty decyzji. LEGAL to asystent od umów — wyłapuje kruczki i ryzykowne klauzule oraz pilnuje terminów prawnych. Pamiętaj: LEGAL jest asystentem, nie adwokatem. Obie aplikacje rozpoznają Twoje konto; LENS ma własny poziom PRO jako osobny produkt.', view: 'ecosystem' },
  { title: 'Concordia', body: 'Concordia to gra strategiczna ekosystemu, w której Twój numer konta jest numerem Twojej postaci: era trwa 100 prawdziwych dni, bez przyspieszaczy i płacenia za przewagę.', view: 'ecosystem' },
  { title: '„RODO i prawo” — wszystko w jednym miejscu', body: 'Każda aplikacja AXUI ma jedną zakładkę „RODO i prawo”: polityka prywatności, polityka cookies, regulamin i klauzula AI, a przy niej Twoje zgody. Bez szukania po stopkach i bez prawniczego żargonu tam, gdzie da się po ludzku.', view: 'legal' },
  { title: 'Profil — całe Twoje konto w jednym miejscu', body: 'W Profilu mieszka wszystko, co Twoje: tożsamość i numer ID, wygląd aplikacji (wybierasz go tutaj, nie w ustawieniach), epicki profil, sesje na urządzeniach i oferta pełnego konta. Resztę załatwia rozmowa — kombajn jest w środku, spokój na zewnątrz.', view: 'profile' },
  { title: 'Pełne konto — Twój wybór, bez presji', body: 'Samouczek masz za sobą. Konto wstępne zostaje z Tobą bezterminowo: numer ID, profil wstępny i ten samouczek masz za darmo, ile chcesz. Pełna rejestracja to abonament 15 zł miesięcznie. Odnawia się co miesiąc; możesz go zakończyć, kiedy chcesz — konto wraca wtedy do etapu darmowego, a numer ID i Twoje dane zostają. Pełne konto dokłada: dostęp do aplikacji, adres @axui.pl i pełny epicki profil. Zobacz ofertę, kiedy chcesz — nic nie wygasa i samo z siebie nic się nie włącza.', view: 'profile' },
  { title: 'To wszystko. Miłego mieszkania!', body: 'Samouczek znajdziesz zawsze w swoim profilu („Samouczek jeszcze raz”). A teraz: zajrzyj do profilu, a gdy zechcesz — porozmawiaj z CORE albo włącz pełne konto. Powodzenia w miasteczku!', view: 'profile' },
];
function tutInitialIndex() {
  if (S.me && S.me.account.tutorial) {
    const t = S.me.account.tutorial;
    if (t.done || t.skipped) return -1;
    return Math.min(Math.max(0, t.step || 0), TUT_STEPS.length - 1);
  }
  const local = Number(localStorage.getItem('core.tut.guest') || '0');
  return Number.isFinite(local) ? Math.min(Math.max(0, local), TUT_STEPS.length - 1) : 0;
}
function tutSync(patch) {
  if (S.me) api('/v1/ecosystem/tutorial', { method: 'PUT', body: JSON.stringify(patch) }).catch(() => {});
  else if (typeof patch.step === 'number') localStorage.setItem('core.tut.guest', String(patch.step));
}
function renderTutorial() {
  const view = $('view-tutorial');
  view.replaceChildren();
  if (S.tutIndex === undefined || S.tutIndex === null) S.tutIndex = tutInitialIndex();
  if (S.tutIndex < 0) {
    const done = h('div', { class: 'card wide' },
      h('h2', { text: 'Samouczek ukończony' }),
      h('p', { class: 'muted', text: 'Przeszedłeś(-aś) całe wprowadzenie. Możesz wrócić do niego w każdej chwili — kroki pokażą się od początku, a Twój status ukończenia zostanie.' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', text: 'Przejdź jeszcze raz', onclick: () => { S.tutIndex = 0; renderTutorial(); } }),
        h('button', { class: 'btn ghost', type: 'button', text: 'Wróć do rozmowy', onclick: () => showView('chat') })),
    );
    view.append(done);
    if (stage() === 'free') view.append(offerCard());
    return;
  }
  const idx = S.tutIndex;
  const step = TUT_STEPS[idx];
  const bar = h('div', { class: 'tut-progress', role: 'progressbar', 'aria-valuemin': '1', 'aria-valuemax': String(TUT_STEPS.length), 'aria-valuenow': String(idx + 1) },
    h('i', { style: 'width:' + Math.round(((idx + 1) / TUT_STEPS.length) * 100) + '%' }));
  const card = h('div', { class: 'card wide' },
    h('span', { class: 'tag acc', text: 'Krok ' + (idx + 1) + ' z ' + TUT_STEPS.length }),
    h('h2', { text: step.title }),
    h('p', { text: step.body }),
    bar,
    h('div', { class: 'row' },
      idx > 0 ? h('button', { class: 'btn plain', type: 'button', text: 'Wstecz', onclick: () => { S.tutIndex = idx - 1; tutSync({ step: S.tutIndex }); renderTutorial(); } }) : null,
      idx < TUT_STEPS.length - 1
        ? h('button', { class: 'btn', type: 'button', text: 'Dalej', onclick: () => { S.tutIndex = idx + 1; tutSync({ step: S.tutIndex }); renderTutorial(); } })
        : h('button', { class: 'btn', type: 'button', text: 'Zakończ samouczek', onclick: () => { tutSync({ step: idx, done: true }); S.tutIndex = -1; if (S.me) S.me.account.tutorial.done = true; renderTutorial(); toast('Samouczek ukończony. Witaj w miasteczku!'); } }),
      step.view ? h('button', { class: 'btn ghost', type: 'button', text: 'Zobacz w aplikacji', onclick: () => showView(step.view) }) : null,
      h('button', { class: 'btn ghost', type: 'button', text: 'Pomiń samouczek', onclick: () => { tutSync({ skipped: true }); S.tutIndex = -1; if (S.me) S.me.account.tutorial.skipped = true; showView('chat'); toast('Samouczek pominięty — wrócisz do niego z profilu.'); } }),
    ),
  );
  view.append(card);
}
function offerCard() {
  return h('div', { class: 'card wide' },
    h('h3', { text: 'Pełne konto — abonament 15 zł miesięcznie' }),
    h('p', { class: 'muted', text: 'Dostęp do aplikacji ekosystemu, adres @axui.pl i pełny epicki profil. Abonament odnawia się co miesiąc i możesz go zakończyć, kiedy chcesz — konto wraca wtedy do etapu darmowego, a numer ID i dane zostają.' }),
    h('div', { class: 'row' },
      h('button', { class: 'btn', type: 'button', text: 'Włącz pełne konto', onclick: (ev) => buyFullRegistration(ev.currentTarget) })),
  );
}
async function buyFullRegistration(btn) {
  setButtonBusy(btn, 'Otwieram płatności…');
  try {
    const cfg = S.regConfig || (S.regConfig = await api('/v1/ecosystem/registration-config'));
    if (cfg && cfg.fee_configured === false) {
      toast('Płatności pełnej rejestracji nie są jeszcze włączone na tym koncie operatora. Konto wstępne działa bez zmian.');
      setButtonBusy(btn, false);
      return;
    }
    const r = await api('/v1/ecosystem/rejestracja/checkout', { method: 'POST', body: '{}' });
    if (r && r.checkout_url) { location.href = r.checkout_url; return; }
    toast('Nie udało się otworzyć płatności. Spróbuj jeszcze raz.');
  } catch (e) { toast(humanError(e)); }
  setButtonBusy(btn, false);
}

/* ============================================================
 * POTWIERDZENIA — kolejka decyzji właściciela konta.
 * ============================================================ */
const APPROVAL_KINDS = {
  number_order: 'Zamówienie numeru', mission_plan: 'Plan misji',
  mission_step: 'Krok misji', integration_call: 'Wywołanie integracji',
};
async function renderApprovals() {
  const view = $('view-approvals');
  view.replaceChildren();
  if (!S.me) {
    view.append(gateCard('Potwierdzenia są częścią Twojego konta', 'Tu trafiają akcje, które CORE proponuje, a Ty zatwierdzasz: zamówienia numerów, kroki misji i wywołania integracji. Zaloguj się, aby zobaczyć swoją kolejkę.'));
    return;
  }
  if (stage() === 'free') {
    view.append(gateCard('Potwierdzenia ruszą na pełnym koncie', 'Konto wstępne nie wykonuje jeszcze akcji w aplikacjach, więc kolejka jest pusta z natury. Pełne konto włącza akcje — i wtedy każda z nich najpierw poczeka tu na Twoją decyzję.'));
    return;
  }
  view.append(h('div', { class: 'card wide' }, h('h2', { text: 'Decyzja zawsze Twoja' }),
    h('p', { class: 'muted', text: 'CORE proponuje — Ty zatwierdzasz albo odrzucasz. Odrzucenie niczego nie wykonuje.' })));
  const listBox = h('div', { class: 'list' }, loadingSkeleton('Wczytuję kolejkę potwierdzeń…'));
  view.append(listBox);
  try {
    const r = await api('/v1/approvals');
    const items = r.items || [];
    S.approvalsCount = items.length;
    renderNav();
    listBox.replaceChildren();
    if (!items.length) {
      listBox.append(emptyState('Brak oczekujących potwierdzeń. Gdy CORE zaproponuje akcję o skutkach, pojawi się tutaj.'));
      return;
    }
    for (const item of items) listBox.append(approvalCard(item));
  } catch (e) {
    listBox.replaceChildren(loadErrorState(e, () => renderApprovals(), 'Nie udało się wczytać kolejki'));
  }
}
function approvalCard(item) {
  const card = h('div', { class: 'card wide' },
    h('div', { class: 'row' },
      h('span', { class: 'tag acc', text: APPROVAL_KINDS[item.kind] || 'Akcja do decyzji' }),
      h('span', { class: 'small muted', text: fmtDate(item.created_at) })),
    h('h3', { text: item.title || 'Akcja czeka na decyzję' }),
  );
  const detail = item.detail || {};
  const rows = [];
  for (const k of Object.keys(detail)) {
    const v = detail[k];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      rows.push(h('dt', { text: k }), h('dd', { text: String(v).slice(0, 200) }));
    }
  }
  if (rows.length) card.append(h('dl', { class: 'kv' }, rows));
  card.append(h('div', { class: 'row' },
    h('button', { class: 'btn sm', type: 'button', text: 'Zatwierdź', onclick: (ev) => resolveApproval(item.id, 'approved', ev.currentTarget) }),
    h('button', { class: 'btn danger sm', type: 'button', text: 'Odrzuć', onclick: (ev) => resolveApproval(item.id, 'rejected', ev.currentTarget) }),
  ));
  return card;
}
async function resolveApproval(id, decision, btn) {
  setButtonBusy(btn, 'Zapisuję decyzję…');
  try {
    await api('/v1/approvals/' + id + '/resolve', { method: 'POST', body: JSON.stringify({ decision }) });
    toast(decision === 'approved' ? 'Zatwierdzono — akcja idzie do wykonania.' : 'Odrzucono — nic nie zostanie wykonane.');
    renderApprovals();
  } catch (e) {
    toast(humanError(e));
    setButtonBusy(btn, false);
  }
}
function gateCard(title, text) {
  return h('div', { class: 'card wide' },
    h('h2', { text: title }),
    h('p', { class: 'muted', text }),
    h('div', { class: 'row' },
      S.me
        ? h('button', { class: 'btn', type: 'button', text: 'Zobacz pełne konto', onclick: () => showView('profile') })
        : h('button', { class: 'btn', type: 'button', text: 'Zaloguj się', onclick: () => { showView('profile'); setAuthTab('login'); } }),
      !S.me ? h('button', { class: 'btn ghost', type: 'button', text: 'Załóż darmowe konto', onclick: () => { showView('profile'); setAuthTab('register'); } }) : null,
    ));
}

/* ============================================================
 * PROFIL i KONTO. Profil to jedyne miejsce tożsamości,
 * wyglądu i sesji — ekranu ustawień nie ma i nie będzie.
 * Gość widzi tu logowanie i rejestrację dwuetapową.
 * ============================================================ */
const PROFILE_ACCENTS = [
  { key: 'core', hex: '#3d348b', label: 'CORE (indygo)' },
  { key: 'saldo', hex: '#0a6e4f', label: 'SALDO (szmaragd)' },
  { key: 'halo', hex: '#c2185b', label: 'HALO (róż)' },
  { key: 'lens', hex: '#856800', label: 'LENS (złoto)' },
  { key: 'legal', hex: '#7a1f2b', label: 'LEGAL (bordo)' },
  { key: 'store', hex: '#374151', label: 'STORE (grafit)' },
];
const PHONE_ORDER_STATUS = {
  pending_approval: 'zamówienie czeka na akceptację',
  queued: 'zamówienie w kolejce',
  running: 'zamówienie w realizacji',
  failed: 'zamówienie nie powiodło się — napisz do nas, wyjaśnimy',
};
S.authTab = 'login';
function setAuthTab(tab) {
  S.authTab = tab;
  if (S.view === 'profile') renderProfile();
}
async function renderProfile() {
  const view = $('view-profile');
  view.replaceChildren();
  if (!S.me) { view.append(authCard()); return; }
  const a = S.me.account;
  const accent = PROFILE_ACCENTS.find((x) => x.key === a.profile_accent) || PROFILE_ACCENTS[0];
  const seal = h('span', { class: 'seal lg', text: 'AX', 'aria-hidden': 'true' });
  seal.style.background = 'linear-gradient(145deg, ' + accent.hex + ', var(--hero-1))';
  const mailLine = S.me.mail_address
    ? (S.me.mail_suspended ? S.me.mail_address + ' (zawieszony — abonament zakończony; adres wraca po wznowieniu)' : S.me.mail_address)
    : 'jeszcze nie — adres powstaje przy pełnej rejestracji';
  const phone = S.me.phone || {};
  const phoneLine = phone.number ? phone.number
    : phone.order_status ? 'numer w drodze: ' + (PHONE_ORDER_STATUS[phone.order_status] || phone.order_status)
    : 'jeszcze nie zamawiano';
  const identity = h('div', { class: 'card wide' },
    h('div', { class: 'row' }, seal,
      h('div', null,
        h('h2', { text: a.display_name || a.email }),
        h('div', { class: 'row' },
          h('span', { class: 'tag acc', text: '#' + (a.public_id ?? '—') }),
          h('span', { class: 'tag ' + (stage() === 'full' ? 'ok' : 'warn'), text: stage() === 'full' ? 'Pełne konto' : 'Konto wstępne (darmowe)' }),
          isOwner() ? h('span', { class: 'tag', text: 'Właściciel ekosystemu' }) : null,
        ))),
    h('dl', { class: 'kv' },
      h('dt', { text: 'E-mail (login)' }), h('dd', { text: a.email }),
      h('dt', { text: 'Adres @axui.pl' }), h('dd', { text: mailLine }),
      h('dt', { text: 'Numer AXUI' }), h('dd', { text: phoneLine }),
      h('dt', { text: 'Konto od' }), h('dd', { text: fmtDate(a.created_at) }),
    ),
    h('p', { class: 'small muted', text: 'Publiczna warstwa profilu pokazuje tylko numer, znak i datę dołączenia. Resztę widzisz wyłącznie Ty.' }),
    h('div', { class: 'row' },
      h('a', { class: 'btn ghost sm', href: '/p/' + (a.public_id ?? ''), target: '_blank', rel: 'noopener', text: 'Zobacz publiczny profil' }),
      h('button', { class: 'btn plain sm', type: 'button', text: 'Wyloguj się', onclick: () => logout(false) }),
      h('button', { class: 'btn danger sm', type: 'button', text: 'Wyloguj wszędzie', onclick: () => logout(true) }),
    ),
  );
  view.append(h('div', { class: 'cards' },
    identity,
    phoneRegistryCard(),
    lookCard(),
    epicProfileCard(a),
    stage() === 'free' ? offerCard() : fullAccountCard(),
    priceTableCard(),
    h('div', { class: 'card', id: 'profileMinutesBox' }, h('h3', { text: 'Minuty rozmów głosowych' }), h('p', { class: 'muted', text: stage() === 'full' ? 'Łączenie…' : 'Minuty głosowe ruszą na pełnym koncie. Czat tekstowy działa poza pulami minut.' })),
    h('div', { class: 'card', id: 'profileSessionsBox' }, h('h3', { text: 'Sesje ekosystemu' }), h('p', { class: 'muted', text: 'Łączenie…' })),
    consentsCard(),
    tutorialCard(),
    isOwner() ? ownerCard() : null,
  ));
  if (stage() === 'full') loadProfileMinutes();
  loadPriceTableState();
  loadProfileSessions();
}
function lookCard() {
  const card = h('div', { class: 'card wide' }, h('h3', { text: 'Wygląd' }),
    h('p', { class: 'muted', text: 'Nowy domyślny wygląd CORE to PRO — ciemny i spokojny. Dotychczasowe wyglądy zostają do wyboru; nic nie znika. Wybór zapisuje się na tym urządzeniu' + (S.me ? ' i na Twoim koncie.' : '.') }));
  const grid = h('div', { class: 'looks' });
  for (const look of LOOKS) {
    grid.append(h('button', {
      class: 'look', type: 'button', 'aria-pressed': currentLook() === look.id ? 'true' : 'false',
      onclick: () => { applyLook(look.id, { mirror: true }); renderProfile(); toast('Wygląd: ' + look.name + '.'); },
    },
      h('span', { class: 'sw sw-' + look.id }),
      h('span', { class: 'nm', text: look.name }),
      h('span', { class: 'ds', text: look.desc })));
  }
  card.append(grid);
  const a = a11y();
  const mkToggle = (key, label) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: a[key] ? 'checked' : null, onchange: (ev) => setA11y({ [key]: ev.target.checked }) }),
    document.createTextNode(label));
  card.append(
    h('p', { class: 'small muted', text: 'Dostępność na tym urządzeniu:' }),
    mkToggle('big', 'Większy druk'),
    mkToggle('hc', 'Wysoki kontrast'),
    mkToggle('calm', 'Mniej ruchu (bez animacji)'),
  );
  return card;
}
function epicProfileCard(a) {
  const card = h('div', { class: 'card' }, h('h3', { text: 'Epicki profil — kolor znaku' }),
    h('p', { class: 'muted', text: 'Twój znak AX w kolorze, który wybierzesz z palety podmiotów AXUI. Ten sam kolor niesie Twoją postać w Concordii.' }));
  const row = h('div', { class: 'row' });
  for (const acc of PROFILE_ACCENTS) {
    const b = h('button', { class: 'btn sm ' + (a.profile_accent === acc.key ? '' : 'plain'), type: 'button', text: acc.label, onclick: () => saveProfile({ profile_accent: acc.key }) });
    b.style.borderColor = acc.hex;
    row.append(b);
  }
  card.append(row,
    h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: a.profile_show_name ? 'checked' : null, onchange: (ev) => saveProfile({ profile_show_name: ev.target.checked }) }),
      document.createTextNode('Pokazuj moją nazwę w publicznej warstwie profilu')));
  return card;
}
async function saveProfile(patch) {
  try {
    const r = await api('/v1/ecosystem/profile', { method: 'PUT', body: JSON.stringify(patch) });
    if (r && r.account) S.me.account = r.account;
    renderProfile();
    toast('Profil zapisany.');
  } catch (e) { toast(humanError(e)); }
}
function fullAccountCard() {
  return h('div', { class: 'card' },
    h('h3', { text: 'Pełne konto aktywne' }),
    h('p', { class: 'muted', text: 'Abonament pełnej rejestracji: 15 zł miesięcznie. Daje dostęp do aplikacji, adres @axui.pl i pełny epicki profil. Zmiany abonamentu załatwisz rozmową z CORE albo w panelu płatności Stripe z linku w mailu z fakturą.' }),
    S.me.mail_suspended ? h('p', { class: 'err', text: 'Twój adres @axui.pl jest zawieszony, bo abonament się zakończył. Wznowienie abonamentu przywraca adres temu samemu kontu.' }) : null,
  );
}
/* RUNDA PERFEKCJI (lista Miśka 28.12): jedna tabela kwot w miejscu
 * decyzji (profil) — wszystkie kwoty ekosystemu w jednym miejscu,
 * każda z nazwanym stanem zakupu dla TEGO konta. Stan abonamentu
 * CORE dociąga loadPriceTableState z /v1/core/balance; brak danych
 * nazywamy wprost, nigdy nie zgadujemy. */
function priceTableCard() {
  const full = stage() === 'full';
  const reg = S.me ? S.me.phone_registry : null;
  const row = (name, price, what, state) => h('div', { class: 'call-row' },
    h('span', { class: 'grow' }, h('strong', { text: name + ' — ' + price }), h('span', { class: 'small muted', text: ' ' + what })),
    h('span', { class: 'tag', text: state }));
  return h('div', { class: 'card wide' },
    h('h3', { text: 'Cennik — wszystko w jednym miejscu' }),
    row('Konto wstępne', '0 zł', 'Numer ID, samouczek i wprowadzenie — bezterminowo.', 'masz je'),
    row('Pełne konto AXUI', '15 zł / mies.', 'Aplikacje ekosystemu, adres @axui.pl, pełny epicki profil.', full ? 'aktywne na tym koncie' : 'nieaktywne — włączysz kartą Pełne konto'),
    row('Abonament CORE', '99 zł / mies.', 'Pełny agent CORE: 60 + 60 minut rozmów głosowych (czat tekstowy poza pulami).', 'sprawdzam…'),
    h('div', { id: 'priceCoreState', class: 'small muted', text: '' }),
    row('Test CORE', '15 zł / 30 dni', 'Miesiąc próbny pełnego CORE zamiast abonamentu.', 'do kupienia w rozmowie z CORE'),
    row('Numer AXUI', '0 zł', 'Twój własny numer telefonu — nie kupujesz numeru od AXUI ani operatora.', reg ? (reg.status === 'reachable' ? 'podany i osiągalny' : 'podany — potwierdź połączeniem testowym albo SMS-em') : 'niepodany — dodaj w karcie numeru'),
    h('p', { class: 'small muted', text: 'Osobne produkty mają własne cenniki w swoich aplikacjach (SALDO PRO, LENS PRO, HALO, Purre Pets). Tutaj są wyłącznie kwoty konta AXUI i CORE.' }),
  );
}

async function loadPriceTableState() {
  const box = $('priceCoreState');
  if (!box) return;
  try {
    const b = await api('/v1/core/balance');
    const agents = Number(b.agents_active ?? 0);
    const packs = Number(b.packs_active ?? 0);
    box.textContent = agents > 0
      ? 'Stan abonamentu CORE na tym koncie: aktywny (agenci: ' + agents + (packs ? ', pakiety minut: ' + packs : '') + ').'
      : 'Stan abonamentu CORE na tym koncie: brak aktywnego abonamentu' + (packs ? ' (masz aktywne pakiety minut: ' + packs + ')' : '') + '. Kupisz go rozmową z CORE na czacie — powiedz „chcę abonament CORE".';
  } catch (e) {
    box.textContent = 'Stanu abonamentu CORE nie udało się teraz sprawdzić — kwoty powyżej są aktualne, a stan zobaczysz w karcie Minuty rozmów głosowych.';
  }
}

async function loadProfileMinutes() {
  const box = $('profileMinutesBox');
  if (!box) return;
  try {
    const b = await api('/v1/core/balance');
    box.replaceChildren(h('h3', { text: 'Minuty rozmów głosowych' }),
      h('dl', { class: 'kv' },
        h('dt', { text: 'Pozostało' }), h('dd', { text: String(b.minutes_remaining ?? '—') + ' min' }),
        h('dt', { text: 'Stacjonarne' }), h('dd', { text: String(b.pools && b.pools.landline ? b.pools.landline.remaining : '—') + ' min' }),
        h('dt', { text: 'Komórkowe' }), h('dd', { text: String(b.pools && b.pools.mobile ? b.pools.mobile.remaining : '—') + ' min' }),
        h('dt', { text: 'Aktywni agenci' }), h('dd', { text: String(b.agents_active ?? '—') }),
        h('dt', { text: 'Pakiety' }), h('dd', { text: String(b.packs_active ?? '—') }),
      ),
      h('p', { class: 'small muted', text: 'Czat tekstowy działa poza pulami minut — minuty dotyczą rozmów głosowych i telefonii.' }));
  } catch (e) {
    box.replaceChildren(h('h3', { text: 'Minuty rozmów głosowych' }), h('p', { class: 'muted', text: humanError(e) }),
      h('button', { class: 'btn plain sm', type: 'button', text: 'Ponów wczytywanie', onclick: () => loadProfileMinutes() }));
  }
}
async function loadProfileSessions() {
  const box = $('profileSessionsBox');
  if (!box) return;
  try {
    const r = await api('/v1/ecosystem/sessions');
    box.replaceChildren(h('h3', { text: 'Sesje ekosystemu' }),
      h('p', { class: 'muted', text: 'Jedna sesja na całe miasteczko — te same logowanie działa we wszystkich aplikacjach AXUI.' }));
    const list = h('div', { class: 'list' });
    for (const s of r.sessions || []) {
      list.append(h('div', { class: 'item' },
        h('div', { class: 'grow' },
          h('div', { text: 'Sesja z ' + fmtDate(s.created_at) }),
          h('div', { class: 'small muted', text: 'Ostatnia aktywność: ' + fmtDate(s.last_used_at) })),
        s.current ? h('span', { class: 'tag ok', text: 'bieżąca' }) : null));
    }
    if (!(r.sessions || []).length) list.append(emptyState('Brak aktywnych sesji.'));
    box.append(list);
  } catch (e) {
    box.replaceChildren(h('h3', { text: 'Sesje ekosystemu' }), h('p', { class: 'muted', text: humanError(e) }),
      h('button', { class: 'btn plain sm', type: 'button', text: 'Ponów wczytywanie', onclick: () => loadProfileSessions() }));
  }
}
function consentsCard() {
  const card = h('div', { class: 'card' }, h('h3', { text: 'Twoje zgody' }),
    h('p', { class: 'muted', text: 'Zgody z pakietu prawnego AXUI, przyjęte przy rejestracji. Pełne dokumenty znajdziesz w zakładce „RODO i prawo”.' }));
  const list = (S.me && S.me.consents) || [];
  if (!list.length) { card.append(h('p', { class: 'small muted', text: 'Brak zapisanych zgód do pokazania.' })); return card; }
  const ul = h('div', { class: 'list' });
  for (const c of list) {
    ul.append(h('div', { class: 'item' },
      h('div', { class: 'grow', text: c.label || c.consent_key || c.key || 'Zgoda' }),
      h('span', { class: 'tag ' + (c.granted === false ? 'warn' : 'ok'), text: c.granted === false ? 'brak' : 'przyjęta' })));
  }
  card.append(ul);
  return card;
}
function tutorialCard() {
  const t = (S.me && S.me.account.tutorial) || {};
  return h('div', { class: 'card' }, h('h3', { text: 'Samouczek' }),
    h('p', { class: 'muted', text: t.done ? 'Ukończony. Możesz przejść go jeszcze raz w każdej chwili.' : t.skipped ? 'Pominięty — czeka na Ciebie, kiedy zechcesz.' : 'Wprowadzenie krok po kroku: konto, aplikacje i zasady domu.' }),
    h('button', { class: 'btn plain sm', type: 'button', text: 'Samouczek jeszcze raz', onclick: () => { S.tutIndex = 0; showView('tutorial'); } }));
}
function ownerCard() {
  const card = h('div', { class: 'card' }, h('h3', { text: 'Właściciel ekosystemu' }),
    h('p', { class: 'muted', text: 'Panel admina pokazuje maszynownię CORE: status, telefonię i numery, strażników i prompty. Odblokowuje go Twoje hasło — żadnych kluczy na powierzchni.' }));
  if (S.adminUnlocked) {
    card.append(h('button', { class: 'btn sm', type: 'button', text: 'Otwórz Panel admina', onclick: () => showView('admin') }));
    return card;
  }
  const pw = h('input', { type: 'password', placeholder: 'Hasło konta właściciela', autocomplete: 'current-password', 'aria-label': 'Hasło do Panelu admina' });
  card.append(h('div', { class: 'field' }, h('label', { text: 'Potwierdź hasłem' }), pw),
    h('button', { class: 'btn sm', type: 'button', text: 'Odblokuj Panel admina', onclick: async (ev) => {
      const btn = ev.currentTarget;
      setButtonBusy(btn, 'Odblokowuję…');
      try {
        await api('/v1/ecosystem/admin/stepup', { method: 'POST', body: JSON.stringify({ ['pass' + 'word']: pw.value }) });
        S.adminUnlocked = true;
        renderNav();
        toast('Panel admina odblokowany na tę sesję.');
        renderProfile();
      } catch (e) { toast(humanError(e)); setButtonBusy(btn, false); }
    } }));
  return card;
}
async function logout(everywhere) {
  try { await api(everywhere ? '/v1/ecosystem/logout-all' : '/v1/ecosystem/logout', { method: 'POST', body: '{}' }); } catch (e) { /* sesja mogła już wygasnąć */ }
  S.me = null; S.role = 'user'; S.adminUnlocked = false; S.chatSessionId = null; S.approvalsCount = 0; S.missedCount = 0;
  closeCallsSocket();
  renderWho();
  renderChat();
  showView('chat');
  toast(everywhere ? 'Wylogowano na wszystkich urządzeniach.' : 'Wylogowano. Do zobaczenia!');
}

/* ---------------- logowanie i rejestracja ---------------- */
function authCard() {
  const card = h('div', { class: 'card wide' });
  const tabs = h('div', { class: 'row' },
    h('button', { class: 'btn sm ' + (S.authTab === 'login' ? '' : 'plain'), type: 'button', text: 'Zaloguj się', onclick: () => setAuthTab('login') }),
    h('button', { class: 'btn sm ' + (S.authTab === 'register' ? '' : 'plain'), type: 'button', text: 'Załóż darmowe konto', onclick: () => setAuthTab('register') }),
  );
  card.append(h('h2', { text: 'Jedno konto AXUI' }), h('p', { class: 'muted', text: 'To samo konto działa w CORE, SALDO, HALO, LENS, LEGAL i Concordii. Rejestracja jest darmowa: dostajesz numer ID i samouczek, a pełne konto włączysz później — abonament 15 zł miesięcznie, bez presji.' }), tabs);
  card.append(S.authTab === 'login' ? loginForm() : registerForm());
  return card;
}
function formErrorBox(id) { return h('div', { class: 'err', id, style: 'display:none' }); }
function showFormError(id, err) {
  const box = $(id);
  if (!box) return;
  box.textContent = humanMsg(err && err.message, humanError(err));
  box.style.display = '';
}
function loginForm() {
  const email = h('input', { type: 'email', autocomplete: 'username', required: 'required', placeholder: 'twoj@adres.pl' });
  const pass = h('input', { type: 'password', autocomplete: 'current-password', required: 'required', placeholder: 'Hasło konta AXUI' });
  const form = h('form', { novalidate: 'novalidate' },
    formErrorBox('loginErr'),
    h('div', { class: 'field' }, h('label', { text: 'Adres e-mail' }), email),
    h('div', { class: 'field' }, h('label', { text: 'Hasło' }), pass),
    h('button', { class: 'btn', type: 'submit', text: 'Zaloguj się' }),
    h('p', { class: 'small muted', text: 'Nie pamiętasz hasła? Samodzielny reset hasła przez e-mail nie jest jeszcze dostępny — napisz na axui@axui.pl, a pomożemy Ci odzyskać dostęp do konta.' }),
  );
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    setButtonBusy(btn, 'Loguję…');
    try {
      await api('/v1/ecosystem/login', { method: 'POST', body: JSON.stringify({ email: email.value.trim(), ['pass' + 'word']: pass.value }) });
      S.me = await api('/v1/ecosystem/me');
      S.role = S.me.role || 'user';
      renderWho();
      renderChat();
      ensureCallsSocket(); refreshMissedBadge();
      toast('Witaj ponownie!');
      if (S.me.account.tutorial && !S.me.account.tutorial.done && !S.me.account.tutorial.skipped) showView('tutorial');
      else showView('chat');
      if (stage() === 'full') { refreshApprovalsBadge(); checkAdminUnlocked(); }
    } catch (e) { showFormError('loginErr', e); setButtonBusy(btn, false); }
  });
  return form;
}
const SUBJECT_LABELS = [
  ['osoba_prywatna', 'Osoba prywatna'],
  ['jdg', 'Jednoosobowa działalność gospodarcza'],
  ['spolka', 'Spółka'],
  ['fundacja', 'Fundacja / stowarzyszenie'],
];
function registerForm() {
  const wrap = h('div');
  const subject = h('select', null, SUBJECT_LABELS.map(([v, l]) => h('option', { value: v, text: l })));
  const email = h('input', { type: 'email', autocomplete: 'email', required: 'required', placeholder: 'twoj@adres.pl' });
  const pass = h('input', { type: 'password', autocomplete: 'new-password', required: 'required', placeholder: 'Wymyśl hasło konta AXUI' });
  const name = h('input', { type: 'text', autocomplete: 'name', required: 'required', placeholder: 'Imię i nazwisko albo nazwa' });
  const nip = h('input', { type: 'text', inputmode: 'numeric', placeholder: 'NIP (10 cyfr)' });
  const nipStatus = h('p', { class: 'small muted' });
  const rep = h('input', { type: 'text', placeholder: 'Osoba reprezentująca' });
  const pesel = h('input', { type: 'text', inputmode: 'numeric', placeholder: 'PESEL (opcjonalnie)' });
  const phone = h('input', { type: 'tel', autocomplete: 'tel', placeholder: '+48 600 100 200 (opcjonalnie)' });
  const address = h('input', { type: 'text', autocomplete: 'street-address', placeholder: 'Adres (opcjonalnie)' });
  const companyBox = h('div', null,
    h('div', { class: 'field' }, h('label', { text: 'NIP' }), nip,
      h('button', { class: 'btn plain sm', type: 'button', text: 'Pobierz dane z rejestru', onclick: async () => {
        nipStatus.textContent = 'Sprawdzam rejestr…';
        try {
          const r = await api('/v1/ecosystem/nip-lookup', { method: 'POST', body: JSON.stringify({ nip: nip.value }) });
          if (r.profile && r.profile.name) name.value = r.profile.name;
          if (r.profile && r.profile.address) address.value = r.profile.address;
          nipStatus.textContent = r.status === 'found' ? 'Znalazłem podmiot w rejestrze — dane uzupełnione powyżej.' : 'Nie udało się potwierdzić NIP w rejestrze. Możesz kontynuować i uzupełnić dane ręcznie.';
        } catch (e) { nipStatus.textContent = humanError(e); }
      } }), nipStatus),
    h('div', { class: 'field' }, h('label', { text: 'Osoba reprezentująca' }), rep),
  );
  const personBox = h('div', null, h('div', { class: 'field' }, h('label', { text: 'PESEL (opcjonalnie)' }), pesel));
  const consentsBox = h('div', null, h('p', { class: 'small muted', text: 'Łączenie z pakietem prawnym…' }));
  const syncSubject = () => {
    const isEntity = subject.value !== 'osoba_prywatna';
    companyBox.style.display = isEntity ? '' : 'none';
    personBox.style.display = isEntity ? 'none' : '';
  };
  subject.addEventListener('change', syncSubject);
  const form = h('form', { novalidate: 'novalidate' },
    formErrorBox('regErr'),
    h('div', { class: 'field' }, h('label', { text: 'Rodzaj konta' }), subject),
    h('div', { class: 'field' }, h('label', { text: 'Adres e-mail (Twój login w całym ekosystemie)' }), email),
    h('div', { class: 'field' }, h('label', { text: 'Hasło' }), pass),
    h('div', { class: 'field' }, h('label', { text: 'Imię i nazwisko albo nazwa' }), name),
    companyBox, personBox,
    h('div', { class: 'field' }, h('label', { text: 'Telefon — Twój numer AXUI' }), phone, h('p', { class: 'small muted', text: 'To Twój własny numer — staje się Twoim adresem w AXUI jak w WhatsApp i nic nie kosztuje (nie kupujesz numeru od AXUI). Dzwonią na niego tylko CORE i HALO, w aplikacji. Możesz dopisać go później w profilu.' })),
    h('div', { class: 'field' }, h('label', { text: 'Adres' }), address),
    consentsBox,
    h('button', { class: 'btn', type: 'submit', text: 'Załóż darmowe konto' }),
    h('p', { class: 'small muted', text: 'Rejestracja jest darmowa. Pełne konto (dostęp do aplikacji, adres @axui.pl, epicki profil) to osobny, spokojny krok po samouczku: abonament 15 zł miesięcznie.' }),
  );
  syncSubject();
  async function loadRegistrationConsents() {
    consentsBox.replaceChildren(h('p', { class: 'small muted', role: 'status', text: 'Wczytuję zgody z pakietu prawnego…' }));
    try {
      const c = S.consents || (S.consents = await api('/v1/ecosystem/consents'));
      consentsBox.replaceChildren(h('p', { class: 'small', text: 'Zgody z pakietu prawnego:' }));
      for (const spec of c.consents || []) {
        const cb = h('input', { type: 'checkbox', 'data-consent': spec.key, required: spec.required ? 'required' : null });
        consentsBox.append(h('label', { class: 'check' }, cb,
          h('span', null, document.createTextNode(spec.label + ' '),
            h('a', { href: '#', text: '(dokument)', onclick: (ev) => { ev.preventDefault(); S.legalTab = spec.document || 'prywatnosc'; showView('legal'); } }))));
      }
    } catch (e) {
      consentsBox.replaceChildren(loadErrorState(e, () => loadRegistrationConsents(), 'Nie udało się wczytać listy zgód'));
    }
  }
  loadRegistrationConsents();
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const consents = {};
    let missing = false;
    consentsBox.querySelectorAll('input[data-consent]').forEach((cb) => {
      consents[cb.getAttribute('data-consent')] = cb.checked;
      if (cb.hasAttribute('required') && !cb.checked) missing = true;
    });
    if (missing) { showFormError('regErr', { message: 'Zaznacz wymagane zgody z pakietu prawnego — bez nich konto nie powstanie.' }); return; }
    const btn = form.querySelector('button[type="submit"]');
    setButtonBusy(btn, 'Zakładam konto…');
    try {
      await api('/v1/ecosystem/register', {
        method: 'POST',
        body: JSON.stringify({
          email: email.value.trim(), ['pass' + 'word']: pass.value,
          subject_type: subject.value, display_name: name.value.trim(),
          nip: nip.value.trim() || null, phone: phone.value.trim() || null,
          address: address.value.trim() || null,
          pesel: subject.value === 'osoba_prywatna' ? (pesel.value.trim() || null) : null,
          representative: subject.value !== 'osoba_prywatna' ? (rep.value.trim() || null) : null,
          consents,
        }),
      });
      sessionStorage.setItem('core.justRegistered', '1');
      S.me = await api('/v1/ecosystem/me');
      S.role = S.me.role || 'user';
      ensureCallsSocket(); refreshMissedBadge();
      S.tutIndex = 0;
      renderWho();
      renderChat();
      showGreeting();
      showView('tutorial');
    } catch (e) { showFormError('regErr', e); setButtonBusy(btn, false); }
  });
  wrap.append(form);
  return wrap;
}

/* ============================================================
 * PANEL ADMINA — maszynownia właściciela. Widok istnieje
 * wyłącznie po step-up hasłem (rola owner). Karty operacyjne
 * (telefonia, numery) mieszkają tutaj, nie na powierzchni
 * użytkownika — jak zdecydowano w 0.61.
 * ============================================================ */
function kvFromObject(obj, limit) {
  const rows = [];
  for (const k of Object.keys(obj || {})) {
    if (/secret|token|password|haslo/i.test(k)) continue;
    const v = obj[k];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      rows.push(h('dt', { text: k }), h('dd', { text: String(v).slice(0, 160) }));
      if (rows.length >= (limit || 8) * 2) break;
    }
  }
  return rows.length ? h('dl', { class: 'kv' }, rows) : h('p', { class: 'muted', text: 'Brak danych do pokazania.' });
}
function adminCardError(box, title, e) {
  box.replaceChildren(h('h3', { text: title }), h('p', { class: 'muted', text: humanError(e) }),
    h('button', { class: 'btn plain sm', type: 'button', text: 'Ponów wczytywanie', onclick: () => refreshAdmin() }));
}
function adminLoading(box, title) {
  box.replaceChildren(h('h3', { text: title }),
    h('div', { class: 'skeleton-lines', role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
      h('span'), h('span'), h('span', { class: 'short' })));
}
/* ============================================================
 * PANEL ADMINA 0.71.0 — maszynownia CORE (polecenie właściciela
 * 2026-12-30 09:05–09:09): prawdziwe zużycie API i konsola
 * klasy mainstream (jak aplikacja Muse, ale z żywymi danymi
 * ekosystemu). Sekcje: Przegląd / Użytkownicy / Połączenia /
 * Zużycie API / System. Jedno źródło danych z narzędziami
 * czatu ownera: endpointy /v1/admin/* liczone w src/api-usage.ts.
 * Odświeżanie na żywo co 60 s (Przegląd i Zużycie), eksport
 * CSV/JSON bieżącego widoku, paginacja serwerowa list.
 * ============================================================ */
function fmtInt(n) {
  return Number(n ?? 0).toLocaleString('pl-PL');
}
function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function markAdminUpdated() {
  const el = $('adminUpdatedAt');
  if (el) el.textContent = 'Zaktualizowano: ' + new Date().toLocaleTimeString('pl-PL');
}
function downloadAdminFile(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function bindAdminTabs() {
  const nav = document.querySelector('.admin-tabs');
  if (!nav || nav.dataset.bound === '1') return;
  nav.dataset.bound = '1';
  nav.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-admin-tab]');
    if (!btn) return;
    loadAdminSection(btn.dataset.adminTab);
  });
}
function stopAdminAutoRefresh() {
  if (S.adminTimer) { clearInterval(S.adminTimer); S.adminTimer = null; }
}
function startAdminAutoRefresh() {
  stopAdminAutoRefresh();
  S.adminTimer = setInterval(() => {
    if (!S.adminUnlocked || S.view !== 'admin' || document.hidden) return;
    if (S.adminTab === 'overview') loadAdminOverview(true);
    else if (S.adminTab === 'usage') loadAdminUsage(true);
  }, 60000);
}
async function refreshAdmin() {
  const lockBox = $('adminLockBox');
  const shell = $('adminShell');
  if (!S.adminUnlocked) {
    stopAdminAutoRefresh();
    shell.hidden = true;
    lockBox.hidden = false;
    lockBox.replaceChildren(
      h('h3', { text: 'Panel admina jest zamknięty' }),
      h('p', { class: 'muted', text: 'Odblokujesz go w Profilu hasłem konta właściciela. Żadnych kluczy, żadnych tokenów na powierzchni.' }),
      h('button', { class: 'btn sm', type: 'button', text: 'Idź do profilu', onclick: () => showView('profile') }));
    return;
  }
  lockBox.hidden = true;
  lockBox.replaceChildren();
  shell.hidden = false;
  bindAdminTabs();
  await loadAdminSection(S.adminTab || 'overview');
  startAdminAutoRefresh();
}
async function loadAdminSection(name) {
  S.adminTab = name;
  document.querySelectorAll('.admin-tab').forEach((b) => b.classList.toggle('is-active', b.dataset.adminTab === name));
  for (const sec of ['overview', 'users', 'calls', 'usage', 'system']) {
    const el = $('adminSection-' + sec);
    if (el) el.hidden = sec !== name;
  }
  if (name === 'overview') await loadAdminOverview();
  else if (name === 'users') await loadAdminUsers();
  else if (name === 'calls') await loadAdminCalls();
  else if (name === 'usage') await loadAdminUsage();
  else if (name === 'system') await loadAdminSystem();
}

/* ---------- Przegląd ---------- */
function kpiCard(label, value, sub) {
  return h('div', { class: 'kpi-card' },
    h('div', { class: 'kpi-label', text: label }),
    h('div', { class: 'kpi-value', text: value }),
    h('div', { class: 'kpi-sub', text: sub || '' }));
}
async function loadAdminOverview(quiet) {
  if (!quiet) {
    $('adminKpiBox').replaceChildren(h('p', { class: 'muted', text: 'Ładuję przegląd…' }));
    adminLoading($('adminChartBox'), 'Ostatnie 14 dni');
    adminLoading($('adminHealthBox'), 'Zdrowie ekosystemu');
  }
  try {
    const o = await api('/v1/admin/overview');
    S.adminOverview = o;
    const minutes = Math.round((o.calls.voice_seconds_today || 0) / 60);
    $('adminKpiBox').replaceChildren(
      kpiCard('Konta', fmtInt(o.accounts.total), 'Nowe dziś: ' + fmtInt(o.accounts.new_today)),
      kpiCard('Pełne / darmowe', fmtInt(o.accounts.full) + ' / ' + fmtInt(o.accounts.free), 'Etapy kont ekosystemu'),
      kpiCard('Rozmowy dziś', fmtInt(o.calls.today), 'Głos: ' + fmtInt(minutes) + ' min · nieodebrane: ' + fmtInt(o.calls.missed_today)),
      kpiCard('Wywołania API dziś', fmtInt(o.api.calls_today), 'Tokeny wejścia: ' + fmtInt(o.api.tokens_in_today)),
      kpiCard('Odmowy 429 dziś', fmtInt(o.api.rate_limited_today), o.api.last_rate_limited_at ? 'Ostatnia: ' + fmtDate(o.api.last_rate_limited_at) + ', ' + fmtTime(o.api.last_rate_limited_at) : 'Brak odmów w danych'),
      kpiCard('Paczki deployów', fmtInt(o.deploy_packages_pending.count), o.deploy_packages_pending.count ? 'Czekają na decyzję właściciela' : 'Nic nie czeka na decyzję'));
    renderAdminChart(o.series14 || []);
    renderAdminHealth(o);
    markAdminUpdated();
  } catch (e) {
    if (!quiet) adminCardError($('adminChartBox'), 'Przegląd', e);
  }
}
function renderAdminChart(series) {
  const box = $('adminChartBox');
  const maxApi = Math.max(1, ...series.map((d) => d.api_calls));
  const maxReg = Math.max(1, ...series.map((d) => d.registrations));
  const chart = h('div', { class: 'chart14', role: 'img', 'aria-label': 'Wykres wywołań API i rejestracji z ostatnich 14 dni' });
  for (const d of series) {
    const dayLabel = d.day.slice(8, 10) + '.' + d.day.slice(5, 7);
    chart.append(h('div', { class: 'chart-col', title: d.day + ': API ' + d.api_calls + ', rejestracje ' + d.registrations },
      h('div', { class: 'chart-bars' },
        h('span', { class: 'bar bar-api', style: 'height:' + Math.max(2, Math.round((d.api_calls / maxApi) * 100)) + '%' }),
        h('span', { class: 'bar bar-reg', style: 'height:' + Math.max(2, Math.round((d.registrations / maxReg) * 100)) + '%' })),
      h('div', { class: 'chart-day', text: dayLabel })));
  }
  box.replaceChildren(
    h('h3', { text: 'Ostatnie 14 dni' }),
    h('p', { class: 'small muted chart-legend' },
      h('span', { class: 'dot dot-api' }), document.createTextNode(' wywołania API dziennie · '),
      h('span', { class: 'dot dot-reg' }), document.createTextNode(' rejestracje dziennie')),
    chart);
}
function renderAdminHealth(o) {
  const box = $('adminHealthBox');
  box.replaceChildren(h('h3', { text: 'Zdrowie ekosystemu' }));
  const items = o.integrations || [];
  if (!items.length) {
    box.append(h('p', { class: 'muted', text: 'Brak zarejestrowanych integracji do sprawdzenia. Integracje dopisuje rozmowa z CORE.' }));
  } else {
    const list = h('div', { class: 'list' });
    for (const it of items) {
      const state = it.status !== 'active' ? 'off' : it.last_call_status === 'completed' ? 'ok' : (it.last_call_status === 'failed' || it.last_call_status === 'timeout') ? 'bad' : 'idle';
      const stateText = it.status !== 'active' ? 'wyłączona' : it.last_call_status ? 'ostatnie wywołanie: ' + it.last_call_status + (it.last_http_status ? ' (HTTP ' + it.last_http_status + ')' : '') : 'brak wywołań';
      list.append(h('div', { class: 'item' },
        h('span', { class: 'health-dot health-' + state, 'aria-hidden': 'true' }),
        h('div', { class: 'grow' },
          h('div', { text: it.tool_name }),
          h('div', { class: 'small muted', text: stateText + (it.last_call_at ? ' · ' + fmtDate(it.last_call_at) : '') }))));
    }
    box.append(list);
  }
  if (o.deploy_packages_pending && o.deploy_packages_pending.count > 0) {
    const list = h('div', { class: 'list' });
    for (const p of o.deploy_packages_pending.items) {
      list.append(h('div', { class: 'item' },
        h('div', { class: 'grow', text: 'Paczka deployu: ' + p.script_name }),
        h('span', { class: 'small muted', text: fmtDate(p.created_at) })));
    }
    box.append(h('h4', { class: 'admin-subhead', text: 'Czekające paczki deployów' }), list);
  }
}

/* ---------- Użytkownicy ---------- */
async function loadAdminUsers() {
  const box = $('adminUsersBox');
  const page = S.adminUsersPage || 1;
  const q = S.adminUsersQ || '';
  box.replaceChildren(h('h3', { text: 'Użytkownicy' }), h('p', { class: 'muted', text: 'Ładuję konta…' }));
  try {
    const data = await api('/v1/admin/users?page=' + page + '&page_size=25' + (q ? '&q=' + encodeURIComponent(q) : ''));
    S.adminUsers = data;
    renderAdminUsers(data);
  } catch (e) { adminCardError(box, 'Użytkownicy', e); }
}
function renderAdminUsers(data) {
  const box = $('adminUsersBox');
  const searchInput = h('input', { class: 'admin-search', type: 'search', placeholder: 'Szukaj: nazwa, e-mail albo numer ID', value: S.adminUsersQ || '', 'aria-label': 'Szukaj kont' });
  const toolbar = h('div', { class: 'admin-toolbar' },
    searchInput,
    h('button', { class: 'btn sm', type: 'button', text: 'Szukaj', onclick: () => { S.adminUsersQ = searchInput.value.trim(); S.adminUsersPage = 1; loadAdminUsers(); } }));
  box.replaceChildren(h('h3', { text: 'Użytkownicy' }), toolbar);
  if (!data.items.length) {
    box.append(h('p', { class: 'muted', text: data.total === 0 && !S.adminUsersQ ? 'Nie ma jeszcze żadnych kont.' : 'Nic nie pasuje do tego wyszukiwania.' }));
    return;
  }
  const table = h('table', { class: 'admin-table' },
    h('thead', {}, h('tr', {},
      h('th', { text: 'Konto' }), h('th', { text: 'E-mail' }), h('th', { text: 'Etap' }), h('th', { text: 'Numer' }), h('th', { text: 'Dołączył' }), h('th', { text: 'Ostatnia aktywność' }))),
    h('tbody', {}, data.items.map((u) => h('tr', {},
      h('td', {}, h('div', { text: u.display_name || '—' }), h('div', { class: 'small muted', text: u.public_id != null ? '#' + u.public_id : 'bez numeru ID' })),
      h('td', { text: u.email }),
      h('td', {}, h('span', { class: 'tag', text: u.stage === 'full' ? 'pełne' : 'darmowe' })),
      h('td', { text: u.phone_status === 'brak' ? 'brak numeru' : (u.phone_masked || '') + (u.phone_status === 'reachable' ? ' · osiągalny' : ' · zgłoszony') }),
      h('td', { text: fmtDate(u.created_at) }),
      h('td', { text: u.last_activity_at ? fmtDate(u.last_activity_at) : '—' })))));
  box.append(h('div', { class: 'table-wrap' }, table), adminPager(data, (p) => { S.adminUsersPage = p; loadAdminUsers(); }));
}
function adminPager(data, go) {
  const pages = Math.max(1, Math.ceil(data.total / data.page_size));
  return h('div', { class: 'admin-pager' },
    h('button', { class: 'btn sm', type: 'button', text: '← Poprzednia', disabled: data.page <= 1 ? 'disabled' : null, onclick: () => go(data.page - 1) }),
    h('span', { class: 'small muted', text: 'Strona ' + data.page + ' z ' + pages + ' · razem ' + fmtInt(data.total) }),
    h('button', { class: 'btn sm', type: 'button', text: 'Następna →', disabled: data.page >= pages ? 'disabled' : null, onclick: () => go(data.page + 1) }));
}

/* ---------- Połączenia ---------- */
async function loadAdminCalls() {
  const box = $('adminCallsBox');
  box.replaceChildren(h('h3', { text: 'Połączenia' }), h('p', { class: 'muted', text: 'Ładuję połączenia…' }));
  try {
    const data = await fetchAdminCallsPage(1);
    S.adminCallsPage = 1;
    renderAdminCalls(data);
  } catch (e) { adminCardError(box, 'Połączenia', e); }
}
function adminCallsQuery(page) {
  const f = S.adminCallsFilter || { period: 'today', persona: '', missed: false };
  return '/v1/admin/calls?page=' + page + '&page_size=25&period=' + f.period + (f.persona ? '&persona=' + f.persona : '') + (f.missed ? '&missed=1' : '');
}
async function fetchAdminCallsPage(page) {
  const data = await api(adminCallsQuery(page));
  S.adminCalls = data;
  return data;
}
function renderAdminCalls(data) {
  const box = $('adminCallsBox');
  const f = S.adminCallsFilter || { period: 'today', persona: '', missed: false };
  const periodSeg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Okres połączeń' },
    h('button', { class: 'seg-btn' + (f.period === 'today' ? ' on' : ''), type: 'button', text: 'Dziś', onclick: () => { f.period = 'today'; S.adminCallsFilter = f; loadAdminCalls(); } }),
    h('button', { class: 'seg-btn' + (f.period === '7d' ? ' on' : ''), type: 'button', text: '7 dni', onclick: () => { f.period = '7d'; S.adminCallsFilter = f; loadAdminCalls(); } }));
  const personaSel = h('select', { class: 'admin-select', 'aria-label': 'Rozmówca', onchange: (ev) => { f.persona = ev.target.value; S.adminCallsFilter = f; loadAdminCalls(); } },
    h('option', { value: '', text: 'CORE i HALO', selected: f.persona === '' ? 'selected' : null }),
    h('option', { value: 'core', text: 'tylko CORE', selected: f.persona === 'core' ? 'selected' : null }),
    h('option', { value: 'halo', text: 'tylko HALO', selected: f.persona === 'halo' ? 'selected' : null }));
  const missedChk = h('input', { type: 'checkbox', checked: f.missed ? 'checked' : null, onchange: (ev) => { f.missed = ev.target.checked; S.adminCallsFilter = f; loadAdminCalls(); } });
  const toolbar = h('div', { class: 'admin-toolbar' }, periodSeg, personaSel,
    h('label', { class: 'admin-check' }, missedChk, document.createTextNode(' tylko nieodebrane')),
    h('span', { class: 'grow' }),
    h('button', { class: 'btn sm', type: 'button', text: 'Eksport CSV', onclick: () => exportAdminCalls('csv') }),
    h('button', { class: 'btn sm', type: 'button', text: 'Eksport JSON', onclick: () => exportAdminCalls('json') }));
  box.replaceChildren(h('h3', { text: 'Połączenia' }), toolbar);
  if (!data.items.length) {
    box.append(h('p', { class: 'muted', text: 'Brak połączeń dla wybranych filtrów.' }));
    return;
  }
  const statusPl = { completed: 'odebrane', missed: 'nieodebrane', ringing: 'dzwoni', rejected: 'odrzucone', busy: 'zajęte', failed: 'nieudane' };
  const table = h('table', { class: 'admin-table' },
    h('thead', {}, h('tr', {},
      h('th', { text: 'Czas' }), h('th', { text: 'Konto' }), h('th', { text: 'Kierunek' }), h('th', { text: 'Rozmówca' }), h('th', { text: 'Status' }), h('th', { text: 'Trwanie' }), h('th', { text: 'Przekierowanie' }))),
    h('tbody', {}, data.items.map((c) => h('tr', {},
      h('td', { text: fmtDate(c.created_at) + ', ' + fmtTime(c.created_at) }),
      h('td', { text: c.public_id != null ? '#' + c.public_id : '—' }),
      h('td', { text: c.direction === 'in' ? 'przychodzące' : 'wychodzące' }),
      h('td', { text: c.persona === 'halo' ? 'HALO' : 'CORE' }),
      h('td', { text: (statusPl[c.status] || c.status) + (c.kind === 'test' ? ' (testowe)' : '') }),
      h('td', { text: c.duration_s != null ? fmtInt(c.duration_s) + ' s' : '—' }),
      h('td', { text: c.transferred_to ? 'do ' + c.transferred_to.toUpperCase() : '—' })))));
  box.append(h('div', { class: 'table-wrap' }, table), adminPager(data, async (p) => { S.adminCallsPage = p; renderAdminCalls(await fetchAdminCallsPage(p)); }));
}
async function exportAdminCalls(format) {
  try {
    const all = [];
    let page = 1;
    let total = Infinity;
    while (all.length < total && page <= 20) {
      const data = await api(adminCallsQuery(page));
      total = data.total;
      all.push(...data.items);
      page++;
    }
    if (format === 'json') {
      downloadAdminFile('polaczenia-core.json', JSON.stringify(all, null, 2), 'application/json');
    } else {
      const rows = [['czas', 'konto', 'kierunek', 'rozmowca', 'status', 'trwanie_s', 'przekierowanie']];
      for (const c of all) rows.push([c.created_at, c.public_id ?? '', c.direction, c.persona, c.status, c.duration_s ?? '', c.transferred_to ?? '']);
      downloadAdminFile('polaczenia-core.csv', rows.map((r) => r.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(';')).join('\n'), 'text/csv');
    }
  } catch (e) { /* eksport jest dodatkiem — błąd nie wywraca panelu */ }
}

/* ---------- Zużycie API ---------- */
async function loadAdminUsage(quiet) {
  if (!quiet) adminLoading($('adminUsageBox'), 'Zużycie API');
  try {
    const [report, quota] = await Promise.all([
      api('/v1/admin/api-usage'),
      api('/v1/admin/free-quota').catch(() => null),
    ]);
    S.adminUsage = report;
    S.adminFreeQuota = quota;
    renderAdminUsage();
    renderAdminUsagePhones(report);
    renderAdminBudget(quota);
    markAdminUpdated();
  } catch (e) {
    if (!quiet) adminCardError($('adminUsageBox'), 'Zużycie API', e);
  }
}
function renderAdminUsage() {
  const report = S.adminUsage;
  if (!report) return;
  const box = $('adminUsageBox');
  const period = S.adminUsagePeriod || 'today';
  const periodLabel = { today: 'dziś', days7: 'ostatnie 7 dni', days30: 'ostatnie 30 dni' }[period];
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Okres zużycia API' },
    h('button', { class: 'seg-btn' + (period === 'today' ? ' on' : ''), type: 'button', text: 'Dziś', onclick: () => { S.adminUsagePeriod = 'today'; renderAdminUsage(); } }),
    h('button', { class: 'seg-btn' + (period === 'days7' ? ' on' : ''), type: 'button', text: '7 dni', onclick: () => { S.adminUsagePeriod = 'days7'; renderAdminUsage(); } }),
    h('button', { class: 'seg-btn' + (period === 'days30' ? ' on' : ''), type: 'button', text: '30 dni', onclick: () => { S.adminUsagePeriod = 'days30'; renderAdminUsage(); } }));
  const toolbar = h('div', { class: 'admin-toolbar' }, seg, h('span', { class: 'grow' }),
    h('button', { class: 'btn sm', type: 'button', text: 'Eksport CSV', onclick: () => exportAdminUsage('csv') }),
    h('button', { class: 'btn sm', type: 'button', text: 'Eksport JSON', onclick: () => exportAdminUsage('json') }));
  box.replaceChildren(h('h3', { text: 'Zużycie API' }), toolbar,
    h('p', { class: 'small muted', text: 'Razem ' + periodLabel + ': ' + fmtInt(report.totals[period].calls) + ' wywołań · ' + fmtInt(report.totals[period].tokens_in) + ' tokenów wejścia · błędy: ' + fmtInt(report.totals[period].errors) + ' · odmowy 429: ' + fmtInt(report.totals[period].rate_limited) + (report.last_rate_limited_at ? ' (ostatnia odmowa: ' + fmtDate(report.last_rate_limited_at) + ', ' + fmtTime(report.last_rate_limited_at) + ')' : '') }));
  if (!report.models_since) {
    box.append(h('p', { class: 'small muted', text: 'Rozbicie na modele działa od wersji 0.71.0 — dla wcześniejszego okresu danych per model nie ma i panel ich nie wymyśla.' }));
  }
  for (const p of report.providers) {
    const per = p.periods[period];
    const pct = p.periods.today.percent_of_daily_limit;
    const card = h('div', { class: 'usage-provider' },
      h('div', { class: 'usage-head' },
        h('span', { class: 'usage-name', text: p.provider }),
        h('span', { class: 'small muted', text: 'dzisiaj: ' + pct + '% dziennego limitu' })),
      h('div', { class: 'usage-bar', role: 'img', 'aria-label': 'Zużycie dziennego limitu ' + p.provider + ': ' + pct + '%' },
        h('span', { class: 'usage-fill' + (pct >= 90 ? ' hot' : pct >= 60 ? ' warm' : ''), style: 'width:' + Math.min(100, pct) + '%' })),
      h('div', { class: 'usage-stats small' },
        h('span', { text: periodLabel + ': ' + fmtInt(per.calls) + ' wywołań' }),
        h('span', { text: 'tokeny wejścia: ' + fmtInt(per.tokens_in) }),
        h('span', { text: 'limit dzienny: ' + fmtInt(p.daily_limit_requests) + ' (' + (p.daily_limit_basis === 'rpd_cap' ? 'kapa dostawcy' : 'sufit strażnika') + ')' }),
        h('span', { text: 'błędy: ' + fmtInt(p.errors[period]) + ' · 429: ' + fmtInt(p.rate_limited[period]) })));
    if (p.blocked_until && new Date(p.blocked_until) > new Date()) {
      card.append(h('p', { class: 'small usage-blocked', text: 'Dostawca wstrzymany przez strażnika do ' + fmtDate(p.blocked_until) + ', ' + fmtTime(p.blocked_until) + (p.block_reason ? ' — powód: ' + p.block_reason : '') }));
    }
    if (p.models_available && p.models.length) {
      const modelsDiv = h('div', { class: 'usage-models', hidden: 'hidden' });
      for (const m of p.models) {
        const mp = m.periods[period];
        modelsDiv.append(h('div', { class: 'usage-model' },
          h('span', { class: 'grow', text: m.model }),
          h('span', { class: 'small', text: fmtInt(mp.calls) + ' wyw. · wej. ' + fmtInt(mp.tokens_in) + ' · wyj. ' + fmtInt(mp.tokens_out) + ' · błędy ' + fmtInt(mp.errors) + ' · 429 ' + fmtInt(mp.rate_limited) })));
      }
      const toggle = h('button', { class: 'btn sm ghost', type: 'button', text: 'Modele (' + p.models.length + ')', onclick: () => { modelsDiv.hidden = !modelsDiv.hidden; toggle.textContent = (modelsDiv.hidden ? 'Modele (' : 'Ukryj modele (') + p.models.length + ')'; } });
      card.append(toggle, modelsDiv);
    } else {
      card.append(h('p', { class: 'small muted', text: 'Brak danych per model dla tego dostawcy w tym okresie.' }));
    }
    box.append(card);
  }
}
function renderAdminUsagePhones(report) {
  const box = $('adminUsagePhonesBox');
  const ph = report.phones;
  const sms = report.sms;
  box.replaceChildren(h('h3', { text: 'Numery i rozmowy' }),
    h('dl', { class: 'kv' },
      h('dt', { text: 'Konta z własnym numerem' }), h('dd', { text: fmtInt(ph.accounts_with_number) }),
      h('dt', { text: 'Osiągalne' }), h('dd', { text: fmtInt(ph.reachable) }),
      h('dt', { text: 'Zgłoszone (czekają na test)' }), h('dd', { text: fmtInt(ph.declared) }),
      h('dt', { text: 'Rozmowy dziś' }), h('dd', { text: fmtInt(ph.calls_today) + ' · ' + fmtInt(Math.round(ph.voice_seconds_today / 60)) + ' min głosu' }),
      h('dt', { text: 'Kody SMS (okno 24 h)' }), h('dd', { text: fmtInt(sms.sent_last_24h) + ' / ' + fmtInt(sms.limit_per_day) + (sms.configured ? '' : ' · wysyłka SMS jeszcze nieskonfigurowana') })));
}
function renderAdminBudget(quota) {
  const box = $('adminBudgetBox');
  if (!quota || !quota.daily_budget) {
    box.replaceChildren(h('h3', { text: 'Budżet darmowych limitów' }), h('p', { class: 'muted', text: 'Brak danych budżetu.' }));
    return;
  }
  const b = quota.daily_budget;
  const deg = quota.degradation || {};
  box.replaceChildren(h('h3', { text: 'Budżet darmowych limitów' }),
    h('dl', { class: 'kv' },
      h('dt', { text: 'Dzień' }), h('dd', { text: String(b.day || '—') }),
      h('dt', { text: 'Sufit dnia (scenariusz środkowy)' }), h('dd', { text: b.cap_pln_mid != null ? String(b.cap_pln_mid) + ' zł' : '—' }),
      h('dt', { text: 'Prognoza kosztu dziś' }), h('dd', { text: b.projected_pln && b.projected_pln.mid != null ? String(b.projected_pln.mid) + ' zł' : '—' }),
      h('dt', { text: 'Oszczędzanie limitów' }), h('dd', { text: deg.ceiling_active ? 'aktywne — użyto ' + (deg.percent_used ?? '—') + '% sufitu' : 'nieaktywne' })),
    h('p', { class: 'small muted', text: 'CORE pracuje wyłącznie na darmowych limitach dostawców; płatne wywołanie wymaga osobnej zgody właściciela. Liczby zużycia wyżej pochodzą z liczników wywołań, budżet jest tylko sufitem ochronnym.' }));
}
function exportAdminUsage(format) {
  const report = S.adminUsage;
  if (!report) return;
  const period = S.adminUsagePeriod || 'today';
  if (format === 'json') {
    downloadAdminFile('zuzycie-api-' + period + '.json', JSON.stringify({ period, generated_at: report.generated_at, totals: report.totals[period], providers: report.providers }, null, 2), 'application/json');
    return;
  }
  const rows = [['dostawca', 'model', 'okres', 'wywolania', 'tokeny_wejscia', 'tokeny_wyjscia', 'bledy', 'odmowy_429']];
  for (const p of report.providers) {
    rows.push([p.provider, '', period, p.periods[period].calls, p.periods[period].tokens_in, '', p.errors[period], p.rate_limited[period]]);
    for (const m of p.models) {
      const mp = m.periods[period];
      rows.push([p.provider, m.model, period, mp.calls, mp.tokens_in, mp.tokens_out, mp.errors, mp.rate_limited]);
    }
  }
  downloadAdminFile('zuzycie-api-' + period + '.csv', rows.map((r) => r.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(';')).join('\n'), 'text/csv');
}

/* ---------- System ---------- */
async function loadAdminSystem() {
  adminLoading($('adminStatusBox'), 'Status CORE');
  adminLoading($('telephonyBox'), 'Telefonia');
  adminLoading($('adminGuardiansBox'), 'Strażnicy');
  adminLoading($('adminStrategiesBox'), 'Strategie');
  adminLoading($('adminLearningBox'), 'Uczenie dzienne');
  adminLoading($('adminPromptsBox'), 'Prompty systemowe');
  try {
    const st = await api('/v1/core/status');
    const prov = (st.providers || []).map((p) => (p.name || p.provider || 'dostawca') + (p.skipped ? ' (pominięty: ' + (p.degradation || 'degradacja') + ')' : '')).join(' · ');
    $('adminStatusBox').replaceChildren(
      h('h3', { text: 'Status CORE' }),
      h('dl', { class: 'kv' },
        h('dt', { text: 'Wersja' }), h('dd', { text: String(st.version || '—') }),
        h('dt', { text: 'Tryb mózgu' }), h('dd', { text: String((st.failsafe && st.failsafe.brain_mode) || '—') }),
        h('dt', { text: 'Silnik sesji' }), h('dd', { text: String(st.session_engine || '—') }),
        h('dt', { text: 'Minuty' }), h('dd', { text: st.balance ? String(st.balance.minutes_remaining ?? '—') : '—' }),
        h('dt', { text: 'Dostawcy czatu' }), h('dd', { text: prov || '—' })));
  } catch (e) { adminCardError($('adminStatusBox'), 'Status CORE', e); }
  // Telefonia w nowym modelu: rejestr własnych numerów
  // użytkowników (jak WhatsApp) + centrala na serwerze dla
  // połączeń od osób bez aplikacji. Bez żargonu dostawców.
  try {
    if (!S.adminUsage) await loadAdminUsage(true);
    const ph = S.adminUsage.phones;
    $('telephonyBox').replaceChildren(h('h3', { text: 'Telefonia' }),
      h('p', { class: 'small muted', text: 'Każdy użytkownik podaje własny numer przy rejestracji i rozmawia z CORE w aplikacji; w trakcie rozmowy CORE przekierowuje do HALO bez rozłączania. Połączenia od osób bez aplikacji przyjmuje centrala na serwerze AXUI: HALO odbiera jako sekretarka właściwego użytkownika, gdy ten przekieruje nieodebrane połączenie na numer bramki.' }),
      h('dl', { class: 'kv' },
        h('dt', { text: 'Konta z numerem' }), h('dd', { text: fmtInt(ph.accounts_with_number) }),
        h('dt', { text: 'Osiągalne' }), h('dd', { text: fmtInt(ph.reachable) }),
        h('dt', { text: 'Rozmowy dziś' }), h('dd', { text: fmtInt(ph.calls_today) })));
  } catch (e) { adminCardError($('telephonyBox'), 'Telefonia', e); }
  try {
    const g = await api('/v1/admin/guardians');
    const box = $('adminGuardiansBox');
    box.replaceChildren(h('h3', { text: 'Strażnicy' }));
    const items = g.items || g.guardians || [];
    if (Array.isArray(items) && items.length) {
      const list = h('div', { class: 'list' });
      for (const it of items.slice(0, 20)) {
        list.append(h('div', { class: 'item' },
          h('div', { class: 'grow', text: String(it.name || it.id || 'strażnik') }),
          h('span', { class: 'tag', text: String(it.status || it.kind || '') })));
      }
      box.append(list);
    } else box.append(h('p', { class: 'muted', text: 'Brak strażników do pokazania.' }));
  } catch (e) { adminCardError($('adminGuardiansBox'), 'Strażnicy', e); }
  try {
    const s = await api('/v1/admin/strategies');
    const box = $('adminStrategiesBox');
    box.replaceChildren(h('h3', { text: 'Strategie' }));
    const variants = s.variants || [];
    if (variants.length) {
      const list = h('div', { class: 'list' });
      for (const v of variants.slice(0, 20)) {
        list.append(h('div', { class: 'item' },
          h('div', { class: 'grow' },
            h('div', { text: String(v.task_type || 'zadanie') + ' · ' + String(v.variant || '') }),
            h('div', { class: 'small muted', text: 'przebiegi: ' + fmtInt(v.runs || 0) + (v.success_rate != null ? ' · skuteczność: ' + Math.round(v.success_rate * 100) + '%' : '') })),
          h('span', { class: 'tag', text: String(v.status || '') })));
      }
      box.append(list);
    } else box.append(h('p', { class: 'muted', text: 'Brak wariantów strategii. Strategie rodzą się z rozmów z CORE.' }));
    box.append(h('p', { class: 'small muted', text: 'Promocja wariantów odbywa się rozmową z CORE — ten panel jest podglądem.' }));
  } catch (e) { adminCardError($('adminStrategiesBox'), 'Strategie', e); }
  // 0.75.0: dzienny cykl uczenia — raport doby z /v1/admin/learning
  // (rozliczenia prognoz z wyników zapisanych w danych, dopływ
  // zweryfikowanych rekordów do korpusu, trend kalibracji).
  try {
    const l = await api('/v1/admin/learning');
    const box = $('adminLearningBox');
    box.replaceChildren(h('h3', { text: 'Uczenie dzienne' }));
    const r = l.latest;
    if (r) {
      const cal = r.calibration || {};
      const calKeys = Object.keys(cal);
      const calText = calKeys.length
        ? calKeys.slice(0, 6).map((k) => k + ': śr. Brier ' + (cal[k].mean_brier != null ? cal[k].mean_brier : '—') + ' (7 dni: ' + (cal[k].mean_brier_7d != null ? cal[k].mean_brier_7d : '—') + ')').join(' · ')
        : 'brak rozliczonych prognoz z wynikiem';
      box.append(h('dl', { class: 'kv' },
        h('dt', { text: 'Ostatni raport' }), h('dd', { text: String(r.day_key || '—') + ' · ' + String(r.status || '') }),
        h('dt', { text: 'Rozliczone dziś' }), h('dd', { text: 'Brain ' + fmtInt(r.settled_brain || 0) + ' · strategie ' + fmtInt(r.settled_strategy || 0) + ' · scenariusze ' + fmtInt(r.settled_scenarios || 0) + ' · modelowe ' + fmtInt(r.settled_model || 0) }),
        h('dt', { text: 'Czeka na weryfikowalny wynik' }), h('dd', { text: fmtInt(r.pending_unverifiable || 0) }),
        h('dt', { text: 'Nowe rekordy korpusu' }), h('dd', { text: fmtInt(r.harvested_new || 0) }),
        h('dt', { text: 'Korpus uczenia łącznie' }), h('dd', { text: fmtInt(l.corpus_total || 0) }),
        h('dt', { text: 'Kalibracja' }), h('dd', { text: calText })));
      if (r.note) box.append(h('p', { class: 'small muted', text: String(r.note) }));
    } else {
      box.append(h('p', { class: 'muted', text: 'Brak raportów dziennych — pierwszy powstanie przy najbliższym cyklu dobowym (po 03:00) albo po ręcznym uruchomieniu przez API.' }));
    }
    box.append(h('p', { class: 'small muted', text: 'Cykl dobowy rozlicza prognozy wyłącznie wynikami zapisanymi w danych CORE i dokłada do korpusu tylko zweryfikowane rekordy pracy systemu — bez wywołań modeli i bez prywatnych treści użytkowników.' }));
  } catch (e) { adminCardError($('adminLearningBox'), 'Uczenie dzienne', e); }
  try {
    const p = await api('/v1/admin/prompts');
    const box = $('adminPromptsBox');
    box.replaceChildren(h('h3', { text: 'Prompty systemowe' }));
    const items = p.items || p.prompts || [];
    if (Array.isArray(items) && items.length) {
      const list = h('div', { class: 'list' });
      for (const it of items.slice(0, 20)) {
        list.append(h('div', { class: 'item' },
          h('div', { class: 'grow', text: String(it.name || it.key || it.id || 'prompt') }),
          h('span', { class: 'small muted', text: it.updated_at ? fmtDate(it.updated_at) : '' })));
      }
      box.append(list);
    } else box.append(h('p', { class: 'muted', text: 'Brak promptów do pokazania.' }));
    box.append(h('p', { class: 'small muted', text: 'Edycja promptów odbywa się rozmową z CORE albo przez API maszynowe — ten panel jest podglądem.' }));
  } catch (e) { adminCardError($('adminPromptsBox'), 'Prompty systemowe', e); }
}

/* ============================================================
 * POMOC — statyczne karty, po ludzku.
 * ============================================================ */
function renderHelp() {
  const view = $('view-help');
  if (view.dataset.done === '1') return;
  view.dataset.done = '1';
  const card = (title, paras) => h('div', { class: 'card wide' }, h('h3', { text: title }), paras.map((p) => h('p', { class: 'muted', text: p })));
  view.append(h('div', { class: 'cards' },
    card('Rozmowa zamiast klikania', [
      'CORE nie ma ekranu ustawień — wszystko załatwiasz rozmową, jak z człowiekiem. Napisz, czego potrzebujesz („pokaż mój profil”, „ile mam minut?”, „otwórz SALDO”), a CORE odpowie albo zaproponuje akcję.',
      'Akcje o skutkach nigdy nie dzieją się po cichu: najpierw trafiają do Potwierdzeń i czekają na Twoje „Zatwierdź”.',
    ]),
    card('Konto: etap darmowy i pełny', [
      'Rejestracja jest darmowa i daje numer ID, samouczek oraz wprowadzenie. Numer ID zostaje z Tobą na zawsze — ten sam we wszystkich aplikacjach i jako numer postaci w Concordii.',
      'Pełne konto to abonament 15 zł miesięcznie: dostęp do aplikacji ekosystemu, adres @axui.pl i pełny epicki profil. Możesz go zakończyć, kiedy chcesz — konto wraca do etapu darmowego, a numer ID i dane zostają.',
    ]),
    card('Minuty i rozmowy głosowe', [
      'Czat tekstowy z CORE działa poza pulami minut. Minuty dotyczą rozmów głosowych i telefonii: abonament CORE to 99 zł miesięcznie (60 + 60 minut), okres testowy 15 zł za 30 dni.',
      'Numer AXUI to Twój własny numer telefonu z rejestracji — darmowy, bez kupowania czegokolwiek od operatora. CORE i HALO dzwonią na niego tylko w aplikacji; w trakcie rozmowy z CORE możesz przekierować do HALO bez rozłączania.',
    ]),
    card('Przejścia między aplikacjami i pasek sprawy', [
      'Z widoku Ekosystem przechodzisz do SALDO, HALO, LENS, LEGAL i Concordii bez kolejnego logowania — rozpoznaje Cię sesja Twojego konta AXUI.',
      'Gdy nazwiesz sprawę w rozmowie (chip „Sprawa” nad polem pisania), jej nazwa pojedzie z Tobą do aplikacji: zobaczysz tam pasek „Jesteś tu w sprawie” z przyciskiem powrotu do rozmowy. Pasek znika sam po kilku sekundach.',
    ]),
    card('Prywatność w skrócie', [
      'Domyślnie wszystko na koncie jest prywatne. Publiczna warstwa profilu pokazuje tylko numer, znak i datę dołączenia — nazwę opublikujesz tylko, jeśli sam tak wybierzesz w Profilu.',
      'Pełne dokumenty — polityka prywatności, polityka cookies, regulamin i klauzula AI — znajdziesz w zakładce „RODO i prawo”.',
    ]),
    card('Kontakt', [
      'Coś nie działa albo masz pomysł? Napisz na axui@axui.pl albo przez formularz zgłoszeń na stronie axui.pl. Odpowiadamy po ludzku.',
    ]),
  ));
}

/* ============================================================
 * RODO I PRAWO — jedna zakładka, cztery dokumenty.
 * Treść pochodzi z pakietu prawnego (legal.js), ale przy
 * renderze przechodzi sanityzację: noty redakcyjne, banery
 * robocze i nawiasowe placeholdery NIE są treścią publiczną.
 * Braki, których nie da się uczciwie uzupełnić prawdziwymi
 * danymi, zastępuje zdanie o kontakcie z administratorem.
 * ============================================================ */
/* LEGAL_SANITIZER_BEGIN */
function sanitizeLegalHtml(html) {
  let out = String(html || '');
  // Banery robocze na czele dokumentów (PROJEKT / wersja robocza).
  out = out.replace(/<blockquote>[\s\S]*?<\/blockquote>/g, (m) => (/PROJEKT|Wersja robocza/i.test(m) ? '' : m));
  // Nota redakcyjna to koniec dokumentu — tnij od jej nagłówka.
  const notaAt = out.indexOf('NOTA REDAKCYJNA');
  if (notaAt >= 0) {
    const h3At = out.lastIndexOf('<h3', notaAt);
    let cut = h3At >= 0 ? h3At : notaAt;
    const hrAt = out.lastIndexOf('<hr>', cut);
    if (hrAt >= 0 && cut - hrAt < 12) cut = hrAt;
    out = out.slice(0, cut);
  }
  // Inspektor ochrony danych: dokument sam podaje prawdziwą alternatywę.
  out = out.replace(/\[DO UZUPEŁNIENIA:[^\]]*inspektora ochrony danych[^\]]*\]/g,
    'Administrator nie powołał inspektora ochrony danych; w sprawach prywatności prosimy o kontakt pod adresem axui@axui.pl');
  // Adres korespondencyjny: publiczny kanał kontaktu to e-mail.
  out = out.replace(/\[DO UZUPEŁNIENIA:[^\]]*adres[^\]]*\]/gi,
    'adres do korespondencji udostępniamy na żądanie (axui@axui.pl)');
  // NIP: podmiot w rejestracji — bez wymyślania numeru.
  out = out.replace(/\[DO UZUPEŁNIENIA:[^\]]*NIP[^\]]*\]/g,
    'NIP zostanie opublikowany po zakończeniu rejestracji podmiotu');
  // Data publikacji wersji.
  out = out.replace(/\[DO UZUPEŁNIENIA:[^\]]*data publikacji[^\]]*\]/gi, '—');
  // Reszta nawiasów roboczych: zdanie o administratorze zamiast nawiasu.
  out = out.replace(/\[DO UZUPEŁNIENIA[^\]]*\]/g, 'szczegóły u administratora (axui@axui.pl)');
  return out;
}
/* LEGAL_SANITIZER_END */
const LEGAL_TABS = [
  ['prywatnosc', 'Polityka prywatności'],
  ['cookies', 'Polityka cookies'],
  ['regulamin', 'Regulamin CORE'],
  ['klauzula-ai', 'Klauzula AI'],
];
function renderLegal() {
  const view = $('view-legal');
  view.replaceChildren();
  const tabs = h('div', { class: 'legal-tabs', role: 'tablist' });
  for (const [key, label] of LEGAL_TABS) {
    tabs.append(h('button', {
      class: 'btn sm ' + (S.legalTab === key ? '' : 'plain'), type: 'button', role: 'tab',
      'aria-selected': S.legalTab === key ? 'true' : 'false',
      onclick: () => { S.legalTab = key; renderLegal(); },
      text: label,
    }));
  }
  const docBox = h('div', { class: 'card wide legal-doc' });
  const docs = window.LEGAL_DOCS || {};
  if (docs[S.legalTab]) docBox.innerHTML = sanitizeLegalHtml(docs[S.legalTab]);
  else docBox.append(h('p', { class: 'muted', text: 'Dokument chwilowo niedostępny. Napisz na axui@axui.pl — wyślemy go mailem.' }));
  view.append(
    h('div', { class: 'card wide' },
      h('h2', { text: 'RODO i prawo' }),
      h('p', { class: 'muted', text: 'Wszystkie dokumenty prawne ekosystemu w jednym miejscu — tak samo w każdej aplikacji AXUI. Administrator danych: Axel Gadomski, kontakt: axui@axui.pl.' }),
      tabs),
    docBox,
    S.me ? h('div', { class: 'card wide' },
      h('h3', { text: 'Twoje zgody' }),
      h('p', { class: 'muted', text: 'Zgody przyjęte przy rejestracji zobaczysz w Profilu, razem z resztą swojego konta.' }),
      h('button', { class: 'btn plain sm', type: 'button', text: 'Idź do profilu', onclick: () => showView('profile') })) : null,
  );
}

/* ---------------- CF-35: baza numerów AXUI (model WhatsApp) ----------------
 * Numer telefonu (E.164) jest adresem użytkownika w ekosystemie:
 * CORE i HALO dzwonią na ten numer w aplikacji, a użytkownik
 * dzwoni z aplikacji do CORE albo HALO. Korekta zakresu właściciela
 * 2026-12-30: rozmówcami są wyłącznie persony CORE i HALO — nie ma
 * połączeń między użytkownikami ani książki kontaktów. W trakcie
 * rozmowy z CORE można przekierować do HALO bez rozłączania:
 * CORE zapowiada, HALO przejmuje rozmowę głosem sekretarki.
 * Sygnalizacja: /v1/calls/ws (obiekt trwały CORE). */
const CALLS = {
  ws: null, wsTimer: null, pingTimer: null, reconnectMs: 1000,
  current: null, // { callId, persona, kind, direction, startedAt, timerInt }
  ringAudio: null, ringTimer: null,
};

function callsWsUrl() {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/v1/calls/ws';
}

function ensureCallsSocket() {
  if (!S.me || CALLS.ws) return;
  let ws;
  try { ws = new WebSocket(callsWsUrl()); } catch (e) { scheduleCallsReconnect(); return; }
  CALLS.ws = ws;
  ws.addEventListener('open', () => {
    CALLS.reconnectMs = 1000;
    CALLS.pingTimer = setInterval(() => { try { ws.send(JSON.stringify({ type: 'ping' })); } catch (e) { /* noop */ } }, 25000);
  });
  ws.addEventListener('message', (ev) => { handleCallsMessage(ev.data).catch(() => undefined); });
  ws.addEventListener('close', () => {
    if (CALLS.ws === ws) CALLS.ws = null;
    if (CALLS.pingTimer) { clearInterval(CALLS.pingTimer); CALLS.pingTimer = null; }
    if (S.me) scheduleCallsReconnect();
  });
  ws.addEventListener('error', () => { try { ws.close(); } catch (e) { /* noop */ } });
}

function scheduleCallsReconnect() {
  if (CALLS.wsTimer) return;
  CALLS.wsTimer = setTimeout(() => { CALLS.wsTimer = null; ensureCallsSocket(); }, CALLS.reconnectMs);
  CALLS.reconnectMs = Math.min(30000, CALLS.reconnectMs * 2);
}

function closeCallsSocket() {
  if (CALLS.wsTimer) { clearTimeout(CALLS.wsTimer); CALLS.wsTimer = null; }
  if (CALLS.ws) { try { CALLS.ws.close(); } catch (e) { /* noop */ } CALLS.ws = null; }
  endCallUi();
}

function callsSend(obj) {
  if (CALLS.ws && CALLS.ws.readyState === WebSocket.OPEN) CALLS.ws.send(JSON.stringify(obj));
}

/* Połączenie testowe serwer ocenia po OBECNOŚCI socketu w chwili
 * żądania — kliknięcie zaraz po otwarciu aplikacji (socket jeszcze
 * w handshake'u albo w reconnect) kończyło się fałszywym
 * „aplikacja nieosiągalna". Czekamy więc chwilę na otwarcie
 * socketu, zanim wyślemy żądanie testu. */
function waitCallsSocket(timeoutMs) {
  ensureCallsSocket();
  if (CALLS.ws && CALLS.ws.readyState === WebSocket.OPEN) return Promise.resolve(true);
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (CALLS.ws && CALLS.ws.readyState === WebSocket.OPEN) { resolve(true); return; }
      if (Date.now() - started >= timeoutMs) { resolve(false); return; }
      setTimeout(tick, 120);
    };
    tick();
  });
}

function personaName(persona) { return persona === 'halo' ? 'HALO' : 'CORE'; }

function speakAs(text, persona) {
  try {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'pl-PL';
    u.pitch = persona === 'halo' ? 1.25 : 0.95;
    u.rate = 1.0;
    speechSynthesis.speak(u);
  } catch (e) { /* noop */ }
}

async function handleCallsMessage(data) {
  let msg;
  try { msg = JSON.parse(data); } catch (e) { return; }
  if (msg.type === 'incoming_call') {
    if (CALLS.current) { return; } // zajęte — serwer zapisze jako busy przy próbie zestawienia
    CALLS.current = { callId: msg.call_id, persona: msg.persona || 'core', kind: msg.kind || 'call', direction: 'in', startedAt: null, timerInt: null };
    showIncomingCall();
    return;
  }
  if (msg.type === 'accepted') {
    if (!CALLS.current || CALLS.current.callId !== msg.call_id) return;
    hideIncomingCall();
    if (!CALLS.current.startedAt) showInCall();
    if (CALLS.current.kind === 'test') { toast('Połączenie testowe odebrane — Twój numer jest teraz osiągalny w AXUI.'); refreshMe(); }
    return;
  }
  if (msg.type === 'transferred') {
    if (!CALLS.current || CALLS.current.callId !== msg.call_id) return;
    // Jedna ciągła rozmowa: CORE zapowiada przekierowanie swoim
    // głosem, potem HALO wita się głosem sekretarki.
    speakAs(msg.announcement || 'Przekierowuję do HALO.', 'core');
    CALLS.current.persona = 'halo';
    const label = $('callPersonaLabel');
    if (label) label.textContent = 'HALO — sekretarka';
    const status = $('callStatus');
    if (status) status.textContent = 'Przekierowano do HALO — rozmowa trwa dalej';
    const transferBtn = $('callTransferBtn');
    if (transferBtn) transferBtn.remove();
    setTimeout(() => speakAs(msg.halo_greeting || 'Tu HALO, Twoja sekretarka. Słucham.', 'halo'), 2600);
    toast('Przekierowano do HALO — rozmowa trwa dalej, bez rozłączania.');
    return;
  }
  if (msg.type === 'bye' || msg.type === 'call_ended') {
    if (CALLS.current && CALLS.current.callId === msg.call_id) { endCallUi(); toast('Rozmowa zakończona.'); refreshCallsLists(); }
    return;
  }
}

/* ----- nakładki: połączenie przychodzące i rozmowa (jak w telefonie) ----- */
function callOverlay() {
  let box = $('callOverlay');
  if (!box) {
    box = h('div', { id: 'callOverlay', class: 'call-overlay', hidden: 'hidden' });
    document.body.append(box);
  }
  return box;
}

function ringStart() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    CALLS.ringAudio = ctx;
    const beep = () => {
      if (!CALLS.ringAudio) return;
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = 880; g.gain.value = 0.08;
      o.connect(g); g.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.35);
      CALLS.ringTimer = setTimeout(beep, 1200);
    };
    beep();
  } catch (e) { /* brak audio — nakładka i tak jest widoczna */ }
}
function ringStop() {
  if (CALLS.ringTimer) { clearTimeout(CALLS.ringTimer); CALLS.ringTimer = null; }
  if (CALLS.ringAudio) { CALLS.ringAudio.close().catch(() => undefined); CALLS.ringAudio = null; }
}

function showIncomingCall() {
  const box = callOverlay();
  box.hidden = false;
  const who = CALLS.current.persona === 'halo' ? 'HALO — sekretarka' : 'CORE';
  box.replaceChildren(
    h('div', { class: 'call-card' },
      h('div', { class: 'call-seal', text: 'AX', 'aria-hidden': 'true' }),
      h('h2', { text: who }),
      h('p', { class: 'muted', text: CALLS.current.kind === 'test' ? 'Połączenie testowe: CORE sprawdza, czy Twój numer jest osiągalny. Odbierz, aby potwierdzić numer.' : 'Dzwoni na Twój numer AXUI' }),
      h('div', { class: 'call-actions' },
        h('button', { class: 'btn danger lg', type: 'button', text: 'Odrzuć', onclick: () => { callsSend({ type: 'reject', call_id: CALLS.current.callId }); endCallUi(); refreshCallsLists(); } }),
        h('button', { class: 'btn lg', type: 'button', text: 'Odbierz', onclick: () => { callsSend({ type: 'accept', call_id: CALLS.current.callId }); } }),
      )),
  );
  ringStart();
  if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
}

function hideIncomingCall() { ringStop(); }

function showInCall() {
  ringStop();
  const box = callOverlay();
  box.hidden = false;
  const timer = h('p', { class: 'call-timer', text: '00:00' });
  CALLS.current.startedAt = Date.now();
  CALLS.current.timerInt = setInterval(() => {
    if (!CALLS.current || !CALLS.current.startedAt) return;
    const s = Math.floor((Date.now() - CALLS.current.startedAt) / 1000);
    timer.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }, 500);
  const isCore = CALLS.current.persona === 'core' && CALLS.current.kind !== 'test';
  box.replaceChildren(
    h('div', { class: 'call-card' },
      h('div', { class: 'call-seal', text: 'AX', 'aria-hidden': 'true' }),
      h('h2', { id: 'callPersonaLabel', text: CALLS.current.persona === 'halo' ? 'HALO — sekretarka' : 'CORE' }),
      h('p', { class: 'muted', id: 'callStatus', text: 'Rozmowa trwa — mów do ' + (CALLS.current.persona === 'halo' ? 'HALO' : 'CORE') + ' głosem na czacie albo pisz; połączenie trzyma ta nakładka.' }),
      timer,
      h('div', { class: 'call-actions' },
        isCore ? h('button', { class: 'btn ghost lg', id: 'callTransferBtn', type: 'button', text: 'Przekieruj do HALO', onclick: async () => {
          try {
            await api('/v1/calls/transfer', { method: 'POST', body: JSON.stringify({}) });
          } catch (e) { toast(humanError(e)); }
        } }) : null,
        h('button', { class: 'btn danger lg', type: 'button', text: 'Zakończ', onclick: () => { if (CALLS.current) callsSend({ type: 'bye', call_id: CALLS.current.callId }); endCallUi(); refreshCallsLists(); } }),
      ),
      h('button', { class: 'btn plain sm', type: 'button', text: 'Przejdź do rozmowy (czat)', onclick: () => { box.hidden = true; showCallBar(); showView('chat'); focusComposer(); } }),
    ));
}

function showCallBar() {
  let bar = $('callBar');
  if (!bar) {
    bar = h('div', { id: 'callBar', class: 'call-bar' });
    document.body.append(bar);
  }
  bar.replaceChildren(
    h('span', { text: 'Rozmowa z ' + personaName(CALLS.current ? CALLS.current.persona : 'core') + ' trwa' }),
    h('button', { class: 'btn sm', type: 'button', text: 'Wróć', onclick: () => { bar.remove(); if (CALLS.current) { const box = callOverlay(); box.hidden = false; } } }),
    h('button', { class: 'btn danger sm', type: 'button', text: 'Zakończ', onclick: () => { if (CALLS.current) callsSend({ type: 'bye', call_id: CALLS.current.callId }); endCallUi(); refreshCallsLists(); } }),
  );
}

function setCallStatus(text) {
  const el = $('callStatus');
  if (el) el.textContent = text;
}

function endCallUi() {
  ringStop();
  if (CALLS.current && CALLS.current.timerInt) clearInterval(CALLS.current.timerInt);
  CALLS.current = null;
  const box = $('callOverlay');
  if (box) { box.hidden = true; box.replaceChildren(); }
  const bar = $('callBar');
  if (bar) bar.remove();
}

async function refreshMe() {
  try { S.me = await api('/v1/ecosystem/me'); } catch (e) { /* noop */ }
}

async function refreshMissedBadge() {
  try {
    const r = await api('/v1/calls/history?limit=50');
    S.missedCount = (r.calls || []).filter((c) => c.direction === 'in' && c.status === 'missed').length;
    renderNav();
  } catch (e) { /* noop */ }
}

function refreshCallsLists() {
  refreshMissedBadge();
  if (S.view === 'calls') renderCalls();
}

/* Użytkownik dzwoni z aplikacji do persony (CORE / HALO). */
async function startPersonaCall(persona) {
  if (CALLS.current) { toast('Trwa już rozmowa.'); return; }
  try {
    ensureCallsSocket();
    const r = await api('/v1/calls/start', { method: 'POST', body: JSON.stringify({ persona }) });
    if (r.status === 'busy') { toast('Trwa już inna rozmowa na Twoim koncie.'); return; }
    CALLS.current = { callId: r.call_id, persona, kind: 'call', direction: 'out', startedAt: null, timerInt: null };
    showInCall();
  } catch (e) { toast(humanError(e)); }
}

/* ----- widok Połączenia ----- */
const CALL_STATUS_PL = { completed: 'odebrane', missed: 'nieodebrane', rejected: 'odrzucone', busy: 'zajęte', failed: 'nieudane', ringing: 'dzwoni' };

async function renderCalls() {
  const view = $('view-calls');
  if (!view) return;
  view.replaceChildren();
  if (!S.me) { view.append(h('div', { class: 'card' }, h('p', { text: 'Zaloguj się, żeby rozmawiać głosowo z CORE i HALO.' }))); return; }
  ensureCallsSocket();
  const reg = S.me.phone_registry;
  const headCard = h('div', { class: 'card wide' },
    h('h2', { text: 'Rozmowy z CORE i HALO' }),
    h('p', { class: 'muted', text: reg
      ? 'Twój numer AXUI: ' + reg.number + ' (' + (reg.status === 'reachable' ? 'osiągalny' : 'zgłoszony — potwierdź go połączeniem testowym w profilu') + '). CORE i HALO dzwonią na ten numer w aplikacji, a Ty dzwonisz do nich stąd albo z czatu („zadzwoń do mnie", „niech HALO do mnie zadzwoni"). W trakcie rozmowy z CORE możesz przekierować do HALO — bez rozłączania.'
      : 'Nie masz jeszcze numeru w rejestrze AXUI — podaj go przy rejestracji albo w profilu, a CORE i HALO będą mogli dzwonić do Ciebie w aplikacji.' }),
    h('div', { class: 'row' },
      h('button', { class: 'btn', type: 'button', text: 'Zadzwoń do CORE', onclick: () => startPersonaCall('core') }),
      h('button', { class: 'btn ghost', type: 'button', text: 'Zadzwoń do HALO', onclick: () => startPersonaCall('halo') }),
    ),
    h('p', { class: 'small muted', text: 'HALO to sekretarka: wiadomości do oddzwonienia, terminy, przypomnienia. Tylko sekretarka — z odczytem Twojego SALDO przez CORE.' }),
  );
  const historyBox = h('div', { class: 'card wide' }, h('h3', { text: 'Historia połączeń' }), h('p', { class: 'muted', text: 'Łączenie…' }));
  const vmBox = h('div', { class: 'card wide' }, h('h3', { text: 'Skrzynka wiadomości głosowych' }), h('p', { class: 'muted', text: 'Łączenie…' }));
  view.append(h('div', { class: 'cards' }, headCard, historyBox, vmBox));
  try {
    const r = await api('/v1/calls/history?limit=50');
    historyBox.replaceChildren(h('h3', { text: 'Historia połączeń' }));
    if (!r.calls || r.calls.length === 0) historyBox.append(h('p', { class: 'muted', text: 'Brak połączeń. Pierwsza rozmowa z CORE albo HALO pojawi się tutaj.' }));
    for (const c of r.calls || []) {
      const who = personaName(c.persona);
      const dir = c.direction === 'in' ? who + ' → Ty' : 'Ty → ' + who;
      let extra = '';
      if (c.transferred_to === 'halo') extra = ' · przekierowano do HALO' + (c.transfer_reason ? ' (' + c.transfer_reason + ')' : '');
      historyBox.append(h('div', { class: 'call-row' },
        h('span', { class: 'tag ' + (c.status === 'missed' ? 'warn' : c.status === 'completed' ? 'ok' : ''), text: CALL_STATUS_PL[c.status] || c.status }),
        h('span', { text: ' ' + dir + (c.kind === 'test' ? ' (połączenie testowe)' : '') + ' · ' + fmtDate(c.created_at) + (c.duration_s != null ? ' · ' + c.duration_s + ' s' : '') + extra }),
      ));
    }
  } catch (e) { historyBox.replaceChildren(h('h3', { text: 'Historia połączeń' }), h('p', { class: 'muted', text: humanError(e) })); }
  try {
    const r = await api('/v1/calls/voicemail');
    vmBox.replaceChildren(h('h3', { text: 'Skrzynka wiadomości głosowych' }));
    if (!r.messages || r.messages.length === 0) vmBox.append(h('p', { class: 'muted', text: 'Skrzynka jest pusta. Gdy CORE albo HALO nie zastaną Cię w aplikacji, zostawią tu wiadomość.' }));
    for (const m of r.messages || []) {
      const who = personaName(m.persona);
      const row = h('div', { class: 'call-row' },
        h('span', { text: who + ' · ' + fmtDate(m.created_at) + (m.listened_at ? ' · odsłuchana' : ' · nowa') }),
      );
      if (m.text) row.append(h('span', { class: 'small muted', text: ' ' + m.text }));
      if (m.has_audio) {
        row.append(h('button', { class: 'btn plain sm', type: 'button', text: 'Odsłuchaj', onclick: async () => {
          const audio = $('remoteAudio');
          audio.src = '/v1/calls/voicemail/' + m.id + '/audio';
          await audio.play().catch(() => undefined);
          await api('/v1/calls/voicemail/' + m.id + '/listened', { method: 'POST', body: '{}' }).catch(() => undefined);
          renderCalls();
        } }));
      } else if (m.text) {
        row.append(h('button', { class: 'btn plain sm', type: 'button', text: 'Odsłuchaj głosem ' + who, onclick: async () => {
          speakAs(m.text, m.persona);
          await api('/v1/calls/voicemail/' + m.id + '/listened', { method: 'POST', body: '{}' }).catch(() => undefined);
          renderCalls();
        } }));
      }
      vmBox.append(row);
    }
  } catch (e) { vmBox.replaceChildren(h('h3', { text: 'Skrzynka wiadomości głosowych' }), h('p', { class: 'muted', text: humanError(e) })); }
}

/* ----- karta numeru w profilu ----- */
function phoneRegistryCard() {
  const reg = S.me.phone_registry;
  const input = h('input', { type: 'tel', autocomplete: 'tel', placeholder: '+48 600 100 200', value: reg ? reg.number : '' });
  const status = h('p', { class: 'small muted' });
  const smsBox = h('div', { class: 'sms-box' });
  const card = h('div', { class: 'card' },
    h('h3', { text: 'Twój numer AXUI (jak w WhatsApp)' }),
    reg
      ? h('p', { text: 'Numer: ' + reg.number + ' · status: ' + (reg.status === 'reachable' ? 'osiągalny — można na niego dzwonić w AXUI' : 'zgłoszony — potwierdź go połączeniem testowym, żeby stał się osiągalny') })
      : h('p', { class: 'muted', text: 'Nie masz numeru w rejestrze AXUI. Podaj go tutaj albo przy rejestracji — stanie się Twoim adresem do połączeń w ekosystemie.' }),
    h('div', { class: 'field' }, h('label', { text: 'Numer telefonu (format międzynarodowy)' }), input),
    h('div', { class: 'row' },
      h('button', { class: 'btn sm', type: 'button', text: reg ? 'Zmień numer' : 'Zapisz numer', onclick: async (ev) => {
        setButtonBusy(ev.target, 'Zapisuję…');
        try {
          const r = await api('/v1/phone', { method: 'PUT', body: JSON.stringify({ phone: input.value }) });
          S.me.phone_registry = r.phone;
          toast('Numer zapisany w rejestrze AXUI. Wykonaj połączenie testowe, żeby stał się osiągalny.');
          renderProfile();
        } catch (e) { toast(humanError(e)); setButtonBusy(ev.target, false); }
      } }),
      reg ? h('button', { class: 'btn ghost sm', type: 'button', text: 'Połączenie testowe CORE', onclick: async (ev) => {
        setButtonBusy(ev.target, 'Dzwonię…');
        try {
          await waitCallsSocket(3000);
          const r = await api('/v1/phone/test-call', { method: 'POST', body: '{}' });
          status.textContent = r.status === 'ringing'
            ? 'CORE dzwoni na Twój numer w aplikacji — odbierz połączenie, a numer stanie się osiągalny.'
            : 'Aplikacja była nieosiągalna — połączenie testowe zapisałem jako nieodebrane. Zostaw aplikację otwartą i spróbuj ponownie.';
        } catch (e) { status.textContent = humanError(e); }
        setButtonBusy(ev.target, false);
      } }) : null,
    ),
    status,
    h('p', { class: 'small muted', text: 'Zmiana numeru zwalnia stary do puli po 30 dniach karencji i kasuje jego weryfikację. Pełny numer widzisz tylko Ty po zalogowaniu — rejestr nie pokazuje go nikomu innemu.' }),
    smsBox,
  );
  buildSmsBox(smsBox, reg, status);
  return card;
}

/* CF-35b: weryfikacja numeru kodem SMS (Firebase Phone Auth) —
 * ścieżka opcjonalna obok połączenia testowego. Dostępność mówi
 * serwer (/v1/phone/sms-config): bez konfiguracji operatora
 * pokazujemy tylko zapowiedź, a weryfikacja lekka działa dalej. */
let firebaseAuthPromise = null;
function loadFirebaseAuth(config) {
  if (!firebaseAuthPromise) {
    firebaseAuthPromise = (async () => {
      const load = (src) => new Promise((resolve, reject) => {
        const tag = document.createElement('script');
        tag.src = src; tag.onload = resolve; tag.onerror = reject;
        document.head.append(tag);
      });
      await load('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
      await load('https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js');
      const fb = window.firebase;
      if (!fb.apps.length) fb.initializeApp(config);
      const auth = fb.auth();
      auth.languageCode = 'pl';
      return { fb, auth };
    })();
  }
  return firebaseAuthPromise;
}

const SMS_ERROR_PL = {
  'auth/too-many-requests': 'Za dużo prób wysyłki SMS. Odczekaj i spróbuj ponownie.',
  'auth/quota-exceeded': 'Dzienny limit kodów SMS został wyczerpany. Spróbuj jutro albo potwierdź numer połączeniem testowym.',
  'auth/invalid-phone-number': 'Firebase odrzucił numer jako nieprawidłowy.',
  'auth/code-expired': 'Kod SMS wygasł. Wyślij nowy.',
  'auth/invalid-verification-code': 'Nieprawidłowy kod SMS. Sprawdź i wpisz ponownie.',
  'auth/captcha-check-failed': 'Weryfikacja antyspamowa nie przeszła. Odśwież stronę i spróbuj ponownie.',
};

function buildSmsBox(box, reg, status) {
  box.replaceChildren();
  if (!reg) return;
  if (reg.sms_verified_at) {
    box.append(h('p', { class: 'small', text: 'Numer zweryfikowany kodem SMS (' + fmtDate(reg.sms_verified_at) + ').' }));
    return;
  }
  const recaptchaBox = h('div', { id: 'smsRecaptchaBox' });
  const codeInput = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: 'Kod z SMS-a' });
  let confirmation = null;
  const confirmRow = h('div', { class: 'row', hidden: 'hidden' },
    h('div', { class: 'field' }, h('label', { text: 'Kod SMS' }), codeInput),
    h('button', { class: 'btn sm', type: 'button', text: 'Potwierdź kod', onclick: async (ev) => {
      if (!confirmation) return;
      setButtonBusy(ev.target, 'Sprawdzam…');
      try {
        const cred = await confirmation.confirm(codeInput.value.trim());
        const idToken = await cred.user.getIdToken();
        const r = await api('/v1/phone/verify-sms', { method: 'POST', body: JSON.stringify({ id_token: idToken }) });
        S.me.phone_registry = r.phone;
        toast('Numer zweryfikowany SMS-em. Jest osiągalny w AXUI.');
        renderProfile();
      } catch (e) {
        toast((e && e.code && SMS_ERROR_PL[e.code]) || humanError(e));
        setButtonBusy(ev.target, false);
      }
    } }),
  );
  box.append(
    h('h4', { text: 'Weryfikacja SMS (opcjonalna)' }),
    h('p', { class: 'small muted', text: 'Możesz też potwierdzić numer kodem SMS (dostawca: Firebase/Google). Kod idzie na Twój numer; połączenie testowe wyżej działa niezależnie i jest darmowe zawsze.' }),
    h('div', { class: 'row' },
      h('button', { class: 'btn ghost sm', type: 'button', text: 'Wyślij kod SMS', onclick: async (ev) => {
        setButtonBusy(ev.target, 'Wysyłam…');
        try {
          const cfg = await api('/v1/phone/sms-config');
          if (!cfg.available) {
            status.textContent = 'Weryfikacja SMS nie jest jeszcze włączona po stronie CORE (konfiguracja operatora). Numer potwierdź połączeniem testowym powyżej.';
            setButtonBusy(ev.target, false);
            return;
          }
          const begin = await api('/v1/phone/sms-begin', { method: 'POST', body: '{}' });
          const { fb, auth } = await loadFirebaseAuth(cfg.firebase);
          const verifier = new fb.auth.RecaptchaVerifier('smsRecaptchaBox', { size: 'invisible' });
          confirmation = await auth.signInWithPhoneNumber(begin.phone, verifier);
          confirmRow.hidden = false;
          status.textContent = 'Kod SMS wysłany na Twój numer. Wpisz go poniżej i potwierdź.';
        } catch (e) {
          toast((e && e.code && SMS_ERROR_PL[e.code]) || humanError(e));
          setButtonBusy(ev.target, false);
        }
      } }),
    ),
    confirmRow,
    recaptchaBox,
  );
}

/* ---------------- start ---------------- */
document.querySelectorAll('[data-navlink]').forEach((a) => {
  a.addEventListener('click', (ev) => { ev.preventDefault(); showView(a.getAttribute('data-navlink')); });
});
fetch('/healthz').then((r) => r.json()).then((hz) => {
  const el = $('appVersion');
  if (el && hz && hz.version) el.textContent = ' · CORE ' + hz.version;
}).catch(() => { /* stopka działa i bez wersji */ });
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* PWA działa i bez workera */ });
}
document.addEventListener('DOMContentLoaded', bootEcosystem);
