-- CORE Cloudflare edition (Stage CF-9) — DREAMS + Mission Control
-- data, plus the pending-approvals surface the CORE PWA master
-- prompt requires. Design: docs/CF9_DREAMS_MISSION_CONTROL_DESIGN.md.
--
-- What this migration adds:
--  1. dream_runs / dream_items / morning_briefs: the nightly,
--     deterministic consolidation cycle. DREAMS produces PROPOSALS
--     ONLY (dream_items behind a human accept gate) and a morning
--     brief; it never applies a change itself (design §0).
--     dream_items.detail_json carries identifiers and counts ONLY —
--     never sensitive fact content, never person profiles (§4.2).
--  2. pending_approvals: the unified confirmation queue. Rows are
--     created for CORE integration calls whose integration is
--     registered with requires_approval = 1; mission-step approvals
--     are NOT duplicated here — they stay in mission_steps (the
--     CF-2/CF-7 gate, GUARDIAN + PCAFE token) and the approvals API
--     surfaces them read-through.
--  3. core_integrations.requires_approval (owner-registered flag).
--  4. core_tool_calls rebuilt with the 'awaiting_approval' status
--     (a gated call parks there until the approval resolves; the
--     rebuild copies every existing row verbatim, same pattern as
--     the 0012 egress rebuild).
--  5. push_deliveries rebuilt so the morning brief can fan out
--     through the CF-6 queue pipeline: event_kind/event_type learn
--     'morning_brief'. morning_briefs gets the same
--     push_deliveries_skipped counter the other event tables carry
--     (migration 0007), so a budget-skipped brief fan-out settles on
--     the brief row exactly like alerts/missions/steps.

-- ------------------------------------------------------------ DREAMS runs
CREATE TABLE dream_runs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  run_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','done','failed','truncated')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  sections_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, run_date)
);
CREATE INDEX dream_runs_org_idx ON dream_runs (organization_id, run_date DESC);

CREATE TABLE dream_items (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES dream_runs (id),
  kind TEXT NOT NULL CHECK (kind IN (
    'memory_conflict','memory_duplicate','person_fact_stale','failure_cluster',
    'learning_candidate','forecast_review','budget_warning','integration_health',
    'audit_exception'
  )),
  title TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','accepted','rejected','expired')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE INDEX dream_items_org_status_idx ON dream_items (organization_id, status, created_at DESC);
CREATE INDEX dream_items_run_idx ON dream_items (run_id, kind);

CREATE TABLE morning_briefs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES dream_runs (id),
  brief_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready','pushed','read','push_unconfigured')),
  body_json TEXT NOT NULL DEFAULT '{}',
  push_deliveries_skipped INTEGER NOT NULL DEFAULT 0,
  pushed_at TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, brief_date)
);
CREATE INDEX morning_briefs_org_idx ON morning_briefs (organization_id, brief_date DESC);

-- ------------------------------------------------------------ pending approvals
CREATE TABLE pending_approvals (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('integration_call')),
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
CREATE INDEX pending_approvals_org_idx ON pending_approvals (organization_id, status, created_at DESC);
CREATE INDEX pending_approvals_tool_call_idx ON pending_approvals (tool_call_id);

-- ------------------------------------------------------------ integration approval flag
ALTER TABLE core_integrations ADD COLUMN requires_approval INTEGER NOT NULL DEFAULT 0;

-- ------------------------------------------------------------ core_tool_calls rebuild ('awaiting_approval')
CREATE TABLE core_tool_calls_cf13_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT,
  integration_id TEXT NOT NULL REFERENCES core_integrations (id),
  session_id TEXT,
  tool_name TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','queued','running','completed','failed','timeout','blocked','awaiting_approval')),
  http_status INTEGER,
  response_excerpt TEXT,
  error_code TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO core_tool_calls_cf13_new SELECT * FROM core_tool_calls;
DROP TABLE core_tool_calls;
ALTER TABLE core_tool_calls_cf13_new RENAME TO core_tool_calls;
CREATE INDEX core_tool_calls_org_idx ON core_tool_calls (organization_id, created_at DESC);
CREATE INDEX core_tool_calls_session_idx ON core_tool_calls (session_id, created_at ASC);

-- ------------------------------------------------------------ push_deliveries rebuild ('morning_brief')
CREATE TABLE push_deliveries_cf13_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('watch_alert', 'mission', 'mission_step', 'morning_brief')),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('watch_alert', 'mission_completed', 'mission_failed', 'approval_required', 'morning_brief')),
  subscription_id TEXT NOT NULL,
  endpoint_host TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'gone', 'failed', 'dead', 'budget_skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  response_code INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT
);
INSERT INTO push_deliveries_cf13_new SELECT * FROM push_deliveries;
DROP TABLE push_deliveries;
ALTER TABLE push_deliveries_cf13_new RENAME TO push_deliveries;
CREATE INDEX push_deliveries_org_idx ON push_deliveries (organization_id, created_at DESC);
CREATE INDEX push_deliveries_event_idx ON push_deliveries (event_kind, event_id);
CREATE INDEX push_deliveries_status_idx ON push_deliveries (status, created_at);
