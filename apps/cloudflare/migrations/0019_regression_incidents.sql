-- ============================================================ CF-10c
-- REGRESSION CASES, ROLLOUTS, INCIDENTS (design §4, §5, §10).
--
-- regression_cases: every resolved failure becomes data — a
--   frozen (sanitized) input plus an expectation. The set only
--   grows; removal is a human decision recorded in the audit.
-- regression_runs: one execution of the set (proposal gate, night
--   rotation, manual) with the failing case ids named.
-- change_rollouts: shadow -> canary -> promoted | rolled_back
--   for strategy/policy changes, with the comparison metrics that
--   justified the decision. Automatic rollback flips the phase —
--   it never rewrites history.
-- incidents: a post-facto error as an organizational event,
--   distinct from a technical failure: what reached a recipient,
--   how it was detected, the cause category (closed set;
--   'unknown' is allowed and honest) and the preventive rule. An
--   incident cannot close without a preventive rule or an
--   explicit accepted-risk decision by a human.
CREATE TABLE regression_cases (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  failure_fingerprint TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('failure','property_counterexample','manual')),
  input_json TEXT NOT NULL DEFAULT '{}',
  expectation_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  created_at TEXT NOT NULL
);
CREATE INDEX regression_cases_org_idx ON regression_cases (org_id, status, created_at);

CREATE TABLE regression_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  proposal_id TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0,
  failed_cases_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX regression_runs_org_idx ON regression_runs (org_id, created_at DESC);

CREATE TABLE change_rollouts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  strategy_key TEXT NOT NULL,
  from_version TEXT,
  to_version TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'shadow' CHECK (phase IN ('shadow','canary','promoted','rolled_back')),
  sample_pct INTEGER NOT NULL DEFAULT 10,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'running',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX change_rollouts_org_idx ON change_rollouts (org_id, strategy_key, created_at DESC);

CREATE TABLE incidents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  task_id TEXT,
  finding_id TEXT,
  failure_fingerprint TEXT,
  detected_via TEXT NOT NULL,
  cause_category TEXT NOT NULL DEFAULT 'unknown' CHECK (cause_category IN ('model_error','source_error','spec_ambiguity','validator_gap','consensus_correlated','stale_data','budget_pressure','platform','unknown')),
  impact TEXT,
  preventive_rule TEXT,
  regression_case_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','accepted_risk')),
  created_at TEXT NOT NULL,
  closed_at TEXT,
  closed_by TEXT,
  close_reason TEXT
);
CREATE INDEX incidents_org_idx ON incidents (org_id, status, created_at DESC);
