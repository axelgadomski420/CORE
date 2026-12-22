-- CORE Cloudflare edition — SILNIK SCENARIUSZY (decyzja
-- właściciela 2026-12-22 10:14; projekt: docs/SCENARIOS.md;
-- audyt workflow 2026-12-22, przyrost P6): najtańsze modele
-- wymyślają scenariusze przyszłych sytuacji NA FAKTACH, CORE
-- przygotowuje ich załatwienie, zanim staną się problemem,
-- a kalibracja rozlicza scenariusze jak prognozy.
--
-- core_scenarios: rejestr scenariuszy. Każdy wiersz nazywa
-- swojego producenta (generator_provider/generator_model) —
-- bez producenta scenariusz nie mógłby zarabiać kapitału
-- kalibracji — oraz powiązaną prognozę w model_forecasts
-- (forecast_id, domena 'scenario'): rozliczenie scenariusza
-- rozlicza tę prognozę Brierem przez settleModelForecast,
-- więc trafność generatora zmienia jego kapitał w domenie
-- 'scenario' dokładnie tak, jak trafność prognoz zmienia
-- kapitał w pozostałych domenach (pętla: prognoza → wynik →
-- rozliczenie → lekcja w routingu i w kontekście generatora).
-- Status 'proposed' jest martwy decyzyjnie (jak propozycje
-- pamięci): scenariusz niczego nie zmienia, dopóki właściciel
-- go nie przyjmie. detector_missed przy rozliczeniu 'occurred'
-- oznacza: zdarzenie nastąpiło, a detektor ani razu nie
-- zapalił sygnałów — rozliczalny błąd predykcji warstwy
-- detekcji, nie cicha strata (doprecyzowanie właściciela
-- 2026-12-22 13:36: błędy wracają do uczenia, nie znikają).
--
-- core_scenario_signals: historia trafień detektora (które
-- sygnały, na jakich faktach, kiedy) — sygnał podnosi gotowość
-- scenariusza, ale NIGDY nie rozlicza go sam: rozliczenie
-- wymaga zdarzenia albo końca okna (src/scenarios.ts).
--
-- core_scenario_runs: księga przebiegów silnika (generacja
-- okresowa i ogon przewidywania z etapu 3): każdy przebieg —
-- także pominięty (brak faktów, kap dzienny) i zdegradowany
-- (drabina nie obsłużyła modelem) — zostawia wiersz z powodem,
-- żeby silnik nigdy nie milczał bez śladu. Same wywołania
-- modeli przebiegów żyją w model_calls / llm_usage_events
-- (runChatTurn księguje każdą próbę), więc porażki tras
-- (pustki, 429, cooldowny) wracają do optymalizatora tras
-- jak porażki każdej innej tury.

CREATE TABLE core_scenarios (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  area TEXT NOT NULL DEFAULT 'core',
  title TEXT NOT NULL,
  situation TEXT NOT NULL,
  signals_json TEXT NOT NULL DEFAULT '[]',
  probability REAL NOT NULL,
  impact REAL NOT NULL,
  preparation TEXT,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','rejected','prepared','settled')),
  generator_provider TEXT NOT NULL,
  generator_model TEXT NOT NULL,
  facts_hash TEXT,
  forecast_id TEXT,
  horizon_days INTEGER NOT NULL DEFAULT 30,
  signal_hits INTEGER NOT NULL DEFAULT 0,
  signals_fired_at TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('occurred','not_occurred','occurred_differently')),
  detector_missed INTEGER NOT NULL DEFAULT 0,
  settle_note TEXT,
  settled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX core_scenarios_org_status_idx ON core_scenarios (organization_id, status, created_at DESC);
CREATE INDEX core_scenarios_org_title_idx ON core_scenarios (organization_id, title);

CREATE TABLE core_scenario_signals (
  id TEXT PRIMARY KEY,
  scenario_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  fact_text TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX core_scenario_signals_scenario_idx ON core_scenario_signals (scenario_id, created_at DESC);

CREATE TABLE core_scenario_runs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('generation','tail')),
  status TEXT NOT NULL CHECK (status IN ('completed','skipped','degraded')),
  reason TEXT,
  provider TEXT,
  model TEXT,
  weight_class TEXT,
  scenarios_created INTEGER NOT NULL DEFAULT 0,
  scenarios_dropped INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX core_scenario_runs_org_idx ON core_scenario_runs (organization_id, kind, created_at DESC);
