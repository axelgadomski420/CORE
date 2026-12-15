/**
 * CF-11 — the CORE PWA, served by the Worker itself.
 *
 * Why embedded and not Workers Assets / a public/ directory: this
 * edition's wrangler.toml has no assets binding and the test
 * harness builds the Worker as a single esbuild module — embedded
 * assets keep the PWA versioned WITH the Worker code that serves
 * its API, deploy as one unit, and are provable in Miniflare tests
 * (GET / returns the shell). The deviation from the master prompt's
 * `public/` layout is named in docs/CLOUDFLARE_ARCHITECTURE.md
 * (CF-11 section).
 *
 * The shell is honest about its channels: voice input/output in
 * the browser uses the Web Speech API (pl-PL) and is labelled
 * "browser voice"; server-side transcription exists only when the
 * Groq key is configured (POST /v1/core/voice/transcribe). The API
 * key is entered by the user in Settings and kept in the browser's
 * localStorage — it is never baked into this shell.
 */

export const CORE_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#0b0e13"/><circle cx="50" cy="50" r="26" fill="none" stroke="#39d0c4" stroke-width="7"/><circle cx="50" cy="50" r="7" fill="#39d0c4"/></svg>`;

export const CORE_MANIFEST = JSON.stringify({
  name: 'CORE',
  short_name: 'CORE',
  description: 'CORE — gadający asystent i mózg aplikacji (edycja Cloudflare).',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#0b0e13',
  theme_color: '#0b0e13',
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
});

export const CORE_SERVICE_WORKER = `
const CACHE = 'core-shell-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg'];
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/v1/')) return; // API is never cached
  event.respondWith(
    caches.match(event.request).then((hit) => hit || fetch(event.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => undefined);
      return res;
    }))
  );
});
`;

export const CORE_INDEX_HTML = `<!DOCTYPE html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b0e13">
<title>CORE</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>
  :root { color-scheme: dark; --bg:#0b0e13; --panel:#12161d; --panel2:#171c26; --line:#232b38; --txt:#e8edf4; --mut:#8b96a5; --acc:#39d0c4; --bad:#ff6b6b; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--txt); font:15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  header { display:flex; align-items:center; gap:12px; padding:12px 16px; border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--bg); z-index:5; }
  .logo { width:30px; height:30px; }
  h1 { font-size:17px; margin:0; letter-spacing:.14em; }
  .pill { margin-left:auto; font-size:12.5px; color:var(--mut); border:1px solid var(--line); border-radius:999px; padding:3px 10px; }
  .pill b { color:var(--txt); }
  nav { display:flex; gap:6px; padding:10px 16px 0; flex-wrap:wrap; }
  nav button { background:var(--panel); color:var(--mut); border:1px solid var(--line); border-radius:8px; padding:7px 13px; cursor:pointer; font-size:14px; }
  nav button.on { color:var(--txt); border-color:var(--acc); }
  main { padding:14px 16px 30px; max-width:860px; margin:0 auto; }
  .view { display:none; } .view.on { display:block; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:14px; margin-bottom:12px; }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  input, textarea, select { background:var(--panel2); color:var(--txt); border:1px solid var(--line); border-radius:8px; padding:9px 11px; font:inherit; }
  input:focus, textarea:focus { outline:2px solid var(--acc); outline-offset:0; }
  button.act { background:var(--acc); color:#06231f; border:0; border-radius:8px; padding:9px 15px; font-weight:600; cursor:pointer; }
  button.ghost { background:transparent; color:var(--txt); border:1px solid var(--line); border-radius:8px; padding:8px 13px; cursor:pointer; }
  button.danger { background:transparent; color:var(--bad); border:1px solid var(--bad); border-radius:8px; padding:8px 13px; cursor:pointer; }
  #msgs { display:flex; flex-direction:column; gap:9px; min-height:220px; }
  .msg { max-width:86%; padding:9px 13px; border-radius:13px; white-space:pre-wrap; word-break:break-word; }
  .msg.user { align-self:flex-end; background:#173a36; }
  .msg.assistant { align-self:flex-start; background:var(--panel2); border:1px solid var(--line); }
  .msg.tool { align-self:flex-start; background:transparent; border:1px dashed var(--line); color:var(--mut); font-size:13px; }
  .meta { font-size:12px; color:var(--mut); }
  #filler { color:var(--acc); font-style:italic; min-height:20px; }
  .big { font-size:30px; font-weight:700; }
  .bar { height:9px; background:var(--panel2); border-radius:99px; overflow:hidden; }
  .bar > div { height:100%; background:var(--acc); }
  table { width:100%; border-collapse:collapse; font-size:13.5px; }
  td, th { border-bottom:1px solid var(--line); padding:6px 8px; text-align:left; vertical-align:top; }
  .err { color:var(--bad); }
  label { font-size:13px; color:var(--mut); display:block; margin:8px 0 3px; }
  textarea { width:100%; min-height:64px; }
  .grow { flex:1; min-width:180px; }
</style>
</head>
<body>
<header>
  <img class="logo" src="/icon.svg" alt="">
  <h1>CORE</h1>
  <span class="pill" id="providerPill">model: —</span>
  <span class="pill" id="minutesPill">minuty: —</span>
</header>
<nav>
  <button data-view="chat" class="on">Rozmowa</button>
  <button data-view="counter">Licznik</button>
  <button data-view="integrations">Integracje</button>
  <button data-view="memory">Pamięć i logi</button>
  <button data-view="settings">Ustawienia</button>
</nav>
<main>
  <section class="view on" id="view-chat">
    <div class="card">
      <div class="row">
        <button class="act" id="btnSession">Nowa sesja</button>
        <label style="margin:0">Tryb
          <select id="modeSel"><option value="text">tekst</option><option value="voice">głos</option></select>
        </label>
        <button class="ghost" id="btnEnd" disabled>Zakończ sesję</button>
        <span class="meta" id="sessionInfo">brak aktywnej sesji</span>
      </div>
    </div>
    <div class="card">
      <div id="msgs"></div>
      <div id="filler"></div>
      <div class="row" style="margin-top:10px">
        <input id="chatInput" class="grow" type="text" placeholder="Napisz do CORE… (Enter = wyślij)" autocomplete="off">
        <button class="act" id="btnSend">Wyślij</button>
        <button class="ghost" id="btnMic" title="Mów (rozpoznawanie mowy przeglądarki, pl-PL)">🎙 Mów</button>
        <button class="danger" id="btnBarge" disabled>⏹ Przerwij</button>
      </div>
      <div class="meta" id="voiceNote"></div>
    </div>
  </section>

  <section class="view" id="view-counter">
    <div class="card">
      <div class="meta">Pozostałe minuty</div>
      <div class="big" id="minutesLeft">—</div>
      <div class="bar"><div id="minutesBar" style="width:0%"></div></div>
      <div class="meta" id="minutesDetail"></div>
    </div>
    <div class="card">
      <div class="row">
        <div>Aktywni agenci: <b id="agentsCount">—</b> · koszt: <b id="agentsCost">—</b> zł brutto/mies.</div>
        <button class="act" id="btnBuy">Dokup agenta (+99 zł, +300 min)</button>
      </div>
      <div class="meta" id="buyNote">Płatność: payment_unconfigured — aktywacja manualna, bez udawania płatności.</div>
      <div id="agentsList"></div>
    </div>
  </section>

  <section class="view" id="view-integrations">
    <div class="card">
      <div class="row"><b>Zarejestrowane integracje</b><button class="ghost" id="btnIntRefresh">Odśwież</button></div>
      <div id="intList" class="meta">—</div>
    </div>
    <div class="card">
      <b>Dodaj integrację</b>
      <label>Nazwa narzędzia (tool_name)</label><input id="fTool" class="grow" placeholder="np. crm_create_lead">
      <label>Endpoint URL (https)</label><input id="fUrl" class="grow" placeholder="https://twoja-aplikacja.example/api/leads">
      <label>Metoda</label><select id="fMethod"><option>POST</option><option>GET</option><option>PUT</option><option>PATCH</option><option>DELETE</option></select>
      <label>Fraza wypełniająca (filler phrase)</label><input id="fFiller" class="grow" placeholder="Momencik, już sprawdzam…">
      <label>Nazwa sekretu Workera z tokenem (opcjonalnie, sama NAZWA)</label><input id="fSecret" class="grow" placeholder="np. CRM_API_TOKEN">
      <label>JSON Schema parametrów</label><textarea id="fSchema">{"type":"object","properties":{}}</textarea>
      <label><input type="checkbox" id="fAsync"> Wykonuj asynchronicznie przez kolejkę (async_queue_after)</label>
      <div class="row" style="margin-top:10px"><button class="act" id="btnIntAdd">Zapisz integrację</button><span class="meta" id="intMsg"></span></div>
    </div>
  </section>

  <section class="view" id="view-memory">
    <div class="card">
      <div class="row"><b>Pamięć mózgu (brain_memories)</b><button class="ghost" id="btnMemRefresh">Odśwież</button></div>
      <div id="memList" class="meta">—</div>
    </div>
    <div class="card">
      <div class="row"><b>Logi wywołań integracji (tool_calls)</b><button class="ghost" id="btnLogRefresh">Odśwież</button></div>
      <div id="logList" class="meta">—</div>
    </div>
  </section>

  <section class="view" id="view-settings">
    <div class="card">
      <label>Klucz API (rdr_…) — trzymany tylko w tej przeglądarce (localStorage)</label>
      <input id="apiKey" class="grow" type="password" placeholder="rdr_xxxxxxxx.…">
      <div class="row" style="margin-top:10px"><button class="act" id="btnSaveKey">Zapisz klucz</button><span class="meta" id="keyMsg"></span></div>
      <p class="meta">Klucz musi mieć zakresy core:read/core:write (oraz brain:memory:read dla widoku pamięci). Serwerowy głos (Whisper) działa tylko przy skonfigurowanym kluczu Groq po stronie Workera; inaczej CORE używa głosu przeglądarki.</p>
    </div>
  </section>
</main>
<script>
'use strict';
var $ = function (id) { return document.getElementById(id); };
var state = { sessionId: null, busy: false };
function key() { return localStorage.getItem('core_api_key') || ''; }
function api(path, init) {
  init = init || {};
  var headers = { 'content-type': 'application/json' };
  if (key()) headers['authorization'] = 'Bearer ' + key();
  init.headers = headers;
  return fetch(path, init).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (body) { return { status: res.status, body: body }; });
  });
}
function showView(name) {
  document.querySelectorAll('nav button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-view') === name); });
  document.querySelectorAll('.view').forEach(function (v) { v.classList.toggle('on', v.id === 'view-' + name); });
  if (name === 'counter') refreshCounter();
  if (name === 'integrations') refreshIntegrations();
  if (name === 'memory') { refreshMemory(); refreshLogs(); }
}
document.querySelectorAll('nav button').forEach(function (b) { b.addEventListener('click', function () { showView(b.getAttribute('data-view')); }); });

function addMsg(role, text, meta) {
  var div = document.createElement('div');
  div.className = 'msg ' + role;
  div.textContent = text;
  if (meta) { var m = document.createElement('div'); m.className = 'meta'; m.textContent = meta; div.appendChild(m); }
  $('msgs').appendChild(div);
  div.scrollIntoView({ behavior: 'smooth', block: 'end' });
}
function speak(text) {
  if ($('modeSel').value !== 'voice') return;
  if (!('speechSynthesis' in window)) { $('voiceNote').textContent = 'Ta przeglądarka nie ma syntezy mowy — odpowiedzi tylko tekstowo.'; return; }
  try {
    var u = new SpeechSynthesisUtterance(text);
    u.lang = 'pl-PL';
    window.speechSynthesis.speak(u);
  } catch (e) { /* browser voice unavailable */ }
}
function setBusy(b) {
  state.busy = b;
  $('btnBarge').disabled = !b;
  $('btnSend').disabled = b;
}
function refreshMinutesPill() {
  api('/v1/core/balance').then(function (r) {
    if (r.status === 200) {
      $('minutesPill').innerHTML = 'minuty: <b>' + r.body.minutes_remaining + '</b>/' + r.body.minutes_limit_total;
    }
  });
}
$('btnSession').addEventListener('click', function () {
  api('/v1/core/sessions', { method: 'POST', body: JSON.stringify({ mode: $('modeSel').value }) }).then(function (r) {
    if (r.status === 201) {
      state.sessionId = r.body.id;
      $('sessionInfo').textContent = 'sesja ' + state.sessionId.slice(0, 8) + ' · silnik: ' + (r.body.session_engine || '—');
      $('btnEnd').disabled = false;
      addMsg('tool', 'Sesja rozpoczęta (' + r.body.mode + ').');
    } else {
      addMsg('tool', 'Nie udało się rozpocząć sesji: ' + (r.body.error ? r.body.error.code + ' — ' + r.body.error.message : r.status));
    }
    refreshMinutesPill();
  });
});
$('btnEnd').addEventListener('click', function () {
  if (!state.sessionId) return;
  api('/v1/core/sessions/' + state.sessionId + '/end', { method: 'POST', body: '{}' }).then(function (r) {
    addMsg('tool', 'Sesja zakończona. Naliczenie: ' + (r.body.charged_minutes != null ? r.body.charged_minutes : '—') + ' min · podsumowanie: ' + (r.body.summary_mode || '—'));
    state.sessionId = null;
    $('btnEnd').disabled = true;
    $('sessionInfo').textContent = 'brak aktywnej sesji';
    refreshMinutesPill();
  });
});
function sendTurn() {
  var text = $('chatInput').value.trim();
  if (!text || state.busy) return;
  if (!state.sessionId) { addMsg('tool', 'Najpierw rozpocznij sesję.'); return; }
  $('chatInput').value = '';
  addMsg('user', text);
  setBusy(true);
  $('filler').textContent = 'CORE myśli…';
  api('/v1/core/sessions/' + state.sessionId + '/turns', { method: 'POST', body: JSON.stringify({ text: text }) }).then(function (r) {
    setBusy(false);
    $('filler').textContent = '';
    if (r.status === 200 && r.body.status === 'completed') {
      $('providerPill').innerHTML = 'model: <b>' + r.body.provider + '</b>/' + r.body.model;
      if (r.body.filler_phrase) addMsg('tool', r.body.filler_phrase);
      if (r.body.tool_result) addMsg('tool', 'Integracja ' + r.body.tool_result.tool_name + ': ' + r.body.tool_result.status);
      addMsg('assistant', r.body.reply, r.body.provider + ' · ' + r.body.model);
      speak(r.body.reply);
    } else if (r.body.status === 'interrupted') {
      addMsg('tool', 'Odpowiedź przerwana (barge-in).');
    } else {
      addMsg('tool', 'Błąd tury: ' + (r.body.error ? (typeof r.body.error === 'string' ? r.body.error : r.body.error.code + ' — ' + r.body.error.message) : r.status));
    }
    refreshMinutesPill();
  });
}
$('btnSend').addEventListener('click', sendTurn);
$('chatInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendTurn(); });
$('btnBarge').addEventListener('click', function () {
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  if (!state.sessionId) return;
  api('/v1/core/sessions/' + state.sessionId + '/barge-in', { method: 'POST', body: '{}' }).then(function () {
    $('filler').textContent = '';
    addMsg('tool', 'Przerwano bieżącą odpowiedź.');
  });
});
var recognition = null;
$('btnMic').addEventListener('click', function () {
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $('voiceNote').textContent = 'Ta przeglądarka nie wspiera rozpoznawania mowy (Web Speech). Dostępny jest tryb tekstowy oraz serwerowa transkrypcja Whisper, gdy Worker ma klucz Groq.'; return; }
  if (recognition) { recognition.stop(); recognition = null; return; }
  recognition = new SR();
  recognition.lang = 'pl-PL';
  recognition.interimResults = false;
  recognition.addEventListener('result', function (ev) {
    var text = ev.results[0][0].transcript;
    $('chatInput').value = text;
    recognition = null;
    sendTurn();
  });
  recognition.addEventListener('end', function () { recognition = null; });
  recognition.addEventListener('error', function () { recognition = null; $('voiceNote').textContent = 'Rozpoznawanie mowy przeglądarki zgłosiło błąd.'; });
  recognition.start();
  $('voiceNote').textContent = 'Słucham… (głos przeglądarki, pl-PL)';
});
function refreshCounter() {
  api('/v1/core/balance').then(function (r) {
    if (r.status !== 200) { $('minutesDetail').textContent = 'Brak danych — sprawdź klucz API.'; return; }
    $('minutesLeft').textContent = r.body.minutes_remaining;
    $('minutesDetail').textContent = 'zużyte ' + r.body.minutes_used_total + ' z ' + r.body.minutes_limit_total + ' minut';
    $('minutesBar').style.width = (r.body.minutes_limit_total > 0 ? Math.round(100 * r.body.minutes_remaining / r.body.minutes_limit_total) : 0) + '%';
    $('agentsCount').textContent = r.body.agents_active;
    $('agentsCost').textContent = r.body.monthly_price_pln_gross;
  });
  api('/v1/core/agents').then(function (r) {
    if (r.status !== 200) return;
    var html = '<table><tr><th>Agent</th><th>Pakiet</th><th>Płatność</th><th>Aktywacja</th></tr>';
    (r.body.items || []).forEach(function (a) { html += '<tr><td>' + a.label + '</td><td>' + a.minutes_package + ' min</td><td>' + a.payment_status + '</td><td>' + a.activation + '</td></tr>'; });
    $('agentsList').innerHTML = html + '</table>';
  });
}
$('btnBuy').addEventListener('click', function () {
  api('/v1/core/agents', { method: 'POST', body: JSON.stringify({ label: 'Agent CORE' }) }).then(function (r) {
    $('buyNote').textContent = r.status === 201 ? 'Dodano agenta: +300 minut. Płatność nadal payment_unconfigured (aktywacja manualna).' : 'Błąd: ' + r.status;
    refreshCounter(); refreshMinutesPill();
  });
});
function refreshIntegrations() {
  api('/v1/core/integrations').then(function (r) {
    if (r.status !== 200) { $('intList').textContent = 'Brak danych — sprawdź klucz API.'; return; }
    if (!r.body.items || r.body.items.length === 0) { $('intList').textContent = 'Brak zarejestrowanych integracji.'; return; }
    var html = '<table><tr><th>Narzędzie</th><th>Endpoint</th><th>Metoda</th><th>Async</th><th>Filler</th></tr>';
    r.body.items.forEach(function (i) { html += '<tr><td>' + i.tool_name + '</td><td>' + i.endpoint_url + '</td><td>' + i.method + '</td><td>' + (i.async_queue_after ? 'tak' : 'nie') + '</td><td>' + (i.filler_phrase || '—') + '</td></tr>'; });
    $('intList').innerHTML = html + '</table>';
  });
}
$('btnIntRefresh').addEventListener('click', refreshIntegrations);
$('btnIntAdd').addEventListener('click', function () {
  var schema;
  try { schema = JSON.parse($('fSchema').value); } catch (e) { $('intMsg').textContent = 'JSON Schema nie jest poprawnym JSON.'; return; }
  var body = { tool_name: $('fTool').value.trim(), endpoint_url: $('fUrl').value.trim(), method: $('fMethod').value, filler_phrase: $('fFiller').value, parameters: schema, async_queue_after: $('fAsync').checked };
  if ($('fSecret').value.trim()) body.auth_secret_name = $('fSecret').value.trim();
  api('/v1/core/integrations', { method: 'POST', body: JSON.stringify(body) }).then(function (r) {
    $('intMsg').textContent = r.status === 201 ? 'Zapisano.' : 'Błąd: ' + (r.body.error ? r.body.error.code + ' — ' + r.body.error.message : r.status);
    if (r.status === 201) refreshIntegrations();
  });
});
function refreshMemory() {
  api('/v1/brain/memory?limit=50').then(function (r) {
    if (r.status !== 200) { $('memList').textContent = 'Brak danych — klucz potrzebuje zakresu brain:memory:read.'; return; }
    var items = (r.body.data && r.body.data.items) || [];
    if (items.length === 0) { $('memList').textContent = 'Pamięć jest pusta.'; return; }
    var html = '<table><tr><th>Rodzaj</th><th>Temat</th><th>Źródło</th><th>Status</th></tr>';
    items.forEach(function (m) { html += '<tr><td>' + m.kind + '</td><td>' + m.subject_key + '</td><td>' + (m.provenance ? m.provenance.source_kind : '') + '</td><td>' + m.status + '</td></tr>'; });
    $('memList').innerHTML = html + '</table>';
  });
}
$('btnMemRefresh').addEventListener('click', refreshMemory);
function refreshLogs() {
  api('/v1/core/tool-calls').then(function (r) {
    if (r.status !== 200) { $('logList').textContent = 'Brak danych — sprawdź klucz API.'; return; }
    if (!r.body.items || r.body.items.length === 0) { $('logList').textContent = 'Brak wywołań.'; return; }
    var html = '<table><tr><th>Narzędzie</th><th>Status</th><th>HTTP</th><th>Czas</th></tr>';
    r.body.items.forEach(function (c) { html += '<tr><td>' + c.tool_name + '</td><td>' + c.status + '</td><td>' + (c.http_status == null ? '—' : c.http_status) + '</td><td>' + (c.latency_ms == null ? '—' : c.latency_ms + ' ms') + '</td></tr>'; });
    $('logList').innerHTML = html + '</table>';
  });
}
$('btnLogRefresh').addEventListener('click', refreshLogs);
$('btnSaveKey').addEventListener('click', function () {
  localStorage.setItem('core_api_key', $('apiKey').value.trim());
  $('keyMsg').textContent = 'Zapisano.';
  refreshMinutesPill();
});
$('apiKey').value = key();
if ('serviceWorker' in navigator) { navigator.serviceWorker.register('/sw.js').catch(function () {}); }
refreshMinutesPill();
</script>
</body>
</html>`;
