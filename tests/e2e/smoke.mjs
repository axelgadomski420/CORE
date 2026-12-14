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

// 9. provider registry honesty
r = await call('GET', '/v1/status/providers', undefined, { 'x-organization-id': orgId });
check('providers listed', r.status === 200 && r.json.items.length >= 10);
check('no provider fakes connected status', r.json.items.every((p) => p.status === 'disabled' || p.status === 'manual_capture'));

console.log(`\nE2E SMOKE PASSED: ${steps} steps`);
