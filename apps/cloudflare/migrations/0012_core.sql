-- RADAR Cloudflare edition (Stage CF-11) — CORE: the talking
-- assistant layer joined into this same application (owner correction
-- 2026-12-15: CORE is built INSIDE the Cloudflare edition of RADAR —
-- same Worker, same D1, same API keys and organizations; the earlier
-- standalone ~/workspace/core build was cancelled).
--
-- What this migration adds:
--  1. egress_events rebuilt with the 'integration_call' egress class.
--     CF-8's fortress had exactly three classes; CF-11 adds a fourth
--     ONLY for endpoints the organization owner registered in
--     core_integrations (the registry is the owner's decision, the
--     gateway still audits before connecting and applies the SSRF
--     rules). The rebuild copies every existing row verbatim.
--  2. CORE agents + minutes: an organization buys CORE agents at
--     99 PLN gross/month each; every active agent adds a 300-minute
--     package. The balance is derived, never stored: packages from
--     core_agents minus session charges in core_minutes_ledger. The
--     payment itself is NOT in this system (payment_status stays
--     'payment_unconfigured'; activation is manual and labelled).
--  3. Conversation sessions and turns. The live session state lives
--     in the CoreBrainDO (SQLite); these D1 rows are the durable
--     record the queue consumer and the PWA read, and the fallback
--     path when the DO binding is absent.
--  4. The integration registry (core_integrations) and its call log
--     (core_tool_calls). Auth is stored ONLY as the NAME of a Worker
--     secret — never the secret value.
--  5. core_events_outbox: the named fallback when the
--     core-events-queue binding is absent — session-end events are
--     recorded here and processed inline by the same consumer code.

-- ------------------------------------------------------------ egress_events rebuild
CREATE TABLE egress_events_cf11_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT,
  audit_seq INTEGER NOT NULL,
  egress_class TEXT NOT NULL CHECK (egress_class IN ('source_read','model_call','web_push','integration_call')),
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
INSERT INTO egress_events_cf11_new SELECT * FROM egress_events;
DROP TABLE egress_events;
ALTER TABLE egress_events_cf11_new RENAME TO egress_events;
CREATE INDEX egress_events_org_time_idx ON egress_events (organization_id, created_at DESC);
CREATE INDEX egress_events_class_time_idx ON egress_events (egress_class, created_at DESC);

-- ------------------------------------------------------------ CORE agents & minutes
CREATE TABLE core_agents (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  price_pln_gross INTEGER NOT NULL DEFAULT 99,
  minutes_package INTEGER NOT NULL DEFAULT 300,
  payment_status TEXT NOT NULL DEFAULT 'payment_unconfigured',
  activation TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX core_agents_org_idx ON core_agents (organization_id, status);

CREATE TABLE core_minutes_ledger (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('session_charge')),
  minutes INTEGER NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
-- One charge per session, ever: the unique index makes the
-- end-of-session charge idempotent even if end is called twice or
-- the queue redelivers.
CREATE UNIQUE INDEX core_minutes_ledger_session_idx
  ON core_minutes_ledger (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX core_minutes_ledger_org_idx ON core_minutes_ledger (organization_id, created_at DESC);

-- ------------------------------------------------------------ sessions & turns
CREATE TABLE core_sessions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  api_key_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'text' CHECK (mode IN ('text','voice')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','ended')),
  generation INTEGER NOT NULL DEFAULT 0,
  barge_generation INTEGER NOT NULL DEFAULT -1,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  charged_minutes INTEGER,
  summary_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (summary_status IN ('pending','queued','inline_processed','processed','no_facts')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX core_sessions_org_idx ON core_sessions (organization_id, created_at DESC);

CREATE TABLE core_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES core_sessions (id),
  organization_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
  content TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  attempts_json TEXT,
  filler_phrase TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX core_turns_session_idx ON core_turns (session_id, created_at ASC);

-- ------------------------------------------------------------ integration registry
CREATE TABLE core_integrations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT,
  app_key TEXT NOT NULL DEFAULT '*',
  tool_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  parameters_json TEXT NOT NULL DEFAULT '{"type":"object","properties":{}}',
  endpoint_url TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'POST' CHECK (method IN ('GET','POST','PUT','PATCH','DELETE')),
  auth_secret_name TEXT,
  filler_phrase TEXT,
  async_queue_after INTEGER NOT NULL DEFAULT 0 CHECK (async_queue_after IN (0,1)),
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, app_key, tool_name)
);
CREATE INDEX core_integrations_org_idx ON core_integrations (organization_id, status);

CREATE TABLE core_tool_calls (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT,
  integration_id TEXT NOT NULL REFERENCES core_integrations (id),
  session_id TEXT,
  tool_name TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','queued','running','completed','failed','timeout','blocked')),
  http_status INTEGER,
  response_excerpt TEXT,
  error_code TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX core_tool_calls_org_idx ON core_tool_calls (organization_id, created_at DESC);
CREATE INDEX core_tool_calls_session_idx ON core_tool_calls (session_id, created_at ASC);

-- ------------------------------------------------------------ events outbox (queue fallback)
CREATE TABLE core_events_outbox (
  id TEXT PRIMARY KEY,
  organization_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processed','failed')),
  created_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE INDEX core_events_outbox_status_idx ON core_events_outbox (status, created_at ASC);
