# RADAR — Analiza kosztów

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [BLUEPRINT](RADAR_PRODUCTION_BLUEPRINT.md) · [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md) · [MODEL_ROUTING](RADAR_MODEL_ROUTING.md) · [CONNECTORS](RADAR_CONNECTORS.md) |

## Spis treści
1. Zasady i źródła cen
2. Scenariusz 0 USD — z ograniczeniami
3. Scenariusz minimalny płatny
4. Koszt misji jednostkowej — kalkulacja na jawnych założeniach
5. Koszt search jednostkowego
6. Kontrola kosztów w produkcie
7. Czego nie wiemy / do weryfikacji
8. Decyzje właściciela

## 1. Zasady i źródła cen

Zero-cost first, ale bez deklarowania bezwarunkowo darmowych usług: każdy limit ma źródło i datę weryfikacji 2026-12-14. Ceny produktu RADAR: **brak decyzji właściciela (D10) — nie wymyślamy**. Żadna płatna usługa bez jawnej zgody; budżety w produkcie twarde.

Źródła: Cloudflare https://developers.cloudflare.com/workers/platform/pricing/ (aktualizacja 2026-12-08); Oracle https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm ; OpenRouter openrouter.ai/docs (limits, weryfikacja przez wyszukiwarkę 2026-12-14); cenniki Brave/Tavily/Exa (grudzień 2026).

## 2. Scenariusz 0 USD — z ograniczeniami

| Element | Warunki free | Ograniczenie praktyczne |
|---|---|---|
| Oracle Always Free A1 | 2 OCPU / 12 GB RAM łącznie (1 500 OCPU-h + 9 000 GB-h/mies.), 200 GB storage, 10 TB egress/mies. | home region, capacity, reclamation idle; jeden host, brak HA |
| Cloudflare Free | Workers 100k req/dzień, 10 ms CPU; Queues 10k operacji/dzień, retencja 24 h; Workflows 3k kroków/dzień; R2 10 GB-month, 1M A / 10M B, egress free | tylko edge; kolejka misji w Postgres |
| GitHub | public: Actions free standard; private Free: 12 USD included/mies. (~2 000 min Linux) | D1; Workflows permission |
| Rejestry PL + RSS | KRS, Biała Lista, ELI bez klucza; CEIDG darmowy token; BZP 30 req/min/IP | limity i cache obowiązkowe |
| Tavily | 1 000 kredytów/mies. free bez karty | basic=1, advanced=2 kredyty — realnie ≤1 000 zapytań basic |
| OpenRouter free | 20 req/min, **50 req/dzień** | misje AI tylko pilotażowo/jednoosobowo |

Wniosek: 0 USD daje działający system badawczy oparty o rejestry/RSS i ograniczony web search/AI. Nie daje wieloużytkownikowych misji AI ani nielimitowanego search — UI pokazuje limity.

## 3. Scenariusz minimalny płatny

| Element | Koszt | Status |
|---|---|---|
| OpenRouter kredyty jednorazowo | ≥10 USD łącznie → free limit rośnie do 1 000 req/dzień | zweryfikowane 2026-12-14 |
| Search pay-as-you-go | Brave 5 USD/1k (po kredycie 5 USD/mies., karta), Tavily 0,008 USD/kredyt po free, Exa lite 4 USD/1k / auto 7 USD/1k (po kredycie 10 USD/mies.) | zweryfikowane 2026-12-14 |
| Workers Paid | 5 USD/mies. | **do potwierdzenia przed zakupem** |
| Domena | zależna od rejestratora/TLD | do weryfikacji (D2) |
| Płatny VPS UE (plan B za Oracle) | zależny od dostawcy | do weryfikacji przed Fazą 2/produkcją |
| Modele premium / OpenAI | wg cennika dostawcy i zużycia | do weryfikacji przed Fazą 3; budżet D5 |
| Pentest, prawnik, DPA | usługi zewnętrzne | decyzja właściciela przed produkcją komercyjną |

Przykład minimalnego miesiąca pilota (założenia jawne): OpenRouter 10 USD jednorazowo w pierwszym miesiącu; search w ramach kredytów Tavily/Brave/Exa = 0 USD dodatkowo; infrastruktura 0 USD; domena osobno. Kolejne miesiące przy zużyciu w kredytach: 0 USD + ewentualne przekroczenia search wg stawek.

## 4. Koszt misji jednostkowej — kalkulacja na jawnych założeniach

Założenia przykładu (nie cennik, nie obietnica): misja „finansowanie spółek” = 20 zapytań web search basic + 10 zapytań rejestrów PL + 30 wywołań modelu (plan, ekstrakcje, synteza, critic).

| Składnik | Kalkulacja | Koszt |
|---|---|---|
| Rejestry PL | 10 × 0 USD | 0 USD |
| Web search Tavily basic po free | 20 kredytów × 0,008 USD | 0,16 USD |
| Web search alternatywnie Brave po kredycie | 20 × 5 USD/1k | 0,10 USD |
| Model free OpenRouter | 30 wywołań w limicie 50/dzień (lub 1 000/dzień po 10 USD) | 0 USD, ale zużywa dzienny limit |
| Model premium | 30 wywołań × cena wg modelu/tokenów | do weryfikacji — router raportuje rzeczywisty koszt per wywołanie |

Wniosek: przy free modelu misja kosztuje głównie search (~0,10–0,16 USD w przykładzie) i limit dzienny wywołań; przy modelu premium koszt zależy od tokenów i cennika — dlatego budżet misji i estymata przed startem są obowiązkowe. Rzeczywisty koszt misji referencyjnej zmierzymy w Fazie 3/4 benchmarkiem.

## 5. Koszt search jednostkowego

Szybkie wyszukiwanie: rejestry/RSS 0 USD; Tavily basic 1 kredyt (free do 1 000/mies., potem 0,008 USD); Brave 0,005 USD po kredycie; Exa lite 0,004 USD, auto 0,007 USD po kredycie. Cache wyników i deduplikacja zapytań obniżają koszt; Query Planner nie odpytuje providerów płatnych, gdy rejestry/RSS wystarczają i użytkownik nie zatwierdził budżetu web.

## 6. Kontrola kosztów w produkcie

Budżety org/user/misja/agent z twardym stopem, estymata przed misją, koszt na bieżąco w UI, alert 80%, raporty zużycia per provider/model, BYOK, tryb bez AI, cache, limity równoległości i harmonogramów WATCH z widocznym kosztem. Agent nie zwiększa budżetu. Przekroczenie limitu free providera = status i kolejka/pauza, nie ukryte przejście na płatne bez zgody.

## 7. Czego nie wiemy / do weryfikacji

Workers Paid i dodatki Cloudflare; domena; płatny VPS planu B; ceny modeli premium OpenRouter/OpenAI w dniu Fazy 3; limit CEIDG w dokumentacji oficjalnej; koszty App Review Meta (czas, nie opłata — do potwierdzenia); OCR provider; pentest/prawnik. Każda pozycja weryfikowana przed zakupem/fazą, z datą w rejestrze providerów.

## 8. Decyzje właściciela

D3 konta/region, D4 OpenRouter ≥10 USD i BYOK, D5 miesięczny budżet AI+search, D6 provider search i karta, D10 cennik produktu. Bez D5 system działa w limitach free i mówi o tym wprost.
