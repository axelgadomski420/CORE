import { execSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { Agent, createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import * as webpush from 'web-push';
import {
  buildPushPayload,
  loadPushConfig,
  notifyWatchAlert,
  sendPushToUser,
  type PushConfig,
  type PushSender,
} from './push.js';

/**
 * Web Push integration tests (Stage 7) against real PostgreSQL and a LOCAL
 * fake push service. The fake service receives the real protocol request
 * from the `web-push` library: the payload must arrive ENCRYPTED
 * (aes128gcm) — the plaintext event text must not appear on the wire.
 * Skipped (not faked) when TEST_DATABASE_URL is not configured.
 */
const testDbUrl = process.env.TEST_DATABASE_URL;
const describeDb = testDbUrl ? describe : describe.skip;

describeDb('worker web push (real PostgreSQL + fake push service)', () => {
  let db: pg.Pool;
  let server: Server;
  let endpoint: string;
  let userId: string;
  let config: PushConfig;
  let responseStatus = 201;
  const received: { headers: Record<string, string | string[] | undefined>; body: Buffer }[] = [];

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: testDbUrl });
    const exists = await db.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'push_subscriptions'");
    if (exists.rows.length === 0) throw new Error('push_subscriptions missing — run API migrations first');

    // web-push speaks HTTPS only, so the fake push service is a local
    // HTTPS server with a self-signed cert; the test sender below uses
    // the real web-push library (real VAPID + aes128gcm encryption) with
    // an agent that trusts this local cert — the only relaxation.
    const certDir = mkdtempSync(join(tmpdir(), 'radar-push-test-'));
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout ${join(certDir, 'key.pem')} -out ${join(certDir, 'cert.pem')} -days 1 -nodes -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1`,
      { stdio: 'ignore' },
    );
    server = createServer({ key: readFileSync(join(certDir, 'key.pem')), cert: readFileSync(join(certDir, 'cert.pem')) }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks) });
        res.statusCode = responseStatus;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    endpoint = `https://127.0.0.1:${port}/push/test-device`;

    const vapid = webpush.generateVAPIDKeys();
    config = { publicKey: vapid.publicKey, privateKey: vapid.privateKey, subject: 'mailto:radar-test@localhost' };

    const user = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1, 'x', 'Push Test') RETURNING id`,
      [`push-test-${Date.now()}@example.test`],
    );
    userId = user.rows[0]!.id;

    // A standards-shaped subscription: uncompressed P-256 point + auth secret.
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const p256dh = ecdh.getPublicKey().toString('base64url');
    const auth = randomBytes(16).toString('base64url');
    await db.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh_key, auth_key, user_agent)
       VALUES ($1, $2, $3, $4, 'vitest')`,
      [userId, endpoint, p256dh, auth],
    );
  });

  afterAll(async () => {
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
    await db.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('payload builder contains only generic text (no confidential data)', () => {
    const payload = JSON.parse(buildPushPayload('mission_completed')) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['body', 'title', 'type', 'url']);
    expect(payload.type).toBe('mission_completed');
  });

  it('unconfigured config sends nothing and reports honestly', async () => {
    expect(loadPushConfig({} as NodeJS.ProcessEnv)).toBeNull();
    const result = await sendPushToUser(db, null, userId, 'watch_alert');
    expect(result.status).toBe('unconfigured');
    expect(received.length).toBe(0);
  });

  const testSender: PushSender = async (cfg, sub, payload) => {
    webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } },
      payload,
      { TTL: 60, agent: new Agent({ rejectUnauthorized: false }) },
    );
  };

  it('delivers an ENCRYPTED payload to the push service (no plaintext on the wire)', async () => {
    responseStatus = 201;
    const result = await sendPushToUser(db, config, userId, 'watch_alert', testSender);
    expect(result).toMatchObject({ status: 'done', sent: 1, removed: 0 });
    expect(received.length).toBe(1);
    const wire = received[0]!;
    expect(String(wire.headers['content-encoding'])).toBe('aes128gcm');
    expect(String(wire.headers['authorization'])).toContain('vapid');
    expect(wire.body.length).toBeGreaterThan(40);
    // The generic body text must NOT be readable on the wire (encryption).
    expect(wire.body.toString('utf8')).not.toContain('monitored source changed');
    expect(wire.body.toString('utf8')).not.toContain('RADAR WATCH');
  });

  it('410 from the push service removes the subscription', async () => {
    responseStatus = 410;
    const result = await sendPushToUser(db, config, userId, 'mission_failed', testSender);
    expect(result).toMatchObject({ status: 'done', sent: 0, removed: 1 });
    const rows = await db.query('SELECT 1 FROM push_subscriptions WHERE user_id = $1', [userId]);
    expect(rows.rows.length).toBe(0);
    const again = await sendPushToUser(db, config, userId, 'mission_failed', testSender);
    expect(again.status).toBe('no_subscriptions');
  });

  it('watch alert notify claims the marker once (no duplicate pushes)', async () => {
    // No subscriptions remain after the 410 cleanup, so this verifies the
    // claim semantics: the first call claims, the second is a no-op.
    const org = await db.query<{ id: string }>(
      `INSERT INTO organizations (name, type) VALUES ('Push Org', 'personal') RETURNING id`,
    );
    const watch = await db.query<{ id: string }>(
      `INSERT INTO watches (organization_id, user_id, type, target_ref, title)
       VALUES ($1, $2, 'url', 'https://example.com', 't') RETURNING id`,
      [org.rows[0]!.id, userId],
    );
    const alert = await db.query<{ id: string }>(
      `INSERT INTO alerts (watch_id, organization_id, dedupe_key) VALUES ($1, $2, 'k1') RETURNING id`,
      [watch.rows[0]!.id, org.rows[0]!.id],
    );
    const first = await notifyWatchAlert(db, config, alert.rows[0]!.id);
    expect(first).not.toBeNull();
    const second = await notifyWatchAlert(db, config, alert.rows[0]!.id);
    expect(second).toBeNull();
    await db.query('DELETE FROM organizations WHERE id = $1', [org.rows[0]!.id]);
  });
});
