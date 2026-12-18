-- Przyrost POCZTA-AXUI (2026-12-18): adres pocztowy tożsamości
-- @axui.pl przydzielany przy rejestracji konta ekosystemu
-- (trójtożsamość właściciela: konto + adres + numer; decyzja
-- 2026-12-17: domyślna domena tożsamości = axui.pl).
--
-- Adres jest IDENTYFIKATOREM w modelu bezskrzynkowym: domena axui.pl
-- ma catch-all Cloudflare Email Routing kierujący do Workera LENS
-- (LUMLIST), gdzie poczta staje się kartami decyzji — nie ma skrzynki
-- ani magazynu poczty. Ta tabela jest rejestrem przydziałów: adres
-- jest unikalny globalnie (PRIMARY KEY), jedno konto ma co najwyżej
-- jeden adres (UNIQUE na account_id), a kolizje imienia i nazwiska
-- rozstrzyga sufiks liczbowy od 2 (src/mail-identity.ts) — zgodnie
-- z modułem ~/workspace/axui-identity (testy 14/14), którego logikę
-- ten przyrost przenosi do CORE.
--
-- Wiersz powstaje w TYM SAMYM batchu D1 co konto (registerAccount),
-- więc awaria przydziału cofa całą rejestrację — nie istnieje konto
-- bez adresu ani adres bez konta. Konta sprzed tej migracji nie mają
-- wiersza (adres: null w API) — przydział wsteczny to osobna decyzja.
CREATE TABLE IF NOT EXISTS ecosystem_mail_addresses (
  address TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE REFERENCES ecosystem_accounts (id),
  organization_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ecosystem_mail_addresses_account_idx ON ecosystem_mail_addresses (account_id);
