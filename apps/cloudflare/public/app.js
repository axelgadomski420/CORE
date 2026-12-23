'use strict';
/* CORE PWA cockpit (CF-9), visual identity LUMEN (CF-13). Plain script, no build step: the Worker
 * serves this file at /app.js. Everything here talks to the real
 * /v1 API of the same application. CF-33 (FAZA 0 komfortowych
 * przejść): sesja ekosystemu jedzie httpOnly cookie `axui_session`
 * na .axui.pl — powłoka NIE trzyma żadnego tokenu ani klucza
 * (localStorage z sesją to historia sprzed fazy 0; boot ją
 * jednorazowo migruje i kasuje). Klucze rdr_ zostają wyłącznie
 * poświadczeniem maszynowym po stronie serwera. Voice in/out is
 * the browser's Web Speech (pl-PL) and is labelled as such;
 * server transcription exists only when the Worker has a Groq
 * key (see /v1/core/status). */
var $ = function (id) { return document.getElementById(id); };
var state = { sessionId: null, busy: false, wakeLock: null, recognition: null, isAdmin: false };

function api(path, init) {
  init = init || {};
  var headers = { 'content-type': 'application/json' };
  init.headers = headers;
  // Bez nagłówka Authorization: fetch tej samej witryny wysyła
  // cookie sesji ekosystemu samo. Bearer zostaje drogą maszynową
  // (skrypty, integracje), nie drogą przeglądarki.
  return fetch(path, init).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (body) { return { status: res.status, body: body }; });
  });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function errText(body, status) {
  // 0.61: odpowiedź 401 NIGDY nie wycieka do UI w surowej postaci —
  // komunikat API („unauthorized — API key required (Authorization:
  // Bearer <key>)") nazywa nagłówki i klucze, a dla odwiedzającego
  // jest bezużyteczny. Po ludzku: wymaga zalogowania.
  if (status === 401) return 'wymaga zalogowania';
  if (body && body.error) return body.error.code + ' — ' + body.error.message;
  return 'HTTP ' + status;
}

// 0.61: stan dla widoków otwieranych bez logowania (Mission Control,
// Ekosystem, Potwierdzenia, Licznik itd.). Zamiast surowego błędu
// API — zachęta zgodna z modelem rejestracji właściciela: darmowe
// konto daje numer ID i samouczek, pełne konto (dostęp do aplikacji)
// włącza się po samouczku — abonament 15 zł miesięcznie (CF-32).
function loginEncouragement() {
  return '<div class="empty">Te dane zobaczysz po zalogowaniu.<br>Nie masz konta? Załóż je za darmo — od razu dostaniesz swój numer ID i samouczek, a pełne konto z dostępem do aplikacji włączysz po samouczku za 15 zł miesięcznie.' +
    '<div class="row" style="margin-top:10px"><button class="act goto-login" type="button">Zaloguj się</button><button class="ghost goto-register" type="button">Załóż darmowe konto</button></div></div>';
}
function noDataHtml() {
  // CF-33: stan zalogowania niesie konto z /v1/ecosystem/me
  // (cookie), nie żaden token po stronie powłoki.
  if (!ecoAccount) return loginEncouragement();
  return '<span class="empty">Brak danych — CORE nie przyjął zapytania. Spróbuj ponownie za chwilę.</span>';
}
function noDataText() {
  if (!ecoAccount) return 'Po zalogowaniu zobaczysz swoje dane. Nie masz konta? Załóż je za darmo w widoku „Więcej" — pełne konto włączysz po samouczku za 15 zł miesięcznie.';
  return 'Brak danych — CORE nie przyjął zapytania. Spróbuj ponownie za chwilę.';
}
document.addEventListener('click', function (e) {
  var t = e.target;
  if (!t || !t.closest) return;
  if (t.closest('.goto-login')) showView('login');
  else if (t.closest('.goto-register')) showView('register');
});

// ------------------------------------------------------------ views
function showView(name) {
  if (!name) return;
  // CF-20: the admin panel is hidden from non-admin sessions —
  // the menu row is not rendered and the view itself bounces to
  // the menu (the server also rejects /v1/admin/* for them).
  if (name === 'admin' && !state.isAdmin) name = 'more';
  if (name === 'login') showKeyLinkNote();
  var apply = function () {
    document.querySelectorAll('nav button, #navExtra button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-view') === name); });
    document.querySelectorAll('.view').forEach(function (v) { v.classList.toggle('on', v.id === 'view-' + name); });
    if (name === 'chat') fillDayThing();
    if (name === 'ecosystem') refreshEcosystem();
    if (name === 'counter') refreshCounter();
    if (name === 'integrations') refreshIntegrations();
    if (name === 'documents') refreshDocuments();
    if (name === 'memory') { refreshMemory(); refreshSummaries(); refreshLogs(); }
    if (name === 'mission') refreshMission();
    if (name === 'approvals') refreshApprovals();
    if (name === 'dreams') { refreshBrief(); refreshDreams(); }
    if (name === 'admin') refreshAdmin();
    if (name === 'tutorial') renderTutorial();
    if (name === 'profile') renderProfile();
    if (name === 'offer') renderOffer();
  };
  // UI_SYSTEM §3: one motion language — the ultimate-vt-*
  // transitions; skipped under reduced motion.
  if (document.startViewTransition && !reducedMotion()) document.startViewTransition(apply);
  else apply();
}
document.querySelectorAll('button[data-view]').forEach(function (b) {
  var v = b.getAttribute('data-view');
  b.addEventListener('click', function () { showView(v); });
});
document.addEventListener('visibilitychange', function () {
  // Mission Control refreshes on return to the tab — no background
  // polling (Free-plan request economy, CF-9 design §6).
  if (!document.hidden && $('view-mission').classList.contains('on')) refreshMission();
  if (!document.hidden && state.sessionId && $('wakeLockChk').checked) acquireWakeLock();
});

// ------------------------------------------------------------ voice out / barge-in
// Server TTS first (NVIDIA Magpie via /v1/core/voice/synthesize):
// when the server voice answers, its WAV is what plays; any
// refusal or failure falls back to the browser's pl-PL synthesis,
// which stays labelled as browser voice. stopPlayback cuts BOTH
// (barge-in must silence the server audio too).
var serverAudio = null;
var serverAudioUrl = null;
/* CF-20 call mode reads this: whether CORE is audibly speaking
 * right now, and when voice activity last happened (the 5-second
 * silence rule is measured from it). */
var voiceActivity = { speaking: false, last: Date.now() };
function voiceMark(speaking) {
  voiceActivity.speaking = speaking;
  voiceActivity.last = Date.now();
}
function speakBrowser(text) {
  if (!('speechSynthesis' in window)) {
    $('voiceNote').textContent = 'Ta przeglądarka nie ma syntezy mowy — odpowiedzi tylko tekstowo.';
    return;
  }
  try {
    var u = new SpeechSynthesisUtterance(text);
    u.lang = 'pl-PL';
    u.onstart = function () { voiceMark(true); };
    u.onend = function () { voiceMark(false); };
    u.onerror = function () { voiceMark(false); };
    window.speechSynthesis.speak(u);
  } catch (e) { /* browser voice unavailable */ }
}
function speakNow(text) {
  if ($('modeSel').value !== 'voice') return;
  var headers = { 'content-type': 'application/json' };
  if (key()) headers['authorization'] = 'Bearer ' + key();
  fetch('/v1/core/voice/synthesize', { method: 'POST', headers: headers, body: JSON.stringify({ text: text }) })
    .then(function (res) {
      if (!res.ok) throw new Error('server tts ' + res.status);
      return res.blob();
    })
    .then(function (blob) {
      stopServerAudio();
      serverAudioUrl = URL.createObjectURL(blob);
      serverAudio = new Audio(serverAudioUrl);
      serverAudio.onended = function () { voiceMark(false); };
      serverAudio.onerror = function () { voiceMark(false); speakBrowser(text); };
      voiceMark(true);
      serverAudio.play().catch(function () { voiceMark(false); speakBrowser(text); });
    })
    .catch(function () { speakBrowser(text); });
}
/* CF-20: CORE knows when the owner is typing. Typing in the
 * chat field (or the call screen's field) is owner activity: it
 * resets the call's silence clock, and while it lasts CORE does
 * not speak — a reply generated meanwhile is held and spoken
 * the moment typing stops. Sending the message consumes the
 * typing state, so the reply to a just-sent message is never
 * held back. */
var typingState = { lastAt: 0 };
function ownerIsTyping() {
  var a = document.activeElement;
  if (a !== $('chatInput') && a !== $('callInput')) return false;
  return (a.value || '').length > 0 && (Date.now() - typingState.lastAt < 4000);
}
function typingMark() {
  typingState.lastAt = Date.now();
  if (typeof callState !== 'undefined' && callState.active) callPoke();
  $('typingNote').hidden = !ownerIsTyping();
}
['chatInput', 'callInput'].forEach(function (id) {
  var el = $(id);
  if (!el) return;
  el.addEventListener('input', typingMark);
  el.addEventListener('focus', typingMark);
});
setInterval(function () { var n = $('typingNote'); if (n) n.hidden = !ownerIsTyping(); }, 1000);
var pendingSpeech = null;
var speechFlushTimer = null;
function speak(text) {
  if (!ownerIsTyping()) { speakNow(text); return; }
  pendingSpeech = text;
  if (!speechFlushTimer) {
    speechFlushTimer = setInterval(function () {
      if (!ownerIsTyping() && pendingSpeech) {
        var t = pendingSpeech;
        pendingSpeech = null;
        speakNow(t);
      }
      if (!pendingSpeech) { clearInterval(speechFlushTimer); speechFlushTimer = null; }
    }, 500);
  }
}
function stopServerAudio() {
  if (serverAudio) { try { serverAudio.pause(); } catch (e) {} serverAudio = null; }
  if (serverAudioUrl) { try { URL.revokeObjectURL(serverAudioUrl); } catch (e) {} serverAudioUrl = null; }
}
function stopPlayback() {
  stopServerAudio();
  voiceMark(false);
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  if (state.recognition) { try { state.recognition.stop(); } catch (e) {} state.recognition = null; }
}

// ------------------------------------------------------------ Wake Lock
function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    $('wakeNote').textContent = 'Wake Lock API niedostępne w tej przeglądarce — przy zablokowanym ekranie strumień audio karty może zostać zatrzymany.';
    return;
  }
  navigator.wakeLock.request('screen').then(function (lock) {
    state.wakeLock = lock;
    $('wakeNote').textContent = 'Ekran pozostanie aktywny na czas sesji głosowej.';
    lock.addEventListener('release', function () { state.wakeLock = null; });
  }).catch(function () {
    $('wakeNote').textContent = 'Nie udało się utrzymać ekranu (Wake Lock odrzucony przez przeglądarkę).';
  });
}
function releaseWakeLock() {
  if (state.wakeLock) { state.wakeLock.release().catch(function () {}); state.wakeLock = null; }
}

// ------------------------------------------------------------ chat
function addMsg(role, text, meta) {
  var div = document.createElement('div');
  div.className = 'msg ' + role;
  div.textContent = text;
  if (meta) {
    var m = document.createElement('div');
    m.className = 'meta';
    m.textContent = meta;
    div.appendChild(m);
  }
  $('msgs').appendChild(div);
  div.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'end' });
  // CF-20: the call screen mirrors the conversation live in the
  // background — utterances AND tool/action lines — so the owner
  // keeps control of what CORE is doing during a voice call.
  if (typeof callState !== 'undefined' && callState.active) callLogAdd(role, text);
}
function setBusy(b) {
  state.busy = b;
  $('btnBarge').disabled = !b;
  $('btnSend').disabled = b;
}
// CF-20: admin visibility is decided by the SERVER (declared
// ADMIN_EMAIL identity + an admin-scoped key) and reported by
// /v1/core/status; the PWA only mirrors it. Default: hidden.
function refreshAdminVisibility() {
  api('/v1/core/status').then(function (r) {
    state.isAdmin = r.status === 200 && !!r.body.admin;
    var btn = $('menuAdminBtn');
    if (btn) btn.hidden = !state.isAdmin;
  }).catch(function () { /* stays hidden */ });
}
function refreshMinutesPill() {
  api('/v1/core/balance').then(function (r) {
    if (r.status === 200) {
      $('minutesPill').innerHTML = 'minuty: <b>' + r.body.minutes_remaining + '</b>/' + r.body.minutes_limit_total;
      // LUMEN: a nearly exhausted pool flashes warm in the header.
      var frac = r.body.minutes_limit_total > 0 ? r.body.minutes_remaining / r.body.minutes_limit_total : 1;
      $('minutesPill').classList.toggle('alert', frac <= 0.1);
    }
  });
}
function refreshApprovalPill() {
  api('/v1/approvals').then(function (r) {
    if (r.status !== 200) return;
    var n = (r.body.items || []).length;
    $('approvalPill').hidden = n === 0;
    $('approvalPill').classList.toggle('alert', n > 0);
    $('approvalCount').textContent = n;
  });
}
$('btnSession').addEventListener('click', function () {
  var payload = { mode: $('modeSel').value };
  var ct = $('callTypeSel') ? $('callTypeSel').value : '';
  if (ct) payload.call_type = ct;
  api('/v1/core/sessions', { method: 'POST', body: JSON.stringify(payload) }).then(function (r) {
    if (r.status === 201) {
      state.sessionId = r.body.id;
      $('sessionInfo').textContent = 'sesja ' + state.sessionId.slice(0, 8) + ' · silnik: ' + (r.body.session_engine || '—');
      $('btnEnd').disabled = false;
      addMsg('tool', 'Sesja rozpoczęta (' + r.body.mode + ').');
      // 0.46 pkt 5: punkt odniesienia licznika uczenia dla tej sesji.
      fetchLearningPending().then(function (d) {
        var n = (d.mem ? d.mem.length : 0) + (d.props ? d.props.length : 0);
        learningState.sessionBaseline = (d.mem === null && d.props === null) ? null : n;
      });
      scheduleLearningBelt();
      if ($('modeSel').value === 'voice' && $('wakeLockChk').checked) acquireWakeLock();
    } else {
      addMsg('tool', 'Nie udało się rozpocząć sesji: ' + errText(r.body, r.status));
    }
    refreshMinutesPill();
  });
});
$('btnEnd').addEventListener('click', function () {
  if (!state.sessionId) return;
  stopPlayback();
  releaseWakeLock();
  api('/v1/core/sessions/' + state.sessionId + '/end', { method: 'POST', body: '{}' }).then(function (r) {
    addMsg('tool', 'Sesja zakończona. Naliczenie: ' + (r.body.charged_minutes != null ? r.body.charged_minutes : '—') + ' min · podsumowanie: ' + (r.body.summary_mode || '—'));
    // 0.46 pkt 5 (bramka CORE: PRZYJĘTA): podsumowanie uczenia sesji
    // jedną linią w rozmowie — liczniki z tych samych endpointów co pas.
    if (learningState.sessionBaseline !== null) {
      var base = learningState.sessionBaseline;
      learningState.sessionBaseline = null;
      fetchLearningPending().then(function (d) {
        if (d.mem === null && d.props === null) return;
        var total = (d.mem ? d.mem.length : 0) + (d.props ? d.props.length : 0);
        var fresh = Math.max(0, total - base);
        addMsg('tool', 'Uczenie: w tej sesji przybyło ' + fresh + ' propozycji czekających na decyzję; łącznie na Twoją decyzję czeka ' + total + '.');
        scheduleLearningBelt();
      });
    }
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
  typingState.lastAt = 0;
  $('typingNote').hidden = true;
  addMsg('user', text);
  setBusy(true);
  $('filler').textContent = 'CORE myśli…';
  api('/v1/core/sessions/' + state.sessionId + '/turns', { method: 'POST', body: JSON.stringify({ text: text }) }).then(function (r) {
    setBusy(false);
    $('filler').textContent = '';
    if (r.status === 200 && r.body.status === 'completed') {
      // LUMEN: the provider is a point of light — bright when the
      // primary served, warm when this turn arrived via failover
      // (the router's attempts list names every provider tried).
      var failover = !!(r.body.attempts && r.body.attempts.length > 1);
      $('providerPill').innerHTML = '<span class="dot ' + (failover ? 'failover' : 'live') + '" id="providerDot"></span>model: <b>' + esc(r.body.provider) + '</b>/' + esc(r.body.model);
      if (r.body.filler_phrase) addMsg('tool', r.body.filler_phrase);
      if (r.body.tool_result) addMsg('tool', 'Integracja ' + r.body.tool_result.tool_name + ': ' + r.body.tool_result.status + (r.body.tool_result.mode === 'approval' ? ' (czeka na potwierdzenie)' : ''));
      if (r.body.tools_used && r.body.tools_used.length) {
        r.body.tools_used.forEach(function (t) { addMsg('tool', 'Narzędzie modelu: ' + t.tool_name + ' → ' + t.status + (t.mode === 'approval' ? ' (czeka na potwierdzenie)' : '')); });
      }
      // 0.46 (bramka CORE, propozycja 3 PRZYJĘTA): linia pochodzenia
      // odpowiedzi — skąd przyszła ta odpowiedź, nazwane po ludzku.
      // Pola zwraca endpoint tury; brak pola = nie zgadujemy.
      var prov = r.body.provider + ' · ' + r.body.model;
      var servedMap = { model: 'odpowiedź modelu', cache: 'odpowiedź z pamięci podręcznej', rules: 'odpowiedź z reguł (bez modelu)', fallback: 'odpowiedź zapasowa' };
      if (r.body.served_by && servedMap[r.body.served_by]) prov += ' · ' + servedMap[r.body.served_by];
      else if (r.body.served_by) prov += ' · źródło: ' + r.body.served_by;
      if (failover) prov += ' · po przełączeniu na dostawcę zapasowego';
      if (r.body.brain_mode && r.body.brain_mode !== 'full') prov += ' · tryb ograniczony: ' + r.body.brain_mode;
      addMsg('assistant', r.body.reply, prov);
      scheduleLearningBelt();
      speak(r.body.reply);
    } else if (r.body.status === 'interrupted') {
      addMsg('tool', 'Odpowiedź przerwana (barge-in).');
    } else {
      addMsg('tool', 'Błąd tury: ' + (r.body.error ? (typeof r.body.error === 'string' ? r.body.error : errText(r.body, r.status)) : r.status));
    }
    refreshMinutesPill();
    refreshApprovalPill();
    refreshSignal();
  });
}
$('btnSend').addEventListener('click', sendTurn);
$('chatInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendTurn(); });

// ------------------------------------------------------------ 0.46 pas uczenia w rozmowie
// Bramka CORE 2026-12-22 (BRAMKA-CORE-CORE.md): propozycje 1, 4 i 5
// PRZYJĘTE (1 i 4 z poprawkami). Propozycje pamięci systemu
// (brain_memories o statusie 'proposed') i propozycje uczenia
// (learning_proposals przed decyzją) były dotąd niewidoczne w PWA —
// pas pokazuje je W ROZMOWIE, tylko do odczytu. Decyzja właściciela
// nadal zapada wyłącznie w rozmowie / na istniejącej bramce:
// propozycja NIE jest aktywna, dopóki właściciel jej nie przyjmie.
// Poprawka bramki do pkt 1: odświeżanie z debounce ~300 ms, żeby nie
// przerywać bieżącej wypowiedzi. Poprawka do pkt 4: zapis miejsca
// na zdarzeniu scroll (z debounce), nie na turach.
var learningState = { pendingTotal: null, sessionBaseline: null, beltTimer: null };
function learningSummaryText(content) {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    var pick = content.text || content.fact || content.summary || content.title || '';
    if (typeof pick === 'string' && pick) return pick;
    try { return JSON.stringify(content); } catch (e) { return 'propozycja (szczegóły w rozmowie)'; }
  }
  return 'propozycja (szczegóły w rozmowie)';
}
function fetchLearningPending() {
  return Promise.all([
    api('/v1/brain/memory?status=proposed&limit=20').catch(function () { return null; }),
    api('/v1/learning/proposals').catch(function () { return null; }),
  ]).then(function (rs) {
    var mem = rs[0] && rs[0].status === 200 && rs[0].body && rs[0].body.data ? (rs[0].body.data.items || []) : null;
    var props = rs[1] && rs[1].status === 200 && rs[1].body ? (rs[1].body.items || []) : null;
    var openStages = { proposed: 1, review: 1, reviewed: 1, backtested: 1, tested: 1, pending: 1 };
    var openProps = props ? props.filter(function (p) { return !p.stage || openStages[p.stage]; }) : null;
    return { mem: mem, props: openProps };
  });
}
function refreshLearningBelt() {
  return fetchLearningPending().then(function (d) {
    var belt = $('learningBelt');
    if (!belt) return d;
    if (d.mem === null && d.props === null) { belt.hidden = true; return d; }
    var cards = [];
    (d.mem || []).forEach(function (m) {
      var conf = typeof m.confidence === 'number' ? ' · pewność ' + Math.round(m.confidence * 100) + '%' : '';
      var src = m.provenance && m.provenance.source_kind ? ' · źródło: ' + m.provenance.source_kind : '';
      cards.push({ title: 'Pamięć: ' + learningSummaryText(m.content), meta: (m.kind || 'fakt') + ' · ' + (m.subject_key || '') + conf + src });
    });
    (d.props || []).forEach(function (p) {
      cards.push({ title: 'Uczenie: ' + (p.strategy_key || p.scope || 'propozycja'), meta: 'zakres: ' + (p.scope || '—') + ' · etap: ' + (p.stage || 'proposed') });
    });
    learningState.pendingTotal = cards.length;
    belt.hidden = cards.length === 0;
    $('learningBeltCount').textContent = cards.length ? cards.length + ' w kolejce' : '';
    $('learningBeltCards').innerHTML = '';
    cards.slice(0, 6).forEach(function (c) {
      var div = document.createElement('div');
      div.className = 'learn-card';
      var t = document.createElement('div'); t.textContent = c.title; div.appendChild(t);
      var mm = document.createElement('div'); mm.className = 'meta'; mm.textContent = c.meta; div.appendChild(mm);
      $('learningBeltCards').appendChild(div);
    });
    if (cards.length > 6) {
      var more = document.createElement('div');
      more.className = 'meta';
      more.textContent = '…i jeszcze ' + (cards.length - 6) + ' — zapytaj CORE w rozmowie.';
      $('learningBeltCards').appendChild(more);
    }
    return d;
  });
}
function scheduleLearningBelt() {
  if (learningState.beltTimer) clearTimeout(learningState.beltTimer);
  learningState.beltTimer = setTimeout(refreshLearningBelt, 300);
}
// Powrót do miejsca (pkt 4): miejsce zapisuje scroll, nie tury.
var placeTimer = null;
window.addEventListener('scroll', function () {
  if (placeTimer) clearTimeout(placeTimer);
  placeTimer = setTimeout(function () {
    try { sessionStorage.setItem('core_chat_place', JSON.stringify({ y: window.scrollY, at: Date.now() })); } catch (e) {}
  }, 150);
}, { passive: true });
(function initResumeAnchor() {
  var btn = $('resumeAnchor');
  if (!btn) return;
  var saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('core_chat_place') || 'null'); } catch (e) {}
  if (saved && saved.y > 240) {
    btn.hidden = false;
    btn.addEventListener('click', function () {
      window.scrollTo({ top: saved.y, behavior: reducedMotion() ? 'auto' : 'smooth' });
      btn.hidden = true;
    });
  }
})();
scheduleLearningBelt();
$('btnBarge').addEventListener('click', function () {
  // Barge-in: cut playback NOW (speechSynthesis.cancel + mic stop),
  // then tell the session — the in-flight generation is discarded
  // server-side and never enters the history (CF-11).
  stopPlayback();
  if (!state.sessionId) return;
  api('/v1/core/sessions/' + state.sessionId + '/barge-in', { method: 'POST', body: '{}' }).then(function () {
    $('filler').textContent = '';
    addMsg('tool', 'Przerwano bieżącą odpowiedź.');
  });
});
$('btnMic').addEventListener('click', function () {
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    $('voiceNote').textContent = 'Ta przeglądarka nie wspiera rozpoznawania mowy (Web Speech). Dostępny jest tryb tekstowy oraz serwerowa transkrypcja Whisper, gdy Worker ma klucz Groq.';
    return;
  }
  if (state.recognition) { state.recognition.stop(); state.recognition = null; return; }
  var recognition = new SR();
  state.recognition = recognition;
  recognition.lang = 'pl-PL';
  recognition.interimResults = false;
  recognition.addEventListener('result', function (ev) {
    $('chatInput').value = ev.results[0][0].transcript;
    state.recognition = null;
    sendTurn();
  });
  recognition.addEventListener('end', function () { state.recognition = null; });
  recognition.addEventListener('error', function () {
    state.recognition = null;
    $('voiceNote').textContent = 'Rozpoznawanie mowy przeglądarki zgłosiło błąd.';
  });
  recognition.start();
  $('voiceNote').textContent = 'Słucham… (głos przeglądarki, pl-PL)';
});

// ------------------------------------------------------------ telephony (honest status)
function refreshTelephony() {
  api('/v1/core/telephony').then(function (r) {
    if (r.status !== 200) { $('telephonyBox').innerHTML = '<span class="empty">Brak danych — sprawdź klucz API.</span>'; return; }
    if (r.body.status === 'telephony_unconfigured') {
      $('telephonyBox').innerHTML = '<span class="empty">Telefonia niedostępna — żadna integracja telefoniczna nie jest zarejestrowana dla tej organizacji, więc CORE nie ma żadnych danych o połączeniach. Zarejestruj integrację ze statusem połączeń (tool_name: telephony_call_status), aby tu widzieć prawdziwe zdarzenia. Połączeń 24/7 nie prowadzi przeglądarka — od tego jest mostek SIP po stronie integracji.</span>';
      return;
    }
    var html = '<div class="kv"><span>Integracje telefoniczne</span><b>' + (r.body.integrations || []).length + '</b></div>';
    (r.body.recent_calls || []).forEach(function (c) {
      html += '<div class="kv"><span>' + esc(c.tool_name) + ' · ' + esc(c.created_at) + '</span><b>' + esc(c.status) + (c.http_status != null ? ' · HTTP ' + c.http_status : '') + '</b></div>';
    });
    if (!r.body.recent_calls || r.body.recent_calls.length === 0) html += '<div class="empty">Brak zarejestrowanych wywołań integracji telefonicznych.</div>';
    $('telephonyBox').innerHTML = html;
  });
}

// ------------------------------------------------------------ numbers (CF-15: automated provisioning)
function refreshNumbers() {
  api('/v1/core/numbers').then(function (r) {
    if (r.status !== 200) { $('numbersBox').innerHTML = '<span class="empty">Brak danych — sprawdź klucz API.</span>'; return; }
    var d = r.body;
    var s = d.settings || {};
    $('numRequireApproval').checked = !!s.require_approval;
    $('numAutoProvision').checked = !!s.auto_provision_users;
    $('numAutoRenew').checked = !!s.auto_renew;
    $('numBudget').value = s.monthly_budget_minor != null ? String(Math.round(s.monthly_budget_minor / 100)) : '';
    $('numSip').value = s.sip_id || '';
    var html = '';
    html += kv('Dostawca', d.provider + ' — ' + d.status);
    html += kv('Wydatki miesięczne (znane)', (d.monthly_spend_minor / 100).toFixed(2) + ' ' + esc(s.currency || 'PLN'));
    html += kv('Numery wygasające w 7 dni', d.expiring_soon);
    if (d.status === 'unconfigured') {
      html += '<div class="empty">Centrala Zadarma nie jest jeszcze podłączona (brak kluczy API po stronie serwera). Rejestr i ustawienia działają, ale żaden zakup się nie wykona.</div>';
    }
    (d.numbers || []).forEach(function (n) {
      html += '<div class="kv"><span>' + esc(n.number) + ' · ' + esc(n.role) + (n.person_id ? ' · ' + esc(n.person_id) : '') + '</span><b>' + esc(n.status) + (n.period_end ? ' · do ' + esc(String(n.period_end).slice(0, 10)) : '') + '</b></div>';
    });
    if (!d.numbers || d.numbers.length === 0) html += '<div class="empty">Brak numerów w rejestrze tej organizacji.</div>';
    (d.orders || []).slice(0, 8).forEach(function (o) {
      html += '<div class="kv"><span>Zamówienie ' + esc(o.kind) + (o.number ? ' · ' + esc(o.number) : '') + ' · ' + esc(o.created_at) + '</span><b>' + esc(o.status) + (o.error ? ' · ' + esc(o.error) : '') + '</b></div>';
    });
    $('numbersBox').innerHTML = html;
    maybeCelebrateNumbers(d.numbers || []);
  });
}
$('btnBuyMain').addEventListener('click', function () {
  api('/v1/core/numbers/orders', { method: 'POST', body: JSON.stringify({ role: 'core_main' }) }).then(function (r) {
    $('numbersNote').textContent = r.status === 409
      ? 'Telefonia nieskonfigurowana — najpierw podłącz centralę Zadarma, zanim kupisz numer.'
      : 'Wynik: ' + (r.body.outcome || ('HTTP ' + r.status)) + (r.body.outcome === 'pending_approval' ? ' — zamówienie czeka w „Potwierdzeniach".' : '');
    refreshNumbers();
    if (typeof refreshApprovals === 'function') refreshApprovals();
  });
});
$('btnSyncNumbers').addEventListener('click', function () {
  api('/v1/core/numbers/sync', { method: 'POST', body: '{}' }).then(function (r) {
    $('numbersNote').textContent = r.status === 200
      ? 'Synchronizacja: zaimportowano ' + r.body.imported + ', odświeżono ' + r.body.refreshed + ', dostawca raportuje ' + r.body.total_reported + ' numerów.'
      : 'Synchronizacja niedostępna: ' + errText(r.body, r.status);
    refreshNumbers();
  });
});
$('btnRenewScan').addEventListener('click', function () {
  api('/v1/core/numbers/renew', { method: 'POST', body: '{}' }).then(function (r) {
    $('numbersNote').textContent = r.status === 200
      ? 'Skan odnowień: wygasa ' + r.body.expiring + ', utworzono zamówień przedłużenia: ' + r.body.renewal_orders_created + ', wymaga decyzji: ' + (r.body.needs_attention || []).length + '.'
      : 'Skan niedostępny: ' + errText(r.body, r.status);
    refreshNumbers();
  });
});
// CF-20: settings save themselves — flipping a switch or leaving
// a field IS the confirmation (one tap), the button stays as an
// explicit alternative. Programmatic fills in refreshNumbers do
// not fire 'change', so this cannot loop.
function saveNumSettings() {
  var budget = $('numBudget').value.trim();
  var patch = {
    require_approval: $('numRequireApproval').checked,
    auto_provision_users: $('numAutoProvision').checked,
    auto_renew: $('numAutoRenew').checked,
    monthly_budget_minor: budget === '' ? null : Math.round(Number(budget) * 100),
    sip_id: $('numSip').value.trim() === '' ? null : $('numSip').value.trim(),
  };
  api('/v1/core/numbers/settings', { method: 'PUT', body: JSON.stringify(patch) }).then(function (r) {
    $('numbersNote').textContent = r.status === 200 ? 'Ustawienia numerów zapisane.' : 'Błąd zapisu: ' + errText(r.body, r.status);
    refreshNumbers();
  });
}
$('btnSaveNumSettings').addEventListener('click', saveNumSettings);
['numRequireApproval', 'numAutoProvision', 'numAutoRenew', 'numBudget', 'numSip'].forEach(function (id) {
  $(id).addEventListener('change', saveNumSettings);
});

// ------------------------------------------------------------ Mission Control
function kv(label, value) {
  return '<div class="kv"><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
}
function mcCard(title, section, inner, cls) {
  var body = section && section.has_data ? inner : '<div class="empty">brak danych w tej sekcji</div>';
  return '<div class="card' + (cls ? ' ' + cls : '') + '"><h2>' + esc(title) + '</h2>' + body + '</div>';
}
// ------------------------------------------------------------ CF-22 WOW: LEARN impulse + mission constellation
// Moment 8 (UI_SYSTEM §11): when a NEW hourly LEARN cycle has
// actually WRITTEN new findings (findings_new > 0 in the real
// Mission Control aggregate), one light impulse travels the
// signal line. Baseline rule, same as the number celebration:
// the first observation only records the current cycle — history
// never replays. A cycle that wrote nothing fires nothing.
function maybeLearnImpulse(learn) {
  if (!learn || !learn.hour_key) return;
  try {
    var seen = localStorage.getItem('core.learnImpulseSeen');
    if (seen === null) { localStorage.setItem('core.learnImpulseSeen', learn.hour_key); return; }
    if (seen === learn.hour_key) return;
    localStorage.setItem('core.learnImpulseSeen', learn.hour_key);
    if (!(learn.findings_new > 0)) return;
    signalState.impulseUntil = Date.now() + 1600;
    document.querySelectorAll('.sig-wrap').forEach(function (w) { w.classList.add('learn-impulse'); });
    if (signalState.impulseTimer) clearInterval(signalState.impulseTimer);
    signalState.impulseTimer = setInterval(function () {
      drawSignals();
      if (Date.now() >= signalState.impulseUntil) {
        clearInterval(signalState.impulseTimer);
        signalState.impulseTimer = null;
        document.querySelectorAll('.sig-wrap').forEach(function (w) { w.classList.remove('learn-impulse'); });
        drawSignals();
      }
    }, 60);
    drawSignals();
  } catch (e) { /* storage unavailable — no impulse, no error */ }
}
// Moment 9: a mission that newly reaches status 'done' draws
// its constellation in Mission Control — the stars are the
// mission's REAL findings (/v1/findings?mission_id=), connected
// in creation order. Once per mission (ids persist locally);
// the first fetch only sets the baseline.
function maybeConstellation() {
  api('/v1/missions').then(function (r) {
    if (r.status !== 200 || !r.body.items) return;
    var done = r.body.items.filter(function (m) { return m.status === 'done'; });
    var ids = done.map(function (m) { return m.id; });
    var raw = null;
    try { raw = localStorage.getItem('core.constellationSeen'); } catch (e) { /* no storage */ }
    if (raw === null) {
      try { localStorage.setItem('core.constellationSeen', JSON.stringify(ids)); } catch (e) { /* no storage */ }
      return;
    }
    var seen = [];
    try { seen = JSON.parse(raw); } catch (e) { /* corrupted baseline resets silently */ }
    var fresh = done.filter(function (m) { return seen.indexOf(m.id) < 0; });
    if (!fresh.length) return;
    try { localStorage.setItem('core.constellationSeen', JSON.stringify(seen.concat(ids.filter(function (id) { return seen.indexOf(id) < 0; })))); } catch (e) { /* no storage */ }
    var mission = fresh[0];
    api('/v1/findings?mission_id=' + encodeURIComponent(mission.id)).then(function (fr) {
      var findings = (fr.status === 200 && fr.body.items) ? fr.body.items : [];
      renderConstellation(mission, findings);
    });
  });
}
function renderConstellation(mission, findings) {
  var box = $('missionConstellation');
  if (!box) return;
  $('constellationTitle').textContent = 'Konstelacja misji: ' + (mission.title || 'misja ukończona');
  var stars = findings.slice(0, 8);
  var W = 640, H = 150, pad = 46;
  var n = Math.max(1, stars.length);
  var pts = stars.map(function (f, i) {
    var x = stars.length === 1 ? W / 2 : pad + (W - 2 * pad) * (i / (stars.length - 1));
    var y = 62 + Math.sin(i * 1.35) * 26;
    return { x: x, y: y, label: String(f.title || f.kind || 'ustalenie') };
  });
  if (stars.length === 0) pts = [{ x: W / 2, y: 62, label: mission.title || 'misja' }];
  var links = '';
  for (var i = 1; i < pts.length; i++) links += '<line class="c-link" x1="' + pts[i - 1].x + '" y1="' + pts[i - 1].y + '" x2="' + pts[i].x + '" y2="' + pts[i].y + '" />';
  var nodes = pts.map(function (p) {
    var label = p.label.length > 22 ? p.label.slice(0, 21) + '…' : p.label;
    return '<circle class="c-star" cx="' + p.x + '" cy="' + p.y + '" r="4.5" /><text class="c-label" x="' + p.x + '" y="' + (p.y + 24) + '">' + esc(label) + '</text>';
  }).join('');
  var extra = findings.length > stars.length ? '<text class="c-label" x="' + (W - 30) + '" y="20">+' + (findings.length - stars.length) + ' ustaleń</text>' : '';
  $('constellationBody').innerHTML = '<svg class="constellation" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Konstelacja ustaleń ukończonej misji">' + links + nodes + extra + '</svg>';
  box.hidden = false;
}
function refreshMission() {
  api('/v1/mission-control').then(function (r) {
    if (r.status !== 200) { $('missionGrid').innerHTML = '<div class="card">' + (key() ? '<span class="empty">Brak danych — ' + esc(errText(r.body, r.status)) + '</span>' : loginEncouragement()) + '</div>'; return; }
    var d = r.body;
    $('missionMeta').textContent = 'wygenerowano: ' + d.generated_at;
    setSignalShape(buildSignalShape(d));
    maybeLearnImpulse(d.learn);
    maybeConstellation();
    var html = '';
    html += mcCard('Piramida agentów', d.pyramid,
      kv('Agenci (worker/supervisor/coordinator)', d.pyramid.agents_by_tier.worker + ' / ' + d.pyramid.agents_by_tier.supervisor + ' / ' + d.pyramid.agents_by_tier.coordinator) +
      kv('Otwarte findings', d.pyramid.findings_open) +
      kv('Misje w toku', d.pyramid.missions_in_progress) +
      kv('Kroki czekające na approval', d.pyramid.steps_waiting_approval));
    var tiers = d.budgets.neurons.tiers.map(function (t) { return t.tier + ': ' + (t.used_neurons + t.reserved_neurons) + '/' + t.budget_neurons; }).join(' · ');
    var govLevel = d.budgets.d1_writes && d.budgets.d1_writes.level;
    html += mcCard('Budżety', d.budgets,
      kv('Neurony (' + d.budgets.neurons.day + ', ' + d.budgets.neurons.status + ')', tiers) +
      kv('Kroki Workflow', d.budgets.workflow_steps.used + '/' + d.budgets.workflow_steps.limit) +
      kv('Operacje kolejki', d.budgets.queue_ops.reserved + '/' + d.budgets.queue_ops.limit) +
      kv('Zapisy D1 (governor CF-12)', d.budgets.d1_writes && d.budgets.d1_writes.writes !== undefined ? d.budgets.d1_writes.writes + '/' + d.budgets.d1_writes.limit + ' · poziom: ' + d.budgets.d1_writes.level : 'niedostępne'),
      (govLevel === 'alert_90' || govLevel === 'exhausted') ? 'alert-glow' : '');
    html += mcCard('Prognozy FORECAST', d.forecasts,
      kv('Otwarte', d.forecasts.open) + kv('Rozliczone', d.forecasts.settled) +
      kv('Kalibracja', d.forecasts.accuracy.note || ''));
    html += mcCard('Forteca egress (24 h)', d.fortress,
      kv('Dozwolone/ukończone', (d.fortress.by_outcome.authorized || 0) + (d.fortress.by_outcome.completed || 0)) +
      kv('Zablokowane', d.fortress.blocked) + kv('Nieudane', d.fortress.by_outcome.failed || 0));
    html += mcCard('CORE', d.core,
      kv('Agenci', d.core.agents_active + ' · ' + d.core.monthly_price_pln_gross + ' zł brutto') +
      kv('Minuty', d.core.minutes.remaining + '/' + d.core.minutes.limit) +
      kv('Sesje (24 h)', d.core.sessions_24h) +
      kv('Integracje aktywne', d.core.integrations.active + '/' + d.core.integrations.total) +
      kv('Oczekujące potwierdzenia', d.core.pending_approvals));
    html += mcCard('DREAMS', d.dreams,
      kv('Ostatni przebieg', d.dreams.last_run ? d.dreams.last_run.run_date + ' · ' + d.dreams.last_run.status : '—') +
      kv('Propozycje czekające', d.dreams.proposals_waiting) +
      kv('Ostatni brief', d.dreams.latest_brief ? d.dreams.latest_brief.brief_date + ' · ' + d.dreams.latest_brief.status : '—'));
    html += mcCard('Cykl uczenia LEARN (co godzinę)', d.learn ? { has_data: true } : null,
      d.learn ? kv('Ostatni cykl', d.learn.hour_key + ' · ' + d.learn.status) +
        kv('Nowe ustalenia', d.learn.findings_new) +
        kv('Fakty o ludziach: zastosowane / propozycje', d.learn.facts_applied + ' / ' + d.learn.facts_proposed) : kv('Stan', 'brak cykli — pierwszy ruszy z cronem'));
    html += mcCard('Watch i push', d.watch,
      kv('Cele watch', JSON.stringify(d.watch.targets_by_status)) +
      kv('Nieprzeczytane alerty', d.watch.alerts_unread) +
      kv('Push', d.watch.push_status));
    $('missionGrid').innerHTML = html;
  });
}
$('btnMissionRefresh').addEventListener('click', refreshMission);

// ------------------------------------------------------------ approvals
// WYGLĄD (0.33): szczegóły decyzji jako czytelne pary klucz: wartość,
// nie surowy JSON w tabeli decyzyjnej właściciela.
function fmtDetail(d) {
  if (d == null) return '—';
  if (typeof d !== 'object') return String(d);
  var parts = [];
  Object.keys(d).forEach(function (k) {
    var v = d[k];
    parts.push(k + ': ' + (v && typeof v === 'object' ? JSON.stringify(v) : String(v)));
  });
  return parts.length ? parts.join(' · ') : '—';
}
function refreshApprovals() {
  api('/v1/approvals').then(function (r) {
    if (r.status !== 200) { $('apprList').innerHTML = key() ? '<span class="empty">Brak danych — ' + esc(errText(r.body, r.status)) + '</span>' : loginEncouragement(); return; }
    var items = r.body.items || [];
    refreshApprovalPill();
    if (items.length === 0) { $('apprList').innerHTML = '<span class="empty">Brak akcji oczekujących na potwierdzenie.</span>'; return; }
    // Wybór sędziego CORE (pokaz AXUI, 2026-12-18): karta decyzji wariant A
    // „Wniosek na górze" — najpierw wniosek (tytuł akcji), potem rodzaj
    // i szczegóły, na dole przyciski decyzji. Zastępuje tabelę decyzyjną.
    var html = '';
    items.forEach(function (a) {
      html += '<div class="decision-card"><p class="decision-conclusion">' + esc(a.title) + '</p>' +
        '<p class="muted">' + esc(a.kind) + '</p><p>' + esc(fmtDetail(a.detail)) + '</p>' +
        '<div class="row"><button class="act" data-approve="' + a.id + '">Zatwierdź</button> <button class="danger" data-reject="' + a.id + '">Odrzuć</button></div></div>';
    });
    $('apprList').innerHTML = html;
    $('apprList').querySelectorAll('[data-approve]').forEach(function (b) {
      b.addEventListener('click', function () { resolveApproval(b.getAttribute('data-approve'), 'approved'); });
    });
    $('apprList').querySelectorAll('[data-reject]').forEach(function (b) {
      b.addEventListener('click', function () { resolveApproval(b.getAttribute('data-reject'), 'rejected'); });
    });
  });
}
function resolveApproval(id, decision) {
  api('/v1/approvals/' + id + '/resolve', { method: 'POST', body: JSON.stringify({ decision: decision }) }).then(function (r) {
    if (r.status !== 200) alert('Nie udało się rozstrzygnąć: ' + errText(r.body, r.status));
    else flashSeal($('apprSeal'), 'Pieczęć świetlna: decyzja „' + (decision === 'approved' ? 'zatwierdzono' : 'odrzucono') + '" zapisana w łańcuchu audytu.');
    refreshApprovals();
  });
}
$('btnApprRefresh').addEventListener('click', refreshApprovals);

// ------------------------------------------------------------ counter
function poolBar(prefix, p) {
  $(prefix + 'Left').textContent = p.remaining;
  $(prefix + 'Detail').textContent = 'zużyte ' + p.used_total + ' z ' + p.limit_total + ' minut (agenci: ' + p.agent_used + '/' + p.agent_limit + ' · pakiet: ' + p.pack_used + '/' + p.pack_limit + ')';
  $(prefix + 'Bar').style.width = (p.limit_total > 0 ? Math.round(100 * p.remaining / p.limit_total) : 0) + '%';
  // LUMEN: a pool at <= 15% turns warm — light carries the meaning.
  $(prefix + 'Bar').classList.toggle('low', p.limit_total > 0 && p.remaining / p.limit_total <= 0.15);
}
function refreshCounter() {
  api('/v1/core/balance').then(function (r) {
    if (r.status !== 200) { $('landDetail').textContent = noDataText(); return; }
    poolBar('land', r.body.pools.landline);
    poolBar('mob', r.body.pools.mobile);
    $('agentsCount').textContent = r.body.agents_active;
    $('agentsCost').textContent = r.body.monthly_price_pln_gross;
  });
  api('/v1/core/agents').then(function (r) {
    if (r.status !== 200) return;
    var html = '<table><tr><th>Agent</th><th>Pakiet minut</th><th>Płatność</th><th>Aktywacja</th></tr>';
    (r.body.items || []).forEach(function (a) {
      html += '<tr><td>' + esc(a.label) + '</td><td>' + a.landline_minutes_package + ' stacj. + ' + a.mobile_minutes_package + ' kom.</td><td>' + esc(a.payment_status) + '</td><td>' + esc(a.activation) + '</td></tr>';
    });
    $('agentsList').innerHTML = html + '</table>';
  });
  api('/v1/core/minute-packs').then(function (r) {
    if (r.status !== 200) return;
    var items = r.body.items || [];
    if (!items.length) { $('packsList').innerHTML = '<span class="meta">Brak dokupionych pakietów.</span>'; return; }
    var html = '<table><tr><th>Pakiet</th><th>Komórkowe</th><th>Stacjonarne</th><th>Cena</th><th>Płatność</th></tr>';
    items.forEach(function (p) {
      html += '<tr><td>' + esc(p.id.slice(0, 8)) + '</td><td>' + p.mobile_minutes + ' min</td><td>' + p.landline_minutes + ' min</td><td>' + p.price_pln_gross + ' zł brutto</td><td>' + esc(p.payment_status) + '</td></tr>';
    });
    $('packsList').innerHTML = html + '</table>';
  });
  refreshTest();
}
// CF-20: purchases go through Stripe Checkout when the server
// has Stripe configured — the browser is redirected to Stripe and
// activation happens only after the verified webhook. When the
// server answers payment_unconfigured, the legacy manual path
// below runs and the note says so, as before.
function buyViaCheckout(checkoutPath, noteEl, fallback) {
  api(checkoutPath, { method: 'POST', body: '{}' }).then(function (r) {
    if (r.status === 201 && r.body.checkout_url) {
      $(noteEl).textContent = 'Przekierowuję do bezpiecznej płatności Stripe… Po opłaceniu agent/pakiet włączy się sam.';
      location.href = r.body.checkout_url;
      return;
    }
    if (r.status === 409 && r.body.error && r.body.error.code === 'payment_unconfigured') { fallback(); return; }
    $(noteEl).textContent = 'Błąd: ' + errText(r.body, r.status);
  });
}
$('btnBuy').addEventListener('click', function () {
  buyViaCheckout('/v1/core/agents/checkout', 'buyNote', function () {
    api('/v1/core/agents', { method: 'POST', body: JSON.stringify({ label: 'Agent CORE' }) }).then(function (r) {
      $('buyNote').textContent = r.status === 201
        ? 'Dodano agenta: +60 minut stacjonarnych i +60 komórkowych, +99 zł brutto/mies. Płatność: aktywacja manualna (system płatności niedostępny).'
        : 'Błąd: ' + errText(r.body, r.status);
      refreshCounter();
      refreshMinutesPill();
    });
  });
});
$('btnBuyPack').addEventListener('click', function () {
  buyViaCheckout('/v1/core/minute-packs/checkout', 'packNote', function () {
    api('/v1/core/minute-packs', { method: 'POST', body: '{}' }).then(function (r) {
      $('packNote').textContent = r.status === 201
        ? 'Dokupiono pakiet: +200 minut komórkowych i +100 stacjonarnych za 49 zł brutto. Płatność: aktywacja manualna (system płatności niedostępny).'
        : 'Błąd: ' + errText(r.body, r.status);
      refreshCounter();
      refreshMinutesPill();
    });
  });
});

// ------------------------------------------------------------ test plan (CF-23)
// 15 PLN gross / 30 days / 30 AI queries a day, a number through
// the CF-15 workflow, and the 5 PLN / +7 days number top-up. The
// learning consent is the buyer's own checkbox, sent verbatim —
// never defaulted on.
function refreshTest() {
  api('/v1/core/test').then(function (r) {
    if (r.status !== 200) { $('testStatus').innerHTML = noDataHtml(); return; }
    var t = r.body;
    var html = '';
    if (t.active && t.plan) {
      html += '<div class="kv"><span>Test aktywny do ' + esc(String(t.plan.ends_at).slice(0, 10)) + ' (zostało ' + t.plan.days_left + ' dni)</span><b>' + t.queries_today + '/' + t.daily_query_limit + ' zapytań dziś</b></div>';
      html += '<div class="kv"><span>Uczenie się na tym koncie</span><b>' + (t.plan.learning_consent ? 'zgoda wyrażona — CORE uczy się na tym koncie' : 'bez zgody — CORE nie uczy się na tym koncie') + '</b></div>';
      html += '<div class="kv"><span>Numer testu</span><b>' + (t.number ? esc(t.number.number) + ' · ' + esc(t.number.status) : esc(t.telephony_status)) + '</b></div>';
      $('testTopupRow').hidden = false;
    } else {
      html = '<span class="meta">Brak aktywnego testu. Pełny agent: 99 zł brutto/mies., bez dziennego limitu zapytań, pule minut odnawiane co miesiąc.</span>';
      $('testTopupRow').hidden = true;
    }
    $('testStatus').innerHTML = html;
    if (t.number) maybeCelebrateNumbers([t.number]);
  });
}
$('btnBuyTest').addEventListener('click', function () {
  var consent = $('testLearnConsent').checked;
  api('/v1/core/test/checkout', { method: 'POST', body: JSON.stringify({ learning_consent: consent }) }).then(function (r) {
    if (r.status === 201 && r.body.checkout_url) {
      $('testNote').textContent = 'Przekierowuję do bezpiecznej płatności Stripe… Po opłaceniu test włączy się sam.';
      location.href = r.body.checkout_url;
      return;
    }
    if (r.status === 409 && r.body.error && r.body.error.code === 'payment_unconfigured') {
      api('/v1/core/test', { method: 'POST', body: JSON.stringify({ learning_consent: consent }) }).then(function (r2) {
        $('testNote').textContent = r2.status === 201
          ? 'Test aktywowany ręcznie (płatność niedostępna): 30 dni, maks. 30 zapytań AI dziennie, numer zgłoszony do workflow numerów.'
          : 'Błąd: ' + errText(r2.body, r2.status);
        refreshTest();
      });
      return;
    }
    $('testNote').textContent = 'Błąd: ' + errText(r.body, r.status);
  });
});
$('btnTopup').addEventListener('click', function () {
  buyViaCheckout('/v1/core/test/topup/checkout', 'topupNote', function () {
    api('/v1/core/test/topup', { method: 'POST', body: '{}' }).then(function (r) {
      $('topupNote').textContent = r.status === 201
        ? 'Doładowano: +7 dni testu i numeru (aktywacja manualna — płatność niedostępna).'
        : 'Błąd: ' + errText(r.body, r.status);
      refreshTest();
    });
  });
});

// ------------------------------------------------------------ WOW: number materialization (CF-23, UI_SYSTEM §11)
// A REAL number assignment (a phone_numbers row this browser has
// never seen) materializes on the CORE signal line: the line draws
// itself and the digits appear one by one. Once per purchase —
// celebrated ids persist in localStorage, and the very first fetch
// only sets the baseline, so an old number never replays the show.
// prefers-reduced-motion gets the static version (CSS).
function maybeCelebrateNumbers(numbers) {
  try {
    var raw = localStorage.getItem('core.celebratedNumbers');
    var current = (numbers || []).filter(function (n) { return n && n.id && (n.status === 'active' || n.status === 'provisioning'); });
    var ids = current.map(function (n) { return n.id; });
    if (raw === null) {
      localStorage.setItem('core.celebratedNumbers', JSON.stringify(ids));
      return;
    }
    var seen = JSON.parse(raw);
    var fresh = current.filter(function (n) { return seen.indexOf(n.id) < 0; });
    if (fresh.length === 0) return;
    localStorage.setItem('core.celebratedNumbers', JSON.stringify(seen.concat(ids.filter(function (id) { return seen.indexOf(id) < 0; }))));
    showNumberWow(fresh[fresh.length - 1].number);
  } catch (e) { /* storage unavailable — no celebration, no error */ }
}
function showNumberWow(number) {
  var box = $('wowNumber');
  if (!box || !number) return;
  var digits = $('wowDigits');
  digits.innerHTML = '';
  String(number).split('').forEach(function (ch, i) {
    var s = document.createElement('span');
    s.className = 'wow-digit';
    s.textContent = ch === ' ' ? ' ' : ch;
    s.style.animationDelay = (0.3 + i * 0.09) + 's';
    digits.appendChild(s);
  });
  box.hidden = false;
  box.classList.remove('show');
  void box.offsetWidth;
  box.classList.add('show');
  setTimeout(function () { box.classList.remove('show'); box.hidden = true; }, 6500);
}

// ------------------------------------------------------------ presets (CF-12)
function refreshPresets() {
  api('/v1/core/presets').then(function (r) {
    if (r.status !== 200) { $('presetList').innerHTML = noDataHtml(); return; }
    var items = r.body.items || [];
    if (!items.length) { $('presetList').innerHTML = '<span class="empty">Brak presetów.</span>'; return; }
    var html = '';
    items.forEach(function (p, idx) {
      var act = p.activation;
      var status = act ? act.status : 'nieaktywny';
      html += '<div class="row" style="align-items:flex-start;margin-bottom:10px"><div class="grow">'
        + '<b>' + esc(p.name) + '</b> <span class="meta">(' + esc(p.tool_name) + ' · ' + esc(p.method) + ')</span><br>'
        + '<span class="meta">' + esc(p.description) + '</span><br>'
        + '<span class="meta">Status: <b>' + esc(status) + '</b>'
        + (p.required_fields.length ? ' · wymaga: ' + p.required_fields.map(esc).join(', ') : '')
        + (p.required_secrets.length ? ' · sekret (nazwa): ' + p.required_secrets.map(esc).join(', ') : '')
        + '</span>'
        // CF-20: the secret NAME is data the preset itself declares,
        // so it arrives pre-filled — activation is one tap. The
        // endpoint stays empty unless the owner points the preset
        // at their own tool; empty means an honest unconfigured.
        + '<div class="row" style="margin-top:4px"><input class="grow" id="presetUrl' + idx + '" placeholder="Adres usługi (tylko dla własnych narzędzi)"><input class="grow" id="presetSecret' + idx + '" placeholder="Nazwa sekretu" value="' + esc(p.required_secrets && p.required_secrets.length ? p.required_secrets[0] : '') + '"><button class="act" data-preset="' + esc(p.preset_key) + '" data-idx="' + idx + '">Aktywuj</button></div>'
        + '</div></div>';
    });
    $('presetList').innerHTML = html;
    $('presetList').querySelectorAll('button[data-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        var idx = b.getAttribute('data-idx');
        var body = {};
        var url = $('presetUrl' + idx).value.trim();
        var secret = $('presetSecret' + idx).value.trim();
        if (url) body.endpoint_url = url;
        if (secret) body.auth_secret_name = secret;
        api('/v1/core/presets/' + b.getAttribute('data-preset') + '/activate', { method: 'POST', body: JSON.stringify(body) }).then(function (r) {
          if (r.status === 201) {
            alert('Preset aktywowany. Status konfiguracji: ' + r.body.configuration_status + (r.body.missing_requirements && r.body.missing_requirements.length ? ' (brakuje: ' + r.body.missing_requirements.join(', ') + ')' : ''));
          } else {
            alert('Błąd aktywacji: ' + errText(r.body, r.status));
          }
          refreshPresets();
          refreshIntegrations();
        });
      });
    });
  });
}
$('btnPresetRefresh').addEventListener('click', refreshPresets);

// ------------------------------------------------------------ integrations & apps
function refreshIntegrations() {
  refreshPresets();
  api('/v1/core/integrations').then(function (r) {
    if (r.status !== 200) { $('intList').innerHTML = noDataHtml(); return; }
    var items = r.body.items || [];
    // Applications: the distinct app_keys of the registry + '*' —
    // the PWA's context selector mirrors exactly this.
    var appKeys = {};
    items.forEach(function (i) { appKeys[i.app_key] = true; });
    var sel = $('appKeySel');
    var current = sel.value;
    sel.innerHTML = '<option value="*">* (wszystkie)</option>';
    Object.keys(appKeys).filter(function (k) { return k !== '*'; }).forEach(function (k) {
      var o = document.createElement('option');
      o.value = k; o.textContent = k;
      sel.appendChild(o);
    });
    sel.value = appKeys[current] ? current : '*';
    $('appsList').innerHTML = '<b>Podpięte aplikacje:</b> ' + ['*'].concat(Object.keys(appKeys).filter(function (k) { return k !== '*'; })).map(esc).join(', ');
    var filter = sel.value;
    var shown = filter === '*' ? items : items.filter(function (i) { return i.app_key === filter || i.app_key === '*'; });
    if (shown.length === 0) { $('intList').innerHTML = '<span class="empty">Brak zarejestrowanych integracji.</span>'; return; }
    var html = '<table><tr><th>Narzędzie</th><th>Aplikacja</th><th>Endpoint</th><th>Metoda</th><th>Status</th><th>Preset</th><th>Async</th><th>Approval</th><th>Filler</th></tr>';
    shown.forEach(function (i) {
      html += '<tr><td>' + esc(i.tool_name) + '</td><td>' + esc(i.app_key) + '</td><td>' + esc(i.endpoint_url) + '</td><td>' + esc(i.method) + '</td><td>' + esc(i.status) + '</td><td>' + esc(i.preset_key || '—') + '</td><td>' + (i.async_queue_after ? 'tak' : 'nie') + '</td><td>' + (i.requires_approval ? 'tak' : 'nie') + '</td><td>' + esc(i.filler_phrase || '—') + '</td></tr>';
    });
    $('intList').innerHTML = html + '</table>';
  });
}
// ------------------------------------------------------------ dokumenty (miejsce dokumentów ekosystemu)
// Lustro rejestrów wzorów SALDO i LEGAL z /v1/core/documents.
// Statusy są uczciwe: 'live' = katalog pobrany; 'auth_required' =
// rejestr za sesją tamtej aplikacji (pozycji nie wymyślamy);
// 'unavailable'/'error' = odczyt się nie udał. Generowanie
// dokumentów zostaje w rozmowie — ten widok nie ma formularza.
var DOC_STATUS_LABEL = {
  live: 'na żywo',
  auth_required: 'wymaga zalogowania w aplikacji',
  unavailable: 'niedostępny',
  error: 'błąd odczytu'
};
function refreshDocuments() {
  var box = $('docSources');
  if (!box) return;
  api('/v1/core/documents').then(function (r) {
    if (r.status !== 200) { box.innerHTML = noDataHtml(); return; }
    var sources = (r.body && r.body.sources) || [];
    if (!sources.length) { box.innerHTML = '<span class="empty">Brak rejestrów dokumentów.</span>'; return; }
    // Szkice wygenerowane rozmową (status 'generated'): osobna
    // karta, wyraźnie odróżniona od wzorów rejestrów — szkic CORE
    // powstaje tylko, gdy żaden wzór SALDO/LEGAL nie pokrywa
    // żądania; treść niesie oznaczenie wzoru roboczego i luki
    // [DO UZUPEŁNIENIA: …] wypisane wprost pod tytułem.
    var generated = (r.body && r.body.generated) || [];
    var genHtml = '';
    if (generated.length) {
      genHtml = '<div class="card"><span class="pill"><span class="dot"></span><b>CORE</b>&nbsp;szkice wygenerowane rozmową</span>'
        + '<div class="meta" style="margin-top:6px">Wzór roboczy do weryfikacji, nie porada prawna. Powstały z opisu w rozmowie, bo żaden wzór SALDO ani LEGAL nie pokrywał żądania.</div>'
        + generated.map(function (g) {
          var h = '<div style="margin-top:10px"><b>' + esc(g.title) + '</b> <span class="meta">(' + esc(g.doc_type) + ', ' + new Date(g.created_at).toLocaleString('pl-PL') + (g.model ? ', model: ' + esc(g.model) : '') + ')</span>';
          if (g.gaps && g.gaps.length) h += '<div class="meta">Do uzupełnienia: ' + g.gaps.map(esc).join('; ') + '</div>';
          h += '<details><summary class="meta">Treść szkicu</summary><pre style="white-space:pre-wrap">' + esc(g.content) + '</pre></details></div>';
          return h;
        }).join('') + '</div>';
    }
    box.innerHTML = genHtml + sources.map(function (s) {
      var dotCls = s.status === 'live' ? 'dot live' : 'dot';
      var html = '<div class="card"><span class="pill"><span class="' + dotCls + '"></span><b>' + esc(s.app) + '</b>&nbsp;' + esc(DOC_STATUS_LABEL[s.status] || s.status) + '</span>';
      html += ' <a class="meta" href="' + esc(s.app_url) + '" target="_blank" rel="noopener">' + esc(s.app_url) + '</a>';
      html += '<div class="meta" style="margin-top:6px">' + esc(s.note || '') + '</div>';
      if (s.items && s.items.length) {
        html += '<table><tr><th>Wzór</th><th>Kategoria</th><th>Podstawa</th><th>Pola</th></tr>';
        s.items.forEach(function (i) {
          html += '<tr><td>' + esc(i.name) + '</td><td>' + esc(i.category || '—') + '</td><td>' + esc(i.basis || '—') + '</td><td>' + (i.fields_count == null ? '—' : i.fields_count) + '</td></tr>';
        });
        html += '</table>';
      }
      return html + '</div>';
    }).join('');
    var meta = $('docMeta');
    if (meta && r.body.generated_at) meta.textContent = 'Stan rejestrów z ' + new Date(r.body.generated_at).toLocaleString('pl-PL') + '. Nowy dokument utworzysz w rozmowie z CORE.';
  }).catch(function () {
    box.innerHTML = '<span class="empty">Nie udało się pobrać rejestrów dokumentów.</span>';
  });
}
$('appKeySel').addEventListener('change', function () {
  $('fAppKey').value = $('appKeySel').value;
  if ($('view-integrations').classList.contains('on')) refreshIntegrations();
});
$('btnIntRefresh').addEventListener('click', refreshIntegrations);
$('btnIntAdd').addEventListener('click', function () {
  var schema;
  try { schema = JSON.parse($('fSchema').value); } catch (e) { $('intMsg').textContent = 'JSON Schema nie jest poprawnym JSON.'; return; }
  var body = {
    tool_name: $('fTool').value.trim(),
    app_key: $('fAppKey').value.trim() || '*',
    endpoint_url: $('fUrl').value.trim(),
    method: $('fMethod').value,
    filler_phrase: $('fFiller').value,
    parameters: schema,
    async_queue_after: $('fAsync').checked,
    requires_approval: $('fApproval').checked,
  };
  if ($('fSecret').value.trim()) body.auth_secret_name = $('fSecret').value.trim();
  api('/v1/core/integrations', { method: 'POST', body: JSON.stringify(body) }).then(function (r) {
    $('intMsg').textContent = r.status === 201 ? 'Zapisano.' : 'Błąd: ' + errText(r.body, r.status);
    if (r.status === 201) refreshIntegrations();
  });
});

// ------------------------------------------------------------ memory & logs
// WYGLĄD (0.33): status jako chip (.st w style.css) — klasa z nazwy
// statusu, nieznane statusy dostają neutralny chip bazowy.
function stChip(status) {
  return '<span class="st st-' + esc(status) + '">' + esc(status) + '</span>';
}
function renderMemoryInto(el, items) {
  if (!items || items.length === 0) { el.innerHTML = '<span class="empty">Brak wpisów.</span>'; return; }
  var html = '<table><tr><th>Rodzaj</th><th>Temat (subject_key)</th><th>Źródło</th><th>Status</th></tr>';
  items.forEach(function (m) {
    html += '<tr><td>' + esc(m.kind) + '</td><td>' + esc(m.subject_key) + '</td><td>' + esc(m.provenance ? m.provenance.source_kind : '') + '</td><td>' + stChip(m.status) + '</td></tr>';
  });
  el.innerHTML = html + '</table>';
}
function refreshMemory() {
  var subject = $('subjectSel').value;
  var path = '/v1/brain/memory?limit=50' + (subject ? '&subject_key=' + encodeURIComponent(subject) : '');
  api(path).then(function (r) {
    if (r.status !== 200) { $('memList').innerHTML = key() ? '<span class="empty">Brak danych — ' + esc(errText(r.body, r.status)) + '</span>' : loginEncouragement(); return; }
    var items = (r.body.data && r.body.data.items) || [];
    renderMemoryInto($('memList'), items);
    // Populate the subject selector from real subject_keys.
    var sel = $('subjectSel');
    var current = sel.value;
    var seen = {};
    items.forEach(function (m) { seen[m.subject_key] = true; });
    sel.innerHTML = '<option value="">— wszyscy —</option>';
    Object.keys(seen).forEach(function (s) {
      var o = document.createElement('option');
      o.value = s; o.textContent = s;
      sel.appendChild(o);
    });
    if (seen[current]) sel.value = current;
  });
}
function refreshSummaries() {
  api('/v1/brain/memory?limit=50&kind=session_fact').then(function (r) {
    if (r.status !== 200) { $('sumList').innerHTML = '<span class="empty">Brak danych.</span>'; return; }
    var items = (r.body.data && r.body.data.items) || [];
    if (items.length === 0) { $('sumList').innerHTML = '<span class="empty">Brak podsumowań sesji — fakty powstają tylko z jawnych ustaleń użytkownika („Zapamiętaj: …").</span>'; return; }
    var html = '<table><tr><th>Temat</th><th>Fakt z sesji</th><th>Status</th></tr>';
    items.forEach(function (m) {
      var content = m.content && typeof m.content === 'object' ? (m.content.text || '') : '';
      html += '<tr><td>' + esc(m.subject_key) + '</td><td>' + esc(content) + '</td><td>' + stChip(m.status) + '</td></tr>';
    });
    $('sumList').innerHTML = html + '</table>';
  });
}
function refreshLogs() {
  api('/v1/core/tool-calls').then(function (r) {
    if (r.status !== 200) { $('logList').innerHTML = '<span class="empty">Brak danych — sprawdź klucz API.</span>'; return; }
    if (!r.body.items || r.body.items.length === 0) { $('logList').innerHTML = '<span class="empty">Brak wywołań.</span>'; return; }
    var html = '<table><tr><th>Narzędzie</th><th>Status</th><th>HTTP</th><th>Czas</th></tr>';
    r.body.items.forEach(function (c) {
      html += '<tr><td>' + esc(c.tool_name) + '</td><td>' + stChip(c.status) + '</td><td>' + (c.http_status == null ? '—' : c.http_status) + '</td><td>' + (c.latency_ms == null ? '—' : c.latency_ms + ' ms') + '</td></tr>';
    });
    $('logList').innerHTML = html + '</table>';
  });
}
$('subjectSel').addEventListener('change', function () {
  if ($('view-memory').classList.contains('on')) refreshMemory();
});
$('btnMemRefresh').addEventListener('click', refreshMemory);
$('btnSumRefresh').addEventListener('click', refreshSummaries);
$('btnLogRefresh').addEventListener('click', refreshLogs);

// ------------------------------------------------------------ dreams & brief
function refreshBrief() {
  api('/v1/dreams/briefs/latest').then(function (r) {
    if (r.status === 404) { $('briefBox').innerHTML = '<span class="empty">Brak briefu — nocny cykl DREAMS jeszcze nie przebiegł.</span>'; return; }
    if (r.status !== 200) { $('briefBox').innerHTML = '<span class="empty">Brak danych — ' + esc(errText(r.body, r.status)) + '</span>'; return; }
    var b = (r.body.data && r.body.data.brief) || r.body.brief || {};
    var body = b.body || {};
    var html = kv('Data', b.brief_date) + kv('Status', b.status) +
      kv('Propozycje łącznie', body.proposals_total != null ? body.proposals_total : '—') +
      kv('Propozycje wg rodzaju', body.proposals_by_kind ? fmtDetail(body.proposals_by_kind) : '—') +
      kv('Alerty nieprzeczytane (24 h)', body.alerts ? body.alerts.unread_24h : '—');
    html += '<div class="row" style="margin-top:8px"><button class="ghost" id="btnBriefRead">Oznacz jako przeczytany</button></div>';
    $('briefBox').innerHTML = html;
    $('btnBriefRead').addEventListener('click', function () {
      api('/v1/dreams/briefs/' + b.id + '/read', { method: 'POST', body: '{}' }).then(refreshBrief);
    });
  });
}
function refreshDreams() {
  api('/v1/dreams/items?status=proposed').then(function (r) {
    if (r.status !== 200) { $('dreamList').innerHTML = '<span class="empty">Brak danych — ' + esc(errText(r.body, r.status)) + '</span>'; return; }
    var items = (r.body.data && r.body.data.items) || [];
    if (items.length === 0) { $('dreamList').innerHTML = '<span class="empty">Brak propozycji oczekujących na decyzję.</span>'; return; }
    var html = '<table><tr><th>Propozycja</th><th>Rodzaj</th><th>Decyzja</th></tr>';
    items.forEach(function (it) {
      html += '<tr><td>' + esc(it.title) + '</td><td>' + esc(it.kind) + '</td>' +
        '<td><button class="act" data-daccept="' + it.id + '">Akceptuj</button> <button class="danger" data-dreject="' + it.id + '">Odrzuć</button></td></tr>';
    });
    $('dreamList').innerHTML = html + '</table>';
    $('dreamList').querySelectorAll('[data-daccept]').forEach(function (b) {
      b.addEventListener('click', function () { decideDream(b.getAttribute('data-daccept'), 'accept'); });
    });
    $('dreamList').querySelectorAll('[data-dreject]').forEach(function (b) {
      b.addEventListener('click', function () { decideDream(b.getAttribute('data-dreject'), 'reject'); });
    });
  });
  api('/v1/dreams/runs').then(function (r) {
    if (r.status !== 200) return;
    var runs = (r.body.data && r.body.data.items) || [];
    if (runs.length === 0) { $('runList').innerHTML = '<span class="empty">Brak przebiegów nocnych.</span>'; return; }
    var html = '<table><tr><th>Data</th><th>Status</th><th>Start</th><th>Koniec</th></tr>';
    runs.forEach(function (run) {
      html += '<tr><td>' + esc(run.run_date) + '</td><td>' + esc(run.status) + '</td><td>' + esc(run.started_at) + '</td><td>' + esc(run.finished_at || '—') + '</td></tr>';
    });
    $('runList').innerHTML = html + '</table>';
  });
}
function decideDream(id, decision) {
  api('/v1/dreams/items/' + id + '/decide', { method: 'POST', body: JSON.stringify({ decision: decision }) }).then(function (r) {
    if (r.status !== 200) alert('Nie udało się zapisać decyzji: ' + errText(r.body, r.status));
    else flashSeal($('dreamSeal'), 'Pieczęć świetlna: decyzja „' + (decision === 'accept' ? 'akceptacja' : 'odrzucenie') + '" odnotowana w audycie — DREAMS niczego nie wykonał samodzielnie.');
    refreshDreams();
  });
}
$('btnBriefRefresh').addEventListener('click', refreshBrief);
$('btnDreamRefresh').addEventListener('click', refreshDreams);

// ------------------------------------------------------------ LUMEN signal (CF-13)
// The living brain-signal line: CORE's signature, drawn ONLY from
// the real Mission Control aggregate. The shape builder below is a
// pure, deterministic function of that aggregate — the same data
// always draws the same line, and no data draws a flat, dim line
// with a named empty state. Nothing here invents a wave.
function reducedMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}
// LUMEN-SIGNAL-BEGIN
function buildSignalShape(mc) {
  var N = 48;
  var flat = [];
  for (var i = 0; i < N; i++) flat.push(0.5);
  if (!mc || typeof mc !== 'object') return { hasData: false, points: flat, activity: 0, level: 0, accuracy: null };
  var pyramid = mc.pyramid || {};
  var forecasts = mc.forecasts || {};
  var core = mc.core || {};
  var fortress = mc.fortress || {};
  var watch = mc.watch || {};
  var hasData = !!(pyramid.has_data || forecasts.has_data || core.has_data || fortress.has_data || watch.has_data);
  if (!hasData) return { hasData: false, points: flat, activity: 0, level: 0, accuracy: null };
  var running = pyramid.missions_in_progress || 0;
  var findings = pyramid.findings_open || 0;
  var waiting = pyramid.steps_waiting_approval || 0;
  var sessions = core.sessions_24h || 0;
  var settled = forecasts.settled || 0;
  var open = forecasts.open || 0;
  // Forecast quality from settled FORECAST outcomes: 1 - mean
  // Brier, weighted by settled counts. No settled sample -> null
  // (the line does not pretend to a quality it has not measured).
  var accuracy = null;
  var byType = (forecasts.accuracy && forecasts.accuracy.by_task_type) || [];
  var wSum = 0;
  var bSum = 0;
  for (var t = 0; t < byType.length; t++) {
    if (byType[t].settled_count > 0 && typeof byType[t].mean_brier_score === 'number') {
      wSum += byType[t].settled_count;
      bSum += byType[t].settled_count * byType[t].mean_brier_score;
    }
  }
  if (wSum > 0) accuracy = 1 - bSum / wSum;
  // Pulse energy: what is running right now (missions, approvals
  // waiting, today's sessions) — zero activity means a calm line.
  var activity = Math.min(1, running * 0.3 + waiting * 0.15 + sessions * 0.02);
  // Baseline height: how much the brain is carrying (open findings
  // and forecasts) lifted by measured forecast quality.
  var level = 0.35 + 0.3 * Math.min(1, (findings + open) / 10) + (accuracy === null ? 0 : 0.35 * accuracy);
  // Frequencies and phase derive from the data itself, so a change
  // in the aggregate visibly changes the line.
  var f1 = 2 + (findings % 5);
  var f2 = 5 + (settled % 7);
  var ph = (running * 1.7 + waiting * 0.9) % 6.2832;
  var amp = 0.08 + 0.3 * Math.min(1, (running + findings + open) / 12);
  var pts = [];
  for (var j = 0; j < N; j++) {
    var x = j / (N - 1);
    var v = level
      + Math.sin(x * 6.2832 * f1 + ph) * amp * 0.6
      + Math.sin(x * 6.2832 * f2 + ph * 2) * amp * 0.4;
    pts.push(Math.max(0.04, Math.min(0.96, v)));
  }
  return { hasData: true, points: pts, activity: activity, level: level, accuracy: accuracy, mc: mc };
}
// LUMEN-SIGNAL-END
var signalState = { shape: null, phase: 0, timer: null, impulseUntil: 0, impulseTimer: null };
function drawSignal(canvas, shape) {
  if (!canvas || !shape) return;
  var w = canvas.clientWidth;
  var h = canvas.clientHeight;
  if (!w || !h) return; // hidden view — drawn when it becomes visible
  var dpr = window.devicePixelRatio || 1;
  var pw = Math.round(w * dpr);
  var ph2 = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph2) { canvas.width = pw; canvas.height = ph2; }
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  var hc = document.body.classList.contains('hc');
  var lightTheme = document.documentElement.dataset.theme === 'light';
  // CF-22: the signal line wears the registered CORE identity
  // (cosmic indigo, src/identity.ts) — accentLight on paper,
  // a lightened indigo on graphite.
  var sigColor = hc ? (lightTheme ? '#000000' : '#ffffff') : lightTheme ? '#3d348b' : '#c9c4ff';
  var flatColor = lightTheme ? '#9db2c4' : '#3a4353';
  var pts = shape.points;
  ctx.beginPath();
  for (var i = 0; i < pts.length; i++) {
    var x = (i / (pts.length - 1)) * w;
    var wave = (!reducedMotion() && shape.hasData) ? Math.sin(signalState.phase + i * 0.35) * 0.03 * shape.activity : 0;
    var v = Math.max(0.02, Math.min(0.98, pts[i] + wave));
    var y = h - v * h;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = shape.hasData ? sigColor : flatColor;
  // Wybór sędziego CORE (pokaz AXUI, 2026-12-18): linia sygnatury wariant B
  // „Po — węzeł sprawy": pełna grubość linii (2.2), wyraźny węzeł sprawy
  // na środku przebiegu i etykieta węzła pod linią (patrz setSignalShape).
  ctx.lineWidth = hc ? 3 : 2.2;
  ctx.shadowBlur = (!hc && shape.hasData && !reducedMotion()) ? 8 : 0;
  ctx.shadowColor = 'rgba(165,160,255,0.8)';
  ctx.stroke();
  ctx.shadowBlur = 0;
  // Węzeł sprawy: środek linii = miejsce bieżącej sprawy/decyzji.
  if (shape.hasData) {
    var midIdx = Math.floor((pts.length - 1) / 2);
    var midV = Math.max(0.02, Math.min(0.98, pts[midIdx]));
    ctx.beginPath();
    ctx.arc(w / 2, h - midV * h, hc ? 5 : 4.5, 0, 6.2832);
    ctx.fillStyle = sigColor;
    ctx.shadowBlur = hc ? 0 : 10;
    ctx.shadowColor = 'rgba(165,160,255,0.9)';
    ctx.fill();
    ctx.shadowBlur = 0;
  }
  // The leading point: the "now" end of the signal.
  var lastV = Math.max(0.02, Math.min(0.98, pts[pts.length - 1]));
  ctx.beginPath();
  ctx.arc(w - 2, h - lastV * h, hc ? 3.5 : 2.5, 0, 6.2832);
  ctx.fillStyle = shape.hasData ? sigColor : flatColor;
  ctx.fill();
  // CF-22 WOW moment 8: the LEARN impulse — ONE bright point
  // travelling the line, only while signalState.impulseUntil is
  // in the future (set exclusively by maybeLearnImpulse when a
  // NEW learn cycle with real findings was observed).
  if (signalState.impulseUntil && Date.now() < signalState.impulseUntil && shape.hasData) {
    var total = 1600;
    var p = 1 - Math.max(0, (signalState.impulseUntil - Date.now())) / total;
    var fx = p * (w - 4) + 2;
    var idx = Math.min(pts.length - 1, Math.max(0, Math.round(p * (pts.length - 1))));
    var fy = h - Math.max(0.02, Math.min(0.98, pts[idx])) * h;
    ctx.beginPath();
    ctx.arc(fx, fy, hc ? 4.5 : 3.5, 0, 6.2832);
    ctx.fillStyle = lightTheme ? '#3d348b' : '#efeaff';
    ctx.shadowBlur = hc ? 0 : 12;
    ctx.shadowColor = 'rgba(165,160,255,0.95)';
    ctx.fill();
    ctx.shadowBlur = 0;
  }
}
function drawSignals() {
  if (!signalState.shape) return;
  drawSignal($('sigChat'), signalState.shape);
  drawSignal($('sigMission'), signalState.shape);
}
function setSignalShape(shape) {
  signalState.shape = shape;
  // Wariant B „Po — węzeł sprawy": etykieta węzła z wartością z rekordów
  // Mission Control (sprawy czekające na decyzję), nie dekoracja.
  var label = shape.hasData
    ? 'Węzeł sprawy · sprawy do decyzji: ' + (((shape.mc && shape.mc.pyramid) || {}).steps_waiting_approval || 0)
    : 'Spokojnie — na razie nic się nie dzieje.';
  if ($('sigChatState')) $('sigChatState').textContent = label;
  if ($('sigMissionState')) $('sigMissionState').textContent = label;
  drawSignals();
  startSignalLoop();
}
function startSignalLoop() {
  if (signalState.timer) { clearInterval(signalState.timer); signalState.timer = null; }
  // The pulse runs only while something is actually running, the
  // tab is visible and the user has not asked for reduced motion.
  if (!signalState.shape || !signalState.shape.hasData || signalState.shape.activity <= 0 || reducedMotion()) return;
  signalState.timer = setInterval(function () {
    if (document.hidden) return;
    signalState.phase += 0.2 + signalState.shape.activity * 0.5;
    drawSignals();
  }, 150);
}
function refreshSignal() {
  api('/v1/mission-control').then(function (r) {
    setSignalShape(buildSignalShape(r.status === 200 ? r.body : null));
  });
}
window.addEventListener('resize', drawSignals);

// ------------------------------------------------------------ LUMEN seal & contrast
function flashSeal(el, text) {
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
  el.classList.remove('flash');
  // Restart the flash animation even on repeated decisions.
  void el.offsetWidth;
  if (!reducedMotion()) el.classList.add('flash');
}
function applyContrast() {
  var hc = false;
  try { hc = localStorage.getItem('core_hc') === '1'; } catch (e) { /* storage unavailable */ }
  document.body.classList.toggle('hc', hc);
  if ($('hcChk')) $('hcChk').checked = hc;
  drawSignals();
}


// ------------------------------------------------------------ admin (CF-16)
// Limity darmowych dostawców (rozszerzenie 2026-12-16): zużycie z
// licznika D1 strażnika (GET /v1/admin/free-quota) — zużyte /
// zostało / reset per dostawca, czerwony stan przy odcięciu, pod
// spodem rachunek dziennego budżetu i stan workflow wyczerpania.
// Tylko realne dane z endpointu; brak odpowiedzi = brak danych,
// nie wymyślone zero.
function refreshFreeQuota() {
  api('/v1/admin/free-quota').then(function (r) {
    var box = $('freeQuotaBox');
    if (!box) return;
    if (r.status !== 200) { box.textContent = 'Brak danych — sprawdź klucz API.'; return; }
    var d = r.body;
    var html = '';
    (d.providers || []).forEach(function (p) {
      var cut = p.blocked_until && new Date(p.blocked_until).getTime() > Date.now();
      var lim = p.limits || {};
      var parts = [];
      if (lim.rpm !== null && lim.rpm !== undefined) parts.push('minuta: ' + p.calls_last_minute + '/' + lim.rpm + ' (zostało ' + p.remaining_minute + ')');
      if (lim.rpd !== null && lim.rpd !== undefined) parts.push('doba: ' + p.calls_today + '/' + lim.rpd + ' (zostało ' + p.remaining_day + ')');
      if (parts.length === 0) parts.push('dziś: ' + p.calls_today + ' wywołań');
      parts.push('reset: ' + String(p.resets_at || '').replace('T', ' ').slice(0, 16) + ' UTC');
      var state = cut ? '<b style="color:var(--bad)">ODCIĘTY do resetu</b>' : '<b>w limicie</b>';
      html += '<div class="kv"><span>' + esc(p.provider) + ' · ' + parts.join(' · ') + '</span>' + state + '</div>';
    });
    var b = d.daily_budget;
    if (b) {
      var mid = (b.totals || []).filter(function (t) { return t.scenario === 'mid'; })[0];
      var low = (b.totals || []).filter(function (t) { return t.scenario === 'low'; })[0];
      var high = (b.totals || []).filter(function (t) { return t.scenario === 'high'; })[0];
      if (mid) html += kv('Dzienny budżet kolektywu', '≈ ' + mid.requests.toLocaleString('pl-PL') + ' zapytań / ≈ ' + mid.tokens.toLocaleString('pl-PL') + ' tokenów (scenariusz średni)' + (low && high ? ' · zakres: ' + low.tokens.toLocaleString('pl-PL') + '–' + high.tokens.toLocaleString('pl-PL') + ' tokenów' : ''));
      html += kv('Średnia zmierzona (licznik D1)', b.measured_avg_input_tokens_per_call !== null && b.measured_avg_input_tokens_per_call !== undefined ? b.measured_avg_input_tokens_per_call + ' tokenów wejścia na wywołanie (ostatnie 7 dób)' : 'brak danych — budżet liczony wyłącznie scenariuszami');
    }
    var g = d.degradation;
    if (g) {
      if (g.any_exhausted) {
        html += '<div class="kv"><span>workflow wyczerpania: aktywny · odcięci: ' + (g.exhausted || []).map(function (e) { return esc(e.provider); }).join(', ') + ' · najbliższy reset: ' + esc(String(g.next_reset_at || '').replace('T', ' ').slice(0, 16)) + ' UTC · misje w kolejce do resetu: ' + (g.deferred_missions || 0) + '</span><b style="color:var(--bad)">degradacja</b></div>';
      } else {
        html += kv('Workflow wyczerpania', 'nieaktywny · misje w kolejce do resetu: ' + (g.deferred_missions || 0) + ' · drabina: podłoga Workers AI → cache → reguły → kolejka misji (płatna trasa nigdy sama)');
      }
    }
    box.innerHTML = html || '<div class="empty">Brak danych licznika.</div>';
  });
}

function refreshAdmin() {
  refreshVoiceProfile();
  refreshReliability();
  refreshFreeQuota();
  api('/v1/admin/llm-optimizer').then(function (r) {
    var box = $('llmOptimizerBox');
    if (!box) return;
    if (r.status !== 200) { box.textContent = 'Brak danych — sprawdź klucz API.'; return; }
    var d = r.body;
    var html = '';
    var hot = (d.pools || []).filter(function (p) { return p.status !== 'ok'; });
    if (hot.length === 0) html += '<div class="kv"><span>Wszystkie pule w normie</span><b>ok</b></div>';
    html += hot.map(function (p) {
      return '<div class="kv"><span>' + esc(p.provider) + '/' + esc(p.model) + ' · dziś ' + p.calls_today + ' wywołań' + (p.pct_used !== null ? ' · ' + p.pct_used + '% puli' : '') + (p.cooldown_until ? ' · cooldown do ' + esc(p.cooldown_until) : '') + '</span><b>' + esc(p.status) + '</b></div>';
    }).join('');
    var pb = d.costs && d.costs.paid_budget;
    if (pb) html += kv('Budżet płatny', (pb.enabled ? 'włączony' : 'wyłączony') + ' · dziś $' + pb.spent_today_usd.toFixed(4) + ' · miesiąc $' + pb.spent_month_usd.toFixed(4) + ' / $' + pb.monthly_limit_usd + ' (zostało $' + pb.remaining_month_usd.toFixed(2) + ')');
    if (d.costs && d.costs.today) html += kv('Dziś', 'darmowe: ' + d.costs.today.free.calls + ' wywołań (wartość $' + d.costs.today.free.valueUsd.toFixed(4) + ') · płatne: ' + d.costs.today.paid.calls + ' wywołań ($' + d.costs.today.paid.costUsd.toFixed(4) + ')');
    var agents = (d.agents && d.agents.activity) || [];
    html += agents.slice(0, 5).map(function (a) { return '<div class="kv"><span>agent ' + esc(a.agent_name) + ' · ' + a.calls + ' wywołań · ' + a.tokens + ' tokenów</span><b>$' + Number(a.cost_usd || 0).toFixed(4) + '</b></div>'; }).join('');
    var stopped = (d.agents && d.agents.stopped_runs) || [];
    html += stopped.slice(0, 3).map(function (s) { return '<div class="kv"><span>STOP ' + esc(s.agent_name) + ' · ' + esc(s.run_id) + ' · ' + s.steps + ' kroków</span><b>' + esc(s.stop_reason || 'limit') + '</b></div>'; }).join('');
    var errs = d.recent_errors || [];
    html += errs.slice(0, 5).map(function (e) { return '<div class="kv"><span>' + esc(e.ts) + ' · ' + esc(e.provider) + '/' + esc(e.model) + ' · ' + esc(e.agent_name) + (e.http_status ? ' · HTTP ' + e.http_status : '') + '</span><b>' + esc((e.error_message || '').slice(0, 80)) + '</b></div>'; }).join('');
    box.innerHTML = html || '<div class="empty">Brak danych optymalizatora.</div>';
  });
  api('/v1/admin/strategies').then(function (r) {
    var box = $('strategiesBox');
    if (!box) return;
    if (r.status !== 200) { box.textContent = 'Brak danych — sprawdź klucz API.'; return; }
    var d = r.body;
    var html = '';
    if (!d.has_data) {
      html += '<div class="empty">Brak rozliczonych misji — pamięć strategii jest pusta. Pierwsze plany i prognozy pojawią się po pierwszych większych misjach.</div>';
    }
    html += kv('Misje w pamięci strategii', String(d.runs_total || 0) + ' · plany wstrzymane na bramce: ' + (d.held_for_approval || 0) + ' · odroczone poza szczyt: ' + ((d.deferred || []).length));
    (d.variants || []).forEach(function (v) {
      html += '<div class="kv"><span>' + esc(v.task_type) + ' · wariant ' + esc(v.variant) + (v.touches_rules ? ' · dotyka reguł (promocja tylko przez bramkę propozycji)' : '') + ' · wykonań: ' + v.runs + (v.success_rate !== null && v.success_rate !== undefined ? ' · skuteczność ' + Math.round(v.success_rate * 100) + '%' : '') + (v.avg_cost_usd !== null && v.avg_cost_usd !== undefined ? ' · śr. koszt $' + Number(v.avg_cost_usd).toFixed(4) : '') + '</span><b>' + esc(v.status) + '</b></div>';
    });
    (d.shadow || []).forEach(function (s) {
      html += '<div class="kv"><span>cień kontrfaktyczny: ' + esc(s.task_type) + '/' + esc(s.variant) + ' · próba ' + s.shadow_sample + (s.shadow_est_cost_avg !== null && s.shadow_est_cost_avg !== undefined ? ' · est. koszt $' + Number(s.shadow_est_cost_avg).toFixed(4) : '') + (s.promotable ? ' · spełnia bramki promocji' : ' · blokady: ' + (s.promotion_blockers || []).join('; ')) + '</span><b>' + (s.promotable ? 'gotowy do decyzji' : 'w cieniu') + '</b></div>';
      if (s.promotable) {
        html += '<div class="row"><button class="act" data-strategy-promote="' + esc(s.variant) + '" data-strategy-task="' + esc(s.task_type) + '">Awansuj wariant ' + esc(s.variant) + ' (' + esc(s.task_type) + ')</button></div>';
      }
    });
    if (d.savings && d.savings.has_data) {
      html += kv('Oszczędności (telemetria)', '$' + Number(d.savings.net_usd).toFixed(4) + ' na ' + d.savings.runs_counted + ' misjach — ' + d.savings.basis);
    } else if (d.savings) {
      html += kv('Oszczędności', 'brak licznika — ' + (d.savings.reason || 'za mało danych'));
    }
    var cal = (d.forecasts && d.forecasts.calibration) || {};
    Object.keys(cal).forEach(function (t) {
      var c = cal[t];
      html += '<div class="kv"><span>prognoza AI: ' + esc(t) + ' · rozliczonych ' + c.settled + ' · ocenionych ' + c.scored + (c.mean_brier !== null && c.mean_brier !== undefined ? ' · Brier ' + c.mean_brier : '') + '</span><b>' + (c.calibration_status === 'tracking' ? 'kalibracja śledzona' : 'za mało danych') + '</b></div>';
    });
    var pools = (d.forecasts && d.forecasts.pools) || [];
    pools.filter(function (p) { return !p.abstained; }).slice(0, 4).forEach(function (p) {
      html += '<div class="kv"><span>prognoza AI: pula ' + esc(p.provider) + (p.eta_hours !== null && p.eta_hours !== undefined ? ' · wyczerpanie za ~' + p.eta_hours + ' h' : ' · bez wyczerpania dziś') + '</span><b>' + (p.will_exhaust_today ? 'ryzyko dziś' : 'w normie') + '</b></div>';
    });
    if (d.context_cache) html += kv('Cache kontekstu (L1/L2)', 'trafień: ' + d.context_cache.hits + ' · sekcji: ' + d.context_cache.sections + ' · TTL ' + d.context_cache.ttl_seconds + ' s (L3/L4 zawsze na żywo)');
    box.innerHTML = html || '<div class="empty">Brak danych warstwy strategii.</div>';
    box.querySelectorAll('[data-strategy-promote]').forEach(function (b) {
      b.addEventListener('click', function () {
        $('strategiesMsg').textContent = 'Awansuję…';
        api('/v1/admin/strategies/promote', { method: 'POST', body: JSON.stringify({ task_type: b.getAttribute('data-strategy-task'), variant_key: b.getAttribute('data-strategy-promote') }) }).then(function (rr) {
          if (rr.status === 200 && rr.body.promoted) $('strategiesMsg').textContent = 'Wariant awansowany.';
          else if (rr.status === 200 && rr.body.proposal_id) $('strategiesMsg').textContent = 'Wariant dotyka reguł — utworzono propozycję w bramce PROPOSE → REVIEW → TEST → APPROVE (id: ' + rr.body.proposal_id + ').';
          else $('strategiesMsg').textContent = 'Promocja odrzucona przez bramki pomiarowe — szczegóły w karcie powyżej.';
          refreshAdmin();
        });
      });
    });
  });
  api('/v1/admin/credentials/zadarma').then(function (r) {
    if (r.status !== 200) { $('zadarmaCredBox').textContent = 'Brak danych — sprawdź klucz API.'; return; }
    var d = r.body;
    var html = '';
    if (d.configured) {
      html = kv('Status', 'configured — źródło: ' + (d.source === 'env' ? 'sekrety Workera' : 'panel admina') + ' · klucz …' + esc(d.key_last4 || '????'));
    } else {
      html = kv('Status', 'niepodłączona — brak kluczy Zadarma');
    }
    if (!d.vault_available) html += '<div class="empty">Skarbiec panelu niedostępny: po stronie serwera brakuje klucza szyfrowania — wklejenie kluczy jest wyłączone do czasu jego ustawienia (albo ustaw klucze Zadarma w panelu Cloudflare).</div>';
    $('zadarmaCredBox').innerHTML = html;
    $('btnZadarmaSave').disabled = !d.vault_available;
  });
  api('/v1/admin/prompts').then(function (r) {
    if (r.status !== 200) { $('adminPromptList').textContent = 'Brak danych.'; return; }
    var items = r.body.prompts || [];
    if (items.length === 0) { $('adminPromptList').innerHTML = '<div class="empty">Brak dyrektyw. Pierwsza pojawi się tutaj po wysłaniu.</div>'; return; }
    $('adminPromptList').innerHTML = items.map(function (p) {
      var html = '<div class="kv"><span>' + esc(p.prompt) + ' · ' + esc(p.created_at) + '</span><b>' + esc(p.status) + '</b></div>';
      if (p.plan) html += '<div class="meta" style="white-space:pre-wrap">' + esc(p.plan.slice(0, 600)) + (p.plan.length > 600 ? '…' : '') + (p.provider ? ' — plan: ' + esc(p.provider) + '/' + esc(p.model || '') : '') + '</div>';
      if (p.note) html += '<div class="meta">' + esc(p.note) + '</div>';
      if (p.status === 'recorded' || p.status === 'planned') {
        html += '<div class="row"><button class="act" data-prompt-decide="approved" data-prompt-id="' + esc(p.id) + '">Zatwierdź do wdrożenia</button><button class="act" data-prompt-decide="rejected" data-prompt-id="' + esc(p.id) + '">Odrzuć</button></div>';
      }
      return html;
    }).join('');
    $('adminPromptList').querySelectorAll('[data-prompt-decide]').forEach(function (b) {
      b.addEventListener('click', function () {
        api('/v1/admin/prompts/' + b.getAttribute('data-prompt-id') + '/decide', { method: 'POST', body: JSON.stringify({ decision: b.getAttribute('data-prompt-decide') }) }).then(function () { refreshAdmin(); });
      });
    });
  });
}
$('btnAdminPrompt').addEventListener('click', function () {
  var text = $('adminPrompt').value.trim();
  if (text.length < 3) { $('adminPromptMsg').textContent = 'Dyrektywa jest za krótka.'; return; }
  $('adminPromptMsg').textContent = 'Zapisuję…';
  api('/v1/admin/prompts', { method: 'POST', body: JSON.stringify({ prompt: text }) }).then(function (r) {
    $('adminPromptMsg').textContent = r.status === 201 ? (r.body.drafted ? 'Zapisano — plan wygenerowany, czeka na Twoją decyzję.' : 'Zapisano jako dyrektywa (bez planu — model niedostępny).') : 'Błąd: ' + errText(r.body, r.status);
    if (r.status === 201) $('adminPrompt').value = '';
    refreshAdmin();
  });
});
$('btnZadarmaSave').addEventListener('click', function () {
  var k = $('zadarmaKey').value.trim();
  var sec = $('zadarmaSecret').value.trim();
  if (!k || !sec) { $('zadarmaCredMsg').textContent = 'Wklej oba: klucz i sekret.'; return; }
  api('/v1/admin/credentials/zadarma', { method: 'PUT', body: JSON.stringify({ api_key: k, api_secret: sec }) }).then(function (r) {
    $('zadarmaCredMsg').textContent = r.status === 200 ? 'Zapisano zaszyfrowane (klucz …' + (r.body.key_last4 || '') + ').' : 'Błąd: ' + errText(r.body, r.status);
    if (r.status === 200) { $('zadarmaKey').value = ''; $('zadarmaSecret').value = ''; refreshNumbers(); }
    refreshAdmin();
  });
});
$('btnZadarmaClear').addEventListener('click', function () {
  api('/v1/admin/credentials/zadarma', { method: 'DELETE' }).then(function (r) {
    $('zadarmaCredMsg').textContent = r.status === 200 ? (r.body.removed ? 'Usunięto klucze zapisane z panelu.' : 'Nie było zapisanych kluczy panelu.') : 'Błąd: ' + errText(r.body, r.status);
    refreshAdmin();
    refreshNumbers();
  });
});

// ------------------------------------------------------------ settings & boot
// CF-33: łącze startowe z kluczem (#key=rdr_...) jest WYCOFANE
// z powierzchni użytkownika (decyzja właściciela 2026-12-23
// 04:03: żadnego klucza — komfortowe przejścia na jednej sesji
// ekosystemu). Fragmentu NIGDY nie przyjmujemy jako logowania:
// czyścimy pasek adresu i zostawiamy jednorazową informację
// w widoku logowania. Klucze rdr_ działają dalej wyłącznie jako
// poświadczenie maszynowe po stronie serwera (integracje,
// skrypty operatorskie) — nie w przeglądarce.
(function retireFragmentKey() {
  try {
    var m = /(?:^#|&)key=([^&]+)/.exec(location.hash || '');
    if (m) {
      history.replaceState(null, '', location.pathname + location.search);
      sessionStorage.setItem('core_key_link_retired', '1');
    }
  } catch (e) { /* storage/history unavailable — pozostaje logowanie kontem ekosystemu */ }
})();
function showKeyLinkNote() {
  try {
    if (sessionStorage.getItem('core_key_link_retired') !== '1') return;
    sessionStorage.removeItem('core_key_link_retired');
    var note = $('keyLinkNote');
    if (note) note.hidden = false;
  } catch (e) { /* brak sessionStorage — informacja jest jednorazowa z natury */ }
}
// 0.61: pole klucza i przełącznik kontrastu zniknęły razem z widokiem
// „Ustawienia" (brak ekranu ustawień — zasada właściciela 2026-12-16).
// Logowanie wyłącznie kontem ekosystemu (cookie po fazie 0);
// kontrast przełącza chip w rozmowie (setContrast) i rozmowa z CORE.
function setContrast(hc) {
  try { localStorage.setItem('core_hc', hc ? '1' : '0'); } catch (e) { /* storage unavailable */ }
  applyContrast();
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(function () {});
}
applyContrast();
applyTheme();
fillDayThing();
refreshMinutesPill();
refreshApprovalPill();
refreshAdminVisibility();
refreshTelephony();
refreshNumbers();
refreshSignal();
bootEcosystem();

// ------------------------------------------------------------ CF-19 voice dock (LUMEN ULTIMATE)
// Talk from ANY view: the dock never covers the app. Commands are
// parsed by a client mirror of src/voice-commands.ts; anything
// else goes to the normal chat turn and the reply is spoken.
function dockSetState(s) { $('voiceDock').dataset.state = s; }
function dockLine(text) { $('dockLine').textContent = text; }
function dockSay(text) {
  dockLine(text);
  if (typeof callState !== 'undefined' && callState.active) callLogAdd('assistant', text);
  dockSetState('speaking');
  speak(text);
  setTimeout(function () { if ($('voiceDock').dataset.state === 'speaking') dockSetState('idle'); }, 7000);
}
function dockParseCommand(raw) {
  var text = String(raw || '').toLowerCase().replace(/[.,!?;:„""]/g, ' ').replace(/\s+/g, ' ').trim();
  text = text.replace(/^(hej\s+|ok\s+|okej\s+)?core[\s,]+/, '');
  var call = text.match(/^(?:zadzwoń|zadzwon|połącz|polacz)(?:\s+się)?(?:\s+mnie)?\s+(?:do|z|ze)\s+(.+)$/);
  if (call) return { intent: 'call', target: call[1].trim() };
  var show = text.match(/^(pokaż|pokaz|otwórz|otworz|przejdź do|przejdz do)\s+(.+)$/);
  if (show) {
    var views = { 'misje': 'mission', 'misję': 'mission', 'zatwierdzenia': 'approvals', 'akceptacje': 'approvals', 'panel': 'admin', 'panel admina': 'admin', 'pamięć': 'memory', 'pamiec': 'memory', 'integracje': 'integrations', 'numery': 'admin', 'sny': 'dreams', 'czat': 'chat', 'rozmowę': 'chat', 'rozmowe': 'chat', 'profil': 'profile', 'wygląd': 'profile', 'wyglad': 'profile' };
    if (views[show[2].trim()]) return { intent: 'show_view', view: views[show[2].trim()] };
  }
  if (/^ile (mam|zostało|zostalo|jest)\s+(minut|agentów|agentow)/.test(text)) return { intent: 'balance' };
  if (/co czeka na (akceptację|akceptacje)/.test(text)) return { intent: 'approvals' };
  if (/czego się nauczyłeś/.test(text) || /czego sie nauczyles/.test(text)) return { intent: 'learn_status' };
  return { intent: 'none' };
}
function dockEnsureSession() {
  if (state.sessionId) return Promise.resolve(true);
  return api('/v1/core/sessions', { method: 'POST', body: JSON.stringify({ mode: 'voice' }) }).then(function (r) {
    if (r.status === 201) { state.sessionId = r.body.id; $('btnEnd').disabled = false; return true; }
    dockLine(!key()
      ? 'Nie udało się rozpocząć sesji: rozmowa głosowa działa po zalogowaniu. Zaloguj się albo załóż darmowe konto — przyciski masz w widoku „Więcej".'
      : 'Nie udało się rozpocząć sesji — spróbuj ponownie za chwilę.');
    return false;
  });
}
function dockHandleTranscript(transcript) {
  dockLine('Ty: ' + transcript);
  // Owner recognition (idiolect) — reported, never faked.
  api('/v1/core/voice-profile/recognize', { method: 'POST', body: JSON.stringify({ transcript: transcript }) }).then(function (r) {
    if (r.status === 200 && r.body.recognized) $('dockSub').textContent = 'rozpoznano głos właściciela (idiolekt, zgodność ' + Math.round(r.body.score * 100) + '%) · biometria: ' + r.body.biometric_status;
  });
  var cmd = dockParseCommand(transcript);
  if (cmd.intent === 'call') {
    api('/v1/core/telephony').then(function (r) {
      if (r.status === 200 && r.body.status !== 'telephony_unconfigured') {
        dockSay('Integracja telefoniczna istnieje, ale wywoływanie połączeń z doku nie jest jeszcze podłączone. Pokazuję panel z numerami telefonów.');
      } else {
        dockSay('Nie mogę jeszcze dzwonić: mostek telefoniczny nie jest podłączony. Numery Zadarma kupuje i odnawia CORE automatycznie — rozmowy to kolejny etap. Pokazuję panel z numerami.');
      }
      showView('admin');
    });
    return;
  }
  if (cmd.intent === 'show_view') { showView(cmd.view); dockSay('Pokazuję wybrany widok.'); return; }
  if (cmd.intent === 'balance') {
    api('/v1/core/balance').then(function (r) {
      if (r.status === 200) dockSay('Masz ' + r.body.agents_active + ' aktywnych agentów. Minuty: zostało ' + r.body.minutes_remaining + ' z ' + r.body.minutes_limit_total + '.');
      else dockSay('Nie udało się odczytać licznika minut.');
    });
    return;
  }
  if (cmd.intent === 'approvals') {
    refreshApprovals();
    var n = $('approvalCount').textContent;
    dockSay('Na akceptację czeka ' + n + ' elementów. Pokazuję listę.');
    showView('approvals');
    return;
  }
  if (cmd.intent === 'learn_status') {
    api('/v1/mission-control').then(function (r) {
      var l = r.status === 200 ? r.body.learn : null;
      if (l) dockSay('Ostatni cykl uczenia: ' + l.hour_key + ', status ' + l.status + '. Nowe ustalenia: ' + l.findings_new + ', fakty o ludziach zastosowane: ' + l.facts_applied + ', propozycje: ' + l.facts_proposed + '.');
      else dockSay('Nie mam jeszcze danych o cyklach uczenia.');
    });
    return;
  }
  // Not a command: a normal conversation turn, spoken back.
  dockEnsureSession().then(function (ok) {
    if (!ok) { dockSetState('idle'); return; }
    $('chatInput').value = transcript;
    dockSetState('speaking');
    sendTurn();
    setTimeout(function () { if ($('voiceDock').dataset.state === 'speaking') dockSetState('idle'); }, 7000);
  });
}
$('dockOrb').addEventListener('click', function () {
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (state.recognition) { state.recognition.stop(); state.recognition = null; dockSetState('idle'); dockLine('Zatrzymano słuchanie.'); return; }
  stopPlayback();
  $('modeSel').value = 'voice';
  if (!SR) {
    dockLine('Ta przeglądarka nie ma rozpoznawania mowy (Web Speech). Dok działa z transkrypcją przeglądarki; serwerowy Whisper jest w widoku rozmowy.');
    return;
  }
  dockEnsureSession().then(function (ok) {
    if (!ok) return;
    var recognition = new SR();
    state.recognition = recognition;
    recognition.lang = 'pl-PL';
    recognition.interimResults = false;
    recognition.addEventListener('result', function (ev) {
      state.recognition = null;
      dockHandleTranscript(ev.results[0][0].transcript);
    });
    recognition.addEventListener('end', function () { state.recognition = null; if ($('voiceDock').dataset.state === 'listening') dockSetState('idle'); });
    recognition.addEventListener('error', function () { state.recognition = null; dockSetState('idle'); dockLine('Rozpoznawanie mowy zgłosiło błąd — spróbuj ponownie.'); });
    recognition.start();
    dockSetState('listening');
    dockLine('Słucham… mów do CORE.');
    $('dockStop').hidden = false;
  });
});
$('dockStop').addEventListener('click', function () {
  stopPlayback();
  if (state.sessionId) api('/v1/core/sessions/' + state.sessionId + '/barge-in', { method: 'POST', body: '{}' });
  dockSetState('idle');
  dockLine('Przerwano.');
  $('dockStop').hidden = true;
});
// ------------------------------------------------------------ UI_SYSTEM v1.0: theme + the one thing of the day
// Variants are obligatory (UI_SYSTEM §3): dark, light,
// high-contrast (body.hc) and forced-colors (CSS). On first run
// (no saved choice) the theme defaults to the LIGHT variant of
// Wygląd 3 — like the rest of the AXUI family (owner decision
// 2026-12-23 00:56) — regardless of the system preference; a
// saved owner choice always wins afterwards.
function applyTheme() {
  var t = 'light';
  try {
    t = localStorage.getItem('core_theme') || 'light';
  } catch (e) { /* storage unavailable */ }
  document.documentElement.dataset.theme = t;
  // 0.61.1: domyślny start powierzchni to Wygląd 3 (decyzja
  // właściciela: Wygląd 3 jasny domyślnie wszędzie) — także dla
  // odwiedzającego bez klucza, któremu loadTheme nie dowiezie
  // profilu motywu. Zapisany wybór z profilu CORE (applyThemeDto)
  // nadpisuje ten domyślny start, gdy tylko się wczyta.
  if (!document.documentElement.getAttribute('data-look')) document.documentElement.setAttribute('data-look', 'wyglad-3');
  if ($('themeSel')) $('themeSel').value = t;
  drawSignals();
}
if ($('themeSel')) $('themeSel').addEventListener('change', function () {
  try { localStorage.setItem('core_theme', $('themeSel').value); } catch (e) { /* storage unavailable */ }
  applyTheme();
});
// UI_SYSTEM §1.2: the start screen carries exactly ONE most
// important thing of the day, computed from real data.
function fillDayThing() {
  var el = $('dayThing');
  if (!el) return;
  Promise.all([api('/v1/approvals'), api('/v1/core/balance')]).then(function (rs) {
    var n = 0;
    if (rs[0].status === 200 && rs[0].body && rs[0].body.items) n = rs[0].body.items.length;
    if (n > 0) {
      el.innerHTML = 'Dziś najważniejsze: <b>' + n + ' ' + (n === 1 ? 'sprawa czeka' : 'sprawy czekają') + ' na Twoją decyzję</b> — otwórz Potwierdzenia albo powiedz „co czeka na akceptację".';
      return;
    }
    var bal = rs[1].status === 200 ? rs[1].body : null;
    if (bal && bal.minutes_limit_total > 0 && bal.minutes_remaining <= 10) {
      el.innerHTML = 'Dziś najważniejsze: <b>kończą się minuty</b> — zostało ' + bal.minutes_remaining + ' z ' + bal.minutes_limit_total + '. Dokup agenta albo pakiet w Liczniku.';
      return;
    }
    el.innerHTML = 'Dziś spokojnie: <b>nic nie czeka na decyzję</b>. Powiedz, co masz do zrobienia.';
  }).catch(function () { /* the line simply stays empty */ });
}

// ------------------------------------------------------------ CF-20 minimal start + chips + call mode
// The start surface stays nearly empty: the conversation, the one
// thing of the day, the signal line and the phone button. ALL the
// machinery lives in the "Więcej" menu view — nothing expands into
// the start screen and no open state is remembered (owner
// correction 2026-12-15: "wszystko dałeś na widok").
function expandNav() { showView('more'); }
$('btnMore').addEventListener('click', expandNav);

// Quick-action chips: the owner taps instead of inventing a
// prompt. Each chip speaks the canonical phrase through the very
// same command path as the voice dock.
document.querySelectorAll('#chipRow .chip').forEach(function (b) {
  b.addEventListener('click', function () {
    var kind = b.getAttribute('data-chip');
    if (kind === 'contrast') {
      var hcNow = false;
      try { hcNow = localStorage.getItem('core_hc') === '1'; } catch (e) { /* storage unavailable */ }
      setContrast(!hcNow);
      return;
    }
    var phrases = { balance: 'ile mam minut', approvals: 'co czeka na akceptację', learn: 'czego się nauczyłeś', learnlist: 'pokaż, czego się nauczyłeś', gate: 'co czeka na moją decyzję?', summary: 'podsumuj sesję' };
    if (phrases[kind]) dockHandleTranscript(phrases[kind]);
  });
});

// Call mode: a phone-call surface inside the app, on the existing
// STT/TTS pipeline (browser recognition + speak()). CORE speaks
// short and clear (the voice system prompt); the owner speaks;
// any speech resets the silence clock. Five seconds of unbroken
// silence and CORE says "Rozłączam się — cisza." and ends the
// session through the normal end path, so minutes settle exactly
// like a manual end. The depleting ring around the end button
// makes the countdown visible before it happens. This is an
// in-app voice call — it never pretends to be a carrier (PSTN)
// call; the SIP bridge is a separate scope (CF-14).
var CALL_SILENCE_MS = 5000;
var callState = { active: false, muted: false, ending: false, startedAt: 0, lastActivity: 0, timer: null, watch: null, recognition: null };
function callPoke() { callState.lastActivity = Date.now(); }
function callSetStatus(t) { $('callStatus').textContent = t; }
function callSetState(s) { $('callScreen').dataset.state = s; }
/* The live background transcript of the call: utterances and
 * action/status lines, newest at the bottom, auto-scrolling.
 * State-changing actions still pass the approvals gate — the
 * log shows them as waiting, never as silently done. */
function callLogAdd(role, text) {
  var log = $('callLog');
  if (!log || !text) return;
  var who = role === 'user' ? 'Ty' : role === 'assistant' ? 'CORE' : 'Akcja';
  var div = document.createElement('div');
  div.className = 'log-line log-' + role;
  var b = document.createElement('b');
  b.textContent = who + ': ';
  div.appendChild(b);
  div.appendChild(document.createTextNode(text));
  log.appendChild(div);
  while (log.children.length > 60) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}
function callStartListening() {
  if (!callState.active || callState.muted || callState.recognition || voiceActivity.speaking || state.busy || ownerIsTyping()) return;
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  var rec = new SR();
  callState.recognition = rec;
  rec.lang = 'pl-PL';
  rec.interimResults = true;
  rec.addEventListener('result', function (ev) {
    callPoke();
    var res = ev.results[ev.results.length - 1];
    if (res.isFinal) {
      var text = res[0].transcript;
      callLogAdd('user', text);
      try { rec.stop(); } catch (e) { /* already stopped */ }
      if (callState.recognition === rec) callState.recognition = null;
      dockHandleTranscript(text);
    }
  });
  rec.addEventListener('end', function () { if (callState.recognition === rec) callState.recognition = null; });
  rec.addEventListener('error', function () { if (callState.recognition === rec) callState.recognition = null; });
  try { rec.start(); callSetState('listening'); } catch (e) { callState.recognition = null; }
}
function callFinish() {
  callState.active = false;
  callState.ending = false;
  if (callState.timer) clearInterval(callState.timer);
  if (callState.watch) clearInterval(callState.watch);
  if (callState.recognition) { try { callState.recognition.stop(); } catch (e) { /* noop */ } callState.recognition = null; }
  // CF-22: the camera dies with the call — tracks stopped, the
  // indicator gone, nothing keeps filming after hang-up.
  if (typeof stopVideo === 'function') stopVideo();
  if (typeof videoStatusLine === 'function') videoStatusLine('');
  stopPlayback();
  if (state.sessionId) $('btnEnd').click();
  $('callScreen').hidden = true;
  dockSetState('idle');
  dockLine('Rozmowa zakończona.');
}
function endCall(auto) {
  if (!callState.active || callState.ending) return;
  callState.ending = true;
  if (callState.recognition) { try { callState.recognition.stop(); } catch (e) { /* noop */ } callState.recognition = null; }
  if (!auto) { callFinish(); return; }
  callSetStatus('Rozłączam się — cisza.');
  callSetState('speaking');
  speak('Rozłączam się — cisza.');
  var waited = 0;
  var iv = setInterval(function () {
    waited += 200;
    if (!voiceActivity.speaking || waited > 2600) { clearInterval(iv); callFinish(); }
  }, 200);
}
function startCall() {
  showView('chat');
  $('modeSel').value = 'voice';
  dockEnsureSession().then(function () {
    callState.active = true;
    callState.ending = false;
    callState.muted = false;
    callState.startedAt = Date.now();
    callPoke();
    $('btnCallMute').textContent = 'Wycisz mikrofon';
    $('callLog').innerHTML = '';
    $('silenceRing').style.setProperty('--p', '1');
    $('callScreen').hidden = false;
    callSetState('idle');
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      callSetStatus('Ta przeglądarka nie ma rozpoznawania mowy.');
      $('callNote').textContent = 'Rozpoznawanie mowy jest niedostępne w tej przeglądarce, więc tryb połączenia Cię tu nie usłyszy. W Chrome na telefonie połączenie działa głosowo; zawsze możesz też po prostu pisać w rozmowie.';
    } else {
      callSetStatus('Połączono. Mów śmiało.');
    }
    callState.timer = setInterval(function () {
      var sec = Math.floor((Date.now() - callState.startedAt) / 1000);
      $('callTimer').textContent = Math.floor(sec / 60) + ':' + ('0' + (sec % 60)).slice(-2);
    }, 500);
    callState.watch = setInterval(function () {
      if (!callState.active || callState.ending) return;
      if (voiceActivity.speaking) { callPoke(); callSetState('speaking'); callSetStatus('CORE mówi…'); $('silenceRing').style.setProperty('--p', '1'); return; }
      if (state.busy) { callPoke(); callSetStatus('CORE myśli…'); $('silenceRing').style.setProperty('--p', '1'); return; }
      if (ownerIsTyping()) { callPoke(); callSetStatus('Piszesz — CORE poczeka i nie rozłączy.'); $('silenceRing').style.setProperty('--p', '1'); return; }
      if (callState.muted) { callSetStatus('Mikrofon wyciszony — odliczanie ciszy wstrzymane.'); return; }
      callStartListening();
      var idle = Date.now() - callState.lastActivity;
      $('silenceRing').style.setProperty('--p', String(Math.max(0, 1 - idle / CALL_SILENCE_MS)));
      if (idle >= CALL_SILENCE_MS) { endCall(true); return; }
      if (idle > 3000) callSetStatus('Cisza… za chwilę się rozłączę.');
      else if (callState.recognition) { callSetState('listening'); callSetStatus('Słucham…'); }
    }, 250);
  });
}
$('btnCall').addEventListener('click', startCall);
$('btnCallEnd').addEventListener('click', function () { endCall(false); });
$('btnCallMute').addEventListener('click', function () {
  callState.muted = !callState.muted;
  callPoke();
  if (callState.muted && callState.recognition) { try { callState.recognition.stop(); } catch (e) { /* noop */ } callState.recognition = null; }
  $('btnCallMute').textContent = callState.muted ? 'Włącz mikrofon' : 'Wycisz mikrofon';
});
/* Typing inside the call: the same session and the same
 * transcript — the text goes through the normal chat turn. */
function callSendTyped() {
  var v = $('callInput').value.trim();
  if (!v) return;
  $('callInput').value = '';
  typingState.lastAt = 0;
  $('chatInput').value = v;
  sendTurn();
}
$('btnCallSend').addEventListener('click', callSendTyped);
$('callInput').addEventListener('keydown', function (ev) { if (ev.key === 'Enter') callSendTyped(); });

// Voice profile enrollment (admin view).
function refreshVoiceProfile() {
  api('/v1/core/voice-profile').then(function (r) {
    if (r.status !== 200) { $('voiceProfileBox').textContent = 'Brak danych.'; return; }
    $('voiceProfileBox').textContent = r.body.enrolled
      ? 'Zapisano próbek: ' + r.body.samples + ' · język: ' + r.body.language + ' · tryb: ' + r.body.verification_mode + ' · biometria: ' + r.body.biometric_status + ' · od ' + (r.body.enrolled_at || '—')
      : r.body.note;
  });
}
if ($('btnVoiceEnroll')) $('btnVoiceEnroll').addEventListener('click', function () {
  var transcripts = $('voiceSamples').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
  if (!transcripts.length) { $('voiceProfileMsg').textContent = 'Wpisz przynajmniej jedną próbkę.'; return; }
  api('/v1/core/voice-profile/enroll', { method: 'POST', body: JSON.stringify({ transcripts: transcripts }) }).then(function (r) {
    $('voiceProfileMsg').textContent = r.status === 200 ? 'Zapisano. Próbek łącznie: ' + r.body.samples + '.' : 'Błąd: ' + errText(r.body, r.status);
    if (r.status === 200) { $('voiceSamples').value = ''; refreshVoiceProfile(); }
  });
});

// ------------------------------------------------------------ RODO i prawo (legal view)
// The ONLY place with legal documents in the app: the four texts
// of the owner's legal package (served as /legal.js, generated
// from ~/workspace/pakiet-prawny — the single source of truth),
// plus cookie-consent management in the same place. Consent
// categories mirror the Cookies Policy: necessary always on,
// functional and analytics opt-in, withdrawal as easy as consent.
function showLegalDoc(name) {
  var docs = window.LEGAL_DOCS || {};
  document.querySelectorAll('#legalTabs .chip').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-doc') === name); });
  $('legalDoc').innerHTML = docs[name] || '<p class="meta">Dokument chwilowo niedostępny — odśwież stronę. Administrator: Axel Gadomski, kontakt: axui@axui.pl.</p>';
  $('legalDoc').scrollTop = 0;
}
document.querySelectorAll('#legalTabs .chip').forEach(function (b) {
  b.addEventListener('click', function () { showLegalDoc(b.getAttribute('data-doc')); });
});
function consentLoad() {
  try { return JSON.parse(localStorage.getItem('core_cookie_consent') || 'null'); } catch (e) { return null; }
}
function consentRender() {
  var c = consentLoad();
  if ($('consentFunctional')) $('consentFunctional').checked = !!(c && c.functional);
  if ($('consentAnalytics')) $('consentAnalytics').checked = !!(c && c.analytics);
  if ($('consentState')) $('consentState').textContent = c
    ? 'Zapisano ' + new Date(c.ts).toLocaleString('pl-PL') + ': funkcjonalne ' + (c.functional ? 'WŁĄCZONE' : 'wyłączone') + ', analityczne ' + (c.analytics ? 'WŁĄCZONE' : 'wyłączone') + '. Cookies niezbędne są zawsze aktywne.'
    : 'Brak zapisanej decyzji — obowiązują ustawienia domyślne (tylko niezbędne).';
}
function consentSave() {
  var c = { necessary: true, functional: $('consentFunctional').checked, analytics: $('consentAnalytics').checked, ts: Date.now() };
  try { localStorage.setItem('core_cookie_consent', JSON.stringify(c)); } catch (e) { /* storage unavailable */ }
  consentRender();
}
if ($('btnConsentSave')) $('btnConsentSave').addEventListener('click', consentSave);
if ($('btnConsentWithdraw')) $('btnConsentWithdraw').addEventListener('click', function () {
  $('consentFunctional').checked = false;
  $('consentAnalytics').checked = false;
  consentSave();
});
showLegalDoc('prywatnosc');
consentRender();

// ------------------------------------------------------------ CF-10 reliability (admin view)
function refreshReliability() {
  api('/v1/reliability/summary').then(function (r) {
    var box = $('reliabilityBox');
    if (!box) return;
    if (r.status !== 200) { box.textContent = 'Brak danych — sprawdź klucz API.'; return; }
    var q = r.body.quality || {};
    var drift = (q.calibration_drift || []).map(function (d) { return d.agent_id + '/' + d.task_type; }).join(', ') || 'brak';
    var lowered = (q.lowered_autonomy || []).map(function (l) { return l.agent_id + '=' + l.level; }).join(', ') || 'brak';
    box.innerHTML =
      kv('Łańcuch audytu', q.audit_chain_ok === null ? 'niedostępny' : q.audit_chain_ok ? 'OK' : 'USZKODZONY') +
      kv('Wyjątki jakości', q.clean ? 'brak — czysta noc' : (q.exceptions || []).join(', ')) +
      kv('Dryf kalibracji', drift) +
      kv('Obniżona autonomia', lowered) +
      kv('Otwarte incydenty', q.open_incidents) +
      kv('Kill switch globalny', r.body.kill_switch && r.body.kill_switch.engaged ? 'WŁĄCZONY (' + r.body.kill_switch.scope + ')' : 'wyłączony');
  });
}
if ($('btnKillGlobal')) $('btnKillGlobal').addEventListener('click', function () {
  api('/v1/reliability/kill-switch', { method: 'PUT', body: JSON.stringify({ scope: 'global', engaged: true, reason: 'panel admina' }) }).then(function (r) {
    $('reliabilityMsg').textContent = r.status === 200 ? 'Globalny kill switch WŁĄCZONY — kroki modeli stoją.' : 'Błąd: ' + errText(r.body, r.status);
    refreshReliability();
  });
});
if ($('btnKillGlobalOff')) $('btnKillGlobalOff').addEventListener('click', function () {
  api('/v1/reliability/kill-switch', { method: 'PUT', body: JSON.stringify({ scope: 'global', engaged: false, reason: 'panel admina' }) }).then(function (r) {
    $('reliabilityMsg').textContent = r.status === 200 ? 'Globalny kill switch wyłączony.' : 'Błąd: ' + errText(r.body, r.status);
    refreshReliability();
  });
});
if ($('btnRegressionRun')) $('btnRegressionRun').addEventListener('click', function () {
  api('/v1/reliability/regression/run', { method: 'POST', body: '{}' }).then(function (r) {
    $('reliabilityMsg').textContent = r.status === 200 ? 'Zestaw regresyjny: przeszło ' + r.body.passed + '/' + r.body.total + ', fail: ' + r.body.failed + ', pominięte: ' + r.body.skipped + '.' : 'Błąd: ' + errText(r.body, r.status);
  });
});

// ------------------------------------------------------------ CF-21 DZIEŃ DOBRY (rejestracja ekosystemu + samouk)
// Kolejność startu jest standardem ekosystemu (ECOSYSTEM_IDENTITY.md
// §3a): (1) rejestracja — pola umowne + auto-uzupełnianie GUS po NIP
// + zgody z pakietu prawnego, (2) samouczek krok po kroku, (3)
// dopiero aplikacja. Ten sam workflow CORE dostarcza wszystkim
// aplikacjom rodziny; HALO dokłada po samouku własną bramkę numeru
// Zadarma (poza zakresem CORE). CF-33: wejście kluczem właściciela
// NIE istnieje już w przeglądarce — właściciel loguje się tym
// samym kontem (rola owner) i otwiera Panel admina step-upem.
var ecoAccount = null;
var ecoRole = 'user';
var ecoMailAddress = null;
// CF-32: adres zawieszony po zakończeniu abonamentu pełnej
// rejestracji (z /me) — profil pokazuje uczciwy komunikat.
var ecoMailSuspended = false;
var ecoAppLinks = [];
var ecoPhone = null;
var regConfig = null;

function isEcoSession() { return !!ecoAccount; }
function isPreliminary() { return !!ecoAccount && ecoAccount.registration_stage === 'free'; }

function loadRegConfig() {
  fetch('/v1/ecosystem/registration-config').then(function (res) { return res.json(); }).then(function (body) {
    regConfig = body;
  }).catch(function () { /* profil użyje palety zapasowej */ });
}

// CF-33: jednorazowa migracja nośnika sesji. Przed fazą 0 token
// sesji żył w localStorage ('core_api_key'): ważny token eco_
// wymieniamy na cookie przez /v1/ecosystem/session/adopt,
// a cokolwiek innego (klucz rdr_) kasujemy bez przyjmowania —
// droga klucza w przeglądarce jest zamknięta. localStorage
// czyścimy ZAWSZE, także gdy serwer odmówi (wygasła sesja nie
// ma po co wracać do magazynu powłoki).
function migrateLegacySession(done) {
  var legacy = null;
  try { legacy = localStorage.getItem('core_api_key'); } catch (e) { /* brak storage */ }
  if (!legacy) { done(); return; }
  try { localStorage.removeItem('core_api_key'); } catch (e) { /* jw. */ }
  if (legacy.indexOf('eco_') !== 0) {
    try { sessionStorage.setItem('core_key_link_retired', '1'); } catch (e) { /* jw. */ }
    done();
    return;
  }
  fetch('/v1/ecosystem/session/adopt', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + legacy },
    body: '{}',
  }).then(function () { done(); }, function () { done(); });
}

function bootEcosystem() {
  loadConsentCatalogue();
  loadRegConfig();
  // CF-33: sesję niesie cookie — boot po prostu pyta serwer,
  // czy konto jest zalogowane (po ewentualnej migracji tokenu
  // z localStorage). Brak sesji = widok powitalny, jak dla gościa.
  migrateLegacySession(function () {
  api('/v1/ecosystem/me').then(function (r) {
    if (r.status !== 200) { showView('welcome'); return; }
    ecoAccount = r.body.account;
    ecoRole = r.body.role || 'user';
    ecoMailAddress = r.body.mail_address || null;
    ecoMailSuspended = r.body.mail_suspended === true;
    ecoAppLinks = r.body.app_links || [];
    ecoPhone = r.body.phone || null;
    renderAccountCard();
    refreshAdminVisibility();
    onSessionLive();
    var t = ecoAccount.tutorial || {};
    // CF-30: powrót z płatności Stripe (?platnosc=ok) — webhook
    // aktywuje konto chwilę po powrocie; gdy konto jest już pełne,
    // lądujemy na profilu, a gdy jeszcze wstępne, oferta pokaże
    // uczciwy komunikat o trwającej aktywacji.
    var platnosc = new URLSearchParams(location.search).get('platnosc');
    if (platnosc === 'ok') {
      showView(isPreliminary() ? 'offer' : 'profile');
      if (isPreliminary()) $('offerMsg').textContent = 'Płatność przyjęta — aktywacja pełnego konta trwa chwilę (potwierdzenie Stripe). Odśwież stronę za moment; gdyby konto nie przeszło w pełne, napisz do CORE.';
      return;
    }
    if (!t.done && !t.skipped) { tutStep = t.step || 0; showView('tutorial'); }
    else if (isPreliminary()) showView('profile');
  }).catch(function () { /* zostaje widok rozmowy */ });
  });
}

function renderAccountCard() {
  var card = $('accountCard');
  if (!card || !ecoAccount) return;
  card.hidden = false;
  var links = 'CORE · SALDO · HALO · LENS · LEGAL · CONCORDIA';
  $('accountInfo').textContent = ecoAccount.display_name + ' · ' + ecoAccount.email + (ecoAccount.public_id ? ' · ID AXUI: #' + ecoAccount.public_id : '') + ' · organizacja ' + String(ecoAccount.organization_id || '').slice(0, 13) + '… · aplikacje: ' + links + ' (active)';
}

// ------------------------------------------------------------ zgody (pakiet prawny) + tryby rejestracji
var consentCatalogue = [];
var regMode = 'firma'; // 'firma' (jdg/spolka/fundacja, auto-fill GUS) | 'osoba' (osoba prywatna, ręcznie)
function regSubjectType() { return regMode === 'osoba' ? 'osoba_prywatna' : $('regSubjectType').value; }
function renderConsents() {
  var box = $('regConsents');
  if (!box) return;
  var type = regSubjectType();
  box.innerHTML = '';
  consentCatalogue.filter(function (c) { return !c.applies_to || c.applies_to.indexOf(type) !== -1; }).forEach(function (c) {
    var label = document.createElement('label');
    label.className = 'kv';
    var span = document.createElement('span');
    var link = document.createElement('button');
    link.type = 'button';
    link.className = 'ghost';
    link.textContent = c.label;
    link.addEventListener('click', function () { showView('legal'); showLegalDoc(c.document); });
    span.appendChild(link);
    if (!c.required) { var opt = document.createElement('span'); opt.className = 'meta'; opt.textContent = ' (dobrowolna)'; span.appendChild(opt); }
    var input = document.createElement('input');
    input.type = 'checkbox';
    input.id = 'consent_' + c.key;
    input.checked = false;
    label.appendChild(span);
    label.appendChild(input);
    box.appendChild(label);
  });
}
function loadConsentCatalogue() {
  fetch('/v1/ecosystem/consents').then(function (res) { return res.json(); }).then(function (body) {
    consentCatalogue = body.consents || [];
    if (body.legal_package_version) $('legalVersion').textContent = body.legal_package_version;
    renderConsents();
  }).catch(function () { /* formularz pokaże błąd dopiero przy wysyłce */ });
}
function setRegMode(mode) {
  regMode = mode;
  $('entityFields').hidden = mode !== 'firma';
  $('privateFields').hidden = mode !== 'osoba';
  $('subjectTypeWrap').hidden = mode !== 'firma';
  $('btnModeFirma').className = mode === 'firma' ? 'act' : 'ghost';
  $('btnModeOsoba').className = mode === 'osoba' ? 'act' : 'ghost';
  $('modeNote').textContent = mode === 'firma'
    ? 'Firma występuje w rejestrze GUS — po NIP-ie pobierzemy nazwę i adres sami.'
    : 'Osoba prywatna nie występuje w rejestrach firm (GUS/CEIDG/KRS) — dlatego tu wpisujesz dane ręcznie. To normalne: żaden rejestr ich nie zna.';
  renderConsents();
}
$('btnModeFirma').addEventListener('click', function () { setRegMode('firma'); });
$('btnModeOsoba').addEventListener('click', function () { setRegMode('osoba'); });
$('regSubjectType').addEventListener('change', renderConsents);

// ------------------------------------------------------------ NIP -> GUS + biała lista VAT
$('btnNipLookup').addEventListener('click', function () {
  var nip = $('regNip').value.trim();
  var status = $('nipStatus');
  if (!nip) { status.textContent = 'Najpierw wpisz NIP — albo pomiń ten krok i wpisz dane ręcznie.'; return; }
  status.textContent = 'Sprawdzam rejestr GUS i białą listę VAT…';
  $('vatStatus').hidden = true;
  fetch('/v1/ecosystem/nip-lookup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nip: nip }) })
    .then(function (res) { return res.json().then(function (body) { return { status: res.status, body: body }; }); })
    .then(function (r) {
      var b = r.body || {};
      if (b.status === 'invalid_nip') { status.textContent = 'Ten NIP ma nieprawidłową sumę kontrolną — sprawdź cyfry. Nic nie pobrałem.'; return; }
      if (b.status === 'gus_unconfigured') {
        status.textContent = 'Rejestr GUS nie jest jeszcze podłączony na serwerze. Wpisz nazwę i adres ręcznie; białą listę VAT sprawdziłem osobno poniżej.';
      } else if (b.status === 'not_found') {
        status.textContent = 'GUS nie znalazł podmiotu o tym NIP-ie. Wpisz dane ręcznie albo popraw NIP.';
      } else if (b.status === 'found' && b.profile) {
        var p = b.profile;
        if (p.name) $('regName').value = p.name;
        var addr = [p.address, [p.postalCode, p.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
        if (addr) $('regAddress').value = addr;
        if (p.phone && !$('regPhone').value) $('regPhone').value = p.phone;
        var src = $('regNameSource');
        src.hidden = false;
        src.textContent = 'Dane pobrane z rejestru GUS (REGON ' + (p.regon || '—') + (p.legalForm ? ', ' + p.legalForm : '') + '). Jeśli rejestr się myli, popraw pola — zapisze się to, co widzisz.';
        status.textContent = b.environment === 'test'
          ? 'Pobrałem dane ze ŚRODOWISKA TESTOWEGO GUS (migawka z 2014 r.) — zweryfikuj je przed zapisem.'
          : 'Pobrałem nazwę i adres z rejestru GUS. Sprawdź, czy wszystko się zgadza.';
      } else {
        status.textContent = 'Rejestr GUS teraz nie odpowiada. Wpisz dane ręcznie — rejestracja działa bez niego.';
      }
      if (b.vat) {
        var v = $('vatStatus');
        v.hidden = false;
        var label = { active: 'czynny podatnik VAT', exempt: 'podatnik zwolniony z VAT', removed: 'WYKREŚLONY z rejestru VAT', not_registered: 'niezarejestrowany jako podatnik VAT', not_found: 'brak wpisu na białej liście VAT' }[b.vat.status] || b.vat.status;
        v.textContent = 'Biała lista VAT: ' + label + (b.vat.name ? ' · ' + b.vat.name : '') + '.';
      }
    })
    .catch(function () { status.textContent = 'Nie udało się połączyć z rejestrem. Wpisz dane ręcznie.'; });
});

// ------------------------------------------------------------ rejestracja / logowanie / wylogowanie
// CF-21 flow state: after a successful REGISTRATION the user lands
// on the dedicated 'greeting' state BEFORE the tutorial starts.
// CF-22 hook: the WOW welcome animation (UI_SYSTEM.md §11) mounts
// in #greetingMoment at exactly this point — registration success
// → greeting → tutorial → app. Login does NOT pass through the
// greeting (it is a one-time welcome moment).
var justRegistered = false;
function showGreeting() {
  if (ecoAccount && ecoAccount.display_name) {
    $('greetingText').textContent = 'Dzień dobry, ' + ecoAccount.display_name + '! Twoje konto ekosystemu jest gotowe.';
  }
  showView('greeting');
  // CF-22 WOW moment 1: the signature line connects
  // SALDO–CORE–HALO exactly once, here — showGreeting runs only
  // on the registration-success path (login never passes through
  // the greeting). Reduced motion renders the static end state
  // (the .play class is simply never added).
  var moment = $('greetingMoment');
  if (moment && !reducedMotion()) {
    moment.classList.remove('play');
    void moment.offsetWidth;
    moment.classList.add('play');
  }
}
$('btnGreetStart').addEventListener('click', function () { showView('tutorial'); });
$('btnGreetLater').addEventListener('click', function () { showView('chat'); });
function ecoSessionAdopt(body) {
  // CF-33: sesja jest już w cookie (serwer ustawił je przy
  // logowaniu/rejestracji) — powłoka niczego nie zapisuje.
  // Token z odpowiedzi celowo NIE ląduje w localStorage.
  ecoAccount = body.account;
  ecoRole = body.role || 'user';
  onSessionLive();
  ecoMailAddress = body.mail_address || null;
  ecoAppLinks = body.app_links || [];
  renderAccountCard();
  refreshMinutesPill();
  refreshApprovalPill();
  refreshAdminVisibility();
  var t = ecoAccount.tutorial || {};
  tutStep = t.step || 0;
  // CF-30: po rejestracji najpierw CEREMONIA powstania konta
  // (znak rysuje się, numer odsłania się cyfra po cyfrze) —
  // showGreeting zostaje w kodzie jako wcześniejszy stan
  // powitalny, ale droga rejestracji prowadzi przez ceremonię.
  if (justRegistered && !t.done && !t.skipped) { justRegistered = false; showCeremony(); }
  else if (!t.done && !t.skipped) showView('tutorial');
  else if (isPreliminary()) showView('profile');
  else showView('chat');
}
$('btnRegister').addEventListener('click', function () {
  var consents = {};
  consentCatalogue.forEach(function (c) { var el = $('consent_' + c.key); consents[c.key] = !!(el && el.checked); });
  var type = regSubjectType();
  var payload;
  if (type === 'osoba_prywatna') {
    var addr = [$('regStreet').value.trim(), $('regHouse').value.trim()].filter(Boolean).join(' ');
    var full = [addr, [$('regPostal').value.trim(), $('regCity').value.trim()].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    payload = {
      subject_type: type,
      display_name: $('regNamePriv').value.trim(),
      address: full || null,
      address_correspondence: $('regCorr').value.trim() || null,
      pesel: $('regPesel').value.trim() || null,
    };
  } else {
    payload = {
      subject_type: type,
      display_name: $('regName').value.trim(),
      nip: $('regNip').value.trim() || null,
      address: $('regAddress').value.trim() || null,
      representative: $('regRep').value.trim() || null,
    };
  }
  payload.email = $('regEmail').value.trim();
  payload.password = $('regPassword').value;
  payload.phone = $('regPhone').value.trim() || null;
  payload.consents = consents;
  $('regMsg').textContent = 'Zakładam konto…';
  fetch('/v1/ecosystem/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    .then(function (res) { return res.json().then(function (body) { return { status: res.status, body: body }; }); })
    .then(function (r) {
      if (r.status === 201) { $('regMsg').textContent = 'Konto założone. Witaj w ekosystemie!'; justRegistered = true; ecoSessionAdopt(r.body); }
      else $('regMsg').textContent = 'Nie udało się: ' + errText(r.body, r.status);
    })
    .catch(function () { $('regMsg').textContent = 'Brak połączenia z serwerem.'; });
});
$('btnLogin').addEventListener('click', function () {
  $('loginMsg').textContent = 'Loguję…';
  fetch('/v1/ecosystem/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: $('loginEmail').value.trim(), password: $('loginPassword').value }) })
    .then(function (res) { return res.json().then(function (body) { return { status: res.status, body: body }; }); })
    .then(function (r) {
      if (r.status === 200) { $('loginMsg').textContent = 'Zalogowano.'; ecoSessionAdopt(r.body); }
      else $('loginMsg').textContent = 'Nie udało się: ' + errText(r.body, r.status);
    })
    .catch(function () { $('loginMsg').textContent = 'Brak połączenia z serwerem.'; });
});
$('btnLogout').addEventListener('click', function () {
  api('/v1/ecosystem/logout', { method: 'POST', body: '{}' }).catch(function () {}).then(function () {
    try { localStorage.removeItem('core_api_key'); } catch (e) { /* czyszczenie po starym nośniku sesji */ }
    ecoAccount = null;
    ecoRole = 'user';
    state.isAdmin = false;
    var adminBtn = $('menuAdminBtn');
    if (adminBtn) adminBtn.hidden = true;
    $('accountCard').hidden = true;
    showView('welcome');
  });
});

// ------------------------------------------------------------ CF-33: sesje ekosystemu + step-up właściciela (profil)
// Lista żywych sesji konta z serwera (projekt SSO §3.5): kiedy
// powstały i kiedy ostatnio działały. „Wyloguj wszędzie" kasuje
// wszystkie — także tę bieżącą — i wraca do widoku powitalnego.
function refreshProfileSessions() {
  var box = $('profileSessions');
  if (!box || !ecoAccount) return;
  api('/v1/ecosystem/sessions').then(function (r) {
    if (r.status !== 200 || !r.body.sessions) { box.innerHTML = '<p class="meta">Nie udało się wczytać listy sesji.</p>'; return; }
    if (!r.body.sessions.length) { box.innerHTML = '<p class="meta">Brak żywych sesji.</p>'; return; }
    box.innerHTML = r.body.sessions.map(function (s) {
      var created = new Date(s.created_at);
      var used = s.last_used_at ? new Date(s.last_used_at) : created;
      var fmt = function (d) { return isNaN(d.getTime()) ? '—' : d.toLocaleString('pl-PL', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }); };
      return '<div class="profile-app"><b>' + (s.current ? 'Ta sesja (bieżąca)' : 'Inna sesja') + '</b><span>od ' + fmt(created) + ' · ostatnio aktywna ' + fmt(used) + '</span></div>';
    }).join('');
  }).catch(function () { box.innerHTML = '<p class="meta">Nie udało się wczytać listy sesji.</p>'; });
}
$('btnLogoutAll').addEventListener('click', function () {
  $('sessionsMsg').textContent = 'Wylogowuję wszędzie…';
  api('/v1/ecosystem/logout-all', { method: 'POST', body: '{}' }).then(function (r) {
    if (r.status !== 200) { $('sessionsMsg').textContent = 'Nie udało się: ' + errText(r.body, r.status); return; }
    ecoAccount = null;
    ecoRole = 'user';
    state.isAdmin = false;
    var adminBtn = $('menuAdminBtn');
    if (adminBtn) adminBtn.hidden = true;
    $('accountCard').hidden = true;
    showView('welcome');
  }).catch(function () { $('sessionsMsg').textContent = 'Brak połączenia z serwerem.'; });
});
// Step-up właściciela: jedno pole hasła konta otwiera Panel
// admina w ramach bieżącej sesji (bez kluczy — decyzja
// właściciela 2026-12-23 04:03). Serwer sprawdza rolę owner
// i hasło (PBKDF2); powłoka po sukcesie tylko odświeża
// widoczność panelu i do niego przechodzi.
$('btnStepup').addEventListener('click', function () {
  var password = $('stepupPassword').value;
  if (!password) { $('stepupMsg').textContent = 'Wpisz hasło swojego konta.'; return; }
  $('stepupMsg').textContent = 'Sprawdzam…';
  api('/v1/ecosystem/admin/stepup', { method: 'POST', body: JSON.stringify({ password: password }) }).then(function (r) {
    $('stepupPassword').value = '';
    if (r.status === 200) {
      $('stepupMsg').textContent = 'Panel admina otwarty na tę sesję.';
      refreshAdminVisibility();
      showView('admin');
    } else if (r.status === 401) {
      $('stepupMsg').textContent = 'Hasło się nie zgadza — Panel admina zostaje zamknięty.';
    } else if (r.status === 403) {
      $('stepupMsg').textContent = 'To konto nie jest kontem właściciela ekosystemu.';
    } else {
      $('stepupMsg').textContent = 'Nie udało się: ' + errText(r.body, r.status);
    }
  }).catch(function () { $('stepupMsg').textContent = 'Brak połączenia z serwerem.'; });
});
$('btnGoRegister').addEventListener('click', function () { showView('register'); });
$('btnGoRegister2').addEventListener('click', function () { showView('register'); });
$('btnGoLogin').addEventListener('click', function () { showView('login'); });
$('btnGoProfile').addEventListener('click', function () { showView('profile'); });

// ------------------------------------------------------------ CF-30 kreator rejestracji (3 kroki)
// Żaden krok niczego nie wysyła — konto powstaje dopiero
// przyciskiem z kroku 3 (istniejący handler btnRegister). Kroki
// można cofać bez utraty wpisanych danych; walidacja kroku
// lustrzanie odbija reguły serwera (nazwa, e-mail, hasło ≥10).
var regStep = 1;
function setRegStep(n) {
  regStep = Math.max(1, Math.min(3, n));
  document.querySelectorAll('.reg-step').forEach(function (el) {
    el.hidden = Number(el.getAttribute('data-regstep')) !== regStep;
  });
  document.querySelectorAll('[data-reglabel]').forEach(function (el) {
    el.classList.toggle('on', Number(el.getAttribute('data-reglabel')) === regStep);
  });
  var fill = $('regLineFill');
  if (fill) fill.style.strokeDashoffset = String(100 - (regStep - 1) * 50);
  $('btnRegBack').hidden = regStep === 1;
  $('btnRegNext').hidden = regStep === 3;
  $('regStepMsg').textContent = '';
}
$('btnRegBack').addEventListener('click', function () { setRegStep(regStep - 1); });
$('btnRegNext').addEventListener('click', function () {
  if (regStep === 1) {
    var name = regSubjectType() === 'osoba_prywatna' ? $('regNamePriv').value.trim() : $('regName').value.trim();
    if (!name) { $('regStepMsg').textContent = 'Podaj imię i nazwisko albo nazwę podmiotu — od tego powstaje Twój adres @axui.pl przy pełnej rejestracji.'; return; }
  }
  if (regStep === 2) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test($('regEmail').value.trim())) { $('regStepMsg').textContent = 'Podaj poprawny adres e-mail — to Twój login w całym ekosystemie.'; return; }
    if ($('regPassword').value.length < 10) { $('regStepMsg').textContent = 'Hasło musi mieć co najmniej 10 znaków.'; return; }
  }
  setRegStep(regStep + 1);
});

// ------------------------------------------------------------ CF-30 ceremonia powstania konta
// Znak AX rysuje się kreską (jak na axui.pl/znak), numer ID
// odsłania się cyfra po cyfrze. prefers-reduced-motion = od razu
// stan końcowy, bez ruchu. Ceremonia pokazuje wyłącznie prawdziwe
// dane świeżego konta: numer z rejestru, nazwę i uczciwy status
// adresu oraz numeru z puli (powstają później — bez udawania).
function axSignSvg(accent, size) {
  return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 100 100" aria-hidden="true"><rect width="100" height="100" rx="20" fill="' + accent + '"/><g transform="translate(8.96 19.00) scale(0.06200)"><g fill="#ffffff"><path d="M615 0 L1280 1000 L1046 1000 L623 363 L231 1000 L0 1000 Z"/><path d="M1087 170 L1323 170 L684 1000 L445 1000 Z"/></g></g></svg>';
}
function showCeremony() {
  showView('ceremony');
  var sign = $('cerSign');
  sign.classList.remove('play');
  var idEl = $('cerId');
  var idText = ecoAccount && ecoAccount.public_id ? '#' + ecoAccount.public_id : '—';
  $('cerName').textContent = ecoAccount ? ecoAccount.display_name : '';
  if (reducedMotion()) {
    idEl.textContent = idText;
    sign.classList.add('play');
    return;
  }
  // Cyfry odsłaniają się po kolei (kratka od razu — format jest
  // jeden w całym ekosystemie).
  idEl.innerHTML = '';
  idText.split('').forEach(function (ch, i) {
    var s = document.createElement('span');
    s.className = 'cer-digit';
    s.style.animationDelay = (0.55 + i * 0.16) + 's';
    s.textContent = ch;
    idEl.appendChild(s);
  });
  void sign.offsetWidth;
  sign.classList.add('play');
}
$('btnCerTutorial').addEventListener('click', function () { tutStep = 0; showView('tutorial'); });
$('btnCerProfile').addEventListener('click', function () { showView('profile'); });
$('btnCerLater').addEventListener('click', function () { showView(isPreliminary() ? 'profile' : 'chat'); });

// ------------------------------------------------------------ CF-30 epicki profil
var PROFILE_ACCENTS_FALLBACK = [
  { key: 'core', hex: '#3d348b', label: 'CORE (indygo)' },
  { key: 'saldo', hex: '#0a6e4f', label: 'SALDO (szmaragd)' },
  { key: 'halo', hex: '#c2185b', label: 'HALO (róż)' },
  { key: 'lens', hex: '#856800', label: 'LENS (złoto)' },
  { key: 'legal', hex: '#7a1f2b', label: 'LEGAL (bordo)' },
  { key: 'store', hex: '#374151', label: 'STORE (grafit)' },
];
function profileAccent() { return (ecoAccount && ecoAccount.profile_accent) || '#3d348b'; }
function renderProfile() {
  if (!ecoAccount) { showView('login'); return; }
  var accent = profileAccent();
  $('profileSign').innerHTML = axSignSvg(accent, 92);
  $('profileId').textContent = ecoAccount.public_id ? '#' + ecoAccount.public_id : '—';
  $('profileName').textContent = ecoAccount.display_name || '';
  var joined = '';
  if (ecoAccount.created_at) {
    var d = new Date(ecoAccount.created_at);
    if (!isNaN(d.getTime())) joined = 'W miasteczku od ' + d.toLocaleDateString('pl-PL', { month: 'long', year: 'numeric' });
  }
  $('profileJoined').textContent = joined;
  $('profileStage').textContent = isPreliminary()
    ? 'Konto wstępne (darmowe): numer ID, samouczek i wprowadzenie.'
    : 'Pełne konto AXUI.';
  syncLookSel();
  $('profilePrelimBox').hidden = !isPreliminary();
  // CF-33: karta właściciela tylko dla roli owner (z serwera);
  // lista sesji odświeża się przy każdym wejściu w profil.
  $('profileOwnerBox').hidden = ecoRole !== 'owner';
  refreshProfileSessions();
  // Warstwa publiczna
  var link = $('profilePublicLink');
  var publicUrl = ecoAccount.public_id ? 'https://core.axui.pl/p/' + ecoAccount.public_id : '#';
  link.href = publicUrl;
  link.textContent = ecoAccount.public_id ? 'core.axui.pl/p/' + ecoAccount.public_id : 'core.axui.pl/p/…';
  $('profilePublicNameNote').textContent = ecoAccount.profile_show_name === false ? ' (nazwa ukryta — widać tylko numer, znak i datę)' : ' i Twoją nazwę';
  $('profileShowName').checked = ecoAccount.profile_show_name !== false;
  var accBox = $('profileAccents');
  accBox.innerHTML = '';
  (regConfig && regConfig.profile_accents ? regConfig.profile_accents : PROFILE_ACCENTS_FALLBACK).forEach(function (a) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'accent-swatch' + (a.hex === accent ? ' on' : '');
    b.style.background = a.hex;
    b.title = a.label;
    b.setAttribute('aria-label', 'Kolor znaku: ' + a.label);
    b.addEventListener('click', function () { saveProfile({ profile_accent: a.hex }); });
    accBox.appendChild(b);
  });
  // Warstwa miasteczkowa: prawdziwe powiązania AppLink z /me +
  // aplikacje rozpoznające ten sam numer (uczciwie rozdzielone).
  var apps = $('profileApps');
  var linkNames = { core: 'CORE — mózg ekosystemu', saldo: 'SALDO — finanse i księgowość', halo: 'HALO — sekretarka głosowa' };
  var html = (ecoAppLinks || []).map(function (l) {
    return '<div class="profile-app"><b>' + esc(linkNames[l.app_key] || l.app_key) + '</b><span>' + (isPreliminary() ? 'powiązanie gotowe — wejście po pełnej rejestracji' : 'powiązanie: ' + esc(l.status)) + '</span></div>';
  }).join('');
  html += '<p class="meta" style="margin-top:8px">LENS (przeglądarka i poczta), LEGAL (asystent od umów) i Concordia (gra) rozpoznają ten sam numer ID — w Concordii jest on numerem Twojej postaci.</p>';
  apps.innerHTML = html;
  // Warstwa prywatna: wyłącznie pola, które konto naprawdę ma.
  var rows = [];
  rows.push(['E-mail (login)', ecoAccount.email || '—']);
  rows.push(['Telefon kontaktowy', ecoAccount.phone || 'nie podano']);
  rows.push(['Adres @axui.pl', ecoMailSuspended && ecoMailAddress ? ecoMailAddress + ' (zawieszony — wróci po wznowieniu abonamentu)' : (ecoMailAddress || (isPreliminary() ? 'powstanie przy pełnej rejestracji' : '—'))]);
  // Numer AXUI z silnika numerów: prawdziwy numer, prawdziwy
  // status zamówienia albo uczciwe "jeszcze nie" — nigdy atrapa.
  var phoneState;
  if (ecoPhone && ecoPhone.number) phoneState = ecoPhone.number;
  else if (isPreliminary()) phoneState = 'zamówimy z puli Zadarma przy pełnej rejestracji';
  else if (ecoPhone && ecoPhone.order_status === 'pending_approval') phoneState = 'zamówienie czeka na akceptację w „Potwierdzeniach"';
  else if (ecoPhone && ecoPhone.order_status === 'queued') phoneState = 'zamówienie w kolejce do zakupu';
  else if (ecoPhone && ecoPhone.order_status === 'failed') phoneState = 'zamówienie nie doszło do skutku — przydzielimy po aktywacji centrali';
  else if (ecoPhone && ecoPhone.order_status) phoneState = 'zamówienie: ' + ecoPhone.order_status;
  else phoneState = 'przydzielimy po aktywacji centrali';
  rows.push(['Numer AXUI', phoneState]);
  if (ecoAccount.address) rows.push(['Adres', ecoAccount.address]);
  if (ecoAccount.nip) rows.push(['NIP', ecoAccount.nip]);
  rows.push(['Rodzaj konta', ecoAccount.subject_type === 'osoba_prywatna' ? 'osoba prywatna' : ecoAccount.subject_type]);
  $('profilePrivate').innerHTML = rows.map(function (r) {
    return '<div class="profile-row"><b>' + esc(r[0]) + '</b><span>' + esc(r[1]) + '</span></div>';
  }).join('');
  $('btnProfileChat').hidden = isPreliminary();
}
function saveProfile(patch) {
  api('/v1/ecosystem/profile', { method: 'PUT', body: JSON.stringify(patch) }).then(function (r) {
    if (r.status === 200 && r.body.account) {
      ecoAccount = r.body.account;
      $('profileMsg').textContent = 'Zapisane. Tak widzi Cię teraz całe miasteczko.';
      renderProfile();
    } else {
      $('profileMsg').textContent = 'Nie udało się zapisać: ' + errText(r.body, r.status);
    }
  }).catch(function () { $('profileMsg').textContent = 'Brak połączenia z serwerem.'; });
}
$('profileShowName').addEventListener('change', function () { saveProfile({ profile_show_name: $('profileShowName').checked }); });
$('btnProfileTutorial').addEventListener('click', function () { startTutorialReplay(); });
$('btnProfileTutorial2').addEventListener('click', function () { startTutorialReplay(); });
$('btnProfileOffer').addEventListener('click', function () { showView('offer'); });
$('btnProfileChat').addEventListener('click', function () { showView(isPreliminary() ? 'offer' : 'chat'); });

// ------------------------------------------------------------ CF-30 oferta pełnego konta
function renderOffer() {
  if (!ecoAccount) { showView('login'); return; }
  if (!isPreliminary()) {
    $('offerMsg').textContent = 'To konto jest już pełne — adres i profil działają. Miłego mieszkania w miasteczku!';
    $('btnOfferBuy').hidden = true;
  } else if (ecoMailSuspended) {
    // CF-32: konto po zakończeniu abonamentu — uczciwy stan
    // i prosta droga powrotu (ten sam adres, ten sam numer ID).
    $('offerMsg').textContent = 'Twój abonament pełnej rejestracji się zakończył, więc konto wróciło do etapu darmowego. Numer ID i Twoje dane zostały na miejscu, a adres @axui.pl jest zawieszony — po wznowieniu abonamentu wróci ten sam adres.';
    $('btnOfferBuy').hidden = false;
  }
}
$('btnOfferBuy').addEventListener('click', function () {
  $('offerMsg').textContent = 'Przygotowuję płatność w Stripe…';
  api('/v1/ecosystem/rejestracja/checkout', { method: 'POST', body: '{}' }).then(function (r) {
    if (r.status === 201 && r.body.checkout_url) { location.href = r.body.checkout_url; return; }
    $('offerMsg').textContent = 'Nie udało się: ' + errText(r.body, r.status);
  }).catch(function () { $('offerMsg').textContent = 'Brak połączenia z serwerem.'; });
});
$('btnOfferLater').addEventListener('click', function () { showView('profile'); });

// ------------------------------------------------------------ samouk „Na dzień dobry"
// CF-30: samouczek tłumaczy WSZYSTKO po kolei — konto i numer ID,
// adres, numer z puli (uczciwie: dopiero przy aktywacji centrali),
// rozmowę zamiast klikania, każdą aplikację z osobna (także
// zaparkowane STORE — wprost), RODO i prawo oraz ofertę pełnego
// konta jako ostatni, spokojny krok bez presji. Ten samouczek
// jest wzorcem dla pozostałych aplikacji ekosystemu.
var TUT_STEPS = [
  { title: 'Na dzień dobry — witaj w miasteczku', body: 'Masz jedno konto na wszystko. CORE to mózg ekosystemu: na nim stoi cała rodzina aplikacji, a każda rozpoznaje Cię po tym samym koncie. Nie zakładasz kolejnych kont i niczego nie przepisujesz. Ten samouczek przeprowadzi Cię po kolei przez wszystko, co warto wiedzieć — możesz go pominąć w każdej chwili i wrócić z profilu, kiedy chcesz.', view: null },
  { title: 'Twój numer ID', body: 'Przy rejestracji dostałeś(-aś) numer ID — swój adres w całym ekosystemie, na zawsze ten sam. Zapisujemy go z kratką, np. #100. Po co? Bo może być stu Janów Kowalskich — numer rozstrzyga, który jest który. Numeru nie da się zmienić ani zgubić razem z hasłem, a po zamknięciu konta jest spalany: nikt nigdy nie podszyje się pod byłego właściciela. Ten sam numer jest numerem Twojej postaci w grze Concordia.', view: 'profile' },
  { title: 'Twój profil i jego warstwy', body: 'Profil to nie formularz — to Twoja tożsamość w miasteczku, w trzech warstwach. Publiczna (core.axui.pl/p/TwójNumer): tylko numer, znak i data dołączenia; nazwę możesz ukryć. Miasteczkowa: co widzą aplikacje i zalogowani mieszkańcy. Prywatna: e-mail, telefon, dokumenty — widzisz ją tylko Ty. Domyślnie wszystko jest prywatne, dopóki sam nie opublikujesz. Kolor swojego znaku wybierasz w profilu z palety kolorów podmiotów AXUI.', view: 'profile' },
  { title: 'Twój adres @axui.pl', body: 'Pełne konto dostaje adres pocztowy z Twojego imienia i nazwiska, np. jankowalski@axui.pl — to Twój adres w całym AXUI: nim przedstawiasz się aplikacjom i ludziom w miasteczku. Powstaje w chwili aktywacji pełnego konta (gdyby dwie osoby miały to samo imię i nazwisko, adres dostaje dopisek — numer ID zawsze Was rozróżni). Na koncie wstępnym adresu jeszcze nie ma i niczego nie udajemy: w profilu stoi to wprost.', view: 'profile' },
  { title: 'Numer telefonu AXUI', body: 'Przy pełnej rejestracji CORE sam zamawia dla Ciebie numer z puli Zadarma — kupuje na żądanie, nie trzymamy żadnego zapasu numerów. Nim HALO przedstawi Cię światu, a CORE rozpozna, że to Ty dzwonisz. Uczciwie: jeśli centrala jest nieaktywna albo zamówienie czeka na akceptację, numeru jeszcze nie ma — w profilu zobaczysz prawdziwy status zamówienia, nigdy wymyślony numer. Polski numer stacjonarny kosztuje 14 zł miesięcznie przy rozliczeniu co miesiąc; zamawiamy właśnie tak, pod limit 200 zł miesięcznie na numery — zamówienie ponad limit samo parkuje do akceptacji.', view: null },
  { title: 'Rozmowa zamiast klikania', body: 'W AXUI nie ma ekranu ustawień — wszystko załatwiasz rozmową z CORE, jak z człowiekiem: „zmień kolor mojego znaku", „pokaż mój profil tak, jak widzą go inni", „ile mam minut?". Na co dzień piszesz na czacie albo mówisz przez duży przycisk telefonu w Rozmowie (to rozmowa przez aplikację, nie połączenie operatorskie). CORE odpowiada z Twoich danych i niczego ważnego nie robi po cichu. Na koncie wstępnym czat jest jeszcze zamknięty — odblokuje go pełna rejestracja.', view: null },
  { title: 'Akceptacje — decyzja zawsze Twoja', body: 'Każda akcja o skutkach — wywołanie integracji, zakup, zmiana — najpierw czeka w „Potwierdzeniach" na Twoje „Zatwierdź". Odrzucenie niczego nie wykonuje. To nie przeszkadzajka, tylko zasada domu: CORE proponuje, Ty decydujesz.', view: 'approvals' },
  { title: 'SALDO — finanse i księgowość', body: 'SALDO pilnuje finansów: faktury, terminy, podatki i dokumenty, które same się pilnują. To osobna aplikacja na tym samym koncie — wchodzisz bez nowego logowania. SALDO ma własne plany PRO (to osobny produkt z własnym cennikiem); pełna rejestracja konta ich nie zawiera i niczego sama nie dopisuje.', view: 'ecosystem' },
  { title: 'HALO — sekretarka głosowa', body: 'HALO to Twoja sekretarka: odbiera, umawia, przypomina i mówi Twoim imieniem do dzwoniących. Żyje na tym samym koncie i tym samym numerze ID — gdy centrala telefoniczna ruszy, HALO dostanie Twój numer z puli i zacznie odbierać naprawdę.', view: 'ecosystem' },
  { title: 'LENS i LEGAL', body: 'LENS to przeglądarka i poczta z mózgiem CORE: wyszukiwanie z cytatami, czytelnik i skrzynka, która zamienia maile w karty decyzji. LEGAL to asystent od umów — wyłapuje kruczki i ryzykowne klauzule oraz pilnuje terminów prawnych. Pamiętaj: LEGAL jest asystentem, nie adwokatem. Obie aplikacje rozpoznają Twoje konto; LENS ma własny poziom PRO jako osobny produkt.', view: 'ecosystem' },
  { title: 'Concordia', body: 'Concordia to gra strategiczna ekosystemu, w której Twój numer konta jest numerem Twojej postaci: era trwa 100 prawdziwych dni, bez przyspieszaczy i płacenia za przewagę.', view: 'ecosystem' },
  { title: '„RODO i prawo" — wszystko w jednym miejscu', body: 'Każda aplikacja AXUI ma jedną zakładkę „RODO i prawo": polityka prywatności, polityka cookies, regulamin i klauzula AI, a przy niej Twoje zgody. Bez szukania po stopkach i bez prawniczego żargonu tam, gdzie da się po ludzku.', view: 'legal' },
  { title: '„Więcej" — cała maszyneria', body: 'Pod przyciskiem „Więcej" mieszka reszta: Mission Control, licznik minut, integracje, pamięć i pomoc. Na co dzień nie musisz tam zaglądać — od tego jest rozmowa. Kombajn jest w środku, spokój na zewnątrz.', view: 'more' },
  { title: 'Pełne konto — Twój wybór, bez presji', body: 'Samouczek masz za sobą. Konto wstępne zostaje z Tobą bezterminowo: numer ID, profil wstępny i ten samouczek masz za darmo, ile chcesz. Pełna rejestracja to abonament 15 zł miesięcznie. Odnawia się co miesiąc; możesz go zakończyć, kiedy chcesz — konto wraca wtedy do etapu darmowego, a numer ID i Twoje dane zostają. Pełne konto dokłada: dostęp do aplikacji, adres @axui.pl i pełny epicki profil. Zobacz ofertę, kiedy chcesz — nic nie wygasa i samo z siebie nic się nie włącza.', view: 'offer' },
  { title: 'To wszystko. Miłego mieszkania!', body: 'Samouczek znajdziesz zawsze w swoim profilu („Samouczek jeszcze raz"). A teraz: zajrzyj do profilu, a gdy zechcesz — porozmawiaj z CORE albo włącz pełne konto. Powodzenia w miasteczku!', view: 'profile' },
];
var tutStep = 0;
var tutReplay = false;
function startTutorialReplay() {
  tutReplay = true;
  tutStep = 0;
  showView('tutorial');
}
function tutSave(patch) {
  if (tutReplay) return;
  if (!isEcoSession()) return;
  api('/v1/ecosystem/tutorial', { method: 'PUT', body: JSON.stringify(patch) }).then(function (r) {
    if (r.status === 200 && r.body.account) ecoAccount = r.body.account;
  }).catch(function () { /* postęp lokalny i tak jest pokazany */ });
}
function renderTutorial() {
  var step = TUT_STEPS[Math.min(tutStep, TUT_STEPS.length - 1)];
  $('tutTitle').textContent = step.title;
  $('tutBody').textContent = step.body;
  $('tutDots').textContent = 'Krok ' + (Math.min(tutStep, TUT_STEPS.length - 1) + 1) + ' z ' + TUT_STEPS.length;
  var show = $('btnTutShow');
  show.hidden = !step.view;
  show.onclick = function () { showView(step.view); };
  $('btnTutNext').textContent = tutStep >= TUT_STEPS.length - 1 ? 'Zaczynamy' : 'Dalej';
}
$('btnTutNext').addEventListener('click', function () {
  if (tutStep >= TUT_STEPS.length - 1) {
    if (tutReplay) { tutReplay = false; showView('profile'); return; }
    tutSave({ step: TUT_STEPS.length - 1, done: true });
    // CF-30: po samouczku konto WSTĘPNE ląduje na ofercie pełnego
    // konta (krok, o który prosił właściciel), a pełne — w rozmowie.
    showView(isPreliminary() ? 'offer' : 'chat');
    return;
  }
  tutStep += 1;
  tutSave({ step: tutStep });
  renderTutorial();
});
$('btnTutSkip').addEventListener('click', function () {
  if (tutReplay) { tutReplay = false; showView('profile'); return; }
  tutSave({ step: tutStep, skipped: true });
  showView(isPreliminary() ? 'profile' : 'chat');
});

// ------------------------------------------------------------ CF-22 Ekosystem (AppLink)
// Widok „Więcej → Ekosystem": powiązania organizacji z rejestru
// AppLink (te same, które rejestracja CF-21 aktywuje od startu),
// status mechanizmu (ready / applink_unconfigured) i przejścia:
// klik „Przejdź" wystawia jednorazowy token (POST
// /v1/applink/tokens) i — moment 12 z katalogu WOW — punkt
// światła podróżuje po mapie ekosystemu z węzła CORE do węzła
// aplikacji docelowej, po czym przeglądarka podąża za adresem
// z tokenem. Reduced motion = natychmiastowe przejście.
var ECO_NODE_X = { saldo: 70, core: 260, halo: 450 };
function refreshEcosystem() {
  api('/v1/applink/links').then(function (r) {
    var statusEl = $('ecoStatus');
    var appsEl = $('ecoApps');
    if (r.status !== 200) {
      if (!key()) {
        statusEl.textContent = 'Powiązania konta zobaczysz po zalogowaniu.';
        appsEl.innerHTML = loginEncouragement();
      } else {
        statusEl.textContent = 'Brak danych — ' + errText(r.body, r.status);
        appsEl.innerHTML = '';
      }
      return;
    }
    var d = r.body;
    statusEl.innerHTML = d.status === 'ready'
      ? 'AppLink: <b>gotowe</b> — przejścia działają na jednorazowych tokenach (5 minut, jedno użycie). Powiązania tej organizacji są aktywne od rejestracji.'
      : 'Przejścia między aplikacjami: <b>wyłączone</b> — serwer nie ma jeszcze wspólnego klucza ekosystemu, więc przejścia bez logowania są wyłączone. Aplikacje działają osobno, każda z własnym logowaniem.';
    var icons = { core: '◉', saldo: '●', halo: '◠' };
    appsEl.innerHTML = d.apps.map(function (a) {
      var btn = a.is_here
        ? '<span class="eco-state">Jesteś tutaj — to dom Twojego konta i mózg ekosystemu.</span>'
        : a.url_status !== 'ready'
          ? '<span class="eco-state">Adres tej aplikacji nie jest jeszcze skonfigurowany — przejście włączy się, gdy aplikacja stanie na produkcji.</span>'
          : '<button class="act" data-applink="' + a.key + '"' + (d.status !== 'ready' ? ' disabled' : '') + '>Przejdź do ' + esc(a.name) + '</button>' +
            (d.status !== 'ready' ? ' <span class="eco-state">przejścia między aplikacjami wyłączone</span>' : '');
      return '<div class="card eco-app"><div class="eco-ico dot-' + a.key + '" aria-hidden="true">' + icons[a.key] + '</div>' +
        '<div class="grow"><b>' + esc(a.name) + '</b> <span class="eco-state">· powiązanie: ' + esc(a.link_status) + '</span>' +
        '<p class="meta" style="margin:4px 0 10px">' + esc(a.role) + '</p>' + btn + '</div></div>';
    }).join('');
    appsEl.querySelectorAll('[data-applink]').forEach(function (b) {
      b.addEventListener('click', function () { applinkGo(b.getAttribute('data-applink'), b); });
    });
  });
}
function applinkGo(target, btn) {
  btn.disabled = true;
  api('/v1/applink/tokens', { method: 'POST', body: JSON.stringify({ target_app: target }) }).then(function (r) {
    if (r.status !== 201 || !r.body.url) {
      $('ecoStatus').textContent = 'Przejście niedostępne: ' + (r.body.url_status === 'app_url_unconfigured' ? 'adres aplikacji nie jest skonfigurowany' : errText(r.body, r.status));
      btn.disabled = false;
      return;
    }
    var url = r.body.url;
    var dot = $('ecoDot');
    if (dot && !reducedMotion() && ECO_NODE_X[target]) {
      // Moment 12: the light point travels CORE -> target on the
      // ecosystem map, then the browser follows the token URL.
      dot.setAttribute('cx', String(ECO_NODE_X.core));
      dot.style.opacity = '1';
      dot.style.transition = 'cx 0.8s ease, opacity 0.2s ease';
      requestAnimationFrame(function () {
        dot.setAttribute('cx', String(ECO_NODE_X[target]));
        setTimeout(function () { location.href = url; }, 850);
      });
    } else {
      location.href = url;
    }
  });
}

// ------------------------------------------------------------ CF-22 tryb wideo (ekran połączenia)
// Kamera W APLIKACJI (UI_SYSTEM §10): zgodę wyraża użytkownik
// przyciskiem (getUserMedia pyta o nią dodatkowo), wskaźnik
// kamery jest jawny (czerwony punkt + napis). Co ~6 s jedna
// klatka idzie do /v1/core/vision — modelu wizyjnego z łańcucha
// routerów — a odpowiedź CORE mówi głosem męskim (ten sam
// speak(), co cała rozmowa) i zapisuje się TEKSTEM w logu
// rozmowy. Klatki nie są nigdzie zapisywane. Gdy serwer powie
// vision_unconfigured, kamera się nie włącza i status mówi to
// wprost. Wideo przez numer operatorski nie istnieje.
var videoState = { on: false, stream: null, timer: null, busy: false, known: null };
function videoStatusLine(text) {
  var el = $('videoStatus');
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || '';
}
function checkVisionAvailability() {
  return api('/v1/core/vision').then(function (r) {
    videoState.known = r.status === 200 ? r.body.status : 'vision_unconfigured';
    return videoState.known;
  }).catch(function () { videoState.known = 'vision_unconfigured'; return videoState.known; });
}
function captureVideoFrame() {
  var video = $('callVideo');
  if (!video || !video.videoWidth) return;
  var canvas = document.createElement('canvas');
  var scale = Math.min(1, 480 / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  var dataUrl = canvas.toDataURL('image/jpeg', 0.65);
  videoState.busy = true;
  api('/v1/core/vision', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl, question: 'Opisz krótko, co widzisz na obrazie z mojej kamery.' }) }).then(function (r) {
    videoState.busy = false;
    if (!videoState.on) return;
    if (r.status === 200 && r.body.text) {
      callPoke();
      callLogAdd('assistant', '(obraz) ' + r.body.text);
      speak(r.body.text);
    } else if (r.status === 503) {
      stopVideo();
      videoStatusLine('Tryb wideo wyłączony przez serwer: żaden skonfigurowany model nie przyjmuje obrazu. Kamera została wyłączona.');
    }
  }).catch(function () { videoState.busy = false; });
}
function startVideo() {
  var begin = function () {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      videoStatusLine('Ta przeglądarka nie udostępnia kamery (getUserMedia niedostępne) — tryb wideo jest niedostępny.');
      return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false }).then(function (stream) {
      videoState.stream = stream;
      videoState.on = true;
      $('callVideo').srcObject = stream;
      $('callVideoWrap').hidden = false;
      $('btnCallVideo').textContent = 'Wyłącz kamerę';
      $('btnCallVideo').setAttribute('aria-pressed', 'true');
      videoStatusLine('Kamera włączona — CORE co kilka sekund patrzy na obraz i odpowiada głosem. Klatki nie są zapisywane.');
      callLogAdd('tool', 'Tryb wideo włączony: CORE widzi obraz z kamery (wskaźnik kamery świeci na czerwono).');
      videoState.timer = setInterval(function () { if (!videoState.busy && !voiceActivity.speaking) captureVideoFrame(); }, 6000);
      setTimeout(function () { if (videoState.on && !videoState.busy) captureVideoFrame(); }, 1500);
    }).catch(function (err) {
      videoStatusLine('Nie udało się włączyć kamery: ' + (err && err.name ? err.name : 'brak zgody albo brak urządzenia') + '. CORE nadal Cię słyszy — rozmowa głosowa działa bez obrazu.');
    });
  };
  if (videoState.known === 'ready') { begin(); return; }
  checkVisionAvailability().then(function (status) {
    if (status !== 'ready') {
      videoStatusLine('Tryb wideo niedostępny: żaden skonfigurowany model nie przyjmuje obrazu — kamera nie zostanie włączona.');
      return;
    }
    begin();
  });
}
function stopVideo() {
  if (videoState.timer) { clearInterval(videoState.timer); videoState.timer = null; }
  if (videoState.stream) { videoState.stream.getTracks().forEach(function (t) { t.stop(); }); videoState.stream = null; }
  videoState.on = false;
  var v = $('callVideo');
  if (v) v.srcObject = null;
  if ($('callVideoWrap')) $('callVideoWrap').hidden = true;
  var btn = $('btnCallVideo');
  if (btn) { btn.textContent = 'Włącz kamerę'; btn.setAttribute('aria-pressed', 'false'); }
}
if ($('btnCallVideo')) $('btnCallVideo').addEventListener('click', function () {
  callPoke();
  if (videoState.on) { stopVideo(); videoStatusLine('Kamera wyłączona.'); callLogAdd('tool', 'Tryb wideo wyłączony.'); }
  else startVideo();
});

// ------------------------------------------------------------ CF-25: pasek intencji
// Jedno zdanie -> rozbiór w CORE -> (odczyt: dowód od razu) albo
// (zapis: plan -> Zatwierdź -> dowód + Cofnij). Pasek jest zwijalny
// i nigdy nie zasłania treści (zasada widoczności LUMEN).
var intentState = { currentId: null };
function intentRender(html) { var box = $('intentResult'); if (box) box.innerHTML = html; }
function intentRefreshBadge() {
  if (!key()) return;
  api('/v1/intents?status=awaiting_approval&limit=50').then(function (r) {
    var badge = $('intentPendingBadge');
    if (!badge) return;
    var n = (r.status === 200 && r.body.items) ? r.body.items.length : 0;
    badge.hidden = n === 0;
    badge.textContent = n > 0 ? ('Czeka na Ciebie: ' + n) : '';
  }).catch(function () { /* brak sieci: licznik zostaje ukryty */ });
}
function intentShow(dto) {
  intentState.currentId = dto.id;
  var html = '';
  if (dto.status === 'executed' && dto.proof && dto.proof.steps) {
    html = dto.proof.steps.map(function (s) {
      return '<div class="intent-proof"><b>' + esc(s.capability_id) + '</b><br>' + esc(s.summary) +
        (s.ref_id ? '<div class="intent-note">Dowód: rekord ' + esc(s.ref_id) + '</div>' : '') + '</div>';
    }).join('');
    if (dto.plan && dto.plan.reversible) {
      html += '<div class="row"><button class="ghost" id="intentUndo">Cofnij</button></div>';
    }
  } else if (dto.status === 'awaiting_approval' && dto.plan) {
    html = dto.plan.steps.map(function (s) {
      return '<div class="intent-effect"><b>' + esc(s.title) + ' (' + esc(s.app.toUpperCase()) + ')</b>' + esc(s.effect) +
        (s.availability !== 'live' ? '<div class="intent-note">Zdolność jeszcze niedostępna: ' + esc(s.pending_note || '') + '</div>' : '') + '</div>';
    }).join('');
    if (dto.plan.blocked_reason) {
      html += '<div class="intent-note">Plan czeka — wykonanie ruszy, gdy zdolność będzie żywa. Niczego nie wykonano.</div>';
    }
    html += '<div class="row"><button class="act" id="intentApprove">Zatwierdź</button><button class="danger" id="intentReject">Odrzuć</button></div>';
  } else if (dto.status === 'ambiguous' && dto.plan && dto.plan.options) {
    html = '<div class="intent-effect"><b>' + esc(dto.question || 'Którą czynność masz na myśli?') + '</b></div>' +
      dto.plan.options.map(function (o) {
        if (o.sentence) {
          return '<div class="row"><button class="ghost intent-option" data-sentence="' + esc(o.sentence) + '">' + esc(o.title) + '</button></div>';
        }
        return '<div class="row"><button class="ghost intent-option" data-cap="' + esc(o.capability_id) + '">' + esc(o.title) + '</button></div>';
      }).join('');
  } else if (dto.status === 'unrecognized') {
    html = '<div class="intent-effect">' + esc(dto.message || 'Nie rozpoznałem tej intencji.') + '</div>';
  } else if (dto.status === 'undone') {
    html = '<div class="intent-proof">Cofnięto. Skutki intencji zostały wycofane zgodnie ze śladem cofnięcia.</div>';
  } else if (dto.status === 'rejected') {
    html = '<div class="intent-proof">Odrzucono — niczego nie wykonano.</div>';
  } else if (dto.status === 'failed') {
    html = '<div class="intent-effect">Wykonanie nie powiodło się (' + esc(dto.error_code || 'błąd') + '). Bez fałszywego dowodu: sprawdź status zdolności.</div>';
  }
  intentRender(html);
  var approve = $('intentApprove');
  if (approve) approve.addEventListener('click', function () { intentAct('approve'); });
  var reject = $('intentReject');
  if (reject) reject.addEventListener('click', function () { intentAct('reject'); });
  var undo = $('intentUndo');
  if (undo) undo.addEventListener('click', function () { intentAct('undo'); });
  document.querySelectorAll('.intent-option').forEach(function (b) {
    b.addEventListener('click', function () {
      var sentence = b.getAttribute('data-sentence');
      if (sentence) {
        var input = $('intentInput');
        if (input) input.value = sentence;
        intentSubmit(null);
        return;
      }
      intentSubmit(b.getAttribute('data-cap'));
    });
  });
  if (dto.status === 'executed' && dto.proof && dto.proof.steps && dto.proof.steps.some(function (s) { return s.capability_id === 'core.theme.change'; })) {
    loadTheme();
  }
  intentRefreshBadge();
}
function intentAct(action) {
  if (!intentState.currentId) return;
  api('/v1/intents/' + encodeURIComponent(intentState.currentId) + '/' + action, { method: 'POST', body: '{}' }).then(function (r) {
    if (r.status === 200) intentShow(r.body);
    else intentRender('<div class="intent-effect">' + esc(errText(r.body, r.status)) + '</div>');
  });
}
function intentSubmit(resolveCapabilityId) {
  var input = $('intentInput');
  var text = input ? input.value.trim() : '';
  if (!text) { intentRender('<div class="intent-effect">Najpierw wpisz jedno zdanie — np. „Zapamiętaj: …".</div>'); return; }
  var payload = { text: text };
  if (resolveCapabilityId) payload.resolve_capability_id = resolveCapabilityId;
  intentRender('<div class="intent-note">Rozbieram zdanie…</div>');
  api('/v1/intents', { method: 'POST', body: JSON.stringify(payload) }).then(function (r) {
    if (r.status === 200 || r.status === 201) intentShow(r.body);
    else intentRender('<div class="intent-effect">' + esc(errText(r.body, r.status)) + '</div>');
  });
}
if ($('intentToggle')) $('intentToggle').addEventListener('click', function () {
  var panel = $('intentPanel');
  var open = panel.hidden;
  panel.hidden = !open;
  $('intentToggle').setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) { intentRefreshBadge(); var inp = $('intentInput'); if (inp) inp.focus(); }
});
if ($('intentSend')) $('intentSend').addEventListener('click', function () { intentSubmit(null); });
if ($('intentInput')) $('intentInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') intentSubmit(null); });
intentRefreshBadge();

// ---------------------------------------------------------- UI-UNIF: silnik motywu Nakładki Jednego UI
// Motyw mieszka w profilu CORE (GET/PUT /v1/theme, src/theme.ts), nie w
// localStorage: te same tokeny obowiązują w całej rodzinie. Przełącznik
// wyglądu w profilu (0.61, po usunięciu widoku „Ustawienia") i intencja
// „zmień mi motyw" piszą do jednego rekordu.
function applyThemeDto(dto) {
  if (!dto || !dto.css_vars) return;
  var root = document.documentElement;
  Object.keys(dto.css_vars).forEach(function (k) { root.style.setProperty(k, dto.css_vars[k]); });
  var attrs = dto.data_attrs || {};
  document.body.setAttribute('data-font', attrs.font_scale === '1.25' ? 'large' : 'normal');
  document.body.setAttribute('data-motion', attrs.motion === 'reduced' ? 'reduced' : 'full');
  document.body.setAttribute('data-motion-mode', attrs.motion_mode ? 'on' : 'off');
  document.body.classList.toggle('hc', attrs.contrast === 'high');
  var p = dto.prefs || {};
  root.setAttribute('data-look', p.look || 'wyglad-3');
  if ($('themeLookSel')) $('themeLookSel').value = p.look || 'wyglad-3';
  if ($('themeVariantSel')) $('themeVariantSel').value = p.variant || 'domyslny';
  if ($('themeFontChk')) $('themeFontChk').checked = p.font_scale === 1.25;
  if ($('themeMotionChk')) $('themeMotionChk').checked = p.motion === 'reduced';
  if ($('themeMotionModeChk')) $('themeMotionModeChk').checked = p.motion_mode === true;
  if ($('hcChk')) $('hcChk').checked = attrs.contrast === 'high';
  syncLookSel();
}
function loadTheme() {
  if (!key()) return;
  api('/v1/theme').then(function (r) { if (r.status === 200) applyThemeDto(r.body); });
}
function putTheme(patch, msg) {
  api('/v1/theme', { method: 'PUT', body: JSON.stringify(patch) }).then(function (r) {
    if (r.status === 200) {
      applyThemeDto(r.body);
      if ($('themeMsg')) $('themeMsg').textContent = msg || 'Motyw zapisany w profilu CORE — obowiązuje w całej rodzinie.';
    } else if ($('themeMsg')) {
      $('themeMsg').textContent = 'Nie udało się zapisać motywu (' + r.status + ').';
    }
  });
}
if ($('themeLookSel')) $('themeLookSel').addEventListener('change', function () { putTheme({ look: $('themeLookSel').value }, 'Wygląd zapisany w profilu CORE — obowiązuje w całej rodzinie.'); });
if ($('themeVariantSel')) $('themeVariantSel').addEventListener('change', function () { putTheme({ variant: $('themeVariantSel').value }); });
if ($('themeFontChk')) $('themeFontChk').addEventListener('change', function () { putTheme({ font_scale: $('themeFontChk').checked ? 1.25 : 1 }); });
if ($('themeMotionChk')) $('themeMotionChk').addEventListener('change', function () { putTheme({ motion: $('themeMotionChk').checked ? 'reduced' : 'full' }); });
if ($('themeMotionModeChk')) $('themeMotionModeChk').addEventListener('change', function () { putTheme({ motion_mode: $('themeMotionModeChk').checked }); });
loadTheme();

// ---------------------------------------------------------- 0.61: przełącznik wyglądu w PROFILU
// Widok „Ustawienia" zniknął (zasada właściciela: brak ekranu
// ustawień), ale wybór wyglądu zostaje — w profilu, poza ustawieniami
// (doprecyzowanie właściciela 2026-12-23 03:22). Model: start =
// Wygląd 3 jasny; opcje = Wygląd 3 ciemny, minimalistyczny,
// gamingowy ciemny; zapisany wybór użytkownika wygrywa. Przełącznik
// pisze do tych samych dwóch rejestrów, co wcześniej: wyglądu
// rodziny (profil CORE, PUT /v1/theme) i jasności powłoki
// (localStorage core_theme) — bez nowego magazynu stanu.
function currentLookChoice() {
  var look = document.documentElement.getAttribute('data-look') || 'wyglad-3';
  var theme = 'light';
  try { theme = localStorage.getItem('core_theme') || 'light'; } catch (e) { /* storage unavailable */ }
  if (look === 'wyglad-1') return 'minimalistyczny';
  if (look === 'wyglad-2') return 'gamingowy-ciemny';
  return theme === 'dark' ? 'w3-ciemny' : 'w3-jasny';
}
function syncLookSel() {
  var s = $('lookSel');
  if (s) s.value = currentLookChoice();
}
if ($('lookSel')) $('lookSel').addEventListener('change', function () {
  var map = {
    'w3-jasny': ['wyglad-3', 'light'],
    'w3-ciemny': ['wyglad-3', 'dark'],
    'minimalistyczny': ['wyglad-1', 'light'],
    'gamingowy-ciemny': ['wyglad-2', 'dark']
  };
  var m = map[$('lookSel').value];
  if (!m) return;
  try { localStorage.setItem('core_theme', m[1]); } catch (e) { /* storage unavailable */ }
  applyTheme();
  putTheme({ look: m[0] });
  if ($('lookMsg')) $('lookMsg').textContent = 'Zastosowano na żywo. Zapisany wybór zostaje — CORE zacznie od niego przy kolejnym wejściu.';
});


// ---------------------------------------------------------- AETHER (2026-12-16)
// Centrum dowodzenia na czacie + ceremonia sygnatury świetlnej.
// Zakres: wyłącznie warstwa prezentacji. Deck czyta te same prawdziwe
// endpointy, z których korzystają Mission Control i panel admina;
// ceremonia to WebGPU/WGSL z fallbackiem canvas 2D (statyczny kadr).
// Żadnych nowych wywołań zapisu, żadnych fikcyjnych wskaźników.

// ---- deck: żywy stan AI ----
function aetherTile(k, v, s, alert) {
  return '<div class="deck-tile' + (alert ? ' alert' : '') + '"><span class="k">' + esc(k) + '</span>' +
    '<span class="v">' + esc(v) + '</span>' + (s ? '<span class="s">' + esc(s) + '</span>' : '') + '</div>';
}
var AETHER_BRAIN_LABELS = { full: 'pełna moc', degraded: 'zdegradowany', rules_only: 'tylko reguły', off: 'tryb ręczny' };
var AETHER_GOV_LABELS = { ok: 'w normie', warn_70: '70% puli', alert_90: '90% puli', exhausted: 'pula wyczerpana' };
function refreshAetherDeck() {
  var grid = $('deckGrid'); if (!grid) return;
  if (!key()) { grid.innerHTML = '<div class="deck-empty">Brak klucza sesji — zaloguj się, aby zobaczyć żywy stan CORE.</div>'; return; }
  Promise.all([api('/v1/core/status'), api('/v1/mission-control')]).then(function (rs) {
    var st = rs[0], mc = rs[1];
    var tiles = [];
    // Model czatu: najpierw lustro pigułki (model, który realnie
    // odpowiedział w ostatniej turze), potem głowa łańcucha ze statusu.
    var pillTxt = ($('providerPill').textContent || '').replace(/^model:\s*/, '').trim();
    if (st.status === 200 && st.body.providers) {
      var head = null, configured = 0;
      st.body.providers.forEach(function (p) { if (p.status !== 'unconfigured') { configured++; if (!head) head = p; } });
      if (pillTxt && pillTxt !== '—') tiles.push(aetherTile('Odpowiada', pillTxt, head ? 'łańcuch: ' + head.provider + '/' + head.model : ''));
      else if (head) tiles.push(aetherTile('Model czatu', head.provider + '/' + head.model, 'skonfigurowanych w łańcuchu: ' + configured));
    }
    if (st.status === 200 && st.body.failsafe) {
      var mode = st.body.failsafe.brain_mode || 'full';
      var circuits = st.body.failsafe.circuits || [];
      var open = circuits.filter(function (c) { return (c.state || c.circuit_state) === 'open'; }).length;
      tiles.push(aetherTile('Tryb mózgu', AETHER_BRAIN_LABELS[mode] || mode, 'obwody otwarte: ' + open + ' z ' + circuits.length, mode !== 'full' || open > 0));
    }
    if (mc.status === 200) {
      var d = mc.body, by = d.pyramid.missions_by_status || {};
      tiles.push(aetherTile('Misje w toku', String(d.pyramid.missions_in_progress), 'kolejka: ' + (by.queued || 0) + ' · ukończone: ' + (by.done || 0)));
      tiles.push(aetherTile('Do zatwierdzenia', String(d.core.pending_approvals), 'kroki misji: ' + d.pyramid.steps_waiting_approval, d.core.pending_approvals > 0));
      tiles.push(aetherTile('Zapora wyjść (24 h)', d.fortress.blocked + ' zablokowanych', 'dozwolone/ukończone: ' + ((d.fortress.by_outcome.authorized || 0) + (d.fortress.by_outcome.completed || 0)), d.fortress.blocked > 0));
      tiles.push(aetherTile('Minuty', d.core.minutes.remaining + ' / ' + d.core.minutes.limit, 'agenci aktywni: ' + d.core.agents_active));
      var tiers = (d.budgets.neurons && d.budgets.neurons.tiers) || [];
      if (tiers.length) {
        var used = 0, budget = 0;
        tiers.forEach(function (t) { used += (t.used_neurons + t.reserved_neurons); budget += t.budget_neurons; });
        tiles.push(aetherTile('Neurony dziś', used + ' / ' + budget, 'dzień: ' + d.budgets.neurons.day));
      }
      var dw = d.budgets.d1_writes;
      if (dw && dw.writes !== undefined) {
        tiles.push(aetherTile('Zapisy D1', dw.writes + ' / ' + dw.limit, 'poziom: ' + (AETHER_GOV_LABELS[dw.level] || dw.level), dw.level === 'alert_90' || dw.level === 'exhausted'));
      }
      $('deckMeta').textContent = 'stan: ' + String(d.generated_at || '').replace('T', ' ').slice(0, 19) + ' UTC · dotknij, aby odświeżyć';
    }
    grid.innerHTML = tiles.length ? tiles.join('') : '<div class="deck-empty">Brak danych stanu — endpointy nie zwróciły jeszcze wyników.</div>';
    // Kafelki admina: tylko gdy sesja jest adminem i endpoint odpowie 200.
    if (state.isAdmin) {
      api('/v1/admin/free-quota').then(function (r) {
        if (r.status !== 200) return;
        var ex = (r.body.degradation && r.body.degradation.exhausted) || [];
        var extra = aetherTile('Darmowe limity', ex.length ? 'odcięci: ' + ex.map(function (e) { return e.provider; }).join(', ') : 'wszyscy dostawcy w limicie',
          'misje w kolejce do resetu: ' + ((r.body.degradation && r.body.degradation.deferred_missions) || 0), ex.length > 0);
        api('/v1/admin/guardians').then(function (g) {
          if (g.status === 200) {
            var active = (g.body.guardians || []).filter(function (x) { return x.status === 'active'; }).length;
            extra += aetherTile('Strażnicy „błąd raz”', active + ' aktywnych', 'zdejmuje tylko człowiek');
          }
          grid.innerHTML += extra;
        });
      });
    }
  }).catch(function () { /* deck zostaje przy poprzednim stanie */ });
}
if ($('aetherDeck')) $('aetherDeck').addEventListener('click', refreshAetherDeck);
var _aetherShowView = showView;
showView = function (name) {
  _aetherShowView(name);
  if (name === 'chat') { refreshAetherDeck(); aetherMaybeStart(); }
};
document.addEventListener('visibilitychange', function () {
  if (!document.hidden && $('view-chat').classList.contains('on')) refreshAetherDeck();
});

// ---- ceremonia: sygnatura świetlna (WebGPU/WGSL + fallback 2D) ----
// Adaptacja modułu zweryfikowanego w warsztacie Nakładki Jednego UI
// (ten sam układ uniformów 64 B i stride cząstki 32 B). Kształty CORE:
// 'core' = pierścień + gęsty rdzeń + orbita (start aplikacji);
// 'seal' = pierścień + ptaszek (decyzja: ukończona misja).
var AETHER_MAX = 20000;
var AETHER_TIERS = [16000, 8000, 3000];
var aether = { ready: false, failed: false, tier: 1, count: 8000, raf: 0, playing: false,
  startT: 0, lastT: 0, dur: 3000, frames: 0, ft: 0, started: false, lastSeal: 0,
  params: { calm: 0.45, bright: 0.95, size: 3.2, r: 0.647, g: 0.627, b: 1.0 } };
var aetherGpu = null;

var AETHER_COMPUTE_WGSL = [
  'struct U { dt: f32, time: f32, count: u32, snap: f32, calm: f32, bright: f32, size: f32, w: f32, h: f32, pad0: f32, pad1: f32, pad2: f32, color: vec3f, pad3: f32 }',
  'struct P { pos: vec2f, vel: vec2f, tgt: vec2f, seed: f32, sz: f32 }',
  '@group(0) @binding(0) var<uniform> u: U;',
  '@group(0) @binding(1) var<storage, read_write> ps: array<P>;',
  '@compute @workgroup_size(128)',
  'fn cs(@builtin(global_invocation_id) gid: vec3u) {',
  '  let i = gid.x;',
  '  if (i >= u.count) { return; }',
  '  var p = ps[i];',
  '  if (u.snap > 0.5) { p.pos = p.tgt; p.vel = vec2f(0.0, 0.0); ps[i] = p; return; }',
  '  let dt = min(u.dt, 0.05);',
  '  let k = mix(30.0, 9.0, u.calm);',
  '  let damp = exp(-dt * mix(2.0, 4.2, u.calm));',
  '  var f = (p.tgt - p.pos) * k;',
  '  let shim = (1.0 - u.calm * 0.75) * 26.0;',
  '  let ph = p.seed * 39.7;',
  '  f += vec2f(sin(u.time * 1.7 + ph), cos(u.time * 1.3 + ph * 1.7)) * shim;',
  '  p.vel = (p.vel + f * dt) * damp;',
  '  p.pos = p.pos + p.vel * dt;',
  '  ps[i] = p;',
  '}'
].join('\n');

var AETHER_RENDER_WGSL = [
  'struct U { dt: f32, time: f32, count: u32, snap: f32, calm: f32, bright: f32, size: f32, w: f32, h: f32, pad0: f32, pad1: f32, pad2: f32, color: vec3f, pad3: f32 }',
  'struct P { pos: vec2f, vel: vec2f, tgt: vec2f, seed: f32, sz: f32 }',
  '@group(0) @binding(0) var<uniform> u: U;',
  '@group(0) @binding(2) var<storage, read> psR: array<P>;',
  'struct VOut { @builtin(position) clip: vec4f, @location(0) uv: vec2f, @location(1) tw: f32 }',
  '@vertex',
  'fn vs(@builtin(instance_index) idx: u32, @builtin(vertex_index) vi: u32) -> VOut {',
  '  let p = psR[idx];',
  '  var corners = array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0));',
  '  let c = corners[vi];',
  '  let px = p.pos + c * (u.size * p.sz);',
  '  var o: VOut;',
  '  o.clip = vec4f(px.x / u.w * 2.0 - 1.0, 1.0 - px.y / u.h * 2.0, 0.0, 1.0);',
  '  o.uv = c;',
  '  o.tw = 0.75 + 0.25 * sin(u.time * 2.2 + p.seed * 43.0);',
  '  return o;',
  '}',
  '@fragment',
  'fn fs(in: VOut) -> @location(0) vec4f {',
  '  let d = length(in.uv);',
  '  let a = pow(max(0.0, 1.0 - d), 2.0) * u.bright * in.tw;',
  '  return vec4f(u.color * a, a);',
  '}'
].join('\n');

function aetherAccent() {
  var raw = getComputedStyle(document.documentElement).getPropertyValue('--acc').trim();
  var m = raw.match(/^#([0-9a-f]{6})$/i);
  if (m) {
    aether.params.r = parseInt(m[1].substr(0, 2), 16) / 255;
    aether.params.g = parseInt(m[1].substr(2, 2), 16) / 255;
    aether.params.b = parseInt(m[1].substr(4, 2), 16) / 255;
    return raw;
  }
  var rgb = raw.match(/(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) {
    aether.params.r = rgb[1] / 255; aether.params.g = rgb[2] / 255; aether.params.b = rgb[3] / 255;
    return 'rgb(' + rgb[1] + ',' + rgb[2] + ',' + rgb[3] + ')';
  }
  return '#a5a0ff';
}
function aetherShapePoints(shape, w, h, n) {
  var pts = [], cx = w / 2, cy = h / 2, i, a, t;
  if (shape === 'seal') {
    var R2 = Math.min(w, h) * 0.30;
    for (i = 0; i < n; i++) {
      if (Math.random() < 0.62) { a = Math.random() * Math.PI * 2; var r2 = R2 * (0.93 + Math.random() * 0.14); pts.push([cx + Math.cos(a) * r2, cy + Math.sin(a) * r2]); }
      else {
        var seg = [[-0.48, 0.02], [-0.14, 0.38], [0.56, -0.42]], s = Math.random() < 0.4 ? 0 : 1;
        t = Math.random();
        pts.push([cx + (seg[s][0] + (seg[s + 1][0] - seg[s][0]) * t) * R2 + (Math.random() - 0.5) * 3,
                  cy + (seg[s][1] + (seg[s + 1][1] - seg[s][1]) * t) * R2 + (Math.random() - 0.5) * 3]);
      }
    }
    return pts;
  }
  // 'core': pierścień + gęsty rdzeń + cienka orbita
  var R = Math.min(w, h) * 0.27;
  for (i = 0; i < n; i++) {
    var pick = Math.random();
    if (pick < 0.52) { a = Math.random() * Math.PI * 2; var rr = R * (0.92 + Math.random() * 0.16); pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]); }
    else if (pick < 0.82) { a = Math.random() * Math.PI * 2; var cr = Math.sqrt(Math.random()) * R * 0.34; pts.push([cx + Math.cos(a) * cr, cy + Math.sin(a) * cr]); }
    else { a = Math.random() * Math.PI * 2; var or2 = R * 1.5 * (0.97 + Math.random() * 0.06); pts.push([cx + Math.cos(a) * or2, cy + Math.sin(a) * or2 * 0.92]); }
  }
  return pts;
}
function aetherWriteUniforms(dt, time, snap) {
  if (!aetherGpu) return;
  var cv = $('aetherCanvas');
  var buf = new ArrayBuffer(64), dv = new DataView(buf);
  dv.setFloat32(0, dt, true); dv.setFloat32(4, time, true);
  dv.setUint32(8, aether.count, true); dv.setFloat32(12, snap, true);
  dv.setFloat32(16, aether.params.calm, true); dv.setFloat32(20, aether.params.bright, true);
  dv.setFloat32(24, aether.params.size, true);
  dv.setFloat32(28, cv.width, true); dv.setFloat32(32, cv.height, true);
  dv.setFloat32(48, aether.params.r, true); dv.setFloat32(52, aether.params.g, true); dv.setFloat32(56, aether.params.b, true);
  aetherGpu.device.queue.writeBuffer(aetherGpu.uBuf, 0, buf);
}
function aetherFrame(dt, time, snap) {
  var dev = aetherGpu.device;
  aetherWriteUniforms(dt, time, snap);
  var enc = dev.createCommandEncoder();
  var cp = enc.beginComputePass();
  cp.setPipeline(aetherGpu.cPipe); cp.setBindGroup(0, aetherGpu.bind);
  cp.dispatchWorkgroups(Math.ceil(aether.count / 128)); cp.end();
  var rp = enc.beginRenderPass({ colorAttachments: [{
    view: aetherGpu.ctx.getCurrentTexture().createView(),
    loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
  rp.setPipeline(aetherGpu.rPipe); rp.setBindGroup(0, aetherGpu.bind);
  rp.draw(6, aether.count); rp.end();
  dev.queue.submit([enc.finish()]);
}
function aetherHide() {
  aether.playing = false;
  if (aether.raf) cancelAnimationFrame(aether.raf);
  aether.raf = 0;
  var ov = $('aetherCeremony');
  if (!ov || ov.hidden) return;
  ov.classList.add('out');
  setTimeout(function () { ov.hidden = true; ov.classList.remove('out'); }, 480);
}
function aetherLoop(now) {
  if (!aether.playing) return;
  var t = now - aether.startT;
  var dt = Math.min(0.05, (now - (aether.lastT || now)) / 1000); aether.lastT = now;
  try { aetherFrame(dt, t / 1000, 0); } catch (e) { aetherHide(); return; }
  aether.frames++; aether.ft += dt;
  if (aether.frames >= 90) {
    var fps = aether.frames / Math.max(aether.ft, 0.001);
    aether.frames = 0; aether.ft = 0;
    if (fps < 38 && aether.tier < AETHER_TIERS.length - 1) { aether.tier++; aether.count = AETHER_TIERS[aether.tier]; }
  }
  if (t >= aether.dur) { aetherHide(); return; }
  aether.raf = requestAnimationFrame(aetherLoop);
}
function aetherFallback2D(shape) {
  // Brak WebGPU: ten sam kształt jako statyczny kadr canvas 2D.
  var cv = $('aetherCanvas'); if (!cv) return;
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  cv.width = Math.round(cv.clientWidth * dpr); cv.height = Math.round(cv.clientHeight * dpr);
  var ctx = cv.getContext('2d'); if (!ctx) return;
  var col = aetherAccent();
  var pts = aetherShapePoints(shape, cv.width, cv.height, 900);
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 8 * dpr;
  pts.forEach(function (p) {
    ctx.beginPath(); ctx.arc(p[0], p[1], (1.1 + Math.random() * 1.3) * dpr, 0, Math.PI * 2); ctx.fill();
  });
}
function aetherPlay(shape) {
  var ov = $('aetherCeremony'); if (!ov) return;
  aetherAccent();
  ov.hidden = false; ov.classList.remove('out');
  var reduced = reducedMotion();
  if (aether.ready && aetherGpu) {
    try {
      var cv = $('aetherCanvas');
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      cv.width = Math.round(window.innerWidth * dpr); cv.height = Math.round(window.innerHeight * dpr);
      aether.count = AETHER_TIERS[aether.tier];
      aether.params.size = 3.2 * dpr;
      var pts = aetherShapePoints(shape, cv.width, cv.height, aether.count);
      var data = new Float32Array(AETHER_MAX * 8);
      for (var i = 0; i < aether.count; i++) {
        var o = i * 8, p = pts[i % pts.length];
        data[o] = Math.random() * cv.width; data[o + 1] = Math.random() * cv.height;
        data[o + 2] = 0; data[o + 3] = 0;
        data[o + 4] = p[0]; data[o + 5] = p[1];
        data[o + 6] = Math.random(); data[o + 7] = 0.6 + Math.random() * 0.9;
      }
      aetherGpu.device.queue.writeBuffer(aetherGpu.pBuf, 0, data.buffer, 0, aether.count * 32);
      if (reduced) {
        aetherFrame(0, 0, 1);
        setTimeout(aetherHide, 1400);
        return;
      }
      // Wybór sędziego CORE (pokaz AXUI, 2026-12-18): ceremonia startu
      // wariant B „Rysowanie linii" ~0,9 s — startowa sygnatura domyka się
      // w 900 ms (wcześniej 3000 ms); pieczęć decyzji (seal) bez zmian.
      aether.dur = shape === 'seal' ? 1500 : 900;
      aether.playing = true; aether.frames = 0; aether.ft = 0;
      aether.startT = performance.now(); aether.lastT = 0;
      if (aether.raf) cancelAnimationFrame(aether.raf);
      aether.raf = requestAnimationFrame(aetherLoop);
      return;
    } catch (e) { /* spadamy do fallbacku 2D */ }
  }
  aetherFallback2D(shape);
  setTimeout(aetherHide, reduced ? 1400 : 1900);
}
function aetherMaybeStart() {
  if (aether.started || !key()) return;
  if (!$('view-chat').classList.contains('on')) return;
  // Inicjalizacja WebGPU jest asynchroniczna — daj jej chwilę, zanim
  // ceremonia zdecyduje się na fallback 2D (maks. 3 próby co 500 ms).
  if (!aether.ready && !aether.failed && (aetherMaybeStart.tries || 0) < 3) {
    aetherMaybeStart.tries = (aetherMaybeStart.tries || 0) + 1;
    setTimeout(aetherMaybeStart, 500);
    return;
  }
  aether.started = true;
  aetherPlay('core');
}
if ($('aetherCeremony')) {
  $('aetherCeremony').addEventListener('click', aetherHide);
  document.addEventListener('keydown', function (e) {
    if (!$('aetherCeremony').hidden && (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ')) aetherHide();
  });
}
// Decyzja = ukończona misja: istniejąca konstelacja findings dostaje
// pieczęć sygnatury (ten sam moment, druga warstwa światła).
if (typeof renderConstellation === 'function') {
  var _aetherRenderConstellation = renderConstellation;
  renderConstellation = function (mission, findings) {
    _aetherRenderConstellation(mission, findings);
    var now = Date.now();
    if (now - aether.lastSeal > 10000) { aether.lastSeal = now; aetherPlay('seal'); }
  };
}
(function aetherInit() {
  try {
    var cores = navigator.hardwareConcurrency || 4;
    var mem = navigator.deviceMemory || 4;
    aether.tier = (cores >= 8 && mem >= 4) ? 0 : (cores >= 4 ? 1 : 2);
    aether.count = AETHER_TIERS[aether.tier];
    if (!('gpu' in navigator) || !navigator.gpu) { aether.failed = true; return; }
    navigator.gpu.requestAdapter().then(function (adapter) {
      if (!adapter) throw new Error('brak adaptera');
      return adapter.requestDevice();
    }).then(function (device) {
      var cv = $('aetherCanvas');
      var ctx = cv.getContext('webgpu');
      if (!ctx) throw new Error('brak kontekstu webgpu');
      var format = navigator.gpu.getPreferredCanvasFormat();
      ctx.configure({ device: device, format: format, alphaMode: 'premultiplied' });
      var pBuf = device.createBuffer({ size: AETHER_MAX * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      var uBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      var layout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }
      ] });
      var bind = device.createBindGroup({ layout: layout, entries: [
        { binding: 0, resource: { buffer: uBuf } },
        { binding: 1, resource: { buffer: pBuf } },
        { binding: 2, resource: { buffer: pBuf } }
      ] });
      var pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
      var cPipe = device.createComputePipeline({ layout: pipeLayout,
        compute: { module: device.createShaderModule({ code: AETHER_COMPUTE_WGSL }), entryPoint: 'cs' } });
      var rPipe = device.createRenderPipeline({ layout: pipeLayout,
        vertex: { module: device.createShaderModule({ code: AETHER_RENDER_WGSL }), entryPoint: 'vs' },
        fragment: { module: device.createShaderModule({ code: AETHER_RENDER_WGSL }), entryPoint: 'fs',
          targets: [{ format: format, blend: {
            color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } } }] },
        primitive: { topology: 'triangle-list' } });
      aetherGpu = { device: device, ctx: ctx, cPipe: cPipe, rPipe: rPipe, bind: bind, pBuf: pBuf, uBuf: uBuf };
      aether.ready = true;
      // Jeśli ceremonia startu zdążyła już pójść fallbackiem, nie
      // powtarzamy jej; GPU dołączy przy pierwszej decyzji.
    }).catch(function () { aether.failed = true; aether.ready = false; aetherGpu = null; });
  } catch (e) { aether.failed = true; }
})();
// Boot: deck + ceremonia startu dla zalogowanej sesji. CF-33:
// wołane dopiero, gdy sesja potwierdzi się serwerowo (boot /me
// albo logowanie/rejestracja) — powłoka nie ma lokalnego tokenu,
// po którym mogłaby zgadnąć zalogowanie.
function onSessionLive() {
  refreshAetherDeck();
  aetherMaybeStart();
  setTimeout(refreshAetherDeck, 1600);
}
