-- ============================================================ CF-16
-- ADMIN — the owner's console inside the PWA: improvement prompts
-- and the provider-credential vault.
--
-- 1. provider_credentials: provider API credentials the owner
--    pasted in the admin panel, stored ENCRYPTED (AES-GCM; the key
--    is derived by HKDF from the PEOPLE_HMAC_KEY Worker secret —
--    see src/vault.ts). Plaintext credentials are never stored,
--    never logged and never returned by any endpoint; the row
--    keeps only ciphertext + the key's last 4 characters for
--    display. Worker env secrets (ZADARMA_API_KEY /
--    ZADARMA_API_SECRET) keep precedence over the vault.
-- 2. admin_prompts: the owner's improvement directives submitted
--    from the panel. A prompt is recorded, a model may draft a
--    plan, and the owner decides — an approval queues the
--    directive for the gated build pipeline
--    (PROPOSE -> REVIEW -> TEST -> APPROVE -> DEPLOY). The panel
--    never edits or deploys code by itself.
CREATE TABLE provider_credentials (
  organization_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_last4 TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (organization_id, provider)
);

CREATE TABLE admin_prompts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','planned','approved','rejected')),
  plan TEXT,
  provider TEXT,
  model TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE INDEX admin_prompts_org_time_idx ON admin_prompts (organization_id, created_at DESC);
