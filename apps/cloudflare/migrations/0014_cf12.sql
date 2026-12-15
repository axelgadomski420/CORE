-- CORE Cloudflare edition (Stage CF-12) — improvement package
-- (owner decisions 2026-12-15, after CF-9):
--  1. MINUTES rebuilt from the single 300-minute pool (CF-11) to
--     the owner's final model: per active CORE agent, 60 LANDLINE
--     minutes + 60 MOBILE minutes in the 99 PLN gross price — two
--     separate pools, each blocking independently at 402. Plus the
--     ADD-ON PACK (owner's final correction 2026-12-15 03:35,
--     superseding the 600-minute and 750/40% versions): at most
--     300 minutes total for 49 PLN gross = 200 MOBILE + 100
--     LANDLINE minutes, two sub-pools with their own limits,
--     consumed only AFTER the agent pools. No percentage rule.
--     Sessions carry call_type ('landline' | 'mobile'); a session
--     charge is allocated across pools at end-of-session and the
--     allocation is written to the ledger (one row per pool), so
--     the balance stays fully derived and auditable.
--     NOTE on pre-CF-12 rows: this edition has never been deployed;
--     existing core_agents rows exist only in tests/local state.
--     Their old single 300-minute package is re-based to the new
--     60+60 model by the column defaults below (minutes_package is
--     kept as the legacy total = landline + mobile).
--  2. GOVERNOR: d1_write_budget_days — the global daily D1 write
--     counter (src/governor.ts), with the 70%/90% threshold stamps
--     so a threshold crossing is audited exactly once per day.
--     audit_archive_segments — the retention proof for pruned audit
--     prefixes: a segment row stores the verified head hash of the
--     pruned prefix, so chain verification can start from the
--     segment instead of genesis without trusting deleted rows.
--  3. PRESETS: core_presets (seeded templates, data not code) and
--     core_integrations gains preset_key/config_json plus the
--     'unconfigured' status (a preset activated without its
--     required data exists, is visible, and cannot be called).

-- ------------------------------------------------------------ agents: two pools
ALTER TABLE core_agents ADD COLUMN landline_minutes_package INTEGER NOT NULL DEFAULT 60;
ALTER TABLE core_agents ADD COLUMN mobile_minutes_package INTEGER NOT NULL DEFAULT 60;

-- ------------------------------------------------------------ sessions: call type
ALTER TABLE core_sessions ADD COLUMN call_type TEXT NOT NULL DEFAULT 'landline'
  CHECK (call_type IN ('landline','mobile'));

-- ------------------------------------------------------------ minutes ledger rebuild (pool + call_type)
CREATE TABLE core_minutes_ledger_cf14_new (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('session_charge')),
  pool TEXT NOT NULL DEFAULT 'agent' CHECK (pool IN ('agent','pack')),
  call_type TEXT NOT NULL DEFAULT 'landline' CHECK (call_type IN ('landline','mobile')),
  minutes INTEGER NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
INSERT INTO core_minutes_ledger_cf14_new (id, organization_id, session_id, kind, pool, call_type, minutes, detail_json, created_at)
  SELECT id, organization_id, session_id, kind, 'agent', 'landline', minutes, detail_json, created_at FROM core_minutes_ledger;
DROP TABLE core_minutes_ledger;
ALTER TABLE core_minutes_ledger_cf14_new RENAME TO core_minutes_ledger;
-- One charge row per session PER POOL (a charge may split across
-- the agent pool and the pack pool; the pair of INSERT OR IGNOREs
-- stays idempotent under a double end / queue redelivery).
CREATE UNIQUE INDEX core_minutes_ledger_session_idx
  ON core_minutes_ledger (session_id, pool) WHERE session_id IS NOT NULL;
CREATE INDEX core_minutes_ledger_org_idx ON core_minutes_ledger (organization_id, created_at DESC);
CREATE INDEX core_minutes_ledger_pool_idx ON core_minutes_ledger (organization_id, pool, call_type);

-- ------------------------------------------------------------ add-on minute packs (300 = 200 mobile + 100 landline, 49 PLN gross)
CREATE TABLE core_minute_packs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  mobile_minutes INTEGER NOT NULL DEFAULT 200,
  landline_minutes INTEGER NOT NULL DEFAULT 100,
  price_pln_gross INTEGER NOT NULL DEFAULT 49,
  payment_status TEXT NOT NULL DEFAULT 'payment_unconfigured',
  activation TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX core_minute_packs_org_idx ON core_minute_packs (organization_id, status);

-- ------------------------------------------------------------ governor + audit archive
CREATE TABLE d1_write_budget_days (
  day TEXT PRIMARY KEY,
  writes INTEGER NOT NULL DEFAULT 0,
  alert70_at TEXT,
  alert90_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE audit_archive_segments (
  id TEXT PRIMARY KEY,
  from_seq INTEGER NOT NULL,
  to_seq INTEGER NOT NULL,
  entries INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX audit_archive_segments_to_idx ON audit_archive_segments (to_seq DESC);

-- ------------------------------------------------------------ integrations rebuild (presets)
CREATE TABLE core_integrations_cf14_new (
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
  requires_approval INTEGER NOT NULL DEFAULT 0,
  preset_key TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','unconfigured')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, app_key, tool_name)
);
INSERT INTO core_integrations_cf14_new (id, organization_id, application_id, app_key, tool_name, description, parameters_json,
    endpoint_url, method, auth_secret_name, filler_phrase, async_queue_after, requires_approval, preset_key, config_json, timeout_ms, status, created_at, updated_at)
  SELECT id, organization_id, application_id, app_key, tool_name, description, parameters_json,
    endpoint_url, method, auth_secret_name, filler_phrase, async_queue_after, requires_approval, NULL, '{}', timeout_ms, status, created_at, updated_at
  FROM core_integrations;
DROP TABLE core_integrations;
ALTER TABLE core_integrations_cf14_new RENAME TO core_integrations;
CREATE INDEX core_integrations_org_idx ON core_integrations (organization_id, status);

-- ------------------------------------------------------------ preset templates (seed = data)
CREATE TABLE core_presets (
  preset_key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'POST' CHECK (method IN ('GET','POST','PUT','PATCH','DELETE')),
  parameters_json TEXT NOT NULL DEFAULT '{"type":"object","properties":{}}',
  required_secrets_json TEXT NOT NULL DEFAULT '[]',
  required_fields_json TEXT NOT NULL DEFAULT '[]',
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

INSERT INTO core_presets (preset_key, name, description, tool_name, method, parameters_json, required_secrets_json, required_fields_json, config_json, created_at) VALUES
  ('calendar_ics',
   'Kalendarz (ICS / CalDAV, tylko odczyt)',
   'Pobiera wydarzenia z kanału ICS (adres endpoint_url wskazuje plik .ics albo kanał CalDAV) i zwraca je jako ustrukturyzowaną listę wydarzeń. Tylko odczyt: preset wykonuje wyłącznie GET.',
   'calendar_events',
   'GET',
   '{"type":"object","properties":{"days_ahead":{"type":"integer","minimum":1,"maximum":90,"description":"Ile dni w przód listować (informacyjnie — parser zwraca wszystkie wydarzenia z kanału, posortowane)"}},"additionalProperties":false}',
   '[]',
   '["endpoint_url"]',
   '{"format":"ics"}',
   '2026-12-15T00:00:00.000Z'),
  ('crm_generic',
   'CRM (generyczny REST)',
   'Wysyła kontakt do dowolnego CRM przez REST. Mapowanie pól (config.mapping) przemianowuje klucze parametrów na nazwy oczekiwane przez CRM przed wywołaniem; odpowiedź CRM wraca bez zmian.',
   'crm_upsert_contact',
   'POST',
   '{"type":"object","properties":{"name":{"type":"string"},"email":{"type":"string"},"phone":{"type":"string"},"company":{"type":"string"},"note":{"type":"string"}},"additionalProperties":false}',
   '["CRM_API_TOKEN"]',
   '["endpoint_url","auth_secret_name"]',
   '{"mapping":{"name":"full_name","email":"email","phone":"phone","company":"company","note":"note"}}',
   '2026-12-15T00:00:00.000Z'),
  ('telephony_status',
   'Telefonia — status połączeń (HaloNet / SIP)',
   'Udostępnia status połączeń mostka telefonicznego (tool_name telephony_call_status — ten sam, który czyta kokpit PWA). Bez danych dostępowych operatora preset pozostaje unconfigured i niczego nie udaje.',
   'telephony_call_status',
   'GET',
   '{"type":"object","properties":{},"additionalProperties":false}',
   '["HALONET_API_TOKEN"]',
   '["endpoint_url","auth_secret_name"]',
   '{"provider_hint":"halonet_sip"}',
   '2026-12-15T00:00:00.000Z');
