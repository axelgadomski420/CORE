-- RADAR Stage 5 — INTELLIGENCE: provider health, real search results with
-- provenance, knowledge graph (entities/relations), claims/citations
-- (NEXUS VERIFY) and RADAR WATCH (watches/snapshots/alerts).
-- Column/table shapes follow RADAR_DATABASE.md §2.3/§2.5/§2.6/§2.7.

-- Provider verification evidence: every live check appends a row; the
-- registry status is only ever changed on the basis of these rows.
ALTER TABLE providers ADD COLUMN last_checked_at timestamptz;

CREATE TABLE provider_health (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  checked_at timestamptz NOT NULL DEFAULT now(),
  ok boolean NOT NULL,
  status_after text NOT NULL,
  latency_ms int,
  error text,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX provider_health_idx ON provider_health (provider_id, checked_at DESC);

-- New Stage 5 providers in the registry. Statuses start 'disabled': a
-- provider becomes 'connected' only after a live verification is recorded
-- in provider_health (Stage 5 runtime), never by declaration here.
INSERT INTO providers (code, name, category, docs_url, auth_method, pricing, limits, regions, status, metadata) VALUES
  ('web-fetch', 'Web Fetch (user/provider URLs)', 'web', 'https://github.com/axelgadomski420/RADAR', 'none', '{}', '{"max_bytes":2000000,"timeout_ms":15000}', ARRAY[]::text[], 'disabled', '{"phase":5,"note":"SSRF-guarded fetch of user-indicated or provider-returned URLs only"}'),
  ('searxng', 'SearXNG (self-hosted metasearch)', 'web_search', 'https://docs.searxng.org/', 'none', '{}', '{}', ARRAY[]::text[], 'disabled', '{"phase":5,"note":"Unconfigured unless SEARXNG_BASE_URL is set. ToS risk: upstream engines may block or forbid metasearch use; operator decision required."}')
ON CONFLICT (code) DO NOTHING;

UPDATE providers SET metadata = metadata || '{"phase":5}' WHERE code IN ('krs','biala-lista','eli','bzp','rss','ceidg','tavily','brave','exa');

-- Sources: one row per fetched document/feed item origin (provenance root).
CREATE TABLE sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider_id uuid REFERENCES providers(id),
  url text NOT NULL,
  domain text NOT NULL,
  title text,
  published_at timestamptz,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  fetch_method text NOT NULL DEFAULT 'provider_api',
  content_hash text,
  permission_status text NOT NULL DEFAULT 'public_api',
  UNIQUE (organization_id, id)
);
CREATE INDEX sources_org_idx ON sources (organization_id, fetched_at DESC);

ALTER TABLE searches ADD COLUMN mission_id uuid;
ALTER TABLE searches ADD CONSTRAINT searches_mission_fk
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE SET NULL;

-- Search results with full provenance + explicit ranking components.
CREATE TABLE search_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  search_id uuid NOT NULL,
  provider_id uuid REFERENCES providers(id),
  source_id uuid,
  title text NOT NULL,
  url text NOT NULL,
  canonical_url text NOT NULL,
  domain text NOT NULL,
  published_at timestamptz,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  snippet text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'web',
  verification_status text NOT NULL DEFAULT 'unverified',
  relevance_score numeric(6,4) NOT NULL DEFAULT 0,
  score_breakdown jsonb NOT NULL DEFAULT '{}',
  is_primary_source boolean NOT NULL DEFAULT false,
  content_hash text,
  structured jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, search_id) REFERENCES searches (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, source_id) REFERENCES sources (organization_id, id) ON DELETE SET NULL,
  UNIQUE (search_id, canonical_url)
);
CREATE INDEX search_results_search_idx ON search_results (search_id, relevance_score DESC);
CREATE INDEX search_results_fts_idx ON search_results USING gin (to_tsvector('simple', title || ' ' || snippet));

-- Knowledge graph: entities/relations extracted from registry data and
-- results, always with provenance. No embeddings in Stage 5 (no embedding
-- model configured); lookup is full-text + pg_trgm (DATABASE.md §2.5).
CREATE TABLE entities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('company','person','product','place','document','other')),
  name text NOT NULL,
  identifiers jsonb NOT NULL DEFAULT '{}',
  attributes jsonb NOT NULL DEFAULT '{}',
  provenance jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX entities_org_name_idx ON entities (organization_id, name);
CREATE INDEX entities_name_trgm_idx ON entities USING gin (name gin_trgm_ops);
CREATE INDEX entities_identifiers_idx ON entities USING gin (identifiers);

CREATE TABLE relations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  from_entity_id uuid NOT NULL,
  to_entity_id uuid NOT NULL,
  type text NOT NULL,
  provenance jsonb NOT NULL DEFAULT '{}',
  confidence numeric(4,3) NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, from_entity_id) REFERENCES entities (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, to_entity_id) REFERENCES entities (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, from_entity_id, to_entity_id, type)
);
CREATE INDEX relations_org_idx ON relations (organization_id, from_entity_id);

-- Claims & citations (NEXUS VERIFY): a report is built from claims; every
-- claim links to the search results that support it (or has none and is
-- flagged by CRITIC). claim_type values follow the Stage 5 taxonomy:
-- fact_single_source / fact_corroborated / inference / hypothesis /
-- outdated / contradicted / no_data.
CREATE TABLE claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id uuid,
  search_id uuid,
  statement text NOT NULL,
  field_key text,
  claim_type text NOT NULL DEFAULT 'fact_single_source' CHECK (claim_type IN
    ('fact_single_source','fact_corroborated','inference','hypothesis','outdated','contradicted','no_data')),
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN
    ('verified','partially_verified','unverified','contradicted','outdated','opinion','inference')),
  confidence numeric(4,3) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, mission_id) REFERENCES missions (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, search_id) REFERENCES searches (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX claims_mission_idx ON claims (mission_id, created_at);
CREATE INDEX claims_search_idx ON claims (search_id, created_at);

CREATE TABLE citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  claim_id uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  source_id uuid,
  search_result_id uuid REFERENCES search_results(id) ON DELETE CASCADE,
  fragment text NOT NULL DEFAULT '',
  fragment_hash text,
  locator text,
  FOREIGN KEY (organization_id, source_id) REFERENCES sources (organization_id, id) ON DELETE SET NULL
);
CREATE INDEX citations_claim_idx ON citations (claim_id);

-- RADAR WATCH: monitors with schedule, snapshots and deduplicated alerts.
CREATE TABLE watches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  project_id uuid,
  type text NOT NULL CHECK (type IN ('url','rss','registry_nip')),
  target_ref text NOT NULL,
  title text NOT NULL DEFAULT '',
  schedule_minutes int NOT NULL DEFAULT 60 CHECK (schedule_minutes >= 5),
  significance_threshold numeric(4,3) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  cost_per_run numeric(14,4) NOT NULL DEFAULT 0,
  last_run_at timestamptz,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_hash text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, id)
);
CREATE INDEX watches_due_idx ON watches (status, next_run_at);

CREATE TABLE watch_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  watch_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  content_hash text NOT NULL,
  summary text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}',
  fetched_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, watch_id) REFERENCES watches (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX watch_snapshots_idx ON watch_snapshots (watch_id, fetched_at DESC);

CREATE TABLE alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  watch_id uuid NOT NULL,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  change_type text NOT NULL DEFAULT 'content_changed',
  diff jsonb NOT NULL DEFAULT '{}',
  classification text NOT NULL DEFAULT 'change',
  dedupe_key text NOT NULL,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','seen','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, watch_id) REFERENCES watches (organization_id, id) ON DELETE CASCADE,
  UNIQUE (watch_id, dedupe_key)
);
CREATE INDEX alerts_watch_idx ON alerts (watch_id, created_at DESC);
CREATE INDEX alerts_org_idx ON alerts (organization_id, created_at DESC);
