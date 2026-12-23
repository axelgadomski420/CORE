-- 0045 (CF-30, CORE 0.60.0-epicka-rejestracja): model DWUETAPOWY
-- rejestracji ekosystemu + pola epickiego profilu.
--
-- Decyzja właściciela (2026-12-23 02:47): „Darmowa rejestracja
-- daje dostęp tylko do samouka i daje ID i wprowadzenia; po
-- samouku reklama możliwości i oferta pełnej rejestracji konta
-- za 15 złotych."
--
-- Stan wstępny trzyma OSOBNA oś `registration_stage`, a nie
-- kolumna `status`: status ma CHECK ('active','suspended',
-- 'deleted') z migracji 0024, a przebudowa tabeli pod D1
-- (egzekwowane klucze obce, kaskady przy DROP) byłaby
-- nieproporcjonalnym ryzykiem dla tego przyrostu. Dwie osie są
-- zresztą uczciwym modelem: status = cykl życia konta,
-- registration_stage = etap rejestracji ('free' = tylko
-- samouczek i wprowadzenie, bez adresu @axui.pl i bez dostępu
-- do aplikacji; 'full' = po opłaconej aktywacji webhooka).
--
-- DEFAULT 'full': każde konto sprzed tego przyrostu jest z
-- definicji pełne (powstawało w modelu jednoetapowym z adresem
-- od razu). Nowe rejestracje ustawiają 'free' wprost w INSERT.
ALTER TABLE ecosystem_accounts ADD COLUMN registration_stage TEXT NOT NULL DEFAULT 'full';

-- Epicki profil (projekt EPICKI-PROFIL-AXUI): osobisty wariant
-- koloru znaku AX właściciela konta — jeden z sześciu kolorów
-- podmiotów ekosystemu (walidacja w kodzie, PROFILE_ACCENTS);
-- NULL = kolor podmiotu CORE (indygo). Przełącznik publicznej
-- nazwy na stronie /p/<ID>: 1 = imię i nazwisko (domyślnie,
-- jak przed przyrostem), 0 = sam numer.
ALTER TABLE ecosystem_accounts ADD COLUMN profile_accent TEXT;
ALTER TABLE ecosystem_accounts ADD COLUMN profile_show_name INTEGER NOT NULL DEFAULT 1;
