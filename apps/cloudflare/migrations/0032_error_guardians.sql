-- Przyrost PIRAMIDA / „BŁĄD RAZ" (2026-12-16, polecenie właściciela:
-- „mają się uczyć na błędach i popełnionego błędu nie popełniać").
-- Jedna tabela addytywna; stary kod jej nie czyta, więc migracja
-- jest bezpieczna także przed deployem kodu.
--
-- error_guardians: rejestr STRAŻNIKÓW — deterministycznych reguł,
-- które powstają z rozstrzygniętych porażek (src/error-once.ts).
-- Strażnik różni się od anti-repeat (CF-7) trzema rzeczami:
--  1. jest jawny i nazwany (sygnatura = typ błędu + podmiot +
--     domena), a nie wyliczaną na bieżąco statystyką prób;
--  2. obejmuje też błędy SEMANTYCZNE, które nie są wyjątkami
--     (pusty wynik zaliczony jako sukces, VERIFY od formy);
--  3. zdejmuje go wyłącznie promocja ludzka (status 'retired'
--     z polem retired_by) — żaden mechanizm automatyczny, żaden
--     upływ czasu i żadne uzasadnienie retry go nie kasuje.
-- Sygnatura jest unikalna per organizacja: ten sam błąd uczy raz.
CREATE TABLE IF NOT EXISTS error_guardians (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  guardian_kind TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  domain TEXT,
  failure_id TEXT,
  rule_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  retired_by TEXT,
  retired_at TEXT,
  retire_reason TEXT,
  UNIQUE (org_id, signature)
);
CREATE INDEX IF NOT EXISTS error_guardians_subject_idx ON error_guardians (org_id, subject_ref, status);
CREATE INDEX IF NOT EXISTS error_guardians_status_idx ON error_guardians (org_id, status);
