-- RADAR Cloudflare edition (Stage CF-7) — the self-learning agent
-- pyramid. Design: docs/CF7_PYRAMID_DESIGN.md §4.5 (migration sketch)
-- and §4.3-§4.6. Three kinds of change:
--
--  1. missions / mission_steps are REBUILT (same backup/restore
--     procedure as migrations 0005/0006, including the D1 CASCADE
--     trap: mission_steps references missions ON DELETE CASCADE and
--     D1 ignores PRAGMA foreign_keys=OFF, so both tables are backed
--     up first and restored after the swap) to:
--       * add the step/mission status 'needs_reconciliation' (SALDO
--         PCAFE: an ambiguous external outcome waits for a human
--         instead of being blindly retried — design §4.6 pkt 3);
--       * add mission_steps.agent_tier / model_provider / model_id
--         (the pyramid assignment of a step, §4.4) and
--         guardian_verdict (the SALDO GUARDIAN verdict JSON recorded
--         at the approval gate, §4.2).
--     The rebuild INSERTs name the PRE-0008 column list explicitly,
--     so the file also re-applies cleanly over an already-migrated
--     schema (the new columns then fall back to NULL on re-apply —
--     the same trade-off migrations 0005/0006 accept for their
--     rebuilds; wrangler never re-applies in production).
--
--  2. New tables from the design sketch (§4.5), with the additions the
--     CF-7 build needs and the design names elsewhere: model_calls
--     (the router ledger without prompt content, §3 "Obserwowalność")
--     and execution_tokens (the PCAFE one-time execution token for
--     draft steps, §4.6 pkt 2 — only the SHA-256 hash is stored).
--
--  3. findings is the ONE semantics for step results and report
--     claims (design §4.6 pkt 7): every step result — deterministic
--     or model — lands here with a rule dedupe_key and typed
--     evidence; UNIQUE(org_id, mission_id, dedupe_key) is the dedupe.

PRAGMA defer_foreign_keys = on;

-- ------------------------------------------------------------ backups
DROP TABLE IF EXISTS missions_cf8_backup;
DROP TABLE IF EXISTS mission_steps_cf8_backup;
CREATE TABLE missions_cf8_backup AS SELECT * FROM missions;
CREATE TABLE mission_steps_cf8_backup AS SELECT * FROM mission_steps;

-- ------------------------------------------------------------ missions (rebuilt)
DROP TABLE mission_steps;
DROP TABLE missions;

CREATE TABLE missions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  template_key TEXT,
  template_version INTEGER,
  title TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  input TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','waiting_approval','blocked','done','failed','needs_reconciliation')),
  error TEXT,
  steps_total INTEGER NOT NULL,
  steps_reserved INTEGER NOT NULL DEFAULT 0,
  steps_consumed INTEGER NOT NULL DEFAULT 0,
  budget_day TEXT NOT NULL,
  created_by_key_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  push_terminal_notified_at TEXT,
  push_deliveries_skipped INTEGER NOT NULL DEFAULT 0
);
INSERT INTO missions
  (id, organization_id, template_key, template_version, title, goal, input,
   status, error, steps_total, steps_reserved, steps_consumed, budget_day,
   created_by_key_id, created_at, updated_at, finished_at,
   push_terminal_notified_at, push_deliveries_skipped)
  SELECT id, organization_id, template_key, template_version, title, goal, input,
   status, error, steps_total, steps_reserved, steps_consumed, budget_day,
   created_by_key_id, created_at, updated_at, finished_at,
   push_terminal_notified_at, push_deliveries_skipped
  FROM missions_cf8_backup;
CREATE INDEX missions_org_idx ON missions (organization_id, created_at DESC);
CREATE INDEX missions_status_idx ON missions (status, created_at);

-- ------------------------------------------------------------ mission_steps (rebuilt)
CREATE TABLE mission_steps (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions (id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  step_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('local','provider','external_draft')),
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','waiting_approval','blocked','done','failed','dead','needs_reconciliation')),
  requires_approval INTEGER NOT NULL DEFAULT 0,
  depends_on TEXT NOT NULL DEFAULT '[]',
  input TEXT NOT NULL DEFAULT '{}',
  output TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  decision TEXT CHECK (decision IN ('approved','rejected')),
  decided_at TEXT,
  decided_by_key_id TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  push_notified_at TEXT,
  push_deliveries_skipped INTEGER NOT NULL DEFAULT 0,
  agent_tier TEXT,
  model_provider TEXT,
  model_id TEXT,
  guardian_verdict TEXT
);
INSERT INTO mission_steps
  (id, mission_id, organization_id, seq, step_key, agent_id, kind, title,
   status, requires_approval, depends_on, input, output, error, attempts,
   max_attempts, decision, decided_at, decided_by_key_id, started_at,
   finished_at, created_at, updated_at, push_notified_at, push_deliveries_skipped)
  SELECT id, mission_id, organization_id, seq, step_key, agent_id, kind, title,
   status, requires_approval, depends_on, input, output, error, attempts,
   max_attempts, decision, decided_at, decided_by_key_id, started_at,
   finished_at, created_at, updated_at, push_notified_at, push_deliveries_skipped
  FROM mission_steps_cf8_backup;
CREATE INDEX mission_steps_mission_idx ON mission_steps (mission_id, seq);

DROP TABLE missions_cf8_backup;
DROP TABLE mission_steps_cf8_backup;

-- ------------------------------------------------------------ agent contracts (design §4.3/§4.5)
-- The code registry (src/agents.ts) is the source of truth; rows are
-- registered versions (INSERT OR IGNORE on first use), so a contract
-- change is a new version row, never an in-place edit.
CREATE TABLE IF NOT EXISTS agent_contracts (
  agent_id TEXT NOT NULL,
  version TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('worker','supervisor','coordinator')),
  contract_json TEXT NOT NULL,
  PRIMARY KEY (agent_id, version)
);

-- ------------------------------------------------------------ findings (design §4.5, §4.6 pkt 7)
CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  step_id TEXT,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  detail TEXT,
  severity TEXT NOT NULL CHECK (severity IN ('info','low','medium','high','critical')),
  confidence REAL,
  claim TEXT,
  dedupe_key TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','verified','rejected','conflicted')),
  producer_model TEXT,
  producer_tier TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, mission_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS findings_mission_idx ON findings (org_id, mission_id, created_at);
CREATE INDEX IF NOT EXISTS findings_agent_idx ON findings (org_id, agent_id, created_at);

-- ------------------------------------------------------------ Failure Memory (design §4.5; monolith migration 0005 port)
CREATE TABLE IF NOT EXISTS failures (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  strategy_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  error_class TEXT NOT NULL,
  error_template TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  occurrences INTEGER NOT NULL DEFAULT 1,
  mission_id TEXT,
  model_ref TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (org_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS failures_strategy_idx ON failures (org_id, strategy_key);

CREATE TABLE IF NOT EXISTS failure_attempts (
  id TEXT PRIMARY KEY,
  failure_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  strategy_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS failure_attempts_strategy_idx ON failure_attempts (org_id, strategy_key, outcome);

CREATE TABLE IF NOT EXISTS retry_justifications (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  strategy_key TEXT NOT NULL,
  error_class TEXT NOT NULL,
  justification TEXT NOT NULL,
  failure_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS retry_justifications_lookup_idx ON retry_justifications (org_id, strategy_key, error_class);

-- ------------------------------------------------------------ experiences + learning (design §4.5)
CREATE TABLE IF NOT EXISTS experiences (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  effectiveness REAL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, kind, subject_key)
);
CREATE INDEX IF NOT EXISTS experiences_org_idx ON experiences (org_id, kind, created_at);

CREATE TABLE IF NOT EXISTS learning_proposals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  strategy_key TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'proposed'
    CHECK (stage IN ('proposed','reviewed','tested','approved','deployed','monitored','rolled_back','rejected')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  backtest_json TEXT,
  strategy_version INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS learning_proposals_org_idx ON learning_proposals (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_versions (
  org_id TEXT NOT NULL,
  strategy_key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','stale','rolled_back')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  PRIMARY KEY (org_id, strategy_key, version)
);

-- ------------------------------------------------------------ model budgets, policies, ledger (design §4.4/§4.5)
-- ai_budget_days is ACCOUNT-global (the Workers AI pool is per
-- account, exactly like step_budget_days), keyed by pyramid tier;
-- tier 'reserve' is the 5% reserve, drawable only by the coordinator.
CREATE TABLE IF NOT EXISTS ai_budget_days (
  day TEXT NOT NULL,
  tier TEXT NOT NULL,
  reserved_neurons INTEGER NOT NULL DEFAULT 0,
  used_neurons INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, tier)
);

CREATE TABLE IF NOT EXISTS model_policies (
  org_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  data_class TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','denied')),
  dpa_ref TEXT,
  PRIMARY KEY (org_id, provider, model, data_class)
);

-- Router ledger: one row per model-call outcome (including blocked
-- ones). Prompt CONTENT is never stored — only its SHA-256 hash.
CREATE TABLE IF NOT EXISTS model_calls (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  mission_id TEXT,
  step_id TEXT,
  agent_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  track TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  data_class TEXT NOT NULL,
  est_neurons INTEGER NOT NULL DEFAULT 0,
  actual_neurons INTEGER,
  est_cost_usd REAL,
  status TEXT NOT NULL
    CHECK (status IN ('ok','error','blocked_policy','blocked_budget','blocked_anti_repeat','blocked_no_model')),
  error_class TEXT,
  prompt_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_calls_org_idx ON model_calls (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS model_calls_day_idx ON model_calls (created_at);

-- ------------------------------------------------------------ PCAFE execution tokens (design §4.6 pkt 2)
-- One-time execution permit for an approved external_draft step.
-- Only the SHA-256 hash of the token is stored, bound to the hash of
-- the frozen step package: changing any step parameter after approval
-- changes the package hash and invalidates the token. TTL 5 minutes
-- (SALDO parity). The raw token is shown exactly once, in the
-- approval response; consuming it (POST /v1/execution-tokens/consume)
-- requires presenting the frozen package, whose hash must match —
-- see src/guardian.ts.
CREATE TABLE IF NOT EXISTS execution_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  package_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','used','invalidated','expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS execution_tokens_step_idx ON execution_tokens (step_id, status);

PRAGMA defer_foreign_keys = off;
