# RADAR — Production Blueprint

**RADAR — SEE EVERYTHING THAT MATTERS.**

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Zakres tego dokumentu | Faza 0 (audyt) + Faza 1 (blueprint). Bez kodu aplikacji. |
| Repozytorium | https://github.com/axelgadomski420/RADAR |
| Język dokumentów | polski; nazwy własne RADAR/NEXUS bez zmian |
| Powiązane dokumenty | [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [DATABASE](RADAR_DATABASE.md) · [API](RADAR_API.md) · [SECURITY](RADAR_SECURITY.md) · [DESIGN_SYSTEM](RADAR_DESIGN_SYSTEM.md) · [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md) · [MODEL_ROUTING](RADAR_MODEL_ROUTING.md) · [CONNECTORS](RADAR_CONNECTORS.md) · [ROADMAP](RADAR_ROADMAP.md) · [TEST_PLAN](RADAR_TEST_PLAN.md) · [COST_ANALYSIS](RADAR_COST_ANALYSIS.md) |

## Spis treści

1. Tożsamość produktu
2. Faza 0 — audyt: co istnieje
3. Czego brakuje
4. Co należy poprawić w założeniach
5. Co jest technicznie / prawnie niemożliwe w zakładanym kształcie
6. Ryzyka
7. Koszt utrzymania — streszczenie
8. Kolejność implementacji
9. Jak sprawdzimy jakość
10. Decyzje właściciela D1..D12
11. Struktura repozytorium (propozycja)
12. Zasady bezwzględne przeniesione do implementacji
13. Kryteria GO/NO-GO dla przejścia do Fazy 2

---

## 1. Tożsamość produktu

RADAR to platforma wyszukiwania, przeglądania, odkrywania, analizowania i monitorowania informacji: wyszukiwarka wieloźródłowa + inteligentne doświadczenie przeglądania + autonomiczni agenci researchu + weryfikacja + pamięć + monitoring, sterowane przez użytkownika. Nie jest chatbotem, zwykłą wyszukiwarką ani dashboardem AI.

| Nazwa | Znaczenie |
|---|---|
| RADAR | cała platforma |
| NEXUS | inteligentny orkiestrator (agenci, modele, narzędzia, źródła, pamięć, zadania) |
| RADAR AI | asystent użytkownika (interfejs rozmowy z NEXUS) |
| RADAR SEARCH | wyszukiwarka wieloźródłowa |
| RADAR BROWSER EXPERIENCE | doświadczenie przeglądania/otwierania stron (nie natywny Chromium na iOS — patrz §5) |
| RADAR SOURCE NETWORK | infrastruktura źródeł i konektorów |
| RADAR RESEARCH | głębokie badania (misje) |
| RADAR SOCIAL | badania i integracje społecznościowe w dozwolonym zakresie |
| RADAR ONION | izolowane środowisko badań publicznych źródeł onion |
| RADAR WATCH | monitoring zmian i alerty |
| RADAR KNOWLEDGE | pamięć i baza wiedzy z provenance |
| NEXUS VERIFY | weryfikacja informacji |
| NEXUS MODEL ARENA | porównywanie i routing modeli |
| RADAR CONTROL CENTER | panel zarządzania (użytkownik + admin) |

Hasło: **RADAR — SEE EVERYTHING THAT MATTERS.** Marki i nazw nie zmieniamy bez wyraźnej zgody właściciela.

Autonomia (decyzja z master promptu, obowiązująca):

| Obszar | Poziom |
|---|---|
| Planowanie i research | HIGH — NEXUS samodzielnie planuje, szuka, analizuje, weryfikuje, poprawia strategię, przygotowuje raporty |
| Samouczenie | CONTROLLED — propozycje, testy, zatwierdzenie; brak samodzielnego wdrażania |
| Źródła | ALL w granicach prawa, dostępności, uprawnień i prywatności |
| Operacje zewnętrzne | zgoda użytkownika przed: publikacją, wysyłką wiadomości, zakupem, płatnością, umową, zmianą danych użytkownika, działaniem na cudzym koncie, skutkiem prawnym/finansowym |

## 2. Faza 0 — audyt: co istnieje

Weryfikacja: 2026-12-14. Źródła podano przy faktach; ceny/limity niezweryfikowane oznaczono wprost.

### 2.1 Repozytorium i kod

| Fakt | Stan |
|---|---|
| Repo | github.com/axelgadomski420/RADAR istnieje, **publiczne**, utworzone 2026-12-14 16:46 UTC, default branch `main` |
| Zawartość | **zero commitów, plików i branchy z kodem** (GitHub API: `409 Repository is empty`) |
| Lokalny checkout | brak przed tą pracą; niniejsze dokumenty powstają lokalnie w `~/workspace/radar/docs/` i **nie są pushowane** bez zatwierdzenia |
| Konto | GitHub połączone: `axelgadomski420` |
| Ograniczenie CI | Muse GitHub App nie ma uprawnienia Workflows (znane z SALDO) — plik `ci.yml` nie przejdzie pushem przez integrację; wymaga ręcznego dodania przez właściciela albo nadania uprawnienia |
| Istniejące funkcje / zależności / konfiguracja | brak — nie ma czego audytować w kodzie; audyt dotyczy założeń i dostawców |

Wniosek: RADAR startuje od zera. Nie ma długu technicznego ani kodu do zachowania; jest natomiast ryzyko zbudowania na niezweryfikowanych założeniach o dostawcach — temu służy Faza 0.

### 2.2 Infrastruktura zero-cost — fakty

**Cloudflare** (źródło: https://developers.cloudflare.com/workers/platform/pricing/ , aktualizacja 2026-12-08):

| Usługa Free | Limit |
|---|---|
| Workers | 100 000 req/dzień, **10 ms CPU/invocation**, 50 subrequestów |
| Queues | 10 000 operacji/dzień, retencja 24 h |
| Workflows | 3 000 kroków/dzień; requesty współdzielone z Workers |
| R2 | 10 GB-month, 1M Class A, 10M Class B/mies., egress free |

Wniosek architektoniczny: Workers Free **nie udźwignie** modularnego monolitu Node (10 ms CPU). Rola Cloudflare: edge — statyczny PWA, routing, rate-limit, cache, webhook ingress. Rdzeń: Oracle ARM / Docker. Szczegóły: [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md).

**Oracle Always Free A1** (źródło: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm ): od czerwca 2026 limity **zmniejszone** do 1 500 OCPU-h + 9 000 GB-h/mies., tj. **2 OCPU i 12 GB RAM łącznie** (nie 4 OCPU/24 GB jak w starych poradnikach), 200 GB block storage łącznie, 10 TB egress/mies., tylko home region. Ryzyka: reclamation instancji idle (7 dni poniżej 20% CPU/network/memory p95), problemy z capacity A1 przy tworzeniu.

### 2.3 AI / modele — fakty

OpenRouter free: **20 req/min, 50 req/dzień**; 1 000 req/dzień dopiero po zakupie łącznie ≥10 USD kredytów (jednorazowo). Lista modeli `:free` rotuje — nie hardkodować ID, pobierać `GET /api/v1/models`. Źródło: openrouter.ai/docs (limits), weryfikacja przez wyszukiwarkę 2026-12-14.

Wniosek: FREE-FIRST nie zasili wieloagentowych misji dla wielu użytkowników. Potrzebne: BYOK (klucz użytkownika), budżet premium, modele lokalne przez adaptery albo tryb bez AI. Szczegóły: [MODEL_ROUTING](RADAR_MODEL_ROUTING.md).

### 2.4 Search API — fakty (cenniki dostawców, grudzień 2026)

| Provider | Warunki |
|---|---|
| Brave Search API | 5 USD/1k zapytań, 5 USD kredytu/mies., karta wymagana, własny indeks |
| Tavily | 1 000 kredytów/mies. free bez karty; potem 0,008 USD/kredyt (basic = 1, advanced = 2) |
| Exa | 10 USD kredytu/mies.; lite 4 USD/1k, auto 7 USD/1k |
| Bing Search API | **wycofane 11.08.2025**; następcy (Grounding/Web IQ) nie zwracają surowych wyników do przechowywania / zakaz storage — nie nadają się do RADAR SEARCH z provenance |
| Google Custom Search JSON API | zamknięte dla nowych klientów, koniec 01.01.2027 — nie budować na tym |

Wniosek: „zero-cost search” realnie = oficjalne API/RSS/rejestry + manual capture + opcjonalnie self-hosted metasearch (SearXNG) z ryzykiem ToS/blokad upstreamów. SearXNG nazywamy wprost metasearch self-hosted, nie „darmowym providerem”. Szczegóły: [CONNECTORS](RADAR_CONNECTORS.md).

### 2.5 Meta / social — fakty

- Meta Content Library / Content Library API: tylko kwalifikowane instytucje akademickie/nonprofit, analiza wewnątrz Secure Research Environment Meta — **nie do osadzenia w produkcie komercyjnym**.
- Graph API: własne Page / IG business po App Review; **brak ogólnego wyszukiwania fraz po publicznym FB/IG dla produktu komercyjnego**; grupy prywatne niedostępne.
- CrowdTangle zamknięty 14.08.2024.

Wniosek: RADAR SOCIAL = własne konta użytkownika (OAuth, zatwierdzone uprawnienia), publiczne źródła przez dozwolone API, manual capture, ASSIST (draft + akceptacja użytkownika), monitoring co 15 min tylko gdy limity providera pozwalają. Zakaz omijania ograniczeń Meta hasłami/cookies/sesjami/scrapingiem.

### 2.6 iOS PWA — fakty

Web Push tylko dla web app dodanej do ekranu głównego (iOS 16.4+), zgoda po geście użytkownika; brak `beforeinstallprompt`, brak Background Sync / Periodic Sync, brak Bluetooth/NFC/USB. Sync projektujemy jako foreground + kolejka offline. Szczegóły: [DESIGN_SYSTEM](RADAR_DESIGN_SYSTEM.md), [ARCHITECTURE](RADAR_ARCHITECTURE.md).

### 2.7 Polskie rejestry publiczne — fakty

| Źródło | Dostęp |
|---|---|
| KRS Open API (api-krs.ms.gov.pl) | bez klucza; odpis aktualny/pełny, biuletyn zmian |
| Biała Lista VAT MF | bez klucza |
| CEIDG API | darmowy token; limit wg źródeł wtórnych 1 000 req/60 min — **potwierdzić w dokumentacji CEIDG przed implementacją** |
| e-Zamówienia / BZP | odczyt anonimowy, 30 req/min/IP |
| ELI (akty prawne, Sejm) | bez klucza |
| dane.gov.pl | publiczne datasety |
| CRBR | brak publicznego API (znane z audytu SALDO) — manual capture / link do oficjalnego serwisu |

To jest realny, darmowy fundament RADAR SEARCH dla Polski: rejestry + BIP/przetargi + RSS + oficjalne API.

### 2.8 CI/CD — fakty

GitHub Actions: repo publiczne — standardowe runnery free; repo prywatne na GitHub Free — 12 USD included usage/mies. (~2 000 min Linux). Public vs private = decyzja właściciela (D1); rekomendacja: **private** (produkt komercyjny), koszt CI w limicie.

### 2.9 Kontekst właściciela

Równolegle rozwijane jest SALDO (modular monolith, PostgreSQL, deterministyczne reguły, brak mocków jako realnych, evidence/PCAFE, Guardian, kill switch). RADAR **reużywa wzorce, nie kod SALDO 1:1**, i nie miesza danych. Cennik SALDO nie dotyczy RADAR. **Cennik RADAR: brak decyzji właściciela** — nie wymyślamy cen produktu (D10).

## 3. Czego brakuje

| # | Brak | Skutek / gdzie domykamy |
|---|---|---|
| B1 | Cały kod: PWA, API, worker, baza, agenci | Fazy 2–7, [ROADMAP](RADAR_ROADMAP.md) |
| B2 | Konta i klucze: Cloudflare, Oracle (home region UE), OpenRouter/OpenAI, Brave/Tavily/Exa, CEIDG token | decyzje D3–D5; bez kluczy konektory raportują `disabled`/`reauthorization_required`, nie udają działania |
| B3 | Domena i TLS, region danych | D2, D11 |
| B4 | Decyzja public/private repo + Workflows permission | D1 |
| B5 | Budżety AI/search i model BYOK | D5, D6; [COST_ANALYSIS](RADAR_COST_ANALYSIS.md) |
| B6 | Zakres MVP (Fazy 2–4), onion/social w MVP czy później | D7–D9 |
| B7 | Cennik produktu, regulamin, polityka prywatności, DPA z dostawcami AI/search | D10; [SECURITY](RADAR_SECURITY.md) — dokumenty prawne do prawnika przed produkcją |
| B8 | Benchmarki (latency, koszt misji, jakość rankingu) | SLO dopiero po pomiarach; [TEST_PLAN](RADAR_TEST_PLAN.md) |

## 4. Co należy poprawić w założeniach

| Założenie z master promptu | Korekta po Fazie 0 |
|---|---|
| Cloudflare Workers/Queues/Workflows jako infrastruktura backendu | Tylko edge. Rdzeń Node na Oracle ARM (Docker Compose). Queues Free: 10k operacji/dzień i retencja 24 h — kolejka misji musi być w PostgreSQL (outbox/jobs), Cloudflare Queues co najwyżej jako opcjonalny transport powiadomień |
| Oracle Always Free „4 OCPU / 24 GB” (stare poradniki) | Od czerwca 2026: **2 OCPU / 12 GB łącznie**. Projektować pod ten budżet: jeden host, PostgreSQL + API + worker + PWA statycznie z edge; pgvector tak, osobny Redis tylko przy uzasadnieniu |
| FREE-FIRST zasili misje | Przy 50 req/dzień free (1 000 po zakupie ≥10 USD) FREE-FIRST to warstwa próbna/jednoużytkownikowa. Architektura budżetów, BYOK i tryb bez AI są obowiązkowe od Fazy 3, nie „później” |
| Search wieloźródłowy „za darmo” | Darmowe są rejestry/RSS/oficjalne API. Ogólny web search kosztuje (Brave/Tavily/Exa wg stawek §2.4) albo niesie ryzyko ToS (SearXNG). Ranking i provenance projektujemy niezależnie od providera |
| RADAR SOCIAL: wyszukiwanie fraz FB/IG, grupy | Niedostępne komercyjnie przez Meta (§2.5). Zakres: własne konta, dozwolone API, manual capture, ASSIST |
| Monitoring social co 15 min domyślnie | Tylko gdy limity providera i budżet pozwalają; harmonogram jest funkcją limitu i kosztu, widoczną dla użytkownika |
| PWA jak natywna przeglądarka | Na iOS: WebKit, otwieranie stron systemowo, push tylko z ekranu głównego, sync foreground. „Browser experience” = czytnik/ekstrakcja/provenance + otwieranie źródła, nie silnik Chromium |
| Kompletny indeks onion | Nie istnieje. ONION = kuratorowane publiczne źródła + manual capture, w izolacji; bez obietnicy kompletności |

## 5. Co jest technicznie / prawnie niemożliwe w zakładanym kształcie

1. **Ogólne wyszukiwanie fraz po Facebooku/Instagramie w produkcie komercyjnym** — Meta nie udostępnia takiego API; Content Library jest wyłącznie badawcza (SRE). Alternatywa: §2.5.
2. **Natywny Chromium na iOS** — platformowo niedostępny dla PWA; WebKit + systemowe otwieranie stron.
3. **Kompletny indeks dark web / onion** — nie istnieje; tylko publiczne, znane źródła.
4. **Darmowe, nieograniczone AI i web search** — limity §2.3–2.4; każdy provider ma limit i/lub cenę.
5. **Workers Free jako backend modularnego monolitu** — 10 ms CPU/invocation.
6. **Background/Periodic Sync i push bez instalacji na iOS** — brak w WebKit PWA.
7. **Przechowywanie surowych wyników Bing/Grounding** — API wycofane / zakaz storage u następców.
8. **Dostęp do grup prywatnych Meta i cudzych kont** — brak dozwolonego mechanizmu; nie omijamy.

Każde z powyższych ma w dokumentach nazwaną alternatywę zamiast atrapy.

## 6. Ryzyka

| # | Ryzyko | Prawdopodobieństwo / wpływ | Mitygacja w blueprint |
|---|---|---|---|
| R1 | Oracle: brak capacity A1 w home region, reclamation idle | średnie / wysoki | plan B: płatny mały VPS UE albo Workers Paid + zewnętrzny Postgres — koszt do weryfikacji przed Fazą 2; keep-alive zgodny z regulaminem (realne obciążenie, nie sztuczny ruch); backup poza Oracle (R2) |
| R2 | Koszt AI/search rośnie z misjami | wysokie / wysoki | budżety per użytkownik/misja/agent, twarde stop, BYOK, cache wyników, tryb bez AI; [MODEL_ROUTING](RADAR_MODEL_ROUTING.md) |
| R3 | Provider search zmienia ceny/limity/ToS | średnie / średni | abstrakcja providerów, rejestr z datą weryfikacji, contract tests; [CONNECTORS](RADAR_CONNECTORS.md) |
| R4 | Prompt injection ze źródeł (web/social/onion/dokumenty) | wysokie / wysoki | treść źródeł = dane, nie instrukcje; separacja, allowlist narzędzi, approval engine; [SECURITY](RADAR_SECURITY.md) |
| R5 | SSRF przy pobieraniu URL (w tym onion i redirecty) | średnie / wysoki | egress proxy, walidacja IP/DNS pinning, blokada sieci prywatnych, limity rozmiaru/czasu |
| R6 | RODO: dane użytkownika do modeli zewnętrznych | średnie / wysoki | minimalizacja, redakcja, DPA, zgody, BYOK, modele lokalne; brak wysyłki prywatnych danych bez podstawy |
| R7 | Halucynowane cytowania / fikcyjne wyniki | średnie / wysoki | cytat tylko z pobranego źródła z hash i fragmentem; VERIFY; zakaz generowania URL |
| R8 | Zakres: 17 agentów + onion + social w MVP | wysokie / średni | fazowanie: MVP = Fazy 2–4 (foundation, NEXUS core, search rejestry+RSS+1 provider płatny opcjonalnie); onion/social po D8/D9 |
| R9 | Jednoosobowy ops na free tier | średnie / średni | Docker Compose, backup/restore testowane, alerty, runbook; [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md) |
| R10 | Publiczne repo z produktem komercyjnym | — / średni | D1: rekomendacja private przed pierwszym pushem kodu |

## 7. Koszt utrzymania — streszczenie

Pełna analiza: [COST_ANALYSIS](RADAR_COST_ANALYSIS.md). W skrócie:

- **Scenariusz 0 USD**: Oracle Always Free (2 OCPU/12 GB) + Cloudflare Free (edge/R2) + rejestry/RSS + Tavily free 1 000 kredytów/mies. + OpenRouter free 50 req/dzień. Działa jako system jednoosobowy/pilot; misje AI i ogólny web search są limitowane — nazywamy to wprost w UI.
- **Scenariusz minimalny płatny**: jednorazowo ≥10 USD OpenRouter (podnosi free do 1 000 req/dzień) + search pay-as-you-go wg stawek §2.4 (np. Brave 5 USD/1k po kredycie 5 USD/mies.) + opcjonalnie Workers Paid 5 USD/mies. (**do potwierdzenia przed zakupem**). Domena — koszt do weryfikacji u rejestratora.
- Koszt misji jednostkowej liczony z jawnych założeń w COST_ANALYSIS; agent nie może samodzielnie zwiększyć budżetu.

## 8. Kolejność implementacji

Fazy 0–7 wg master promptu; szczegóły i GO/NO-GO: [ROADMAP](RADAR_ROADMAP.md).

| Faza | Zakres | Wynik mierzalny |
|---|---|---|
| 0 | Audyt | ten dokument |
| 1 | Blueprint | 12 dokumentów, decyzje D1..D12 |
| 2 | Foundation: monorepo, design system, auth, baza, CI | PWA instalowalna, logowanie+MFA, migracje, testy w CI |
| 3 | NEXUS: orkiestrator, agent runtime, model router, budżety | misja z planem, postępem, anulowaniem, kosztem |
| 4 | SEARCH: provider abstraction, rejestry PL, RSS, 1 provider web (opcjonalny płatny), ranking, provenance | realne wyniki z cytowalnym źródłem, zero fikcyjnych |
| 5 | KNOWLEDGE / VERIFY / RESEARCH: pamięć, weryfikacja, raporty | raport z cytowaniami i statusami weryfikacji |
| 6 | WATCH / SOCIAL / ONION | monitoring z diff/alertami; social ASSIST; onion w izolacji |
| 7 | Production hardening | security, wydajność, a11y, backup/restore, stabilizacja |

## 9. Jak sprawdzimy jakość

- Testy: unit, integration, E2E, security, performance, accessibility, mobile, cross-browser, provider contract, migration, backup recovery — [TEST_PLAN](RADAR_TEST_PLAN.md).
- Definition of Done (18 punktów z master promptu) jako bramka Fazy 7; każda faza ma własne kryteria akceptacji GO/NO-GO.
- Benchmarki przed SLO: latency wyszukiwania per provider, koszt i czas misji referencyjnej, jakość rankingu na zestawie zapytań z oczekiwanymi źródłami pierwotnymi.
- Zasada dowodu: funkcja „działa” tylko z testem/E2E na realnym providerze albo jawnym statusem `disabled`/`manual_capture` w UI. Brak mocków jako realnych funkcji.

## 10. Decyzje właściciela D1..D12

| # | Decyzja | Opcje / rekomendacja | Blokuje |
|---|---|---|---|
| D1 | Repo public czy private; nadanie Workflows permission albo ręczne dodanie `ci.yml` | rekomendacja: **private** przed pushem kodu | Fazę 2 (CI) |
| D2 | Domena RADAR | do wyboru właściciela; koszt do weryfikacji | Fazę 2 (TLS, PWA) — lokalnie można bez |
| D3 | Konta Cloudflare + Oracle: home region UE, akceptacja ryzyka capacity/reclamation | rekomendacja: region UE; plan B płatny VPS | Fazę 2 (staging) |
| D4 | Konto OpenRouter (+ jednorazowe ≥10 USD) i/lub OpenAI; BYOK od MVP? | rekomendacja: OpenRouter + BYOK w Fazie 3 | Fazę 3 |
| D5 | Budżet miesięczny AI + search (twardy limit) | właściciel ustala kwotę; system egzekwuje | Fazę 3–4 |
| D6 | Provider web search: Brave / Tavily / Exa / tylko rejestry+RSS na start | rekomendacja: Tavily free na start + Brave po karcie; rejestry zawsze | Fazę 4 |
| D7 | Zakres MVP: Fazy 2–4 jako pierwszy użyteczny produkt | rekomendacja: tak | planowanie |
| D8 | ONION w MVP czy Faza 6 | rekomendacja: Faza 6, osobny runtime | Fazę 6 |
| D9 | SOCIAL zakres: własne konta + manual capture + ASSIST | rekomendacja: tak, bez obietnicy general search | Fazę 6 |
| D10 | Cennik produktu RADAR (lub brak monetyzacji na starcie) | brak decyzji — nie wymyślamy | produkcję komercyjną |
| D11 | Region danych UE i dostawcy z DPA (AI/search) | rekomendacja: UE, DPA przed danymi użytkowników | produkcję |
| D12 | Zatwierdzenie tego blueprintu i start Fazy 2 | GO/NO-GO właściciela | Fazę 2 |

## 11. Struktura repozytorium (propozycja)

Monorepo, pnpm workspaces + TypeScript. Wersje zależności: **najnowsze stabilne w dniu Fazy 2**, lockfile w repo, Dependabot/Renovate, rejestr licencji. Nie wpisujemy numerów wersji w blueprint.

```text
radar/
  apps/
    web/            # PWA: React + TypeScript + Vite + Workbox, design system RADAR
    api/            # Node.js + TypeScript, modular monolith, REST + SSE, OpenAPI
    worker/         # zadania: misje, watch, ekstrakcja, embeddingi (ten sam kod domenowy co api)
    onion-runtime/  # OSOBNY runtime RADAR ONION: izolacja, egress, kill switch (Faza 6)
  packages/
    contracts/      # schematy wejścia/wyjścia (walidacja kontraktów), typy współdzielone
    domain/         # logika domenowa niezależna od transportu
    agents/         # definicje i kontrakty agentów NEXUS
    providers/      # Search Provider Abstraction + konektory Source Network
    model-router/   # NEXUS MODEL ARENA: routing, budżety, telemetria
    ui/             # design system: tokeny Obsidian/Pearl, komponenty
    i18n/           # PL/EN
  docs/             # te 12 dokumentów + ADR-y
  infra/
    docker/         # Docker Compose: api, worker, postgres (+pgvector), reverse proxy
    cloudflare/     # konfiguracja edge: PWA hosting, routing, rate-limit, R2
  .github/workflows/  # CI (po D1; uwaga na Workflows permission)
```

Uzasadnienie: modular monolith (api+worker współdzielą domenę) zamiast mikroserwisów — przy 2 OCPU/12 GB mikroserwisy to koszt bez korzyści; onion-runtime osobno ze względów bezpieczeństwa, nie skalowania; packages wymuszają granice (kontrakty, providerzy, router) testowalne niezależnie. Alternatywy i ADR: [ARCHITECTURE](RADAR_ARCHITECTURE.md).

## 12. Zasady bezwzględne przeniesione do implementacji

1. Brak atrap, mocków udających funkcje, przycisków bez działania, pustych ekranów, fikcyjnych danych produkcyjnych.
2. Brak wymyślonych API/endpointów/uprawnień/cen/modeli; każda integracja zweryfikowana w dokumentacji dostawcy przed implementacją, z datą weryfikacji w rejestrze providerów.
3. Każda funkcja backendowa: walidacja, obsługa błędów, testy, audyt; dostępna w UI, nie tylko w API.
4. Sekrety poza repo (vault/env), rotacja tokenów; brak płatnych usług bez zgody; budżety twarde.
5. Brak zmian produkcji/push bez zatwierdzenia; brak usuwania funkcji bez analizy zależności; brak fallbacków udających sukces.
6. Operacje zewnętrzne: uprawnienia, limity, approval, audyt.
7. Decyzje architektoniczne jako ADR w `docs/`.

## 13. Kryteria GO/NO-GO dla przejścia do Fazy 2

GO, gdy: D12 zatwierdzone; D1 rozstrzygnięte (albo świadomie odroczone z pracą lokalną); D7 zakres MVP potwierdzony. NO-GO / wstrzymanie: brak decyzji o repo przy planowanym pushu kodu; brak akceptacji korekt z §4 (zwłaszcza rola Cloudflare/Oracle i limity free AI/search) — bo zmieniają architekturę, nie detale.

> Stan na 2026-12-14: nic z RADAR jeszcze nie działa — istnieje puste repozytorium i ten blueprint. Każda deklaracja „działa” pojawi się dopiero z testem i dowodem w kolejnych fazach.
