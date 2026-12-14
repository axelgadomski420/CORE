-- RADAR Core Engine (RADAR_AUTONOMY_AUDIT §7.1, §7.5): workflow templates,
-- mission runs (checkpoint/resume/replay), mission priority, task
-- dead-letter status, new agent contracts, router cost modes + paid budget.
-- Additive only; seed data is system data (templates, agent registry rows).

-- ---------- missions: priority + template provenance ----------
ALTER TABLE missions ADD COLUMN priority int NOT NULL DEFAULT 100 CHECK (priority >= 1 AND priority <= 1000);
ALTER TABLE missions ADD COLUMN template_key text;
ALTER TABLE missions ADD COLUMN template_version int;
CREATE INDEX missions_queue_idx ON missions (organization_id, status, priority, created_at);

-- ---------- tasks: dead-letter status ----------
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
  ('queued','running','succeeded','failed','cancelled','blocked','awaiting_approval','skipped','dead'));

-- ---------- workflow templates (versioned; org NULL = system template) ----------
CREATE TABLE workflow_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  key text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  definition jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, key, version)
);
CREATE INDEX workflow_templates_lookup_idx ON workflow_templates (key, version DESC) WHERE status = 'active';

-- System template seeds. Definitions mirror @radar/agents BUILTIN_TEMPLATES
-- (validated by the agents package tests); the DB copy is the runtime source.
INSERT INTO workflow_templates (organization_id, key, version, name, description, definition) VALUES
  (NULL, 'company-research', 1, 'Badanie firmy / kontrahenta',
   'Wyszukiwanie -> analiza biznesowa i rejestry -> weryfikacja -> deduplikacja -> krytyka -> raport. Kroki providerowe (SEARCH, BUSINESS) pozostają blocked/no_provider do czasu adapterów z Etapu 5.',
   '{"intent":"company_research","steps":[
     {"key":"plan","agent_id":"PLANNER","kind":"local","title":"Plan misji i klasyfikacja celu (szablon company-research v1)","requires_approval":false,"input":{},"depends_on":[],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"policy","agent_id":"SECURITY","kind":"local","title":"Kontrola polityki: uprawnienia, budżet, działania zewnętrzne","requires_approval":false,"input":{},"depends_on":["plan"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"search","agent_id":"SEARCH","kind":"provider","title":"Wyszukiwanie wieloźródłowe o firmie (providerzy — Etap 5)","requires_approval":false,"input":{},"depends_on":["policy"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"business","agent_id":"BUSINESS","kind":"provider","title":"Analiza firmy i rejestrów (KRS/CEIDG/Biała Lista — Etap 5)","requires_approval":false,"input":{},"depends_on":["search"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"verify","agent_id":"VERIFY","kind":"local","title":"Weryfikacja wyników kroków (szkielet VERIFY)","requires_approval":false,"input":{},"depends_on":["business"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"dedupe","agent_id":"DUPLICATE","kind":"local","title":"Deduplikacja wyników kroków (szkielet DUPLICATE)","requires_approval":false,"input":{},"depends_on":["verify"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"critic","agent_id":"CRITIC","kind":"local","title":"Krytyka wyniku: braki, blokady, sprzeczności","requires_approval":false,"input":{},"depends_on":["dedupe"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"report","agent_id":"REPORT","kind":"local","title":"Składanie raportu z wyników kroków (szkielet REPORT)","requires_approval":false,"input":{},"depends_on":["critic"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}}
   ]}'::jsonb),
  (NULL, 'market-scan', 1, 'Skan rynku',
   'Wyszukiwanie -> analiza rynku -> weryfikacja -> krytyka -> raport. Kroki providerowe pozostają blocked/no_provider do Etapu 5.',
   '{"intent":"market_analysis","steps":[
     {"key":"plan","agent_id":"PLANNER","kind":"local","title":"Plan misji i klasyfikacja celu (szablon market-scan v1)","requires_approval":false,"input":{},"depends_on":[],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"policy","agent_id":"SECURITY","kind":"local","title":"Kontrola polityki: uprawnienia, budżet, działania zewnętrzne","requires_approval":false,"input":{},"depends_on":["plan"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"search","agent_id":"SEARCH","kind":"provider","title":"Wyszukiwanie wieloźródłowe (providerzy — Etap 5)","requires_approval":false,"input":{},"depends_on":["policy"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"market","agent_id":"MARKET","kind":"provider","title":"Analiza rynku i konkurencji (providerzy — Etap 5)","requires_approval":false,"input":{},"depends_on":["search"],"condition":null,"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"verify","agent_id":"VERIFY","kind":"local","title":"Weryfikacja wyników kroków (szkielet VERIFY)","requires_approval":false,"input":{},"depends_on":["market"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"critic","agent_id":"CRITIC","kind":"local","title":"Krytyka wyniku: braki, blokady, sprzeczności","requires_approval":false,"input":{},"depends_on":["verify"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"report","agent_id":"REPORT","kind":"local","title":"Składanie raportu z wyników kroków (szkielet REPORT)","requires_approval":false,"input":{},"depends_on":["critic"],"condition":null,"retry":{"max_attempts":3,"backoff_ms":50}}
   ]}'::jsonb);

-- ---------- mission runs: initial / resume / replay, checkpoints ----------
CREATE TABLE mission_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id uuid NOT NULL,
  run_number int NOT NULL CHECK (run_number >= 1),
  kind text NOT NULL DEFAULT 'initial' CHECK (kind IN ('initial','resume','replay')),
  from_step_key text,
  reason text,
  status text NOT NULL DEFAULT 'running' CHECK (status IN
    ('running','completed','failed','cancelled','paused','awaiting_approval','budget_exceeded')),
  last_completed_step_key text,
  created_by text NOT NULL DEFAULT 'system',
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE CASCADE,
  UNIQUE (mission_id, run_number)
);
CREATE INDEX mission_runs_mission_idx ON mission_runs (mission_id, run_number DESC);

-- ---------- agents registry: Core Engine additions ----------
INSERT INTO agents (id, role, runtime_status, provider_phase) VALUES
  ('DATA','Structured data analysis','planned',5),
  ('SOURCE','Source credibility assessment','skeleton',4),
  ('DUPLICATE','Duplicate detection','skeleton',5),
  ('REPORT','Report composition','skeleton',5),
  ('MONITOR','Monitoring and alerts (engine-level)','planned',6)
ON CONFLICT (id) DO NOTHING;

-- ---------- router cost modes + paid budget (owner-set; default 0) ----------
ALTER TABLE organization_settings
  ADD COLUMN router_mode text NOT NULL DEFAULT 'ZERO_COST'
    CHECK (router_mode IN ('ZERO_COST','EMERGENCY','AUTONOMOUS_BUDGET'));
ALTER TABLE organization_settings
  ADD COLUMN paid_budget_usd numeric(14,4) NOT NULL DEFAULT 0 CHECK (paid_budget_usd >= 0);

ALTER TABLE model_calls ADD COLUMN router_mode text NOT NULL DEFAULT 'ZERO_COST';
