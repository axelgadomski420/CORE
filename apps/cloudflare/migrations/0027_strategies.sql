-- CORE Cloudflare edition (CF-24) — STRATEGY + FORECAST layer
-- (owner directive 2026-12-15: "naucz CORE kombinowania" + the
-- prediction extension of the same day). Design:
-- docs/CF24_STRATEGY_DESIGN.md.
--
--  1. strategy_runs: one row per mission — the strategy memory.
--     The plan (variants considered, their estimates and the
--     frozen outcome forecasts) is written at planning time; the
--     outcome columns are settled by finalizeMission from real
--     executor data (attempts, llmOptimizer telemetry by run_id,
--     VERIFY finding verdicts). quality_score stays NULL when a
--     mission produced no decided findings — absence of data is
--     never rendered as zero quality.
--  2. strategy_variants: the variant registry per organization
--     and task type (balanced / cheap_first / verified to start).
--     touches_rules = 1 marks a variant whose promotion may ONLY
--     travel the learning_proposals gate; the executor refuses
--     every other activation path for such rows.
--  3. strategy_forecasts: frozen predictions of the strategy
--     layer (pool_exhaustion / mission_outcome / step_failure /
--     load_pattern), settled deterministically with a Brier score
--     — the BRAIN forecast pattern (migration 0010) applied to
--     operations. A forecast whose history sample is below the
--     minimum carries abstained = 1 and NO probability: the layer
--     says "za mało danych" instead of inventing a number.
--  4. context_cache: the CF-18 context pack's stable sections
--     (L1 brief, L2 LEARN deltas) cached per organization with a
--     source version tag and a TTL; hits are counted on the row
--     so the admin surface reports measured savings, not claims.
--  5. pending_approvals rebuild: kind gains 'mission_plan' — a
--     large mission's plan is a human decision like a number
--     order (pattern of migration 0015). The mission stays
--     'queued' and unstarted until the plan is approved.

-- ------------------------------------------------------------ strategy runs
CREATE TABLE IF NOT EXISTS strategy_runs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  chosen_variant TEXT NOT NULL DEFAULT 'balanced',
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned','held_for_approval','deferred','running','done','failed')),
  plan_json TEXT NOT NULL DEFAULT '{}',
  shadow_json TEXT NOT NULL DEFAULT '[]',
  planned_start_at TEXT,
  steps_total INTEGER NOT NULL DEFAULT 0,
  attempts_total INTEGER,
  est_cost_usd REAL,
  est_value_usd REAL,
  duration_ms INTEGER,
  quality_score REAL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (organization_id, mission_id)
);
CREATE INDEX IF NOT EXISTS idx_strategy_runs_org_type ON strategy_runs (organization_id, task_type, created_at);
CREATE INDEX IF NOT EXISTS idx_strategy_runs_org_status ON strategy_runs (organization_id, status, created_at);

-- ------------------------------------------------------------ strategy variants
CREATE TABLE IF NOT EXISTS strategy_variants (
  organization_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  variant_key TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'shadow' CHECK (status IN ('active','shadow','retired')),
  touches_rules INTEGER NOT NULL DEFAULT 0 CHECK (touches_rules IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, task_type, variant_key)
);

-- ------------------------------------------------------------ strategy forecasts
CREATE TABLE IF NOT EXISTS strategy_forecasts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  forecast_type TEXT NOT NULL
    CHECK (forecast_type IN ('pool_exhaustion','mission_outcome','step_failure','load_pattern')),
  subject_key TEXT NOT NULL,
  mission_id TEXT,
  prediction_json TEXT NOT NULL DEFAULT '{}',
  abstained INTEGER NOT NULL DEFAULT 0 CHECK (abstained IN (0,1)),
  calibration_status TEXT NOT NULL DEFAULT 'insufficient_data'
    CHECK (calibration_status IN ('tracking','insufficient_data')),
  history_sample INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled')),
  actual_json TEXT,
  brier_score REAL,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_strategy_forecasts_org_type ON strategy_forecasts (organization_id, forecast_type, status, created_at);
CREATE INDEX IF NOT EXISTS idx_strategy_forecasts_mission ON strategy_forecasts (mission_id, status);

-- ------------------------------------------------------------ context cache (CF-18 sections L1/L2)
CREATE TABLE IF NOT EXISTS context_cache (
  organization_id TEXT NOT NULL,
  section TEXT NOT NULL,
  version_tag TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  hits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, section)
);

-- ------------------------------------------------------------ pending_approvals: mission_plan kind
CREATE TABLE pending_approvals_cf24_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('integration_call','number_order','mission_plan')),
  title TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  integration_id TEXT REFERENCES core_integrations (id),
  tool_call_id TEXT REFERENCES core_tool_calls (id),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected','executed','failed')),
  decision TEXT CHECK (decision IN ('approved','rejected')),
  decided_at TEXT,
  decided_by_key_id TEXT,
  execution_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO pending_approvals_cf24_new (id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, decision, decided_at, decided_by_key_id, execution_json, created_at, updated_at)
  SELECT id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, decision, decided_at, decided_by_key_id, execution_json, created_at, updated_at
  FROM pending_approvals;
DROP TABLE pending_approvals;
ALTER TABLE pending_approvals_cf24_new RENAME TO pending_approvals;
CREATE INDEX pending_approvals_org_idx ON pending_approvals (organization_id, status, created_at DESC);
CREATE INDEX pending_approvals_tool_call_idx ON pending_approvals (tool_call_id);
