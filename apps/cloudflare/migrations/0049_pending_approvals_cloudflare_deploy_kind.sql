-- CF-34 (CORE 0.65.0): pending_approvals dostaje kind
-- 'cloudflare_deploy' — akceptacje deployu Workera parkowane
-- przez narzędzie cloudflare_worker_deploy (src/cloudflare-deploy.ts,
-- pakiety w cloudflare_deploy_packages z migracji 0048).
-- SQLite nie umie zmienić CHECK na istniejącej tabeli, więc —
-- tym samym wzorcem co 0015 (number_order) i 0027 (mission_plan) —
-- tabela jest przebudowywana: nowa tabela z rozszerzonym CHECK,
-- kopia 1:1 wszystkich wierszy i kolumn, podmiana nazwy,
-- odtworzenie obu indeksów. Żaden istniejący wiersz nie zmienia
-- znaczenia; dochodzi wyłącznie czwarty dozwolony kind.

CREATE TABLE pending_approvals_cf34_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('integration_call','number_order','mission_plan','cloudflare_deploy')),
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
INSERT INTO pending_approvals_cf34_new (id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, decision, decided_at, decided_by_key_id, execution_json, created_at, updated_at)
  SELECT id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, decision, decided_at, decided_by_key_id, execution_json, created_at, updated_at
  FROM pending_approvals;
DROP TABLE pending_approvals;
ALTER TABLE pending_approvals_cf34_new RENAME TO pending_approvals;
CREATE INDEX pending_approvals_org_idx ON pending_approvals (organization_id, status, created_at DESC);
CREATE INDEX pending_approvals_tool_call_idx ON pending_approvals (tool_call_id);
