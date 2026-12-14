-- RADAR Cloudflare edition (Stage CF-6) — Web Push fan-out via Queues.
--
-- CF-3 delivered synchronously inside the triggering invocation, which
-- capped fan-out at 40 subscriptions per event (the Free plan allows
-- 50 subrequests per invocation and the event's own path — cron fetch,
-- Workflow step — had already spent some). CF-6 moves delivery to
-- Cloudflare Queues:
--
--  * push_deliveries is the per-event, per-subscription source of
--    truth for the fan-out: the producer creates one row per
--    subscription after the CF-3 claim, reserves the day's queue
--    operation budget, and enqueues one message per row; the queue
--    consumer (the same Worker's queue() handler) performs the actual
--    send from src/push.ts and settles the row.
--  * Statuses: queued -> sent | gone (push service 404/410, or the
--    subscription disappeared before delivery) | failed (last attempt
--    failed, queue retry pending) -> dead (retry budget exhausted).
--    budget_skipped is terminal at produce time: the day's operation
--    budget could not cover the batch, so NO message was enqueued and
--    nothing was delivered — the row exists precisely so the skip is
--    visible instead of a silent loss.
--  * queue_budget_days mirrors step_budget_days (CF-2): one counter
--    per UTC day for the whole ACCOUNT (the Free plan's 10,000
--    operations/day is an account quota, not per-organization). One
--    delivered message costs 3 operations (write + read + delete), so
--    the producer reserves 3 x batch size before enqueueing.
--  * push_deliveries_skipped on the three claim-marker tables is the
--    event's own explicit counter of budget-skipped deliveries: an
--    event whose fan-out was skipped still claimed its CF-3 marker
--    (it will not fan out again on replay), but the skip is counted
--    on the event itself, listed in push_deliveries and audited —
--    never reported as delivered.

CREATE TABLE push_deliveries (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('watch_alert', 'mission', 'mission_step')),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('watch_alert', 'mission_completed', 'mission_failed', 'approval_required')),
  subscription_id TEXT NOT NULL,
  endpoint_host TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'gone', 'failed', 'dead', 'budget_skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  response_code INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX push_deliveries_org_idx ON push_deliveries (organization_id, created_at DESC);
CREATE INDEX push_deliveries_event_idx ON push_deliveries (event_kind, event_id);
CREATE INDEX push_deliveries_status_idx ON push_deliveries (status, created_at);

CREATE TABLE queue_budget_days (
  day TEXT PRIMARY KEY,
  ops_reserved INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

ALTER TABLE alerts ADD COLUMN push_deliveries_skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE missions ADD COLUMN push_deliveries_skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mission_steps ADD COLUMN push_deliveries_skipped INTEGER NOT NULL DEFAULT 0;
