-- RADAR Phase 3 — NEXUS (DATABASE.md §2.4, §2.7): agents registry, models,
-- model_calls ledger, budgets, approvals, experiments (controlled learning),
-- planning strategies, organization autonomy settings.
-- Seed data is system data only (agent runtime statuses from ROADMAP §5,
-- permissions) — no fake product data.

-- ---------- agents registry (runtime state; contracts live in code) ----------
CREATE TABLE agents (
  id text PRIMARY KEY,
  version text NOT NULL DEFAULT '1.0.0',
  role text NOT NULL DEFAULT '',
  runtime_status text NOT NULL DEFAULT 'planned' CHECK (runtime_status IN ('active','skeleton','planned')),
  provider_phase int,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO agents (id, role, runtime_status, provider_phase) VALUES
  ('ORCHESTRATOR','Mission coordinator','active',NULL),
  ('PLANNER','Planning and strategy','active',NULL),
  ('SEARCH','Multi-source search','skeleton',4),
  ('WEB','Web fetch and extraction','planned',4),
  ('SOCIAL','Social intelligence (own accounts)','planned',6),
  ('BUSINESS','Companies and Polish registries','planned',4),
  ('MARKET','Market and competition','planned',4),
  ('PRICE','Prices','planned',4),
  ('DEEP_RESEARCH','Deep research','planned',4),
  ('DOCUMENTS','User documents','planned',5),
  ('VISION','Images','planned',5),
  ('VERIFY','Verification (NEXUS VERIFY)','skeleton',4),
  ('CRITIC','Critique','active',NULL),
  ('MEMORY','Knowledge memory (RADAR KNOWLEDGE)','skeleton',5),
  ('WATCH','Monitoring (RADAR WATCH)','planned',6),
  ('LEARNING','Controlled learning','active',NULL),
  ('SECURITY','Security policy checks','active',NULL);

-- ---------- models + ledger (MODEL_ROUTING §3/§4/§9) ----------
CREATE TABLE models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  model_ref text NOT NULL,
  capabilities jsonb NOT NULL DEFAULT '{}',
  pricing jsonb NOT NULL DEFAULT '{}',
  context_window int,
  last_seen_at timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model_ref)
);

CREATE TABLE model_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id uuid,
  agent_id text,
  model_id uuid REFERENCES models(id) ON DELETE SET NULL,
  provider text NOT NULL,
  model_ref text,
  purpose text NOT NULL,
  strategy_stage text NOT NULL DEFAULT 'free' CHECK (strategy_stage IN ('free','validation','critic','premium')),
  tokens_in int NOT NULL DEFAULT 0,
  tokens_out int NOT NULL DEFAULT 0,
  cost_amount numeric(14,6) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  latency_ms int NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('succeeded','failed','blocked_budget','not_configured')),
  error_code text,
  selection_reason text,
  prompt_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX model_calls_org_idx ON model_calls (organization_id, created_at DESC);
CREATE INDEX model_calls_mission_idx ON model_calls (mission_id);

CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  model_call_id uuid REFERENCES model_calls(id) ON DELETE SET NULL,
  iterations int NOT NULL DEFAULT 1,
  tokens_in int NOT NULL DEFAULT 0,
  tokens_out int NOT NULL DEFAULT 0,
  cost_amount numeric(14,6) NOT NULL DEFAULT 0,
  latency_ms int NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('succeeded','failed','blocked','cancelled')),
  output jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_runs_task_idx ON agent_runs (task_id, created_at);

-- ---------- budgets (hard stops; an agent can never raise its own) ----------
CREATE TABLE budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('org','user','mission','agent')),
  scope_ref text NOT NULL DEFAULT '',
  period text NOT NULL DEFAULT 'monthly' CHECK (period IN ('monthly','mission','total')),
  limit_amount numeric(14,4) NOT NULL CHECK (limit_amount >= 0),
  currency text NOT NULL DEFAULT 'USD',
  spent numeric(14,6) NOT NULL DEFAULT 0,
  hard_stop boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, scope, scope_ref, period)
);
CREATE INDEX budgets_org_idx ON budgets (organization_id, scope);

-- ---------- approvals (approval engine base, SECURITY §7) ----------
CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id uuid,
  task_id uuid REFERENCES tasks(id) ON DELETE CASCADE,
  action_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  requested_by text NOT NULL DEFAULT 'agent',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_note text,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id)
);
CREATE INDEX approvals_org_idx ON approvals (organization_id, status, created_at DESC);
CREATE INDEX approvals_mission_idx ON approvals (mission_id, task_id);

-- ---------- controlled learning: experiments + planning strategies ----------
CREATE TABLE experiments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  hypothesis text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'planning_strategy',
  config jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected','applied','rolled_back')),
  results jsonb,
  cost_amount numeric(14,6) NOT NULL DEFAULT 0,
  risk text NOT NULL DEFAULT '',
  rollback_plan text NOT NULL DEFAULT '',
  proposed_by text NOT NULL DEFAULT 'LEARNING',
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX experiments_org_idx ON experiments (organization_id, status, created_at DESC);

CREATE TABLE planning_strategies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  version int NOT NULL,
  config jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','rolled_back')),
  source_experiment_id uuid,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, version),
  FOREIGN KEY (organization_id, source_experiment_id) REFERENCES experiments (organization_id, id) ON DELETE SET NULL
);
CREATE INDEX planning_strategies_org_idx ON planning_strategies (organization_id, version DESC);

-- ---------- organization autonomy + kill switch (SECURITY §7) ----------
CREATE TABLE organization_settings (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  autonomy_level int NOT NULL DEFAULT 2 CHECK (autonomy_level >= 0 AND autonomy_level <= 5),
  kill_switch boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- missions/tasks extensions ----------
ALTER TABLE missions ADD COLUMN report jsonb;
ALTER TABLE missions ADD COLUMN started_at timestamptz;

ALTER TABLE tasks ADD COLUMN step_key text;
ALTER TABLE tasks ADD COLUMN step_order int NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN blocked_reason text;
-- widen the status CHECK to the Phase 3 task lifecycle
DO $$
DECLARE cname text;
BEGIN
  SELECT conname INTO cname FROM pg_constraint
   WHERE conrelid = 'tasks'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE tasks DROP CONSTRAINT %I', cname);
  END IF;
END $$;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check CHECK (status IN
  ('queued','running','succeeded','failed','cancelled','blocked','awaiting_approval','skipped'));

-- ---------- permissions for Phase 3 (system seed) ----------
INSERT INTO permissions (code) VALUES
  ('mission:run'),('agent:read'),('model:read'),('usage:read'),('usage:manage'),
  ('approval:decide'),('learning:propose'),('learning:decide'),('security:killswitch')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE r.name = 'owner' AND p.code IN
    ('mission:run','agent:read','model:read','usage:read','usage:manage','approval:decide','learning:propose','learning:decide','security:killswitch');
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE r.name = 'admin' AND p.code IN
    ('mission:run','agent:read','model:read','usage:read','usage:manage','approval:decide','learning:propose','learning:decide');
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE r.name = 'member' AND p.code IN
    ('mission:run','agent:read','model:read','usage:read','learning:propose');
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE r.name = 'viewer' AND p.code IN ('agent:read','model:read');
