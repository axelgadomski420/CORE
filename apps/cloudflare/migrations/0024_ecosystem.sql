-- CF-21 "DZIEŃ DOBRY": wspólna rejestracja ekosystemu (dom tożsamości
-- = CORE, kontrakt docs/ECOSYSTEM_IDENTITY.md §2, §3 i §3a) + samouk
-- powitalny. Jedno konto i jedna organizacja dla całego ekosystemu;
-- aplikacje rodziny (SALDO, Halo) podpinają się przez app_links.
-- Hasło wyłącznie jako hash PBKDF2 (src/accounts.ts); token sesji
-- wyłącznie jako hash SHA-256.

-- Konto użytkownika ekosystemu: tożsamość + pola umowne zbierane raz,
-- przy rejestracji (ECOSYSTEM_IDENTITY.md §3a). Dwa tryby rejestracji:
-- podmiot z NIP (jdg/spolka/fundacja — auto-fill GUS, osoba
-- reprezentująca) oraz osoba prywatna (konsument — pełny formularz
-- ręczny; osoba bez działalności nie występuje w GUS/CEIDG/KRS, więc
-- żaden auto-fill jej nie dotyczy; PESEL opcjonalny).
CREATE TABLE ecosystem_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  subject_type TEXT NOT NULL DEFAULT 'jdg'
    CHECK (subject_type IN ('osoba_prywatna', 'jdg', 'spolka', 'fundacja')),
  display_name TEXT NOT NULL,
  nip TEXT,
  phone TEXT,
  address TEXT,
  address_correspondence TEXT,
  pesel TEXT,
  representative TEXT,
  organization_id TEXT NOT NULL UNIQUE,
  personal_key_id TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'deleted')),
  tutorial_step INTEGER NOT NULL DEFAULT 0,
  tutorial_done INTEGER NOT NULL DEFAULT 0,
  tutorial_skipped INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ecosystem_accounts_org_idx ON ecosystem_accounts (organization_id);

-- Powiązania organizacji z aplikacjami rodziny: komplet trzech
-- (core/saldo/halo, active) powstaje przy rejestracji.
CREATE TABLE app_links (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  app_key TEXT NOT NULL CHECK (app_key IN ('core', 'saldo', 'halo')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, app_key)
);
CREATE INDEX app_links_org_idx ON app_links (organization_id, app_key);

-- Sesje logowania kontem ekosystemu (token eco_ pokazywany raz;
-- w bazie tylko hash). Sesja wskazuje konto; kontekst API bierze się
-- z osobistego klucza konta (api_keys, personal_key_id).
CREATE TABLE ecosystem_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES ecosystem_accounts (id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX ecosystem_sessions_account_idx ON ecosystem_sessions (account_id);

-- Zgody z pakietu prawnego zebrane przy rejestracji: każda zgoda
-- osobnym wierszem, z wersją dokumentu, którego dotyczyła (te same
-- teksty i wersje co zakładka „RODO i prawo"). Zgody marketingowe
-- nigdy nie są łączone z wymaganymi.
CREATE TABLE ecosystem_consents (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES ecosystem_accounts (id),
  consent_key TEXT NOT NULL,
  document_version TEXT NOT NULL,
  granted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (account_id, consent_key, document_version)
);
CREATE INDEX ecosystem_consents_account_idx ON ecosystem_consents (account_id);

-- Dowód pobrań rejestrowych po NIP (jak historia pobrań w SALDO):
-- status GUS, status białej listy VAT i pobrany profil — albo jawny
-- status gus_unconfigured. Żadnych fikcyjnych wyników.
CREATE TABLE registry_lookups (
  id TEXT PRIMARY KEY,
  nip TEXT NOT NULL,
  ip_hash TEXT,
  gus_status TEXT NOT NULL,
  vat_status TEXT,
  environment TEXT NOT NULL DEFAULT 'production',
  profile_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX registry_lookups_created_idx ON registry_lookups (created_at DESC);
CREATE INDEX registry_lookups_ip_idx ON registry_lookups (ip_hash, created_at DESC);
