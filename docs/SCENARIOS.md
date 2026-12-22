# Silnik scenariuszy CORE — projekt (2026-12-22)

**Decyzja właściciela (2026-12-22 10:14):** CORE ma używać
**najtańszych modeli** do wymyślania realnych scenariuszy
przyszłych sytuacji i problemów oraz przygotowywać ich
załatwienie, **zanim** sytuacja stanie się problemem.
Scenariusze rozlicza kalibracja tak, jak rozlicza prognozy.

**Status tego dokumentu:** PROJEKT + pierwszy wsad (bateria
scenariuszy awarii łańcucha czatu po przyroście 0.48.0,
wygenerowana tanimi modelami — §6). Sam silnik (rejestr,
harmonogram generacji, pętla rozliczeń) był **osobnym
przyrostem** — ten dokument mówi uczciwie, co istnieje dziś
(§2), a co jest nowe do zbudowania (§3–§5).

**AKTUALIZACJA 2026-12-22 (przyrost workflow, gałąź
workflow-ogon-scenariusze): silnik ZBUDOWANY** —
`src/scenarios.ts` + migracja 0039: rejestr scenariuszy
z powiązaną prognozą kalibracji (domena 'scenario'),
generator okresowy klasy lekkiej karmiony faktami
(bramka: brak faktów merytorycznych = brak wywołania),
detektor sygnałów na faktach telemetrii, rozliczenie
w kalibracji przez settleModelForecast (Brier → kapitał
generatora), sweep po horyzoncie, wsad S1–S5 jako seed
rejestru, sweep podpięty pod cron */15. Kolejność z §5
zrealizowana w punktach 1–4; punkt 5 (przygotowania
misjami Brain dla wysokiego skutku) zostaje osobnym
przyrostem — przygotowanie jest dziś polem planu przy
scenariuszu, nie misją. Doprecyzowanie właściciela
2026-12-22 13:36 (błędy → realne uczenie) jest wbudowane:
porażki tras przebiegów to prawdziwe tury w model_calls,
scenariusze niesprawdzone i przeoczenia detektora
(detector_missed) wracają jako rozliczalne błędy predykcji.

---

## 1. Zasada kosztowa (twarda)

Generowanie scenariuszy to praca spekulacyjna: większość
scenariuszy nigdy się nie wydarzy. Dlatego:

- Scenariusze generuje wyłącznie **klasa lekka** tras CORE
  (modele light dostawców, podłoga Workers AI, najtańsze
  darmowe trasy z rejestru) — nigdy modele główne ani sędzia.
- Drogie modele wchodzą co najwyżej na etapie **oceny**
  pojedynczego scenariusza o wysokim skutku (i to nie
  automatycznie — patrz §4).
- Generacja ma własny, mały kap puli w strażniku (osobny
  wiersz budżetu, jak kapy per model w `src/free-quota.ts`):
  po wyczerpaniu kapu silnik milknie do następnego okna,
  zamiast konkurować o pulę z prawdziwymi rozmowami.
- Tylko trasy darmowe (zasada właściciela 2026-12-16);
  dane wejściowe scenariuszy to dane syntetyczne i publiczne
  fakty o stanie systemu (health, telemetria pul) — nigdy
  dane klientów ani osób (zapora treningowa kolektywu
  obowiązuje bez zmian).

Ekonomia jest mierzona i raportowana: każdy przebieg
generacji zapisuje model, liczbę tur i tokeny, a raport
okresowy pokazuje koszt generacji na klasie lekkiej wobec
szacunku tego samego wsadu na modelach głównych (pierwszy
pomiar: raport bench 0.48.0,
`~/workspace/axui-audyt-2026-12-22/BENCH-MODELE-2026-12-22.md`).

## 2. Co istnieje już dziś (fundament, nie budujemy od zera)

| Mechanizm | Gdzie | Co daje silnikowi |
|---|---|---|
| Prognoza wyczerpania pul (CF-24) | `src/forecast.ts` (`forecastPoolSkips`) | Pierwszy działający „scenariusz”: przewiduje, że pula wyschnie w ~2 h i przesuwa ruch, zanim to się stanie. Wzorzec: przewidywanie → działanie wyprzedzające → rozliczenie w telemetrii. |
| Kalibracja na błędach prognoz | warstwa kalibracji CORE (wiertło kalibracyjne; prognozy rozliczane trafność/błąd) | Gotowa księga rozliczeń: scenariusz po zweryfikowaniu staje się prognozą z wynikiem — silnik dokłada tylko typ zdarzenia „scenariusz”. |
| Misje Brain (producent → weryfikator → sędzia) | `src/missions.ts`, Brain API | Kanał wykonawczy przygotowań: przygotowanie procedury/materiałów może iść jako misja z werdyktem, nie jako luźny tekst. |
| Failsafe (cache → reguły, watchdog, circuit breakery) | `src/failsafe.ts` | Warstwa, która już dziś „załatwia” część scenariuszy awarii dostawców: drabina domyka turę przy 429/5xx/timeout/pustce, a użytkownik dostaje odpowiedź albo uczciwą degradację. |
| Stany billingowe i degradacje pul | `src/llm-optimizer.ts` (`billingUnavailableProviders`), `src/quota-degradation.ts` | Telemetria, z której scenariusze biorą fakty: który dostawca jest martwy, która pula jest na marginesie. (Democja Mistrala w 0.48.0 to ręcznie wykonany cykl tego silnika: telemetria 402 → werdykt → usunięcie trasy.) |
| Uczenie widoczne w rozmowie (0.46.0) | pas decyzji, podsumowanie uczenia sesji | Powierzchnia, na której właściciel widzi propozycje scenariuszy i ich rozliczenia — bez nowego panelu (zasada: rozmowa, nie ekrany). |

## 3. Co jest nowe do zbudowania (osobny przyrost)

1. **Rejestr scenariuszy** (D1, migracja): scenariusz =
   `{id, utworzony, model_generatora, obszar (core/saldo/halo/
   lens/legal/store/ekosystem), opis sytuacji, sygnały
   wczesnego ostrzegania, prawdopodobieństwo (0–1),
   skutek (0–1), propozycja załatwienia, status
   (propozycja/przyjęty/odrzucony/przygotowany/rozliczony),
   powiązana prognoza kalibracji}`. Status `propozycja` jest
   martwy decyzyjnie jak propozycje pamięci: bez przyjęcia
   (bramka właściciela albo mandat autonomii dla obszarów
   odwracalnych) scenariusz niczego nie zmienia.
2. **Generator okresowy**: przebieg klasy lekkiej (np. raz
   dziennie, mały wsad) karmiony faktami o stanie (health
   rodziny, telemetria pul i degradacji, kalendarz terminów,
   ostatnie incydenty) wymyśla nowe scenariusze i odświeża
   oceny starych. Obszary: awarie dostawców, wyczerpanie pul,
   terminy (ustawowe/umowne — typowane jak w SALDO), konflikty
   danych między aplikacjami, nietypowe żądania użytkowników,
   awarie infrastruktury (deploy, backup, klucze).
3. **Przygotowanie (załatwienie z wyprzedzeniem)**: dla
   przyjętego scenariusza CORE przygotowuje artefakt gotowy
   do użycia: procedurę kroków, gotową odpowiedź dla
   użytkownika, szablon eskalacji, zmianę konfiguracji jako
   propozycję (nie wdrożenie). Przygotowanie idzie misją
   Brain z weryfikatorem, gdy skutek jest wysoki.
4. **Detektor sygnałów**: istniejące mechanizmy (watchdog,
   forecast, telemetria) dopisują trafienia sygnałów do
   scenariuszy; scenariusz, którego sygnały się zapalają,
   podnosi gotowość (artefakt pod ręką) i — tylko gdy trzeba —
   eskaluje do właściciela jednym komunikatem z gotowym
   planem, nie gołym alarmem.
5. **Rozliczenie w kalibracji**: gdy sytuacja wydarzy się
   naprawdę (albo okno scenariusza minie bez zdarzenia),
   scenariusz jest rozliczany jak prognoza: trafność
   (wydarzył się / nie wydarzył się / wydarzył się inaczej),
   a błąd trafia do księgi kalibracji i poprawia następne
   generacje (modele uczą się, które klasy scenariuszy
   przeszacowują). Generator z historią rozliczeń dostaje ją
   jako kontekst wejściowy.

## 4. Twarde granice (bez wyjątków)

- Scenariusz jest **propozycją**. Żaden scenariusz ani jego
  przygotowanie nie wykonuje samo: działań nieodwracalnych,
  wydatków (także „prewencyjnych” zakupów), wysyłek na
  zewnątrz, zmian cen, zmian zabezpieczeń ani obejścia
  bramek właściciela.
- Przygotowanie = plan i materiały. Wykonanie idzie wyłącznie
  istniejącymi mandatami autonomii aplikacji (dla SALDO:
  akcje bezpieczne i odwracalne; reszta za akceptacją) —
  silnik nie tworzy nowego mandatu.
- Eskalacja do właściciela tylko, gdy: skutek wysoki
  i przygotowanie wymaga jego decyzji, albo sygnały scenariusza
  o wysokim skutku właśnie się zapalają. Cisza poza tym
  (złota zasada: mniej kliknięć i powiadomień, nie więcej).
- Scenariusze nie opisują i nie obchodzą mechanizmów
  objętych granicą patentową; wsad generacyjny trzyma się
  faktów operacyjnych.
- Powrót trasy zdemotowanej (Mistral, Gemini, Qwen-czat)
  nie jest scenariuszem do samowykonania — przywrócenie
  wyłącznie decyzją właściciela po dowodach z projektu
  przyrostu, który trasę zdjął.

## 5. Kolejność wdrożenia (propozycja do osobnego przyrostu)

1. Rejestr + przyjęcia w rozmowie (bez generatora): wsad
   ręczny z §6 jako pierwsze rekordy.
2. Rozliczenie w kalibracji (typ zdarzenia + raport).
3. Generator okresowy klasy lekkiej z kapą puli.
4. Detektor sygnałów na istniejącym watchodogu/forecaście.
5. Przygotowania misjami Brain dla scenariuszy o wysokim
   skutku.

## 6. Pierwszy wsad — bateria scenariuszy awarii łańcucha po 0.48.0

Wygenerowana 2026-12-22 tanimi modelami przez żywe API CORE
(szczegóły pomiaru i kosztu: raport bench 0.48.0). Stan
łańcucha po przyroście: groq → nvidia → workers-ai →
openrouter; mistral i gemini usunięte (martwy billing 402 /
zero żywych odpowiedzi).

### 6.1 Jak powstał wsad (dwie próby — druga zadziałała)

Próba 1 (prompt otwarty „wymyśl scenariusze awarii”):
oba zapytane modele ODMÓWIŁY wymyślania scenariuszy bez
faktów („Nie mam danych… Nie mogę ich wymyślić”) — zachowanie
zgodne z zasadą CORE „nie wymyślaj danych”, ale bezużyteczne
jako wsad. Próba 2 (prompt uziemiony: te same modele dostały
pięć FAKTÓW z pomiaru bench tego samego dnia i miały je tylko
ułożyć w scenariusze z propozycjami przygotowania) —
wygenerowała pięć scenariuszy poniżej. Wniosek projektowy
dla silnika: generator scenariuszy MUSI dostawać fakty
(telemetria, kalendarz, stan pul), nigdy pustą kartkę;
scenariusz bez uziemienia w faktach nie wchodzi do rejestru.

Fakty wejściowe próby 2 (pomiar 2026-12-22, żywe API CORE
0.46.0): (1) Mistral 402 przy koncie 0 € — usunięty;
(2) podłoga Workers AI @cf/qwen/qwen3.8-27b: puste
odpowiedzi (empty_response) w 2 z 5 tur, potem cooldown
optymalizatora; (3) OpenRouter z-ai/glm-5.3:free: HTTP 429
w 5 z 5 tur pomiaru; (4) NVIDIA w łańcuchu druga, ale bez
klucza na Workerze (unconfigured); (5) Groq gpt-oss-120b:
5/5 tur obsłużonych, jedna odmowa odpowiedzi na proste
pytanie faktograficzne.

### 6.2 Scenariusze wygenerowane (z korektą sędziego)

Korekta sędziego = konfrontacja z rzeczywistym zachowaniem
drabiny (kod + testy suity po 0.48.0). Tam, gdzie opis modelu
mija się z kodem, obowiązuje korekta.

**S1 „Brak klucza NVIDIA”.** Wyzwalacz: tura dociera do
drugiego szczebla łańcucha. Prawdopodobieństwo: wysokie
(stan trwały do wklejenia klucza). Skutek wg modelu:
„użytkownik widzi błąd Authentication required”.
KOREKTA: użytkownik nie widzi nic — drabina pomija
unconfigured bez wywołania i bez śladu w odpowiedzi; koszt
to wyłącznie utrata najmocniejszego szczebla. Przygotowanie
(model, trafne): klucz w sesji paczki 0 właściciela; do tego
czasu scenariusz rozlicza się jako „trwa”.

**S2 „Pusta odpowiedź Workers AI”.** Wyzwalacz: tura, w
której podłoga dostaje głos po NVIDIA. Prawdopodobieństwo:
średnie (zmierzone 2/5 = 40%). Skutek: niski–średni.
KOREKTA: pustka nie dociera do użytkownika — drabina
traktuje empty_response jako porażkę próby i idzie dalej
w tej samej turze (test light-class-fixes po 0.48.0);
po serii porażek optymalizator włącza trasie cooldown
(zmierzone na żywo) i pomija ją do końca cooldownu.
Przygotowanie (model, częściowo trafne): nie „krótszy
cooldown”, tylko kandydat na podmianę podłogi z katalogu
Workers AI oceniony benchem zadań lekkich — decyzja
właściciela po pomiarze kandydatów (raport bench 0.48.0:
rekomendacja warunkowa, brak jednoznacznego zwycięzcy
w tym przyroście).

**S3 „OpenRouter 429”.** Wyzwalacz: tura dociera do
ostatniego szczebla przy wyczerpanym wspólnym limicie
darmowego endpointu. Prawdopodobieństwo: wysokie
(zmierzone 5/5 w oknie bench). Skutek wg modelu: wysoki
(„cały łańcuch zawodzi”). KOREKTA: skutek jest wysoki
tylko w kaskadzie (gdy wcześniejsze szczeble też padły);
sam 429 ostatniego szczebla przy zdrowym Groq nie dotyka
użytkownika, bo tury kończą się wcześniej. Przygotowanie:
NIE podmiana dostawcy (model proponował wymianę OpenRoutera
— odrzucone: to reguła właściciela, że OpenRouter jest
ostatni i darmowy), tylko: monitoring limitu :free
i scenariusz kaskady S5 jako osobny rekord kalibracji.

**S4 „Groq odmawia faktu”.** Wyzwalacz: proste pytanie
faktograficzne; model odpowiada „Nie mam tej informacji”
mimo że odpowiedź jest powszechna (zmierzone: stolica
Australii). Prawdopodobieństwo: niskie (1/5). Skutek: niski.
KOREKTA: drabina NIE ponawia tur na innym dostawcy po
udanej (niepustej) odpowiedzi — odmowa faktu przechodzi do
użytkownika jak odpowiedź. To jest luka wykryta przez ten
wsad: kandydat do osobnego przyrostu (detektor odmowy bez
podstaw przy pytaniach faktograficznych + ponowienie na
kolejnym szczeblu), NIE naprawiana w 0.48.0.

**S5 „Kaskadowy spadek wydajności”.** Wyzwalacz: złożenie
S1+S2+S3 w jednym oknie (NVIDIA bez klucza, podłoga pusta,
OpenRouter 429) przy jednoczesnej awarii Groq.
Prawdopodobieństwo wg modelu: średnie–wysokie. Zachowanie
rzeczywiste (test quota-degradation po 0.48.0): drabina
próbuje czterech dostawców, po czym tura ląduje na
szczeblu reguł/cache z flagą quota_degraded — użytkownik
dostaje odpowiedź regułową i nazwany komunikat degradacji,
nie błąd; koszt płatny = 0. Przygotowanie: ten scenariusz
jest pierwszym kandydatem do rozliczeń kalibracji silnika
(zdarzenie = dzień, w którym wszystkie cztery trasy padły
w jednej turze).

Do tego wsadu dokłada się wnioski z testów scenariuszowych
suity (quota-degradation, worker, light-class-fixes po
zmianie łańcucha): zachowanie drabiny przy 429/5xx/timeout/
pustce/unconfigured każdego z czterech dostawców jest
rozliczone w raporcie bench, sekcja „Bateria scenariuszy”.
