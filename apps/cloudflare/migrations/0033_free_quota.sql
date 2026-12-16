-- Przyrost POTWÓR / HARD STOP (2026-12-16, wymóg właściciela):
-- „deterministyczny licznik zużycia darmowych limitów per dostawca;
-- po osiągnięciu granicy dostawca jest ODCINANY do resetu okna
-- (quota_free_exhausted), NIGDY nie przechodzi w płatne wywołanie".
-- Dwie tabele addytywne; stary kod ich nie czyta, więc migracja
-- jest bezpieczna także przed deployem kodu.
--
-- provider_quota_windows: liczniki wywołań i tokenów wejścia per
-- dostawca i okno (minuta / dzień). Okno dzienne Gemini liczy się
-- wg doby pacyficznej (reset RPD o północy PT — dokumentacja
-- Google), pozostałe wg UTC.
-- provider_quota_state: ostatni czas wywołania (pacing Groq) oraz
-- aktywna blokada z powodem i czasem resetu.
CREATE TABLE IF NOT EXISTS provider_quota_windows (
  provider TEXT NOT NULL,
  window_kind TEXT NOT NULL,
  window_key TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, window_kind, window_key)
);
CREATE TABLE IF NOT EXISTS provider_quota_state (
  provider TEXT PRIMARY KEY,
  last_call_at TEXT,
  blocked_until TEXT,
  block_reason TEXT,
  updated_at TEXT NOT NULL
);
