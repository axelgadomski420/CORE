-- RADAR Cloudflare edition (Stage CF-1) — D1 schema.
-- Port of the Stage 5 WATCH tables (apps/api/migrations/0006), the
-- Stage 8 api_keys shape (0009) and the Stage 8-audit audit hash chain
-- (0010) to SQLite/D1. Differences vs PostgreSQL, named honestly:
--  * no pgcrypto: entry hashes are computed in the Worker (WebCrypto)
--    with the SAME canonicalization as @radar/domain (audit-chain.ts);
--  * no FOR UPDATE row lock: chain serialization relies on D1 write
--    serialization + UNIQUE(prev_hash)/UNIQUE(entry_hash) + retry —
--    a fork attempt fails loudly instead of silently branching;
--  * timestamps are ISO-8601 text (UTC), ids are UUID text generated in
--    the Worker (crypto.randomUUID).

-- Source registry: one row per provider/integration. `status` is the
-- configured/verified status (never changed by declaration alone — the
-- verify path and watch runs append health evidence to the last_* cols).
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  docs_url TEXT NOT NULL DEFAULT '',
  auth_method TEXT NOT NULL DEFAULT 'none',
  status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('connected','unconfigured','disabled','unstable','unknown')),
  limits_note TEXT NOT NULL DEFAULT '',
  watch_type TEXT,
  last_checked_at TEXT,
  last_status TEXT,
  last_latency_ms INTEGER,
  last_error TEXT
);

CREATE TABLE watch_targets (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('url','rss','krs','eli','bzp','gdelt','nbp','hackernews')),
  target_ref TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  schedule_minutes INTEGER NOT NULL DEFAULT 60 CHECK (schedule_minutes >= 5),
  significance_threshold REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  last_run_at TEXT,
  next_run_at TEXT NOT NULL,
  last_hash TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX watch_targets_due_idx ON watch_targets (status, next_run_at);
CREATE INDEX watch_targets_org_idx ON watch_targets (organization_id, created_at DESC);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL REFERENCES watch_targets (id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL
);
CREATE INDEX snapshots_watch_idx ON snapshots (watch_id, fetched_at DESC);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL REFERENCES watch_targets (id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL,
  change_type TEXT NOT NULL DEFAULT 'content_changed',
  diff TEXT NOT NULL DEFAULT '{}',
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','seen','dismissed')),
  created_at TEXT NOT NULL,
  UNIQUE (watch_id, dedupe_key)
);
CREATE INDEX alerts_org_idx ON alerts (organization_id, created_at DESC);

-- API keys: Stage 8 format — raw `rdr_<8 hex>.<secret>` shown once at
-- creation (out of band for this slice), only SHA-256 hash + prefix here.
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL DEFAULT '[]',
  rate_limit_per_minute INTEGER NOT NULL DEFAULT 600,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX api_keys_prefix_idx ON api_keys (key_prefix);
CREATE INDEX api_keys_org_idx ON api_keys (organization_id, created_at DESC);

-- Audit with hash chain (same algorithm as migration 0010 / @radar/domain).
CREATE TABLE audit_chain_head (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE audit_logs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT,
  actor_type TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT,
  entry_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX audit_logs_prev_hash_idx ON audit_logs (prev_hash);
CREATE UNIQUE INDEX audit_logs_entry_hash_idx ON audit_logs (entry_hash);

-- Source registry seed. Core five: live-verified from the RADAR VM in
-- Stage 5 (evidence in provider_health of the main stack) — status
-- 'connected'. New whole-network integrations are seeded by the CF-1
-- verification pass; their rows are inserted by 0002_integrations.sql.
INSERT INTO sources (id, name, category, docs_url, auth_method, status, limits_note, watch_type) VALUES
  ('krs', 'KRS Open API', 'registry', 'https://api-krs.ms.gov.pl/', 'none', 'connected',
   'Keyless public API of the Polish Ministry of Justice. Lookup by KRS number only (no name search).', 'krs'),
  ('eli', 'ELI (Sejm API)', 'government', 'https://api.sejm.gov.pl/eli/openapi.html', 'none', 'connected',
   'Keyless official Sejm ELI API — legal acts from Dziennik Ustaw / Monitor Polski.', 'eli'),
  ('bzp', 'e-Zamówienia / BZP', 'procurement', 'https://ezamowienia.gov.pl/', 'none', 'connected',
   'Anonymous read, documented limit 30 req/min per IP; client-side cap 25/min in the main stack.', 'bzp'),
  ('rss', 'RSS / Atom feeds', 'news', 'https://www.rssboard.org/rss-specification', 'none', 'connected',
   'Any public RSS 2.0 / Atom feed URL, fetched through the SSRF-guarded fetcher.', 'rss'),
  ('web-fetch', 'Web Fetch (user/provider URLs)', 'web', 'https://github.com/axelgadomski420/RADAR', 'none', 'connected',
   'SSRF-guarded fetch of user-indicated URLs only; Workers fetch has no DNS resolution — see CLOUDFLARE_ARCHITECTURE.md.', 'url');
