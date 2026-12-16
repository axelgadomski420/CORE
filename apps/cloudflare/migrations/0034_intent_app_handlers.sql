-- Przyrost ARCYDZIEŁO 0.34 (2026-12-16): rejestr kontraktów
-- aplikacji ekosystemu dla Języka Intencji (src/intent.ts).
--
-- Do tego przyrostu zdolności aplikacyjne (HALO/SALDO/LUMLIST)
-- były `pending_deploy` bez żadnego mechanizmu po stronie CORE:
-- executeStep nie umiał wysłać kroku do aplikacji, więc każdy
-- taki plan kończył na 409 niezależnie od stanu aplikacji. Ta
-- tabela jest brakującym rejestrem: aplikacja (przez admin API
-- CORE) zgłasza endpoint swojego kontraktu dla zdolności, a
-- silnik intencji wysyła do niego podpisany (HMAC-SHA256,
-- APPLINK_SECRET) dispatch i przyjmuje dowód aplikacji
-- (summary/ref_id) jako dowód kroku. Brak wpisu = uczciwe 409
-- intent_handler_not_registered, nigdy fikcyjne wykonanie.
--
-- Tabela addytywna; stary kod jej nie czyta, więc migracja jest
-- bezpieczna także przed deployem kodu.
CREATE TABLE IF NOT EXISTS intent_app_handlers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  app TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, capability_id)
);
CREATE INDEX IF NOT EXISTS idx_intent_app_handlers_org ON intent_app_handlers (org_id);
