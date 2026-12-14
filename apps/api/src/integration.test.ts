import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { totpCode } from '@radar/domain';
import { checkModelAntiRepeat, insertModelCall, recordModelFailure, runMission } from '@radar/agents';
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

  it('NEXUS agents registry exposes 22 contracts with honest runtime statuses', async () => {
    const { session } = await register('agents@example.com');
    const res = await app.inject({ method: 'GET', url: '/v1/agents', headers: authHeaders(session) });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as { id: string; runtime_status: string; version: string }[];
    expect(items).toHaveLength(22);
    expect(items.find((a) => a.id === 'PLANNER')?.runtime_status).toBe('active');
    expect(items.find((a) => a.id === 'SEARCH')?.runtime_status).toBe('skeleton');
    expect(items.find((a) => a.id === 'BUSINESS')?.runtime_status).toBe('planned');
    expect(items.every((a) => typeof a.version === 'string')).toBe(true);
    const dbAgents = await db.query('SELECT COUNT(*) AS c FROM agents');
    expect(Number(dbAgents.rows[0]!.c)).toBe(22);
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
    // Stage 6: benchmarks is an honest summary object — zero results, no
    // fabricated benchmark data, until a run happens on a configured adapter.
    expect(arena.json().benchmarks).toEqual({ results_total: 0, succeeded: 0, last_run_at: null });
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
      // Stage 6: the mission goal is internal data — enrichment may only
      // call the model after an operator approves its data policy.
      const policy = await app2.inject({
        method: 'PUT',
        url: '/v1/model-policies',
        headers: {
          cookie: `radar_session=${cookie!.value}; radar_csrf=${csrf!.value}`,
          'x-csrf-token': csrf!.value,
        },
        payload: {
          provider: 'openrouter',
          model_ref: 'vendor/free-model:free',
          decision: 'approved',
          max_data_class: 'internal',
          dpa_verified: false,
          dpa_note: 'Free model approved for internal data in the enrichment test scope.',
        },
      });
      expect(policy.statusCode).toBe(200);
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

  // ---------------- Stage 6: MODEL ROUTER expansion ----------------

  /** Fake OpenAI-compatible provider for Stage 6: catalog with a free
   * model (+ optionally a paid one) and per-benchmark-marker answers.
   * A test double for the provider contract — not a real integration. */
  async function stage6App(opts: { paidModel?: boolean } = {}) {
    const chatHits: string[] = [];
    const server: Server = createServer((req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const data = [
          {
            id: 'vendor/free-model:free',
            context_length: 32000,
            pricing: { prompt: '0', completion: '0' },
            supported_parameters: ['response_format', 'tools'],
            architecture: { modality: 'text' },
          },
          ...(opts.paidModel
            ? [
                {
                  id: 'vendor/paid-model',
                  context_length: 64000,
                  pricing: { prompt: '0.001', completion: '0.002' },
                  supported_parameters: ['response_format', 'tools'],
                  architecture: { modality: 'text' },
                },
              ]
            : []),
        ];
        res.end(JSON.stringify({ data }));
        return;
      }
      if (req.url === '/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body) as { model: string };
          chatHits.push(parsed.model);
          let content = JSON.stringify({ intent: 'company_research' });
          if (body.includes('[BENCH:extraction]')) {
            content = JSON.stringify({ name: 'PRZYKŁADOWA SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ', nip: '5250001000', krs: '0000012345' });
          } else if (body.includes('[BENCH:summary]')) {
            content = JSON.stringify({ summary: 'Przychody spółki wzrosły o 12% rok do roku dzięki eksportowi na rynki UE.', citations: ['S1'] });
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              model: parsed.model,
              choices: [{ message: { content } }],
              usage: { prompt_tokens: 100, completion_tokens: 50 },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const envX = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: testDbUrl ?? 'postgres://invalid',
      SESSION_SECRET: 's'.repeat(32),
      CSRF_SECRET: 'c'.repeat(32),
      ENCRYPTION_KEY_HEX: 'b'.repeat(64),
      WEB_ORIGIN: 'http://localhost:5173',
      OPENROUTER_API_KEY: 'test-key',
      OPENROUTER_BASE_URL: `http://127.0.0.1:${port}`,
    } as NodeJS.ProcessEnv);
    const appX = buildApp(db, envX, { rateLimit: { authMax: 1000, generalMax: 5000 } });
    await appX.ready();
    return {
      app: appX,
      chatHits,
      async close() {
        await appX.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
      async registerUser(email: string) {
        const reg = await appX.inject({
          method: 'POST',
          url: '/v1/auth/register',
          payload: { email, password: 'long-enough-password', display_name: 'Stage6' },
        });
        expect(reg.statusCode).toBe(201);
        const cookie = reg.cookies.find((c) => c.name === 'radar_session');
        const me = await appX.inject({ method: 'GET', url: '/v1/users/me', headers: { cookie: `radar_session=${cookie!.value}` } });
        const csrf = me.cookies.find((c) => c.name === 'radar_csrf');
        const headers = {
          cookie: `radar_session=${cookie!.value}; radar_csrf=${csrf!.value}`,
          'x-csrf-token': csrf!.value,
        };
        const orgs = await appX.inject({ method: 'GET', url: '/v1/organizations', headers: { cookie: `radar_session=${cookie!.value}` } });
        return { headers, orgId: orgs.json().items[0].id as string };
      },
    };
  }

  it('stage6 policies: internal data blocked without an approved policy, allowed after the operator decision (audited)', async () => {
    const fx = await stage6App();
    try {
      const { headers, orgId } = await fx.registerUser('policy@example.com');
      const blocked = await fx.app.inject({
        method: 'POST',
        url: '/v1/model-arena/test-run',
        headers,
        payload: { prompt: 'klasyfikuj', data_class: 'internal', requires_json: true },
      });
      expect(blocked.statusCode).toBe(403);
      expect(fx.chatHits).toEqual([]);
      const ledger = await db.query<{ status: string; error_code: string }>(
        `SELECT status, error_code FROM model_calls WHERE organization_id = $1 AND status = 'blocked_policy'`,
        [orgId],
      );
      expect(ledger.rows.length).toBeGreaterThan(0);
      expect(ledger.rows[0]!.error_code).toBe('data_policy');

      const put = await fx.app.inject({
        method: 'PUT',
        url: '/v1/model-policies',
        headers,
        payload: {
          provider: 'openrouter',
          model_ref: 'vendor/free-model:free',
          decision: 'approved',
          max_data_class: 'internal',
          dpa_verified: false,
          dpa_note: 'Approved for internal data in tests.',
        },
      });
      expect(put.statusCode).toBe(200);
      const audit = await db.query<{ action: string }>(
        `SELECT action FROM audit_logs WHERE organization_id = $1 AND action = 'model_policy.decide'`,
        [orgId],
      );
      expect(audit.rows.length).toBe(1);

      const allowed = await fx.app.inject({
        method: 'POST',
        url: '/v1/model-arena/test-run',
        headers,
        payload: { prompt: 'klasyfikuj', data_class: 'internal', requires_json: true },
      });
      expect(allowed.statusCode).toBe(200);
      expect(fx.chatHits).toEqual(['vendor/free-model:free']);

      // Confidential stays blocked: free models never receive it, and the
      // policy caps at internal.
      const confidential = await fx.app.inject({
        method: 'POST',
        url: '/v1/model-arena/test-run',
        headers,
        payload: { prompt: 'klasyfikuj', data_class: 'confidential', requires_json: true },
      });
      expect(confidential.statusCode).toBe(403);
      expect(fx.chatHits).toEqual(['vendor/free-model:free']);
    } finally {
      await fx.close();
    }
  });

  it('stage6 budgets: per-agent and per-model limits block before the call; threshold alerts dedupe; stats/forecast flag insufficient data', async () => {
    const fx = await stage6App();
    try {
      const { headers, orgId } = await fx.registerUser('budgets6@example.com');
      const putBudget = (payload: Record<string, unknown>) =>
        fx.app.inject({ method: 'PUT', url: '/v1/budgets', headers, payload });
      expect((await putBudget({ scope: 'org', period: 'monthly', limit_amount: '1.00', currency: 'USD', hard_stop: true })).statusCode).toBe(200);
      // Seed real ledger spend: 0.95 USD by PLANNER on the free model ref.
      await insertModelCall(db, {
        organizationId: orgId,
        agentId: 'PLANNER',
        provider: 'openrouter',
        modelRef: 'vendor/free-model:free',
        purpose: 'seed_spend',
        stage: 'free',
        status: 'succeeded',
        tokensIn: 100,
        tokensOut: 50,
        costAmount: 0.95,
        latencyMs: 120,
      });
      const ok = await fx.app.inject({
        method: 'POST',
        url: '/v1/model-arena/test-run',
        headers,
        payload: { prompt: 'klasyfikuj', data_class: 'public', requires_json: true },
      });
      expect(ok.statusCode).toBe(200);
      // The succeeded call crossed 70% and 90% of the org budget: exactly
      // one alert per threshold, even after another succeeded call.
      const ok2 = await fx.app.inject({
        method: 'POST',
        url: '/v1/model-arena/test-run',
        headers,
        payload: { prompt: 'klasyfikuj ponownie', data_class: 'public', requires_json: true },
      });
      expect(ok2.statusCode).toBe(200);
      const alerts = await db.query<{ diff: { threshold_pct: number } }>(
        `SELECT diff FROM alerts WHERE organization_id = $1 AND change_type = 'budget_threshold' ORDER BY created_at`,
        [orgId],
      );
      expect(alerts.rows.map((a) => a.diff.threshold_pct).sort()).toEqual([70, 90]);

      // Per-agent limit: PLANNER already spent 0.95 > 0.50 limit.
      expect((await putBudget({ scope: 'agent', scope_ref: 'PLANNER', period: 'monthly', limit_amount: '0.50', currency: 'USD', hard_stop: true })).statusCode).toBe(200);
      const agentBlocked = await fx.app.inject({
        method: 'POST',
        url: '/v1/model-arena/test-run',
        headers,
        payload: { prompt: 'klasyfikuj', data_class: 'public', requires_json: true },
      });
      expect(agentBlocked.statusCode).toBe(402);
      expect(agentBlocked.json().error.code).toBe('budget_exceeded');
      expect(agentBlocked.json().error.message).toContain('agent');

      // Raise the agent limit (user action), then a per-model limit blocks.
      expect((await putBudget({ scope: 'agent', scope_ref: 'PLANNER', period: 'monthly', limit_amount: '5.00', currency: 'USD', hard_stop: true })).statusCode).toBe(200);
      expect(
        (await putBudget({ scope: 'model', scope_ref: 'openrouter/vendor/free-model:free', period: 'monthly', limit_amount: '0.50', currency: 'USD', hard_stop: true })).statusCode,
      ).toBe(200);
      const modelBlocked = await fx.app.inject({
        method: 'POST',
        url: '/v1/model-arena/test-run',
        headers,
        payload: { prompt: 'klasyfikuj', data_class: 'public', requires_json: true },
      });
      expect(modelBlocked.statusCode).toBe(402);
      expect(modelBlocked.json().error.message).toContain('model');

      const stats = await fx.app.inject({ method: 'GET', url: '/v1/models/stats', headers: { cookie: headers.cookie } });
      expect(stats.statusCode).toBe(200);
      const statItem = (stats.json().items as { modelRef: string; insufficient_data: boolean; stats: { calls: number } | null }[]).find(
        (i) => i.modelRef === 'vendor/free-model:free',
      );
      expect(statItem).toBeDefined();
      expect(statItem!.insufficient_data).toBe(true);
      expect(statItem!.stats!.calls).toBeGreaterThanOrEqual(3);

      const usage = await fx.app.inject({ method: 'GET', url: '/v1/usage', headers: { cookie: headers.cookie } });
      expect(usage.statusCode).toBe(200);
      expect(usage.json().forecast.insufficient_data).toBe(true);
      expect((usage.json().by_model as { key: string }[]).some((r) => r.key === 'openrouter/vendor/free-model:free')).toBe(true);
      expect((usage.json().by_agent as { key: string }[]).some((r) => r.key === 'PLANNER')).toBe(true);
      expect((usage.json().by_mode as { key: string }[]).some((r) => r.key === 'ZERO_COST')).toBe(true);
      const budgets = await fx.app.inject({ method: 'GET', url: '/v1/budgets', headers: { cookie: headers.cookie } });
      expect((budgets.json().items as { scope: string }[]).map((b) => b.scope)).toEqual(expect.arrayContaining(['org', 'agent', 'model']));
    } finally {
      await fx.close();
    }
  });

  it('stage6 benchmarks: run records real results for the free model and never calls the paid model behind the gate', async () => {
    const fx = await stage6App({ paidModel: true });
    try {
      const { headers, orgId } = await fx.registerUser('bench6@example.com');
      const run = await fx.app.inject({ method: 'POST', url: '/v1/model-benchmarks/run', headers, payload: {} });
      expect(run.statusCode).toBe(200);
      expect(run.json().status).toBe('completed');
      expect(run.json().results_created).toBe(3);
      expect(run.json().skipped_blocked).toBe(3);
      expect(fx.chatHits).toEqual(['vendor/free-model:free', 'vendor/free-model:free', 'vendor/free-model:free']);
      const rows = await db.query<{ model_ref: string; success: boolean; schema_valid: boolean }>(
        `SELECT model_ref, success, schema_valid FROM model_benchmarks WHERE organization_id = $1 ORDER BY task_key`,
        [orgId],
      );
      expect(rows.rows.length).toBe(3);
      expect(rows.rows.every((r) => r.model_ref === 'vendor/free-model:free' && r.success && r.schema_valid)).toBe(true);
      const list = await fx.app.inject({ method: 'GET', url: '/v1/model-benchmarks', headers: { cookie: headers.cookie } });
      expect(list.json().items.length).toBe(3);
    } finally {
      await fx.close();
    }
  });

  // ---------------- Core Engine (Etap 3) ----------------

  it('templates: list/get + mission from template keeps key+version and template provenance', async () => {
    const { session } = await register('tpl@example.com');
    const headers = await mutHeaders(session, { 'idempotency-key': 'tpl-key-1' });
    const list = await app.inject({ method: 'GET', url: '/v1/templates', headers: authHeaders(session) });
    expect(list.statusCode).toBe(200);
    const items = list.json().items as { key: string; version: number; steps: { agent_id: string }[] }[];
    const company = items.find((i) => i.key === 'company-research');
    expect(company).toBeDefined();
    expect(company!.version).toBe(1);
    expect(company!.steps.map((s) => s.agent_id)).toEqual([
      'PLANNER', 'SECURITY', 'SEARCH', 'BUSINESS', 'VERIFY', 'DUPLICATE', 'CRITIC', 'REPORT',
    ]);
    const one = await app.inject({ method: 'GET', url: '/v1/templates/company-research', headers: authHeaders(session) });
    expect(one.statusCode).toBe(200);
    const missing = await app.inject({ method: 'GET', url: '/v1/templates/nope', headers: authHeaders(session) });
    expect(missing.statusCode).toBe(404);

    const created = await app.inject({
      method: 'POST',
      url: '/v1/missions',
      headers,
      payload: { goal: 'Zbadaj firmę Acme jako kontrahenta', template_key: 'company-research' },
    });
    expect(created.statusCode).toBe(201);
    const mission = created.json();
    expect(mission.template_key).toBe('company-research');
    expect(mission.template_version).toBe(1);
    expect(mission.plan.provenance).toBe('template:company-research@1');

    const mh = await mutHeaders(session);
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers: mh });
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers: mh });
    const result = await runMission(db, mission.id);
    expect(result.status).toBe('completed');
    const detail = await app.inject({ method: 'GET', url: `/v1/missions/${mission.id}`, headers: authHeaders(session) });
    const tasks = detail.json().tasks as { agent_id: string; status: string }[];
    expect(tasks.find((t) => t.agent_id === 'DUPLICATE')?.status).toBe('succeeded');
    expect(tasks.find((t) => t.agent_id === 'REPORT')?.status).toBe('succeeded');
    expect(tasks.find((t) => t.agent_id === 'SEARCH')?.status).toBe('blocked');
    expect(detail.json().mission_runs.length).toBeGreaterThanOrEqual(1);
    expect(detail.json().mission_runs[0].kind).toBe('initial');
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  it('pause blocks the engine; resume finishes without repeating completed steps; illegal pause is 409', async () => {
    const { session } = await register('pause@example.com');
    const headers = await mutHeaders(session);
    const mission = await createMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'pause-key-1');
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers });
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });

    const paused = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/pause`, headers });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().status).toBe('paused');

    const whilePaused = await runMission(db, mission.id);
    expect(whilePaused.status).toBe('paused');
    const taskCount = await db.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM tasks WHERE mission_id = $1 AND status = 'succeeded'",
      [mission.id],
    );
    expect(Number(taskCount.rows[0]!.c)).toBe(0);

    const resumed = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/resume`, headers });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().status).toBe('running');
    const done = await runMission(db, mission.id);
    expect(done.status).toBe('completed');

    const pauseCompleted = await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/pause`, headers });
    expect(pauseCompleted.statusCode).toBe(409);
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  it('replay from a checkpoint re-runs only steps from the checkpoint on', async () => {
    const { session } = await register('replay@example.com');
    const headers = await mutHeaders(session);
    const mission = await createMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'replay-1');
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers });
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    const first = await runMission(db, mission.id);
    expect(first.status).toBe('completed');
    const runsBefore = await db.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE t.mission_id = $1 AND t.agent_id = 'PLANNER'",
      [mission.id],
    );
    const criticBefore = await db.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE t.mission_id = $1 AND t.agent_id = 'CRITIC'",
      [mission.id],
    );

    const criticTask = await db.query<{ step_key: string }>(
      "SELECT step_key FROM tasks WHERE mission_id = $1 AND agent_id = 'CRITIC'",
      [mission.id],
    );
    const replay = await app.inject({
      method: 'POST',
      url: `/v1/missions/${mission.id}/replay`,
      headers,
      payload: { from_step_key: criticTask.rows[0]!.step_key, reason: 'test replay' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().status).toBe('running');
    const second = await runMission(db, mission.id);
    expect(second.status).toBe('completed');
    const runsAfter = await db.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE t.mission_id = $1 AND t.agent_id = 'PLANNER'",
      [mission.id],
    );
    const criticAfter = await db.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE t.mission_id = $1 AND t.agent_id = 'CRITIC'",
      [mission.id],
    );
    expect(Number(runsAfter.rows[0]!.c)).toBe(Number(runsBefore.rows[0]!.c)); // planner NOT repeated
    expect(Number(criticAfter.rows[0]!.c)).toBe(Number(criticBefore.rows[0]!.c) + 1); // critic replayed
    const runs = await db.query<{ kind: string; from_step_key: string | null; reason: string | null }>(
      'SELECT kind, from_step_key, reason FROM mission_runs WHERE mission_id = $1 ORDER BY run_number',
      [mission.id],
    );
    const replayRun = runs.rows.find((r) => r.kind === 'replay');
    expect(replayRun).toBeDefined();
    expect(replayRun!.reason).toBe('test replay');
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  it('priority: mission priority is stored and queued jobs carry it', async () => {
    const { session } = await register('prio@example.com');
    const headers = await mutHeaders(session, { 'idempotency-key': 'prio-key-1' });
    const created = await app.inject({
      method: 'POST',
      url: '/v1/missions',
      headers,
      payload: { goal: 'Przeanalizuj rynek narzędzi SaaS w Polsce', priority: 5 },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().priority).toBe(5);
    const mission = created.json();
    const mh = await mutHeaders(session);
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers: mh });
    const changed = await app.inject({
      method: 'PATCH',
      url: `/v1/missions/${mission.id}/priority`,
      headers: mh,
      payload: { priority: 7 },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().priority).toBe(7);
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers: mh });
    const job = await db.query<{ priority: number }>(
      "SELECT priority FROM jobs WHERE mission_id = $1 AND type = 'mission.run' ORDER BY created_at DESC LIMIT 1",
      [mission.id],
    );
    expect(job.rows[0]!.priority).toBe(7);
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  it('engine metrics endpoint reports counts from the database', async () => {
    const { session } = await register('metrics@example.com');
    const res = await app.inject({ method: 'GET', url: '/v1/engine/metrics', headers: authHeaders(session) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.missions_by_status).toEqual({});
    expect(body.tasks.total).toBe(0);
    expect(body.jobs_dead_letter).toBe(0);
  });

  it('engine: transient step error is retried and succeeds; permanent error dead-letters without retry', async () => {
    const { session } = await register('retry@example.com');
    const headers = await mutHeaders(session);
    const orgs = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(session) });
    const orgId = orgs.json().items[0].id as string;

    async function bareMission(goal: string) {
      const m = await createMission(session, goal, `retry-${Math.random().toString(36).slice(2, 8)}`);
      await app.inject({ method: 'POST', url: `/v1/missions/${m.id}/approve-plan`, headers });
      await app.inject({ method: 'POST', url: `/v1/missions/${m.id}/start`, headers });
      return m.id as string;
    }

    // Transient: SECURITY step fails twice with a retryable error, then succeeds.
    const mid1 = await bareMission('Przeanalizuj rynek narzędzi SaaS w Polsce');
    let securityCalls = 0;
    const r1 = await runMission(db, mid1, {
      sleep: async () => undefined,
      executeLocalStep: (step) => {
        if (step.agent_id === 'SECURITY') {
          securityCalls += 1;
          if (securityCalls < 3) throw new Error('503 transient upstream unavailable');
          return { summary: 'recovered after retries' };
        }
        return { summary: `ok ${step.agent_id}` };
      },
    });
    expect(r1.status).toBe('completed');
    expect(securityCalls).toBe(3);
    const secTask = await db.query<{ status: string; attempt: number }>(
      "SELECT status, attempt FROM tasks WHERE mission_id = $1 AND agent_id = 'SECURITY'",
      [mid1],
    );
    expect(secTask.rows[0]!.status).toBe('succeeded');
    expect(secTask.rows[0]!.attempt).toBe(3);

    // Permanent: SECURITY step throws a non-retryable error -> dead letter, no retry.
    const mid2 = await bareMission('Przeanalizuj rynek narzędzi SaaS w Polsce');
    let permanentCalls = 0;
    const r2 = await runMission(db, mid2, {
      sleep: async () => undefined,
      executeLocalStep: (step) => {
        if (step.agent_id === 'SECURITY') {
          permanentCalls += 1;
          throw new Error('validation failed permanently: bad input shape');
        }
        return { summary: `ok ${step.agent_id}` };
      },
    });
    expect(permanentCalls).toBe(1);
    expect(r2.status).toBe('failed');
    const deadTask = await db.query<{ status: string; error: string }>(
      "SELECT status, error FROM tasks WHERE mission_id = $1 AND agent_id = 'SECURITY'",
      [mid2],
    );
    expect(deadTask.rows[0]!.status).toBe('dead');
    expect(deadTask.rows[0]!.error).toContain('dead_letter');
    void orgId;
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id IN ($1,$2)`, [mid1, mid2]);
  });

  it('engine: independent steps run in parallel; conditional step skips with an audit record', async () => {
    const { session } = await register('parallel@example.com');
    const headers = await mutHeaders(session);
    const mission = await createMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'parallel-1');
    // Rewrite the plan into a custom graph: two independent local steps, a
    // conditional step that runs only when a provider step succeeded (it
    // will be blocked -> skip), then a final step.
    const orgs = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(session) });
    const orgId = orgs.json().items[0].id as string;
    void orgId;
    const plan = {
      version: 1,
      intent: 'market_analysis',
      intent_agent: 'MARKET',
      matched_keywords: [],
      provenance: 'rule_based',
      strategy_version: 1,
      plan_approved: true,
      cost_estimate: { amount: '0.00', currency: 'USD' },
      steps: [
        { key: 'a', agent_id: 'PLANNER', kind: 'local', title: 'A', requires_approval: false, input: {}, depends_on: [], condition: null, retry: { max_attempts: 1, backoff_ms: 0 } },
        { key: 'b', agent_id: 'SECURITY', kind: 'local', title: 'B', requires_approval: false, input: {}, depends_on: [], condition: null, retry: { max_attempts: 1, backoff_ms: 0 } },
        { key: 'prov', agent_id: 'SEARCH', kind: 'provider', title: 'P', requires_approval: false, input: {}, depends_on: ['a', 'b'], condition: null, retry: { max_attempts: 1, backoff_ms: 0 } },
        { key: 'cond', agent_id: 'VERIFY', kind: 'local', title: 'C', requires_approval: false, input: {}, depends_on: ['prov'], condition: { step_key: 'prov', outcome_in: ['succeeded'] }, retry: { max_attempts: 1, backoff_ms: 0 } },
        { key: 'fin', agent_id: 'CRITIC', kind: 'local', title: 'F', requires_approval: false, input: {}, depends_on: ['cond'], condition: null, retry: { max_attempts: 1, backoff_ms: 0 } },
      ],
    };
    await db.query('UPDATE missions SET plan = $2 WHERE id = $1', [mission.id, JSON.stringify(plan)]);
    await db.query('DELETE FROM tasks WHERE mission_id = $1', [mission.id]);
    for (const [i, s] of plan.steps.entries()) {
      await db.query(
        `INSERT INTO tasks (mission_id, organization_id, agent_id, status, step_key, step_order, input)
         VALUES ($1, $2, $3, 'queued', $4, $5, $6)`,
        [
          mission.id,
          mission.organization_id ?? orgs.json().items[0].id,
          s.agent_id,
          s.key,
          i,
          JSON.stringify({ kind: s.kind, key: s.key, title: s.title, requires_approval: false, context: {}, depends_on: s.depends_on, condition: s.condition, retry: s.retry }),
        ],
      );
    }
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers });
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });

    let inFlight = 0;
    let maxInFlight = 0;
    const result = await runMission(db, mission.id, {
      sleep: async () => undefined,
      executeLocalStep: async (step) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return { summary: `ok ${step.key}` };
      },
    });
    expect(result.status).toBe('completed');
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    const cond = await db.query<{ status: string; output: { skipped_reason?: string } }>(
      "SELECT status, output FROM tasks WHERE mission_id = $1 AND step_key = 'cond'",
      [mission.id],
    );
    expect(cond.rows[0]!.status).toBe('skipped');
    expect(cond.rows[0]!.output.skipped_reason).toBe('condition_not_met');
    const audit = await db.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE entity_id = $1 AND action = 'workflow.condition_skipped'",
      [mission.id],
    );
    expect(Number(audit.rows[0]!.c)).toBe(1);
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  it('engine: step timeout is retryable-classified and exhausts into dead letter', async () => {
    const { session } = await register('timeout@example.com');
    const headers = await mutHeaders(session);
    const mission = await createMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'timeout-1');
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/approve-plan`, headers });
    await app.inject({ method: 'POST', url: `/v1/missions/${mission.id}/start`, headers });
    const result = await runMission(db, mission.id, {
      stepTimeoutMs: 30,
      sleep: async () => undefined,
      executeLocalStep: async (step) => {
        if (step.agent_id === 'PLANNER') {
          await new Promise((r) => setTimeout(r, 200));
          return { summary: 'too slow' };
        }
        return { summary: `ok ${step.agent_id}` };
      },
    });
    expect(result.status).toBe('failed');
    const plannerTask = await db.query<{ status: string; attempt: number; error: string }>(
      "SELECT status, attempt, error FROM tasks WHERE mission_id = $1 AND agent_id = 'PLANNER'",
      [mission.id],
    );
    expect(plannerTask.rows[0]!.status).toBe('dead');
    expect(plannerTask.rows[0]!.attempt).toBe(3); // default local retry policy: 3 attempts
    expect(plannerTask.rows[0]!.error).toContain('timed out');
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mission.id]);
  });

  // ---------------- Etap 4: Learning Engine ----------------

  async function startedMission(session: string, goal: string, key: string) {
    const headers = await mutHeaders(session);
    const m = await createMission(session, goal, key);
    await app.inject({ method: 'POST', url: `/v1/missions/${m.id}/approve-plan`, headers });
    await app.inject({ method: 'POST', url: `/v1/missions/${m.id}/start`, headers });
    return m.id as string;
  }

  it('learning: dead step auto-records a failure; fingerprint dedupes; the ineffective attempt is stored', async () => {
    const { session } = await register('learn-dedup@example.com');
    const failingPlanner = (step: { agent_id: string }) => {
      if (step.agent_id === 'PLANNER') throw new Error('validation failed permanently: bad input shape');
      return { summary: `ok ${step.agent_id}` };
    };
    const mid1 = await startedMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'learn-dedup-1');
    const r1 = await runMission(db, mid1, { sleep: async () => undefined, executeLocalStep: failingPlanner });
    expect(r1.status).toBe('failed');

    const headers = await mutHeaders(session);
    const list1 = await app.inject({ method: 'GET', url: '/v1/learning/failures', headers: authHeaders(session) });
    expect(list1.statusCode).toBe(200);
    const failures1 = list1.json().items as { id: string; agent_id: string; occurrence_count: number; cycle_state: string }[];
    expect(failures1).toHaveLength(1);
    expect(failures1[0]!.agent_id).toBe('PLANNER');
    expect(failures1[0]!.occurrence_count).toBe(1);
    expect(failures1[0]!.cycle_state).toBe('detected');

    const detail1 = await app.inject({ method: 'GET', url: `/v1/learning/failures/${failures1[0]!.id}`, headers: authHeaders(session) });
    const attempts1 = detail1.json().attempts as { outcome: string; actor: string }[];
    expect(attempts1).toHaveLength(1);
    expect(attempts1[0]!.outcome).toBe('failed');
    expect(attempts1[0]!.actor).toBe('system');

    // Same failure again -> same record, occurrence counter grows, second
    // ineffective attempt appended (no duplicate failure row).
    const mid2 = await startedMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'learn-dedup-2');
    await runMission(db, mid2, { sleep: async () => undefined, executeLocalStep: failingPlanner });
    const list2 = await app.inject({ method: 'GET', url: '/v1/learning/failures', headers: authHeaders(session) });
    const failures2 = list2.json().items as { id: string; occurrence_count: number }[];
    expect(failures2).toHaveLength(1);
    expect(failures2[0]!.id).toBe(failures1[0]!.id);
    expect(failures2[0]!.occurrence_count).toBe(2);
    const detail2 = await app.inject({ method: 'GET', url: `/v1/learning/failures/${failures1[0]!.id}`, headers: authHeaders(session) });
    expect((detail2.json().attempts as unknown[]).length).toBe(2);
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id IN ($1,$2)`, [mid1, mid2]);
  });

  it('learning anti-repeat: after 2 ineffective attempts the strategy is blocked (executor not called) until a user justifies a retry; SECURITY is exempt', async () => {
    const { session } = await register('learn-antirepeat@example.com');
    let plannerCalls = 0;
    const failingPlanner = (step: { agent_id: string }) => {
      if (step.agent_id === 'PLANNER') {
        plannerCalls += 1;
        throw new Error('validation failed permanently: bad input shape');
      }
      return { summary: `ok ${step.agent_id}` };
    };
    const m1 = await startedMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'anti-repeat-1');
    await runMission(db, m1, { sleep: async () => undefined, executeLocalStep: failingPlanner });
    const m2 = await startedMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'anti-repeat-2');
    await runMission(db, m2, { sleep: async () => undefined, executeLocalStep: failingPlanner });
    expect(plannerCalls).toBe(2);

    // Third mission: Failure Memory blocks the PLANNER step BEFORE execution.
    const m3 = await startedMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'anti-repeat-3');
    const r3 = await runMission(db, m3, { sleep: async () => undefined, executeLocalStep: failingPlanner });
    expect(plannerCalls).toBe(2); // executor never invoked for the blocked step
    const blockedTask = await db.query<{ status: string; blocked_reason: string; output: { reason_code?: string } }>(
      "SELECT status, blocked_reason, output FROM tasks WHERE mission_id = $1 AND agent_id = 'PLANNER'",
      [m3],
    );
    expect(blockedTask.rows[0]!.status).toBe('blocked');
    expect(blockedTask.rows[0]!.blocked_reason).toBe('anti_repeat');
    expect(blockedTask.rows[0]!.output.reason_code).toBe('anti_repeat');
    expect(r3.status).toBe('completed'); // blocked steps degrade the mission, they do not crash it
    const audit = await db.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'learning.anti_repeat_blocked'",
    );
    expect(Number(audit.rows[0]!.c)).toBeGreaterThanOrEqual(1);

    // A user decision (retry justification, admin) lifts the block.
    const headers = await mutHeaders(session);
    const list = await app.inject({ method: 'GET', url: '/v1/learning/failures', headers: authHeaders(session) });
    const failureId = (list.json().items as { id: string }[])[0]!.id;
    const justify = await app.inject({
      method: 'POST',
      url: `/v1/learning/failures/${failureId}/retry-justification`,
      headers,
      payload: { justification: 'Przyczyna usunięta w konfiguracji; ponawiam świadomie.' },
    });
    expect(justify.statusCode).toBe(200);
    const m4 = await startedMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'anti-repeat-4');
    await runMission(db, m4, { sleep: async () => undefined, executeLocalStep: failingPlanner });
    expect(plannerCalls).toBe(3); // executed again after the justification
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id IN ($1,$2,$3,$4)`, [m1, m2, m3, m4]);

    // SECURITY exception: security steps are never anti-repeat blocked.
    const sec = await register('learn-security-exempt@example.com');
    let securityCalls = 0;
    const failingSecurity = (step: { agent_id: string }) => {
      if (step.agent_id === 'SECURITY') {
        securityCalls += 1;
        throw new Error('validation failed permanently: bad input shape');
      }
      return { summary: `ok ${step.agent_id}` };
    };
    for (const key of ['security-exempt-1', 'security-exempt-2', 'security-exempt-3']) {
      const mid = await startedMission(sec.session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', key);
      await runMission(db, mid, { sleep: async () => undefined, executeLocalStep: failingSecurity });
      await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mid]);
    }
    expect(securityCalls).toBe(3); // ran every time despite 2 recorded failures
  });

  it('muse pyramid: arena reports the verified meta-muse connector; agents carry pyramid tiers', async () => {
    const { session } = await register('pyramid@example.com');
    const arena = await app.inject({ method: 'GET', url: '/v1/model-arena', headers: authHeaders(session) });
    expect(arena.statusCode).toBe(200);
    const paidAdapter = arena.json().paid_adapter as { status: string; verification: string; pyramid: Record<string, string>; models: { id: string; pyramid_tier: string }[] };
    expect(paidAdapter.status).toBe('verified_docs_unconfigured'); // no MODEL_API_KEY in the test env
    expect(paidAdapter.verification).toBe('verified_docs');
    expect(paidAdapter.pyramid).toEqual({ worker: 'muse-ember-1.1', supervisor: 'muse-spark-1.3', coordinator: 'muse-wonder-1.0' });
    expect(paidAdapter.models.map((m) => [m.id, m.pyramid_tier])).toEqual([
      ['muse-ember-1.1', 'worker'],
      ['muse-spark-1.3', 'supervisor'],
      ['muse-wonder-1.0', 'coordinator'],
    ]);
    const agents = await app.inject({ method: 'GET', url: '/v1/agents', headers: authHeaders(session) });
    const tiers = new Map((agents.json().items as { id: string; pyramid_tier: string }[]).map((a) => [a.id, a.pyramid_tier]));
    expect(tiers.size).toBe(22);
    expect(tiers.get('PLANNER')).toBe('coordinator');
    expect(tiers.get('VERIFY')).toBe('supervisor');
    expect(tiers.get('SEARCH')).toBe('worker');
    const models = await app.inject({ method: 'GET', url: '/v1/models', headers: authHeaders(session) });
    const ember = (models.json().models as { id: string; available: boolean; pyramid_tier: string | null }[]).find((m) => m.id === 'muse-ember-1.1');
    expect(ember?.available).toBe(false); // shown from the verified contract, never called without a key
    expect(ember?.pyramid_tier).toBe('worker');
  });

  it('model failures: Failure Memory fingerprints provider/model/tier; anti-repeat blocks the 3rd call; SECURITY exempt', async () => {
    const { session } = await register('model-failure@example.com');
    const orgs = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(session) });
    const orgId = orgs.json().items[0].id as string;
    const input = {
      organizationId: orgId,
      provider: 'meta-muse',
      model: 'muse-ember-1.1',
      tier: 'worker',
      errorClass: 'provider_unavailable' as const,
      errorMessage: 'meta-muse chat returned HTTP 503',
    };
    const first = await recordModelFailure(db, input);
    const second = await recordModelFailure(db, input);
    expect(second.fingerprint).toBe(first.fingerprint); // deduped, occurrence grows
    expect(second.occurrenceCount).toBe(2);
    // The same error on another tier is a different failure record.
    const otherTier = await recordModelFailure(db, { ...input, tier: 'supervisor' });
    expect(otherTier.fingerprint).not.toBe(first.fingerprint);
    // Stored context is sanitized metadata (provider/model/tier), no prompts.
    const row = await db.query<{ context: Record<string, unknown>; model_ref: string }>(
      'SELECT context, model_ref FROM failures WHERE id = $1',
      [first.failureId],
    );
    expect(row.rows[0]!.model_ref).toBe('meta-muse/muse-ember-1.1');
    expect(row.rows[0]!.context).toMatchObject({ provider: 'meta-muse', model: 'muse-ember-1.1', tier: 'worker' });

    // After 2 ineffective attempts the model is blocked BEFORE a 3rd call…
    const blocked = await checkModelAntiRepeat(db, { organizationId: orgId, provider: 'meta-muse', model: 'muse-ember-1.1' });
    expect(blocked.blocked).toBe(true);
    expect(blocked.failedAttempts).toBe(2);
    // …until a user records a retry justification on the failure record.
    const headers = await mutHeaders(session);
    const justify = await app.inject({
      method: 'POST',
      url: `/v1/learning/failures/${first.failureId}/retry-justification`,
      headers,
      payload: { justification: 'Provider outage resolved; retrying consciously.' },
    });
    expect(justify.statusCode).toBe(200);
    const afterJustify = await checkModelAntiRepeat(db, { organizationId: orgId, provider: 'meta-muse', model: 'muse-ember-1.1' });
    expect(afterJustify.blocked).toBe(false);

    // SECURITY-owned model calls are never anti-repeat blocked, even with
    // 2 recorded failures under SECURITY's own strategy key.
    await recordModelFailure(db, { ...input, agentId: 'SECURITY', model: 'muse-spark-1.3' });
    await recordModelFailure(db, { ...input, agentId: 'SECURITY', model: 'muse-spark-1.3' });
    const secVerdict = await checkModelAntiRepeat(db, {
      organizationId: orgId,
      agentId: 'SECURITY',
      provider: 'meta-muse',
      model: 'muse-spark-1.3',
    });
    expect(secVerdict.blocked).toBe(false);
  });

  it('learning cycle: full walk with guards; illegal transition rejected; hypothesis decision feeds metrics', async () => {
    const { session } = await register('learn-cycle@example.com');
    const headers = await mutHeaders(session);
    const payload = {
      agent_id: 'PLANNER',
      step_key: 'plan',
      error_class: 'non_retryable',
      error_message: 'validation failed permanently: bad input shape',
      context: { step_title: 'Planowanie' },
    };
    const created = await app.inject({ method: 'POST', url: '/v1/learning/failures', headers, payload });
    expect(created.statusCode).toBe(201);
    expect(created.json().created).toBe(true);
    const fid = created.json().id as string;
    const dupe = await app.inject({ method: 'POST', url: '/v1/learning/failures', headers, payload });
    expect(dupe.statusCode).toBe(201);
    expect(dupe.json().created).toBe(false);
    expect(dupe.json().id).toBe(fid);
    expect(dupe.json().occurrence_count).toBe(2);

    const transition = (to: string, extra: Record<string, unknown> = {}) =>
      app.inject({ method: 'POST', url: `/v1/learning/failures/${fid}/transition`, headers, payload: { to, ...extra } });

    // Illegal: detected -> resolved skips the whole cycle.
    expect((await transition('resolved')).statusCode).toBe(409);
    expect((await transition('classified', { root_cause_status: 'hypothesis', root_cause: 'Wejście planu nie spełnia schematu' })).statusCode).toBe(200);
    expect((await transition('reproduced')).statusCode).toBe(200);
    expect((await transition('root_cause', { root_cause_status: 'confirmed' })).statusCode).toBe(200);
    expect((await transition('hypotheses')).statusCode).toBe(200);
    const hyp = await app.inject({ method: 'POST', url: `/v1/learning/failures/${fid}/hypotheses`, headers, payload: { text: 'Brak walidacji wejścia przed krokiem planu' } });
    expect(hyp.statusCode).toBe(201);
    expect(hyp.json().provenance).toBe('user');
    const decided = await app.inject({ method: 'POST', url: `/v1/learning/hypotheses/${hyp.json().id}/decide`, headers, payload: { decision: 'rejected' } });
    expect(decided.statusCode).toBe(200);
    expect((await transition('solution_proposed')).statusCode).toBe(200);
    // verified requires a recorded attempt first.
    expect((await transition('verified')).statusCode).toBe(409);
    const attempt = await app.inject({
      method: 'POST',
      url: `/v1/learning/failures/${fid}/attempts`,
      headers,
      payload: { strategy: 'Dodano walidację schematu wejścia', outcome: 'failed', evidence: { note: 'pierwsza próba nieskuteczna' } },
    });
    expect(attempt.statusCode).toBe(201);
    expect((await transition('verified')).statusCode).toBe(200);
    // regression_created requires a regression case.
    expect((await transition('regression_created')).statusCode).toBe(409);
    const regCase = await app.inject({ method: 'POST', url: `/v1/learning/failures/${fid}/regression-case`, headers, payload: {} });
    expect(regCase.statusCode).toBe(201);
    expect((await transition('regression_created')).statusCode).toBe(200);
    // resolved requires a succeeded attempt + solution.
    expect((await transition('resolved', { solution: 'Walidacja wejścia wdrożona' })).statusCode).toBe(409);
    const okAttempt = await app.inject({
      method: 'POST',
      url: `/v1/learning/failures/${fid}/attempts`,
      headers,
      payload: { strategy: 'Walidacja schematu wejścia przed planem', outcome: 'succeeded', evidence: { note: 'krok przechodzi' } },
    });
    expect(okAttempt.statusCode).toBe(201);
    const resolved = await transition('resolved', { solution: 'Walidacja wejścia wdrożona' });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().resolved_at).toBeTruthy();
    expect((await transition('monitored')).statusCode).toBe(200);

    // The generated regression case runs green in the suite.
    const suite = await app.inject({ method: 'POST', url: '/v1/learning/regression-cases/run-suite', headers });
    expect(suite.statusCode).toBe(200);
    expect(suite.json().total).toBeGreaterThanOrEqual(1);
    const mine = (suite.json().results as { case_id: string; status: string }[]).find((r) => r.case_id === regCase.json().id);
    expect(mine?.status).toBe('pass');
    const cases = await app.inject({ method: 'GET', url: '/v1/learning/regression-cases', headers: authHeaders(session) });
    const listed = (cases.json().items as { id: string; last_run_status: string }[]).find((c) => c.id === regCase.json().id);
    expect(listed?.last_run_status).toBe('pass');

    // False-hypothesis metric reflects the rejected hypothesis (sample 1).
    const metrics = await app.inject({ method: 'GET', url: '/v1/learning/metrics', headers: authHeaders(session) });
    expect(metrics.json().hypotheses.decided).toBe(1);
    expect(metrics.json().hypotheses.false_hypothesis_rate.value).toBe(1);
    expect(metrics.json().hypotheses.false_hypothesis_rate.insufficient_data).toBe(true);
    expect(metrics.json().failures.total).toBe(1);
    expect(metrics.json().failures.resolved).toBe(1);
  });

  it('learning layers: tenant isolation and anonymized global promotion only after user approval', async () => {
    const a = await register('learn-layers-a@example.com');
    const headersA = await mutHeaders(a.session);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/learning/failures',
      headers: headersA,
      payload: {
        agent_id: 'CRITIC',
        step_key: 'critic',
        error_class: 'validation_rejected',
        error_message: 'Raport odrzucony dla celu: Sekretny cel organizacji A',
        context: { goal: 'Sekretny cel organizacji A', password: 'hunter2' },
      },
    });
    expect(created.statusCode).toBe(201);
    const fid = created.json().id as string;
    // Sanitization: the stored context must not carry the secret value.
    expect(JSON.stringify(created.json().context)).not.toContain('hunter2');

    const b = await register('learn-layers-b@example.com');
    const headersB = await mutHeaders(b.session);
    const bFailures = await app.inject({ method: 'GET', url: '/v1/learning/failures', headers: authHeaders(b.session) });
    expect(bFailures.json().items).toHaveLength(0);
    const bDetail = await app.inject({ method: 'GET', url: `/v1/learning/failures/${fid}`, headers: authHeaders(b.session) });
    expect(bDetail.statusCode).toBe(404);
    const bMemories = await app.inject({ method: 'GET', url: '/v1/learning/memories', headers: authHeaders(b.session) });
    expect((bMemories.json().items as unknown[]).length).toBe(0);

    // Promotion is the approval: an explicit admin action by the owner.
    const promoted = await app.inject({ method: 'POST', url: `/v1/learning/failures/${fid}/promote-global`, headers: headersA });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json().layer).toBe('global_engineering');
    const globalContent = JSON.stringify(promoted.json().content);
    expect(globalContent).not.toContain('Sekretny');
    expect(globalContent).not.toContain('hunter2');
    expect(promoted.json().content.fingerprint).toBe(created.json().fingerprint);

    // B now sees the anonymized global record — and nothing else of A.
    const bMemories2 = await app.inject({ method: 'GET', url: '/v1/learning/memories', headers: authHeaders(b.session) });
    const items = bMemories2.json().items as { layer: string; organization_id: string | null; content: unknown }[];
    expect(items).toHaveLength(1);
    expect(items[0]!.layer).toBe('global_engineering');
    expect(items[0]!.organization_id).toBeNull();
    expect(JSON.stringify(items[0]!.content)).not.toContain('Sekretny');
    // DB-level: the global row has no organization and no failure-layer data of A leaks.
    const globalRows = await db.query<{ organization_id: string | null }>(
      "SELECT organization_id FROM memories WHERE layer = 'global_engineering'",
    );
    expect(globalRows.rows.every((r) => r.organization_id === null)).toBe(true);
    void headersB;
  });

  it('learning metrics: small samples are flagged insufficient_data, never fabricated', async () => {
    const { session } = await register('learn-metrics@example.com');
    const headers = await mutHeaders(session);
    const empty = await app.inject({ method: 'GET', url: '/v1/learning/metrics', headers: authHeaders(session) });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().failures.total).toBe(0);
    expect(empty.json().solutions.success_rate.value).toBeNull();
    expect(empty.json().solutions.success_rate.insufficient_data).toBe(true);
    expect(empty.json().min_sample).toBe(5);

    const created = await app.inject({
      method: 'POST',
      url: '/v1/learning/failures',
      headers,
      payload: { agent_id: 'VERIFY', step_key: 'verify', error_class: 'timeout', error_message: 'Step timed out after 30000 ms' },
    });
    const fid = created.json().id as string;
    await app.inject({
      method: 'POST',
      url: `/v1/learning/failures/${fid}/attempts`,
      headers,
      payload: { strategy: 'Zwiększenie limitu czasu', outcome: 'failed' },
    });
    const metrics = await app.inject({ method: 'GET', url: '/v1/learning/metrics', headers: authHeaders(session) });
    expect(metrics.json().solutions.attempts_total).toBe(1);
    expect(metrics.json().solutions.success_rate.value).toBe(0);
    expect(metrics.json().solutions.success_rate.sample).toBe(1);
    expect(metrics.json().solutions.success_rate.insufficient_data).toBe(true);
  });

  it('learning proposals from failures: protected fields are rejected; a valid proposal applies through the existing gate', async () => {
    const { session } = await register('learn-proposal@example.com');
    const headers = await mutHeaders(session);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/learning/failures',
      headers,
      payload: { agent_id: 'PLANNER', step_key: 'plan', error_class: 'non_retryable', error_message: 'validation failed permanently: bad input shape' },
    });
    const fid = created.json().id as string;

    const protectedAttempt = await app.inject({
      method: 'POST',
      url: `/v1/learning/failures/${fid}/propose-strategy`,
      headers,
      payload: { name: 'Podnieś budżet z porażki', config: { budget_limit: 1000 } },
    });
    expect(protectedAttempt.statusCode).toBe(400);

    const valid = await app.inject({
      method: 'POST',
      url: `/v1/learning/failures/${fid}/propose-strategy`,
      headers,
      payload: { name: 'Silniejsza krytyka po porażkach planu', hypothesis: 'CRITIC wyłapuje błędy planu wcześniej', config: { critic_enabled: true } },
    });
    expect(valid.statusCode).toBe(201);
    const proposalId = valid.json().id as string;
    // Nothing applied yet.
    const before = await db.query<{ c: string }>("SELECT COUNT(*) AS c FROM planning_strategies");
    const decide = await app.inject({
      method: 'POST',
      url: `/v1/learning/proposals/${proposalId}/decide`,
      headers,
      payload: { decision: 'approved' },
    });
    expect(decide.statusCode).toBe(200);
    const after = await db.query<{ c: string }>("SELECT COUNT(*) AS c FROM planning_strategies");
    expect(Number(after.rows[0]!.c)).toBe(Number(before.rows[0]!.c) + 1);
    const exp = await db.query<{ results: { source_failure_id?: string } }>('SELECT results FROM experiments WHERE id = $1', [proposalId]);
    expect(exp.rows[0]!.results.source_failure_id).toBe(fid);
  });

  it('mission feedback: rating lands in the user_feedback layer and in template effectiveness', async () => {
    const { session } = await register('learn-feedback@example.com');
    const headers = await mutHeaders(session);
    const mid = await startedMission(session, 'Przeanalizuj rynek narzędzi SaaS w Polsce', 'feedback-1');
    const result = await runMission(db, mid);
    expect(result.status).toBe('completed');

    const fb = await app.inject({
      method: 'POST',
      url: `/v1/missions/${mid}/feedback`,
      headers,
      payload: { rating: 'useful', reason: 'Raport kompletny' },
    });
    expect(fb.statusCode).toBe(201);
    const missing = await app.inject({
      method: 'POST',
      url: '/v1/missions/00000000-0000-0000-0000-000000000000/feedback',
      headers,
      payload: { rating: 'useful', reason: '' },
    });
    expect(missing.statusCode).toBe(404);

    const memories = await app.inject({ method: 'GET', url: '/v1/learning/memories?layer=user_feedback', headers: authHeaders(session) });
    expect((memories.json().items as unknown[]).length).toBe(1);
    const metrics = await app.inject({ method: 'GET', url: '/v1/learning/metrics', headers: authHeaders(session) });
    const templates = metrics.json().templates as { missions: number; feedback_useful_rate: { sample: number; value: number | null } }[];
    const mine = templates.find((t) => t.missions >= 1);
    expect(mine).toBeDefined();
    expect(mine!.feedback_useful_rate.sample).toBe(1);
    expect(mine!.feedback_useful_rate.value).toBe(1);
    await db.query(`UPDATE jobs SET status = 'succeeded' WHERE mission_id = $1`, [mid]);
  });

  // ------------------------------------------------------------ Stage 5
  it('stage5: /v1/search executes a REAL registry search (live, graceful offline) with provenance and score components', async () => {
    let reachable = false;
    try {
      const probe = await fetch('https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0000028860?rejestr=P&format=json', {
        signal: AbortSignal.timeout(10_000),
      });
      reachable = probe.ok;
    } catch {
      reachable = false;
    }
    const { session } = await register('stage5-search@example.com');
    const headers = await mutHeaders(session);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/search',
      headers,
      payload: { query: 'ORLEN S.A. KRS 0000028860' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.planner.kind).toBe('company');
    expect(Array.isArray(body.provider_statuses)).toBe(true);
    if (!reachable) {
      // Offline: the endpoint must answer honestly — provider errors are
      // outcomes, results empty, nothing fabricated.
      console.warn('[stage5] KRS unreachable — asserting the honest offline shape instead of live results');
      expect(body.results.length).toBe(0);
      expect(body.provider_statuses.some((p: { status: string }) => p.status === 'error')).toBe(true);
      return;
    }
    expect(body.results.length).toBeGreaterThan(0);
    const orlen = body.results.find((r: { title: string }) => r.title.includes('ORLEN'));
    expect(orlen).toBeDefined();
    expect(orlen.provider).toBe('krs');
    expect(orlen.score_breakdown).toHaveProperty('relevance');
    expect(orlen.score_breakdown).toHaveProperty('authority');
    expect(orlen.score_breakdown).toHaveProperty('freshness');
    expect(body.claims.length).toBeGreaterThan(0);
    const nipClaim = body.claims.find((c: { field_key: string | null }) => c.field_key === 'nip');
    expect(nipClaim).toBeDefined();
    expect(nipClaim.citations.length).toBeGreaterThan(0);
    // Registry status reflects the live verification.
    const providers = await app.inject({ method: 'GET', url: '/v1/providers', headers: authHeaders(session) });
    const krs = providers.json().items.find((p: { code: string }) => p.code === 'krs');
    expect(krs.status).toBe('connected');
    expect(krs.latest_health.ok).toBe(true);
    const tavily = providers.json().items.find((p: { code: string }) => p.code === 'tavily');
    expect(tavily.status).toBe('disabled');
    // Knowledge graph: the company entity is searchable.
    const entities = await app.inject({ method: 'GET', url: '/v1/knowledge/entities?q=ORLEN', headers: authHeaders(session) });
    expect(entities.json().items.some((e: { type: string }) => e.type === 'company')).toBe(true);
    expect(entities.json().search_method).toBe('full_text_trigram');
  }, 90_000);

  it('stage5: WATCH CRUD + pause/resume + check enqueue; SSRF-shaped targets are stored but a private URL check errors honestly', async () => {
    const { session } = await register('stage5-watch@example.com');
    const headers = await mutHeaders(session);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/watch',
      headers,
      payload: { type: 'url', target_ref: 'https://example.com/news', title: 'Example news', schedule_minutes: 30 },
    });
    expect(created.statusCode).toBe(201);
    const watchId = created.json().id;
    expect(created.json().status).toBe('active');
    expect(Number(created.json().cost_per_run)).toBe(0);

    const bad = await app.inject({
      method: 'POST',
      url: '/v1/watch',
      headers,
      payload: { type: 'url', target_ref: 'not-a-url', schedule_minutes: 1 },
    });
    expect(bad.statusCode).toBe(400);

    const paused = await app.inject({ method: 'POST', url: `/v1/watch/${watchId}/pause`, headers });
    expect(paused.json().status).toBe('paused');
    const resumed = await app.inject({ method: 'POST', url: `/v1/watch/${watchId}/resume`, headers });
    expect(resumed.json().status).toBe('active');
    const check = await app.inject({ method: 'POST', url: `/v1/watch/${watchId}/check`, headers });
    expect(check.statusCode).toBe(202);
    expect(check.json().enqueued).toBe(true);
    // Clean up the enqueued job: worker suites share this database/queue
    // and must not claim each other's jobs.
    await db.query("DELETE FROM jobs WHERE type = 'watch.check' AND payload->>'watch_id' = $1", [watchId]);
    const list = await app.inject({ method: 'GET', url: '/v1/watch', headers: authHeaders(session) });
    expect(list.json().items.length).toBe(1);
    const alerts = await app.inject({ method: 'GET', url: '/v1/alerts', headers: authHeaders(session) });
    expect(alerts.json().items).toEqual([]);
  });

  it('stage7 push: unconfigured server refuses subscriptions honestly (503 push_unconfigured)', async () => {
    const { session } = await register('stage7-push-unconf@example.com');
    const headers = await mutHeaders(session);
    const config = await app.inject({ method: 'GET', url: '/v1/push/config', headers: authHeaders(session) });
    expect(config.json()).toMatchObject({ configured: false, vapid_public_key: null });
    const sub = await app.inject({
      method: 'POST',
      url: '/v1/push/subscriptions',
      headers,
      payload: {
        endpoint: 'https://push.example.test/device-1',
        keys: { p256dh: 'B'.repeat(40), auth: 'a'.repeat(20) },
        user_agent: 'vitest',
      },
    });
    expect(sub.statusCode).toBe(503);
    expect(sub.json().error.code).toBe('push_unconfigured');
    const stored = await db.query('SELECT 1 FROM push_subscriptions');
    expect(stored.rows.length).toBe(0);
  });

  it('stage7 push: configured server stores, lists (host only), unsubscribes; activity history is own-only', async () => {
    const vapidEnv = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: testDbUrl!,
      SESSION_SECRET: 's'.repeat(32),
      CSRF_SECRET: 'c'.repeat(32),
      ENCRYPTION_KEY_HEX: 'b'.repeat(64),
      WEB_ORIGIN: 'http://localhost:5173',
      VAPID_PUBLIC_KEY: 'B'.repeat(80),
      VAPID_PRIVATE_KEY: 'x'.repeat(40),
      VAPID_SUBJECT: 'mailto:radar-test@localhost',
    } as NodeJS.ProcessEnv);
    const app2 = buildApp(db, vapidEnv, { rateLimit: { authMax: 1000, generalMax: 5000 } });
    await app2.ready();
    try {
      const { session } = await register('stage7-push@example.com');
      // Register created the session on `app`; cookies are stateless, so the
      // same session works against app2 (shared db + secrets).
      const headers = await mutHeaders(session);
      const config = await app2.inject({ method: 'GET', url: '/v1/push/config', headers: authHeaders(session) });
      expect(config.json().configured).toBe(true);
      expect(config.json().vapid_public_key).toBe('B'.repeat(80));

      const payload = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/device-token-123',
        keys: { p256dh: 'B'.repeat(80), auth: 'a'.repeat(22) },
        user_agent: 'vitest-browser',
      };
      const created = await app2.inject({ method: 'POST', url: '/v1/push/subscriptions', headers, payload });
      expect(created.statusCode).toBe(201);
      const again = await app2.inject({ method: 'POST', url: '/v1/push/subscriptions', headers, payload });
      expect(again.statusCode).toBe(201);
      expect(again.json().id).toBe(created.json().id); // upsert, no duplicate

      const list = await app2.inject({ method: 'GET', url: '/v1/push/subscriptions', headers: authHeaders(session) });
      expect(list.json().items.length).toBe(1);
      expect(list.json().items[0].endpoint_host).toBe('fcm.googleapis.com');
      expect(JSON.stringify(list.json())).not.toContain('device-token-123'); // full endpoint never exposed

      const other = await register('stage7-push-other@example.com');
      const otherList = await app2.inject({
        method: 'GET',
        url: '/v1/push/subscriptions',
        headers: authHeaders(other.session),
      });
      expect(otherList.json().items).toEqual([]);

      const unsub = await app2.inject({
        method: 'POST',
        url: '/v1/push/unsubscribe',
        headers,
        payload: { endpoint: payload.endpoint },
      });
      expect(unsub.statusCode).toBe(204);
      const after = await app2.inject({ method: 'GET', url: '/v1/push/subscriptions', headers: authHeaders(session) });
      expect(after.json().items).toEqual([]);

      // Historia: own audit activity is visible, other users' is not.
      const activity = await app2.inject({ method: 'GET', url: '/v1/users/me/activity', headers: authHeaders(session) });
      const actions = activity.json().items.map((i: { action: string }) => i.action) as string[];
      expect(actions).toContain('push.subscription_upsert');
      const otherActivity = await app2.inject({
        method: 'GET',
        url: '/v1/users/me/activity',
        headers: authHeaders(other.session),
      });
      const otherActions = otherActivity.json().items.map((i: { action: string }) => i.action) as string[];
      expect(otherActions).not.toContain('push.subscription_upsert');
    } finally {
      await app2.close();
    }
  });

  // ================= Stage 8: INTEGRATION READY =================
  describe('Stage 8 integration API', () => {
    async function orgOf(session: string): Promise<string> {
      const orgs = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(session) });
      return orgs.json().items[0].id as string;
    }
    const keyHeaders = (raw: string) => ({ authorization: `Bearer ${raw}` });

    async function createAppWithKey(
      session: string,
      orgId: string,
      scopes: string[],
      keyOpts: Record<string, unknown> = {},
    ): Promise<{ appId: string; keyId: string; rawKey: string; prefix: string }> {
      const headers = await mutHeaders(session, { 'x-organization-id': orgId });
      const appRes = await app.inject({ method: 'POST', url: '/v1/integrations/apps', headers, payload: { name: 'Client App', description: '' } });
      expect(appRes.statusCode).toBe(201);
      const appId = appRes.json().id as string;
      const keyRes = await app.inject({
        method: 'POST',
        url: `/v1/integrations/apps/${appId}/keys`,
        headers,
        payload: { name: 'main key', scopes, ...keyOpts },
      });
      expect(keyRes.statusCode).toBe(201);
      const body = keyRes.json();
      return { appId, keyId: body.id, rawKey: body.key, prefix: body.key_prefix };
    }

    it('key lifecycle: create (secret once) -> use -> scope 403 -> sensitive surfaces fenced -> revoke 401', async () => {
      const owner = await register('int-owner@example.com');
      const orgId = await orgOf(owner.session);
      const { appId, keyId, rawKey, prefix } = await createAppWithKey(owner.session, orgId, ['missions:read', 'agents:read']);

      expect(rawKey.startsWith(`${prefix}.`)).toBe(true);
      const stored = await db.query<{ key_hash: string }>('SELECT key_hash FROM api_keys WHERE id = $1', [keyId]);
      expect(stored.rows[0]!.key_hash).not.toContain(rawKey);
      expect(stored.rows[0]!.key_hash).toMatch(/^[0-9a-f]{64}$/);
      const headers = await mutHeaders(owner.session, { 'x-organization-id': orgId });
      const list = await app.inject({ method: 'GET', url: `/v1/integrations/apps/${appId}/keys`, headers });
      expect(JSON.stringify(list.json())).not.toContain(rawKey.split('.')[1]);

      const missions = await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(rawKey) });
      expect(missions.statusCode).toBe(200);
      expect(missions.json().items).toEqual([]);
      const agents = await app.inject({ method: 'GET', url: '/v1/integration/agents', headers: keyHeaders(rawKey) });
      expect(agents.statusCode).toBe(200);
      expect(agents.json().items.length).toBeGreaterThan(0);

      const usage = await app.inject({ method: 'GET', url: '/v1/integration/usage', headers: keyHeaders(rawKey) });
      expect(usage.statusCode).toBe(403);
      expect(usage.json().error.code).toBe('insufficient_scope');
      expect(usage.json().error.details.required_scope).toBe('usage:read');

      for (const url of ['/v1/users/me', '/v1/integrations/apps', '/v1/organizations', '/v1/budgets', '/v1/usage', '/v1/model-policies', '/v1/approvals']) {
        const fenced = await app.inject({ method: 'GET', url, headers: keyHeaders(rawKey) });
        expect(fenced.statusCode, url).toBe(403);
        expect(fenced.json().error.code, url).toBe('api_key_surface_forbidden');
      }

      const usageRow = await db.query<{ usage_count: string; last_used_at: Date | null }>(
        'SELECT usage_count, last_used_at FROM api_keys WHERE id = $1',
        [keyId],
      );
      expect(Number(usageRow.rows[0]!.usage_count)).toBeGreaterThan(0);
      expect(usageRow.rows[0]!.last_used_at).not.toBeNull();

      const revoke = await app.inject({ method: 'POST', url: `/v1/integrations/keys/${keyId}/revoke`, headers, payload: {} });
      expect(revoke.statusCode).toBe(200);
      const after = await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(rawKey) });
      expect(after.statusCode).toBe(401);
    });

    it('cross-tenant: a key of organization A sees nothing of organization B', async () => {
      const a = await register('int-a@example.com');
      const b = await register('int-b@example.com');
      const orgA = await orgOf(a.session);
      const orgB = await orgOf(b.session);
      const keyA = await createAppWithKey(a.session, orgA, ['missions:read', 'missions:write', 'events:read', 'audit:read']);
      const keyB = await createAppWithKey(b.session, orgB, ['missions:read', 'events:read', 'audit:read']);

      const created = await app.inject({
        method: 'POST',
        url: '/v1/integration/missions',
        headers: { ...keyHeaders(keyA.rawKey), 'idempotency-key': 'cross-tenant-1' },
        payload: { goal: 'Zbadaj rynek karmy dla kotów w Polsce' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().status).toBe('draft');
      const missionId = created.json().id as string;

      const replay = await app.inject({
        method: 'POST',
        url: '/v1/integration/missions',
        headers: { ...keyHeaders(keyA.rawKey), 'idempotency-key': 'cross-tenant-1' },
        payload: { goal: 'Zbadaj rynek karmy dla kotów w Polsce' },
      });
      expect(replay.statusCode).toBe(201);
      expect(replay.json().id).toBe(missionId);
      const count = await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM missions WHERE organization_id = $1', [orgA]);
      expect(Number(count.rows[0]!.n)).toBe(1);

      const listB = await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(keyB.rawKey) });
      expect(listB.json().items).toEqual([]);
      const getB = await app.inject({ method: 'GET', url: `/v1/integration/missions/${missionId}`, headers: keyHeaders(keyB.rawKey) });
      expect(getB.statusCode).toBe(404);
      const auditB = await app.inject({ method: 'GET', url: '/v1/integration/audit', headers: keyHeaders(keyB.rawKey) });
      expect((auditB.json().items as Array<{ action: string }>).map((i) => i.action)).not.toContain('mission.create');
      const auditA = await app.inject({ method: 'GET', url: '/v1/integration/audit', headers: keyHeaders(keyA.rawKey) });
      expect((auditA.json().items as Array<{ action: string }>).map((i) => i.action)).toContain('mission.create');

      const tasks = await app.inject({ method: 'GET', url: `/v1/integration/missions/${missionId}/tasks`, headers: keyHeaders(keyA.rawKey) });
      expect(tasks.statusCode).toBe(200);
      expect(tasks.json().items.length).toBeGreaterThan(0);
      const verification = await app.inject({ method: 'GET', url: `/v1/integration/missions/${missionId}/verification`, headers: keyHeaders(keyA.rawKey) });
      expect(verification.statusCode).toBe(200);
      expect(verification.json().claims).toEqual([]);
    });

    it('per-key rate limit, expiry and disabled app are enforced', async () => {
      const owner = await register('int-limits@example.com');
      const orgId = await orgOf(owner.session);
      const limited = await createAppWithKey(owner.session, orgId, ['missions:read'], { rate_limit_per_minute: 2 });
      expect((await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(limited.rawKey) })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(limited.rawKey) })).statusCode).toBe(200);
      const third = await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(limited.rawKey) });
      expect(third.statusCode).toBe(429);

      const expired = await createAppWithKey(owner.session, orgId, ['missions:read'], { expires_at: new Date(Date.now() - 60_000).toISOString() });
      const expiredRes = await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(expired.rawKey) });
      expect(expiredRes.statusCode).toBe(401);

      const headers = await mutHeaders(owner.session, { 'x-organization-id': orgId });
      const disable = await app.inject({ method: 'POST', url: `/v1/integrations/apps/${limited.appId}/disable`, headers, payload: {} });
      expect(disable.statusCode).toBe(200);
      const disabledRes = await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(limited.rawKey) });
      expect(disabledRes.statusCode).toBe(401);
    });

    it('webhook management: secret shown once, never listed; deliveries endpoint responds', async () => {
      const owner = await register('int-hooks@example.com');
      const orgId = await orgOf(owner.session);
      const { appId } = await createAppWithKey(owner.session, orgId, ['events:read']);
      const headers = await mutHeaders(owner.session, { 'x-organization-id': orgId });
      const created = await app.inject({
        method: 'POST',
        url: `/v1/integrations/apps/${appId}/webhooks`,
        headers,
        payload: { name: 'receiver', url: 'https://example.com/hook', event_types: ['mission.completed'] },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().secret).toMatch(/^whsec_/);
      const webhookId = created.json().id as string;
      const list = await app.inject({ method: 'GET', url: `/v1/integrations/apps/${appId}/webhooks`, headers });
      expect(JSON.stringify(list.json())).not.toContain('whsec_');
      expect(JSON.stringify(list.json())).not.toContain('secret_ciphertext');
      const deliveries = await app.inject({ method: 'GET', url: `/v1/integrations/webhooks/${webhookId}/deliveries`, headers });
      expect(deliveries.statusCode).toBe(200);
      expect(deliveries.json().items).toEqual([]);
      const spec = await app.inject({ method: 'GET', url: '/v1/openapi.json' });
      expect(spec.json().paths['/integration/missions']).toBeDefined();
      expect(spec.json().paths['/integrations/apps/{appId}/keys']).toBeDefined();
    });

    it('malformed and unknown keys are rejected with 401', async () => {
      const bad = await app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders('not-a-key') });
      expect(bad.statusCode).toBe(401);
      const unknown = await app.inject({
        method: 'GET',
        url: '/v1/integration/missions',
        headers: keyHeaders('rdr_00000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
      });
      expect(unknown.statusCode).toBe(401);
    });

    // ---- Post-Stage-8 audit additions ----

    it('audit: cross-tenant isolation holds on EVERY surface (tasks, verification, events, knowledge, watch, search)', async () => {
      const a = await register('intaudit-a@example.com');
      const b = await register('intaudit-b@example.com');
      const orgA = await orgOf(a.session);
      const orgB = await orgOf(b.session);
      const allScopes = [
        'missions:read', 'missions:write', 'events:read', 'audit:read', 'knowledge:read',
        'watch:read', 'watch:write', 'search:read', 'search:write', 'usage:read', 'agents:read',
      ];
      const keyA = await createAppWithKey(a.session, orgA, allScopes);
      const keyB = await createAppWithKey(b.session, orgB, allScopes);

      const created = await app.inject({
        method: 'POST', url: '/v1/integration/missions',
        headers: { ...keyHeaders(keyA.rawKey), 'idempotency-key': 'audit-surfaces-1' },
        payload: { goal: 'Powierzchnie audytu etap 8' },
      });
      expect(created.statusCode).toBe(201);
      const missionId = created.json().id as string;

      // Nested resources of A's mission are invisible to B's key.
      for (const suffix of ['', '/tasks', '/verification']) {
        const res = await app.inject({ method: 'GET', url: `/v1/integration/missions/${missionId}${suffix}`, headers: keyHeaders(keyB.rawKey) });
        expect(res.statusCode, suffix).toBe(404);
      }

      // Events: a fact emitted in A never appears in B's event stream.
      await db.query(
        `INSERT INTO integration_events (organization_id, event_type, entity_type, entity_id, dedupe_key, payload)
         VALUES ($1,'mission.completed','mission',$2,'audit-test:event-1','{}')`,
        [orgA, missionId],
      );
      const eventsB = await app.inject({ method: 'GET', url: '/v1/integration/events', headers: keyHeaders(keyB.rawKey) });
      expect((eventsB.json().items as Array<{ event_type: string }>).map((e) => e.event_type)).not.toContain('mission.completed');
      const eventsA = await app.inject({ method: 'GET', url: '/v1/integration/events', headers: keyHeaders(keyA.rawKey) });
      expect((eventsA.json().items as Array<{ event_type: string }>).map((e) => e.event_type)).toContain('mission.completed');

      // Knowledge: an entity of A is not searchable from B.
      await db.query(`INSERT INTO entities (organization_id, type, name) VALUES ($1,'company','Audytowa Spółka Testowa')`, [orgA]);
      const knowB = await app.inject({ method: 'GET', url: '/v1/integration/knowledge/entities?q=Audytowa', headers: keyHeaders(keyB.rawKey) });
      expect(knowB.json().items).toEqual([]);
      const knowA = await app.inject({ method: 'GET', url: '/v1/integration/knowledge/entities?q=Audytowa', headers: keyHeaders(keyA.rawKey) });
      expect((knowA.json().items as Array<{ name: string }>).map((e) => e.name)).toContain('Audytowa Spółka Testowa');

      // Watch: A's watch never lists for B; B's own list is empty.
      const watch = await app.inject({
        method: 'POST', url: '/v1/integration/watch', headers: keyHeaders(keyA.rawKey),
        payload: { type: 'url', target_ref: 'https://example.com/feed', title: 'audit watch', schedule_minutes: 60 },
      });
      expect(watch.statusCode).toBe(201);
      const watchB = await app.inject({ method: 'GET', url: '/v1/integration/watch', headers: keyHeaders(keyB.rawKey) });
      expect(watchB.json().items).toEqual([]);

      // Search detail: a search executed by A is 404 for B.
      const search = await app.inject({
        method: 'POST', url: '/v1/integration/search', headers: keyHeaders(keyA.rawKey),
        payload: { query: 'audyt powierzchni' },
      });
      expect(search.statusCode).toBe(201);
      const searchB = await app.inject({ method: 'GET', url: `/v1/integration/search/${search.json().id}`, headers: keyHeaders(keyB.rawKey) });
      expect(searchB.statusCode).toBe(404);
    });

    it('audit: watch creation via API key rejects a foreign project_id with 400 (not a 500 FK error)', async () => {
      const a = await register('intaudit-watch@example.com');
      const b = await register('intaudit-watch-b@example.com');
      const orgA = await orgOf(a.session);
      const orgB = await orgOf(b.session);
      const keyA = await createAppWithKey(a.session, orgA, ['watch:write']);
      // A project that exists — but in organization B.
      const headersB = await mutHeaders(b.session, { 'x-organization-id': orgB });
      const projectB = await app.inject({ method: 'POST', url: '/v1/projects', headers: headersB, payload: { name: 'B project' } });
      expect(projectB.statusCode).toBe(201);
      const res = await app.inject({
        method: 'POST', url: '/v1/integration/watch', headers: keyHeaders(keyA.rawKey),
        payload: { type: 'url', target_ref: 'https://example.com/x', title: 'x', schedule_minutes: 60, project_id: projectB.json().id },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    });

    it('audit: concurrent duplicate mission creation replays instead of 500; idempotency is scoped per key', async () => {
      const owner = await register('intaudit-idem@example.com');
      const orgId = await orgOf(owner.session);
      const key1 = await createAppWithKey(owner.session, orgId, ['missions:write']);
      const key2 = await createAppWithKey(owner.session, orgId, ['missions:write']);
      const payload = { goal: 'Idempotencja współbieżna audytu' };
      const [r1, r2] = await Promise.all([
        app.inject({ method: 'POST', url: '/v1/integration/missions', headers: { ...keyHeaders(key1.rawKey), 'idempotency-key': 'audit-race-1' }, payload }),
        app.inject({ method: 'POST', url: '/v1/integration/missions', headers: { ...keyHeaders(key1.rawKey), 'idempotency-key': 'audit-race-1' }, payload }),
      ]);
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);
      expect(r1.json().id).toBe(r2.json().id);
      // A different key (same org, same creator) with the same
      // Idempotency-Key value must NOT replay key1's response.
      const r3 = await app.inject({
        method: 'POST', url: '/v1/integration/missions',
        headers: { ...keyHeaders(key2.rawKey), 'idempotency-key': 'audit-race-1' }, payload,
      });
      expect(r3.statusCode).toBe(201);
      expect(r3.json().id).not.toBe(r1.json().id);
      const count = await db.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM missions WHERE organization_id = $1 AND goal = $2`,
        [orgId, payload.goal],
      );
      expect(Number(count.rows[0]!.n)).toBe(2);
    });

    it('audit: rate limit is exact under parallel load at the boundary', async () => {
      const owner = await register('intaudit-parallel@example.com');
      const orgId = await orgOf(owner.session);
      const limited = await createAppWithKey(owner.session, orgId, ['missions:read'], { rate_limit_per_minute: 3 });
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          app.inject({ method: 'GET', url: '/v1/integration/missions', headers: keyHeaders(limited.rawKey) }),
        ),
      );
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(3);
      expect(results.filter((r) => r.statusCode === 429)).toHaveLength(2);
    });

    it('audit: the API-key fence covers the full sensitive surface inventory', async () => {
      const owner = await register('intaudit-fence@example.com');
      const orgId = await orgOf(owner.session);
      const { rawKey } = await createAppWithKey(owner.session, orgId, ['missions:read']);
      const fencedGet = [
        '/v1/users/me', '/v1/users/me/activity', '/v1/organizations', '/v1/projects',
        '/v1/missions', '/v1/agents', '/v1/engine/metrics', '/v1/approvals', '/v1/budgets',
        '/v1/usage', '/v1/usage/budgets', '/v1/model-policies', '/v1/models', '/v1/model-arena',
        '/v1/learning/proposals', '/v1/learning/failures', '/v1/learning/memories',
        '/v1/security/autonomy', '/v1/security/sessions', '/v1/push/config', '/v1/push/subscriptions',
        '/v1/search', '/v1/searches', '/v1/watch', '/v1/knowledge/entities', '/v1/templates',
        '/v1/alerts', '/v1/providers', '/v1/status/providers',
        '/v1/integrations/apps', '/v1/integrations/audit-chain/verify',
      ];
      for (const url of fencedGet) {
        const res = await app.inject({ method: 'GET', url, headers: keyHeaders(rawKey) });
        expect(res.statusCode, url).toBe(403);
        expect(res.json().error.code, url).toBe('api_key_surface_forbidden');
      }
      const fencedPost = ['/v1/missions', '/v1/approvals/some-id/decide', '/v1/security/kill-switch', '/v1/integrations/apps'];
      for (const url of fencedPost) {
        const res = await app.inject({ method: 'POST', url, headers: keyHeaders(rawKey), payload: {} });
        expect(res.statusCode, url).toBe(403);
        expect(res.json().error.code, url).toBe('api_key_surface_forbidden');
      }
    });
  });

  describe('Post-Stage-8 audit: audit hash chain (migration 0010)', () => {
    async function orgOf(session: string): Promise<string> {
      const orgs = await app.inject({ method: 'GET', url: '/v1/organizations', headers: authHeaders(session) });
      return orgs.json().items[0].id as string;
    }

    it('chain verifies end-to-end: genesis-seeded head, chained entries from API, engine and learning writers', async () => {
      const owner = await register('chain-owner@example.com');
      const orgId = await orgOf(owner.session);
      const headers = await mutHeaders(owner.session, { 'x-organization-id': orgId });
      // One more audited action so this org definitely has chained rows.
      const appRes = await app.inject({ method: 'POST', url: '/v1/integrations/apps', headers, payload: { name: 'Chain App', description: '' } });
      expect(appRes.statusCode).toBe(201);

      const verify = await app.inject({ method: 'GET', url: '/v1/integrations/audit-chain/verify', headers: authHeaders(owner.session, { 'x-organization-id': orgId }) });
      expect(verify.statusCode).toBe(200);
      const v = verify.json();
      expect(v.ok).toBe(true);
      expect(v.head_matches).toBe(true);
      expect(v.broken_at_seq).toBeNull();
      expect(v.unchained_after_chain_start).toBe(0);
      expect(v.chained_entries).toBeGreaterThan(0);
      // Fresh test schema: migrations ran before any audit write, so
      // there is no legacy prefix.
      expect(v.legacy_entries).toBe(0);

      const chained = await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM audit_logs WHERE entry_hash IS NOT NULL');
      expect(Number(chained.rows[0]!.n)).toBe(v.chained_entries);
      const head = await db.query<{ last_hash: string }>('SELECT last_hash FROM audit_chain_head WHERE id = 1');
      const tip = await db.query<{ entry_hash: string }>('SELECT entry_hash FROM audit_logs WHERE entry_hash IS NOT NULL ORDER BY seq DESC LIMIT 1');
      expect(head.rows[0]!.last_hash).toBe(tip.rows[0]!.entry_hash);
    });

    it('tampering with a stored audit row breaks verification at that seq (and restoring heals it)', async () => {
      const owner = await register('chain-tamper@example.com');
      const orgId = await orgOf(owner.session);
      const target = await db.query<{ seq: string; metadata_text: string }>(
        'SELECT seq, metadata::text AS metadata_text FROM audit_logs WHERE entry_hash IS NOT NULL ORDER BY seq DESC LIMIT 1',
      );
      const seq = target.rows[0]!.seq;
      const original = target.rows[0]!.metadata_text;
      await db.query(`UPDATE audit_logs SET metadata = metadata || '{"tampered":true}'::jsonb WHERE seq = $1`, [seq]);
      const verify = await app.inject({ method: 'GET', url: '/v1/integrations/audit-chain/verify', headers: authHeaders(owner.session, { 'x-organization-id': orgId }) });
      expect(verify.statusCode).toBe(200);
      const v = verify.json();
      expect(v.ok).toBe(false);
      expect(v.broken_at_seq).toBe(Number(seq));
      expect(v.reason).toContain('does not recompute');
      // Restore the exact original jsonb so the shared test database is
      // left with a valid chain for the suites that run after this one.
      await db.query('UPDATE audit_logs SET metadata = $2::jsonb WHERE seq = $1', [seq, original]);
      const healed = await app.inject({ method: 'GET', url: '/v1/integrations/audit-chain/verify', headers: authHeaders(owner.session, { 'x-organization-id': orgId }) });
      expect(healed.json().ok).toBe(true);
    });
  });

  describe('health & readiness (Stage 9)', () => {
    it('GET /healthz is dependency-free and reports version + commit', async () => {
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('ok');
      expect(body.version).toBe('0.1.0');
      expect(body.commit).toBe('dev');
    });

    it('GET /readyz is ready when DB answers and migrations are current; queue age is a metric only', async () => {
      await db.query(
        `INSERT INTO jobs (type, payload, status, run_after, created_at)
         VALUES ('health.probe', '{}', 'queued', now() - interval '2 minutes', now() - interval '2 minutes')`,
      );
      const res = await app.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('ready');
      expect(body.checks.database).toBe('ok');
      expect(body.checks.migrations.pending).toEqual([]);
      expect(body.checks.queue.queued).toBeGreaterThanOrEqual(1);
      expect(body.checks.queue.oldest_queued_age_seconds).toBeGreaterThanOrEqual(100);
      // No job payloads or user data leak through readiness.
      expect(JSON.stringify(body)).not.toContain('health.probe');
      await db.query(`DELETE FROM jobs WHERE type = 'health.probe'`);
    });

    it('GET /readyz returns 503 when migrations are pending (fresh, unmigrated database)', async () => {
      const admin = createPool(testDbUrl!.replace(/\/[^/]+$/, '/postgres'));
      await admin.query('DROP DATABASE IF EXISTS radar_health_pending');
      await admin.query('CREATE DATABASE radar_health_pending');
      await admin.end();
      const freshDb = createPool(testDbUrl!.replace(/\/[^/]+$/, '/radar_health_pending'));
      const freshApp = buildApp(freshDb, env, { rateLimit: { authMax: 1000, generalMax: 5000 } });
      await freshApp.ready();
      const res = await freshApp.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.status).toBe('not_ready');
      expect(body.checks.migrations.pending.length).toBe(10);
      expect(body.checks.migrations.pending).toContain('0010_audit_chain.sql');
      await freshApp.close();
      await freshDb.end();
      const admin2 = createPool(testDbUrl!.replace(/\/[^/]+$/, '/postgres'));
      await admin2.query('DROP DATABASE IF EXISTS radar_health_pending');
      await admin2.end();
    });

    it('GET /readyz returns 503 when the database is unreachable', async () => {
      const deadDb = createPool('postgres://radar:radar@localhost:59999/radar_dead');
      const deadApp = buildApp(deadDb, env, { rateLimit: { authMax: 1000, generalMax: 5000 } });
      await deadApp.ready();
      const res = await deadApp.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
      expect(res.json().checks.database).toBe('unavailable');
      // Liveness still answers on the same dead-DB app: it has no dependencies.
      const live = await deadApp.inject({ method: 'GET', url: '/healthz' });
      expect(live.statusCode).toBe(200);
      await deadApp.close();
      await deadDb.end();
    });
  });
});

