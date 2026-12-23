-- 0046 (CF-32, CORE 0.62.0-rejestracja-abonament): pełna
-- rejestracja jako ABONAMENT 15 zł/mies. (decyzja właściciela
-- 2026-12-23 03:36; wcześniej 15 zł jednorazowo, CF-30).
-- Konto pamięta swoją subskrypcję Stripe, żeby zdarzenia cyklu
-- życia (odnowienie / zakończenie) trafiały w dobre konto;
-- adres pocztowy dostaje oś zawieszenia: po zakończeniu
-- abonamentu adres PRZESTAJE DZIAŁAĆ, ale wiersz zostaje —
-- ten sam adres wraca po wznowieniu (numer ID i dane konta
-- zostają zachowane, konto wraca tylko do etapu 'free').
ALTER TABLE ecosystem_accounts ADD COLUMN stripe_subscription_id TEXT;
ALTER TABLE ecosystem_accounts ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE ecosystem_accounts ADD COLUMN registration_period_end TEXT;
ALTER TABLE ecosystem_mail_addresses ADD COLUMN suspended_at TEXT;
-- Roszczenia zdarzeń cyklu życia subskrypcji (dokładnie-raz,
-- ten sam wzorzec co stripe_events dla checkoutów).
CREATE TABLE IF NOT EXISTS stripe_subscription_events (
  event_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  type TEXT NOT NULL,
  organization_id TEXT,
  created_at TEXT NOT NULL
);
