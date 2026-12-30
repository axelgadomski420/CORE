import { describe, expect, it } from 'vitest';
import { beginSmsSend, confirmSmsVerification, smsClientConfig, smsConfigured, verifyFirebaseIdToken } from '../src/phone-sms.js';
import { HttpError } from '../src/auth.js';
import type { Env } from '../src/providers.js';

/**
 * CF-35b: weryfikacja SMS (Firebase Phone Auth, src/phone-sms.ts).
 * Testy podpisu używają prawdziwej pary kluczy RS256 wygenerowanej
 * w teście i stubowanego JWKS Google — bez sieci i bez sekretów.
 * Limity idą przez FakeDb odtwarzający zapytania sms_attempts
 * i phone_registry.
 */

const PROJECT = 'axui-core';
const PHONE = '+48600100200';
const PHONE_HASH = 'hash-test';

interface RegRow { account_id: string; phone_e164: string; phone_hash: string; status: string; verified_at: string | null; sms_verified_at: string | null }
interface AttemptRow { phone_hash: string; ip: string | null; kind: string; success: number; created_at: string }

class FakeStmt {
  constructor(private db: FakeDb, private sql: string, private params: unknown[] = []) {}
  bind(...params: unknown[]): FakeStmt { return new FakeStmt(this.db, this.sql, params); }
  async first<T>(): Promise<T | null> { return this.db.first(this.sql, this.params) as Promise<T | null>; }
  async run(): Promise<{ meta: { changes: number } }> { return this.db.run(this.sql, this.params); }
}

class FakeDb {
  registry = new Map<string, RegRow>();
  attempts: AttemptRow[] = [];
  prepare(sql: string): FakeStmt { return new FakeStmt(this, sql); }
  first(sql: string, p: unknown[]): unknown {
    if (sql.includes('FROM phone_registry WHERE account_id')) return this.registry.get(String(p[0])) ?? null;
    if (sql.includes('SELECT COUNT(*) AS n FROM sms_attempts')) {
      const since = String(p[p.length - 1]);
      const kind = /kind = '(send|verify)'/.exec(sql)?.[1];
      const byPhone = sql.includes('phone_hash = ?');
      const byIp = sql.includes('ip = ?');
      const filterVal = byPhone || byIp ? String(p[0]) : null;
      const n = this.attempts.filter((a) =>
        a.kind === kind && a.created_at > since &&
        (!byPhone || a.phone_hash === filterVal) && (!byIp || a.ip === filterVal)).length;
      return { n };
    }
    throw new Error('FakeDb.first: ' + sql);
  }
  run(sql: string, p: unknown[]): { meta: { changes: number } } {
    if (sql.startsWith('INSERT INTO sms_attempts')) {
      this.attempts.push({ phone_hash: String(p[1]), ip: (p[2] as string | null) ?? null, kind: String(p[3]), success: Number(p[4]), created_at: String(p[5]) });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE phone_registry SET status = 'reachable', sms_verified_at")) {
      const row = this.registry.get(String(p[3]));
      if (row) { row.status = 'reachable'; row.sms_verified_at = String(p[0]); row.verified_at = row.verified_at ?? String(p[1]); }
      return { meta: { changes: row ? 1 : 0 } };
    }
    throw new Error('FakeDb.run: ' + sql);
  }
}

function makeEnv(db: FakeDb | null, withSecret = true): Env {
  return {
    DB: db as unknown as D1Database,
    ...(withSecret ? { FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT, client_email: 'firebase-adminsdk@test.iam.gserviceaccount.com' }) } : {}),
  } as Env;
}

function seedRegistry(db: FakeDb): void {
  db.registry.set('acc-a', { account_id: 'acc-a', phone_e164: PHONE, phone_hash: PHONE_HASH, status: 'declared', verified_at: null, sms_verified_at: null });
}

// ------------------------------------------------------------ token RS256

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

interface KeyMaterial { privateKey: CryptoKey; jwksFetch: typeof fetch }
let keyMaterialPromise: Promise<KeyMaterial> | null = null;
function keyMaterial(): Promise<KeyMaterial> {
  if (!keyMaterialPromise) {
    keyMaterialPromise = (async () => {
      const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
      const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey & { n: string; e: string };
      const jwksFetch = (async () => new Response(JSON.stringify({ keys: [{ kid: 'test-kid', kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', use: 'sig' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
      })) as unknown as typeof fetch;
      return { privateKey: pair.privateKey, jwksFetch };
    })();
  }
  return keyMaterialPromise;
}

async function makeToken(claims: Record<string, unknown>): Promise<string> {
  const { privateKey } = await keyMaterial();
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`,
    sub: 'uid-test',
    iat: now,
    exp: now + 3600,
    auth_time: now,
    phone_number: PHONE,
    ...claims,
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

describe('fail-closed bez sekretu Admin SDK', () => {
  it('smsConfigured=false i klient widzi available=false', () => {
    const env = makeEnv(null, false);
    expect(smsConfigured(env)).toBe(false);
    expect(smsClientConfig(env)).toEqual({ available: false, firebase: null });
  });
  it('weryfikacja tokenu bez sekretu odmawia 503 sms_not_configured', async () => {
    const env = makeEnv(null, false);
    const err = await verifyFirebaseIdToken(env, 'a.b.c').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(503);
    expect((err as HttpError).code).toBe('sms_not_configured');
  });
});

describe('limity wysyłki (bezpiecznik puli 10/dobę)', () => {
  it('brak numeru w rejestrze to 409', async () => {
    const db = new FakeDb();
    const err = await beginSmsSend(db as unknown as D1Database, { accountId: 'acc-a', ip: '1.2.3.4' }).catch((e: unknown) => e);
    expect((err as HttpError).code).toBe('phone_not_registered');
  });
  it('po 10 wysyłkach globalnie bramka zwraca 429 sms_daily_quota', async () => {
    const db = new FakeDb();
    seedRegistry(db);
    for (let i = 0; i < 10; i++) db.attempts.push({ phone_hash: 'inny-' + i, ip: '9.9.9.9', kind: 'send', success: 1, created_at: new Date().toISOString() });
    const err = await beginSmsSend(db as unknown as D1Database, { accountId: 'acc-a', ip: '1.2.3.4' }).catch((e: unknown) => e);
    expect((err as HttpError).code).toBe('sms_daily_quota');
  });
  it('po 3 wysyłkach na numer bramka zwraca 429 sms_phone_limit; czysta próba zapisuje attempt', async () => {
    const db = new FakeDb();
    seedRegistry(db);
    await beginSmsSend(db as unknown as D1Database, { accountId: 'acc-a', ip: '1.2.3.4' });
    await beginSmsSend(db as unknown as D1Database, { accountId: 'acc-a', ip: '1.2.3.4' });
    await beginSmsSend(db as unknown as D1Database, { accountId: 'acc-a', ip: '1.2.3.4' });
    expect(db.attempts).toHaveLength(3);
    const err = await beginSmsSend(db as unknown as D1Database, { accountId: 'acc-a', ip: '1.2.3.4' }).catch((e: unknown) => e);
    expect((err as HttpError).code).toBe('sms_phone_limit');
  });
});

describe('weryfikacja tokenu Firebase', () => {
  it('poprawny token przechodzi i niesie numer', async () => {
    const { jwksFetch } = await keyMaterial();
    const claims = await verifyFirebaseIdToken(makeEnv(null), await makeToken({}), jwksFetch);
    expect(claims.phoneNumber).toBe(PHONE);
  });
  it('obcy projekt (aud) jest odrzucany', async () => {
    const { jwksFetch } = await keyMaterial();
    const err = await verifyFirebaseIdToken(makeEnv(null), await makeToken({ aud: 'inny-projekt', iss: 'https://securetoken.google.com/inny-projekt' }), jwksFetch).catch((e: unknown) => e);
    expect((err as HttpError).code).toBe('sms_token_audience');
  });
  it('wygasły i stary token są odrzucane', async () => {
    const { jwksFetch } = await keyMaterial();
    const now = Math.floor(Date.now() / 1000);
    const expired = await verifyFirebaseIdToken(makeEnv(null), await makeToken({ exp: now - 10 }), jwksFetch).catch((e: unknown) => e);
    expect((expired as HttpError).code).toBe('sms_token_expired');
    const stale = await verifyFirebaseIdToken(makeEnv(null), await makeToken({ auth_time: now - 3600 }), jwksFetch).catch((e: unknown) => e);
    expect((stale as HttpError).code).toBe('sms_token_stale');
  });
  it('potwierdzenie zgodnego numeru oznacza sms_verified_at i status reachable', async () => {
    const { jwksFetch } = await keyMaterial();
    const db = new FakeDb();
    seedRegistry(db);
    const entry = await confirmSmsVerification(makeEnv(db), { accountId: 'acc-a', idToken: await makeToken({}), ip: '1.2.3.4' }, jwksFetch);
    expect(entry.status).toBe('reachable');
    expect(entry.sms_verified_at).not.toBeNull();
  });
  it('token na inny numer jest odrzucany 403 i zapisuje nieudaną próbę', async () => {
    const { jwksFetch } = await keyMaterial();
    const db = new FakeDb();
    seedRegistry(db);
    const err = await confirmSmsVerification(makeEnv(db), { accountId: 'acc-a', idToken: await makeToken({ phone_number: '+48600999888' }), ip: '1.2.3.4' }, jwksFetch).catch((e: unknown) => e);
    expect((err as HttpError).code).toBe('sms_phone_mismatch');
    expect(db.attempts.some((a) => a.kind === 'verify' && a.success === 0)).toBe(true);
    expect(db.registry.get('acc-a')?.sms_verified_at).toBeNull();
  });
});
