-- RADAR Cloudflare edition (Stage CF-8b) — Brain Core: tasks,
-- feedback, organizational memory and the FORECAST layer.
-- Design: docs/CF8_BRAIN_DESIGN.md §3.3-§3.7, §3.9 plus the owner's
-- 2026-12-15 FORECAST directive (predict consequences and
-- probabilities before execution; settle the prediction against the
-- real outcome reported by feedback).
--
-- brain_forecasts is FROZEN at creation: the prediction columns
-- (outcomes / consequences / risks / hash) are protected by the
-- triggers at the bottom of this file — any UPDATE touching them
-- aborts. Settlement writes ONLY the settlement columns
-- (status, settled_outcome_key, brier_score, settled_at) and only
-- while the forecast is still open. A forecast can therefore never
-- be edited backwards to look more accurate than it was.

CREATE TABLE brain_tasks (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  api_key_id TEXT NOT NULL,
  mission_id TEXT UNIQUE,
  contract_version TEXT NOT NULL DEFAULT 'radar-brain/1',
  template_key TEXT NOT NULL,
  template_version INTEGER NOT NULL,
  goal TEXT NOT NULL,
  input_json TEXT NOT NULL,
  input_data_class TEXT NOT NULL DEFAULT 'public',
  person_links_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'created',
  result_json TEXT,
  error_code TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (organization_id, api_key_id, idempotency_key)
);
CREATE INDEX brain_tasks_org_idx ON brain_tasks (organization_id, created_at DESC);
CREATE INDEX brain_tasks_app_idx ON brain_tasks (application_id, created_at DESC);

CREATE TABLE brain_feedback (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  api_key_id TEXT NOT NULL,
  brain_task_id TEXT NOT NULL REFERENCES brain_tasks (id),
  outcome TEXT NOT NULL CHECK (outcome IN ('success','partial','failure')),
  outcome_code TEXT,
  actual_result_json TEXT,
  person_updates_json TEXT NOT NULL DEFAULT '[]',
  observed_at TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, api_key_id, idempotency_key)
);
CREATE INDEX brain_feedback_task_idx ON brain_feedback (organization_id, brain_task_id, created_at DESC);

CREATE TABLE brain_memories (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  content_json TEXT NOT NULL,
  confidence REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','active','superseded','contested','stale','deleted')),
  source_kind TEXT NOT NULL,
  source_application_id TEXT,
  source_ref TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  review_after TEXT,
  superseded_by TEXT REFERENCES brain_memories (id)
);
-- One CURRENT (active or proposed) memory per (org, kind, subject);
-- superseded history is kept, so the uniqueness must be partial —
-- a plain UNIQUE would make versioning impossible.
CREATE UNIQUE INDEX brain_memories_one_current_idx
  ON brain_memories (organization_id, kind, subject_key)
  WHERE status IN ('active','proposed');
CREATE INDEX brain_memories_org_idx ON brain_memories (organization_id, status, updated_at DESC);

CREATE TABLE brain_forecasts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  brain_task_id TEXT NOT NULL UNIQUE REFERENCES brain_tasks (id),
  task_type TEXT NOT NULL,
  outcomes_json TEXT NOT NULL,
  consequences_json TEXT NOT NULL,
  risks_json TEXT NOT NULL,
  forecast_hash TEXT NOT NULL,
  calibration_status TEXT NOT NULL DEFAULT 'insufficient_data'
    CHECK (calibration_status IN ('insufficient_data','tracking')),
  history_sample INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled')),
  settled_outcome_key TEXT,
  brier_score REAL,
  settled_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX brain_forecasts_org_type_idx ON brain_forecasts (organization_id, task_type, status);

-- Freeze triggers: the prediction itself is immutable. Settlement is
-- the only UPDATE ever issued against this table and it names only
-- settlement columns, so these triggers never fire for it.
CREATE TRIGGER brain_forecasts_freeze_outcomes
BEFORE UPDATE OF outcomes_json ON brain_forecasts
BEGIN
  SELECT RAISE(ABORT, 'brain_forecasts outcomes are frozen at creation');
END;
CREATE TRIGGER brain_forecasts_freeze_consequences
BEFORE UPDATE OF consequences_json ON brain_forecasts
BEGIN
  SELECT RAISE(ABORT, 'brain_forecasts consequences are frozen at creation');
END;
CREATE TRIGGER brain_forecasts_freeze_risks
BEFORE UPDATE OF risks_json ON brain_forecasts
BEGIN
  SELECT RAISE(ABORT, 'brain_forecasts risks are frozen at creation');
END;
CREATE TRIGGER brain_forecasts_freeze_hash
BEFORE UPDATE OF forecast_hash ON brain_forecasts
BEGIN
  SELECT RAISE(ABORT, 'brain_forecasts hash is frozen at creation');
END;
