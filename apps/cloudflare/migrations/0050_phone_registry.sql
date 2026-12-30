-- 0050: baza numerów AXUI w modelu WhatsApp (decyzja właściciela
-- 2026-12-30 06:22, projekt: ~/workspace/core-baza-numerow/
-- PROJEKT-WHATSAPP-2026-12-30.md). Numer telefonu (E.164) jest
-- publicznym adresem kontaktowym konta ekosystemu — mapowanym na
-- public_id z migracji 0043 — a rozmowy idą WebRTC w aplikacji
-- (sygnalizacja w Workerze CORE), bez operatora telekomunikacyjnego.
--
-- Prywatność rejestru: pełny numer widzi tylko właściciel konta
-- i usługi ekosystemu po zalogowanej sesji. Zapytania o osiągalność
-- idą po phone_hash (SHA-256 znormalizowanego numeru) i zwracają
-- wyłącznie osiągalność/możliwość połączenia — nigdy listy numerów
-- ani cudzego numeru.
--
-- Status: 'declared' (numer podany przy rejestracji/profilu, przed
-- weryfikacją) -> 'reachable' (po odebranym połączeniu testowym
-- CORE). Pełna weryfikacja SMS OTP to osobny, opcjonalny moduł
-- późniejszy (płatny dostawca) — nie blokuje działania rejestru.
CREATE TABLE phone_registry (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE,
  public_id INTEGER NOT NULL,
  phone_e164 TEXT NOT NULL UNIQUE,
  phone_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'declared' CHECK (status IN ('declared', 'reachable')),
  created_at TEXT NOT NULL,
  verified_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_phone_registry_public_id ON phone_registry (public_id);

-- Zwolnione numery (po zmianie numeru przez właściciela konta):
-- numer wraca do puli dopiero po okresie karencji (30 dni), żeby
-- cudze konto nie przejęło świeżo porzuconego adresu, na który
-- jeszcze mogą przychodzić połączenia i wiadomości.
CREATE TABLE phone_registry_released (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  phone_hash TEXT NOT NULL,
  released_at TEXT NOT NULL,
  release_after TEXT NOT NULL
);
CREATE INDEX idx_phone_registry_released_hash ON phone_registry_released (phone_hash, release_after);

-- Historia połączeń na koncie (kiedy, ile trwało, z kim z person)
-- — bez treści rozmów. KOREKTA ZAKRESU właściciela 2026-12-30
-- 06:30: w tym przyroście NIE ma połączeń użytkownik↔użytkownik
-- ani książki kontaktów. Jedynymi rozmówcami są persony platformy:
-- CORE (rozmowa głosowa użytkownika ze swoim CORE) i HALO
-- (sekretarka). direction: 'in' = persona dzwoni do użytkownika,
-- 'out' = użytkownik dzwoni do persony. Przekierowanie CORE -> HALO
-- w trakcie rozmowy zapisuje się w transferred_* (kiedy i powód,
-- jeśli padł w rozmowie).
CREATE TABLE call_log (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  persona TEXT NOT NULL DEFAULT 'core' CHECK (persona IN ('core', 'halo')),
  direction TEXT NOT NULL DEFAULT 'in' CHECK (direction IN ('in', 'out')),
  kind TEXT NOT NULL DEFAULT 'call' CHECK (kind IN ('call', 'test')),
  status TEXT NOT NULL CHECK (status IN ('ringing', 'completed', 'missed', 'rejected', 'busy', 'failed')),
  transferred_to TEXT,
  transferred_at TEXT,
  transfer_reason TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT,
  ended_at TEXT,
  duration_s INTEGER
);
CREATE INDEX idx_call_log_account ON call_log (account_id, created_at DESC);

-- Skrzynka wiadomości głosowych: notatki person (CORE/HALO) dla
-- właściciela konta — np. po nieodebranym połączeniu albo jako
-- wiadomość do oddzwonienia od HALO. Tekst jest odczytywany głosem
-- persony przy odsłuchu; kolumny audio zostają na przyszłe
-- nagrania. persona mówi, kto zostawił wiadomość.
CREATE TABLE voice_messages (
  id TEXT PRIMARY KEY,
  to_account_id TEXT NOT NULL,
  persona TEXT NOT NULL DEFAULT 'core' CHECK (persona IN ('core', 'halo')),
  kind TEXT NOT NULL DEFAULT 'persona_note' CHECK (kind IN ('audio', 'persona_note')),
  text TEXT,
  audio_base64 TEXT,
  audio_mime TEXT,
  created_at TEXT NOT NULL,
  listened_at TEXT
);
CREATE INDEX idx_voice_messages_to ON voice_messages (to_account_id, created_at DESC);
