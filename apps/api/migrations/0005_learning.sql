-- RADAR Learning Engine (master prompt §6; RADAR_AUTONOMY_AUDIT §7.3-7.4):
-- Failure Memory with a deterministic fingerprint, solution attempts
-- (failed attempts are first-class data), hypotheses, layered memory with
-- an anonymized global layer, executable regression cases generated from
-- resolved failures, and mission user feedback. Additive only.

-- ---------- Failure Memory ----------
CREATE TABLE failures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Deterministic hash: agent + step_key + error class + normalized context
  -- signature. Computed from sanitized data only (no user content, no
  -- secrets/PII values) — see @radar/agents learning.ts.
  fingerprint text NOT NULL,
  agent_id text NOT NULL,
  step_key text,
  strategy_key text NOT NULL,
  error_class text NOT NULL,
  description text NOT NULL DEFAULT '',
  context jsonb NOT NULL DEFAULT '{}',
  root_cause text,
  root_cause_status text NOT NULL DEFAULT 'unknown' CHECK (root_cause_status IN ('unknown','hypothesis','confirmed')),
  environment jsonb NOT NULL DEFAULT '{}',
  system_version text NOT NULL DEFAULT '',
  model_ref text,
  mission_id uuid,
  task_id uuid,
  cycle_state text NOT NULL DEFAULT 'detected' CHECK (cycle_state IN
    ('detected','classified','reproduced','root_cause','hypotheses',
     'solution_proposed','verified','regression_created','resolved','monitored')),
  solution text,
  retry_justification text,
  retry_justified_by uuid REFERENCES users(id),
  retry_justified_at timestamptz,
  occurrence_count int NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  total_cost_amount numeric(14,6) NOT NULL DEFAULT 0,
  total_duration_ms int NOT NULL DEFAULT 0,
  confidence numeric(4,3),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL,
  UNIQUE (organization_id, fingerprint),
  UNIQUE (organization_id, id)
);
CREATE INDEX failures_org_state_idx ON failures (organization_id, cycle_state, last_seen_at DESC);
CREATE INDEX failures_org_strategy_idx ON failures (organization_id, strategy_key);
CREATE INDEX failures_mission_idx ON failures (mission_id);

-- ---------- Solution attempts: EVERY attempt, including ineffective ones ----------
CREATE TABLE failure_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  failure_id uuid NOT NULL,
  strategy_key text NOT NULL,
  strategy text NOT NULL DEFAULT '',
  outcome text NOT NULL CHECK (outcome IN ('succeeded','failed','partial','abandoned')),
  evidence jsonb NOT NULL DEFAULT '{}',
  duration_ms int NOT NULL DEFAULT 0,
  cost_amount numeric(14,6) NOT NULL DEFAULT 0,
  actor text NOT NULL DEFAULT 'system' CHECK (actor IN ('system','user')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, failure_id) REFERENCES failures (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id)
);
CREATE INDEX failure_attempts_failure_idx ON failure_attempts (failure_id, created_at);
CREATE INDEX failure_attempts_strategy_idx ON failure_attempts (organization_id, strategy_key, outcome);

-- ---------- Hypotheses (false hypotheses are measured, not hidden) ----------
CREATE TABLE failure_hypotheses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  failure_id uuid NOT NULL,
  text text NOT NULL,
  provenance text NOT NULL DEFAULT 'user' CHECK (provenance IN ('user','rule_based','system')),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','rejected','confirmed')),
  created_by uuid REFERENCES users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, failure_id) REFERENCES failures (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id)
);
CREATE INDEX failure_hypotheses_failure_idx ON failure_hypotheses (failure_id, created_at);

-- ---------- Layered memory ----------
-- organization_id is mandatory for every layer except global_engineering,
-- which must have NONE (anonymized records only, written via user approval).
CREATE TABLE memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  layer text NOT NULL CHECK (layer IN
    ('agent','task','workflow','project','global_engineering','failure','strategy','user_feedback')),
  kind text NOT NULL DEFAULT '',
  subject_key text NOT NULL,
  content jsonb NOT NULL DEFAULT '{}',
  provenance text NOT NULL DEFAULT 'system',
  source_failure_id uuid,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((layer = 'global_engineering') = (organization_id IS NULL)),
  FOREIGN KEY (organization_id, source_failure_id) REFERENCES failures (organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, id)
);
CREATE INDEX memories_org_layer_idx ON memories (organization_id, layer, created_at DESC);
CREATE INDEX memories_global_idx ON memories (layer, created_at DESC) WHERE organization_id IS NULL;

-- ---------- Regression cases: executable data cases generated from failures ----------
-- These are DATA scenarios (step definition + expected outcome) executed by
-- the regression harness against the deterministic local step executor.
-- They are not generated code and are never described as such.
CREATE TABLE regression_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  failure_id uuid NOT NULL,
  name text NOT NULL,
  agent_id text NOT NULL,
  step_key text,
  step_definition jsonb NOT NULL,
  expected jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  last_run_status text CHECK (last_run_status IN ('pass','fail')),
  last_run_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, failure_id) REFERENCES failures (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id)
);
CREATE INDEX regression_cases_org_idx ON regression_cases (organization_id, status, created_at DESC);

CREATE TABLE regression_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  case_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pass','fail')),
  detail jsonb NOT NULL DEFAULT '{}',
  ran_by text NOT NULL DEFAULT 'user',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, case_id) REFERENCES regression_cases (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX regression_runs_case_idx ON regression_runs (case_id, created_at DESC);

-- ---------- Mission user feedback (user_feedback memory layer source) ----------
CREATE TABLE mission_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  rating text NOT NULL CHECK (rating IN ('useful','not_useful')),
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, mission_id, user_id)
);
CREATE INDEX mission_feedback_mission_idx ON mission_feedback (mission_id);

-- ---------- permissions for the Learning Engine ----------
INSERT INTO permissions (code) VALUES ('learning:read') ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE p.code = 'learning:read' AND r.name IN ('owner','admin','member','viewer');
