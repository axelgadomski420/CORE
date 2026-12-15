-- ============================================================ CF-10a
-- RELIABILITY CORE — measurement and gates (design
-- docs/CF10_RELIABILITY_DESIGN.md §2, §3, §7, §9).
--
-- claim_verifications: the deterministic post-model verdict per
--   claim (citation found in the snapshot? numbers recomputed?)
--   — §2. A claim whose citation is absent from the fetched
--   snapshot is blocked, never "probably fine".
-- reliability_policies: versioned per-task-type thresholds —
--   min_confidence (NULL = no automatic acceptance, open tasks),
--   consensus mode, the daily full-consensus cap and the error
--   budget rate. Owner decisions (§13 of the design) change these
--   by inserting a new version, never by editing history.
-- calibration_buckets + reliability_resolutions: calibration is
--   measured from resolutions (system confidence vs the actual
--   outcome). Buckets are the aggregates the scorecard reads;
--   resolutions are the event log the 30-day error-budget window
--   needs (buckets alone cannot do windows).
-- error_budgets: per-agent overrides of window/rate (defaults
--   live in reliability_policies).
-- autonomy_levels: the trust ladder per agent
--   (auto -> assisted -> draft_only -> suspended) with the clean
--   streak used by the recovery rule.
-- kill_switches: scope 'global' (scope_id = organization id) or
--   'agent' (scope_id = '<org>:<agent_id>'); engaging either is
--   an audited event, lifting the global one is a human act.
CREATE TABLE claim_verifications (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  finding_id TEXT,
  claim_key TEXT NOT NULL,
  citation_status TEXT NOT NULL CHECK (citation_status IN ('found','not_found','no_citation','not_applicable')),
  recompute_status TEXT NOT NULL CHECK (recompute_status IN ('match','mismatch','not_applicable')),
  verdict TEXT NOT NULL CHECK (verdict IN ('pass','warn','block')),
  detail_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT NOT NULL
);
CREATE INDEX claim_verifications_org_idx ON claim_verifications (org_id, checked_at DESC);

CREATE TABLE reliability_policies (
  org_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  min_confidence REAL,
  consensus_mode TEXT NOT NULL DEFAULT 'reduced' CHECK (consensus_mode IN ('none','reduced','full')),
  full_consensus_daily_limit INTEGER NOT NULL DEFAULT 10,
  max_error_rate REAL NOT NULL DEFAULT 0.10,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, task_type, version)
);

CREATE TABLE calibration_buckets (
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  bucket REAL NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, agent_id, task_type, bucket)
);

CREATE TABLE reliability_resolutions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  confidence REAL,
  correct INTEGER NOT NULL CHECK (correct IN (0,1)),
  caught_before_effect INTEGER NOT NULL DEFAULT 0 CHECK (caught_before_effect IN (0,1)),
  source TEXT NOT NULL DEFAULT 'feedback',
  created_at TEXT NOT NULL
);
CREATE INDEX reliability_resolutions_window_idx ON reliability_resolutions (org_id, agent_id, task_type, created_at DESC);

CREATE TABLE error_budgets (
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  window_days INTEGER NOT NULL DEFAULT 30,
  max_error_rate REAL NOT NULL DEFAULT 0.10,
  PRIMARY KEY (org_id, agent_id, task_type)
);

CREATE TABLE autonomy_levels (
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'auto' CHECK (level IN ('auto','assisted','draft_only','suspended')),
  clean_streak INTEGER NOT NULL DEFAULT 0,
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  reason TEXT,
  PRIMARY KEY (org_id, agent_id)
);

CREATE TABLE kill_switches (
  scope TEXT NOT NULL CHECK (scope IN ('global','agent')),
  scope_id TEXT NOT NULL,
  engaged INTEGER NOT NULL DEFAULT 0 CHECK (engaged IN (0,1)),
  engaged_by TEXT,
  reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, scope_id)
);
