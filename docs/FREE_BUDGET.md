# Dzienny budżet darmowych limitów kolektywu CORE

Dokument właścicielski do rozszerzenia z 2026-12-16 07:18. Ten sam
rachunek liczy na żywo panel admina (GET /v1/admin/free-quota,
pole `daily_budget`, implementacja: `apps/cloudflare/src/free-budget.ts`)
— liczby poniżej to ten rachunek przy domyślnym środowisku
(pula neuronów Workers AI = 10 000/dobę), nie osobne szacunki.

## Zasada rachunku

Budżet nie jest „prognozą rynku" ani obietnicą dostawców. Każda
linia jest sufitem, który CORE sam sobie wyznacza w strażniku
darmowych limitów (`src/free-quota.ts`): po jego osiągnięciu
dostawca jest odcinany do resetu okna, a workflow wyczerpania
(`src/quota-degradation.ts`) degraduje drabiną — nigdy na płatną
trasę. Dostawca może odciąć wcześniej własnym limitem free tier
(429); to pogoda, którą obsługują bezpieczniki CF-27 i
llmOptimizer, a nie pozycja budżetu.

## Linie dzienne

| Dostawca | Podstawa | Zapytania/dobę (sufit strażnika) | Uwaga |
|---|---|---:|---|
| Groq | kapa 30 RPM (+ pacing 1200 ms) | 43 200 | free tier konta właściciela; realne dzienne kapy per model żyją w puli llmOptimizer |
| NVIDIA | kapa ~40 RPM (Trial) | 57 600 | warunki API Trial: tylko testy, bez danych klientów (may_train) |
| Gemini | kapa 1000 RPD | 1 000 | okna per projekt, reset RPD o północy czasu pacyficznego; wewnątrz puli: Hydrogen 20 RPD, Flash liczony łącznie |
| OpenRouter | kapa 50 RPD | 50 | endpointy :free — najciaśniejsza pula, rola ostatniej instancji |
| Mistral | kapa 30 RPM | 43 200 (realnie 0) | konto zablokowane billingiem (HTTP 402); właściciel nie ustawił budżetu API — linia ewidencyjna |
| Workers AI (podłoga) | pula 10 000 neuronów/dobę | 79–572 (zależnie od scenariusza) | przeliczenie ceną neuronową modelu podłogi (5100 wejście / 33 500 wyjście za 1M tokenów) |

Kapy per model (np. Gemini 4 Hydrogen: 5 RPM / 20 RPD) siedzą
wewnątrz puli swojego dostawcy i nie są dodawane drugi raz.

## Scenariusze tokenów

Tokeny na zapytanie (wejście + wyjście) są założeniem, nie
pomiarem — dlatego budżet pokazuje trzy scenariusze zamiast
jednej liczby:

| Scenariusz | Tokeny/zapytanie | Zapytania/dobę (z podłogą) | Tokeny/dobę |
|---|---:|---:|---:|
| niski | 800 + 400 = 1 200 | 145 622 | ≈ 174,7 mln |
| średni | 2 000 + 1 000 = 3 000 | 145 278 | ≈ 435,8 mln |
| wysoki | 5 000 + 3 000 = 8 000 | 145 129 | ≈ 1 161,0 mln |

Liczba zapytań zmienia się między scenariuszami tylko przez
podłogę Workers AI (pula neuronów dzieli się przez cenę
zapytania); sufity pozostałych dostawców liczą zapytania, nie
tokeny. Bez Mistrala (stan faktyczny na 2026-12-16) scenariusz
średni to ≈ 102 078 zapytań / ≈ 306,2 mln tokenów dziennie.

Gdy licznik D1 zgromadzi realne wywołania, panel pokazuje obok
scenariuszy **zmierzoną średnią liczbę tokenów wejścia na
wywołanie** (provider_quota_windows, ostatnie 7 okien dziennych
per dostawca). Do tego czasu raport mówi wprost: brak danych —
budżet liczony wyłącznie scenariuszami.

## Co się dzieje po wyczerpaniu

Workflow wyczerpania (`src/quota-degradation.ts`, drabina
`workers_ai_floor → cache → rules → mission_deferral →
incident_record`):

1. Trasy schodzą na podłogę Workers AI w granicach budżetu
   neuronów (konstrukcyjnie: tabele ról i łańcuch czatu kończą
   się na podłodze).
2. Czat, którego nie obsłuży żaden model, odpowiada ze szczebla
   cache albo deterministycznego trybu regułowego — nazwanego
   w każdej odpowiedzi, nigdy nie udającego modelu.
3. Misja niekrytyczna, której podłoga odmówi z powodu budżetu
   neuronów, wraca do kolejki ze znacznikiem
   `deferred_quota_exhausted` i czasem wznowienia (północ UTC,
   reset doby neuronowej) — zamiast błędu i zamiast martwego
   kroku. Kroki krytyczne zachowują uczciwą blokadę jako finding.
4. Wyczerpanie zostawia rekord incydentu (przyczyna
   `budget_pressure`, jeden otwarty na organizację/dobę/zestaw
   dostawców) i stan w panelu admina.
5. Płatna trasa **nigdy** nie włącza się z powodu wyczerpania:
   bramka w `runChatTurn` zabrania płatnego fallbacku
   llmOptimizer w każdej turze, w której którykolwiek strzeżony
   dostawca stoi odcięty kwotą.
