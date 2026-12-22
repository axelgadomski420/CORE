-- CORE Cloudflare edition — przyrost 0.53.0-dokumenty, część 2
-- (2026-12-22): GENEROWANIE DOKUMENTÓW ROZMOWĄ — szkice CORE.
--
-- Gdy żądanie dokumentowe z rozmowy NIE jest pokryte przez żaden
-- wzór z rejestrów SALDO ani LEGAL (wykrywanie braku pokrycia:
-- src/document-generation.ts, na katalogach pobranych tą samą
-- bramą egress co widok dokumentów), CORE generuje profesjonalny
-- szkic dokumentu z opisu użytkownika kolektywem darmowych modeli
-- i zapisuje go TUTAJ — w magazynie CORE, obok innych bytów
-- trwałości tego Workera (D1, wzorzec migracji numerowanych).
--
-- UCZCIWOŚĆ WIERSZA (reguły twarde tabeli):
--   - treść szkicu powstaje WYŁĄCZNIE z faktów podanych przez
--     użytkownika w żądaniu (request_text jest zachowane jako
--     dowód pochodzenia); luki w treści szkicu to jawne znaczniki
--     [DO UZUPEŁNIENIA: …], a ich lista jest zdublowana
--     w gaps_json, żeby widok dokumentów pokazał je bez parsowania;
--   - każdy szkic niesie oznaczenie „wygenerowany z opisu — wzór
--     roboczy do weryfikacji, nie porada prawna" (stała
--     GENERATED_DOCUMENT_MARKING w src/document-generation.ts)
--     w samej treści, od pierwszego wiersza;
--   - status jest zawsze 'generated' — szkic NIGDY nie udaje
--     wzoru z rejestru SALDO/LEGAL; widok dokumentów pokazuje go
--     osobno, ze statusem „wygenerowany";
--   - provider/model zapisują, który model kolektywu wygenerował
--     szkic (dowód trasy; tylko darmowe modele — runChatTurn).
--
-- Tabela NIE zastępuje rejestrów SALDO/LEGAL: gdy wzór istnieje,
-- dokument powstaje w aplikacji rejestru jej generatorem,
-- a tutaj nie powstaje żaden wiersz (ścieżka 'covered').

CREATE TABLE generated_documents (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  title TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  request_text TEXT NOT NULL,
  content TEXT NOT NULL,
  gaps_json TEXT NOT NULL DEFAULT '[]',
  provider TEXT,
  model TEXT,
  session_id TEXT,
  actor_id TEXT,
  status TEXT NOT NULL DEFAULT 'generated' CHECK (status IN ('generated')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX generated_documents_org_idx ON generated_documents (organization_id, created_at DESC);
