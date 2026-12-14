-- RADAR Cloudflare edition (Stage CF-4) — watch adapters for the
-- registry-only sources: Sejm proceedings/votings, dane.gov.pl,
-- GitHub. Three changes:
--  1. watch_targets.type CHECK gains 'sejm', 'dane-gov-pl', 'github'.
--     SQLite cannot alter a CHECK, so the table is rebuilt.
--     D1 TRAP (verified against Cloudflare docs 2026-12-14): D1 always
--     enforces foreign keys, PRAGMA foreign_keys=OFF is ignored, and
--     PRAGMA defer_foreign_keys does NOT stop ON DELETE CASCADE from
--     firing when a parent table is dropped. snapshots and alerts
--     both reference watch_targets ON DELETE CASCADE, so a naive
--     rebuild would silently wipe them. The child rows are therefore
--     backed up first and restored after the swap; the rebuild is
--     written to be safely re-runnable (the test suite re-applies this
--     file over live data and asserts snapshots/alerts survive).
--  2. provider_budget_hours — the hard hourly budget counter (GitHub
--     60 req/h per egress IP unauthenticated). Account-global, not
--     per-organization: the upstream limit is a property of the whole
--     edition. One row per (provider, UTC hour window).
--  3. The three source-registry rows seeded registry-only in 0002 get
--     their watch_type and an updated limits note.

PRAGMA defer_foreign_keys = on;

DROP TABLE IF EXISTS snapshots_cf4_backup;
DROP TABLE IF EXISTS alerts_cf4_backup;
CREATE TABLE snapshots_cf4_backup AS SELECT * FROM snapshots;
CREATE TABLE alerts_cf4_backup AS SELECT * FROM alerts;

CREATE TABLE watch_targets_cf4_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('url','rss','krs','eli','bzp','gdelt','nbp','hackernews','sejm','dane-gov-pl','github')),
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
INSERT INTO watch_targets_cf4_new
  (id, organization_id, type, target_ref, title, schedule_minutes,
   significance_threshold, status, last_run_at, next_run_at, last_hash,
   last_error, created_at)
  SELECT id, organization_id, type, target_ref, title, schedule_minutes,
   significance_threshold, status, last_run_at, next_run_at, last_hash,
   last_error, created_at
  FROM watch_targets;
-- This DROP cascades into snapshots/alerts on D1 (see header) — the
-- backups above are what makes it safe.
DROP TABLE watch_targets;
ALTER TABLE watch_targets_cf4_new RENAME TO watch_targets;
CREATE INDEX watch_targets_due_idx ON watch_targets (status, next_run_at);
CREATE INDEX watch_targets_org_idx ON watch_targets (organization_id, created_at DESC);

INSERT INTO snapshots SELECT * FROM snapshots_cf4_backup;
INSERT INTO alerts SELECT * FROM alerts_cf4_backup;
DROP TABLE snapshots_cf4_backup;
DROP TABLE alerts_cf4_backup;

CREATE TABLE IF NOT EXISTS provider_budget_hours (
  provider TEXT NOT NULL,
  window_start TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, window_start)
);

UPDATE sources SET watch_type = 'sejm',
  limits_note = 'Free, keyless. Live-verified 2026-12-14: /sejm/term, /sejm/term10/votings, /proceedings/{n}, /votings/{n} all HTTP 200; rate-limit headers q=60 per 1 s. Watch adapter since CF-4 (target "<term>" or "<term>/<proceeding>"). Distinct from ELI (/eli). No public Senat API was verified — no Senat row is seeded.'
  WHERE id = 'sejm';
UPDATE sources SET watch_type = 'dane-gov-pl',
  limits_note = 'Free, keyless catalog API v1.4. Live-verified 2026-12-14: /1.4/datasets?q=&sort=-modified and /1.4/datasets/{id} HTTP 200, unknown id 404; no rate-limit headers observed. Watch adapter since CF-4 (target "dataset:<id>" or a search query).'
  WHERE id = 'dane-gov-pl';
UPDATE sources SET watch_type = 'github',
  limits_note = 'REST API. Live-verified 2026-12-14: /repos/{o}/{r}, /releases, /commits, /issues HTTP 200; unauthenticated core limit 60 req/h per egress IP (shared on Workers — other tenants consume the same bucket), a token raises it to 5000/h. Watch adapter since CF-4 with a hard D1 hourly budget guard (default 50/h unauthenticated, GITHUB_HOURLY_BUDGET to override, GITHUB_TOKEN secret to authenticate); exhaustion skips the check with an audit entry.'
  WHERE id = 'github';

PRAGMA defer_foreign_keys = off;
