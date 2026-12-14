#!/usr/bin/env node
/**
 * RADAR Phase 2 e2e smoke (HTTP, real API + real PostgreSQL):
 * register -> login -> MFA enroll/confirm -> login with TOTP ->
 * create organization -> record search -> create mission (draft) -> cancel.
 * Requires a running API: RADAR_API_URL (default http://localhost:4000).
 * TOTP codes are computed here with an independent minimal implementation.
 */
import { createHmac } from 'node:crypto';

const base = process.env.RADAR_API_URL ?? 'http://localhost:4000';
const email = `e2e-${Date.now()}@radar.local`;
const password = 'e2e-password-radar';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(input) {
  const clean = input.toUpperCase().replace(/=+$/, '');
  let bits = 0, value = 0;
  const bytes = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(bytes);
}
function totp(secret, ts = Date.now()) {
  const counter = Math.floor(ts / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

const jar = new Map();
function storeCookies(res) {
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const sc of setCookies) {
    const [pair] = sc.split(';');
    const idx = pair.indexOf('=');
    jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}
function cookieHeader() {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

let steps = 0;
function check(name, cond, extra = '') {
  steps += 1;
  if (!cond) {
    console.error(`FAIL step ${steps}: ${name} ${extra}`);
    process.exit(1);
  }
  console.log(`ok ${steps} - ${name}`);
}

async function call(method, path, body, extraHeaders = {}) {
  const headers = { 'content-type': 'application/json', cookie: cookieHeader(), ...extraHeaders };
  const csrf = jar.get('radar_csrf');
  if (csrf && method !== 'GET') headers['x-csrf-token'] = csrf;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  storeCookies(res);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 204 etc. */ }
  return { status: res.status, json };
}

// 1. health
let r = await call('GET', '/v1/health');
check('health ok with db', r.status === 200 && r.json.db === 'ok', JSON.stringify(r.json));

// 1b. Stage 9 liveness/readiness probes
r = await call('GET', '/healthz');
check('stage9 /healthz ok with version and commit', r.status === 200 && r.json.status === 'ok' && typeof r.json.version === 'string' && typeof r.json.commit === 'string', JSON.stringify(r.json));
r = await call('GET', '/readyz');
check('stage9 /readyz ready: db ok, no pending migrations, queue metrics present without payload data', r.status === 200 && r.json.status === 'ready' && r.json.checks.database === 'ok' && Array.isArray(r.json.checks.migrations.pending) && r.json.checks.migrations.pending.length === 0 && typeof r.json.checks.queue.queued === 'number', JSON.stringify(r.json));

// 2. register
r = await call('POST', '/v1/auth/register', { email, password, display_name: 'E2E User', locale: 'pl' });
check('register 201', r.status === 201, JSON.stringify(r.json));
check('session cookie set', jar.has('radar_session'));

// 3. me (also issues CSRF cookie)
r = await call('GET', '/v1/users/me');
check('me returns the user', r.status === 200 && r.json.email === email);
check('csrf cookie issued', jar.has('radar_csrf'));

// 4. MFA enroll + confirm
r = await call('POST', '/v1/security/mfa/enroll', {});
check('mfa enroll returns secret', r.status === 200 && typeof r.json.secret === 'string');
const secret = r.json.secret;
r = await call('POST', '/v1/security/mfa/confirm', { code: totp(secret) });
check('mfa confirm returns 10 recovery codes', r.status === 200 && r.json.recovery_codes?.length === 10, JSON.stringify(r.json));

// 5. logout + login requires TOTP now
r = await call('POST', '/v1/auth/logout', {});
check('logout 204', r.status === 204);
jar.clear();
r = await call('POST', '/v1/auth/login', { email, password });
check('login without MFA code rejected', r.status === 401);
r = await call('POST', '/v1/auth/login', { email, password, totp_code: totp(secret) });
check('login with TOTP 200', r.status === 200, JSON.stringify(r.json));
r = await call('GET', '/v1/users/me');
check('me after MFA login', r.status === 200 && r.json.mfa_enabled === true);

// 6. create organization (personal org exists from register; add a team org)
r = await call('POST', '/v1/organizations', { name: 'E2E Team', type: 'team' });
check('create organization 201', r.status === 201, JSON.stringify(r.json));
const orgId = r.json.id;

// 7. record a search (Phase 2: recorded, no results — honest status)
r = await call('POST', '/v1/searches', { query: 'finansowanie dla rocznych spółek bez poręczenia zarządu' }, { 'x-organization-id': orgId });
check('search recorded 201', r.status === 201, JSON.stringify(r.json));
check('search has no fake results', Array.isArray(r.json.results) && r.json.results.length === 0 && r.json.status === 'recorded');
check('search notice names Phase 4', typeof r.json.notice === 'string' && r.json.notice.includes('Phase 4'));

// 8. create mission -> draft skeleton -> cancel
r = await call('POST', '/v1/missions', { goal: 'Raport: firmy finansujące roczne spółki', budget: { amount: '2.00', currency: 'USD' } }, { 'x-organization-id': orgId, 'idempotency-key': `e2e-${Date.now()}` });
check('mission created as draft', r.status === 201 && r.json.status === 'draft', JSON.stringify(r.json));
const missionId = r.json.id;
r = await call('GET', '/v1/missions', undefined, { 'x-organization-id': orgId });
check('mission listed as queued/draft', r.json.items.some((m) => m.id === missionId && m.status === 'draft'));
r = await call('POST', `/v1/missions/${missionId}/cancel`, {}, { 'x-organization-id': orgId });
check('mission cancelled', r.status === 200 && r.json.status === 'cancelled', JSON.stringify(r.json));

// 9. provider registry honesty: a provider may be 'connected' ONLY with
// recorded live-verification evidence in provider_health (Stage 5) —
// never by declaration. Keyed adapters without keys stay disabled.
r = await call('GET', '/v1/status/providers', undefined, { 'x-organization-id': orgId });
check('providers listed', r.status === 200 && r.json.items.length >= 10);
r = await call('GET', '/v1/providers', undefined, { 'x-organization-id': orgId });
check('no provider fakes connected status (connected => live health evidence)', r.json.items.every((p) => p.status !== 'connected' || p.latest_health?.ok === true), JSON.stringify(r.json.items.filter((p) => p.status === 'connected')).slice(0, 300));
check('unconfigured keyed adapters are not connected', ['tavily', 'brave', 'exa', 'ceidg'].every((code) => r.json.items.find((p) => p.code === code)?.status !== 'connected'));

// 10. Phase 3: NEXUS agents registry
r = await call('GET', '/v1/agents', undefined, { 'x-organization-id': orgId });
check('agents registry lists 22 contracts', r.status === 200 && r.json.items.length === 22, JSON.stringify(r.json).slice(0, 200));
check('agent statuses are honest', r.json.items.find((a) => a.id === 'PLANNER')?.runtime_status === 'active' && r.json.items.find((a) => a.id === 'SEARCH')?.runtime_status === 'skeleton');
check('agents carry Muse pyramid tiers', r.json.items.find((a) => a.id === 'PLANNER')?.pyramid_tier === 'coordinator' && r.json.items.find((a) => a.id === 'VERIFY')?.pyramid_tier === 'supervisor' && r.json.items.find((a) => a.id === 'SEARCH')?.pyramid_tier === 'worker', JSON.stringify(r.json.items.map((a) => [a.id, a.pyramid_tier])).slice(0, 200));

// 11. Phase 3: model arena is unconfigured without keys (no fake AI)
r = await call('GET', '/v1/model-arena', undefined, { 'x-organization-id': orgId });
check('model arena reports unconfigured', r.status === 200 && r.json.status === 'unconfigured', JSON.stringify(r.json));
check('meta-muse connector is verified_docs_unconfigured without a key', r.json.paid_adapter?.status === 'verified_docs_unconfigured' && r.json.paid_adapter?.pyramid?.worker === 'muse-ember-1.1' && r.json.paid_adapter?.pyramid?.coordinator === 'muse-wonder-1.0', JSON.stringify(r.json.paid_adapter).slice(0, 300));
r = await call('GET', '/v1/models', undefined, { 'x-organization-id': orgId });
check('models list shows meta-muse pyramid models as unavailable without a key', r.json.models?.find((m) => m.id === 'muse-ember-1.1')?.available === false && r.json.models?.find((m) => m.id === 'muse-ember-1.1')?.pyramid_tier === 'worker', JSON.stringify(r.json.models).slice(0, 300));
r = await call('POST', '/v1/model-arena/test-run', { prompt: 'hello' }, { 'x-organization-id': orgId });
check('test-run refuses with provider_not_configured', r.status === 400 && r.json.error.code === 'provider_not_configured', JSON.stringify(r.json));

// 12. Phase 3: full mission through the real worker, with an approval gate
async function pollUntil(fn, timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) return null;
    await new Promise((res) => setTimeout(res, 500));
  }
}
r = await call(
  'POST',
  '/v1/missions',
  { goal: 'Przygotuj raport o rynku i wyślij go do zespołu', budget: { amount: '2.00', currency: 'USD' } },
  { 'x-organization-id': orgId, 'idempotency-key': `e2e-nexus-${Date.now()}` },
);
check('nexus mission planned by rules', r.status === 201 && r.json.status === 'draft' && r.json.plan?.provenance === 'rule_based', JSON.stringify(r.json).slice(0, 300));
const nexusMissionId = r.json.id;
check('plan has an approval-gated external draft step', r.json.plan.steps.some((s) => s.kind === 'external_draft' && s.requires_approval === true));
r = await call('POST', `/v1/missions/${nexusMissionId}/start`, {}, { 'x-organization-id': orgId });
check('start before plan approval is refused', r.status === 409 && r.json.error.code === 'approval_required', JSON.stringify(r.json));
r = await call('POST', `/v1/missions/${nexusMissionId}/approve-plan`, {}, { 'x-organization-id': orgId });
check('plan approved -> planned', r.status === 200 && r.json.status === 'planned');
r = await call('POST', `/v1/missions/${nexusMissionId}/start`, {}, { 'x-organization-id': orgId });
check('mission started -> running', r.status === 200 && r.json.status === 'running', JSON.stringify(r.json));

const approval = await pollUntil(async () => {
  const res = await call('GET', '/v1/approvals?status=pending', undefined, { 'x-organization-id': orgId });
  return res.json.items.find((a) => a.mission_id === nexusMissionId) ?? null;
});
check('worker stopped at the approval gate (awaiting approval)', Boolean(approval));
r = await call('GET', `/v1/missions/${nexusMissionId}`, undefined, { 'x-organization-id': orgId });
check('mission status is awaiting_approval', r.json.status === 'awaiting_approval', r.json.status);
r = await call('POST', `/v1/approvals/${approval.id}/decide`, { decision: 'approved' }, { 'x-organization-id': orgId });
check('approval decided', r.status === 200 && r.json.status === 'approved', JSON.stringify(r.json));

const completed = await pollUntil(async () => {
  const res = await call('GET', `/v1/missions/${nexusMissionId}`, undefined, { 'x-organization-id': orgId });
  return res.json.status === 'completed' ? res.json : null;
});
check('mission completed by the worker', Boolean(completed), JSON.stringify(completed?.status));
const searchTask = completed.tasks.find((task) => task.agent_id === 'SEARCH');
check('provider step blocked with no_provider (not faked)', searchTask?.status === 'blocked' && searchTask?.blocked_reason === 'no_provider', JSON.stringify(searchTask));
const draftTask = completed.tasks.find((task) => task.output?.draft === true);
check('approved external step produced a draft that was NOT sent', draftTask?.output?.sent === false, JSON.stringify(draftTask));
r = await call('GET', `/v1/missions/${nexusMissionId}/report`, undefined, { 'x-organization-id': orgId });
check('report exists with partial outcome and zero citations', r.status === 200 && r.json.report.outcome === 'partial' && r.json.report.citations.length === 0, JSON.stringify(r.json).slice(0, 200));

// 13. Phase 3: SSE events stream delivers a snapshot for the mission
{
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let sseText = '';
  try {
    const res = await fetch(`${base}/v1/missions/${nexusMissionId}/events`, {
      headers: { cookie: cookieHeader(), 'x-organization-id': orgId },
      signal: controller.signal,
    });
    sseText = await res.text();
  } catch {
    /* aborted after data or stream ended */
  } finally {
    clearTimeout(timer);
  }
  check('SSE stream delivered mission.status events', sseText.includes('event: mission.status'), sseText.slice(0, 120));
}

// 14. Phase 3: kill switch blocks mission start
r = await call('POST', '/v1/security/kill-switch', { active: true }, { 'x-organization-id': orgId });
check('kill switch on (owner)', r.status === 200 && r.json.kill_switch === true, JSON.stringify(r.json));
r = await call('POST', '/v1/missions', { goal: 'Misja w czasie kill switcha' }, { 'x-organization-id': orgId, 'idempotency-key': `e2e-kill-${Date.now()}` });
const killMissionId = r.json.id;
await call('POST', `/v1/missions/${killMissionId}/approve-plan`, {}, { 'x-organization-id': orgId });
r = await call('POST', `/v1/missions/${killMissionId}/start`, {}, { 'x-organization-id': orgId });
check('start blocked by kill switch', r.status === 409 && r.json.error.code === 'kill_switch_active', JSON.stringify(r.json));
r = await call('POST', '/v1/security/kill-switch', { active: false }, { 'x-organization-id': orgId });
check('kill switch off', r.status === 200 && r.json.kill_switch === false);

// 15. Phase 3: usage endpoint responds with budgets section
r = await call('GET', '/v1/usage', undefined, { 'x-organization-id': orgId });
check('usage responds (router unconfigured, zero fake costs)', r.status === 200 && r.json.router_configured === false && Array.isArray(r.json.budgets), JSON.stringify(r.json).slice(0, 200));

// 16. Core Engine: workflow templates are listed and a mission can be
// created from a template (pinned key + version, template provenance).
r = await call('GET', '/v1/templates', undefined, { 'x-organization-id': orgId });
check('templates listed (company-research v1 present)', r.status === 200 && r.json.items.some((i) => i.key === 'company-research' && i.version === 1), JSON.stringify(r.json).slice(0, 200));
r = await call('POST', '/v1/missions', { goal: 'Zbadaj firmę testową jako kontrahenta', template_key: 'company-research', priority: 10 }, { 'x-organization-id': orgId, 'idempotency-key': `e2e-tpl-${Date.now()}` });
check('mission created from template with priority', r.status === 201 && r.json.template_key === 'company-research' && r.json.template_version === 1 && r.json.priority === 10 && r.json.plan?.provenance === 'template:company-research@1', JSON.stringify(r.json).slice(0, 300));
const tplMissionId = r.json.id;
await call('POST', `/v1/missions/${tplMissionId}/approve-plan`, {}, { 'x-organization-id': orgId });

// 17. Core Engine: pause (from planned, before any job exists — no race
// with the worker), then resume enqueues execution and the worker finishes.
r = await call('POST', `/v1/missions/${tplMissionId}/pause`, {}, { 'x-organization-id': orgId });
check('mission paused via API', r.status === 200 && r.json.status === 'paused', JSON.stringify(r.json));
r = await call('POST', `/v1/missions/${tplMissionId}/resume`, {}, { 'x-organization-id': orgId });
check('mission resumed via API', r.status === 200 && r.json.status === 'running', JSON.stringify(r.json));
const tplDone = await pollUntil(async () => {
  const d = await call('GET', `/v1/missions/${tplMissionId}`, undefined, { 'x-organization-id': orgId });
  return ['completed', 'failed'].includes(d.json.status) ? d.json : null;
}, 45000);
check('template mission completed by the worker', tplDone?.status === 'completed', JSON.stringify(tplDone?.status));
check('template mission recorded a resume run', Array.isArray(tplDone?.mission_runs) && tplDone.mission_runs.some((x) => x.kind === 'resume'), JSON.stringify(tplDone?.mission_runs));

// 18. Core Engine: engine metrics endpoint responds with DB counts.
r = await call('GET', '/v1/engine/metrics', undefined, { 'x-organization-id': orgId });
check('engine metrics respond', r.status === 200 && typeof r.json.tasks?.total === 'number' && r.json.missions_by_status.completed >= 1, JSON.stringify(r.json).slice(0, 200));

// 19. Learning Engine (Etap 4): Failure Memory, cycle, regression suite, feedback.
r = await call('GET', '/v1/learning/metrics', undefined, { 'x-organization-id': orgId });
check('learning metrics respond with insufficient-data discipline', r.status === 200 && r.json.min_sample === 5 && r.json.solutions.success_rate.insufficient_data === true, JSON.stringify(r.json).slice(0, 200));
const failurePayload = { agent_id: 'PLANNER', step_key: 'plan', error_class: 'non_retryable', error_message: 'validation failed permanently: bad input shape', context: { step_title: 'Planowanie' } };
r = await call('POST', '/v1/learning/failures', failurePayload, { 'x-organization-id': orgId });
check('manual failure recorded', r.status === 201 && r.json.created === true && r.json.cycle_state === 'detected', JSON.stringify(r.json).slice(0, 200));
const smokeFailureId = r.json.id;
r = await call('POST', '/v1/learning/failures', failurePayload, { 'x-organization-id': orgId });
check('same fingerprint deduplicates (occurrence counter grows)', r.status === 201 && r.json.created === false && r.json.id === smokeFailureId && r.json.occurrence_count === 2, JSON.stringify(r.json).slice(0, 200));
r = await call('POST', `/v1/learning/failures/${smokeFailureId}/transition`, { to: 'resolved' }, { 'x-organization-id': orgId });
check('illegal cycle transition detected->resolved rejected', r.status === 409, JSON.stringify(r.json).slice(0, 200));
r = await call('POST', `/v1/learning/failures/${smokeFailureId}/transition`, { to: 'classified', root_cause_status: 'hypothesis', root_cause: 'Wejście planu nie spełnia schematu' }, { 'x-organization-id': orgId });
check('cycle advances to classified', r.status === 200 && r.json.cycle_state === 'classified', JSON.stringify(r.json).slice(0, 200));
r = await call('POST', `/v1/learning/failures/${smokeFailureId}/attempts`, { strategy: 'Ponowienie bez zmian', outcome: 'failed' }, { 'x-organization-id': orgId });
check('ineffective attempt recorded as first-class data', r.status === 201 && r.json.outcome === 'failed', JSON.stringify(r.json).slice(0, 200));
r = await call('POST', `/v1/learning/failures/${smokeFailureId}/regression-case`, {}, { 'x-organization-id': orgId });
check('regression data case created from failure', r.status === 201 && typeof r.json.id === 'string', JSON.stringify(r.json).slice(0, 200));
const smokeCaseId = r.json.id;
r = await call('POST', '/v1/learning/regression-cases/run-suite', {}, { 'x-organization-id': orgId });
check('regression suite runs; generated case passes', r.status === 200 && r.json.total >= 1 && r.json.results.some((x) => x.case_id === smokeCaseId && x.status === 'pass'), JSON.stringify(r.json).slice(0, 300));
r = await call('POST', `/v1/missions/${nexusMissionId}/feedback`, { rating: 'useful', reason: 'Raport kompletny' }, { 'x-organization-id': orgId });
check('mission feedback recorded', r.status === 201 && r.json.rating === 'useful', JSON.stringify(r.json).slice(0, 200));
r = await call('GET', '/v1/learning/memories?layer=user_feedback', undefined, { 'x-organization-id': orgId });
check('feedback present in the user_feedback memory layer', r.status === 200 && r.json.items.length >= 1, JSON.stringify(r.json).slice(0, 200));
r = await call('GET', '/v1/learning/failures', undefined, { 'x-organization-id': orgId });
check('failure listed with cycle state', r.status === 200 && r.json.items.some((f) => f.id === smokeFailureId && f.cycle_state === 'classified'));

// 20. Stage 5 INTELLIGENCE: real registry search via /v1/search. Live when
// the KRS API is reachable from this environment; otherwise the endpoint
// must answer with honest provider-error outcomes and zero results
// (graceful skip — never a fabricated result, never a hard failure).
let krsLive = false;
try {
  const probe = await fetch('https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0000028860?rejestr=P&format=json', { signal: AbortSignal.timeout(10000) });
  krsLive = probe.ok;
} catch {
  krsLive = false;
}
r = await call('POST', '/v1/search', { query: 'ORLEN S.A. KRS 0000028860' }, { 'x-organization-id': orgId });
check('stage5 search executes (201)', r.status === 201, JSON.stringify(r.json).slice(0, 300));
check('stage5 planner classified the query as company', r.json.planner?.kind === 'company', JSON.stringify(r.json.planner).slice(0, 200));
if (krsLive) {
  check('stage5 live KRS result for ORLEN with score components', r.json.results.some((x) => x.title.includes('ORLEN') && x.provider === 'krs' && typeof x.score_breakdown?.authority === 'number'), JSON.stringify(r.json.results).slice(0, 300));
  check('stage5 claims carry citations (provenance)', r.json.claims.length > 0 && r.json.claims.every((c) => c.citations.length > 0), JSON.stringify(r.json.claims).slice(0, 300));
  r = await call('GET', '/v1/providers', undefined, { 'x-organization-id': orgId });
  check('stage5 registry marks krs connected after live success, tavily stays disabled', r.json.items.find((p) => p.code === 'krs')?.status === 'connected' && r.json.items.find((p) => p.code === 'tavily')?.status === 'disabled', JSON.stringify(r.json.items).slice(0, 300));
  r = await call('GET', '/v1/knowledge/entities?q=ORLEN', undefined, { 'x-organization-id': orgId });
  check('stage5 knowledge graph has the ORLEN company entity (trigram search, no embeddings)', r.status === 200 && r.json.items.some((e) => e.type === 'company') && r.json.search_method === 'full_text_trigram', JSON.stringify(r.json).slice(0, 300));
} else {
  console.log('  SKIP (offline): live KRS assertions — asserting honest error outcomes instead');
  check('stage5 offline: provider error is an outcome, results empty', r.json.results.length === 0 && r.json.provider_statuses.some((p) => p.status === 'error'), JSON.stringify(r.json.provider_statuses).slice(0, 300));
}
// Stage 5 WATCH: CRUD works regardless of network.
r = await call('POST', '/v1/watch', { type: 'registry_nip', target_ref: 'krs:0000028860', title: 'ORLEN watch', schedule_minutes: 1440 }, { 'x-organization-id': orgId });
check('stage5 watch created (registry, cost 0)', r.status === 201 && r.json.status === 'active' && Number(r.json.cost_per_run) === 0, JSON.stringify(r.json).slice(0, 200));
const smokeWatchId = r.json.id;
r = await call('POST', `/v1/watch/${smokeWatchId}/pause`, {}, { 'x-organization-id': orgId });
check('stage5 watch paused', r.status === 200 && r.json.status === 'paused');
r = await call('POST', `/v1/watch/${smokeWatchId}/resume`, {}, { 'x-organization-id': orgId });
check('stage5 watch resumed', r.status === 200 && r.json.status === 'active');

// ---- Stage 6: model policies, stats, benchmarks, budgets ----
r = await call('GET', '/v1/model-policies', undefined, { 'x-organization-id': orgId });
check('stage6 model policies list is empty by default (no approved policies seeded)', r.status === 200 && r.json.items.length === 0, JSON.stringify(r.json).slice(0, 200));
r = await call('GET', '/v1/models/stats', undefined, { 'x-organization-id': orgId });
check('stage6 model stats endpoint works (no configured models in smoke env)', r.status === 200 && Array.isArray(r.json.items), JSON.stringify(r.json).slice(0, 200));
r = await call('POST', '/v1/model-benchmarks/run', {}, { 'x-organization-id': orgId });
check('stage6 benchmark run without API keys returns no_configured_models and zero results', r.status === 200 && r.json.status === 'no_configured_models' && r.json.results_created === 0, JSON.stringify(r.json).slice(0, 200));
r = await call('GET', '/v1/model-benchmarks', undefined, { 'x-organization-id': orgId });
check('stage6 benchmark list stays empty (no fabricated results)', r.status === 200 && r.json.items.length === 0, JSON.stringify(r.json).slice(0, 200));
r = await call('GET', '/v1/usage', undefined, { 'x-organization-id': orgId });
check('stage6 usage carries forecast flagged insufficient_data on a fresh org', r.status === 200 && r.json.forecast && r.json.forecast.insufficient_data === true && Array.isArray(r.json.by_model), JSON.stringify(r.json).slice(0, 200));
r = await call('GET', '/v1/budgets', undefined, { 'x-organization-id': orgId });
check('stage6 budgets endpoint lists per-level budgets', r.status === 200 && Array.isArray(r.json.items), JSON.stringify(r.json).slice(0, 200));

// ---- Stage 7: Web Push endpoints + user activity (no VAPID in smoke env) ----
r = await call('GET', '/v1/push/config', undefined, { 'x-organization-id': orgId });
check('stage7 push config honestly reports unconfigured without VAPID keys', r.status === 200 && r.json.configured === false && r.json.vapid_public_key === null, JSON.stringify(r.json).slice(0, 200));
r = await call('POST', '/v1/push/subscriptions', { endpoint: 'https://push.example.test/sub/abc', keys: { p256dh: 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', auth: 'AAAAAAAAAAAAAAAAAAAAAA' } }, { 'x-organization-id': orgId });
check('stage7 push subscribe without VAPID returns 503 push_unconfigured (nothing stored, nothing faked)', r.status === 503 && r.json.error && r.json.error.code === 'push_unconfigured', JSON.stringify(r.json).slice(0, 200));
r = await call('GET', '/v1/push/subscriptions', undefined, { 'x-organization-id': orgId });
check('stage7 push subscriptions list is empty', r.status === 200 && Array.isArray(r.json.items) && r.json.items.length === 0, JSON.stringify(r.json).slice(0, 200));
r = await call('POST', '/v1/push/unsubscribe', { endpoint: 'https://push.example.test/sub/abc' }, { 'x-organization-id': orgId });
check('stage7 push unsubscribe of unknown endpoint is a no-op success (204)', r.status === 204, String(r.status));
r = await call('GET', '/v1/users/me/activity', undefined, { 'x-organization-id': orgId });
check('stage7 user activity returns own audit entries', r.status === 200 && Array.isArray(r.json.items) && r.json.items.length > 0, JSON.stringify(r.json).slice(0, 200));

// ---- Stage 8: integration apps, API keys, webhooks ----
async function keyCall(method, path, rawKey, body, extraHeaders = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${rawKey}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty body */ }
  return { status: res.status, json };
}
r = await call('POST', '/v1/integrations/apps', { name: 'Smoke Client', description: 'e2e' }, { 'x-organization-id': orgId });
check('stage8 integration app created (201)', r.status === 201 && r.json.status === 'active', JSON.stringify(r.json).slice(0, 200));
const smokeAppId = r.json.id;
r = await call('POST', `/v1/integrations/apps/${smokeAppId}/keys`, { name: 'smoke key', scopes: ['missions:read', 'missions:write', 'events:read', 'agents:read'] }, { 'x-organization-id': orgId });
check('stage8 API key created with the secret shown once', r.status === 201 && typeof r.json.key === 'string' && r.json.key.startsWith(`${r.json.key_prefix}.`), JSON.stringify(r.json).slice(0, 200));
const smokeKey = r.json.key;
const smokeKeyId = r.json.id;
r = await call('GET', `/v1/integrations/apps/${smokeAppId}/keys`, undefined, { 'x-organization-id': orgId });
check('stage8 key list shows prefix/status but never the secret', r.status === 200 && r.json.items.length === 1 && !JSON.stringify(r.json).includes(smokeKey.split('.')[1]), JSON.stringify(r.json).slice(0, 200));
let kr = await keyCall('GET', '/v1/integration/missions', smokeKey);
check('stage8 key authenticates on the integration surface (200)', kr.status === 200 && Array.isArray(kr.json.items), JSON.stringify(kr.json).slice(0, 200));
kr = await keyCall('POST', '/v1/integration/missions', smokeKey, { goal: 'Zbadaj polski rynek karmy dla kotów' }, { 'idempotency-key': 'smoke-stage8-1' });
check('stage8 key creates a draft mission (rule-based plan, approval stays with users)', kr.status === 201 && kr.json.status === 'draft', JSON.stringify(kr.json).slice(0, 300));
kr = await keyCall('GET', '/v1/integration/usage', smokeKey);
check('stage8 missing scope returns 403 insufficient_scope', kr.status === 403 && kr.json.error.code === 'insufficient_scope' && kr.json.error.details.required_scope === 'usage:read', JSON.stringify(kr.json).slice(0, 200));
kr = await keyCall('GET', '/v1/budgets', smokeKey);
check('stage8 API key is fenced out of sensitive surfaces (budgets)', kr.status === 403 && kr.json.error.code === 'api_key_surface_forbidden', JSON.stringify(kr.json).slice(0, 200));
kr = await keyCall('GET', '/v1/integration/agents', smokeKey);
check('stage8 agents surface is read-only contracts (200)', kr.status === 200 && kr.json.items.length > 0 && kr.json.items.every((a) => a.pyramid_tier), JSON.stringify(kr.json).slice(0, 200));
kr = await keyCall('GET', '/v1/integration/events', smokeKey);
check('stage8 events surface lists mission.completed emitted by the worker for the finished smoke missions', kr.status === 200 && kr.json.items.some((e) => e.event_type === 'mission.completed'), JSON.stringify(kr.json).slice(0, 300));
r = await call('POST', `/v1/integrations/apps/${smokeAppId}/webhooks`, { name: 'smoke hook', url: 'https://example.com/smoke-hook', event_types: ['mission.completed', 'watch.alert'] }, { 'x-organization-id': orgId });
check('stage8 webhook created with the signing secret shown once', r.status === 201 && typeof r.json.secret === 'string' && r.json.secret.startsWith('whsec_'), JSON.stringify(r.json).slice(0, 200));
const smokeHookId = r.json.id;
r = await call('GET', `/v1/integrations/webhooks/${smokeHookId}/deliveries`, undefined, { 'x-organization-id': orgId });
check('stage8 webhook deliveries endpoint responds (fan-out covers only events emitted after the subscription exists, so this fresh hook may legitimately have none yet; delivery mechanics are proven in worker integration tests)', r.status === 200 && Array.isArray(r.json.items), JSON.stringify(r.json).slice(0, 200));
r = await call('POST', `/v1/integrations/keys/${smokeKeyId}/revoke`, {}, { 'x-organization-id': orgId });
check('stage8 key revoked (200, revoked_at set)', r.status === 200 && r.json.revoked_at !== null, JSON.stringify(r.json).slice(0, 200));
kr = await keyCall('GET', '/v1/integration/missions', smokeKey);
check('stage8 revoked key is rejected immediately (401)', kr.status === 401, JSON.stringify(kr.json).slice(0, 200));
r = await call('GET', '/v1/integrations/audit-chain/verify', undefined, { 'x-organization-id': orgId });
check('audit hash chain verifies (migration 0010): ok, head matches, chained entries present, no unchained rows after chain start', r.status === 200 && r.json.ok === true && r.json.head_matches === true && r.json.chained_entries > 0 && r.json.unchained_after_chain_start === 0, JSON.stringify(r.json).slice(0, 200));

console.log(`\nE2E SMOKE PASSED: ${steps} steps`);
