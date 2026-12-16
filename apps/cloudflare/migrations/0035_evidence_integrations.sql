-- Przyrost DOWODY (2026-12-16): integracje dowodowe Tavily
-- i Firecrawl w rejestrze integracji CORE + szablon misji
-- z krokiem EVIDENCE.
--
-- Kontekst: właściciel polecił „dodać API w workflow CORE".
-- Tavily (szukanie z treścią i źródłami) i Firecrawl (ekstrakcja
-- strony do markdown) wchodzą do CORE jako PRESETY rejestru
-- integracji (mechanizm CF-12) — bez nowych bytów i bez nowych
-- ścieżek sieciowych: wywołania idą istniejącą bramką egress
-- `integration_call` (audyt przed połączeniem, Bearer z nazwanego
-- sekretu Workera, breaker CF-27 per integracja).
--
-- Różnica wobec presetów CF-12: endpoint tych usług jest STAŁY
-- (api.tavily.com / api.firecrawl.dev), więc szablon niesie go
-- w config_json jako `endpoint_url`, a aktywacja bierze go stamtąd,
-- gdy właściciel nie poda własnego (src/presets.ts). Wymagana jest
-- wyłącznie NAZWA sekretu Workera (TAVILY_API_KEY /
-- FIRECRAWL_API_KEY) — wartość sekretu nigdy nie wchodzi do D1.
-- Aktywacja bez nazwy sekretu zostaje 'unconfigured' (widoczna,
-- niewywoływalna); aktywacja z nazwą, ale bez ustawionego sekretu
-- Workera, degraduje się przy wywołaniu błędem 'unconfigured'
-- bramki — nigdy udawanymi wynikami.
--
-- Limity darmowych tierów (lista API 2026-12-16, zweryfikowane
-- u dostawców): Tavily 1 000 kredytów/mies. (search basic = 1,
-- advanced = 2), Firecrawl 1 000 kredytów/mies. (scrape = 1/strona).
-- Limit miesięczny niesie config preseta (`monthly_credit_cap`),
-- a krok EVIDENCE rozlicza go deterministycznie z księgi
-- core_tool_calls (src/evidence.ts).
--
-- Polityka danych Tavily: zapytania są przechowywane i mogą służyć
-- poprawie/treningowi po stronie dostawcy — zapytania dowodowe
-- przechodzą przez strażnika w src/evidence.ts, który blokuje
-- wzorce danych osobowych (PESEL, e-mail, telefon). Firecrawl
-- pobiera wyłącznie publiczne URL-e wskazane przez wyniki Tavily
-- albo jawnie przez krok misji.
--
-- Migracja czysto addytywna (INSERT do istniejących tabel);
-- stary kod jej nie czyta inaczej niż dotychczasowe presety,
-- więc jest bezpieczna także przed deployem kodu.

INSERT INTO core_presets (preset_key, name, description, tool_name, method, parameters_json, required_secrets_json, required_fields_json, config_json, created_at) VALUES
  ('evidence_tavily',
   'Dowody — szukanie (Tavily)',
   'Szukanie dowodowe Tavily: zwraca wyniki z treścią i źródłami (tytuł, URL, ocena trafności, fragment) jako pakiet dowodów z cytowaniami dla zadań Brain i kroków misji EVIDENCE. Endpoint jest stały (config.endpoint_url); wymagana jest tylko NAZWA sekretu Workera z kluczem API. Zapytania nie mogą zawierać danych osobowych — dostawca przechowuje zapytania (strażnik w kroku EVIDENCE blokuje wzorce PESEL/e-mail/telefon).',
   'evidence_search',
   'POST',
   '{"type":"object","properties":{"query":{"type":"string","minLength":3,"maxLength":300,"description":"Zapytanie dowodowe (bez danych osobowych)"},"search_depth":{"type":"string","enum":["basic","advanced"],"description":"basic = 1 kredyt, advanced = 2 kredyty"},"max_results":{"type":"integer","minimum":1,"maximum":10},"include_answer":{"type":"boolean","description":"Czy dostawca ma dołączyć syntetyzowaną odpowiedź"}},"required":["query"],"additionalProperties":false}',
   '["TAVILY_API_KEY"]',
   '["auth_secret_name"]',
   '{"provider":"tavily","evidence":true,"endpoint_url":"https://api.tavily.com/search","monthly_credit_cap":1000,"credit_costs":{"basic":1,"advanced":2}}',
   '2026-12-16T00:00:00.000Z'),
  ('evidence_firecrawl',
   'Dowody — ekstrakcja strony (Firecrawl)',
   'Ekstrakcja pełnej treści strony do markdown przez Firecrawl API v2 (ścieżka /v1 jest wycofana — zwraca 410). Uzupełnia szukanie Tavily: wynik wyszukiwania -> pełna treść do cytowania. Endpoint jest stały (config.endpoint_url); wymagana jest tylko NAZWA sekretu Workera z kluczem API. Pobiera wyłącznie publiczne URL-e.',
   'evidence_extract',
   'POST',
   '{"type":"object","properties":{"url":{"type":"string","minLength":8,"maxLength":2000,"description":"Publiczny URL strony do pobrania"},"formats":{"type":"array","items":{"type":"string","enum":["markdown"]},"description":"Formaty wyjściowe (v1 kroku dowodowego: markdown)"}},"required":["url"],"additionalProperties":false}',
   '["FIRECRAWL_API_KEY"]',
   '["auth_secret_name"]',
   '{"provider":"firecrawl","evidence":true,"endpoint_url":"https://api.firecrawl.dev/v2/scrape","monthly_credit_cap":1000,"credit_costs":{"scrape":1}}',
   '2026-12-16T00:00:00.000Z');

-- Szablon misji dowodowej: plan -> EVIDENCE (pobierz dowody)
-- -> VERIFY -> REPORT. Krok EVIDENCE jest wbudowanym krokiem
-- deterministycznym silnika (src/missions.ts, agent_id EVIDENCE):
-- bez skonfigurowanych integracji kończy się uczciwą degradacją
-- (degraded: true, missing: [...]) i misja idzie dalej — nigdy
-- fikcyjnymi źródłami.
INSERT INTO workflow_templates (key, version, name, description, definition, created_at) VALUES
  ('evidence-brief', 1, 'Brief z dowodami (Tavily + Firecrawl)',
   'Plan -> pobranie dowodów (krok EVIDENCE: szukanie Tavily, opcjonalna ekstrakcja Firecrawl) -> weryfikacja -> raport. Bez ustawionych sekretów Workera (TAVILY_API_KEY / FIRECRAWL_API_KEY) krok EVIDENCE degraduje się uczciwie i raport powstaje bez źródeł zewnętrznych, z oznaczeniem braku.',
   '{"intent":"evidence_brief","steps":[
     {"key":"plan","agent_id":"PLANNER","kind":"local","title":"Plan misji i klasyfikacja celu (szablon evidence-brief v1)","requires_approval":false,"input":{},"depends_on":[],"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"evidence","agent_id":"EVIDENCE","kind":"local","title":"Pobranie dowodów: szukanie (Tavily) i ekstrakcja (Firecrawl)","requires_approval":false,"input":{"max_results":5,"extract_top":2},"depends_on":["plan"],"retry":{"max_attempts":1,"backoff_ms":0}},
     {"key":"verify","agent_id":"VERIFY","kind":"local","title":"Weryfikacja wyników kroków","requires_approval":false,"input":{},"depends_on":["evidence"],"retry":{"max_attempts":3,"backoff_ms":50}},
     {"key":"report","agent_id":"REPORT","kind":"local","title":"Składanie raportu z dowodami i cytowaniami","requires_approval":false,"input":{},"depends_on":["verify"],"retry":{"max_attempts":3,"backoff_ms":50}}
   ]}',
   '2026-12-16T00:00:00.000Z');
