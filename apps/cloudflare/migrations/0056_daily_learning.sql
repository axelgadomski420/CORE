-- CORE Cloudflare edition (0.75.0-codzienne-uczenie) — DZIENNY
-- CYKL UCZENIA: warstwy A+B planu ciągłego uczenia
-- (~/workspace/proactivity/CORE-UCZENIE-CIAGLE-plan-2026-12-30.md,
-- kroki K1–K2; polecenie właściciela 2026-12-30: „zrób tak, żeby
-- codziennie był mądrzejszy").
--
-- learning_corpus: korpus uczenia budowany przez koło danych
-- (src/daily-learning.ts). Wchodzi wyłącznie praca SYSTEMU ze
-- statusem ZWERYFIKOWANYM (rozliczone prognozy i scenariusze —
-- wynik zapisany w danych CORE), nigdy prywatne treści
-- użytkowników aplikacji. Każdy rekord niesie pochodzenie
-- (source + source_ref + verified_via), a deduplikacja jest
-- twarda: UNIQUE (organization_id, source, source_ref) oraz
-- UNIQUE (organization_id, content_hash). record_json ma format
-- zgodny z korpusem CORE-Train (dataset_v*.jsonl: messages
-- user/assistant + source + pola pochodzenia), więc eksport
-- JSONL z tej tabeli dokłada się do datasetu rund wagowych bez
-- konwersji.
--
-- learning_daily_reports: jeden raport na organizację na dobę
-- warszawską. Raport powstaje także dla dnia bez danych (zera +
-- adnotacja) i dla organizacji bez zgody na uczenie (status
-- skipped_no_learning_consent) — cykl nigdy nie milczy bez
-- śladu, jak księga przebiegów silnika scenariuszy.

CREATE TABLE learning_corpus (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('model_forecast','brain_forecast','strategy_forecast','scenario')),
  source_ref TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  record_json TEXT NOT NULL,
  verified_via TEXT NOT NULL,
  day_key TEXT NOT NULL,
  harvested_at TEXT NOT NULL,
  UNIQUE (organization_id, source, source_ref),
  UNIQUE (organization_id, content_hash)
);
CREATE INDEX learning_corpus_org_idx ON learning_corpus (organization_id, harvested_at DESC);
CREATE INDEX learning_corpus_org_source_idx ON learning_corpus (organization_id, source, harvested_at DESC);

CREATE TABLE learning_daily_reports (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed','failed','skipped_no_learning_consent')),
  settled_brain INTEGER NOT NULL DEFAULT 0,
  settled_strategy INTEGER NOT NULL DEFAULT 0,
  settled_scenarios INTEGER NOT NULL DEFAULT 0,
  settled_model INTEGER NOT NULL DEFAULT 0,
  pending_unverifiable INTEGER NOT NULL DEFAULT 0,
  awaiting_fact INTEGER NOT NULL DEFAULT 0,
  harvested_new INTEGER NOT NULL DEFAULT 0,
  harvested_by_source_json TEXT NOT NULL DEFAULT '{}',
  capped_by_source_json TEXT NOT NULL DEFAULT '{}',
  corpus_total INTEGER NOT NULL DEFAULT 0,
  calibration_json TEXT NOT NULL DEFAULT '{}',
  note TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, day_key)
);
CREATE INDEX learning_daily_reports_org_idx ON learning_daily_reports (organization_id, day_key DESC);
