-- RADAR Cloudflare edition (Stage CF-5) — watch adapters for
-- Wikidata, Wikipedia and EUR-Lex (CELLAR SPARQL). Two changes:
--  1. watch_targets.type CHECK gains 'wikidata', 'wikipedia',
--     'eur-lex'. Same table-rebuild procedure as migration 0005,
--     including the D1 CASCADE trap: snapshots/alerts reference
--     watch_targets ON DELETE CASCADE and D1 ignores
--     PRAGMA foreign_keys=OFF, so child rows are backed up first and
--     restored after the swap. The rebuild is safely re-runnable
--     (the test suite re-applies this file over live data and asserts
--     snapshots/alerts survive).
--  2. Source-registry updates from the CF-5 live verification
--     (2026-12-14, evidence in docs/RADAR_AUTONOMY_AUDIT.md §11):
--     wikidata/wikipedia rows gain their watch_type; the EUR-Lex row
--     is DOWNGRADED connected -> unstable with the measured reasons
--     (SPARQL literal pattern match on cdm:work_id_document returns
--     0 rows for an existing CELEX; STR()/CONTAINS() scans take
--     52-57 s; CELLAR REST /resource/celex/{id} redirects to a
--     62 MB full-object RDF). No new tables — adapter configuration
--     lives in watch_targets.target_ref, as with CF-4.

PRAGMA defer_foreign_keys = on;

DROP TABLE IF EXISTS snapshots_cf5_backup;
DROP TABLE IF EXISTS alerts_cf5_backup;
CREATE TABLE snapshots_cf5_backup AS SELECT * FROM snapshots;
CREATE TABLE alerts_cf5_backup AS SELECT * FROM alerts;

CREATE TABLE watch_targets_cf5_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('url','rss','krs','eli','bzp','gdelt','nbp','hackernews','sejm','dane-gov-pl','github','wikidata','wikipedia','eur-lex')),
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
INSERT INTO watch_targets_cf5_new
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
ALTER TABLE watch_targets_cf5_new RENAME TO watch_targets;
CREATE INDEX watch_targets_due_idx ON watch_targets (status, next_run_at);
CREATE INDEX watch_targets_org_idx ON watch_targets (organization_id, created_at DESC);

INSERT INTO snapshots SELECT * FROM snapshots_cf5_backup;
INSERT INTO alerts SELECT * FROM alerts_cf5_backup;
DROP TABLE snapshots_cf5_backup;
DROP TABLE alerts_cf5_backup;

UPDATE sources SET watch_type = 'wikidata',
  limits_note = 'Free, keyless Action API (wbgetentities, one request per check). Live-verified 2026-12-14: Q270 labels/descriptions/claims/sitelinks HTTP 200 (~265 KB raw, 391 statements — snapshots keep canonical mainsnak values only); an unknown QID returns HTTP 200 with a "missing" marker, checked explicitly. Watch adapter since CF-5 (target "<QID>" or "<QID>#P<id>,P<id>"). Wikimedia fair use: descriptive User-Agent with an operator contact slot (placeholder until deployment), no key.'
  WHERE id = 'wikidata';
UPDATE sources SET watch_type = 'wikipedia',
  limits_note = 'Free, keyless MediaWiki Action API. Live-verified 2026-12-14: one request carries prop=revisions|categories (plus extracts in #content mode); latest revision of pl "Warszawa" HTTP 200; missing pages return a "missing" marker, checked explicitly. Watch adapter since CF-5 (target "[lang:]Title" — default lang pl — or "[lang:]Title#content"). Wikimedia fair use as for Wikidata.'
  WHERE id = 'wikipedia';
UPDATE sources SET status = 'unstable', watch_type = 'eur-lex',
  limits_note = 'Free, keyless SPARQL endpoint of the EU Publications Office. DOWNGRADED to unstable in CF-5 on live evidence (2026-12-14): subject-bound queries answer in ~0.55-0.8 s, but a literal pattern match on cdm:work_id_document returns 0 rows for an existing CELEX (false negative), STR()/CONTAINS() filter scans take 52.6 s / 57.1 s, and CELLAR REST /resource/celex/{celex} redirects to a 62,364,518-byte full-object RDF (26.3 s) — over this stack''s 2 MB response cap. A direct CELEX watch mode is therefore NOT implemented; the CF-5 adapter runs user-supplied SPARQL SELECT templates only (LIMIT <= 1000 mandatory, update/SERVICE keywords rejected, 20 s adapter timeout). Result format negotiated via the Accept header (format= answered 406 in CF-1, 200 once in CF-5 — inconsistent).'
  WHERE id = 'eur-lex-cellar';

PRAGMA defer_foreign_keys = off;
