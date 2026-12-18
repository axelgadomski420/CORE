import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ApiKeyContext } from '../src/auth.js';
import { buyCoreAgent, getCoreBalance } from '../src/core.js';
import { numbersStatus, updateTelephonySettings } from '../src/numbers.js';
import type { Env } from '../src/providers.js';
import {
  classifyPhoneCallType,
  handleZadarmaWebhook,
  ipMatchesCidr,
  listTelephonyCalls,
  listTelephonyCases,
  parseZadarmaWebhook,
  requestTelephonyCallback,
  setTelephonyPin,
  verifyZadarmaWebhookSignature,
  zadarmaSenderIpGate,
  zadarmaSignatureData,
  zadarmaWebhookIpAllowlist,
} from '../src/telephony.js';

/**
 * CF-14 stage 1 — Zadarma telephony in CORE: the PBX webhook
 * (zd_echo handshake, HMAC-SHA1 signature, dedupe), the DTMF
 * secretary IVR (menu / case / PIN status / owner forward), and
 * minute settlement into the existing CORE pools. Synthetic
 * events only — no real number is ordered or called; the
 * provider's callback API is stubbed at the fetch seam.
 * Harness mirrors test/text-minutes.test.ts (real D1, all
 * migrations, modules called directly).
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

const SECRET = 'zadarma-secret-test';
const ORG = 'org-tel';
const DID = '+48577111222'; // the organization's pool number
const CALLER_LANDLINE = '+48221234567';
const CALLER_MOBILE = '+48600100200';

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-telephony-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'telephony-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'telephony-test' } },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: { 'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' } },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

const env = (): Env =>
  ({ DB: db, ZADARMA_API_KEY: 'zadarma-key-test', ZADARMA_API_SECRET: SECRET, PEOPLE_HMAC_KEY: 'people-hmac-test' }) as unknown as Env;
const envNoCreds = (): Env => ({ DB: db, PEOPLE_HMAC_KEY: 'people-hmac-test' }) as unknown as Env;
const keyFor = (organizationId: string): ApiKeyContext => ({
  keyId: `key-${organizationId}`,
  organizationId,
  scopes: ['core:read', 'core:write'],
  keyName: 'telephony-test',
  applicationId: 'app-test',
});

function sign(fields: Record<string, string>): string {
  const data = zadarmaSignatureData(parseZadarmaWebhook(fields));
  if (data === null) throw new Error(`no signature rule for event ${fields['event']}`);
  const hex = createHmac('sha1', SECRET).update(data).digest('hex');
  return Buffer.from(hex, 'utf8').toString('base64');
}

async function webhook(fields: Record<string, string>, opts: { signature?: string; env?: Env } = {}): Promise<Response> {
  const form = new URLSearchParams(fields);
  return handleZadarmaWebhook(opts.env ?? env(), new Request('https://core.test/v1/telephony/zadarma/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Signature: opts.signature ?? sign(fields) },
    body: form.toString(),
  }));
}

async function seedOrgWithNumber(org: string, withPools: boolean): Promise<void> {
  if (withPools) await buyCoreAgent(env(), keyFor(org), { label: 'Agent test' });
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO phone_numbers (id, organization_id, provider, number, role, person_id, status, monthly_minor, currency, sip_id, period_end, provider_json, created_at, updated_at)
       VALUES (?, ?, 'zadarma', ?, 'core_main', NULL, 'active', 0, 'PLN', NULL, ?, '{}', ?, ?)`,
    )
    .bind(`num-${org}`, org, DID, now, now, now)
    .run();
}

describe('signature + form parsing (protocol units)', () => {
  it('accepts the documented hex→base64 encoding and the raw-bytes variant; rejects tampering', async () => {
    const fields = { event: 'NOTIFY_START', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 10:00:00' };
    const data = zadarmaSignatureData(parseZadarmaWebhook(fields));
    expect(data).toBe(CALLER_LANDLINE + DID + '2026-12-18 10:00:00');
    const hexB64 = Buffer.from(createHmac('sha1', SECRET).update(data!).digest('hex'), 'utf8').toString('base64');
    const rawB64 = createHmac('sha1', SECRET).update(data!).digest('base64');
    await expect(verifyZadarmaWebhookSignature(SECRET, data!, hexB64)).resolves.toBe(true);
    await expect(verifyZadarmaWebhookSignature(SECRET, data!, rawB64)).resolves.toBe(true);
    await expect(verifyZadarmaWebhookSignature(SECRET, data!, 'AAAA')).resolves.toBe(false);
    await expect(verifyZadarmaWebhookSignature(SECRET, data!, null)).resolves.toBe(false);
    const tampered = zadarmaSignatureData(parseZadarmaWebhook({ ...fields, caller_id: CALLER_MOBILE }));
    await expect(verifyZadarmaWebhookSignature(SECRET, tampered!, hexB64)).resolves.toBe(false);
  });

  it('parses nested wait_dtmf[...] keys into the event', () => {
    const evt = parseZadarmaWebhook({ event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '2' });
    expect(evt.waitDtmf).toMatchObject({ name: 'main_menu', digits: '2' });
  });

  it('classifies PL call types by prefix (heuristic, named as such)', () => {
    expect(classifyPhoneCallType(CALLER_MOBILE)).toBe('mobile');
    expect(classifyPhoneCallType(CALLER_LANDLINE)).toBe('landline');
    expect(classifyPhoneCallType('+48800123456')).toBe('landline');
    expect(classifyPhoneCallType('100')).toBe('landline');
    expect(classifyPhoneCallType('+442071234567')).toBe('mobile');
    expect(classifyPhoneCallType(null)).toBe('landline');
  });
});

describe('webhook handshake + signature gate', () => {
  it('answers zd_echo verbatim (GET and POST)', async () => {
    const get = await handleZadarmaWebhook(env(), new Request('https://core.test/v1/telephony/zadarma/webhook?zd_echo=abc123'));
    expect(get.status).toBe(200);
    expect(await get.text()).toBe('abc123');
    const post = await handleZadarmaWebhook(
      env(),
      new Request('https://core.test/v1/telephony/zadarma/webhook', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'zd_echo=xyz-9' }),
    );
    expect(await post.text()).toBe('xyz-9');
  });

  it('without provider credentials the webhook is an honest 503 and writes nothing', async () => {
    const res = await webhook(
      { event: 'NOTIFY_START', pbx_call_id: 'pbx-nocreds', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 09:00:00' },
      { env: envNoCreds(), signature: 'AAAA' },
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('telephony_unconfigured');
    const row = await db.prepare('SELECT id FROM telephony_calls WHERE pbx_call_id = ?').bind('pbx-nocreds').first();
    expect(row).toBeNull();
  });

  it('a bad signature is 403 BEFORE any registry write', async () => {
    const res = await webhook(
      { event: 'NOTIFY_START', pbx_call_id: 'pbx-badsig', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 09:05:00' },
      { signature: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
    );
    expect(res.status).toBe(403);
    const row = await db.prepare('SELECT id FROM telephony_calls WHERE pbx_call_id = ?').bind('pbx-badsig').first();
    expect(row).toBeNull();
  });
});

describe('the secretary IVR + settlement (one organization, sequential calls)', () => {
  beforeAll(async () => {
    await seedOrgWithNumber(ORG, true);
    // A known caller: person-1 with the landline as a contact fact.
    const now = new Date().toISOString();
    await db
      .prepare('INSERT INTO persons (id, organization_id, display_name, status, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .bind('person-1', ORG, 'Test Person', 'active', now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO person_facts (id, organization_id, person_id, category, predicate, value_json, normalized_value, sensitivity, assertion_state, status, confidence, source_kind, observed_at, recorded_at, created_at, updated_at)
         VALUES (?, ?, ?, 'contact', 'phone', ?, ?, 'standard', 'asserted', 'active', 1, 'explicit_statement', ?, ?, ?, ?)`,
      )
      .bind('fact-1', ORG, 'person-1', JSON.stringify(CALLER_LANDLINE), '48221234567', now, now, now, now)
      .run();
    await setTelephonyPin(env(), ORG, 'person-1', '4321');
  });

  const start1 = { event: 'NOTIFY_START', pbx_call_id: 'pbx-1', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 10:00:00' };

  it('NOTIFY_START opens the menu (wait_dtmf) and registers the call under the DID owner, caller recognized', async () => {
    const res = await webhook(start1);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { wait_dtmf?: { name: string } };
    expect(body.wait_dtmf?.name).toBe('main_menu');
    const calls = await listTelephonyCalls(db, ORG);
    const call = calls.find((c) => c.pbx_call_id === 'pbx-1');
    expect(call).toMatchObject({ direction: 'inbound', status: 'ringing', person_id: 'person-1', recognition: 'known_person' });
  });

  it('menu digit 1 files a case and hangs up; the case is listed as new', async () => {
    const res = await webhook({ ...start1, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '1' });
    const body = (await res.json()) as { hangup?: number };
    expect(body.hangup).toBe(1);
    const cases = await listTelephonyCases(db, ORG, 'new');
    expect(cases.some((c) => c.kind === 'case' && c.caller_id === CALLER_LANDLINE)).toBe(true);
  });

  it('NOTIFY_END settles ceil minutes into the landline pool; a redelivery does not double-charge', async () => {
    const end = { ...start1, event: 'NOTIFY_END', disposition: 'answered', duration: '125' };
    const res = await webhook(end);
    expect(res.status).toBe(200);
    let balance = await getCoreBalance(db, ORG);
    expect(balance.pools.landline.used_total).toBe(3);
    expect(balance.pools.mobile.used_total).toBe(0);
    // Same event redelivered (same dedupe key) — acknowledged, no side effects.
    const dup = await webhook(end);
    expect(((await dup.json()) as { status: string }).status).toBe('duplicate');
    balance = await getCoreBalance(db, ORG);
    expect(balance.pools.landline.used_total).toBe(3);
    const calls = await listTelephonyCalls(db, ORG);
    expect(calls.find((c) => c.pbx_call_id === 'pbx-1')).toMatchObject({ status: 'ended', disposition: 'answered', settled_minutes: 3 });
  });

  it('NOTIFY_RECORD attaches the recording reference to the call', async () => {
    const res = await webhook({ event: 'NOTIFY_RECORD', pbx_call_id: 'pbx-1', call_id_with_rec: 'rec-1' });
    expect(res.status).toBe(200);
    const calls = await listTelephonyCalls(db, ORG);
    expect(calls.find((c) => c.pbx_call_id === 'pbx-1')?.call_id_with_rec).toBe('rec-1');
  });

  const start2 = { event: 'NOTIFY_START', pbx_call_id: 'pbx-2', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 11:00:00' };

  it('menu digit 2 → PIN prompt → correct PIN speaks the remaining minutes, COMPLETE speaks the new-case count, next COMPLETE hangs up', async () => {
    await webhook(start2);
    const toPin = await webhook({ ...start2, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '2' });
    expect(((await toPin.json()) as { wait_dtmf?: { name: string } }).wait_dtmf?.name).toBe('pin');
    const balance = await getCoreBalance(db, ORG);
    const spoken = await webhook({ ...start2, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'pin', 'wait_dtmf[digits]': '4321' });
    const spokenBody = (await spoken.json()) as { ivr_saynumber?: string };
    expect(spokenBody.ivr_saynumber).toBe(String(balance.minutes_remaining));
    const casesCount = (await listTelephonyCases(db, ORG, 'new')).length;
    const counted = await webhook({ ...start2, event: 'NOTIFY_IVR', ivr_saynumber: 'COMPLETE' });
    expect(((await counted.json()) as { ivr_saynumber?: string }).ivr_saynumber).toBe(String(casesCount));
    const bye = await webhook({ ...start2, event: 'NOTIFY_IVR', ivr_saynumber: 'COMPLETE' });
    expect(((await bye.json()) as { hangup?: number }).hangup).toBe(1);
  });

  it('wrong PINs re-prompt twice, the third locks; a later call with the correct PIN is still refused while locked', async () => {
    const start3 = { event: 'NOTIFY_START', pbx_call_id: 'pbx-3', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 12:00:00' };
    await webhook(start3);
    await webhook({ ...start3, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '2' });
    const wrong1 = await webhook({ ...start3, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'pin', 'wait_dtmf[digits]': '9999' });
    expect(((await wrong1.json()) as { wait_dtmf?: { name: string } }).wait_dtmf?.name).toBe('pin');
    const wrong2 = await webhook({ ...start3, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'pin', 'wait_dtmf[digits]': '9999' });
    expect(((await wrong2.json()) as { wait_dtmf?: { name: string } }).wait_dtmf?.name).toBe('pin');
    const wrong3 = await webhook({ ...start3, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'pin', 'wait_dtmf[digits]': '9999' });
    expect(((await wrong3.json()) as { hangup?: number }).hangup).toBe(1);
    const calls3 = await listTelephonyCalls(db, ORG);
    expect(calls3.find((c) => c.pbx_call_id === 'pbx-3')?.ivr_state).toBe('pin_locked');
    // A fresh call inside the 15-minute lockout: even the correct PIN is refused.
    const start4 = { ...start3, pbx_call_id: 'pbx-4', call_start: '2026-12-18 12:05:00' };
    await webhook(start4);
    await webhook({ ...start4, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '2' });
    const locked = await webhook({ ...start4, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'pin', 'wait_dtmf[digits]': '4321' });
    expect(((await locked.json()) as { hangup?: number }).hangup).toBe(1);
    const calls4 = await listTelephonyCalls(db, ORG);
    expect(calls4.find((c) => c.pbx_call_id === 'pbx-4')?.ivr_state).toBe('pin_locked');
  });

  it('menu digit 0 without a configured owner forward files a callback request (no fake forward)', async () => {
    const start5 = { event: 'NOTIFY_START', pbx_call_id: 'pbx-5', caller_id: CALLER_MOBILE, called_did: DID, call_start: '2026-12-18 13:00:00' };
    await webhook(start5);
    const res = await webhook({ ...start5, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '0' });
    expect(((await res.json()) as { hangup?: number }).hangup).toBe(1);
    const cases = await listTelephonyCases(db, ORG, 'new');
    expect(cases.some((c) => c.kind === 'callback_request' && c.caller_id === CALLER_MOBILE)).toBe(true);
  });

  it('menu digit 0 WITH owner number + extension configured redirects with the rewritten forwarding number', async () => {
    await updateTelephonySettings(db, keyFor(ORG), { owner_forward_number: '+48600100200', ivr_owner_extension: '100' });
    const start6 = { event: 'NOTIFY_START', pbx_call_id: 'pbx-6', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 13:30:00' };
    await webhook(start6);
    const res = await webhook({ ...start6, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '0' });
    const body = (await res.json()) as { redirect?: string; rewrite_forward_number?: string };
    expect(body.redirect).toBe('100');
    expect(body.rewrite_forward_number).toBe('+48600100200');
  });

  it('with a menu audio file configured, NOTIFY_START plays it before the DTMF prompt', async () => {
    await updateTelephonySettings(db, keyFor(ORG), { ivr_menu_file_id: 'file-menu-1' });
    const start7 = { event: 'NOTIFY_START', pbx_call_id: 'pbx-7', caller_id: CALLER_MOBILE, called_did: DID, call_start: '2026-12-18 14:00:00' };
    const res = await webhook(start7);
    const body = (await res.json()) as { ivr_play?: string; wait_dtmf?: { name: string } };
    expect(body.ivr_play).toBe('file-menu-1');
    expect(body.wait_dtmf?.name).toBe('main_menu');
  });

  it('an outbound call settles by the DESTINATION type (mobile), not the internal leg', async () => {
    const out = { event: 'NOTIFY_OUT_START', pbx_call_id: 'pbx-out-1', internal: '100', destination: CALLER_MOBILE, call_start: '2026-12-18 15:00:00' };
    await webhook(out);
    const before = await getCoreBalance(db, ORG);
    await webhook({ ...out, event: 'NOTIFY_OUT_END', disposition: 'answered', duration: '61' });
    const after = await getCoreBalance(db, ORG);
    expect(after.pools.mobile.used_total - before.pools.mobile.used_total).toBe(2);
    expect(after.pools.landline.used_total).toBe(before.pools.landline.used_total);
  });
});

describe('sender-IP allowlist (second layer next to the signature)', () => {
  const IP_IN_RANGE = '185.45.152.41'; // inside the documented 185.45.152.40/30
  const IP_FOREIGN = '203.0.113.9'; // TEST-NET-3, never a provider sender

  async function webhookFromIp(fields: Record<string, string>, ip: string | null, opts: { signature?: string; env?: Env } = {}): Promise<Response> {
    const form = new URLSearchParams(fields);
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Signature: opts.signature ?? sign(fields) };
    if (ip !== null) headers['CF-Connecting-IP'] = ip;
    return handleZadarmaWebhook(opts.env ?? env(), new Request('https://core.test/v1/telephony/zadarma/webhook', { method: 'POST', headers, body: form.toString() }));
  }

  it('CIDR matching: the /30 covers .40–.43 only; bare IPs are /32; junk never matches', () => {
    expect(ipMatchesCidr('185.45.152.40', '185.45.152.40/30')).toBe(true);
    expect(ipMatchesCidr('185.45.152.43', '185.45.152.40/30')).toBe(true);
    expect(ipMatchesCidr('185.45.152.44', '185.45.152.40/30')).toBe(false);
    expect(ipMatchesCidr('185.45.152.39', '185.45.152.40/30')).toBe(false);
    expect(ipMatchesCidr('10.0.0.7', '10.0.0.7')).toBe(true);
    expect(ipMatchesCidr('10.0.0.8', '10.0.0.7')).toBe(false);
    expect(ipMatchesCidr('10.0.0.7', 'not-a-cidr')).toBe(false);
    expect(ipMatchesCidr('10.0.0.7', '10.0.0.0/33')).toBe(false);
    expect(ipMatchesCidr('2001:db8::1', '185.45.152.40/30')).toBe(false);
    expect(ipMatchesCidr('2001:db8::1', '2001:db8::1')).toBe(true);
  });

  it('configuration: unset = provider default; off disables; a custom list replaces; garbage is named misconfigured', () => {
    expect(zadarmaWebhookIpAllowlist(env())).toEqual({ enabled: true, cidrs: ['185.45.152.40/30'], source: 'default' });
    const off = { ...env(), ZADARMA_WEBHOOK_IP_ALLOWLIST: 'off' } as Env;
    expect(zadarmaWebhookIpAllowlist(off)).toEqual({ enabled: false, cidrs: [], source: 'off' });
    const custom = { ...env(), ZADARMA_WEBHOOK_IP_ALLOWLIST: '203.0.113.0/24, 198.51.100.7' } as Env;
    expect(zadarmaWebhookIpAllowlist(custom)).toEqual({ enabled: true, cidrs: ['203.0.113.0/24', '198.51.100.7'], source: 'custom' });
    const garbage = { ...env(), ZADARMA_WEBHOOK_IP_ALLOWLIST: 'hello' } as Env;
    expect(zadarmaWebhookIpAllowlist(garbage)).toEqual({ enabled: false, cidrs: [], source: 'misconfigured' });
  });

  it('the gate: no connecting-IP header = unchecked; in-range = allowed; foreign = blocked', () => {
    const noHeader = new Request('https://core.test/v1/telephony/zadarma/webhook', { method: 'POST' });
    expect(zadarmaSenderIpGate(env(), noHeader)).toEqual({ checked: false, allowed: true });
    const inRange = new Request('https://core.test/v1/telephony/zadarma/webhook', { method: 'POST', headers: { 'CF-Connecting-IP': IP_IN_RANGE } });
    expect(zadarmaSenderIpGate(env(), inRange)).toEqual({ checked: true, allowed: true });
    const foreign = new Request('https://core.test/v1/telephony/zadarma/webhook', { method: 'POST', headers: { 'CF-Connecting-IP': IP_FOREIGN } });
    expect(zadarmaSenderIpGate(env(), foreign)).toEqual({ checked: true, allowed: false });
  });

  it('a correctly SIGNED event from a foreign IP is 403 sender_ip_not_allowed BEFORE any registry write', async () => {
    const fields = { event: 'NOTIFY_START', pbx_call_id: 'pbx-ip-foreign', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 16:00:00' };
    const res = await webhookFromIp(fields, IP_FOREIGN);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('sender_ip_not_allowed');
    const row = await db.prepare('SELECT id FROM telephony_calls WHERE pbx_call_id = ?').bind('pbx-ip-foreign').first();
    expect(row).toBeNull();
  });

  it('the same event from inside the provider range is processed; a bad signature from inside is still invalid_signature', async () => {
    const fields = { event: 'NOTIFY_START', pbx_call_id: 'pbx-ip-ok', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 16:05:00' };
    const ok = await webhookFromIp(fields, IP_IN_RANGE);
    expect(ok.status).toBe(200);
    const row = await db.prepare('SELECT id FROM telephony_calls WHERE pbx_call_id = ?').bind('pbx-ip-ok').first();
    expect(row).not.toBeNull();
    const badSig = await webhookFromIp({ ...fields, pbx_call_id: 'pbx-ip-badsig' }, IP_IN_RANGE, { signature: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' });
    expect(badSig.status).toBe(403);
    expect(((await badSig.json()) as { error: string }).error).toBe('invalid_signature');
  });

  it("with the layer 'off', a foreign IP falls through to the signature gate alone; a custom list admits its own range", async () => {
    const offEnv = (): Env => ({ DB: db, ZADARMA_API_KEY: 'zadarma-key-test', ZADARMA_API_SECRET: SECRET, PEOPLE_HMAC_KEY: 'people-hmac-test', ZADARMA_WEBHOOK_IP_ALLOWLIST: 'off' }) as unknown as Env;
    const fields = { event: 'NOTIFY_START', pbx_call_id: 'pbx-ip-off', caller_id: CALLER_LANDLINE, called_did: DID, call_start: '2026-12-18 16:10:00' };
    const res = await webhookFromIp(fields, IP_FOREIGN, { env: offEnv() });
    expect(res.status).toBe(200);
    const customEnv = (): Env =>
      ({ DB: db, ZADARMA_API_KEY: 'zadarma-key-test', ZADARMA_API_SECRET: SECRET, PEOPLE_HMAC_KEY: 'people-hmac-test', ZADARMA_WEBHOOK_IP_ALLOWLIST: '203.0.113.0/24' }) as unknown as Env;
    const res2 = await webhookFromIp({ ...fields, pbx_call_id: 'pbx-ip-custom' }, IP_FOREIGN, { env: customEnv() });
    expect(res2.status).toBe(200);
    const res3 = await webhookFromIp({ ...fields, pbx_call_id: 'pbx-ip-custom-blocked' }, IP_IN_RANGE, { env: customEnv() });
    expect(res3.status).toBe(403);
  });
});

describe('full synthetic flow, end to end (stage-1 closure)', () => {
  const E2E_ORG = 'org-tel-e2e';
  const E2E_DID = '+48577111333';
  const start = { event: 'NOTIFY_START', pbx_call_id: 'pbx-e2e-1', caller_id: CALLER_LANDLINE, called_did: E2E_DID, call_start: '2026-12-18 17:00:00' };

  beforeAll(async () => {
    await buyCoreAgent(env(), keyFor(E2E_ORG), { label: 'Agent e2e' });
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO phone_numbers (id, organization_id, provider, number, role, person_id, status, monthly_minor, currency, sip_id, period_end, provider_json, created_at, updated_at)
         VALUES (?, ?, 'zadarma', ?, 'core_main', NULL, 'active', 0, 'PLN', NULL, ?, '{}', ?, ?)`,
      )
      .bind('num-e2e', E2E_ORG, E2E_DID, now, now, now)
      .run();
    await db
      .prepare('INSERT INTO persons (id, organization_id, display_name, status, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .bind('person-e2e', E2E_ORG, 'E2E Person', 'active', now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO person_facts (id, organization_id, person_id, category, predicate, value_json, normalized_value, sensitivity, assertion_state, status, confidence, source_kind, observed_at, recorded_at, created_at, updated_at)
         VALUES (?, ?, ?, 'contact', 'phone', ?, ?, 'standard', 'asserted', 'active', 1, 'explicit_statement', ?, ?, ?, ?)`,
      )
      .bind('fact-e2e', E2E_ORG, 'person-e2e', JSON.stringify(CALLER_LANDLINE), '48221234567', now, now, now, now)
      .run();
    await setTelephonyPin(env(), E2E_ORG, 'person-e2e', '2468');
  });

  it('incoming event → menu → PIN (one wrong, then correct) → spoken minutes → spoken case count → hangup', async () => {
    const res = await webhook({ ...start }, {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as { wait_dtmf?: { name: string } };
    expect(body.wait_dtmf?.name).toBe('main_menu');
    const calls = await listTelephonyCalls(db, E2E_ORG);
    expect(calls.find((c) => c.pbx_call_id === 'pbx-e2e-1')).toMatchObject({ recognition: 'known_person', person_id: 'person-e2e', ivr_state: 'menu' });

    const toPin = await webhook({ ...start, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '2' });
    expect(((await toPin.json()) as { wait_dtmf?: { name: string } }).wait_dtmf?.name).toBe('pin');
    const wrong = await webhook({ ...start, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'pin', 'wait_dtmf[digits]': '0000' });
    expect(((await wrong.json()) as { wait_dtmf?: { name: string } }).wait_dtmf?.name).toBe('pin');
    const balanceBefore = await getCoreBalance(db, E2E_ORG);
    const spoken = await webhook({ ...start, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'pin', 'wait_dtmf[digits]': '2468' });
    expect(((await spoken.json()) as { ivr_saynumber?: string }).ivr_saynumber).toBe(String(balanceBefore.minutes_remaining));
    // No cases yet in this organization: the count step speaks 0.
    const counted = await webhook({ ...start, event: 'NOTIFY_IVR', ivr_saynumber: 'COMPLETE' });
    expect(((await counted.json()) as { ivr_saynumber?: string }).ivr_saynumber).toBe('0');
    const bye = await webhook({ ...start, event: 'NOTIFY_IVR', ivr_saynumber: 'COMPLETE' });
    expect(((await bye.json()) as { hangup?: number }).hangup).toBe(1);
  });

  it('a second call leaves a case; its NOTIFY_END settles minutes into the ledger; the status surface shows the whole registry', async () => {
    const start2 = { ...start, pbx_call_id: 'pbx-e2e-2', call_start: '2026-12-18 17:10:00' };
    await webhook(start2);
    const filed = await webhook({ ...start2, event: 'NOTIFY_IVR', 'wait_dtmf[name]': 'main_menu', 'wait_dtmf[digits]': '1' });
    expect(((await filed.json()) as { hangup?: number }).hangup).toBe(1);
    const cases = await listTelephonyCases(db, E2E_ORG, 'new');
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ kind: 'case', caller_id: CALLER_LANDLINE });

    const before = await getCoreBalance(db, E2E_ORG);
    await webhook({ ...start2, event: 'NOTIFY_END', disposition: 'answered', duration: '125' });
    const after = await getCoreBalance(db, E2E_ORG);
    expect(after.pools.landline.used_total - before.pools.landline.used_total).toBe(3);
    const ledger = await db.prepare("SELECT minutes, pool FROM core_minutes_ledger WHERE session_id = 'zadarma:pbx-e2e-2'").all<{ minutes: number; pool: string }>();
    expect(ledger.results.reduce((sum, r) => sum + r.minutes, 0)).toBe(3);
    const calls = await listTelephonyCalls(db, E2E_ORG);
    expect(calls.find((c) => c.pbx_call_id === 'pbx-e2e-2')).toMatchObject({ status: 'ended', settled_minutes: 3 });

    const status = await numbersStatus(env(), E2E_ORG);
    const tel = status['telephony'] as Record<string, unknown>;
    expect(tel['stage']).toBe('stage1_ivr_dtmf');
    expect(tel['calls_total']).toBe(2);
    expect(tel['cases_new']).toBe(1);
    expect(tel['minutes_settled']).toBe(3);
    const webhookBlock = tel['webhook'] as Record<string, unknown>;
    expect(webhookBlock['signature']).toBe('required');
    expect(webhookBlock['ip_allowlist']).toEqual({ enabled: true, source: 'default', cidrs: ['185.45.152.40/30'] });
  });
});

describe('outbound callback gates', () => {
  it('unconfigured provider → 409 before anything else', async () => {
    await expect(requestTelephonyCallback(envNoCreds(), keyFor(ORG), { to: CALLER_MOBILE })).rejects.toMatchObject({ status: 409, code: 'telephony_unconfigured' });
  });

  it('alert basis without consent → 403; outside the 07:00–22:00 Warsaw window → 403', async () => {
    await expect(requestTelephonyCallback(env(), keyFor(ORG), { to: CALLER_MOBILE, consent_basis: 'alert' })).rejects.toMatchObject({ status: 403, code: 'consent_required' });
    await expect(
      requestTelephonyCallback(env(), keyFor(ORG), { to: CALLER_MOBILE, consent_basis: 'alert', consent_confirmed: true }, new Date('2026-06-15T23:30:00Z')),
    ).rejects.toMatchObject({ status: 403, code: 'outside_alert_window' });
  });

  it('an organization with a number but NO minute pools → hard 402', async () => {
    const org = 'org-tel-nopool';
    await seedOrgWithNumber(org, false);
    await expect(requestTelephonyCallback(env(), keyFor(org), { to: CALLER_MOBILE })).rejects.toMatchObject({ status: 402, code: 'minutes_exhausted' });
  });

  it('an organization with pools but no outbound identity → 409 no_outbound_identity', async () => {
    const org = 'org-tel-noidentity';
    await buyCoreAgent(env(), keyFor(org), { label: 'Agent test' });
    await expect(requestTelephonyCallback(env(), keyFor(org), { to: CALLER_MOBILE })).rejects.toMatchObject({ status: 409, code: 'no_outbound_identity' });
  });

  it('a valid user-action callback reaches the provider (fetch stubbed) and registers the outbound call', async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('api.zadarma.com')) {
        return new Response(JSON.stringify({ status: 'success', from: '48577111222', to: '48600100200', time: 5 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal('fetch', fetchStub);
    try {
      const result = await requestTelephonyCallback(env(), keyFor(ORG), { to: CALLER_MOBILE });
      expect(result['status']).toBe('requested');
      expect(result['call_type']).toBe('mobile');
      const calls = await listTelephonyCalls(db, ORG);
      expect(calls.some((c) => c.direction === 'outbound' && c.status === 'initiated' && c.destination === CALLER_MOBILE)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
