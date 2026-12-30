-- CF-35b: weryfikacja SMS numeru przez Firebase Phone Auth
-- (decyzja właściciela 2026-12-30; projekt Firebase `axui-core`
-- na koncie effdoa@gmail.com, konfiguracja:
-- ~/workspace/core-baza-numerow/FIREBASE-KONFIG.md). Ścieżka
-- OPCJONALNA obok weryfikacji lekkiej (połączenie testowe):
-- klient Firebase w aplikacji wysyła kod na numer użytkownika,
-- serwer CORE weryfikuje token Firebase (podpis kluczami Google,
-- aud/iss projektu) i dopiero wtedy oznacza numer jako
-- zweryfikowany SMS-em. Aktywacja ścieżki wymaga sekretu Workera
-- FIREBASE_SERVICE_ACCOUNT_JSON — bez niego trasy SMS zwracają
-- 503 sms_not_configured (fail-closed), a weryfikacja lekka
-- działa niezależnie.
--
-- sms_attempts: własne limity CORE jako bezpiecznik puli
-- Firebase (quota startowa 10 wysłanych SMS/dobę): zliczamy
-- rozpoczęcia wysyłki (sms-begin) i próby weryfikacji po hashu
-- numeru i IP — bez treści kodów i bez pełnych numerów w logu.

ALTER TABLE phone_registry ADD COLUMN sms_verified_at TEXT;

CREATE TABLE sms_attempts (
  id TEXT PRIMARY KEY,
  phone_hash TEXT NOT NULL,
  ip TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('send', 'verify')),
  success INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sms_attempts_phone ON sms_attempts (phone_hash, kind, created_at DESC);
CREATE INDEX idx_sms_attempts_ip ON sms_attempts (ip, kind, created_at DESC);
CREATE INDEX idx_sms_attempts_created ON sms_attempts (created_at DESC);
