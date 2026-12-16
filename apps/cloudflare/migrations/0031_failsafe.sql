-- CF-27 (2026-12-16): BEZPIECZNIKI — przełączanie awaryjne CORE
-- (polecenie właściciela: „daj jakieś bezpieczniki, że przełącza jak
-- go wyłącza"). Cztery tabele, wszystkie addytywne; stary kod ich nie
-- czyta, więc migracja jest bezpieczna także przed deployem kodu.
--
-- circuit_breakers: stan wyłączników obwodowych (GLOBALNY — zdrowie
-- dostawcy nie zależy od organizacji). Klucze: 'provider:<id>' (czat),
-- 'model:workers-ai' (fundament płaszczyzny misji), 'integration:<id>'
-- (zarejestrowane integracje organizacji). Maszyna stanów i parametry:
-- src/failsafe.ts (BREAKER_*).
CREATE TABLE circuit_breakers (
  circuit_key TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'closed',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  total_opens INTEGER NOT NULL DEFAULT 0,
  opened_at TEXT,
  last_failure_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  alerted_at TEXT,
  updated_at TEXT NOT NULL
);

-- brain_mode_events: historia przełączeń trybu mózgu per organizacja
-- (full | degraded | rules_only | off) — kto/kiedy/dlaczego. Zapisuje
-- wyłącznie ZMIANĘ trybu (recordBrainModeIfChanged w src/failsafe.ts);
-- właściciel czyta ją w GET /v1/core/status (blok failsafe).
CREATE TABLE brain_mode_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  from_mode TEXT,
  to_mode TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_brain_mode_events_org ON brain_mode_events (org_id, created_at DESC);

-- app_outbox: skrzynka nadawcza aplikacji ekosystemu (SALDO/HALO/
-- LUMEN). Gdy Brain jest wyłączony albo niedostępny, aplikacja zapisuje
-- zamierzone akcje LOKALNIE i po powrocie CORE odtwarza je wsadowo
-- przez POST /v1/brain/outbox/replay. UNIQUE (org, aplikacja,
-- client_id) = deduplikacja: ponowne odtworzenie tej samej akcji jest
-- bezpieczne i zwraca status 'duplicate' bez ponownego wykonania.
CREATE TABLE app_outbox (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  client_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dispatch_status TEXT NOT NULL DEFAULT 'stored',
  dispatch_ref TEXT,
  dispatch_error TEXT,
  received_at TEXT NOT NULL,
  UNIQUE (org_id, application_id, client_id)
);
CREATE INDEX idx_app_outbox_org ON app_outbox (org_id, received_at DESC);

-- chat_response_cache: najniższy szczebel drabiny czatu — odpowiedź
-- modelu na DOKŁADNIE to samo pytanie tej samej organizacji, podana
-- ponownie (i oznaczona served_by='cache'), gdy żaden model nie może
-- odpowiedzieć. Klucz: SHA-256 znormalizowanej ostatniej wiadomości
-- użytkownika. Zapis tylko po ukończonej turze modelowej.
CREATE TABLE chat_response_cache (
  org_id TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  answer_text TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, prompt_hash)
);
