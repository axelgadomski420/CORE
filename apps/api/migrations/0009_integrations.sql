-- RADAR Stage 8 — INTEGRATION READY (audit §7.6): integration applications
-- per organization, hashed API keys with per-resource scopes, outbound
-- webhooks with HMAC-signed deliveries on the existing jobs queue, and an
-- integration event log that feeds both the Event API and webhook fan-out.
--
-- Tenant rule (as everywhere): every table carries organization_id and
-- children linking two tenant objects use composite FKs, so a key, app or
-- webhook of organization A can never reference organization B's data at
-- the database level.
--
-- Secrets policy: API key secrets and webhook signing secrets are NEVER
-- stored in plaintext. API keys store only a SHA-256 hash (like session
-- tokens) plus a non-secret lookup prefix; the raw key is shown once at
-- creation. Webhook secrets must be recoverable by the worker to sign
-- deliveries, so they are stored AES-256-GCM encrypted (domain
-- encryption, master key from env) — never plaintext, never in payloads.

CREATE TABLE integration_apps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX integration_apps_org_idx ON integration_apps (organization_id, created_at DESC);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  app_id uuid NOT NULL,
  name text NOT NULL,
  -- Non-secret lookup prefix: 'rdr_' + 8 hex chars from the raw key.
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL DEFAULT '{}',
  rate_limit_per_minute int NOT NULL DEFAULT 600 CHECK (rate_limit_per_minute BETWEEN 1 AND 100000),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  usage_count bigint NOT NULL DEFAULT 0,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, app_id) REFERENCES integration_apps (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id)
);
CREATE INDEX api_keys_prefix_idx ON api_keys (key_prefix);
CREATE INDEX api_keys_org_idx ON api_keys (organization_id, created_at DESC);

-- Integration events: one row per emitted event (mission.completed,
-- mission.failed, approval.required, watch.alert). dedupe_key makes
-- emission idempotent — the same source event never fans out twice.
CREATE TABLE integration_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN
    ('mission.completed','mission.failed','approval.required','watch.alert')),
  entity_type text NOT NULL DEFAULT '',
  entity_id uuid,
  payload jsonb NOT NULL DEFAULT '{}',
  dedupe_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, dedupe_key),
  UNIQUE (organization_id, id)
);
CREATE INDEX integration_events_org_idx ON integration_events (organization_id, created_at DESC, id DESC);

CREATE TABLE webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  app_id uuid NOT NULL,
  name text NOT NULL,
  url text NOT NULL,
  event_types text[] NOT NULL DEFAULT '{}',
  -- AES-256-GCM ciphertext of the signing secret (v1:iv:tag:cipher).
  secret_ciphertext text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, app_id) REFERENCES integration_apps (organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id)
);
CREATE INDEX webhooks_org_idx ON webhooks (organization_id, created_at DESC);

-- One delivery row per (event, webhook subscription). The unique pair is
-- what makes "exactly one delivery per subscription per event" a database
-- guarantee, not a hope. Delivery attempts run as 'webhook.deliver' jobs;
-- this row is the visible status record (attempts, last status code,
-- dead-letter flag after the job exhausts its attempts).
CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  webhook_id uuid NOT NULL,
  event_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed','dead')),
  attempts int NOT NULL DEFAULT 0,
  last_status_code int,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, webhook_id) REFERENCES webhooks (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, event_id) REFERENCES integration_events (organization_id, id) ON DELETE CASCADE,
  UNIQUE (webhook_id, event_id)
);
CREATE INDEX webhook_deliveries_webhook_idx ON webhook_deliveries (webhook_id, created_at DESC);
CREATE INDEX webhook_deliveries_org_idx ON webhook_deliveries (organization_id, created_at DESC);
