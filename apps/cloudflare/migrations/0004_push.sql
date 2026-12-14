-- RADAR Cloudflare edition (Stage CF-3) — Web Push on WebCrypto.
-- Port of the Stage 7 model (apps/api/migrations/0008) to SQLite/D1.
-- Differences vs PostgreSQL, named honestly:
--  * the monolith keys subscriptions by user (browser sessions); the
--    CF edition has no user sessions (named CF-1 degradation), so a
--    subscription belongs to the ORGANIZATION of the API key that
--    created it and remembers that key's id for audit/debugging;
--  * the one-shot claim markers are the same idea as migration 0008
--    (push_notified_at / push_terminal_notified_at), as ISO-8601 text:
--    an event claims its marker with a conditional UPDATE before any
--    send, so cron runs, Workflow replays and manual checks can never
--    deliver the same event twice;
--  * the approval marker lives on mission_steps (the CF engine's
--    approval unit is the parked step; the monolith marks its
--    approvals rows — same claim-then-send semantics).

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  api_key_id TEXT,
  endpoint TEXT NOT NULL,
  p256dh_key TEXT NOT NULL,
  auth_key TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, endpoint)
);
CREATE INDEX push_subscriptions_org_idx ON push_subscriptions (organization_id, created_at DESC);

-- One-shot notification markers (claim-then-send).
ALTER TABLE alerts ADD COLUMN push_notified_at TEXT;
ALTER TABLE missions ADD COLUMN push_terminal_notified_at TEXT;
ALTER TABLE mission_steps ADD COLUMN push_notified_at TEXT;
