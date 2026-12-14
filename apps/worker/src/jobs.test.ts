import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { claimJob, processOne, recoverExpiredLeases } from './jobs.js';

/** Worker integration tests against real PostgreSQL (TEST_DATABASE_URL). */
const testDbUrl = process.env.TEST_DATABASE_URL;
const describeDb = testDbUrl ? describe : describe.skip;

describeDb('worker job queue (real PostgreSQL)', () => {
  let db: pg.Pool;

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: testDbUrl });
    // Schema is created by the API migration test harness (e2e) or by
    // running the API migrations first; here we only require the jobs table.
    const exists = await db.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'jobs'");
    if (exists.rows.length === 0) throw new Error('jobs table missing — run API migrations against TEST_DATABASE_URL first');
    await db.query("DELETE FROM jobs WHERE type IN ('system.ping','unknown.type')");
  });

  afterAll(async () => {
    await db.end();
  });

  it('claims a queued job once (SKIP LOCKED semantics) and processes it', async () => {
    await db.query(`INSERT INTO jobs (type, payload) VALUES ('system.ping', '{}')`);
    const worked = await processOne(db);
    expect(worked).toBe(true);
    const rows = await db.query<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM jobs WHERE type = 'system.ping' ORDER BY created_at DESC LIMIT 1",
    );
    expect(rows.rows[0]!.status).toBe('succeeded');
    expect(rows.rows[0]!.attempts).toBe(1);
  });

  it('unknown job type exhausts to dead-letter after max attempts', async () => {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO jobs (type, payload, max_attempts) VALUES ('unknown.type', '{}', 1) RETURNING id`,
    );
    await processOne(db);
    const rows = await db.query<{ status: string; last_error: string }>('SELECT status, last_error FROM jobs WHERE id = $1', [
      inserted.rows[0]!.id,
    ]);
    expect(rows.rows[0]!.status).toBe('dead');
    expect(rows.rows[0]!.last_error).toContain('unknown_job_type');
  });

  it('claimJob returns null when the queue is empty', async () => {
    await db.query("DELETE FROM jobs WHERE status = 'queued'");
    expect(await claimJob(db)).toBeNull();
  });

  it('mission.run executes a planned mission end-to-end: local steps succeed, provider steps blocked, report stored', async () => {
    await db.query("DELETE FROM jobs WHERE status = 'queued'");
    const user = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ('worker-mission@test.local','x','Worker') RETURNING id`,
    );
    const org = await db.query<{ id: string }>(`INSERT INTO organizations (name) VALUES ('Worker Org') RETURNING id`);
    const plan = {
      version: 1,
      intent: 'company_research',
      intent_agent: 'BUSINESS',
      matched_keywords: ['firm'],
      provenance: 'rule_based',
      strategy_version: 1,
      plan_approved: true,
      cost_estimate: { amount: '0.00', currency: 'USD' },
      steps: [],
    };
    const mission = await db.query<{ id: string }>(
      `INSERT INTO missions (organization_id, user_id, goal, status, plan)
       VALUES ($1,$2,'Misja workera','running',$3) RETURNING id`,
      [org.rows[0]!.id, user.rows[0]!.id, JSON.stringify(plan)],
    );
    const missionId = mission.rows[0]!.id;
    const steps: [string, string, number][] = [
      ['PLANNER', 'local', 0],
      ['SEARCH', 'provider', 1],
      ['MEMORY', 'local', 2],
    ];
    for (const [agent, kind, order] of steps) {
      await db.query(
        `INSERT INTO tasks (mission_id, organization_id, agent_id, status, step_key, step_order, input)
         VALUES ($1,$2,$3,'queued',$4,$5,$6)`,
        [missionId, org.rows[0]!.id, agent, `step-${order}`, order, JSON.stringify({ kind, key: `step-${order}`, title: agent, requires_approval: false })],
      );
    }
    await db.query(`INSERT INTO jobs (type, payload, organization_id, mission_id) VALUES ('mission.run', $1, $2, $3)`, [
      JSON.stringify({ mission_id: missionId }),
      org.rows[0]!.id,
      missionId,
    ]);
    const worked = await processOne(db);
    expect(worked).toBe(true);
    const after = await db.query<{ status: string; report: { outcome: string } | null }>(
      'SELECT status, report FROM missions WHERE id = $1',
      [missionId],
    );
    expect(after.rows[0]!.status).toBe('completed');
    expect(after.rows[0]!.report?.outcome).toBe('partial');
    const tasks = await db.query<{ agent_id: string; status: string; blocked_reason: string | null }>(
      'SELECT agent_id, status, blocked_reason FROM tasks WHERE mission_id = $1 ORDER BY step_order',
      [missionId],
    );
    expect(tasks.rows.find((t) => t.agent_id === 'SEARCH')?.status).toBe('blocked');
    expect(tasks.rows.find((t) => t.agent_id === 'SEARCH')?.blocked_reason).toBe('no_provider');
    expect(tasks.rows.find((t) => t.agent_id === 'PLANNER')?.status).toBe('succeeded');
    const runs = await db.query('SELECT COUNT(*) AS c FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE t.mission_id = $1', [missionId]);
    expect(Number(runs.rows[0]!.c)).toBe(3);
  });

  it('recovers expired leases (requeue or dead)', async () => {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO jobs (type, payload, status, attempts, max_attempts, lease_expires_at)
       VALUES ('system.ping', '{}', 'running', 1, 3, now() - interval '1 minute') RETURNING id`,
    );
    const recovered = await recoverExpiredLeases(db);
    expect(recovered).toBeGreaterThanOrEqual(1);
    const rows = await db.query<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [inserted.rows[0]!.id]);
    expect(rows.rows[0]!.status).toBe('queued');
    await db.query('DELETE FROM jobs WHERE id = $1', [inserted.rows[0]!.id]);
  });
});
