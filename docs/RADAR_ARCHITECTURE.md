# RADAR — Architektura

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [BLUEPRINT](RADAR_PRODUCTION_BLUEPRINT.md) · [DATABASE](RADAR_DATABASE.md) · [API](RADAR_API.md) · [SECURITY](RADAR_SECURITY.md) · [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md) · [MODEL_ROUTING](RADAR_MODEL_ROUTING.md) · [CONNECTORS](RADAR_CONNECTORS.md) |

## Spis treści
1. Decyzje architektoniczne (ADR)
2. Widok systemu
3. Moduły modularnego monolitu
4. NEXUS i agenci (17) — kontrakty
5. Cykl misji
6. RADAR HOME i przepływy użytkownika
7. Search: Query Planner, ranking, provenance
8. Knowledge, Verify, Watch
9. Social i Onion — granice
10. Dane, kolejki, zdarzenia, sync PWA
11. Obserwowalność i wydajność
12. Ograniczenia jawne

## 1. Decyzje architektoniczne (ADR)

### ADR-1: Modular monolith, nie mikroserwisy
- **Decyzja:** `apps/api` + `apps/worker` współdzielą `packages/domain`; jeden deploy, jedna baza PostgreSQL.
- **Uzasadnienie:** budżet Oracle Always Free to 2 OCPU/12 GB łącznie (weryfikacja 2026-12-14); mikroserwisy mnożą koszt ops i sieci bez korzyści przy tej skali. Granice modułów wymuszają pakiety i kontrakty, więc późniejsze wydzielenie usługi jest możliwe.
- **Konsekwencja:** dyscyplina importów (moduł nie sięga do tabel innego modułu), testy kontraktów między modułami.

### ADR-2: Cloudflare = edge, Oracle/Docker = rdzeń
- **Decyzja:** Cloudflare hostuje statyczny PWA, routing, rate-limit, cache, webhook ingress, R2 na pliki/backup. API/worker/Postgres na Oracle ARM w Docker Compose.
- **Uzasadnienie:** Workers Free: 100 000 req/dzień, **10 ms CPU/invocation**, 50 subrequestów (https://developers.cloudflare.com/workers/platform/pricing/ , aktualizacja 2026-12-08) — monolit Node się tam nie zmieści.
- **Konsekwencja:** kolejka zadań w PostgreSQL (tabela jobs + `FOR UPDATE SKIP LOCKED`), nie Cloudflare Queues (Free: 10 000 operacji/dzień, retencja 24 h — za mało na misje). SSE z API zamiast WebSocket na start (prostsze przez proxy, jednokierunkowy postęp misji wystarcza; komendy idą REST).

### ADR-3: PostgreSQL + pgvector jako jedyny magazyn stanu
- **Uzasadnienie:** relacje, transakcje, FTS, embeddingi, kolejka, audyt w jednym miejscu; Redis tylko gdy pomiar pokaże potrzebę i zmieści się w budżecie RAM.
- **Konsekwencja:** [DATABASE](RADAR_DATABASE.md); backup logiczny + kopia w R2.

### ADR-4: Deterministyczny rdzeń, LLM jako warstwa propozycji
- Ranking, deduplikacja, budżety, uprawnienia, statusy weryfikacji liczy kod. LLM planuje, streszcza, klasyfikuje — wynik LLM jest propozycją walidowaną schematem i cytowaniami. Wzorzec znany z SALDO (deterministyczne reguły), bez kopiowania kodu SALDO 1:1 i bez mieszania danych.

### ADR-5: Providerzy za abstrakcją, rejestr z datą weryfikacji
- Każdy search/model/social provider: adapter + wpis w rejestrze (dokumentacja, auth, cena, limity, regiony, status, latency, błędy, jakość, data ostatniej weryfikacji). Brak klucza = status `disabled`, UI mówi wprost.

### ADR-6: ONION jako osobny runtime
- `apps/onion-runtime`: osobny proces/kontener, osobne profile i cookies, kontrola egress, sandbox, blokada aktywnej zawartości, kill switch. Komunikacja z rdzeniem tylko kolejką zadań z walidowanymi wynikami (tekst + metadane + hash), nigdy bezpośredni dostęp do bazy rdzenia.

### ADR-7: PWA, nie natywna przeglądarka
- React + TypeScript + Vite + Workbox; iOS: WebKit, push tylko z ekranu głównego (16.4+), brak Background Sync — sync foreground + kolejka offline. Architektura dopuszcza późniejszego klienta natywnego Chromium poza iOS, ale go nie obiecuje.

Wersje zależności: najnowsze stabilne w dniu Fazy 2, lockfile, Dependabot/Renovate, rejestr licencji. Blueprint nie wpisuje numerów wersji.

## 2. Widok systemu

```mermaid
flowchart TB
  subgraph Edge["Cloudflare (edge)"]
    PWA["PWA statyczny (apps/web)"]
    RL["routing / rate-limit / cache"]
    WH["webhook ingress"]
    R2["R2: pliki, eksporty, backup"]
  end
  subgraph Core["Oracle ARM / Docker Compose (2 OCPU, 12 GB)"]
    API["apps/api — modular monolith REST+SSE"]
    WRK["apps/worker — misje, watch, ekstrakcja"]
    PG[("PostgreSQL + pgvector")]
    ONION["apps/onion-runtime (izolacja, Faza 6)"]
  end
  subgraph Ext["Zewnętrzne (za zgodą/budżetem)"]
    SEARCH["Search API: Brave/Tavily/Exa"]
    REG["Rejestry PL: KRS, CEIDG, Biała Lista, BZP, ELI, dane.gov.pl, RSS"]
    LLM["OpenRouter / OpenAI / modele lokalne / BYOK"]
    META["Meta Graph API (własne konta, po App Review)"]
  end
  PWA --> RL --> API
  WH --> API
  API --> PG
  WRK --> PG
  WRK --> SEARCH & REG & LLM & META
  API --> R2
  WRK -. "zadania/wyniki, walidacja" .-> ONION
```

## 3. Moduły modularnego monolitu

| Moduł | Odpowiedzialność | Faza |
|---|---|---|
| identity | użytkownicy, organizacje, memberships, role, sesje, urządzenia, MFA | 2 |
| projects | projekty badawcze, kontekst misji | 2–3 |
| nexus | orkiestracja misji, plan, przydział agentów/modeli, postęp, anulowanie | 3 |
| agents | rejestr agentów, kontrakty, runtime, limity | 3 |
| model-arena | router modeli, budżety, telemetria, benchmarki | 3 |
| search | Query Planner, provider abstraction, ranking, dedupe | 4 |
| sources | Source Network: konektory, provenance, statusy | 4 |
| browser-experience | czytnik źródła, ekstrakcja, capture, zakładki/historia | 4 |
| knowledge | pamięć typowana, FTS + embeddingi, relacje, retencja | 5 |
| verify | claims, cytowania, statusy weryfikacji, sprzeczności | 5 |
| research | raporty misji, eksport | 5 |
| watch | harmonogramy, diff, alerty | 6 |
| social | Meta hub, ASSIST, manual capture | 6 |
| onion | klient zadań do onion-runtime, klasyfikacja źródeł | 6 |
| approvals | approval engine operacji zewnętrznych | 3 (podstawa), 6 (pełny) |
| usage | zużycie, koszty, limity per tenant | 3 |
| security | audyt, rate-limit, kill switch, polityki | 2–7 |
| sync | synchronizacja PWA (foreground, kolejka offline) | 2 |
| admin | RADAR CONTROL CENTER (admin) | 3–7 |

Zasada: moduł wystawia interfejs w `packages/contracts`; bezpośredni dostęp do cudzych tabel zakazany (test architektoniczny w CI).

## 4. NEXUS i agenci (17) — kontrakty

Każdy agent ma: `id`, rolę, opis, uprawnienia, narzędzia (allowlist), schemat wejścia, schemat wyjścia, limit czasu, limit kosztu, max iteracji, kryteria sukcesu, logi, historię, testy. NEXUS wybiera tylko potrzebnych agentów. Agent nie zwiększa własnego budżetu; przekroczenie limitu = stop misji ze statusem, nie cicha kontynuacja.

| Agent | Rola | Narzędzia (przykładowo) | Zakaz |
|---|---|---|---|
| ORCHESTRATOR | prowadzi misję, przydziela zadania | rejestr agentów, budżety | operacje zewnętrzne bez approval |
| PLANNER | plan, dekompozycja, strategia źródeł | szablony misji | — |
| SEARCH | zapytania do providerów search | Search Abstraction | generowanie wyników |
| WEB | pobranie/ekstrakcja stron | fetch przez egress proxy, ekstraktor | omijanie paywall/ToS, logowanie cudzymi danymi |
| SOCIAL | dozwolone źródła social, klasyfikacja intencji | Meta hub (własne konta), manual capture | scraping Meta, cudze konta |
| BUSINESS | firmy/rejestry PL | KRS, CEIDG, Biała Lista, BZP | — |
| MARKET | rynek, konkurencja, przetargi | search, rejestry, RSS | — |
| PRICE | ceny produktów/usług | search, marketplace API jeśli dozwolone | zakup |
| DEEP RESEARCH | wieloetapowe badanie, synteza | SEARCH/WEB/VERIFY | cytowanie bez źródła |
| DOCUMENTS | analiza dokumentów użytkownika | ekstraktor, OCR provider jeśli skonfigurowany | wysyłka dokumentu do modelu bez podstawy |
| VISION | obrazy (wejście użytkownika/źródła) | model multimodalny wg routera | identyfikacja osób (biometria) |
| VERIFY | weryfikacja claims | źródła pierwotne, porównanie | opinia jako fakt |
| CRITIC | krytyka wyniku, sprzeczności, luki | raport roboczy, cytowania | — |
| MEMORY | zapis/odczyt wiedzy wg preferencji | Knowledge | zapis sekretów; pamięć ≠ prawda |
| WATCH | monitoring, diff, alerty | harmonogram, fetch | przekraczanie limitów providera |
| LEARNING | propozycje ulepszeń (controlled) | eksperymenty, benchmarki | wdrażanie bez zatwierdzenia |
| SECURITY | polityki, prompt-injection, egress, approval | audyt, allowlisty | osłabianie zabezpieczeń |

Kontrakt (szkielet, szczegóły w `packages/contracts` w Fazie 3):

```ts
interface AgentContract {
  id: AgentId; version: string;
  inputSchema: JsonSchema; outputSchema: JsonSchema;
  tools: ToolId[];               // allowlist, pusta = brak narzędzi
  permissions: Permission[];     // np. search:read, source:fetch
  timeoutMs: number; maxIterations: number;
  costLimit: { amount: number; currency: 'USD'|'PLN' };
  successCriteria: string[];     // sprawdzalne deterministycznie gdzie się da
}
```

Wynik agenta bez walidacji schematu jest odrzucany i logowany; retry tylko wg polityki (limit prób, backoff), nigdy w nieskończoność.

## 5. Cykl misji

1. Zrozumienie polecenia → 2. Cel → 3. Plan → 4. Dobór agentów → 5. Dobór źródeł → 6. Przydział modeli (router + budżet) → 7. Wykonanie → 8. Walidacja → 9. Weryfikacja (VERIFY) → 10. Krytyka (CRITIC) → 11. Poprawki → 12. Raport → 13. Zapis do pamięci wg preferencji użytkownika.

Statusy misji: `draft → planned → awaiting_approval → running → paused → verifying → completed | failed | cancelled | budget_exceeded`. Każda misja: widoczny postęp (SSE), anulowanie (kooperatywne: worker sprawdza flagę między krokami; zadania zewnętrzne w toku kończą się timeoutem), historia kroków z kosztem. Zgoda wymagana przed operacjami z §1 blueprintu — approval wstrzymuje misję, nie jest „kliknij aby kontynuować” po fakcie.

## 6. RADAR HOME i przepływy użytkownika

HOME pokazuje: pole inteligentnego wyszukiwania, dostęp do NEXUS, ostatnie projekty, ostatnie wyszukiwania, monitoring i alerty, skróty modułów, aktywne misje, szybkie działania, status usług i źródeł (realny, z rejestru providerów — `connected/disabled/...`).

Wejście wyszukiwania: tekst, pytanie, polecenie wieloetapowe, link, dokument, obraz, głos jeśli dostępny na platformie, kontekst projektu. Przykład polecenia z master promptu („Znajdź firmy, które finansują roczne spółki bez poręczenia zarządu… Przygotuj raport”) → NEXUS proponuje plan misji (agenci, źródła, szacowany koszt, limity) → użytkownik zatwierdza plan/budżet → misja biegnie z postępem → raport z cytowaniami i statusami weryfikacji. Proste zapytanie informacyjne może pójść ścieżką szybkiego search bez pełnej misji — decyzję podejmuje Query Planner i pokazuje ją użytkownikowi.

## 7. Search: Query Planner, ranking, provenance

**Query Planner:** rozpoznanie intencji (informacyjna / firma / cena / przetarg / osoba publiczna / dokument / monitoring), rozszerzenie fraz, tłumaczenie zapytań PL↔EN gdy zasadne, dobór języków/regionu/dat, preferencja źródeł pierwotnych, dobór providerów wg rejestru i budżetu.

**Kategorie providerów:** klasyczne wyszukiwarki i metasearch, search API, news, obrazy, wideo, dokumenty, nauka, rejestry, administracja/BIP, przetargi, firmy, marketplace, social, fora, RSS, public datasets, onion, importy, manual capture. Realnie od Fazy 4: rejestry PL + RSS + oficjalne API + jeden provider web opcjonalnie (Brave/Tavily/Exa — D6). Bing wycofane 11.08.2025, Google CSE zamknięte dla nowych (koniec 01.01.2027) — nie projektujemy na nich. SearXNG tylko jako świadoma opcja self-hosted z ryzykiem ToS/blokad, oznaczona w UI.

**Ranking (deterministyczny, wyjaśnialny):** trafność, aktualność, autorytet, pierwotność, niezależność, wiarygodność, kompletność, zgodność z zapytaniem. Wagi wersjonowane; wynik pokazuje składowe oceny, nie tylko liczbę.

**Wynik (obowiązkowe pola):** tytuł, URL, domena, data publikacji jeśli znana (inaczej `null`, nie zgadujemy), data pobrania, fragment, kategoria, provider, status weryfikacji, ocena trafności, źródło pierwotne/wtórne. Deduplikacja po canonical URL + hash treści; sprzeczności między źródłami trafiają do VERIFY. **Nigdy nie generujemy fikcyjnych wyników ani cytowań** — cytat istnieje tylko jako fragment pobranego źródła z hashem.

## 8. Knowledge, Verify, Watch

- **KNOWLEDGE:** pamięć typowana (session/user/project/research/source/entity/strategy), każda informacja z provenance i datą, FTS + embeddingi (pgvector), deduplikacja, relacje, wersjonowanie, retencja, usuwanie, eksport. Pamięć nie jest automatycznie prawdą — odczyt pokazuje pochodzenie i status weryfikacji.
- **VERIFY:** rozróżnia facts / claims / interpretations / opinions / predictions / inferences; statusy `verified | partially_verified | unverified | contradicted | outdated | opinion | inference`; niezależne potwierdzenie, daty, sprzeczności, confidence, cytowania do źródeł pierwotnych.
- **WATCH:** strony, domeny, firmy, produkty, ceny, dokumenty, RSS, publiczne social, publiczne onion; wykrywanie zmian, diff, deduplikacja alertów, klasyfikacja, historia, harmonogramy z widocznym kosztem i limitem. Częstotliwość wynika z limitu providera i budżetu (15 min tylko gdy wolno i stać).

## 9. Social i Onion — granice

**SOCIAL:** Meta hub wg faktów z blueprintu §2.5: własne Page/IG business po App Review, brak general phrase search, grupy prywatne niedostępne, Content Library niedostępna komercyjnie. Funkcje: dozwolone publiczne treści przez API, wykrywanie zapotrzebowania na własnych kanałach, analiza komentarzy dostępnych przez API, klasyfikacja intencji, przygotowanie odpowiedzi (ASSIST: draft + akceptacja użytkownika przed wysyłką), raporty/alerty. Zakaz: hasła/cookies/sesje/scraping omijający ograniczenia Meta.

**ONION:** wyłącznie publiczne usługi onion, legalny OSINT, publiczne threat intelligence, monitoring publicznych komunikatów, wykrywanie phishingu, klasyfikacja źródeł. Izolacja ADR-6, audyt, limity, kill switch. **Zakaz funkcji:** kupowanie nielegalnych produktów, pozyskiwanie skradzionych danych, włamania, kradzież kont, dystrybucja malware. Brak obietnicy kompletnego indeksu.

## 10. Dane, kolejki, zdarzenia, sync PWA

- Transakcje: zapis wyniku + audyt + koszt w jednej transakcji; idempotency keys dla operacji zewnętrznych i webhooków ([API](RADAR_API.md)).
- Kolejka: tabela jobs w Postgres, priorytety, lease/timeout, dead-letter z powodem; backpressure: limit równoległych misji per tenant i globalnie (dostosowany do 2 OCPU).
- Zdarzenia postępu: SSE per misja/użytkownik; po rozłączeniu klient dociąga stan REST (nie polegamy na push do postępu).
- Sync PWA: foreground sync + kolejka offline (operacje użytkownika kolejkowane lokalnie, wysyłane po powrocie sieci, konflikty rozwiązywane wersją serwera z pokazaniem różnicy). Offline działa tylko w zakresie rzeczywiście obsługiwanym: przeglądanie cache'owanych projektów/raportów, kolejkowanie zapytań — UI mówi, co jest offline.
- Cache: HTTP cache dla statycznego PWA (Workbox), cache wyników search z TTL per kategoria (rejestry dłużej, news krócej), invalidacja przy WATCH.

## 11. Obserwowalność i wydajność

OpenTelemetry (traces/metrics), structured logs bez treści prywatnej i sekretów, alerting na błędy providerów, budżet, kolejkę, backup. Performance: code splitting, lazy loading, streaming postępu, cancellation, parallel search z limitem, circuit breaker per provider/model. **SLO dopiero po benchmarkach** (Faza 4/7): latency search per provider, czas i koszt misji referencyjnej, p95 API na sprzęcie docelowym. Testy słabych urządzeń i wolnych połączeń: [TEST_PLAN](RADAR_TEST_PLAN.md).

## 12. Ograniczenia jawne

- Jeden host Oracle = single point of failure; mitygacja backupem w R2 i planem B (D3), nie udajemy HA.
- 12 GB RAM ogranicza równoległość misji i modele lokalne (tylko małe modele przez adapter, do weryfikacji przed Fazą 3).
- iOS PWA: ograniczenia z blueprintu §2.6.
- Jakość rankingu i weryfikacji zależy od providerów; benchmarki pokażą realne liczby, blueprint ich nie obiecuje.
