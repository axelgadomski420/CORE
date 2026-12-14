import type pg from 'pg';
import { runMission, type SqlExecutor } from '@radar/agents';
import { makeProviderStepExecutor } from './providerSteps.js';
import { loadPushConfig, notifyMissionTerminal, notifyPendingApprovals, notifyWatchAlert } from './push.js';
import { runWatchCheck } from './watch.js';
import { deliverWebhook, emitIntegrationEvent, emitMissionIntegrationEvents } from './webhooks.js';

/** Push is best-effort: delivery problems must never fail a job. */
async function safeNotify(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error('push notify error:', e instanceof Error ? e.message : e);
  }
}

/**
 * PostgreSQL job queue foundation (ADR-2): claim with FOR UPDATE SKIP LOCKED,
 * lease + heartbeat, cooperative cancellation, bounded attempts with a
 * dead-letter state.
 *  - 'mission.run' (Phase 3): executes/resumes a NEXUS mission via the
 *    @radar/agents engine. Provider-dependent steps end blocked
 *    (no_provider); the engine never fabricates results.
 *  - 'mission.skeleton': Phase 2 legacy acknowledgement, kept so jobs
 *    created before Phase 3 still drain honestly (it plans/executes
 *    nothing).
 *  - 'maintenance.cleanup_sessions': deletes expired/revoked sessions
 *    older than 30 days (DATABASE.md §7 retention).
 *  - 'system.ping': internal liveness job used by tests.
 */
export interface JobRow {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  max_attempts: number;
  mission_id: string | null;
  organization_id: string | null;
  cancel_requested_at: Date | null;
}

export type JobHandler = (db: pg.Pool, job: JobRow) => Promise<Record<string, unknown>>;

export const handlers: Record<string, JobHandler> = {
  'system.ping': async () => ({ pong: true }),
  'mission.run': async (db, job) => {
    const missionId = job.mission_id ?? (job.payload.mission_id as string | undefined);
    if (!missionId) throw new Error('mission.run job without mission_id');
    const result = await runMission(db as unknown as SqlExecutor, missionId, {
      executeProviderStep: makeProviderStepExecutor(db),
    });
    // Stage 7 Web Push: terminal state + newly pending approvals notify the
    // mission owner (generic payload only; claim markers prevent repeats).
    const pushConfig = loadPushConfig();
    await safeNotify(() => notifyMissionTerminal(db, pushConfig, missionId));
    await safeNotify(() => notifyPendingApprovals(db, pushConfig, missionId));
    // Stage 8: publish integration events (terminal state + pending
    // approvals) for webhook subscribers and the events surface.
    // Emission is dedupe-protected and best-effort: it must never fail
    // the mission job itself.
    if (job.organization_id) {
      try {
        await emitMissionIntegrationEvents(db, job.organization_id, missionId);
      } catch (e) {
        console.error('integration event emission failed:', e instanceof Error ? e.message : e);
      }
    }
    return { ...result };
  },
  'webhook.deliver': async (db, job) => {
    const deliveryId = job.payload.delivery_id as string | undefined;
    const webhookId = job.payload.webhook_id as string | undefined;
    if (!deliveryId || !webhookId) throw new Error('webhook.deliver job without delivery_id/webhook_id');
    await deliverWebhook(db, {
      deliveryId,
      webhookId,
      attempts: job.attempts,
      maxAttempts: job.max_attempts,
    });
    return { delivered: true };
  },
  'watch.check': async (db, job) => {
    const watchId = job.payload.watch_id as string | undefined;
    if (!watchId) throw new Error('watch.check job without watch_id');
    const result = await runWatchCheck(db, watchId);
    if (result.alert_id) {
      await safeNotify(() => notifyWatchAlert(db, loadPushConfig(), result.alert_id!));
      // Stage 8: watch.alert integration event for webhook subscribers.
      if (job.organization_id) {
        try {
          await emitIntegrationEvent(db, {
            organizationId: job.organization_id,
            eventType: 'watch.alert',
            entityType: 'watch_alert',
            entityId: result.alert_id,
            dedupeKey: `watch-alert:${result.alert_id}`,
            payload: { watch_id: watchId, alert_id: result.alert_id },
          });
        } catch (e) {
          console.error('watch.alert emission failed:', e instanceof Error ? e.message : e);
        }
      }
    }
    return { ...result };
  },
  'mission.skeleton': async (db, job) => {
    // Honest no-op beyond bookkeeping: verify the mission still exists and
    // is a draft; never change its status in Phase 2.
    const mission = await db.query<{ status: string }>('SELECT status FROM missions WHERE id = $1', [
      job.mission_id,
    ]);
    return { acknowledged: true, mission_status: mission.rows[0]?.status ?? 'missing', executed: false };
  },
  'maintenance.cleanup_sessions': async (db) => {
    const removed = await db.query(
      `DELETE FROM sessions WHERE (expires_at < now() - interval '30 days')
          OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '30 days')`,
    );
    return { sessions_removed: removed.rowCount ?? 0 };
  },
};

export async function claimJob(db: pg.Pool, leaseSeconds = 60): Promise<JobRow | null> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const rows = await client.query<JobRow>(
      `SELECT * FROM jobs
        WHERE status = 'queued' AND run_after <= now()
        ORDER BY priority ASC, created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1`,
    );
    const job = rows.rows[0];
    if (!job) {
      await client.query('COMMIT');
      return null;
    }
    await client.query(
      `UPDATE jobs SET status = 'running', attempts = attempts + 1,
              lease_expires_at = now() + ($2 || ' seconds')::interval, heartbeat_at = now()
        WHERE id = $1`,
      [job.id, String(leaseSeconds)],
    );
    await client.query('COMMIT');
    return { ...job, status: 'running', attempts: job.attempts + 1 };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function heartbeat(db: pg.Pool, jobId: string, leaseSeconds = 60): Promise<void> {
  await db.query(
    `UPDATE jobs SET heartbeat_at = now(), lease_expires_at = now() + ($2 || ' seconds')::interval
      WHERE id = $1 AND status = 'running'`,
    [jobId, String(leaseSeconds)],
  );
}

export async function isCancelRequested(db: pg.Pool, jobId: string): Promise<boolean> {
  const rows = await db.query<{ status: string; cancel_requested_at: Date | null }>(
    'SELECT status, cancel_requested_at FROM jobs WHERE id = $1',
    [jobId],
  );
  const row = rows.rows[0];
  return !row || row.status === 'cancelled' || row.cancel_requested_at !== null;
}

/** Requeue jobs whose lease expired (worker crash) or mark them dead. */
export async function recoverExpiredLeases(db: pg.Pool): Promise<number> {
  const dead = await db.query(
    `UPDATE jobs SET status = 'dead', last_error = 'lease_expired_max_attempts', finished_at = now()
      WHERE status = 'running' AND lease_expires_at < now() AND attempts >= max_attempts`,
  );
  const requeued = await db.query(
    `UPDATE jobs SET status = 'queued', lease_expires_at = NULL, last_error = 'lease_expired_requeued'
      WHERE status = 'running' AND lease_expires_at < now() AND attempts < max_attempts`,
  );
  return (dead.rowCount ?? 0) + (requeued.rowCount ?? 0);
}

export async function processOne(db: pg.Pool): Promise<boolean> {
  const job = await claimJob(db);
  if (!job) return false;
  const handler = handlers[job.type];
  try {
    if (!handler) throw new Error(`unknown_job_type:${job.type}`);
    if (await isCancelRequested(db, job.id)) {
      await db.query(`UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [job.id]);
      return true;
    }
    const heartbeatTimer = setInterval(() => void heartbeat(db, job.id).catch(() => undefined), 15_000);
    let output: Record<string, unknown>;
    try {
      output = await handler(db, job);
    } finally {
      clearInterval(heartbeatTimer);
    }
    if (await isCancelRequested(db, job.id)) {
      await db.query(`UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [job.id]);
      return true;
    }
    await db.query(
      `UPDATE jobs SET status = 'succeeded', finished_at = now(), last_error = NULL WHERE id = $1`,
      [job.id],
    );
    void output;
    return true;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const exhausted = job.attempts >= job.max_attempts;
    // Exponential backoff with jitter (Core Engine): base 5 s doubling per
    // attempt, capped at 300 s, jitter factor 0.5x–1.5x.
    const backoffSeconds = Math.min(300, 5 * 2 ** Math.max(0, job.attempts - 1)) * (0.5 + Math.random());
    await db.query(
      `UPDATE jobs SET status = $2, last_error = $3, finished_at = CASE WHEN $2 = 'dead' THEN now() ELSE NULL END,
              run_after = now() + make_interval(secs => $4)
        WHERE id = $1`,
      [job.id, exhausted ? 'dead' : 'queued', message, backoffSeconds],
    );
    return true;
  }
}
