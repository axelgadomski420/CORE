-- RADAR Phase 2 core schema (DATABASE.md §2.1, §2.3 registry, §2.4 missions skeleton, §2.7 system)
-- Tenant rule: every tenant table carries organization_id; children that link
-- two tenant objects use composite FKs so cross-tenant links are impossible
-- at the database level (DATABASE.md §3, SALDO pattern).

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email citext NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  locale text NOT NULL DEFAULT 'pl',
  theme text NOT NULL DEFAULT 'system',
  mfa_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  type text NOT NULL DEFAULT 'personal' CHECK (type IN ('personal','team')),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE CHECK (name IN ('owner','admin','member','viewer'))
);

CREATE TABLE permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE
);

CREATE TABLE role_permissions (
  role_id uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id uuid NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

-- System seed (allowed by DATABASE.md §8: system data only, no fake product data)
INSERT INTO roles (name) VALUES ('owner'),('admin'),('member'),('viewer');
INSERT INTO permissions (code) VALUES
  ('org:read'),('org:manage'),('members:invite'),('search:create'),('search:read'),
  ('mission:create'),('mission:read'),('mission:cancel'),('project:create'),('project:read'),
  ('connector:manage'),('security:manage');
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p WHERE r.name = 'owner';
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE r.name = 'admin' AND p.code <> 'security:manage';
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE r.name = 'member' AND p.code IN
    ('org:read','search:create','search:read','mission:create','mission:read','mission:cancel','project:create','project:read');
INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, p.id FROM roles r, permissions p
  WHERE r.name = 'viewer' AND p.code IN ('org:read','search:read','mission:read','project:read');

CREATE TABLE memberships (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id uuid NOT NULL REFERENCES roles(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT '',
  platform text NOT NULL DEFAULT 'unknown',
  user_agent_hash text,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  device_id uuid REFERENCES devices(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id, expires_at);

CREATE TABLE mfa_credentials (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext text NOT NULL,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE recovery_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, code_hash)
);

CREATE TABLE organization_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email citext NOT NULL,
  role_id uuid NOT NULL REFERENCES roles(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invites_org_idx ON organization_invites (organization_id, created_at DESC);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX projects_org_idx ON projects (organization_id, created_at DESC);

-- Provider registry (DATABASE.md §2.3). Rows describe verified providers;
-- status reflects Phase 2 reality: adapters are implemented in Phase 3/4,
-- so every provider starts 'disabled' with the reason in metadata.
CREATE TABLE providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  category text NOT NULL,
  docs_url text NOT NULL,
  auth_method text NOT NULL,
  pricing jsonb NOT NULL DEFAULT '{}',
  limits jsonb NOT NULL DEFAULT '{}',
  regions text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'disabled' CHECK (status IN
    ('connected','manual_capture','notification_only','reauthorization_required',
     'permission_denied','unsupported','temporarily_unavailable','disabled')),
  last_verified_at date,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO providers (code, name, category, docs_url, auth_method, pricing, limits, regions, status, last_verified_at, metadata) VALUES
  ('krs', 'KRS Open API', 'registry', 'https://api-krs.ms.gov.pl/', 'none', '{}', '{}', ARRAY['PL'], 'disabled', '2026-12-14', '{"phase":4,"note":"Adapter in Phase 4; keyless public API verified in Phase 0"}'),
  ('biala-lista', 'Biała Lista VAT MF', 'registry', 'https://wl-api.mf.gov.pl/', 'none', '{}', '{}', ARRAY['PL'], 'disabled', '2026-12-14', '{"phase":4,"note":"Adapter in Phase 4; keyless public API verified in Phase 0"}'),
  ('ceidg', 'CEIDG API', 'registry', 'https://datastore.ceidg.gov.pl/', 'token', '{}', '{"note":"limit to confirm in CEIDG docs before implementation"}', ARRAY['PL'], 'disabled', '2026-12-14', '{"phase":4,"note":"Free token required; adapter in Phase 4"}'),
  ('bzp', 'e-Zamówienia / BZP', 'procurement', 'https://ezamowienia.gov.pl/', 'none', '{}', '{"per_ip":"30 req/min"}', ARRAY['PL'], 'disabled', '2026-12-14', '{"phase":4,"note":"Adapter in Phase 4; anonymous read verified in Phase 0"}'),
  ('eli', 'ELI (Sejm)', 'government', 'https://eli.gov.pl/', 'none', '{}', '{}', ARRAY['PL'], 'disabled', '2026-12-14', '{"phase":4,"note":"Adapter in Phase 4; keyless, verified in Phase 0"}'),
  ('rss', 'RSS / Atom feeds', 'news', 'https://www.rssboard.org/rss-specification', 'none', '{}', '{}', ARRAY[]::text[], 'disabled', '2026-12-14', '{"phase":4,"note":"Feed connector in Phase 4"}'),
  ('brave', 'Brave Search API', 'web_search', 'https://brave.com/search/api/', 'api_key', '{"per_1000_requests":"5 USD","monthly_credit":"5 USD"}', '{}', ARRAY[]::text[], 'disabled', '2026-12-14', '{"phase":4,"note":"Paid; card required; no key configured"}'),
  ('tavily', 'Tavily', 'web_search', 'https://tavily.com/', 'api_key', '{"free_credits_per_month":1000,"per_credit":"0.008 USD"}', '{}', ARRAY[]::text[], 'disabled', '2026-12-14', '{"phase":4,"note":"No key configured"}'),
  ('exa', 'Exa', 'web_search', 'https://exa.ai/', 'api_key', '{"lite_per_1000":"4 USD","auto_per_1000":"7 USD","monthly_credit":"10 USD"}', '{}', ARRAY[]::text[], 'disabled', '2026-12-14', '{"phase":4,"note":"No key configured"}'),
  ('manual-capture', 'Manual capture', 'manual', 'https://github.com/axelgadomski420/RADAR', 'none', '{}', '{}', ARRAY[]::text[], 'manual_capture', '2026-12-14', '{"phase":4,"note":"Manual capture UI in Phase 4"}'),
  ('openrouter', 'OpenRouter', 'model', 'https://openrouter.ai/docs', 'api_key', '{"free":"20 req/min, 50 req/day; 1000/day after >=10 USD lifetime credits"}', '{}', ARRAY[]::text[], 'disabled', '2026-12-14', '{"phase":3,"note":"Model router in Phase 3; no key configured"}');

CREATE TABLE connectors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider_id uuid NOT NULL REFERENCES providers(id),
  status text NOT NULL DEFAULT 'disabled' CHECK (status IN
    ('connected','manual_capture','notification_only','reauthorization_required',
     'permission_denied','unsupported','temporarily_unavailable','disabled')),
  credentials_ciphertext text,
  scopes text[] NOT NULL DEFAULT '{}',
  last_error text,
  last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, provider_id),
  UNIQUE (organization_id, id)
);

-- Searches: Phase 2 records queries only (status 'recorded'); execution is Phase 4.
CREATE TABLE searches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  project_id uuid,
  query text NOT NULL,
  intent text,
  planner jsonb,
  status text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','queued','running','completed','failed')),
  cost_amount numeric(14,4) NOT NULL DEFAULT 0,
  cost_currency text NOT NULL DEFAULT 'USD',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, id)
);
CREATE INDEX searches_org_idx ON searches (organization_id, created_at DESC, id DESC);

-- Missions skeleton (Phase 2): full column set from DATABASE.md §2.4,
-- lifecycle limited to draft -> cancelled until NEXUS arrives in Phase 3.
CREATE TABLE missions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id uuid,
  user_id uuid NOT NULL REFERENCES users(id),
  goal text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN
    ('draft','planned','awaiting_approval','running','paused','verifying',
     'completed','failed','cancelled','budget_exceeded')),
  plan jsonb,
  budget_amount numeric(14,2),
  budget_currency text,
  cost_spent numeric(14,4) NOT NULL DEFAULT 0,
  autonomy_level text NOT NULL DEFAULT 'high_research',
  cancel_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK (finished_at IS NULL OR finished_at >= created_at),
  CHECK (budget_amount IS NULL OR budget_amount >= 0),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, id)
);
CREATE INDEX missions_org_idx ON missions (organization_id, created_at DESC, id DESC);

CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mission_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  agent_id text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  input jsonb NOT NULL DEFAULT '{}',
  output jsonb,
  attempt int NOT NULL DEFAULT 0,
  lease_expires_at timestamptz,
  error text,
  cost_amount numeric(14,4) NOT NULL DEFAULT 0,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX tasks_mission_idx ON tasks (mission_id, status);

-- Jobs queue in PostgreSQL (ADR-2): claim via FOR UPDATE SKIP LOCKED.
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','dead','cancelled')),
  priority int NOT NULL DEFAULT 100,
  run_after timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 3,
  last_error text,
  idempotency_key text UNIQUE,
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id uuid,
  cancel_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX jobs_claim_idx ON jobs (status, run_after, priority);

CREATE TABLE idempotency_keys (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  endpoint text NOT NULL,
  response_status int NOT NULL,
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id, key, endpoint)
);

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_type text NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user','agent','system')),
  action text NOT NULL,
  entity_type text NOT NULL DEFAULT '',
  entity_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}',
  ip_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_org_idx ON audit_logs (organization_id, created_at DESC);

CREATE TABLE usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('search','model','fetch')),
  provider_id uuid REFERENCES providers(id),
  quantity numeric(14,4) NOT NULL DEFAULT 0,
  cost_amount numeric(14,4) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sync_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  version int NOT NULL DEFAULT 1,
  change jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sync_org_idx ON sync_changes (organization_id, created_at DESC);
