import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { totpCode } from '@radar/domain';
import { runMission } from '@radar/agents';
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

  // ---------------- Phase 3: NEXUS ----------------

  async function createMission(session: string, goal: string, key: string) {
    const headers = await mutHeaders(session, { 'idempotency-key': key });
    const res = await app.inject({ method: 'POST', url: '/v1/missions', headers, payload: { goal, budget: { amount: '2.00', currency: 'USD' } } });
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  it('NEXUS agents registry exposes 17 contracts with honest runtime statuses', async () => {
    const { session } = await register('agents@example.com');
    const res = await app.inject({ method: 'GET', url: '/v1/agents', headers: authHeaders(session) });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as { id: string; runtime_status: string; version: string }[];
    expect(items).toHaveLength(17);
    expect(items.find((a) => a.id === 'PLANNER')?.runtime_status).toBe('active');
    expect(items.find((a) => a.id === 'SEARCH')?.runtime_status).toBe('skeleton');
    expect(items.find((a) => a.id === 'BUSINESS')?.runtime_status).toBe('planned');
    expect(items.every((a) => typeof a.version === 'string')).toBe(true);
    const dbAgents = await db.query('SELECT COUNT(*) AS c FROM agents');
    expect(Number(dbAgents.rows[0]!.c)).toBe(17);
  });

  it('mission lifecycle: rule plan -> approve -> start -> engine run -> completed with blocked provider steps and a report', async () => {
    const { session } = await register('lifecycle@example.com');
    const mission = await createMission(session, 'Znajdź firmy finansujące roczne spółki i przygotuj raport', 'lifecycle-1');
    expect(mission.status).toBe('draft');
    expect(mission.plan.provenance).toBe('rule_based');
    expect(mission.plan.intent).toBe('company_research');
    expect(mission.plan.steps.length).toBeGreaterThanOrEqual(6);
    const headers = await mutHeaders(session);

    const earlyStart = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    expect(earlyStart.statusCode).toBe(409);
    expect(earlyStart.json().error.code).toBe('approval_required');

    const approve = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().status).toBe('planned');
    expect(approve.json().plan.plan_approved).toBe(true);

    const start = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    expect(start.statusCode).toBe(200);
    expect(start.json().status).toBe('running');

    const result = await runMission(db, mission.id);
    expect(result.status).toBe('completed');
    expect(result.steps_blocked).toBeGreaterThanOrEqual(2);

    const detail = await app.inject({ method: 'GET', url: `/v1/missions/${mission.id}`, headers: authHeaders(session) });
    expect(detail.json().status).toBe('completed');
    const tasks = detail.json().tasks as { agent_id: string; status: string; blocked_reason: string | null }[];
    const searchTask = tasks.find((t) => t.agent_id === 'SEARCH');
    expect(searchTask?.status).toBe('blocked');
    expect(searchTask?.blocked_reason).toBe('no_provider');
    expect(tasks.find((t) => t.agent_id === 'PLANNER')?.status).toBe('succeeded');
    expect(tasks.find((t) => t.agent_id === 'MEMORY')?.status).toBe('succeeded');
    expect(detail.json().agent_runs.length).toBeGreaterThanOrEqual(tasks.length - 1);

    const report = await app.inject({ method: 'GET', url: `/v1/missions/${mission.id}/report`, headers: authHeaders(session) });
    expect(report.statusCode).toBe(200);
    expect(report.json().report.outcome).toBe('partial');
    expect(report.json().report.citations).toEqual([]);
    expect(report.json().report.provenance).toBe('rule_based');
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  it('approval gate: external draft waits; rejection skips it; approval produces a draft that is never sent', async () => {
    const { session } = await register('gate@example.com');
    const headers = await mutHeaders(session);
    const mission = await createMission(session, 'Przygotuj raport o rynku i wyślij go do zespołu', 'gate-key-1');
    const draftStep = (mission.plan.steps as { kind: string; requires_approval: boolean }[]).find((s) => s.kind === 'external_draft');
    expect(draftStep?.requires_approval).toBe(true);

    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers });
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    const waiting = await runMission(db, mission.id);
    expect(waiting.status).toBe('awaiting_approval');

    const approvals = await app.inject({ method: 'GET', url: '/v1/approvals?status=pending', headers: authHeaders(session) });
    const approval = (approvals.json().items as { id: string; mission_id: string }[]).find((a) => a.mission_id === mission.id);
    expect(approval).toBeDefined();

    const decide = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${approval!.id}/decide`,
      headers,
      payload: { decision: 'rejected', note: 'Nie wysyłamy tego raportu' },
    });
    expect(decide.statusCode).toBe(200);
    const resumed = await runMission(db, mission.id);
    expect(resumed.status).toBe('completed');
    const detail = await app.inject({ method: 'GET', url: `/v1/missions/${mission.id}`, headers: authHeaders(session) });
    const tasks = detail.json().tasks as { agent_id: string; status: string; output: unknown }[];
    const draftTask = tasks.find((t) => t.status === 'skipped');
    expect(draftTask).toBeDefined();
    expect(JSON.stringify(tasks)).not.toContain('"sent":true');

    // Second mission: approval granted -> draft prepared, still never sent.
    const mission2 = await createMission(session, 'Przygotuj raport o rynku i wyślij go do zespołu', 'gate-key-2');
    await app.inject({ method: 'POST', url: `/v1/missions/${mission2.id}/approve-plan`, headers });
    await app.inject({ method: 'POST', url: `/v1/missions/${mission2.id}/start`, headers });
    await runMission(db, mission2.id);
    const approvals2 = await app.inject({ method: 'GET', url: '/v1/approvals?status=pending', headers: authHeaders(session) });
    const approval2 = (approvals2.json().items as { id: string; mission_id: string }[]).find((a) => a.mission_id === mission2.id);
    await app.inject({ method: 'POST', url: `/v1/approvals/${approval2!.id}/decide`, headers, payload: { decision: 'approved' } });
    const done = await runMission(db, mission2.id);
    expect(done.status).toBe('completed');
    const detail2 = await app.inject({ method: 'GET', url: `/v1/missions/${mission2.id}`, headers: authHeaders(session) });
    const tasks2 = detail2.json().tasks as { status: string; output: { draft?: boolean; sent?: boolean } | null }[];
    const draftOut = tasks2.find((t) => t.output?.draft === true);
    expect(draftOut?.output?.sent).toBe(false);
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id IN ($1,$2)`, [mission.id, mission2.id]);
  });

  it('kill switch blocks mission start; autonomy level 1 is planning-only', async () => {
    const { session } = await register('killswitch@example.com');
    const headers = await mutHeaders(session);
    const mission = await createMission(session, 'Zbadaj rynek karmy dla kotów', 'kill-key-1');
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers });

    const on = await app.inject({ method: 'POST', url: '/v1/security/kill-switch', headers, payload: { active: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json().kill_switch).toBe(true);
    const blockedStart = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    expect(blockedStart.statusCode).toBe(409);
    expect(blockedStart.json().error.code).toBe('kill_switch_active');
    const engineResult = await runMission(db, mission.id);
    expect(engineResult.status).not.toBe('completed');

    await app.inject({ method: 'POST', url: '/v1/security/kill-switch', headers, payload: { active: false } });
    const setLevel = await app.inject({ method: 'PUT', url: '/v1/security/autonomy', headers, payload: { autonomy_level: 1 } });
    expect(setLevel.statusCode).toBe(200);
    const levelBlocked = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    expect(levelBlocked.statusCode).toBe(409);
    await app.inject({ method: 'PUT', url: '/v1/security/autonomy', headers, payload: { autonomy_level: 2 } });
    const okStart = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    expect(okStart.statusCode).toBe(200);
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  it('model arena is honestly unconfigured without keys; budgets are user-managed', async () => {
    const { session } = await register('arena@example.com');
    const headers = await mutHeaders(session);
    const arena = await app.inject({ method: 'GET', url: '/v1/model-arena', headers: authHeaders(session) });
    expect(arena.json().status).toBe('unconfigured');
    expect(arena.json().benchmarks).toEqual([]);
    const models = await app.inject({ method: 'GET', url: '/v1/models', headers: authHeaders(session) });
    expect(models.json().configured).toBe(false);
    const testRun = await app.inject({
      method: 'POST',
      url: '/v1/model-arena/test-run',
      headers,
      payload: { prompt: 'hello' },
    });
    expect(testRun.statusCode).toBe(400);
    expect(testRun.json().error.code).toBe('provider_not_configured');

    const put = await app.inject({
      method: 'PUT',
      url: '/v1/usage/budgets',
      headers,
      payload: { scope: 'org', period: 'monthly', limit_amount: '5.00', currency: 'USD', hard_stop: true },
    });
    expect(put.statusCode).toBe(200);
    const usage = await app.inject({ method: 'GET', url: '/v1/usage', headers: authHeaders(session) });
    expect(usage.json().router_configured).toBe(false);
    expect((usage.json().budgets as { limit_amount: string }[]).some((b) => b.limit_amount === '5.0000' || b.limit_amount === '5.00')).toBe(true);
  });

  it('controlled learning: proposal changes nothing until approved; approval versions the strategy; rollback restores it', async () => {
    const { session } = await register('learning@example.com');
    const headers = await mutHeaders(session);
    const proposal = await app.inject({
      method: 'POST',
      url: '/v1/learning/proposals',
      headers,
      payload: {
        name: 'Wyłącz krytyka dla szybkich misji',
        hypothesis: 'CRITIC step adds latency without findings for registry missions',
        config: { critic_enabled: false },
        risk: 'Less critique coverage',
      },
    });
    expect(proposal.statusCode).toBe(201);
    expect(proposal.json().status).toBe('proposed');
    const proposalId = proposal.json().id;

    // Not yet approved: plans still include CRITIC.
    const before = await createMission(session, 'Zbadaj rynek', 'learn-before');
    expect((before.plan.steps as { agent_id: string }[]).some((s) => s.agent_id === 'CRITIC')).toBe(true);
    expect(before.plan.strategy_version).toBe(1);

    const decide = await app.inject({
      method: 'POST',
      url: `/v1/learning/proposals/${proposalId}/decide`,
      headers,
      payload: { decision: 'approved' },
    });
    expect(decide.statusCode).toBe(200);
    expect(decide.json().status).toBe('applied');
    expect(decide.json().strategy_version).toBe(2);

    const after = await createMission(session, 'Zbadaj rynek', 'learn-after');
    expect(after.plan.strategy_version).toBe(2);
    expect((after.plan.steps as { agent_id: string }[]).some((s) => s.agent_id === 'CRITIC')).toBe(false);

    // A proposal may not smuggle a budget change: schema rejects extra keys.
    const smuggle = await app.inject({
      method: 'POST',
      url: '/v1/learning/proposals',
      headers,
      payload: { name: 'Podnieś budżet', config: { budget_limit: 999 } },
    });
    expect(smuggle.statusCode).toBe(400);

    const rollback = await app.inject({ method: 'POST', url: '/v1/learning/strategies/rollback', headers });
    expect(rollback.statusCode).toBe(200);
    expect(rollback.json().active_version).toBe(1);
    const restored = await createMission(session, 'Zbadaj rynek', 'learn-restored');
    expect((restored.plan.steps as { agent_id: string }[]).some((s) => s.agent_id === 'CRITIC')).toBe(true);
  });

  it('model enrichment: with a configured (fake) provider the plan is model-stamped and ledgered without prompt content', async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'vendor/free-model:free',
                context_length: 32000,
                pricing: { prompt: '0', completion: '0' },
                supported_parameters: ['response_format'],
                architecture: { modality: 'text' },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              model: 'vendor/free-model:free',
              choices: [{ message: { content: JSON.stringify({ intent: 'market_analysis' }) } }],
              usage: { prompt_tokens: 42, completion_tokens: 9 },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const env2 = loadEnv({
        NODE_ENV: 'test',
        DATABASE_URL: testDbUrl ?? 'postgres://invalid',
        SESSION_SECRET: 's'.repeat(32),
        CSRF_SECRET: 'c'.repeat(32),
        ENCRYPTION_KEY_HEX: 'b'.repeat(64),
        WEB_ORIGIN: 'http://localhost:5173',
        OPENROUTER_API_KEY: 'test-key',
        OPENROUTER_BASE_URL: `http://127.0.0.1:${port}`,
      } as NodeJS.ProcessEnv);
      const app2 = buildApp(db, env2, { rateLimit: { authMax: 1000, generalMax: 5000 } });
      await app2.ready();
      const reg = await app2.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { email: 'enrich@example.com', password: 'long-enough-password', display_name: 'Enrich' },
      });
      expect(reg.statusCode).toBe(201);
      const cookie = reg.cookies.find((c) => c.name === 'radar_session');
      const me = await app2.inject({ method: 'GET', url: '/v1/users/me', headers: { cookie: `radar_session=${cookie!.value}` } });
      const csrf = me.cookies.find((c) => c.name === 'radar_csrf');
      const created = await app2.inject({
        method: 'POST',
        url: '/v1/missions',
        headers: {
          cookie: `radar_session=${cookie!.value}; radar_csrf=${csrf!.value}`,
          'x-csrf-token': csrf!.value,
          'idempotency-key': 'enrich-1',
        },
        payload: { goal: 'Przygotuj ogólne opracowanie tematyczne bez słów kluczowych' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().plan.intent).toBe('market_analysis');
      expect(created.json().plan.provenance).toBe('model:vendor/free-model:free');
      const orgs = await app2.inject({ method: 'GET', url: '/v1/organizations', headers: { cookie: `radar_session=${cookie!.value}` } });
      const orgId = orgs.json().items[0].id;
      const calls = await db.query<{ purpose: string; status: string }>(
        'SELECT purpose, status FROM model_calls WHERE organization_id = $1',
        [orgId],
      );
      expect(calls.rows.some((c) => c.purpose === 'intent_classification' && c.status === 'succeeded')).toBe(true);
      const ledgerBlob = JSON.stringify(await db.query('SELECT * FROM model_calls WHERE organization_id = $1', [orgId]).then((r) => r.rows));
      expect(ledgerBlob).not.toContain('opracowanie tematyczne');
      await app2.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
