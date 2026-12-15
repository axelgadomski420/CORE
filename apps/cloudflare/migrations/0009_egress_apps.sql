-- RADAR Cloudflare edition (Stage CF-8a) — Egress Fortress + Brain
-- applications. Design: docs/CF8_BRAIN_DESIGN.md §1 and §3.1.
--
--  1. egress_events: the operational settlement table for the ONE
--     egress gateway (src/egress.ts). Every outbound connection —
--     allowed or blocked — is announced in the hash-chained
--     audit_logs BEFORE the connection is attempted (audit_seq points
--     at that entry) and settled here afterwards with status/bytes/
--     latency only. No URLs with query, no bodies, no prompts, no
--     secrets, no full push endpoints are ever stored (design §1.7).
--  2. model_policy_decisions: a model call through the gateway must
--     carry a fresh, single-purpose policy decision made by the CF-7
--     policy gate (src/models.ts). The gateway re-validates the
--     decision row (organization, provider, model, expiry) before it
--     connects, so a caller cannot invent or replay an approval.
--  3. brain_applications: an application is an ACTOR inside one
--     organization (the organization stays the data boundary,
--     design §3.1). api_keys gain application_id; pre-CF-8 keys are
--     attached to a per-organization 'legacy' application WITHOUT
--     gaining any Brain scope (scopes live on the key, unchanged).

CREATE TABLE egress_events (
  id TEXT PRIMARY KEY,
  organization_id TEXT,
  audit_seq INTEGER NOT NULL,
  egress_class TEXT NOT NULL CHECK (egress_class IN ('source_read','model_call','web_push')),
  destination_id TEXT NOT NULL,
  destination_host TEXT NOT NULL,
  method TEXT NOT NULL,
  purpose TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  application_id TEXT,
  mission_id TEXT,
  step_id TEXT,
  policy_decision_id TEXT,
  request_bytes INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER,
  http_status INTEGER,
  outcome TEXT NOT NULL CHECK (outcome IN ('authorized','blocked','completed','failed')),
  error_code TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX egress_events_org_time_idx ON egress_events (organization_id, created_at DESC);
CREATE INDEX egress_events_class_time_idx ON egress_events (egress_class, created_at DESC);

CREATE TABLE model_policy_decisions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  data_class TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','denied')),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX model_policy_decisions_org_idx ON model_policy_decisions (organization_id, created_at DESC);

CREATE TABLE brain_applications (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  people_sensitive_access INTEGER NOT NULL DEFAULT 0 CHECK (people_sensitive_access IN (0,1)),
  can_assert_user_corrections INTEGER NOT NULL DEFAULT 0 CHECK (can_assert_user_corrections IN (0,1)),
  tasks_daily_limit INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, name)
);
CREATE INDEX brain_applications_org_idx ON brain_applications (organization_id, status);

ALTER TABLE api_keys ADD COLUMN application_id TEXT REFERENCES brain_applications (id);
CREATE INDEX api_keys_application_idx ON api_keys (application_id);

-- Legacy attachment for keys that already exist: one 'legacy'
-- application per organization that has keys. Keys seeded later are
-- attached lazily by src/brain.ts (ensureApplication) under the same
-- deterministic id.
INSERT OR IGNORE INTO brain_applications (id, organization_id, name, status, created_at, updated_at)
SELECT 'legacy-' || organization_id, organization_id, 'legacy', 'active',
       '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z'
  FROM (SELECT DISTINCT organization_id FROM api_keys);
UPDATE api_keys SET application_id = 'legacy-' || organization_id WHERE application_id IS NULL;
