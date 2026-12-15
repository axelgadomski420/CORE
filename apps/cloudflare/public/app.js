'use strict';
/* CORE PWA cockpit (CF-9), visual identity LUMEN (CF-13). Plain script, no build step: the Worker
 * serves this file at /app.js. Everything here talks to the real
 * /v1 API of the same application; the API key lives only in this
 * browser's localStorage. Voice in/out is the browser's Web Speech
 * (pl-PL) and is labelled as such; server transcription exists only
 * when the Worker has a Groq key (see /v1/core/status). */
var $ = function (id) { return document.getElementById(id); };
var state = { sessionId: null, busy: false, wakeLock: null, recognition: null };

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
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function errText(body, status) {
  if (body && body.error) return body.error.code + ' — ' + body.error.message;
  return 'HTTP ' + status;
}

// ------------------------------------------------------------ views
function showView(name) {
  document.querySelectorAll('nav button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-view') === name); });
  document.querySelectorAll('.view').forEach(function (v) { v.classList.toggle('on', v.id === 'view-' + name); });
  if (name === 'counter') refreshCounter();
  if (name === 'integrations') refreshIntegrations();
  if (name === 'memory') { refreshMemory(); refreshSummaries(); refreshLogs(); }
  if (name === 'mission') refreshMission();
  if (name === 'approvals') refreshApprovals();
  if (name === 'dreams') { refreshBrief(); refreshDreams(); }
  if (name === 'admin') refreshAdmin();
}
document.querySelectorAll('nav button').forEach(function (b) {
  b.addEventListener('click', function () { showView(b.getAttribute('data-view')); });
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
function speakBrowser(text) {
  if (!('speechSynthesis' in window)) {
    $('voiceNote').textContent = 'Ta przeglądarka nie ma syntezy mowy — odpowiedzi tylko tekstowo.';
    return;
  }
  try {
    var u = new SpeechSynthesisUtterance(text);
    u.lang = 'pl-PL';
    window.speechSynthesis.speak(u);
  } catch (e) { /* browser voice unavailable */ }
}
function speak(text) {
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
      serverAudio.play().catch(function () { speakBrowser(text); });
    })
    .catch(function () { speakBrowser(text); });
}
function stopServerAudio() {
  if (serverAudio) { try { serverAudio.pause(); } catch (e) {} serverAudio = null; }
  if (serverAudioUrl) { try { URL.revokeObjectURL(serverAudioUrl); } catch (e) {} serverAudioUrl = null; }
}
function stopPlayback() {
  stopServerAudio();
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
      addMsg('assistant', r.body.reply, r.body.provider + ' · ' + r.body.model);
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
    if (r.status !== 200) { $('telephonyBox').textContent = 'Brak danych — sprawdź klucz API.'; return; }
    if (r.body.status === 'telephony_unconfigured') {
      $('telephonyBox').innerHTML = '<span class="empty">telephony_unconfigured — żadna integracja telefoniczna nie jest zarejestrowana dla tej organizacji, więc CORE nie ma żadnych danych o połączeniach. Zarejestruj integrację ze statusem połączeń (tool_name: telephony_call_status), aby tu widzieć prawdziwe zdarzenia. Połączeń 24/7 nie prowadzi przeglądarka — od tego jest mostek SIP po stronie integracji.</span>';
      return;
    }
    var html = '<div class="kv"><span>Integracje telefoniczne</span><b>' + r.body.integrations.length + '</b></div>';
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
    if (r.status !== 200) { $('numbersBox').textContent = 'Brak danych — sprawdź klucz API.'; return; }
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
      html += '<div class="empty">unconfigured — brak sekretów ZADARMA_API_KEY / ZADARMA_API_SECRET w Workerze. Rejestr i ustawienia działają, ale żaden zakup się nie wykona.</div>';
    }
    (d.numbers || []).forEach(function (n) {
      html += '<div class="kv"><span>' + esc(n.number) + ' · ' + esc(n.role) + (n.person_id ? ' · ' + esc(n.person_id) : '') + '</span><b>' + esc(n.status) + (n.period_end ? ' · do ' + esc(String(n.period_end).slice(0, 10)) : '') + '</b></div>';
    });
    if (!d.numbers || d.numbers.length === 0) html += '<div class="empty">Brak numerów w rejestrze tej organizacji.</div>';
    (d.orders || []).slice(0, 8).forEach(function (o) {
      html += '<div class="kv"><span>Zamówienie ' + esc(o.kind) + (o.number ? ' · ' + esc(o.number) : '') + ' · ' + esc(o.created_at) + '</span><b>' + esc(o.status) + (o.error ? ' · ' + esc(o.error) : '') + '</b></div>';
    });
    $('numbersBox').innerHTML = html;
  });
}
$('btnBuyMain').addEventListener('click', function () {
  api('/v1/core/numbers/orders', { method: 'POST', body: JSON.stringify({ role: 'core_main' }) }).then(function (r) {
    $('numbersNote').textContent = r.status === 409
      ? 'telephony_unconfigured — ustaw sekrety Zadarma w Workerze, zanim kupisz numer.'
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
$('btnSaveNumSettings').addEventListener('click', function () {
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
});

// ------------------------------------------------------------ Mission Control
function kv(label, value) {
  return '<div class="kv"><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
}
function mcCard(title, section, inner, cls) {
  var body = section && section.has_data ? inner : '<div class="empty">brak danych w tej sekcji</div>';
  return '<div class="card' + (cls ? ' ' + cls : '') + '"><h2>' + esc(title) + '</h2>' + body + '</div>';
}
function refreshMission() {
  api('/v1/mission-control').then(function (r) {
    if (r.status !== 200) { $('missionGrid').innerHTML = '<div class="card">Brak danych — ' + esc(errText(r.body, r.status)) + '</div>'; return; }
    var d = r.body;
    $('missionMeta').textContent = 'wygenerowano: ' + d.generated_at;
    setSignalShape(buildSignalShape(d));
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
function refreshApprovals() {
  api('/v1/approvals').then(function (r) {
    if (r.status !== 200) { $('apprList').textContent = 'Brak danych — ' + errText(r.body, r.status); return; }
    var items = r.body.items || [];
    refreshApprovalPill();
    if (items.length === 0) { $('apprList').innerHTML = '<span class="empty">Brak akcji oczekujących na potwierdzenie.</span>'; return; }
    var html = '<table><tr><th>Akcja</th><th>Rodzaj</th><th>Szczegóły</th><th>Decyzja</th></tr>';
    items.forEach(function (a) {
      html += '<tr><td>' + esc(a.title) + '</td><td>' + esc(a.kind) + '</td><td>' + esc(JSON.stringify(a.detail)) + '</td>' +
        '<td><button class="act" data-approve="' + a.id + '">Zatwierdź</button> <button class="danger" data-reject="' + a.id + '">Odrzuć</button></td></tr>';
    });
    $('apprList').innerHTML = html + '</table>';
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
    if (r.status !== 200) { $('landDetail').textContent = 'Brak danych — sprawdź klucz API.'; return; }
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
}
$('btnBuy').addEventListener('click', function () {
  api('/v1/core/agents', { method: 'POST', body: JSON.stringify({ label: 'Agent CORE' }) }).then(function (r) {
    $('buyNote').textContent = r.status === 201
      ? 'Dodano agenta: +60 minut stacjonarnych i +60 komórkowych, +99 zł brutto/mies. Płatność nadal payment_unconfigured (aktywacja manualna).'
      : 'Błąd: ' + errText(r.body, r.status);
    refreshCounter();
    refreshMinutesPill();
  });
});
$('btnBuyPack').addEventListener('click', function () {
  api('/v1/core/minute-packs', { method: 'POST', body: '{}' }).then(function (r) {
    $('packNote').textContent = r.status === 201
      ? 'Dokupiono pakiet: +200 minut komórkowych i +100 stacjonarnych za 49 zł brutto. Płatność nadal payment_unconfigured (aktywacja manualna).'
      : 'Błąd: ' + errText(r.body, r.status);
    refreshCounter();
    refreshMinutesPill();
  });
});

// ------------------------------------------------------------ presets (CF-12)
function refreshPresets() {
  api('/v1/core/presets').then(function (r) {
    if (r.status !== 200) { $('presetList').textContent = 'Brak danych — sprawdź klucz API.'; return; }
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
        + '<div class="row" style="margin-top:4px"><input class="grow" id="presetUrl' + idx + '" placeholder="endpoint_url (https)"><input class="grow" id="presetSecret' + idx + '" placeholder="nazwa sekretu (opcjonalnie)"><button class="act" data-preset="' + esc(p.preset_key) + '" data-idx="' + idx + '">Aktywuj</button></div>'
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
    if (r.status !== 200) { $('intList').textContent = 'Brak danych — sprawdź klucz API.'; return; }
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
    $('appsList').innerHTML = '<b>Podpięte aplikacje (app_key):</b> ' + ['*'].concat(Object.keys(appKeys).filter(function (k) { return k !== '*'; })).map(esc).join(', ');
    var filter = sel.value;
    var shown = filter === '*' ? items : items.filter(function (i) { return i.app_key === filter || i.app_key === '*'; });
    if (shown.length === 0) { $('intList').innerHTML = '<span class="empty">Brak zarejestrowanych integracji.</span>'; return; }
    var html = '<table><tr><th>Narzędzie</th><th>app_key</th><th>Endpoint</th><th>Metoda</th><th>Status</th><th>Preset</th><th>Async</th><th>Approval</th><th>Filler</th></tr>';
    shown.forEach(function (i) {
      html += '<tr><td>' + esc(i.tool_name) + '</td><td>' + esc(i.app_key) + '</td><td>' + esc(i.endpoint_url) + '</td><td>' + esc(i.method) + '</td><td>' + esc(i.status) + '</td><td>' + esc(i.preset_key || '—') + '</td><td>' + (i.async_queue_after ? 'tak' : 'nie') + '</td><td>' + (i.requires_approval ? 'tak' : 'nie') + '</td><td>' + esc(i.filler_phrase || '—') + '</td></tr>';
    });
    $('intList').innerHTML = html + '</table>';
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
function renderMemoryInto(el, items) {
  if (!items || items.length === 0) { el.innerHTML = '<span class="empty">Brak wpisów.</span>'; return; }
  var html = '<table><tr><th>Rodzaj</th><th>Temat (subject_key)</th><th>Źródło</th><th>Status</th></tr>';
  items.forEach(function (m) {
    html += '<tr><td>' + esc(m.kind) + '</td><td>' + esc(m.subject_key) + '</td><td>' + esc(m.provenance ? m.provenance.source_kind : '') + '</td><td>' + esc(m.status) + '</td></tr>';
  });
  el.innerHTML = html + '</table>';
}
function refreshMemory() {
  var subject = $('subjectSel').value;
  var path = '/v1/brain/memory?limit=50' + (subject ? '&subject_key=' + encodeURIComponent(subject) : '');
  api(path).then(function (r) {
    if (r.status !== 200) { $('memList').textContent = 'Brak danych — klucz potrzebuje zakresu brain:memory:read.'; return; }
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
    if (r.status !== 200) { $('sumList').textContent = 'Brak danych.'; return; }
    var items = (r.body.data && r.body.data.items) || [];
    if (items.length === 0) { $('sumList').innerHTML = '<span class="empty">Brak podsumowań sesji — fakty powstają tylko z jawnych ustaleń użytkownika („Zapamiętaj: …").</span>'; return; }
    var html = '<table><tr><th>Temat</th><th>Fakt z sesji</th><th>Status</th></tr>';
    items.forEach(function (m) {
      var content = m.content && typeof m.content === 'object' ? (m.content.text || '') : '';
      html += '<tr><td>' + esc(m.subject_key) + '</td><td>' + esc(content) + '</td><td>' + esc(m.status) + '</td></tr>';
    });
    $('sumList').innerHTML = html + '</table>';
  });
}
function refreshLogs() {
  api('/v1/core/tool-calls').then(function (r) {
    if (r.status !== 200) { $('logList').textContent = 'Brak danych — sprawdź klucz API.'; return; }
    if (!r.body.items || r.body.items.length === 0) { $('logList').innerHTML = '<span class="empty">Brak wywołań.</span>'; return; }
    var html = '<table><tr><th>Narzędzie</th><th>Status</th><th>HTTP</th><th>Czas</th></tr>';
    r.body.items.forEach(function (c) {
      html += '<tr><td>' + esc(c.tool_name) + '</td><td>' + esc(c.status) + '</td><td>' + (c.http_status == null ? '—' : c.http_status) + '</td><td>' + (c.latency_ms == null ? '—' : c.latency_ms + ' ms') + '</td></tr>';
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
    if (r.status !== 200) { $('briefBox').textContent = 'Brak danych — ' + errText(r.body, r.status); return; }
    var b = (r.body.data && r.body.data.brief) || r.body.brief || {};
    var body = b.body || {};
    var html = kv('Data', b.brief_date) + kv('Status', b.status) +
      kv('Propozycje łącznie', body.proposals_total != null ? body.proposals_total : '—') +
      kv('Propozycje wg rodzaju', body.proposals_by_kind ? JSON.stringify(body.proposals_by_kind) : '—') +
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
    if (r.status !== 200) { $('dreamList').textContent = 'Brak danych — ' + errText(r.body, r.status); return; }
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
  return { hasData: true, points: pts, activity: activity, level: level, accuracy: accuracy };
}
// LUMEN-SIGNAL-END
var signalState = { shape: null, phase: 0, timer: null };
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
  var pts = shape.points;
  ctx.beginPath();
  for (var i = 0; i < pts.length; i++) {
    var x = (i / (pts.length - 1)) * w;
    var wave = (!reducedMotion() && shape.hasData) ? Math.sin(signalState.phase + i * 0.35) * 0.03 * shape.activity : 0;
    var v = Math.max(0.02, Math.min(0.98, pts[i] + wave));
    var y = h - v * h;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = shape.hasData ? (hc ? '#ffffff' : '#7df0e4') : '#3a4353';
  ctx.lineWidth = hc ? 3 : 1.6;
  ctx.shadowBlur = (!hc && shape.hasData && !reducedMotion()) ? 8 : 0;
  ctx.shadowColor = 'rgba(57,208,196,0.8)';
  ctx.stroke();
  ctx.shadowBlur = 0;
  // The leading point: the "now" end of the signal.
  var lastV = Math.max(0.02, Math.min(0.98, pts[pts.length - 1]));
  ctx.beginPath();
  ctx.arc(w - 2, h - lastV * h, hc ? 3.5 : 2.5, 0, 6.2832);
  ctx.fillStyle = shape.hasData ? (hc ? '#ffffff' : '#7df0e4') : '#3a4353';
  ctx.fill();
}
function drawSignals() {
  if (!signalState.shape) return;
  drawSignal($('sigChat'), signalState.shape);
  drawSignal($('sigMission'), signalState.shape);
}
function setSignalShape(shape) {
  signalState.shape = shape;
  var label = shape.hasData ? '' : 'brak danych — linia w spoczynku (Mission Control nie zgłasza aktywności tej organizacji)';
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
  }, 140);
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
function refreshAdmin() {
  refreshVoiceProfile();
  refreshReliability();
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
  api('/v1/admin/credentials/zadarma').then(function (r) {
    if (r.status !== 200) { $('zadarmaCredBox').textContent = 'Brak danych — sprawdź klucz API.'; return; }
    var d = r.body;
    var html = '';
    if (d.configured) {
      html = kv('Status', 'configured — źródło: ' + (d.source === 'env' ? 'sekrety Workera' : 'panel admina') + ' · klucz …' + esc(d.key_last4 || '????'));
    } else {
      html = kv('Status', 'unconfigured — brak kluczy Zadarma');
    }
    if (!d.vault_available) html += '<div class="empty">Skarbiec panelu niedostępny: Worker nie ma sekretu PEOPLE_HMAC_KEY — wklejenie kluczy jest wyłączone do czasu jego ustawienia (albo ustaw sekrety ZADARMA_* w Workerze).</div>';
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
$('btnSaveKey').addEventListener('click', function () {
  localStorage.setItem('core_api_key', $('apiKey').value.trim());
  $('keyMsg').textContent = 'Zapisano.';
  refreshMinutesPill();
  refreshApprovalPill();
  refreshTelephony();
});
$('apiKey').value = key();
$('hcChk').addEventListener('change', function () {
  try { localStorage.setItem('core_hc', $('hcChk').checked ? '1' : '0'); } catch (e) { /* storage unavailable */ }
  applyContrast();
});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(function () {});
}
applyContrast();
refreshMinutesPill();
refreshApprovalPill();
refreshTelephony();
refreshNumbers();
refreshSignal();

// ------------------------------------------------------------ CF-19 voice dock (LUMEN ULTIMATE)
// Talk from ANY view: the dock never covers the app. Commands are
// parsed by a client mirror of src/voice-commands.ts; anything
// else goes to the normal chat turn and the reply is spoken.
function dockSetState(s) { $('voiceDock').dataset.state = s; }
function dockLine(text) { $('dockLine').textContent = text; }
function dockSay(text) {
  dockLine(text);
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
    var views = { 'misje': 'mission', 'misję': 'mission', 'zatwierdzenia': 'approvals', 'akceptacje': 'approvals', 'panel': 'admin', 'panel admina': 'admin', 'pamięć': 'memory', 'pamiec': 'memory', 'integracje': 'integrations', 'numery': 'settings', 'ustawienia': 'settings', 'sny': 'dreams', 'czat': 'chat', 'rozmowę': 'chat', 'rozmowe': 'chat' };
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
    dockLine('Nie udało się rozpocząć sesji: ' + errText(r.body, r.status));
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
        dockSay('Integracja telefoniczna istnieje, ale wywoływanie połączeń z doku nie jest jeszcze podłączone. Pokazuję ustawienia numerów.');
      } else {
        dockSay('Nie mogę jeszcze dzwonić: mostek telefoniczny nie jest podłączony. Numery Zadarma kupuje i odnawia CORE automatycznie — rozmowy to kolejny etap. Pokazuję ustawienia.');
      }
      showView('settings');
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
