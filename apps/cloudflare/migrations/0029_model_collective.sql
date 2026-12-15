-- CORE Cloudflare edition (CF-26) — MODEL COLLECTIVE: per-model
-- forecasts with calibration capital (owner directive 2026-12-15
-- 22:00: Qwen3 as the family foundation, all models woven into
-- CORE with divided tasks, learning from errors and predicting the
-- future). Design: docs/MODEL_COLLECTIVE.md.
--
-- model_forecasts: predictions ISSUED BY A MODEL (unlike CF-24
-- strategy_forecasts, which the deterministic strategy layer
-- issues). Every row names its producer (provider + model), a
-- domain, the claim, a probability, a due date and the criterion
-- by which the outcome will be judged — a forecast without a due
-- date or a criterion is refused at the API boundary and never
-- lands here. Settlement writes the outcome and the Brier score
-- (the same brierBinary as CF-24); the per-(model, domain)
-- calibration capital the Router v2 consults is computed FROM
-- these rows, never stored as a mutable counter, so the capital
-- can always be re-derived and audited. An outcome of NULL means
-- "settled as undecidable": it counts as settled (the producer did
-- face its deadline) but never as scored.
CREATE TABLE IF NOT EXISTS model_forecasts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  domain TEXT NOT NULL,
  claim TEXT NOT NULL,
  probability REAL NOT NULL CHECK (probability >= 0 AND probability <= 1),
  due_at TEXT NOT NULL,
  criterion TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled')),
  outcome INTEGER CHECK (outcome IS NULL OR outcome IN (0,1)),
  brier_score REAL,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_model_forecasts_org_status ON model_forecasts (org_id, status, due_at);
CREATE INDEX IF NOT EXISTS idx_model_forecasts_org_model ON model_forecasts (org_id, provider, model, domain, status);
