-- CORE Cloudflare edition (Stage CF-15) — NUMBERS: automated phone
-- number provisioning (owner directive 2026-12-15: "Napisz
-- automatyzacje wykupywania numerow, podkrec aplikacje").
--
-- Provider of record: Zadarma — the only candidate verified on
-- 2026-12-15 that combines (a) a real, free REST API with an
-- order/prolong flow for virtual numbers
-- (GET /v1/direct_numbers/country/, GET
-- /v1/direct_numbers/available/<DIRECTION_ID>/, POST
-- /v1/direct_numbers/order/, POST /v1/direct_numbers/prolong/,
-- PUT /v1/direct_numbers/set_sip_id/), (b) free on-net calls between
-- Zadarma subscribers, and (c) Polish numbers. HaloNet (CF-14
-- design) has no public API at all; Twilio/Telnyx bill every leg and
-- Twilio sells no Polish geographic numbers. Design addendum:
-- docs/CF14_TELEPHONY_HALONET_DESIGN.md (2026-12-15).
--
--  1. pending_approvals rebuild: kind gains 'number_order' — buying
--     a number spends real money, so an order is a financial action
--     and rides the SAME human approval gate as integration calls
--     (default: approval required; the owner can relax it per
--     organization in telephony_settings).
--  2. telephony_settings: one row per organization — provider,
--     default country, the automation switches (auto-provision a
--     number for each new person, auto-renew before expiry),
--     the approval rule, an optional monthly budget cap (minor
--     units) that forces approval when an order would cross it,
--     and the SIP id new numbers route to.
--  3. phone_numbers: the registry — one row per connected number,
--     role core_main (the single CORE number) or user_did (one per
--     person), with the provider's own status snapshot kept in
--     provider_json (never paraphrased into fake precision).
--  4. number_orders: every purchase/prolongation as a settled
--     domain row (the core-events queue settles orders exactly like
--     tool calls: domain failures are facts on the row, acked;
--     only infrastructure failures retry).
--  5. The CF-12 telephony_status preset seed is corrected: its
--     required secret named HALONET_API_TOKEN, a credential that
--     does not exist (CF-14 finding). It now names ZADARMA_API_KEY
--     and points at the Zadarma API.

-- ------------------------------------------------------------ egress_events rebuild (provider_api class)
CREATE TABLE egress_events_cf15_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT,
  audit_seq INTEGER NOT NULL,
  egress_class TEXT NOT NULL CHECK (egress_class IN ('source_read','model_call','web_push','integration_call','provider_api')),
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
INSERT INTO egress_events_cf15_new SELECT * FROM egress_events;
DROP TABLE egress_events;
ALTER TABLE egress_events_cf15_new RENAME TO egress_events;
CREATE INDEX egress_events_org_time_idx ON egress_events (organization_id, created_at DESC);
CREATE INDEX egress_events_class_time_idx ON egress_events (egress_class, created_at DESC);

-- ------------------------------------------------------------ pending_approvals: number_order kind
CREATE TABLE pending_approvals_cf15_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('integration_call','number_order')),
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
INSERT INTO pending_approvals_cf15_new (id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, decision, decided_at, decided_by_key_id, execution_json, created_at, updated_at)
  SELECT id, organization_id, kind, title, detail_json, integration_id, tool_call_id, status, decision, decided_at, decided_by_key_id, execution_json, created_at, updated_at
  FROM pending_approvals;
DROP TABLE pending_approvals;
ALTER TABLE pending_approvals_cf15_new RENAME TO pending_approvals;
CREATE INDEX pending_approvals_org_idx ON pending_approvals (organization_id, status, created_at DESC);
CREATE INDEX pending_approvals_tool_call_idx ON pending_approvals (tool_call_id);

-- ------------------------------------------------------------ telephony settings (one row per organization)
CREATE TABLE telephony_settings (
  organization_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'zadarma',
  country TEXT NOT NULL DEFAULT 'PL',
  require_approval INTEGER NOT NULL DEFAULT 1 CHECK (require_approval IN (0,1)),
  auto_provision_users INTEGER NOT NULL DEFAULT 0 CHECK (auto_provision_users IN (0,1)),
  auto_renew INTEGER NOT NULL DEFAULT 0 CHECK (auto_renew IN (0,1)),
  monthly_budget_minor INTEGER,
  currency TEXT NOT NULL DEFAULT 'PLN',
  sip_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ------------------------------------------------------------ number registry
CREATE TABLE phone_numbers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'zadarma',
  number TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'unassigned' CHECK (role IN ('core_main','user_did','unassigned')),
  person_id TEXT,
  status TEXT NOT NULL DEFAULT 'provisioning' CHECK (status IN ('provisioning','active','suspended','released','failed')),
  monthly_minor INTEGER,
  currency TEXT,
  sip_id TEXT,
  period_end TEXT,
  provider_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, provider, number)
);
CREATE INDEX phone_numbers_org_idx ON phone_numbers (organization_id, status, role);
CREATE INDEX phone_numbers_person_idx ON phone_numbers (organization_id, person_id);
CREATE INDEX phone_numbers_period_idx ON phone_numbers (organization_id, period_end);

-- ------------------------------------------------------------ number orders (purchases + prolongations)
CREATE TABLE number_orders (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'zadarma',
  kind TEXT NOT NULL CHECK (kind IN ('order','prolong')),
  status TEXT NOT NULL CHECK (status IN ('pending_approval','queued','running','done','failed','rejected')),
  role TEXT CHECK (role IN ('core_main','user_did')),
  person_id TEXT,
  phone_number_id TEXT,
  direction_id TEXT,
  number TEXT,
  months INTEGER NOT NULL DEFAULT 1,
  est_monthly_minor INTEGER,
  currency TEXT,
  approval_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  error TEXT,
  result_json TEXT NOT NULL DEFAULT '{}',
  requested_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX number_orders_org_idx ON number_orders (organization_id, status, created_at DESC);

-- ------------------------------------------------------------ preset correction (CF-14 finding)
UPDATE core_presets
   SET name = 'Telefonia — status połączeń (Zadarma / SIP)',
       description = 'Udostępnia status połączeń telefonicznych (tool_name telephony_call_status — ten sam, który czyta kokpit PWA). Od CF-15 dostawcą telefonii jest Zadarma (publiczne API); sekret HALONET_API_TOKEN nie istnieje i został usunięty z presetu. Bez danych dostępowych operatora preset pozostaje unconfigured i niczego nie udaje.',
       required_secrets_json = '["ZADARMA_API_KEY"]',
       config_json = '{"provider_hint":"zadarma_api"}'
 WHERE preset_key = 'telephony_status';
