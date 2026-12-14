import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createProviders } from '@radar/providers';
import { processOne } from './jobs.js';
import { runWatchCheck } from './watch.js';

/**
 * Stage 5 worker integration tests (real PostgreSQL via TEST_DATABASE_URL):
 *  - WATCH: a local test server whose page content changes -> snapshot,
 *    diff and a deduplicated alert. The transport is a real HTTP server;
 *    the fetch double only rewrites the validated public URL to the local
 *    server (SSRF blocking of 127.0.0.1 itself is covered by the provider
 *    unit tests with the real fetch).
 *  - WATCH registry + mission SEARCH against the LIVE KRS API — skipped
 *    with an explicit reason when the network/endpoint is unreachable,
 *    never failed for that reason.
 */
const testDbUrl = process.env.TEST_DATABASE_URL;
const describeDb = testDbUrl ? describe : describe.skip;

async function krsReachable(): Promise<boolean> {
  try {
    const res = await fetch('https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0000028860?rejestr=P&format=json', {
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

describeDb('Stage 5 intelligence (worker)', () => {
  let db: pg.Pool;
  let server: Server;
  let pageBody = '<html><head><title>Watched</title></head><body><h1>Version one</h1><p>alpha</p></body></html>';
  let orgId: string;
  let userId: string;
  const live = { krs: false };

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: testDbUrl });
    const exists = await db.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'watches'");
    if (exists.rows.length === 0) throw new Error('watches table missing — run API migrations (0006) first');
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(pageBody);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const user = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ('watch@test.local','x','Watch') RETURNING id`,
    );
    userId = user.rows[0]!.id;
    const org = await db.query<{ id: string }>(`INSERT INTO organizations (name) VALUES ('Watch Org') RETURNING id`);
    orgId = org.rows[0]!.id;
    live.krs = await krsReachable();
    if (!live.krs) console.warn('[stage5] KRS API unreachable — live registry/mission tests will be SKIPPED');
  }, 60_000);

  afterAll(async () => {
    server?.close();
    await db.end();
  });

  it('watch on a changing local page: baseline snapshot, then diff -> deduplicated alert', async () => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no port');
    const localBase = `http://127.0.0.1:${address.port}`;
    const providers = createProviders({
      fetchImpl: (async (url: string) => fetch(`${localBase}/page`)) as typeof fetch,
      lookupFn: async () => [{ address: '93.184.216.34' }],
    });
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO watches (organization_id, user_id, type, target_ref, title, schedule_minutes)
       VALUES ($1,$2,'url','https://watch.test/page','Test watch',60) RETURNING id`,
      [orgId, userId],
    );
    const watchId = inserted.rows[0]!.id;

    const first = await runWatchCheck(db, watchId, providers);
    expect(first.status).toBe('baseline');
    const snaps1 = await db.query('SELECT id FROM watch_snapshots WHERE watch_id = $1', [watchId]);
    expect(snaps1.rows.length).toBe(1);
    const alerts0 = await db.query('SELECT id FROM alerts WHERE watch_id = $1', [watchId]);
    expect(alerts0.rows.length).toBe(0);

    pageBody = '<html><head><title>Watched</title></head><body><h1>Version two</h1><p>beta changed</p></body></html>';
    const second = await runWatchCheck(db, watchId, providers);
    expect(second.status).toBe('changed');
    expect(second.alert_id).toBeTruthy();
    const alerts = await db.query<{ diff: { kind: string } }>('SELECT diff FROM alerts WHERE watch_id = $1', [watchId]);
    expect(alerts.rows.length).toBe(1);
    expect(alerts.rows[0]!.diff.kind).toBe('text');

    // Same content again: no change, no new alert (dedupe by hash pair).
    const third = await runWatchCheck(db, watchId, providers);
    expect(third.status).toBe('unchanged');
    const alertsAfter = await db.query('SELECT id FROM alerts WHERE watch_id = $1', [watchId]);
    expect(alertsAfter.rows.length).toBe(1);
    const snaps = await db.query('SELECT id FROM watch_snapshots WHERE watch_id = $1', [watchId]);
    expect(snaps.rows.length).toBe(3);
  });

  it('watch registry on the real KRS record (creation + first fetch only)', async (ctx) => {
    if (!live.krs) return ctx.skip('KRS API unreachable from this environment');
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO watches (organization_id, user_id, type, target_ref, title, schedule_minutes)
       VALUES ($1,$2,'registry_nip','krs:0000028860','ORLEN KRS watch',1440) RETURNING id`,
      [orgId, userId],
    );
    const result = await runWatchCheck(db, inserted.rows[0]!.id);
    expect(result.status).toBe('baseline');
    const snap = await db.query<{ summary: string }>(
      'SELECT summary FROM watch_snapshots WHERE watch_id = $1',
      [inserted.rows[0]!.id],
    );
    expect(String(snap.rows[0]!.summary)).toContain('ORLEN');
  }, 60_000);

  it('mission with a SEARCH step executes against live KRS and the report carries claims with citations', async (ctx) => {
    if (!live.krs) return ctx.skip('KRS API unreachable from this environment');
    const plan = {
      version: 1,
      intent: 'company_research',
      intent_agent: 'BUSINESS',
      matched_keywords: ['KRS'],
      provenance: 'rule_based',
      strategy_version: 1,
      plan_approved: true,
      cost_estimate: { amount: '0.00', currency: 'USD' },
      steps: [],
    };
    const mission = await db.query<{ id: string }>(
      `INSERT INTO missions (organization_id, user_id, goal, status, plan)
       VALUES ($1,$2,'ORLEN S.A. KRS 0000028860','running',$3) RETURNING id`,
      [orgId, userId, JSON.stringify(plan)],
    );
    const missionId = mission.rows[0]!.id;
    const steps: [string, string, number][] = [
      ['SEARCH', 'provider', 0],
      ['VERIFY', 'local', 1],
      ['CRITIC', 'local', 2],
      ['REPORT', 'local', 3],
    ];
    for (const [agent, kind, order] of steps) {
      await db.query(
        `INSERT INTO tasks (mission_id, organization_id, agent_id, status, step_key, step_order, input)
         VALUES ($1,$2,$3,'queued',$4,$5,$6)`,
        [missionId, orgId, agent, `s${order}`, order, JSON.stringify({ kind, key: `s${order}`, title: agent, requires_approval: false })],
      );
    }
    await db.query(`INSERT INTO jobs (type, payload, organization_id, mission_id) VALUES ('mission.run', $1, $2, $3)`, [
      JSON.stringify({ mission_id: missionId }),
      orgId,
      missionId,
    ]);
    // The queue is shared with other suites: process jobs until THIS
    // mission reaches a terminal state (other jobs are harmless no-ops
    // or their own missions).
    let after: { rows: { status: string; report: { outcome: string; claims: { statement: string; citations: unknown[] }[] } | null }[] } = { rows: [] };
    for (let i = 0; i < 30; i++) {
      await processOne(db);
      after = await db.query(
        'SELECT status, report FROM missions WHERE id = $1',
        [missionId],
      );
      if (['completed', 'failed'].includes(after.rows[0]!.status)) break;
    }
    expect(after.rows[0]!.status).toBe('completed');
    const claims = after.rows[0]!.report?.claims ?? [];
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.some((c) => c.citations.length > 0)).toBe(true);
    expect(claims.some((c) => c.statement.includes('ORLEN'))).toBe(true);
    // Claims are also persisted with citations (provenance in the graph).
    const persisted = await db.query(
      `SELECT COUNT(*) AS c FROM claims cl JOIN citations ci ON ci.claim_id = cl.id WHERE cl.mission_id = $1`,
      [missionId],
    );
    expect(Number(persisted.rows[0]!.c)).toBeGreaterThan(0);
    // Knowledge graph: the ORLEN entity exists with registry identifiers.
    const entity = await db.query<{ identifiers: { krs?: string } }>(
      `SELECT identifiers FROM entities WHERE organization_id = $1 AND type = 'company' AND identifiers->>'krs' = '0000028860'`,
      [orgId],
    );
    expect(entity.rows.length).toBeGreaterThan(0);
  }, 120_000);
});
