-- RADAR Stage 6 — MODEL ROUTER expansion (MODEL_ROUTING.md, audit §7.5,
-- SALDO pattern S11 keep+improve, own implementation):
-- per-model data policies with an operator approval register (DPA basis),
-- budget limits extended to the per-model level (budgets is the single
-- budget_limits table: org/user/mission/agent/model), benchmark results,
-- a ledger status for policy blocks, and budget-threshold alerts reusing
-- the Stage 5 alerts table (watch_id becomes optional for non-watch
-- alerts; dedupe stays unique per organization).

-- ---------- per-model data policies (operator decision register) ----------
-- One row per (organization, provider, model). The DEFAULT is restrictive:
-- no row (or a row that is not `approved`) means the model may only receive
-- PUBLIC data. `internal` and `confidential` require an operator decision;
-- confidential additionally requires a verified DPA basis on the policy.
-- Seed: NONE — every policy starts unregistered/pending, honestly.
CREATE TABLE model_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider text NOT NULL,
  model_ref text NOT NULL,
  max_data_class text NOT NULL DEFAULT 'internal'
    CHECK (max_data_class IN ('public','internal','confidential')),
  decision text NOT NULL DEFAULT 'pending'
    CHECK (decision IN ('approved','denied','pending')),
  dpa_verified boolean NOT NULL DEFAULT false,
  dpa_note text NOT NULL DEFAULT '',
  dpa_verified_at timestamptz,
  allowed_stages text[] NOT NULL DEFAULT ARRAY['free','validation','critic','premium'],
  active boolean NOT NULL DEFAULT true,
  decided_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, provider, model_ref)
);
CREATE INDEX model_policies_org_idx ON model_policies (organization_id, provider);

-- ---------- budgets: per-model level ----------
ALTER TABLE budgets DROP CONSTRAINT budgets_scope_check;
ALTER TABLE budgets ADD CONSTRAINT budgets_scope_check
  CHECK (scope IN ('org','user','mission','agent','model'));

-- ---------- ledger: policy blocks are a first-class status ----------
ALTER TABLE model_calls DROP CONSTRAINT model_calls_status_check;
ALTER TABLE model_calls ADD CONSTRAINT model_calls_status_check
  CHECK (status IN ('succeeded','failed','blocked_budget','blocked_policy','not_configured'));

-- ---------- benchmark results (Model Arena) ----------
-- Rows are created ONLY by actually running a benchmark task against a
-- configured adapter. No configured models => no rows, ever.
CREATE TABLE model_benchmarks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider text NOT NULL,
  model_ref text NOT NULL,
  task_key text NOT NULL,
  task_version int NOT NULL DEFAULT 1,
  success boolean NOT NULL DEFAULT false,
  schema_valid boolean NOT NULL DEFAULT false,
  latency_ms int NOT NULL DEFAULT 0,
  tokens_in int NOT NULL DEFAULT 0,
  tokens_out int NOT NULL DEFAULT 0,
  cost_amount numeric(14,6) NOT NULL DEFAULT 0,
  error_code text,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX model_benchmarks_org_idx ON model_benchmarks (organization_id, created_at DESC);
CREATE INDEX model_benchmarks_model_idx ON model_benchmarks (organization_id, provider, model_ref);

-- ---------- alerts: budget-threshold alerts have no watch ----------
ALTER TABLE alerts ALTER COLUMN watch_id DROP NOT NULL;
CREATE UNIQUE INDEX alerts_org_dedupe_uq
  ON alerts (organization_id, dedupe_key) WHERE watch_id IS NULL;
