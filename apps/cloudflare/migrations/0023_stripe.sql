-- CF-20 production closure: Stripe payments.
-- One row per processed Checkout Session — the webhook handler
-- claims the session id BEFORE activating anything, so a redelivered
-- event can never activate an agent or credit a minute pack twice.
CREATE TABLE stripe_events (
  session_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL DEFAULT '',
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);
