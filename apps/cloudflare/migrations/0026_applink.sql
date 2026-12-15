-- CF-22: AppLink one-time handoff tokens (docs/ECOSYSTEM_IDENTITY.md
-- §7a). CORE is the identity home of the ecosystem: it issues a
-- signed, single-use, short-TTL token that carries the user from
-- one family app to another without a second login. Only the
-- SHA-256 hash of the token is stored; the signature itself is
-- HMAC-SHA256 over the shared ecosystem secret (APPLINK_SECRET,
-- a Worker secret — never in the repo, never in this table).
-- A token is consumed exactly once (used_at) and dies at
-- expires_at (5 minutes after issue) whichever comes first.
CREATE TABLE IF NOT EXISTS applink_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  account_id TEXT,
  organization_id TEXT NOT NULL,
  target_app TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_applink_tokens_org ON applink_tokens (organization_id, created_at);
