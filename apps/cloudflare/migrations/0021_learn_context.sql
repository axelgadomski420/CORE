-- CF-18 LEARN + CONTEXT (owner directive 2026-12-15: CORE learns
-- continuously — an hourly network review, ongoing learning
-- about people, and a context pack assembled from the freshest
-- state before every answer):
--  - learn_cycles: the hourly watermark per organization. One
--    row per (organization, Warsaw hour); a second run in the
--    same hour is a no-op. delta_json carries the hour's compact
--    delta (new findings, facts applied/proposed, alerts) that
--    the context engine reads for the last 24 hours.
--  - context_pack_log: telemetry for assembled context packs
--    (metadata only: item kinds/refs and the token estimate) —
--    the admin surface and the tests read it; conversation
--    content itself is not copied here.
CREATE TABLE IF NOT EXISTS learn_cycles (
  organization_id TEXT NOT NULL,
  hour_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  watch_processed INTEGER NOT NULL DEFAULT 0,
  findings_new INTEGER NOT NULL DEFAULT 0,
  facts_applied INTEGER NOT NULL DEFAULT 0,
  facts_proposed INTEGER NOT NULL DEFAULT 0,
  delta_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY (organization_id, hour_key)
);

CREATE TABLE IF NOT EXISTS context_pack_log (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  items_json TEXT NOT NULL DEFAULT '[]',
  est_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_pack_log_org ON context_pack_log (organization_id, created_at);
