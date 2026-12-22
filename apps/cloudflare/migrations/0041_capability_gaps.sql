-- CORE Cloudflare edition — SKOK 1 rundy 2 programu „DUMA"
-- (2026-12-22): REJESTR BRAKÓW (capability_gaps).
--
-- Hipoteza skoku: najcenniejsze dane produktu to momenty
-- „nie umiem". Do tej migracji znikały bez śladu: model prosił
-- o narzędzie, którego nie ma; bramka rejestru odrzucała
-- wywołanie przez scope; scenariusz kończył się detector_missed.
-- Od 0041 każde takie zdarzenie UPSERTUJE propozycję nowej
-- zdolności w tej tabeli — po fingerprintcie kształtu żądania,
-- więc powtórka tego samego braku PODBIJA licznik wystąpień,
-- zamiast tworzyć duplikat. Roadmapa pisze się z prawdziwego
-- użycia, z częstością, a właściciel wdraża brak rozmową
-- („wdrażaj brak nr 3") jako wpis rejestru narzędzi + handler,
-- bez przebudowy mózgu (mechanizm E1, migracja 0040).
--
-- PRYWATNOŚĆ KSZTAŁTU (reguła twarda tabeli): wiersz niesie
-- WYŁĄCZNIE kształt żądania — nazwy kluczy argumentów i typy
-- ich wartości (patrz shapeFromArgs w src/capability-gaps.ts)
-- oraz proponowany kontrakt wejścia/wyjścia wyprowadzony z tego
-- kształtu. ŻADNA surowa wartość argumentu, treść rozmowy,
-- tytuł scenariusza ani termin sygnału NIE trafia do tej tabeli:
-- przykładowe żądanie jest z definicji zredagowane do kształtu
-- (example_shape_json = ten sam opis kształtu, nie przykład
-- z danymi). Treści prywatne nie istnieją w tym rejestrze,
-- więc jego odczyt (core:read) nie jest kanałem wycieku.
--
-- source:
--   'missing_tool'    — tura czatu poprosiła o narzędzie,
--                       którego rejestr ani integracje nie znają
--                       (hook w executeCoreToolCall, src/core.ts);
--   'scope_rejection' — bramka rejestru narzędzi odrzuciła
--                       wywołanie z powodu missing_scope
--                       (to samo zdarzenie, które pisze wiersz
--                       w tool_rejections; hook w dispatchToolCall,
--                       src/tool-registry.ts);
--   'detector_missed' — scenariusz rozliczony jako 'occurred'
--                       przy signal_hits = 0 (hook w settleScenario,
--                       src/scenarios.ts).
--
-- status: cykl życia propozycji. 'proposed' = czeka na decyzję
-- właściciela; 'accepted' = właściciel kazał wdrażać (wdrożenie
-- = wpis w tools + handler, rejestr braków niczego sam nie
-- wykonuje); 'dismissed' = odrzucona świadomie. Ta migracja
-- i ten przyrost NIE zmieniają statusów automatycznie — decyzja
-- należy do rozmowy z właścicielem, nie do kodu.

CREATE TABLE capability_gaps (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('missing_tool','scope_rejection','detector_missed')),
  proposed_name TEXT NOT NULL,
  proposed_input_schema_json TEXT NOT NULL DEFAULT '{"type":"object","properties":{},"additionalProperties":false}',
  proposed_output_schema_json TEXT NOT NULL DEFAULT '{"type":"object","properties":{}}',
  example_shape_json TEXT NOT NULL DEFAULT '{}',
  occurrences INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','dismissed')),
  actor_id TEXT,
  session_id TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, fingerprint)
);
CREATE INDEX capability_gaps_org_rank_idx ON capability_gaps (organization_id, status, occurrences DESC, last_seen_at DESC);
CREATE INDEX capability_gaps_org_source_idx ON capability_gaps (organization_id, source, last_seen_at DESC);
