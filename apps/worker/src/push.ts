import type pg from 'pg';
import * as webpush from 'web-push';

/**
 * Web Push delivery (Stage 7). Protocol: W3C Web Push with VAPID
 * (RFC 8292) and aes128gcm payload encryption (RFC 8291) via the standard
 * `web-push` library.
 *
 * Payload policy (SECURITY.md): pushes carry ONLY a generic title/body and
 * an event type — never mission goals, watch targets, report content or any
 * other confidential data. Details require opening the app (authenticated).
 *
 * Configuration: VAPID keys come from the worker env only. Without them the
 * notifiers are a no-op returning `unconfigured` — never an error, never a
 * fake success.
 */
export interface PushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export function loadPushConfig(env: NodeJS.ProcessEnv = process.env): PushConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY;
  const privateKey = env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: env.VAPID_SUBJECT ?? 'mailto:radar@localhost' };
}

export type PushEventType = 'watch_alert' | 'mission_completed' | 'mission_failed' | 'approval_required';

const EVENT_TEXT: Record<PushEventType, { title: string; body: string }> = {
  watch_alert: { title: 'RADAR WATCH', body: 'A monitored source changed. Open RADAR for details.' },
  mission_completed: { title: 'RADAR NEXUS', body: 'A mission has completed. Open RADAR for the report.' },
  mission_failed: { title: 'RADAR NEXUS', body: 'A mission has failed. Open RADAR for details.' },
  approval_required: { title: 'RADAR NEXUS', body: 'An approval is waiting for your decision in RADAR.' },
};

/** Minimal payload: generic text + event type only (no confidential data). */
export function buildPushPayload(type: PushEventType): string {
  const text = EVENT_TEXT[type];
  return JSON.stringify({ title: text.title, body: text.body, type, url: '/' });
}

export interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh_key: string;
  auth_key: string;
}

export type PushSender = (
  config: PushConfig,
  subscription: PushSubscriptionRow,
  payload: string,
) => Promise<void>;

/** Default sender: real Web Push via the web-push library (encrypted). */
export const webPushSender: PushSender = async (config, subscription, payload) => {
  webpush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
  await webpush.sendNotification(
    { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh_key, auth: subscription.auth_key } },
    payload,
    { TTL: 3600 },
  );
};

export interface PushDeliveryResult {
  status: 'unconfigured' | 'sent' | 'no_subscriptions' | 'done';
  sent: number;
  removed: number;
  failed: number;
}

function errorStatusCode(e: unknown): number | null {
  if (typeof e === 'object' && e !== null && 'statusCode' in e) {
    const code = (e as { statusCode?: unknown }).statusCode;
    return typeof code === 'number' ? code : null;
  }
  return null;
}

/**
 * Send one generic event to all of a user's subscriptions. Subscriptions
 * the push service reports as gone (404/410) are deleted; other failures
 * are counted, never retried inline (the event markers prevent re-sends).
 */
export async function sendPushToUser(
  db: pg.Pool,
  config: PushConfig | null,
  userId: string,
  type: PushEventType,
  sender: PushSender = webPushSender,
): Promise<PushDeliveryResult> {
  if (!config) return { status: 'unconfigured', sent: 0, removed: 0, failed: 0 };
  const rows = await db.query<PushSubscriptionRow>(
    'SELECT id, endpoint, p256dh_key, auth_key FROM push_subscriptions WHERE user_id = $1',
    [userId],
  );
  if (rows.rows.length === 0) return { status: 'no_subscriptions', sent: 0, removed: 0, failed: 0 };
  const payload = buildPushPayload(type);
  let sent = 0;
  let removed = 0;
  let failed = 0;
  for (const sub of rows.rows) {
    try {
      await sender(config, sub, payload);
      sent += 1;
    } catch (e) {
      const code = errorStatusCode(e);
      if (code === 404 || code === 410) {
        await db.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
        removed += 1;
      } else {
        failed += 1;
      }
    }
  }
  return { status: 'done', sent, removed, failed };
}

/** Claim-then-send for a terminal mission state (at most one push ever). */
export async function notifyMissionTerminal(
  db: pg.Pool,
  config: PushConfig | null,
  missionId: string,
  sender: PushSender = webPushSender,
): Promise<PushDeliveryResult | null> {
  const claimed = await db.query<{ user_id: string; status: string }>(
    `UPDATE missions SET push_terminal_notified_at = now()
      WHERE id = $1 AND push_terminal_notified_at IS NULL AND status IN ('completed','failed')
      RETURNING user_id, status`,
    [missionId],
  );
  const row = claimed.rows[0];
  if (!row) return null;
  return sendPushToUser(db, config, row.user_id, row.status === 'completed' ? 'mission_completed' : 'mission_failed', sender);
}

/** Claim-then-send for newly pending approvals of a mission (one push). */
export async function notifyPendingApprovals(
  db: pg.Pool,
  config: PushConfig | null,
  missionId: string,
  sender: PushSender = webPushSender,
): Promise<PushDeliveryResult | null> {
  const claimed = await db.query<{ id: string }>(
    `UPDATE approvals SET push_notified_at = now()
      WHERE mission_id = $1 AND status = 'pending' AND push_notified_at IS NULL
      RETURNING id`,
    [missionId],
  );
  if (claimed.rows.length === 0) return null;
  const mission = await db.query<{ user_id: string }>('SELECT user_id FROM missions WHERE id = $1', [missionId]);
  const userId = mission.rows[0]?.user_id;
  if (!userId) return null;
  return sendPushToUser(db, config, userId, 'approval_required', sender);
}

/** Claim-then-send for a WATCH alert (at most one push per alert). */
export async function notifyWatchAlert(
  db: pg.Pool,
  config: PushConfig | null,
  alertId: string,
  sender: PushSender = webPushSender,
): Promise<PushDeliveryResult | null> {
  const claimed = await db.query<{ watch_id: string }>(
    `UPDATE alerts SET push_notified_at = now()
      WHERE id = $1 AND push_notified_at IS NULL RETURNING watch_id`,
    [alertId],
  );
  const row = claimed.rows[0];
  if (!row) return null;
  const watch = await db.query<{ user_id: string }>('SELECT user_id FROM watches WHERE id = $1', [row.watch_id]);
  const userId = watch.rows[0]?.user_id;
  if (!userId) return null;
  return sendPushToUser(db, config, userId, 'watch_alert', sender);
}
