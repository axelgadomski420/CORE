import { appendAudit, newId, nowIso } from './db.js';
import { todayKey } from './missions.js';
import type { Env } from './providers.js';
import {
  buildPushPayload,
  getPushConfig,
  sendPushMessage,
  sendPushToOrg,
  type PushEventType,
  type PushSubscriptionRow,
} from './push.js';

/**
 * Web Push fan-out via Cloudflare Queues (Stage CF-6).
 *
 * CF-3 delivered synchronously inside the triggering invocation and
 * was therefore capped at 40 subscriptions per event (Free plan: 50
 * subrequests per invocation, minus the ones the event's own path had
 * already spent). CF-6 splits production from delivery:
 *
 *  - PRODUCER (fanOutPushEvent, called by the notify* claim functions
 *    below): after the CF-3 claim, it writes one push_deliveries row
 *    per subscription of the organization (migration 0007 — the
 *    fan-out's source of truth), reserves the day's queue operation
 *    budget, and enqueues ONE message per delivery. The message body
 *    carries only { delivery_id, subscription_id, type } — no payload
 *    text, no endpoint, no key material; the consumer rebuilds the
 *    (generic, non-confidential) payload from the event type and reads
 *    the subscription from D1.
 *  - CONSUMER (handlePushQueueBatch, wired as the Worker's queue()
 *    handler in src/index.ts): settles each delivery by calling
 *    sendPushMessage from src/push.ts — the exact CF-3 wire protocol.
 *    2xx -> sent; 404/410 -> the subscription is deleted and the
 *    delivery is gone; any other failure -> the delivery is marked
 *    failed and the message is retried by the queue; on the last
 *    allowed attempt the delivery is marked dead, audited and acked
 *    (application-level exhaustion). The wrangler.toml consumer also
 *    names a dead-letter queue as the platform safety net for
 *    UNHANDLED consumer crashes (a bug that throws out of the batch
 *    handler) — application-level failures never reach it, by design.
 *
 * Queue operation budget (Free plan: 10,000 operations/day/account;
 * one delivered message = write + read + delete = 3 operations). The
 * producer reserves 3 x batch size in queue_budget_days BEFORE
 * enqueueing, with the same conditional-UPDATE discipline as the CF-2
 * step budget. The enforced default limit is 9,000 ops/day — a
 * 1,000-op (10%) margin for redeliveries (each queue retry costs
 * extra read operations the producer cannot reserve in advance) and
 * any other queue traffic on the account; PUSH_QUEUE_OPS_DAILY_LIMIT
 * overrides it.
 *
 * Budget exhaustion is honest, never a silent loss: if the batch does
 * not fit the day's remaining budget, NO message is enqueued, every
 * delivery row of the event is settled as budget_skipped, the event
 * row's push_deliveries_skipped counter grows by the batch size, and
 * a push.fanout audit entry records mode/status/counts. The event
 * keeps its CF-3 claim marker — a replay will not fan out again — but
 * nothing is ever reported as delivered that was not.
 *
 * Retention caveat (platform fact, named): Queues retain a message
 * for at most 24 hours on the Free plan. A delivery still queued when
 * retention expires is dropped by the platform and its push_deliveries
 * row stays 'queued'/'failed' forever — visible in
 * GET /v1/push/deliveries, but never delivered. A push-service outage
 * longer than the retention window therefore loses those deliveries;
 * the claim markers prevent duplicates, not loss.
 *
 * Fallback: without the PUSH_QUEUE binding (dev/test contexts),
 * fan-out uses the CF-3 synchronous sender (sendPushToOrg, cap 40)
 * and reports fanout_mode 'sync_fallback' in the push config response
 * and the push.fanout audit entry. Production wrangler.toml always
 * binds the queue.
 */

/** One queue message per delivery. Deliberately minimal: ids + the
 * event type only — the consumer rebuilds everything else from D1. */
export interface PushQueueMessage {
  delivery_id: string;
  subscription_id: string;
  type: PushEventType;
}

export type PushEventKind = 'watch_alert' | 'mission' | 'mission_step' | 'morning_brief';

export type FanOutMode = 'queue' | 'sync_fallback';

export interface FanOutResult {
  mode: FanOutMode;
  status: 'unconfigured' | 'no_subscriptions' | 'queued' | 'done' | 'budget_skipped';
  /** Deliveries enqueued (queue mode). */
  queued: number;
  /** Deliveries settled synchronously (sync fallback only). */
  sent: number;
  removed: number;
  failed: number;
  /** Deliveries settled as budget_skipped (queue mode, budget out). */
  skipped: number;
}

export function fanOutMode(env: Env): FanOutMode {
  return env.PUSH_QUEUE ? 'queue' : 'sync_fallback';
}

/** Operations charged per delivered message: write + read + delete. */
export const QUEUE_OPS_PER_MESSAGE = 3;

/** Default daily operations limit: the Free plan's 10,000 minus a
 * 1,000-op margin (see the module header). */
export const DEFAULT_QUEUE_OPS_DAILY_LIMIT = 9000;

export function queueOpsDailyLimit(env: Env): number {
  const parsed = Math.floor(Number(env.PUSH_QUEUE_OPS_DAILY_LIMIT ?? String(DEFAULT_QUEUE_OPS_DAILY_LIMIT)));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_QUEUE_OPS_DAILY_LIMIT;
}

export interface QueueBudget {
  day: string;
  limit: number;
  ops_reserved: number;
  ops_available: number;
  messages_reserved: number;
}

/** Today's queue operation budget (account-wide, like the CF-2 step
 * budget — the platform quota is per account, not per organization). */
export async function getQueueBudget(env: Env, day = todayKey()): Promise<QueueBudget> {
  const limit = queueOpsDailyLimit(env);
  const row = await env.DB.prepare('SELECT ops_reserved FROM queue_budget_days WHERE day = ?')
    .bind(day)
    .first<{ ops_reserved: number }>();
  const opsReserved = row?.ops_reserved ?? 0;
  return {
    day,
    limit,
    ops_reserved: opsReserved,
    ops_available: Math.max(0, limit - opsReserved),
    messages_reserved: Math.floor(opsReserved / QUEUE_OPS_PER_MESSAGE),
  };
}

/** Reserve `ops` against today's budget. One conditional UPDATE: the
 * reservation lands only if the whole amount fits — no partial
 * reservations (same discipline as CF-2 reserveSteps). */
async function reserveQueueOps(db: D1Database, day: string, ops: number, limit: number): Promise<boolean> {
  await db
    .prepare('INSERT OR IGNORE INTO queue_budget_days (day, ops_reserved, updated_at) VALUES (?, 0, ?)')
    .bind(day, nowIso())
    .run();
  const res = await db
    .prepare('UPDATE queue_budget_days SET ops_reserved = ops_reserved + ?, updated_at = ? WHERE day = ? AND ops_reserved + ? <= ?')
    .bind(ops, nowIso(), day, ops, limit)
    .run();
  return (res.meta.changes ?? 0) === 1;
}

/** Give a reservation back (enqueue failed after reserving: nothing
 * was accepted by the queue, so nothing was spent). */
async function releaseQueueOps(db: D1Database, day: string, ops: number): Promise<void> {
  await db
    .prepare('UPDATE queue_budget_days SET ops_reserved = MAX(0, ops_reserved - ?), updated_at = ? WHERE day = ?')
    .bind(ops, nowIso(), day)
    .run();
}

const EVENT_TABLE: Record<PushEventKind, string> = {
  watch_alert: 'alerts',
  mission: 'missions',
  mission_step: 'mission_steps',
  morning_brief: 'morning_briefs',
};

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unknown';
  }
}

async function auditFanOut(
  env: Env,
  organizationId: string,
  type: PushEventType,
  result: FanOutResult,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await appendAudit(env.DB, {
    organizationId,
    actorType: 'system',
    action: 'push.fanout',
    entityType: 'push',
    entityId: type,
    metadata: {
      type,
      fanout_mode: result.mode,
      status: result.status,
      queued: result.queued,
      sent: result.sent,
      removed: result.removed,
      failed: result.failed,
      skipped: result.skipped,
      ...extra,
    },
  }).catch(() => undefined);
}

/**
 * Fan out one claimed event to all of the organization's
 * subscriptions. Called ONLY by the notify* claim functions below,
 * after the event's one-shot marker has been claimed — so it runs at
 * most once per event. Never throws: push is best-effort and must not
 * break the cron run or Workflow step that triggered it.
 */
export async function fanOutPushEvent(
  env: Env,
  input: { organizationId: string; type: PushEventType; eventKind: PushEventKind; eventId: string },
): Promise<FanOutResult> {
  const { organizationId, type, eventKind, eventId } = input;
  const mode = fanOutMode(env);
  const db = env.DB;

  // Without VAPID the producer enqueues nothing (monolith/CF-3
  // parity): sendPushToOrg writes the push.skipped audit entry in
  // fallback mode; queue mode audits the skip here.
  const config = await getPushConfig(env);
  if (!config) {
    if (mode === 'sync_fallback') {
      const r = await sendPushToOrg(env, organizationId, type);
      const result: FanOutResult = {
        mode,
        status: r.status,
        queued: 0,
        sent: r.sent,
        removed: r.removed,
        failed: r.failed,
        skipped: 0,
      };
      await auditFanOut(env, organizationId, type, result, { event_kind: eventKind, event_id: eventId });
      return result;
    }
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'push.skipped',
      entityType: 'push',
      entityId: type,
      metadata: { reason: 'unconfigured', type },
    }).catch(() => undefined);
    const result: FanOutResult = { mode, status: 'unconfigured', queued: 0, sent: 0, removed: 0, failed: 0, skipped: 0 };
    await auditFanOut(env, organizationId, type, result, { event_kind: eventKind, event_id: eventId });
    return result;
  }

  if (mode === 'sync_fallback') {
    const r = await sendPushToOrg(env, organizationId, type);
    const result: FanOutResult = {
      mode,
      status: r.status,
      queued: 0,
      sent: r.sent,
      removed: r.removed,
      failed: r.failed,
      skipped: 0,
    };
    await auditFanOut(env, organizationId, type, result, { event_kind: eventKind, event_id: eventId });
    return result;
  }

  // ---- queue mode
  const { results: subscriptions } = await db
    .prepare('SELECT id, organization_id, endpoint, p256dh_key, auth_key FROM push_subscriptions WHERE organization_id = ? ORDER BY created_at ASC')
    .bind(organizationId)
    .all<PushSubscriptionRow>();
  if (subscriptions.length === 0) {
    const result: FanOutResult = { mode, status: 'no_subscriptions', queued: 0, sent: 0, removed: 0, failed: 0, skipped: 0 };
    await auditFanOut(env, organizationId, type, result, { event_kind: eventKind, event_id: eventId });
    return result;
  }

  const now = nowIso();
  const deliveryIds: string[] = [];
  const statements = subscriptions.map((sub) => {
    const id = newId();
    deliveryIds.push(id);
    return db
      .prepare(
        `INSERT INTO push_deliveries (id, organization_id, event_kind, event_id, event_type, subscription_id, endpoint_host, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
      )
      .bind(id, organizationId, eventKind, eventId, type, sub.id, endpointHost(sub.endpoint), now, now);
  });
  await db.batch(statements);

  const ops = subscriptions.length * QUEUE_OPS_PER_MESSAGE;
  const day = todayKey();
  const reserved = await reserveQueueOps(db, day, ops, queueOpsDailyLimit(env));
  if (!reserved) {
    // Honest skip: no message is enqueued, nothing is delivered, and
    // the skip is settled on every delivery row, counted on the event
    // itself and audited — never a silent loss, never a fake sent.
    await db
      .prepare(`UPDATE push_deliveries SET status = 'budget_skipped', updated_at = ? WHERE event_kind = ? AND event_id = ? AND status = 'queued'`)
      .bind(nowIso(), eventKind, eventId)
      .run();
    await db
      .prepare(`UPDATE ${EVENT_TABLE[eventKind]} SET push_deliveries_skipped = push_deliveries_skipped + ? WHERE id = ?`)
      .bind(subscriptions.length, eventId)
      .run();
    const budget = await getQueueBudget(env, day);
    const result: FanOutResult = {
      mode,
      status: 'budget_skipped',
      queued: 0,
      sent: 0,
      removed: 0,
      failed: 0,
      skipped: subscriptions.length,
    };
    await auditFanOut(env, organizationId, type, result, {
      event_kind: eventKind,
      event_id: eventId,
      ops_needed: ops,
      ops_available: budget.ops_available,
      ops_limit: budget.limit,
    });
    return result;
  }

  const messages = subscriptions.map((sub, i) => ({
    body: { delivery_id: deliveryIds[i]!, subscription_id: sub.id, type } satisfies PushQueueMessage,
  }));
  // Queue.sendBatch accepts at most 100 messages per call. Chunks are
  // sent one by one and the accepted count is tracked: if a later
  // chunk fails, only the messages the queue never accepted are
  // settled failed and only their ops are released. The pre-audit
  // code released the WHOLE reservation and marked ALL rows failed —
  // including deliveries already enqueued, which the consumer then
  // delivered anyway while their rows said 'failed' and the day's
  // budget undercounted (CF audit, area 9).
  let enqueued = 0;
  try {
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      await env.PUSH_QUEUE!.sendBatch(chunk);
      enqueued += chunk.length;
    }
  } catch (e) {
    const failedIds = deliveryIds.slice(enqueued);
    if (failedIds.length > 0) {
      await releaseQueueOps(db, day, failedIds.length * QUEUE_OPS_PER_MESSAGE);
      const errorText = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      await db.batch(
        failedIds.map((id) =>
          db
            .prepare(`UPDATE push_deliveries SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status = 'queued'`)
            .bind(errorText, nowIso(), id),
        ),
      );
    }
    const result: FanOutResult = {
      mode,
      status: 'done',
      queued: enqueued,
      sent: 0,
      removed: 0,
      failed: failedIds.length,
      skipped: 0,
    };
    await auditFanOut(env, organizationId, type, result, {
      event_kind: eventKind,
      event_id: eventId,
      enqueue_error: e instanceof Error ? e.message : String(e),
    });
    return result;
  }

  const result: FanOutResult = {
    mode,
    status: 'queued',
    queued: subscriptions.length,
    sent: 0,
    removed: 0,
    failed: 0,
    skipped: 0,
  };
  await auditFanOut(env, organizationId, type, result, {
    event_kind: eventKind,
    event_id: eventId,
    ops_reserved: ops,
  });
  return result;
}

// ------------------------------------------------- claim-then-fan-out events
// Same contract as CF-3 (and the monolith's notify* functions): the
// conditional UPDATE claims the one-shot marker BEFORE any fan-out; a
// second caller (cron re-run, Workflow replay, manual check) observes
// the claimed marker and returns null — the event fans out at most
// once, in either fan-out mode.

/** Claim-then-fan-out for a WATCH alert (at most one fan-out per alert). */
export async function notifyWatchAlert(env: Env, alertId: string): Promise<FanOutResult | null> {
  const claimed = await env.DB
    .prepare(
      `UPDATE alerts SET push_notified_at = ? WHERE id = ? AND push_notified_at IS NULL
       RETURNING organization_id`,
    )
    .bind(new Date().toISOString(), alertId)
    .first<{ organization_id: string }>();
  if (!claimed) return null;
  return fanOutPushEvent(env, {
    organizationId: claimed.organization_id,
    type: 'watch_alert',
    eventKind: 'watch_alert',
    eventId: alertId,
  });
}

/** Claim-then-fan-out for a terminal mission state (at most once). */
export async function notifyMissionTerminal(env: Env, missionId: string): Promise<FanOutResult | null> {
  const claimed = await env.DB
    .prepare(
      `UPDATE missions SET push_terminal_notified_at = ?
        WHERE id = ? AND push_terminal_notified_at IS NULL AND status IN ('done','failed')
        RETURNING organization_id, status`,
    )
    .bind(new Date().toISOString(), missionId)
    .first<{ organization_id: string; status: string }>();
  if (!claimed) return null;
  return fanOutPushEvent(env, {
    organizationId: claimed.organization_id,
    type: claimed.status === 'done' ? 'mission_completed' : 'mission_failed',
    eventKind: 'mission',
    eventId: missionId,
  });
}

/** Claim-then-fan-out for a step that just parked in waiting_approval
 * (at most one fan-out per step). */
export async function notifyStepApproval(env: Env, stepId: string): Promise<FanOutResult | null> {
  const claimed = await env.DB
    .prepare(
      `UPDATE mission_steps SET push_notified_at = ? WHERE id = ? AND push_notified_at IS NULL
       RETURNING organization_id`,
    )
    .bind(new Date().toISOString(), stepId)
    .first<{ organization_id: string }>();
  if (!claimed) return null;
  return fanOutPushEvent(env, {
    organizationId: claimed.organization_id,
    type: 'approval_required',
    eventKind: 'mission_step',
    eventId: stepId,
  });
}

// ------------------------------------------------------------ consumer
/** Attempts after which a failing delivery is settled dead. MUST
 * match max_retries in the wrangler.toml consumer config: the queue
 * delivers attempts 1..MAX, the consumer acks the last one itself, so
 * exhaustion is an application decision (row + audit), not a platform
 * surprise. */
export const PUSH_QUEUE_MAX_ATTEMPTS = 3;

interface DeliveryRow {
  id: string;
  organization_id: string;
  event_type: PushEventType;
  subscription_id: string;
  status: string;
}

async function settleDelivery(
  db: D1Database,
  deliveryId: string,
  patch: { status: string; attempts?: number; responseCode?: number | null; lastError?: string | null; sentAt?: string | null },
): Promise<void> {
  // Only the fields the caller actually provided are written — a
  // retry must not erase the previous attempt's response code.
  const sets = ['status = ?', 'updated_at = ?'];
  const binds: unknown[] = [patch.status, nowIso()];
  if (patch.attempts !== undefined) {
    sets.push('attempts = ?');
    binds.push(patch.attempts);
  }
  if (patch.responseCode !== undefined) {
    sets.push('response_code = ?');
    binds.push(patch.responseCode);
  }
  if (patch.lastError !== undefined) {
    sets.push('last_error = ?');
    binds.push(patch.lastError);
  }
  if (patch.sentAt !== undefined) {
    sets.push('sent_at = ?');
    binds.push(patch.sentAt);
  }
  binds.push(deliveryId);
  await db.prepare(`UPDATE push_deliveries SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
}

/** Settle a failed attempt: 'failed' + queue retry while attempts
 * remain, 'dead' + audit + ack on the last allowed attempt. Shared by
 * the HTTP-error and thrown-error paths of the consumer. */
async function settleFailure(
  env: Env,
  message: Message<PushQueueMessage>,
  deliveryId: string,
  organizationId: string | null,
  error: string,
  responseCode?: number,
): Promise<void> {
  const db = env.DB;
  if (message.attempts >= PUSH_QUEUE_MAX_ATTEMPTS) {
    await settleDelivery(db, deliveryId, {
      status: 'dead',
      attempts: message.attempts,
      lastError: error,
      ...(responseCode !== undefined ? { responseCode } : {}),
    }).catch(() => undefined);
    await appendAudit(db, {
      organizationId,
      actorType: 'system',
      action: 'push.delivery_dead',
      entityType: 'push_delivery',
      entityId: deliveryId,
      metadata: { attempts: message.attempts, error, ...(responseCode !== undefined ? { response_code: responseCode } : {}) },
    }).catch(() => undefined);
    message.ack();
  } else {
    await settleDelivery(db, deliveryId, {
      status: 'failed',
      attempts: message.attempts,
      lastError: error,
      ...(responseCode !== undefined ? { responseCode } : {}),
    }).catch(() => undefined);
    message.retry();
  }
}

/**
 * Queue consumer: settle one delivery per message. Exported for the
 * Worker's queue() handler (src/index.ts) and for tests. Per-message
 * failures are settled on the delivery row and answered with
 * message.retry()/ack() — this function never throws for a single bad
 * message, so one poison delivery cannot fail the whole batch (a
 * throw out of here is exactly what the DLQ safety net exists for).
 */
export async function handlePushQueueBatch(env: Env, batch: MessageBatch<PushQueueMessage>): Promise<void> {
  const db = env.DB;
  const config = await getPushConfig(env);
  for (const message of batch.messages) {
    const { delivery_id: deliveryId, subscription_id: subscriptionId, type } = message.body ?? ({} as PushQueueMessage);
    try {
      const delivery = deliveryId
        ? await db
            .prepare('SELECT id, organization_id, event_type, subscription_id, status FROM push_deliveries WHERE id = ?')
            .bind(deliveryId)
            .first<DeliveryRow>()
        : null;
      if (!delivery || delivery.status === 'sent' || delivery.status === 'gone' || delivery.status === 'dead' || delivery.status === 'budget_skipped') {
        // Unknown or already settled (a redelivery racing the
        // settlement): acking is the idempotent answer.
        message.ack();
        continue;
      }
      const eventType = (type ?? delivery.event_type) as PushEventType;

      if (!config) {
        throw new Error('push_unconfigured: VAPID configuration missing at consume time');
      }
      const sub = await db
        .prepare('SELECT id, organization_id, endpoint, p256dh_key, auth_key FROM push_subscriptions WHERE id = ?')
        .bind(subscriptionId ?? delivery.subscription_id)
        .first<PushSubscriptionRow>();
      if (sub && sub.organization_id !== delivery.organization_id) {
        // Defense in depth: only the producer writes queue messages,
        // but a delivery must never be sent on another organization's
        // subscription even if a message is forged or misrouted
        // (CF audit, area 2).
        await settleDelivery(db, delivery.id, {
          status: 'dead',
          attempts: message.attempts,
          lastError: 'organization_mismatch',
        });
        await appendAudit(db, {
          organizationId: delivery.organization_id,
          actorType: 'system',
          action: 'push.delivery_dead',
          entityType: 'push_delivery',
          entityId: delivery.id,
          metadata: { attempts: message.attempts, error: 'organization_mismatch' },
        }).catch(() => undefined);
        message.ack();
        continue;
      }
      if (!sub) {
        // Unsubscribed (or removed by an earlier 410) between enqueue
        // and delivery: the delivery is gone, not failed.
        await settleDelivery(db, delivery.id, {
          status: 'gone',
          attempts: message.attempts,
          lastError: 'subscription_removed',
        });
        message.ack();
        continue;
      }

      const status = await sendPushMessage(env, config, sub, buildPushPayload(eventType));
      if (status >= 200 && status < 300) {
        await settleDelivery(db, delivery.id, {
          status: 'sent',
          attempts: message.attempts,
          responseCode: status,
          lastError: null,
          sentAt: nowIso(),
        });
        message.ack();
        continue;
      }
      if (status === 404 || status === 410) {
        await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
        await settleDelivery(db, delivery.id, { status: 'gone', attempts: message.attempts, responseCode: status });
        await appendAudit(db, {
          organizationId: delivery.organization_id,
          actorType: 'system',
          action: 'push.subscription_removed',
          entityType: 'push_subscription',
          entityId: sub.id,
          metadata: { status, type: eventType, via: 'queue' },
        }).catch(() => undefined);
        message.ack();
        continue;
      }
      await settleFailure(env, message, delivery.id, delivery.organization_id, `push service answered HTTP ${status}`, status);
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      if (!deliveryId) {
        // Malformed message: nothing to settle; retrying cannot fix
        // it, and acking drops it — the DLQ only sees handler crashes.
        message.ack();
        continue;
      }
      const delivery = await db
        .prepare('SELECT organization_id FROM push_deliveries WHERE id = ?')
        .bind(deliveryId)
        .first<{ organization_id: string }>()
        .catch(() => null);
      await settleFailure(env, message, deliveryId, delivery?.organization_id ?? null, error);
    }
  }
}
