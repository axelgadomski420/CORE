-- CF-17 LLM OPTIMIZER (owner spec 2026-12-15): telemetry, pool
-- counters and the agent run guard behind src/llm-optimizer.ts.
-- Three tables, all organization-scoped:
--  - llm_usage_events: one row per model call (chat, mission,
--    voice), with a SANITIZED error message — never a key, header
--    or payload (the recorder strips them before insert).
--  - llm_usage_daily: the same usage aggregated per day, provider
--    and model; daily/monthly "reset" is structural (the period
--    is part of the key), monthly figures are SUMs over the
--    month's day rows — no reset job exists or is needed.
--  - llm_runs: one row per agent run (runId), the anti-loop
--    guard's ledger: steps, tokens, cost and a stopped_limit
--    status when the guard cut the run.
CREATE TABLE IF NOT EXISTS llm_usage_events (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  billing_type TEXT NOT NULL CHECK (billing_type IN ('free', 'paid')),
  agent_name TEXT NOT NULL,
  run_id TEXT,
  user_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  est_cost_usd REAL NOT NULL DEFAULT 0,
  est_value_usd REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ok', 'rate_limited', 'fallback', 'blocked_limit', 'error')),
  http_status INTEGER,
  latency_ms INTEGER,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_events_org_ts ON llm_usage_events (organization_id, ts);
CREATE INDEX IF NOT EXISTS idx_llm_usage_events_org_provider ON llm_usage_events (organization_id, provider, model, ts);

CREATE TABLE IF NOT EXISTS llm_usage_daily (
  organization_id TEXT NOT NULL,
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  billing_type TEXT NOT NULL CHECK (billing_type IN ('free', 'paid')),
  calls INTEGER NOT NULL DEFAULT 0,
  ok_calls INTEGER NOT NULL DEFAULT 0,
  error_calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  est_cost_usd REAL NOT NULL DEFAULT 0,
  est_value_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, day, provider, model, billing_type)
);

CREATE TABLE IF NOT EXISTS llm_runs (
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  user_id TEXT,
  steps INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  est_cost_usd REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'failed', 'stopped_limit')),
  stop_reason TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, run_id)
);
