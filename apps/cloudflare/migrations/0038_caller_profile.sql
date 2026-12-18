-- CORE Cloudflare edition (PROFIL ROZMÓWCY, etap A, 2026-12-18) —
-- jedna tożsamość numer ↔ e-mail ↔ konto staje się widokiem:
-- profil rozmówcy składany na żądanie z rejestrów CORE
-- (koncepcja: ~/workspace/proactivity/INNOWACJA-PROFIL-ROZMOWCY-2026-12-18.md).
--
--  1. telephony_cases dostaje klucz osoby: sprawa z telefonu
--     przestaje być sprawą „numeru", a staje się sprawą OSOBY
--     (połączenie K1 — jedna sprawa osoby dla telefonu i poczty).
--     Kolumna wypełnia się z rozpoznania połączenia (telephony_calls
--     .person_id) w momencie tworzenia sprawy; sprawy sprzed tej
--     migracji zostają z NULL — resolver profilu dokłada je wtedy
--     po numerze dzwoniącego, niczego nie dopisując wstecz.
--  2. Indeks odpytywania faktów kontaktowych po wartości
--     znormalizowanej: resolver profilu rozwiązuje numer i adres
--     w osobę WYŁĄCZNIE dokładnym dopasowaniem faktu kontaktowego
--     (kategoria 'contact'), nigdy podobieństwem — podobieństwo jest
--     co najwyżej flagą ostrzeżenia (tarcza), nie tożsamością.

ALTER TABLE telephony_cases ADD COLUMN person_id TEXT;
CREATE INDEX telephony_cases_person_idx
  ON telephony_cases (organization_id, person_id, status, created_at DESC);
CREATE INDEX person_facts_contact_value_idx
  ON person_facts (organization_id, category, predicate, normalized_value, status);
