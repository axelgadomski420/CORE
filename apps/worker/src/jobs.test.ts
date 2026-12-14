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
