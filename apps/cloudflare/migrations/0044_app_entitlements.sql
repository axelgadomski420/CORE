-- CORE Cloudflare edition — przyrost 0.59.0-lens-przez-core
-- (2026-12-23): UPRAWNIENIA APLIKACJI EKOSYSTEMU (app_entitlements).
--
-- Mechanizm, którym CORE — dom tożsamości ekosystemu — dzieli się
-- z aplikacjami statusem płatnych poziomów: wiersz mówi, że
-- organizacja konta ekosystemu ma aktywny poziom aplikacji
-- (dziś: LENS PRO). Wiersz powstaje WYŁĄCZNIE po zweryfikowanym
-- webhooku Stripe (checkout.session.completed, rodzaj zakupu
-- 'lens' — src/stripe.ts); żaden endpoint nie włącza uprawnienia
-- bezpośrednio, tak jak żaden nie aktywuje agenta ani pakietu
-- minut poza webhookiem.
--
-- Klucz naturalny to (organization_id, app_key): jedno uprawnienie
-- na aplikację na organizację; ponowna aktywacja (odnowienie
-- subskrypcji, retry webhooka) aktualizuje ten sam wiersz.
-- status: 'active' — dziś jedyny zapisywany; kolumna zostawia
-- miejsce na uczciwe 'canceled'/'past_due', gdy dojdzie obsługa
-- zdarzeń końca subskrypcji (poza tym przyrostem).
CREATE TABLE app_entitlements (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  app_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'canceled', 'past_due')),
  source TEXT NOT NULL,
  ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, app_key)
);
CREATE INDEX app_entitlements_org_idx ON app_entitlements (organization_id);
