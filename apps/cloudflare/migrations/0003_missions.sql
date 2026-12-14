-- RADAR Cloudflare edition (Stage CF-2) — missions as Workflows.
-- Port of the Core Engine model (apps/api/migrations/0004, @radar/agents
-- templates.ts + engine.ts, @radar/domain statuses.ts) to SQLite/D1.
-- Differences vs PostgreSQL, named honestly:
--  * step states use the CF-2 names queued/running/waiting_approval/
--    blocked/done/failed/dead (the PG engine spells two of them
--    awaiting_approval/succeeded; the state machine is the same);
--  * mission states are the engine subset queued/running/
--    waiting_approval/blocked/done/failed ('blocked' here is the step
--    budget state — the PG engine calls it budget_exceeded);
--  * templates are DATA in workflow_templates (same rule as migration
--    0004: the DB copy is the runtime source, a mission keeps the
--    template key + version so later edits never rewrite a run);
--  * the daily Workflow step budget (Free plan: 3,000 steps/day per
--    ACCOUNT, so the counter is deliberately NOT per-organization) is
--    tracked in step_budget_days with reserve-before-start semantics;
--  * idempotency follows the Stage 8 pattern as hardened by the Stage 8
--    audit: the namespace is per API KEY, the stored response is
--    replayed, and a unique-constraint race resolves to the stored
--    response instead of an error.

CREATE TABLE workflow_templates (
  key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  definition TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (key, version)
);

CREATE TABLE missions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  template_key TEXT,
  template_version INTEGER,
  title TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  input TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','waiting_approval','blocked','done','failed')),
  error TEXT,
  steps_total INTEGER NOT NULL,
  steps_reserved INTEGER NOT NULL DEFAULT 0,
  steps_consumed INTEGER NOT NULL DEFAULT 0,
  budget_day TEXT NOT NULL,
  created_by_key_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX missions_org_idx ON missions (organization_id, created_at DESC);
CREATE INDEX missions_status_idx ON missions (status, created_at);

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
    CHECK (status IN ('queued','running','waiting_approval','blocked','done','failed','dead')),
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
  UNIQUE (mission_id, step_key)
);
CREATE INDEX mission_steps_mission_idx ON mission_steps (mission_id, seq);

-- Daily Workflow step budget (account-global, see header). `reserved`
-- is held by created-but-unfinished missions (estimate = step count);
-- `consumed` counts step attempts actually executed. The hard limit
-- itself lives in env (WORKFLOW_STEPS_DAILY_LIMIT, default 3000 = the
-- Free plan), not in this table.
CREATE TABLE step_budget_days (
  day TEXT PRIMARY KEY,
  reserved INTEGER NOT NULL DEFAULT 0,
  consumed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Stage 8 idempotency, per-API-key namespace (Stage 8 audit fix).
CREATE TABLE idempotency_keys (
  organization_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, key_id, idem_key, endpoint)
);

-- System template seeds — definitions mirror @radar/agents
-- BUILTIN_TEMPLATES verbatim (validated there by the agents package
-- tests); the DB copy is the runtime source, exactly as in migration
-- 0004 of the main stack.
INSERT INTO workflow_templates (key, version, name, description, definition, created_at) VALUES
  ('company-research', 1, 'Badanie firmy / kontrahenta',
   'Wyszukiwanie -> analiza biznesowa i rejestry -> weryfikacja -> deduplikacja -> krytyka -> raport. Kroki providerowe (SEARCH, BUSINESS) pozostają blocked/no_provider do czasu adapterów z Etapu 5 — szablon niczego nie udaje.',
   '{"intent":"company_research","steps":[
     {"key":"plan","agent_id":"PLANNER","kind":"local","title":"Plan misji i klasyfikacja celu (szablon company-research v1)","requires_approval":false,"input":{},"depends_on":[],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"policy","agent_id":"SECURITY","kind":"local","title":"Kontrola polityki: uprawnienia, budżet, działania zewnętrzne","requires_approval":false,"input":{},"depends_on":["plan"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"search","agent_id":"SEARCH","kind":"provider","title":"Wyszukiwanie wieloźródłowe o firmie (providerzy — Etap 5)","requires_approval":false,"input":{},"depends_on":["policy"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"business","agent_id":"BUSINESS","kind":"provider","title":"Analiza firmy i rejestrów (KRS/CEIDG/Biała Lista — Etap 5)","requires_approval":false,"input":{},"depends_on":["search"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"verify","agent_id":"VERIFY","kind":"local","title":"Weryfikacja wyników kroków (szkielet VERIFY)","requires_approval":false,"input":{},"depends_on":["business"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"dedupe","agent_id":"DUPLICATE","kind":"local","title":"Deduplikacja wyników kroków (szkielet DUPLICATE)","requires_approval":false,"input":{},"depends_on":["verify"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"critic","agent_id":"CRITIC","kind":"local","title":"Krytyka wyniku: braki, blokady, sprzeczności","requires_approval":false,"input":{},"depends_on":["dedupe"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"report","agent_id":"REPORT","kind":"local","title":"Składanie raportu z wyników kroków (szkielet REPORT)","requires_approval":false,"input":{},"depends_on":["critic"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}}
   ]}',
   '2026-12-14T00:00:00.000Z'),
  ('market-scan', 1, 'Skan rynku',
   'Wyszukiwanie -> analiza rynku -> weryfikacja -> krytyka -> raport. Kroki providerowe pozostają blocked/no_provider do Etapu 5.',
   '{"intent":"market_analysis","steps":[
     {"key":"plan","agent_id":"PLANNER","kind":"local","title":"Plan misji i klasyfikacja celu (szablon market-scan v1)","requires_approval":false,"input":{},"depends_on":[],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"policy","agent_id":"SECURITY","kind":"local","title":"Kontrola polityki: uprawnienia, budżet, działania zewnętrzne","requires_approval":false,"input":{},"depends_on":["plan"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"search","agent_id":"SEARCH","kind":"provider","title":"Wyszukiwanie wieloźródłowe (providerzy — Etap 5)","requires_approval":false,"input":{},"depends_on":["policy"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"market","agent_id":"MARKET","kind":"provider","title":"Analiza rynku i konkurencji (providerzy — Etap 5)","requires_approval":false,"input":{},"depends_on":["search"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"verify","agent_id":"VERIFY","kind":"local","title":"Weryfikacja wyników kroków (szkielet VERIFY)","requires_approval":false,"input":{},"depends_on":["market"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"critic","agent_id":"CRITIC","kind":"local","title":"Krytyka wyniku: braki, blokady, sprzeczności","requires_approval":false,"input":{},"depends_on":["verify"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"report","agent_id":"REPORT","kind":"local","title":"Składanie raportu z wyników kroków (szkielet REPORT)","requires_approval":false,"input":{},"depends_on":["critic"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}}
   ]}',
   '2026-12-14T00:00:00.000Z');
