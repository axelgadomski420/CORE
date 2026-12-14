import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { encryptSecret } from '@radar/domain';
import { deliverWebhook, emitIntegrationEvent } from './webhooks.js';

/**
 * Stage 8 webhook tests against real PostgreSQL (TEST_DATABASE_URL) and a
 * real local HTTP receiver. The local receiver is reachable only through
 * the explicit test-only `allowPrivateUrls` injection — a separate test
 * proves the default path refuses private targets (SSRF guard).
 */
const testDbUrl = process.env.TEST_DATABASE_URL;
const describeDb = testDbUrl ? describe : describe.skip;

const TEST_KEY = 'b'.repeat(64); // test fixture only, never a real secret
const WEBHOOK_SECRET = 'whsec_test_fixture_secret';

interface Received {
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

describeDb('Stage 8 webhooks (real PostgreSQL + local HTTP receiver)', () => {
  let db: pg.Pool;
  let server: Server;
  let receiverUrl: string;
  let received: Received[] = [];
  let receiverStatus = 200;
  let orgId: string;
  let webhookId: string;

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY_HEX = TEST_KEY;
    db = new pg.Pool({ connectionString: testDbUrl });
    const exists = await db.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'webhooks'");
    if (exists.rows.length === 0) throw new Error('webhooks table missing — run API migrations against TEST_DATABASE_URL first');

    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.statusCode = receiverStatus;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no receiver address');
    receiverUrl = `http://127.0.0.1:${address.port}/hook`;

    const user = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ('hook-owner@example.com', 'x', 'Hook Owner') RETURNING id`,
    );
    const org = await db.query<{ id: string }>(
      `INSERT INTO organizations (name, type) VALUES ('Hook Org', 'personal') RETURNING id`,
    );
    orgId = org.rows[0]!.id;
    const appRow = await db.query<{ id: string }>(
      `INSERT INTO integration_apps (organization_id, name, created_by) VALUES ($1, 'Hook App', $2) RETURNING id`,
      [orgId, user.rows[0]!.id],
    );
    const hook = await db.query<{ id: string }>(
      `INSERT INTO webhooks (organization_id, app_id, name, url, event_types, secret_ciphertext, created_by)
       VALUES ($1, $2, 'receiver', $3, ARRAY['mission.completed'], $4, $5) RETURNING id`,
      [orgId, appRow.rows[0]!.id, receiverUrl, encryptSecret(WEBHOOK_SECRET, TEST_KEY), user.rows[0]!.id],
    );
    webhookId = hook.rows[0]!.id;
  });

  afterAll(async () => {
    // Clean up everything this suite created — including the queued
    // 'webhook.deliver' jobs (org delete cascades to apps, keys, events,
    // webhooks, deliveries and jobs). Leaving queued jobs behind would
    // poison the other worker suites that share this queue.
    await db.query('DELETE FROM organizations WHERE id = $1', [orgId]);
    await db.query("DELETE FROM users WHERE email = 'hook-owner@example.com'");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.end();
    delete process.env.ENCRYPTION_KEY_HEX;
  });

  async function emitOnce(dedupeKey: string): Promise<string> {
    const eventId = await emitIntegrationEvent(db, {
      organizationId: orgId,
      eventType: 'mission.completed',
      entityType: 'mission',
      entityId: '00000000-0000-0000-0000-0000000000aa',
      dedupeKey,
      payload: { mission_id: 'm-1', status: 'completed' },
    });
    expect(eventId).not.toBeNull();
    return eventId!;
  }

  async function deliveryOf(eventId: string): Promise<{ id: string; status: string; attempts: number }> {
    const rows = await db.query<{ id: string; status: string; attempts: number }>(
      'SELECT id, status, attempts FROM webhook_deliveries WHERE webhook_id = $1 AND event_id = $2',
      [webhookId, eventId],
    );
    expect(rows.rows).toHaveLength(1);
    return rows.rows[0]!;
  }

  it('emits exactly one delivery per subscription per event, even when emitted twice', async () => {
    const eventId = await emitOnce('test:mission-1:completed');
    const again = await emitIntegrationEvent(db, {
      organizationId: orgId,
      eventType: 'mission.completed',
      entityType: 'mission',
      entityId: '00000000-0000-0000-0000-0000000000aa',
      dedupeKey: 'test:mission-1:completed',
      payload: { mission_id: 'm-1', status: 'completed' },
    });
    expect(again).toBeNull();
    const deliveries = await db.query('SELECT id FROM webhook_deliveries WHERE event_id = $1', [eventId]);
    expect(deliveries.rows).toHaveLength(1);
    const jobs = await db.query("SELECT id FROM jobs WHERE type = 'webhook.deliver' AND payload->>'event_id' = $1", [eventId]);
    expect(jobs.rows).toHaveLength(1);
  });

  it('delivers with a verifiable HMAC-SHA256 signature', async () => {
    received = [];
    receiverStatus = 200;
    const eventId = await emitOnce('test:mission-2:completed');
    const delivery = await deliveryOf(eventId);
    await deliverWebhook(db, { deliveryId: delivery.id, webhookId, attempts: 1, maxAttempts: 5 }, { allowPrivateUrls: true });
    expect(received).toHaveLength(1);
    const { headers, body } = received[0]!;
    const timestamp = headers['x-radar-timestamp'] as string;
    const signature = headers['x-radar-signature'] as string;
    const expected = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex')}`;
    expect(signature).toBe(expected);
    expect(headers['x-radar-delivery']).toBe(delivery.id);
    expect(headers['x-radar-event']).toBe('mission.completed');
    const after = await deliveryOf(eventId);
    expect(after.status).toBe('delivered');
    expect(after.attempts).toBe(1);
  });

  it('a 500 response marks the delivery failed and throws for queue retry', async () => {
    received = [];
    receiverStatus = 500;
    const eventId = await emitOnce('test:mission-3:completed');
    const delivery = await deliveryOf(eventId);
    await expect(
      deliverWebhook(db, { deliveryId: delivery.id, webhookId, attempts: 1, maxAttempts: 5 }, { allowPrivateUrls: true }),
    ).rejects.toThrow(/HTTP 500/);
    const after = await deliveryOf(eventId);
    expect(after.status).toBe('failed');
    expect(after.attempts).toBe(1);
  });

  it('the final failed attempt dead-letters the delivery without throwing', async () => {
    receiverStatus = 500;
    const eventId = await emitOnce('test:mission-4:completed');
    const delivery = await deliveryOf(eventId);
    await expect(
      deliverWebhook(db, { deliveryId: delivery.id, webhookId, attempts: 5, maxAttempts: 5 }, { allowPrivateUrls: true }),
    ).resolves.toBeUndefined();
    const after = await deliveryOf(eventId);
    expect(after.status).toBe('dead');
  });

  it('default path refuses private/loopback targets (SSRF guard)', async () => {
    const eventId = await emitOnce('test:mission-5:completed');
    const delivery = await deliveryOf(eventId);
    await expect(
      deliverWebhook(db, { deliveryId: delivery.id, webhookId, attempts: 1, maxAttempts: 5 }),
    ).rejects.toThrow();
    const after = await deliveryOf(eventId);
    expect(after.status).toBe('failed');
  });
});
