# RADAR — NEXUS MODEL ARENA i routing modeli

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [CONNECTORS](RADAR_CONNECTORS.md) · [COST_ANALYSIS](RADAR_COST_ANALYSIS.md) · [SECURITY](RADAR_SECURITY.md) |

## Spis treści
1. Fakty i ograniczenia free
2. Strategia FREE-FIRST → VALIDATION → CRITIC → PREMIUM ESCALATION
3. Router: wybór modelu
4. Budżety i twarde limity
5. BYOK i modele lokalne
6. Prywatność danych w wywołaniach
7. Benchmarki Model Arena
8. Niezawodność: timeout/retry/circuit breaker/fallback
9. Telemetria i raport kosztów
10. Controlled learning modeli

## 1. Fakty i ograniczenia free

OpenRouter free (openrouter.ai/docs — limits; weryfikacja przez wyszukiwarkę 2026-12-14): **20 req/min, 50 req/dzień**; **1 000 req/dzień po zakupie łącznie ≥10 USD kredytów** (jednorazowo). Lista modeli `:free` rotuje — **nie hardkodujemy ID**, pobieramy katalog `GET /api/v1/models` i cache'ujemy z datą pobrania. OpenAI API i inni dostawcy: ceny/limity **do weryfikacji w dokumentacji przed Fazą 3**; blueprint nie wymyśla cen modeli.

Wniosek: FREE-FIRST przy 50 req/dzień to tryb jednoosobowy/pilotażowy. Jedna wieloagentowa misja może zużyć dziesiątki wywołań; dla wielu użytkowników potrzebne BYOK, budżet premium, modele lokalne albo tryb bez AI. UI pokazuje limit i zużycie — nie udajemy nielimitowanego AI.

## 2. Strategia FREE-FIRST → VALIDATION → CRITIC → PREMIUM ESCALATION

| Etap | Zasada |
|---|---|
| FREE-FIRST | najtańszy/darmowy model spełniający wymagania zadania (schema, tool calling, multimodal, context, język PL) i politykę prywatności danych |
| VALIDATION | wynik walidowany deterministycznie: schemat JSON, cytowania istnieją, liczby zgodne ze źródłem, brak zakazanych treści |
| CRITIC | agent CRITIC (model równy lub wyższy) szuka sprzeczności i luk; krytyka ma własny budżet |
| PREMIUM ESCALATION | eskalacja tylko gdy walidacja/krytyka nie przechodzi albo zadanie oznaczone wysoką stawką; eskalacja w ramach budżetu misji, powyżej budżetu = approval użytkownika |

Darmowy model nie ma pierwszeństwa, gdy dane są poufne, a provider nie ma DPA/polityki akceptowanej dla tej klasy danych ([SECURITY](RADAR_SECURITY.md)) — wtedy model zatwierdzony/BYOK/lokalny albo odmowa z wyjaśnieniem.

## 3. Router: wybór modelu

Wejście: wymagania zadania (capabilities: tool calling, JSON schema, multimodal, context window, język), klasa danych (publiczna / użytkownika / poufna), budżet pozostały, latency target, historia jakości z benchmarków. Wyjście: model + provider + szacowany koszt + powód wyboru (logowany, widoczny w misji). Katalog modeli dynamiczny (`models` w [DATABASE](RADAR_DATABASE.md)): capabilities, pricing z katalogu providera, availability, ostatnie widzenie. Model znikający z katalogu = wyłączany automatycznie, misje w toku kończą krok albo przechodzą fallback.

## 4. Budżety i twarde limity

Poziomy: organizacja (miesiąc), użytkownik, misja, agent, pojedyncze wywołanie (max tokenów). Przed wywołaniem: estymata kosztu i rezerwacja; po: rozliczenie rzeczywiste w `model_calls`/`usage_events`. Przekroczenie = stop ze statusem `budget_exceeded`, propozycja zwiększenia budżetu do użytkownika — **agent nie zwiększa własnego budżetu**. Limity req/min providera respektowane kolejką i backoff; 429 providera = pauza tego providera, nie retry-storm.

## 5. BYOK i modele lokalne

BYOK: użytkownik/organizacja podłącza własny klucz OpenRouter/OpenAI (szyfrowany, maska w UI, scopes minimalne); koszt obciąża jego konto, RADAR nadal egzekwuje limity misji i pokazuje zużycie. Modele lokalne przez adapter (interfejs zgodny z routerem): przy 12 GB RAM tylko małe modele — konkretny wybór i wydajność **do weryfikacji benchmarkiem przed Fazą 3**; tryb bez AI: search rejestry/RSS, ranking deterministyczny, watch i raporty szablonowe działają bez LLM.

## 6. Prywatność danych w wywołaniach

Klasy danych i dozwoleni providerzy konfigurowani per organizacja; domyślnie dane użytkownika nie idą do modeli free bez DPA. Redakcja identyfikatorów, gdy zadanie ich nie wymaga. `model_calls` przechowuje metadane i koszt, nie treść promptów z danymi prywatnymi. Informacja dla użytkownika, który provider przetworzy dane misji (plan misji).

## 7. Benchmarki Model Arena

Zestaw zadań referencyjnych RADAR: planowanie misji PL, ekstrakcja z dokumentu, klasyfikacja intencji, synteza z cytowaniami, wykrywanie sprzeczności, JSON schema compliance, tool calling. Metryki: jakość (ocena deterministyczna + ludzka próbka), koszt/zadanie, latency p50/p95, odsetek walidacji przechodzących za pierwszym razem. Benchmark uruchamiany ręcznie/z harmonogramu z budżetem i approval, gdy kosztowny; wyniki wersjonowane i zasilają router dopiero po zatwierdzeniu (controlled learning). Nie deklarujemy „najlepszego modelu” bez tych pomiarów.

## 8. Niezawodność

Timeout per wywołanie i per zadanie, retry tylko błędów przejściowych z backoff i limitem prób, circuit breaker per provider/model, fallback na model równoważny wg polityki, anulowanie misji przerywa oczekiwanie na model. Błąd providera widoczny w misji i rejestrze (historia błędów, latency).

## 9. Telemetria i raport kosztów

Per wywołanie: provider, model, agent, misja, tokeny, koszt, latency, status, powód wyboru, etap strategii (free/validation/critic/premium). Raporty: koszt misji, koszt per użytkownik/organizacja/okres, udział eskalacji premium, koszt benchmarków. Alert przy 80% budżetu.

## 10. Controlled learning modeli

NEXUS może proponować zmianę routingu/promptu/modelu z uzasadnieniem, wersją, testami benchmarkowymi, kosztem, ryzykiem i rollbackiem. Wdrożenie tylko po zatwierdzeniu; brak samodzielnej zmiany budżetów, uprawnień i polityk prywatności. Eksperymenty w tabeli `experiments` ([DATABASE](RADAR_DATABASE.md)).
