-- RADAR Stage 7 — PWA / Web Push (DESIGN_SYSTEM §7, master prompt §13):
-- browser push subscriptions per user+device and one-shot notification
-- markers so the worker never double-notifies the same event.
--
-- Payload policy (SECURITY): the worker sends ONLY a generic title and an
-- event type — never mission goals, watch targets or any confidential
-- content. Details are visible only after login in the app.

CREATE TABLE push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The push service endpoint identifies the device/browser profile.
  endpoint text NOT NULL,
  p256dh_key text NOT NULL,
  auth_key text NOT NULL,
  user_agent text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, endpoint)
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);

-- One-shot markers: a terminal mission state, a pending approval and a
-- watch alert each notify at most once, however often jobs are retried,
-- resumed or replayed.
ALTER TABLE missions ADD COLUMN push_terminal_notified_at timestamptz;
ALTER TABLE approvals ADD COLUMN push_notified_at timestamptz;
ALTER TABLE alerts ADD COLUMN push_notified_at timestamptz;
