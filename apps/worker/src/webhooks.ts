import { createHmac } from 'node:crypto';
import { decryptSecret } from '@radar/domain';
import { assertPublicUrl } from '@radar/providers';
import type pg from 'pg';

type Db = pg.Pool;
type SqlClient = pg.PoolClient;

/**
 * Stage 8 outbound webhooks.
 *
 * Emission is idempotent: integration_events has a UNIQUE dedupe key per
 * organization, and each (webhook, event) pair yields at most one
 * webhook_deliveries row — fan-out runs in the same transaction as the
 * event insert, and a deduped event inserts nothing, so re-emitting the
 * same fact can never create a second delivery.
 *
 * Delivery goes through the existing PG job queue ('webhook.deliver'),
 * whose attempts/backoff/dead-letter semantics drive the retry policy:
 * a failed attempt marks the delivery 'failed' and throws, so the queue
 * reschedules it; when the job exhausts its attempts the delivery is
 * marked 'dead'. Delivery targets are SSRF-validated exactly like the
 * Stage 5 web-fetch (public IPs only, resolved before the request) and
 * redirects are never followed.
 */

export type IntegrationEventType = 'mission.completed' | 'mission.failed' | 'approval.required' | 'watch.alert';

export async function emitIntegrationEvent(
  db: Db,
  input: {
    organizationId: string;
    eventType: IntegrationEventType;
    entityType: string;
    entityId: string;
    dedupeKey: string;
    payload: Record<string, unknown>;
  },
): Promise<string | null> {
  const client: SqlClient = await db.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO integration_events (organization_id, event_type, entity_type, entity_id, dedupe_key, payload)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (organization_id, dedupe_key) DO NOTHING
       RETURNING id`,
      [input.organizationId, input.eventType, input.entityType, input.entityId, input.dedupeKey, JSON.stringify(input.payload)],
    );
    const eventId = inserted.rows[0]?.id;
    if (!eventId) {
      await client.query('COMMIT');
      return null; // already emitted — no second fan-out, no second delivery
    }
    const webhooks = await client.query<{ id: string }>(
      `SELECT w.id FROM webhooks w
         JOIN integration_apps a ON a.id = w.app_id AND a.organization_id = w.organization_id
        WHERE w.organization_id = $1 AND w.status = 'active' AND a.status = 'active'
          AND $2 = ANY (w.event_types)`,
      [input.organizationId, input.eventType],
    );
    for (const webhook of webhooks.rows) {
      const delivery = await client.query<{ id: string }>(
        `INSERT INTO webhook_deliveries (organization_id, webhook_id, event_id)
         VALUES ($1,$2,$3) ON CONFLICT (webhook_id, event_id) DO NOTHING RETURNING id`,
        [input.organizationId, webhook.id, eventId],
      );
      const deliveryId = delivery.rows[0]?.id;
      if (deliveryId) {
        await client.query(
          `INSERT INTO jobs (type, payload, organization_id, idempotency_key, max_attempts)
           VALUES ('webhook.deliver', $1, $2, $3, 5) ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            JSON.stringify({ delivery_id: deliveryId, webhook_id: webhook.id, event_id: eventId }),
            input.organizationId,
            `webhook-deliver:${deliveryId}`,
          ],
        );
      }
    }
    await client.query('COMMIT');
    return eventId;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * After a mission.run job finishes, publish the terminal integration
 * events. Dedupe keys include the mission's finished_at, so a replayed
 * run that reaches the same terminal state does not re-emit, while a
 * genuinely new terminal transition (e.g. resumed then completed) does.
 */
export async function emitMissionIntegrationEvents(db: Db, organizationId: string, missionId: string): Promise<void> {
  const mission = await db.query<{ status: string; finished_at: Date | null }>(
    'SELECT status, finished_at FROM missions WHERE organization_id = $1 AND id = $2',
    [organizationId, missionId],
  );
  const row = mission.rows[0];
  if (!row) return;
  const finishedAt = row.finished_at ? row.finished_at.toISOString() : 'running';
  if (row.status === 'completed' || row.status === 'failed' || row.status === 'blocked') {
    await emitIntegrationEvent(db, {
      organizationId,
      eventType: row.status === 'completed' ? 'mission.completed' : 'mission.failed',
      entityType: 'mission',
      entityId: missionId,
      dedupeKey: `mission:${missionId}:${row.status}:${finishedAt}`,
      payload: { mission_id: missionId, status: row.status },
    });
  }
  const approvals = await db.query<{ id: string }>(
    `SELECT a.id FROM approvals a JOIN tasks t ON t.id = a.task_id
      WHERE a.organization_id = $1 AND t.mission_id = $2 AND a.status = 'pending'`,
    [organizationId, missionId],
  );
  for (const approval of approvals.rows) {
    await emitIntegrationEvent(db, {
      organizationId,
      eventType: 'approval.required',
      entityType: 'approval',
      entityId: approval.id,
      dedupeKey: `approval:${approval.id}:required`,
      payload: { mission_id: missionId, approval_id: approval.id },
    });
  }
}

export interface DeliverOptions {
  /** TEST-ONLY injection: allow private/loopback targets. Never set from env or config. */
  allowPrivateUrls?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export async function deliverWebhook(
  db: Db,
  input: { deliveryId: string; webhookId: string; attempts: number; maxAttempts: number },
  opts: DeliverOptions = {},
): Promise<void> {
  const rows = await db.query<{
    url: string;
    secret_ciphertext: string;
    event_type: string;
    event_id: string;
    payload: Record<string, unknown>;
    created_at: Date;
    webhook_status: string;
  }>(
    `SELECT w.url, w.secret_ciphertext, w.status AS webhook_status,
            e.event_type, e.id AS event_id, e.payload, e.created_at
       FROM webhook_deliveries d
       JOIN webhooks w ON w.id = d.webhook_id
       JOIN integration_events e ON e.id = d.event_id
      WHERE d.id = $1 AND d.webhook_id = $2`,
    [input.deliveryId, input.webhookId],
  );
  const row = rows.rows[0];
  if (!row) throw new Error('Webhook delivery not found');
  if (row.webhook_status !== 'active') {
    await db.query(`UPDATE webhook_deliveries SET status = 'dead', last_error = 'webhook not active' WHERE id = $1`, [input.deliveryId]);
    return;
  }
  const fail = async (message: string, statusCode: number | null): Promise<void> => {
    const exhausted = input.attempts >= input.maxAttempts;
    await db.query(
      `UPDATE webhook_deliveries SET status = $2, attempts = attempts + 1, last_status_code = $3, last_error = $4 WHERE id = $1`,
      [input.deliveryId, exhausted ? 'dead' : 'failed', statusCode, message.slice(0, 500)],
    );
    if (!exhausted) throw new Error(`Webhook delivery failed: ${message}`);
  };
  const encryptionKey = process.env.ENCRYPTION_KEY_HEX;
  if (!encryptionKey) {
    await fail('ENCRYPTION_KEY_HEX is not configured in the worker; webhook secrets cannot be decrypted', null);
    return;
  }
  let secret: string;
  try {
    secret = decryptSecret(row.secret_ciphertext, encryptionKey);
  } catch {
    await fail('Webhook signing secret could not be decrypted', null);
    return;
  }

  const body = JSON.stringify({
    id: row.event_id,
    type: row.event_type,
    created_at: row.created_at.toISOString(),
    data: row.payload,
  });
  const timestamp = Math.floor((opts.now?.() ?? Date.now()) / 1000).toString();
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

  let statusCode: number | null = null;
  try {
    if (!opts.allowPrivateUrls) await assertPublicUrl(row.url);
    const response = await (opts.fetchImpl ?? fetch)(row.url, {
      method: 'POST',
      redirect: 'manual', // webhooks never follow redirects
      signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'RADAR-Webhooks/1.0',
        'x-radar-event': row.event_type,
        'x-radar-delivery': input.deliveryId,
        'x-radar-timestamp': timestamp,
        'x-radar-signature': `sha256=${signature}`,
      },
      body,
    });
    statusCode = response.status;
    if (response.status < 200 || response.status >= 300) {
      await fail(`Receiver responded HTTP ${response.status}`, statusCode);
      return;
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Webhook delivery failed')) throw error;
    await fail(error instanceof Error ? error.message : 'Delivery request failed', statusCode);
    return;
  }
  await db.query(
    `UPDATE webhook_deliveries
        SET status = 'delivered', attempts = attempts + 1, last_status_code = $2, last_error = NULL, delivered_at = now()
      WHERE id = $1`,
    [input.deliveryId, statusCode],
  );
}
