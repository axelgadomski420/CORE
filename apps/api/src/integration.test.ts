import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { totpCode } from '@radar/domain';
import { buildApp } from './app.js';
import { loadEnv } from './config.js';
import { createPool, type Db } from './db/pool.js';
import { runMigrations } from './db/migrate.js';

/**
 * Integration tests against a real PostgreSQL (TEST_DATABASE_URL).
 * Skipped (not faked) when no test database is configured; the e2e harness
 * in tests/e2e always provides one.
 */
const testDbUrl = process.env.TEST_DATABASE_URL;
const describeDb = testDbUrl ? describe : describe.skip;

const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: testDbUrl ?? 'postgres://invalid',
  SESSION_SECRET: 's'.repeat(32),
  CSRF_SECRET: 'c'.repeat(32),
  ENCRYPTION_KEY_HEX: 'b'.repeat(64),
  WEB_ORIGIN: 'http://localhost:5173',
} as NodeJS.ProcessEnv);

describeDb('API integration (real PostgreSQL)', () => {
  let db: Db;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = createPool(testDbUrl!);
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await runMigrations(db);
    app = buildApp(db, env, { rateLimit: { authMax: 1000, generalMax: 5000 } });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await db.end();
  });

  async function register(email: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email, password: 'long-enough-password', display_name: 'Test User' },
    });
    expect(res.statusCode).toBe(201);
    const cookie = res.cookies.find((c) => c.name === 'radar_session');
    expect(cookie).toBeDefined();
    return { res, session: cookie!.value, user: res.json() };
  }

  function authHeaders(session: string, extra: Record<string, string> = {}) {
    return { cookie: `radar_session=${session}`, ...extra };
  }

  async function csrfFor(session: string): Promise<string> {
    const me = await app.inject({ method: 'GET', url: '/v1/users/me', headers: authHeaders(session) });
    const csrf = me.cookies.find((c) => c.name === 'radar_csrf');
    expect(csrf).toBeDefined();
    return csrf!.value;
  }

  async function mutHeaders(session: string, extra: Record<string, string> = {}) {
    const csrf = await csrfFor(session);
    return { cookie: `radar_session=${session}; radar_csrf=${csrf}`, 'x-csrf-token': csrf, ...extra };
  }

  it('health reports db ok and OpenAPI is served', async () => {
    const health = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(health.json().db).toBe('ok');
    const spec = await app.inject({ method: 'GET', url: '/v1/openapi.json' });
    expect(spec.json().paths['/missions']).toBeDefined();
  });

  it('rejects mutations without CSRF token', async () => {
    const { session } = await register('csrf@example.com');
    const res = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      headers: authHeaders(session),
      payload: { name: 'No CSRF' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden');
  });

  it('full flow: register -> org -> project -> search record -> mission -> cancel', async () => {
    const { session } = await register('flow@example.com');
    const headers = await mutHeaders(session);

    const project = await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: 'Rynek PL' } });
    expect(project.statusCode).toBe(201);
    const projectId = project.json().id;

    const search = await app.inject({
      method: 'POST',
      url: '/v1/searches',
      headers,
      payload: { query: 'finansowanie spółek', project_id: projectId },
    });
    expect(search.statusCode).toBe(201);
    expect(search.json().status).toBe('recorded');
    expect(search.json().results).toEqual([]);
    expect(search.json().notice).toContain('Phase 4');

    const mission = await app.inject({
      method: 'POST',
      url: '/v1/missions',
      headers: { ...headers, 'idempotency-key': 'flow-mission-1' },
      payload: { goal: 'Znajdź firmy finansujące roczne spółki', project_id: projectId, budget: { amount: '2.00', currency: 'USD' } },
    });
    expect(mission.statusCode).toBe(201);
    expect(mission.json().status).toBe('draft');
    const missionId = mission.json().id;

    // Idempotent replay returns the same mission, no duplicate.
    const replay = await app.inject({
      method: 'POST',
      url: '/v1/missions',
      headers: { ...headers, 'idempotency-key': 'flow-mission-1' },
      payload: { goal: 'Znajdź firmy finansujące roczne spółki', project_id: projectId, budget: { amount: '2.00', currency: 'USD' } },
    });
    expect(replay.json().id).toBe(missionId);
    const list = await app.inject({ method: 'GET', url: '/v1/missions', headers: authHeaders(session) });
    expect(list.json().items).toHaveLength(1);

    const cancel = await app.inject({ method: 'POST', url: `/v1/missions/${missionId}/cancel`, headers });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe('cancelled');
    const cancelAgain = await app.inject({ method: 'POST', url: `/v1/missions/${missionId}/cancel`, headers });
    expect(cancelAgain.statusCode).toBe(409);
  });

  it('MFA: enroll -> confirm -> login requires TOTP; recovery code works once', async () => {
    const email = 'mfa@example.com';
    const { session } = await register(email);
    const headers = await mutHeaders(session);
    const enroll = await app.inject({ method: 'POST', url: '/v1/security/mfa/enroll', headers });
    expect(enroll.statusCode).toBe(200);
    const secret = enroll.json().secret as string;
    const confirm = await app.inject({
      method: 'POST',
      url: '/v1/security/mfa/confirm',
      headers,
      payload: { code: totpCode(secret, Date.now()) },
    });
    expect(confirm.statusCode).toBe(200);
    const recoveryCodes = confirm.json().recovery_codes as string[];
    expect(recoveryCodes).toHaveLength(10);

    const noCode = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'long-enough-password' },
    });
    expect(noCode.statusCode).toBe(401);

    const withTotp = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'long-enough-password', totp_code: totpCode(secret, Date.now()) },
    });
    expect(withTotp.statusCode).toBe(200);

    const withRecovery = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'long-enough-password', recovery_code: recoveryCodes[0] },
    });
    expect(withRecovery.statusCode).toBe(200);
    const reuseRecovery = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'long-enough-password', recovery_code: recoveryCodes[0] },
    });
    expect(reuseRecovery.statusCode).toBe(401);
  });

  it('cross-tenant isolation: user B cannot read or cancel user A mission/search', async () => {
    const a = await register('tenant-a@example.com');
    const b = await register('tenant-b@example.com');
    const headersA = await mutHeaders(a.session);
    const headersB = await mutHeaders(b.session);

    const mission = await app.inject({
      method: 'POST',
      url: '/v1/missions',
      headers: { ...headersA, 'idempotency-key': 'tenant-a-mission' },
      payload: { goal: 'Misja tenanta A' },
    });
    const missionId = mission.json().id;
    const search = await app.inject({
      method: 'POST',
      url: '/v1/searches',
      headers: headersA,
      payload: { query: 'zapytanie tenanta A' },
    });
    const searchId = search.json().id;

    const orgsB = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(b.session) });
    const orgB = orgsB.json().items[0].id;

    const readMission = await app.inject({
      method: 'GET',
      url: `/v1/missions/${missionId}`,
      headers: { ...authHeaders(b.session), 'x-organization-id': orgB },
    });
    expect(readMission.statusCode).toBe(404);
    const readSearch = await app.inject({
      method: 'GET',
      url: `/v1/searches/${searchId}`,
      headers: { ...authHeaders(b.session), 'x-organization-id': orgB },
    });
    expect(readSearch.statusCode).toBe(404);
    const cancelB = await app.inject({
      method: 'POST',
      url: `/v1/missions/${missionId}/cancel`,
      headers: { ...headersB, 'x-organization-id': orgB },
    });
    expect(cancelB.statusCode).toBe(404);

    // Forged composite link: B tries to attach A's mission to B's project id space
    const listB = await app.inject({ method: 'GET', url: '/v1/missions', headers: authHeaders(b.session) });
    expect(listB.json().items).toHaveLength(0);

    // DB-level: composite FK rejects a cross-tenant project link.
    const orgsA = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(a.session) });
    const orgA = orgsA.json().items[0].id;
    expect(orgA).not.toBe(orgB);
    const projectA = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      headers: headersA,
      payload: { name: 'Projekt tenanta A' },
    });
    const projectAId = projectA.json().id;
    await expect(
      db.query(
        `INSERT INTO missions (organization_id, project_id, user_id, goal) VALUES ($1, $2, $3, 'forged')`,
        [orgB, projectAId, b.user.id],
      ),
    ).rejects.toThrow(/foreign key|violates/i);
  });

  it('invites: admin invites, invitee accepts, membership appears', async () => {
    const owner = await register('owner@example.com');
    const headers = await mutHeaders(owner.session);
    const orgs = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(owner.session) });
    const orgId = orgs.json().items[0].id;
    const invitee = await register('invitee@example.com');
    const invite = await app.inject({
      method: 'POST',
      url: `/v1/organizations/${orgId}/invites`,
      headers,
      payload: { email: 'invitee@example.com', role: 'member' },
    });
    expect(invite.statusCode).toBe(201);
    const token = invite.json().invite_token as string;
    const acceptHeaders = await mutHeaders(invitee.session);
    const accept = await app.inject({
      method: 'POST',
      url: '/v1/organizations/invites/accept',
      headers: acceptHeaders,
      payload: { token },
    });
    expect(accept.statusCode).toBe(200);
    const orgsAfter = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(invitee.session) });
    expect(orgsAfter.json().items.map((o: { id: string }) => o.id)).toContain(orgId);
    // Token is single-use.
    const again = await app.inject({
      method: 'POST',
      url: '/v1/organizations/invites/accept',
      headers: acceptHeaders,
      payload: { token },
    });
    expect(again.statusCode).toBe(400);
  });

  it('provider registry is honest: no provider pretends to be connected in Phase 2', async () => {
    const { session } = await register('registry@example.com');
    const res = await app.inject({ method: 'GET', url: '/v1/status/providers', headers: authHeaders(session) });
    const items = res.json().items as { code: string; status: string }[];
    expect(items.find((i) => i.code === 'krs')).toBeDefined();
    expect(items.every((i) => i.status === 'disabled' || i.status === 'manual_capture')).toBe(true);
  });

  it('audit log records auth and mission events without secrets', async () => {
    const rows = await db.query<{ action: string; metadata: unknown }>(
      "SELECT action, metadata FROM audit_logs WHERE action IN ('auth.register','mission.create','mission.cancel')",
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    const blob = JSON.stringify(rows.rows);
    expect(blob).not.toContain('long-enough-password');
  });

  it('pgvector extension is enabled', async () => {
    const ext = await db.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
    expect(ext.rows).toHaveLength(1);
  });
});
