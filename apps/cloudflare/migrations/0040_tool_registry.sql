-- CORE Cloudflare edition — E1: REJESTR NARZĘDZI v1 (projekt
-- środowiska CORE po bramce CORE, 2026-12-22; przyrost E1 =
-- dawne E3 z projektu pierwotnego, kolejność zmieniona przez
-- sędziego: rejestr idzie PIERWSZY, bo to tylko tabela w D1,
-- a kolejne przyrosty od razu korzystają z centralnej kontroli
-- uprawnień i logowania odrzuceń).
--
-- Do tej migracji narzędzia czatu żyły wyłącznie w kodzie
-- (integracje core_integrations + wewnętrzne core_account_status
-- wpisane w src/core.ts): dodanie narzędzia = przyrost kodu
-- mózgu. Od E1 każde narzędzie czatu ma WIERSZ w rejestrze
-- `tools` z:
--   - pełnym kontraktem wejścia (input_schema_json: kompletny
--     JSON Schema, nie skrót) i wyjścia (output_schema_json),
--   - bramką uprawnień (required_scope — scope, który kontekst
--     wywołującego MUSI nieść; '*' w presented scopes, 'admin'
--     i 'tools:*' też przechodzą, patrz src/tool-registry.ts),
--   - limitem wywołań na dobę (daily_call_limit; NULL = bez
--     limitu rejestru — limity pul/providerów działają jak dotąd),
--   - właścicielem narzędzia (owner: kto odpowiada za narzędzie;
--     'core' = wbudowane CORE, 'preset:<klucz>' = z presetu,
--     dla integracji = aplikacja rejestrująca),
--   - handlerem: handler_kind 'internal' (kod CORE, bez egress),
--     'integration' (handler_ref = id wiersza core_integrations —
--     dotychczasowy executor egress) albo 'registry' (narzędzie
--     dodane WYŁĄCZNIE wpisem rejestru; handler_ref nazywa
--     wbudowany, deterministyczny handler danych rejestru —
--     w v1: 'echo' i 'core_time'; nowe zachowanie = nowy wpis
--     + opcjonalnie handler, BEZ przebudowy logiki czatu).
--
-- organization_id '*' = wpis globalny (narzędzia wbudowane,
-- widoczne dla każdej organizacji); wpis z prawdziwym
-- organization_id przykrywa globalny o tej samej nazwie dla tej
-- organizacji (rozstrzyga src/tool-registry.ts: org wygrywa).
--
-- tool_rejections: LOG KAŻDEGO ODRZUCENIA. Bramka scope'ów
-- (i limit dobowy) zapisuje wiersz ZANIM zwróci odrzucenie —
-- odrzucenie bez wpisu w tym logu = przyrost niekompletny
-- (kryterium odbioru bramki CORE). Wiersz niesie narzędzie,
-- wymagany scope, scope'y przedstawione przez wywołującego
-- i powód ('missing_scope' | 'rate_limit'); treść argumentów
-- NIE jest logowana (mogą nieść dane użytkownika).
--
-- tool_invocations: księga wywołań PRZEZ REJESTR (dozwolonych):
-- podstawa licznika limitu dobowego i dowód, że wywołanie zgodne
-- z kontraktem przeszło. Wywołania integracji nadal księgują się
-- w core_tool_calls (bez zmiany zachowania); rejestr dokłada
-- własny wiersz obok, nie zamiast.

CREATE TABLE tools (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT '*',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  input_schema_json TEXT NOT NULL DEFAULT '{"type":"object","properties":{},"additionalProperties":false}',
  output_schema_json TEXT NOT NULL DEFAULT '{"type":"object","properties":{}}',
  required_scope TEXT NOT NULL DEFAULT 'core:write',
  daily_call_limit INTEGER,
  owner TEXT NOT NULL DEFAULT 'core',
  handler_kind TEXT NOT NULL DEFAULT 'integration' CHECK (handler_kind IN ('internal','integration','registry')),
  handler_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, name)
);
CREATE INDEX tools_org_status_idx ON tools (organization_id, status, name);

CREATE TABLE tool_rejections (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  required_scope TEXT,
  presented_scopes_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL CHECK (reason IN ('missing_scope','rate_limit','tool_disabled')),
  actor_id TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX tool_rejections_org_idx ON tool_rejections (organization_id, created_at DESC);
CREATE INDEX tool_rejections_tool_idx ON tool_rejections (organization_id, tool_name, created_at DESC);

CREATE TABLE tool_invocations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL,
  actor_id TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX tool_invocations_org_tool_day_idx ON tool_invocations (organization_id, tool_name, created_at DESC);
