# CF-9 „DREAMS + MISSION CONTROL” — projekt wykonawczy dla edycji Cloudflare CORE

**Status: projekt wykonawczy, bez kodu.** Powstał 2026-12-15 jako domknięcie
kolejki właściciela („Nie zapomnij o CF-9 i CF-10”): CF-10 ma już pełny
dokument (`docs/CF10_RELIABILITY_DESIGN.md`), a CF-9 istniał dotąd tylko jako
koncepcja w dokumentacji audytu i pamięci. Ten dokument zamienia koncepcję
w zakres gotowy do budowy jednym przyrostem, na stanie po CF-11 + rebrandingu
na CORE (122/122 testów Miniflare, migracja `0012_core.sql`,
APP_VERSION `0.11.0-cf11-core`). Kolejność: CF-9 przed CF-10, bo nocna
sekcja jakości CF-10 (§8 tamtego dokumentu) dokłada się do cyklu DREAMS,
a nie odwrotnie.

## 0. Zasada nadrzędna

DREAMS **niczego nie wdraża, nie wysyła i nie zmienia samodzielnie**.
Nocny cykl czyta istniejące tabele, liczy deterministycznie i produkuje
wyłącznie **propozycje za bramką akceptacji** oraz poranny brief.
Jedyny wyjątek od „tylko propozycje” to działania już dziś dozwolone jako
bezpieczne i odwracalne w istniejących modułach (np. oznaczenie briefu jako
gotowego); żadne z nich nie zmienia pamięci, strategii, uprawnień, budżetów
ani danych o ludziach. To ta sama granica, którą właściciel ustalił dla
samouczenia: PROPOSE → REVIEW → TEST → APPROVE → DEPLOY → MONITOR → ROLLBACK.

Mission Control pokazuje **wyłącznie prawdziwe dane z API** tej samej
aplikacji. Brak danych = pusty stan z nazwą przyczyny, nigdy atrapa,
wykres z wymyślonych liczb ani „przykładowy” agent.

## 1. Co już istnieje i na czym CF-9 stoi (dowody w kodzie)

- Piramida CF-7: `agent_contracts`, `findings`, `failures`,
  `failure_attempts`, `experiences`, `learning_proposals`,
  `strategy_versions`, `ai_budget_days`, `model_calls` (migracja `0008`),
  scorecardy i bramka nauki ≥3 dowody (`src/learning.ts`, `src/agents.ts`).
- Mózg CF-8: `brain_tasks`, `brain_feedback`, `brain_memories`,
  `brain_forecasts` z rozliczaniem trafności, `persons` + `person_facts`
  z provenance/confidence i twardym usuwaniem z tombstone (migracje
  `0009`–`0011`, `src/brain.ts`, `src/people.ts`), forteca egress
  (`src/egress.ts`) — DREAMS nie dostaje żadnej nowej drogi wyjścia.
- CORE CF-11: `core_agents`, `core_minutes_ledger`, `core_sessions`,
  `core_turns`, `core_integrations`, `core_tool_calls`,
  `core_events_outbox` (migracja `0012`, `src/core.ts`, `src/corequeue.ts`),
  PWA osadzona w `src/coreweb.ts` serwowana z `GET /`.
- Watch i alerty CF-1..CF-6: `watch_targets`, `snapshots`, `alerts`,
  cron `*/15 * * * *` w `wrangler.toml` (1 z 5 darmowych Cron Triggers
  na konto), Web Push z kolejką i budżetem operacji (`src/push.ts`,
  `src/pushqueue.ts`, migracje `0004`, `0007`).
- Audyt hash-chain z endpointem weryfikacji (`GET /v1/audit/verify`).

Wniosek: CF-9 nie potrzebuje nowych źródeł danych ani nowych integracji.
Potrzebuje harmonogramu, tabel propozycji/briefu, agregacji Mission Control
i widoku w istniejącej PWA.

## 2. Harmonogram w limitach Free

- **Drugi Cron Trigger**: `30 1 * * *` (UTC). Cloudflare nie zna stref
  czasowych, więc nocny start wypada o 02:30 czasu warszawskiego zimą
  i 03:30 latem — nazwana, akceptowalna sezonowość; kod dodatkowo sprawdza
  przez `Intl` strefę `Europe/Warsaw` i odmawia startu poza oknem
  01:00–05:00 lokalnie (ochrona przed ręcznym wywołaniem o złej porze
  i przed przyszłą zmianą triggera).
- **Poranny brief bez trzeciego triggera**: DREAMS tworzy brief w nocy ze
  statusem `ready`; istniejący cron `*/15` (watch) przy okazji sprawdza
  briefy `ready` po 07:00 czasu warszawskiego i wysyła push. Zero nowych
  triggerów na wysyłkę.
- **Chunkowanie zamiast jednej długiej invocation** (limit 10 ms CPU):
  przebieg dzieli się na porcje per organizacja i per sekcja, wysyłane jako
  wiadomości do istniejącej kolejki `core-events-queue` z typem
  `dream_chunk`. Konsument (`src/corequeue.ts`) dostaje gałąź dla tego typu;
  bez bindingu kolejki działa nazwany fallback inline z twardym capem
  porcji, tak jak podsumowania sesji CF-11 (`summary_mode`).
- **Budżety twarde, liczone przed pracą**: maks. organizacji na noc,
  maks. wierszy czytanych na sekcję, maks. propozycji na przebieg.
  Przekroczenie = sekcja oznaczona `truncated` z liczbą pominiętych,
  nigdy ciche ucięcie. Zapisów D1 na przebieg: rząd kilkudziesięciu
  (propozycje + brief + audyt), pomijalny wobec wspólnej puli
  100 tys. zapisów/dzień z audytu CF.

## 3. Migracja `0013_dreams.sql` (szkic)

- `dream_runs`: `id`, `organization_id`, `run_date` (data warszawska),
  `status` (`running|done|failed|truncated`), `started_at`, `finished_at`,
  `sections_json` (status i liczniki każdej sekcji), `error` (bez surowych
  błędów D1 — ta sama zasada co naprawa audytu CF).
  `UNIQUE(organization_id, run_date)` — idempotencja: ponowny trigger tej
  samej nocy nie tworzy drugiego przebiegu, tylko zwraca istniejący.
- `dream_items`: `id`, `organization_id`, `run_id`, `kind`
  (`memory_conflict|memory_duplicate|person_fact_stale|failure_cluster|
  learning_candidate|forecast_review|budget_warning|integration_health|
  audit_exception`), `title`, `detail_json` (wyłącznie identyfikatory
  i liczby; **bez treści faktów wrażliwych i bez profili osób**),
  `evidence_json` (id wierszy źródłowych), `status`
  (`proposed|accepted|rejected|expired`), `created_at`, `decided_at`,
  `decided_by`. Propozycje wygasają po 14 dniach bez decyzji (`expired`),
  żeby kolejka nie rosła w nieskończoność.
- `morning_briefs`: `id`, `organization_id`, `run_id`, `brief_date`,
  `status` (`ready|pushed|read|push_unconfigured`), `body_json`
  (sekcje z liczbami i odnośnikami do `dream_items`), `pushed_at`,
  `read_at`. `UNIQUE(organization_id, brief_date)`.
- Indeksy: `(organization_id, status)` na `dream_items`,
  `(organization_id, brief_date)` na briefach. Bez nowych tabel dla
  Mission Control — agregacja na żywo z istniejących tabel (§5).

## 4. Sekcje nocnego cyklu (każda deterministyczna, bez modeli)

Modele nie są potrzebne do żadnej sekcji; ewentualne streszczenie briefu
modelem to osobna, późniejsza decyzja i tylko przez bramę egress
z politykami CF-7. Sekcje v1:

1. **Pamięć**: duplikaty i konflikty w `brain_memories` (ten sam klucz,
   sprzeczne wartości/statusy) → propozycje `memory_duplicate` /
   `memory_conflict`. DREAMS nie scala i nie kasuje — decyzję podejmuje
   człowiek przez istniejące API pamięci.
2. **Ludzie**: fakty `person_facts` przestarzałe (wiek ponad próg per
   rodzaj) lub sprzeczne → `person_fact_stale` wyłącznie z id osoby
   i rodzajem faktu. Treść faktu wrażliwego nigdy nie trafia do
   `dream_items`, briefu ani pusha.
3. **Błędy → nauka**: klastry `failures` po fingerprincie; klaster
   spełniający próg ≥3 dowodów CF-7 → `learning_candidate` wskazujący
   istniejącą ścieżkę `learning_proposals` (DREAMS nie tworzy propozycji
   nauki równoległym kanałem — tylko wskazuje kandydatów).
4. **Prognozy**: trafność `brain_forecasts` rozliczonych od ostatniego
   przebiegu (ta sama arytmetyka co `GET /v1/brain/forecast/accuracy`)
   → `forecast_review` tylko przy istotnym odchyleniu kalibracji.
5. **Budżety**: `ai_budget_days`, budżet kroków misji, budżet operacji
   kolejki push, saldo minut CORE (`core_minutes_ledger`) — prognoza
   wyczerpania przed końcem okresu → `budget_warning` z liczbami.
6. **Integracje**: nieudane `core_tool_calls` i zablokowane wyjścia
   `egress_events` z ostatniej doby, pogrupowane po integracji →
   `integration_health`. Zablokowane wyjście jest raportowane, nie
   „naprawiane” poluzowaniem fortecy.
7. **Audyt**: rotacyjna weryfikacja segmentu hash-chain (porcja `seq`
   na noc, kursor w `sections_json`) → `audit_exception` przy rozjeździe.
   Pełna weryfikacja nadal przez `GET /v1/audit/verify`.
8. **Digest alertów**: nieprzeczytane `alerts` watcha z doby, zliczone
   per cel — do briefu, bez osobnych propozycji.

Każda sekcja kończy się statusem `ok|truncated|failed` w `sections_json`;
porażka jednej sekcji nie zabija przebiegu.

## 5. Poranny brief i push

- Brief = jedna strona liczb i decyzji: propozycje pogrupowane po `kind`,
  digest alertów, budżety, trafność prognoz. Każda pozycja linkuje do
  `dream_item` albo istniejącego ekranu/API.
- Push przez istniejący tor CF-3/CF-6: treść **generyczna**
  („CORE: poranny brief jest gotowy — N propozycji do decyzji”),
  bez treści briefu w payloadzie. Bez VAPID: status
  `push_unconfigured`, brief czeka w API/PWA — nazwany stan, nie atrapa.
- API: `GET /v1/dreams/runs`, `GET /v1/dreams/items?status=proposed`,
  `POST /v1/dreams/items/:id/decide` (`accept|reject`, audytowane;
  akceptacja oznacza decyzję człowieka i **nie wykonuje** zmiany —
  wykonanie idzie istniejącymi ścieżkami modułów, np. API pamięci albo
  bramką nauki CF-7), `GET /v1/dreams/briefs/latest`,
  `POST /v1/dreams/briefs/:id/read`. Scope'y: odczyt w ramach istniejących
  uprawnień klucza organizacji; decyzja wymaga scope zapisu mózgu.
  Izolacja per organizacja jak wszędzie w edycji CF, z testami cross-key.

## 6. Mission Control

- `GET /v1/mission-control` — jedna agregacja z istniejących tabel,
  zawsze z `generated_at` i markerami świeżości per sekcja:
  warstwy piramidy (liczby agentów z `agent_contracts` per warstwa,
  otwarte `findings`, misje w toku i czekające na approval), budżety
  (Neurony per warstwa z `ai_budget_days`, kroki misji, operacje kolejki),
  prognozy (liczba otwartych, trafność rozliczonych), forteca (wyjścia
  dozwolone/zablokowane z doby), CORE (agenci, saldo minut, sesje z doby,
  zdrowie integracji), DREAMS (ostatni przebieg, propozycje czekające,
  brief), watch (cele, alerty nieprzeczytane).
- Widok w istniejącej PWA (`src/coreweb.ts`): zakładka Mission Control,
  ciemny pro-tool jak reszta CORE, odświeżanie ręczne + po powrocie na
  kartę; brak polling w tle (oszczędność requestów Free). Puste sekcje
  mówią wprost „brak danych”, a sekcja bez konfiguracji nazywa status
  (np. `push_unconfigured`), zamiast pokazywać zera udające pomiar.
- Mission Control jest **tylko do odczytu**. Akcje (akceptacje, decyzje)
  żyją w swoich modułach; panel linkuje, nie wykonuje.

## 7. Podział budowy i testy dowodowe (Miniflare)

- **9a DREAMS core**: migracja `0013`, trigger + dispatcher chunków,
  sekcje 1–8, `dream_runs/items`, API odczytu i decyzji.
- **9b Brief + push**: `morning_briefs`, wysyłka przez cron `*/15`,
  statusy `push_unconfigured`, API briefu.
- **9c Mission Control**: agregacja `GET /v1/mission-control` + zakładka
  PWA.

Testy (regresja 122/122 obowiązkowa, nowe na fixture'ach jak CF-7/CF-11):

1. Idempotencja: dwa triggery tej samej nocy → jeden `dream_run`.
2. Okno czasowe: wywołanie poza 01:00–05:00 Europe/Warsaw odrzucone.
3. Konflikt pamięci → propozycja z dowodami; pamięć bez zmian po przebiegu.
4. Fakt wrażliwy przestarzały → propozycja bez treści faktu w żadnym polu.
5. Klaster błędów poniżej progu → brak kandydata; na progu → kandydat.
6. Cap sekcji → status `truncated` z liczbą pominiętych.
7. Porażka jednej sekcji → przebieg `done` z sekcją `failed`.
8. Decyzja accept/reject audytowana; accept niczego nie wykonuje samo.
9. Brief: push generyczny (payload bez treści), bez VAPID
   `push_unconfigured`, wysyłka dopiero po 07:00 warszawskiej.
10. Izolacja: klucz innej organizacji nie widzi cudzych runów/itemów/briefu.
11. Mission Control: liczby zgodne z zasianymi wierszami; pusta baza →
    puste sekcje ze statusami, zero wymyślonych wartości.
12. Wygasanie propozycji po 14 dniach.

## 8. Czego CF-9 świadomie nie robi

- Nie wdraża propozycji nauki, nie scala pamięci, nie aktualizuje faktów
  o ludziach, nie zmienia budżetów ani uprawnień.
- Nie używa modeli do sekcji v1 i nie otwiera żadnej nowej drogi egress.
- Nie zastępuje CF-10: konsensus, kalibracja i budżety błędów to tamten
  etap; CF-9 daje mu tylko nocny przebieg i miejsce raportu.
- Nie obiecuje „życia” systemu: DREAMS to deterministyczny porządek
  i raport, nazwany wprost, bez antropomorfizacji w UI.
