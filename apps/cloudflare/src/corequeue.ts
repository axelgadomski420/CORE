import { executeToolCallNow, processSessionSummary, type CoreEventMessage } from './core.js';
import { processDreamChunk } from './dreams.js';
import { executeNumberOrder } from './numbers.js';
import type { Env } from './providers.js';

/**
 * CF-11 — the core-events queue consumer.
 *
 * Why a SECOND queue next to radar-push (CF-6): the push queue's
 * messages are delivery capabilities for Web Push subscriptions —
 * its consumer settles push_deliveries rows and speaks the push
 * protocol. CORE events are a different domain (session summaries,
 * asynchronous integration calls) with different settlement
 * tables. Mixing them would corrupt both settlement models, so
 * CORE gets its own queue (core-events-queue, DLQ
 * core-events-dlq) — the justification the CF-11 task asked for.
 *
 * Settlement discipline mirrors CF-6: every message is settled on
 * its own domain row (core_sessions.summary_status /
 * core_tool_calls.status) and acked; application-level failures
 * settle the row as failed and are acked too (they are facts, not
 * infrastructure errors). The handler throws only on
 * infrastructure failure, which is what the DLQ exists for.
 * Redelivery is safe: processSessionSummary and the tool-call
 * settlement are idempotent.
 */
export async function handleCoreEventsBatch(env: Env, batch: MessageBatch<CoreEventMessage>): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    try {
      if (body.kind === 'session_summary' && body.session_id) {
        await processSessionSummary(env, body.session_id);
      } else if (body.kind === 'dream_chunk' && body.run_id && body.organization_id && body.section) {
        // CF-9: one DREAMS chunk (one organization, one section).
        // processDreamChunk settles the section on the run row —
        // including a 'failed' section — so a domain failure is
        // acked here exactly like the other two kinds; only an
        // infrastructure throw reaches the retry below.
        await processDreamChunk(env, { organizationId: body.organization_id, runId: body.run_id, section: body.section });
      } else if (body.kind === 'number_order' && body.order_id) {
        // CF-15: execute one number order. executeNumberOrder
        // settles the order row itself for every domain outcome
        // (done / failed incl. unconfigured and provider refusals),
        // so those are acked here; only an infrastructure throw
        // (no settled row) reaches the retry below.
        await executeNumberOrder(env, body.order_id, 'core-events-queue');
      } else if (body.kind === 'integration_call' && body.tool_call_id) {
        const call = await env.DB
          .prepare('SELECT organization_id FROM core_tool_calls WHERE id = ?')
          .bind(body.tool_call_id)
          .first<{ organization_id: string }>();
        if (call) {
          await executeToolCallNow(env, {
            organizationId: call.organization_id,
            toolCallId: body.tool_call_id,
            actorId: 'core-events-queue',
          }).catch(async (e: unknown) => {
            // executeToolCallNow already settled the row for the
            // expected failure shapes; an HttpError here is a
            // settled domain outcome (schema/blocked), not an
            // infrastructure failure — ack it.
            const status = (e as { status?: unknown }).status;
            if (typeof status !== 'number') throw e;
          });
        }
      }
      message.ack();
    } catch (e) {
      console.error('radar-cf core-events consumer failed:', e instanceof Error ? e.message : String(e));
      message.retry();
    }
  }
}
