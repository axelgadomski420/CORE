-- 0.74.0-expurr-stream: dzienny licznik pytań Expurra po stronie
-- CORE (trasa POST /v1/core/expurr/chat/stream). Jeden wiersz na
-- (organizacja klucza aplikacji, aplikacja, klucz użytkownika
-- końcowego przekazany przez backend aplikacji, dzień warszawski).
-- Licznik rośnie wyłącznie po udanej odpowiedzi modelu — naliczenie
-- robi src/expurr.ts (consumeExpurrQuestion) raz, przy zdarzeniu
-- done strumienia, nigdy per token.
CREATE TABLE IF NOT EXISTS expurr_daily_usage (
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  user_key TEXT NOT NULL,
  day TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, application_id, user_key, day)
);
