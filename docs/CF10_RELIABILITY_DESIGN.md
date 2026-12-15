# CF-10 „WARSTWA NIEZAWODNOŚCI” — maksimum osiągalnej niezawodności dla edycji Cloudflare CORE (dawniej RADAR)

> **Rebranding 2026-12-15:** produkt nazywa się obecnie **CORE** (decyzja właściciela). Dokument powstał pod nazwą RADAR — wystąpienia „RADAR" w treści historycznej (etapy, commity, migracje) pozostają jako zapis historii.


**Status: projekt wykonawczy, bez kodu.** CF-10 jest warstwą poprzeczną po CF-7 (piramida agentów, migracja `0008_pyramid.sql` — zbudowana), CF-8 „MÓZG” (projekt: migracje `0009_egress_apps.sql`, `0010_brain_tasks_memory.sql`, `0011_people.sql`) i CF-9 DREAMS (nocny cykl + Mission Control, projekt). Niniejszy dokument projektuje funkcje niezawodności jako jeden system: dla każdej funkcji podaje mechanizm, dowód istnienia w RADAR/SALDO (ścieżka), lukę, sposób wbudowania w edycję CF przy limitach Free oraz test dowodowy.

Dyrektywa właściciela (2026-12-15): „dodaj funkcje, jakie są dostępne, żeby stworzyć bezbłędne ASI”.

---

## 0. Uczciwa podstawa: „bezbłędny” nie jest osiągalny — i co w zamian gwarantuje ta warstwa

### 0.1. Dlaczego żaden system tego typu nie będzie bezbłędny

1. **Modele są probabilistyczne.** Model językowy generuje najbardziej prawdopodobną kontynuację, nie prawdę. Ten sam model, to samo wejście i różne próbkowanie potrafią dać różne odpowiedzi; większy model myli się rzadziej, ale nie zerowo — i myli się płynnie, bez sygnału ostrzegawczego w samej odpowiedzi. Żadna konfiguracja promptów, temperatur ani dostawców nie zamienia generatora probabilistycznego w dowód poprawności.
2. **Źródła zewnętrzne bywają błędne, nieaktualne albo sprzeczne.** Rejestr może zawierać literówkę, strona może zostać podmieniona, dwa oficjalne źródła mogą się różnić (edycja CF ma to udokumentowane na żywo, np. niespójności EUR-Lex w CF-5). System, który „ufa źródłom”, dziedziczy ich błędy; system, który im nie ufa, musi umieć powiedzieć „nie wiem”.
3. **Specyfikacje są niekompletne.** Zadanie od człowieka lub aplikacji prawie nigdy nie definiuje wszystkich przypadków brzegowych. System może wykonać dokładnie to, o co poproszono, i nadal nie to, o co chodziło — to błąd specyfikacji, niewykrywalny żadnym testem zgodności z tą samą specyfikacją.
4. **Świat się zmienia po wykonaniu.** Wynik poprawny w chwili pobrania może być błędny godzinę później. Poprawność jest własnością chwili i dowodu, nie wyniku na zawsze.

Wniosek projektowy: **celem CF-10 nie jest zero błędów. Celem jest zero błędów ukrytych, powtarzalnych i o nieodwracalnych skutkach.** Dokumentacja, UI ani odpowiedzi API edycji CF nie mogą nazywać systemu „bezbłędnym” ani „ASI” jako właściwości technicznej — spójnie z §4 projektu CF-8.

### 0.2. Cztery gwarancje, które warstwa faktycznie daje

| Gwarancja | Definicja operacyjna (mierzalna) | Główne mechanizmy |
|---|---|---|
| **Wykrywalność** | Każdy wynik ma provenance, pewność i status weryfikacji; każdy błąd wykryty po fakcie trafia do rejestru z przyczyną. Metryka: odsetek wyników z kompletnym śladem; czas od błędu do wykrycia. | walidatory (§2), claimy z cytowaniami (§2, §6), scorecardy i kalibracja (§3), samokontrola nocna (§8), rejestr incydentów (§10) |
| **Powstrzymywalność** | Błąd wykryty przed skutkiem nie powoduje skutku: krok jest wstrzymywany, eskalowany albo kończy się `abstain`, zanim wykona cokolwiek zewnętrznego. Metryka: odsetek błędów zatrzymanych przed wykonaniem vs po fakcie. | konsensus i abstain (§1, §3), bramki nieodwracalności (§7), budżety błędów obniżające autonomię (§9) |
| **Niepowtarzalność** | Ten sam błąd nie przechodzi drugi raz tą samą drogą: każda porażka staje się przypadkiem regresyjnym, a trzecia próba tej samej strategii jest blokowana. Metryka: odsetek fingerprintów błędów z ≥2 wystąpieniami po wdrożeniu przypadku regresyjnego. | Failure Memory + anty-powtórka (CF-7, istnieje), testy regresyjne z błędów (§4), rejestr incydentów z regułą zapobiegawczą (§10) |
| **Odwracalność** | Każda zmiana strategii, modelu i konfiguracji jest wersjonowana i wycofywalna jednym krokiem; akcje nieodwracalne nie istnieją bez człowieka. Metryka: odsetek zmian z udanym testem rollbacku; liczba akcji nieodwracalnych wykonanych bez approval (= 0). | shadow/kanarek/rollback (§5), token wykonania i approval (§7), wersje strategii (CF-7, istnieje) |

Każda funkcja poniżej jest przypisana do co najmniej jednej gwarancji. Funkcja, która nie wzmacnia żadnej, nie wchodzi do CF-10.

---

## 1. Potrójna niezależna produkcja i konsensus

**Gwarancje: powstrzymywalność, wykrywalność.**

### 1.1. Mechanizm

Dla kroków oznaczonych w kontrakcie agenta jako `consensus: required` albo `consensus: risk-based`:

1. Ten sam zamrożony pakiet wejściowy (ten sam hash co przy tokenie wykonania CF-7) trafia do **2–3 niezależnych producentów**: różnych modeli tej samej warstwy albo różnych warstw w trybie równoległym — nigdy dwa razy do tego samego modelu z tą samą temperaturą (to nie jest niezależność, tylko próbkowanie).
2. Wyniki są **normalizowane do porównywalnej formy** przed porównaniem: claimy/findings z dedupeKey (CF-7), liczby po przeliczeniu deterministycznym (§2), decyzje z zamkniętego zbioru. Porównujemy ustrukturyzowane ustalenia, nie prozę — proza dwóch modeli zawsze „się różni” i zawsze „brzmi podobnie” naraz.
3. Reguły rozstrzygania:
   - **pełna zgodność ustaleń krytycznych** → akceptacja, wynik oznaczony `consensus: unanimous`;
   - **zgodność większości przy rozjeździe niekrytycznym** → akceptacja z flagą `consensus: majority` i zapisem głosu mniejszości w findingach (głos mniejszości nie znika — to jest materiał do kalibracji §3);
   - **rozjazd na ustaleniu krytycznym** → eskalacja do weryfikatora wyższej warstwy (reguła producent ≠ weryfikator z piramidy monolitu) albo, gdy wyższej warstwy nie ma / weryfikator też się rozjeżdża, **`abstain`** i kolejka dla człowieka. Nigdy: losowanie, uśrednianie ani „pierwszy wynik wygrywa”.
4. Wynik konsensusu zapisuje wszystkie głosy (model, warstwa, hash wyniku, koszt Neuronów) — konsensus bez zapisu głosów jest niewidoczny i nieaudytowalny, więc nie istnieje.

### 1.2. Kiedy konsensus NIE daje bezpieczeństwa (fałszywe poczucie)

Dokumentacja i kod muszą nazywać te przypadki, bo konsensus stosowany wszędzie jest gorszy niż brak konsensusu — mnoży koszt i pewność siebie jednocześnie:

- **Wspólne dane wejściowe**: wszyscy producenci czytają ten sam błędny snapshot źródła → zgodny, błędny wynik. Konsensus mierzy zgodność modeli, nie prawdziwość świata. Na błędy źródeł działa tylko §6 (redundancja źródeł), nie §1.
- **Korelacja błędów modeli**: modele tej samej rodziny (w edycji CF tor Workers AI to w praktyce warianty tej samej rodziny Llama — `apps/cloudflare/src/models.ts: WORKERS_AI_MODELS`) dzielą dane treningowe i słabości. Trzy głosy jednej rodziny to mniej niż trzy niezależne głosy; projekt przyjmuje dla nich **obniżoną wagę konsensusu**: zgodność w obrębie jednej rodziny nie może sama podnieść wyniku do statusu `verified` dla ustaleń krytycznych — wymagany jest dodatkowo walidator deterministyczny (§2) albo drugie źródło (§6).
- **Zadania otwarte** (streszczenia, syntezy): brak jednej poprawnej odpowiedzi; konsensus wymusza wtedy przeciętność i karze poprawną odpowiedź mniejszości. Dla zadań otwartych stosujemy nie konsensus, tylko weryfikację claimów (§2) i kalibrację (§3).
- **Błąd specyfikacji**: wszyscy producenci realizują to samo błędne zrozumienie zadania. Konsensus jest ślepy na ten przypadek z definicji (§0.1 pkt 3).

Reguła włączania: konsensus ma sens dla kroków o **zamkniętej przestrzeni wyników** (klasyfikacja, ekstrakcja pól, decyzja tak/nie, liczba po przeliczeniu, wybór z listy), o **wysokim koszcie błędu** i przy **co najmniej dwóch różnych rodzinach modeli albo modelu + walidatorze deterministycznym jako jednym z „głosów”**. W edycji CF trzecim głosem domyślnie jest walidator deterministyczny — jest darmowy (0 Neuronów) i faktycznie niezależny poznawczo od modeli.

### 1.3. Stan istniejący (dowody)

- Zasada producent ≠ weryfikator i eskalacja warstwy: monolit `packages/agents/src/pyramid.ts` (`isVerificationCandidate`, `escalateTier`); edycja CF: `apps/cloudflare/src/agents.ts` (`escalateTier`, `TIER_RANK`) i `apps/cloudflare/src/missions.ts` — krok VERIFY z modułem deterministycznym jako weryfikatorem dla tieru coordinator (komentarz i kod przy `deterministic_verify`, ok. linii 761–795) oraz zapis `method: 'deterministic'` dla sufitu piramidy (ok. linii 696–700).
- Findings z dedupeKey jako porównywalna forma wyników: `apps/cloudflare/src/findings.ts` (`recordFinding`, `synthesizeCeo`).
- Budżety Neuronów per warstwa z rezerwacją: `apps/cloudflare/src/models.ts` (`TIER_SHARES` worker 0,50 / supervisor 0,30 / coordinator 0,15 / rezerwa 0,05; `runModelStep`).

### 1.4. Czego brakuje

- Brak równoległej produkcji: dziś jeden producent + jeden weryfikator sekwencyjnie. Nie ma głosowania, zapisu głosów ani reguły większości/rozjazdu.
- Brak klasyfikacji kroków pod konsensus w kontrakcie agenta (pole `consensus`).
- Brak odrębnego statusu `abstain` na poziomie wyniku kroku (jest `blocked`, który znaczy co innego — brak budżetu/zasobu, nie „nie potrafię rozstrzygnąć”).

### 1.5. Wbudowanie w CF i koszt (policzony, nie zgadnięty)

Koszt z tabeli cen w kodzie (`models.ts`: Neurony/1M tokenów — worker 4 119 in / 34 868 out; supervisor 13 778 / 26 128; coordinator 25 608 / 75 147). Dla typowego kroku (1 500 tokenów wejścia, 400 wyjścia):

| Wariant | Arytmetyka | Koszt |
|---|---|---|
| 1 produkcja (worker) | 1500·4119/1e6 + 400·34868/1e6 | ≈ 20 N |
| 1 produkcja (supervisor) | 1500·13778/1e6 + 400·26128/1e6 | ≈ 31 N |
| Konsensus 3× worker + weryfikator supervisor | 3·20 + 31 | ≈ 91 N (**≈ 4,5× kosztu pojedynczej produkcji**) |
| Konsensus 2× worker + walidator deterministyczny | 2·20 + 0 | ≈ 40 N (2×) |

Pula to 10 000 N/dzień na konto, z czego warstwa worker ma 50% = 5 000 N. Wnioski projektowe:

- Konsensus 3-głosowy **nie może być domyślny**: przy 91 N spala budżet warstwy worker po ~55 krokach konsensusowych dziennie. Domyślny jest wariant 2 produkcje + walidator deterministyczny (40 N).
- Konsensus pełny tylko dla kroków z kontraktem `consensus: required` i severity krytycznej, z twardym dziennym limitem liczby kroków konsensusowych per organizacja (licznik w migracji 0013, §11) — po wyczerpaniu krok spada do wariantu 2-głosowego z flagą, nie do pojedynczej produkcji po cichu.
- Kroki Workflows: konsensus to nadal **jeden krok Workflow** (produkcje równoległe wewnątrz kroku jako subrequesty; limit 50 subrequestów/invocation nie jest zagrożony przy 3 wywołaniach), więc nie mnoży budżetu 3 000 kroków — mnoży tylko Neurony. To świadoma decyzja: kroki są tańsze w puli niż Neurony.

### 1.6. Test dowodowy (Miniflare, fałszywy adapter modeli jak CF-7)

- Fałszywy adapter zwraca dla tego samego wejścia dwa zgodne i jeden rozjeżdżający wynik niekrytyczny → krok `done`, `consensus: majority`, głos mniejszości obecny w findingach.
- Rozjazd na ustaleniu krytycznym → eskalacja do wyższej warstwy; gdy fałszywy weryfikator też się rozjeżdża → krok kończy się `abstain`, misja czeka na człowieka, zero wykonań zewnętrznych po drodze.
- Trzej producenci z tej samej rodziny modeli + brak walidatora → wynik krytyczny **nie** dostaje statusu `verified` (test reguły obniżonej wagi).
- Przekroczenie dziennego limitu konsensusów → degradacja do wariantu 2-głosowego z flagą w audycie, nie cicha pojedyncza produkcja.

---

## 2. Walidatory deterministyczne przed i po modelu

**Gwarancje: wykrywalność, powstrzymywalność.**

### 2.1. Mechanizm

Każdy krok modelowy przechodzi przez trzy deterministyczne bramki, realizowane kodem, nie modelem:

- **Przed modelem (pre-walidacja wejścia)**: schemat wejścia kontraktu agenta (CF-7 ma walidator kontraktów — suma pól RADAR+SALDO), kompletność wymaganych evidence, limity rozmiaru, klasyfikacja danych (polityka modeli CF-7) i sprawdzenie, czy zadanie w ogóle wymaga modelu — kroki, które da się wykonać regułą, nie wołają modelu (najtańszy błąd to ten, którego nie ma okazji popełnić).
- **Po modelu (post-walidacja wyjścia)**: schemat wyjścia (typy, zakresy, zamknięte zbiory), reguły domenowe kroku, **niezależne przeliczenie** każdej liczby pojawiającej się w wyniku z danych wejściowych (wzorzec RED TEAM, §2.2), kontrola claimów wobec cytowań (§2.3), detekcja sprzeczności z istniejącymi findings/pamięcią.
- **Werdykt walidatora jest częścią wyniku**: `validator: pass|warn|block` z listą typowanych kontroli (wzorzec GUARDIAN SALDO) — `warn` dokłada flagę i obniża pewność (§3), `block` odrzuca wynik przed jakimkolwiek użyciem. Model nie może nadpisać werdyktu; odrzuczony wynik trafia do Failure Memory z klasą `validator_block`.

### 2.2. Stan istniejący (dowody)

- **RED TEAM SALDO** — osobny moduł niezależnych przeliczeń odrębnym kodem: `~/workspace/saldo/src/domain/redteam.ts` (`independentSumMinor`, `verifyForecast`, `verifyTaxCalculation`, `verifyPayrollTotals`, `verifyPaymentPackage`, `verifyStatementBalance`, `verifyAnnualSummary`) oraz `redTeamVerifyCalculation`/`redTeamVerifyDeadline` w `~/workspace/saldo/src/domain/brain.ts` (sumowanie BigInt w odwrotnej kolejności — celowo inna ścieżka obliczeń niż producent).
- **GUARDIAN SALDO**: `guardianGate()` i `guardianCheck()` w `~/workspace/saldo/src/domain/autonomy.ts` — werdykt pass/warn/block z typowanymi kontrolami o severity.
- **Edycja CF**: `apps/cloudflare/src/guardian.ts` — `guardianCheckDraft()` nad zamrożonym pakietem draftu, `packageHash()`; `apps/cloudflare/src/missions.ts` — deterministyczny moduł VERIFY (przeliczenia claimów wobec outputów kroków, obecność cytowań) jako weryfikator dla tieru coordinator.
- **Monolit RADAR**: raport bez claimów z cytowaniami nie może być `complete` (`packages/agents/src/engine.ts`: `collectClaims`, `buildReport`; reguła Etapu 5).

### 2.3. Luka i rozszerzenie: kontrola claimów na WSZYSTKIE wyjścia mózgu

Dziś reguła „claim musi mieć cytowanie” wiąże raporty misji. CF-10 rozszerza ją na **każde wyjście, które opuszcza silnik**: wynik Brain API (CF-8), odpowiedź `decide`, finding prezentowany aplikacji, alert. Reguły:

1. Każdy claim w wyjściu ma `evidence[]` z co najmniej jednym cytowaniem (źródło, fragment, czas pobrania) albo jawny status `unverified` z obniżoną pewnością i zakazem prezentowania jako fakt.
2. Cytowanie jest **sprawdzane, nie tylko obecne**: walidator weryfikuje, że cytowany fragment faktycznie występuje w pobranej treści źródła (porównanie na znormalizowanym tekście snapshotu) — cytowanie „z pamięci modelu” bez pokrycia w snapshocie to `validator_block`, klasa `citation_not_found`. To jest najczęstszy realny błąd modeli (wiarygodnie brzmiące, nieistniejące oparcie) i jedyny, który da się łapać deterministycznie w 100% przypadków wystąpienia.
3. Liczby w claimach są przeliczane z evidence; niezgodność powyżej tolerancji kroku = `block`.

### 2.4. Wbudowanie w CF

Walidatory żyją w warstwie 0 (kod deterministyczny, jak SECURITY gate i GUARDIAN w projekcie CF-7 §4.2) — nie kosztują Neuronów ani kroków ponad krok, w którym już jesteśmy. Przeliczenia i kontrola cytowań operują na snapshotach w D1 (odczyt jest tani względem puli 5M odczytów/dzień). Limit: snapshot ma cap 200 000 znaków (CF-5) — walidator pracuje na tym samym capie i nazywa `evidence_truncated` zamiast zgadywać poza nim.

### 2.5. Test dowodowy

- Fałszywy adapter zwraca claim z cytowaniem nieobecnym w snapshocie fixture → `validator_block`, finding nie powstaje, Failure Memory dostaje wpis `citation_not_found`.
- Wynik z liczbą różną od przeliczenia z evidence → `block`; z liczbą zgodną, ale bez cytowania → wynik dopuszczony wyłącznie jako `unverified` z obniżoną pewnością (test statusu).
- Wyjście Brain API (fixture zadania CF-8) z claimem bez evidence → odpowiedź nie może mieć statusu `verified` (test kontraktu odpowiedzi).

---

## 3. Kalibracja pewności i wstrzymywanie się (abstain)

**Gwarancje: powstrzymywalność, wykrywalność.**

### 3.1. Mechanizm

- **Pewność jest obowiązkowym polem wyniku**, ale jej źródło jest jawne: pewność deklarowana przez model jest tylko jedną ze składowych. Pewność systemowa liczona jest regułą z sygnałów deterministycznych: werdykt walidatora (§2), zgodność konsensusu (§1), liczba niezależnych źródeł (§6), świeżość danych, historyczna trafność agenta dla tego typu zadania (scorecard). Model nie może sam podnieść pewności systemowej powyżej sufitu wynikającego z sygnałów.
- **Progi per typ zadania** (tabela polityk w D1, wersjonowana): np. ekstrakcja pola z dokumentu — próg 0,90; klasyfikacja — 0,80; synteza otwarta — brak progu akceptacji automatycznej, zawsze status `unverified` albo przegląd. Poniżej progu wynik to **`abstain`**: pełnoprawny, terminalny wynik kroku z kodem przyczyny (`low_confidence`, `conflicting_sources`, `insufficient_data`, `validator_warn`), który: nie wykonuje działań, nie tworzy faktów w pamięci osób (CF-8 §2.3 — kandydatury mają osobny, słabszy tor), trafia do kolejki człowieka/aplikacji jako pytanie, nie jako porażka.
- **Kalibracja jest mierzona, nie zakładana**: każde rozstrzygnięte zadanie (przez feedback CF-8, weryfikację lub człowieka) zapisuje parę (pewność systemowa, wynik trafny/nietrafny) do kubełków kalibracyjnych (0,5–0,6, 0,6–0,7, …). Scorecard kalibracji pokazuje per typ zadania i agenta: deklarowane 80% ma odpowiadać ~80% trafień; rozjazd powyżej 10 pp przy próbce ≥30 to **dryf kalibracji** — sygnał do §8 i §9, a sufit pewności danego agenta jest automatycznie obniżany do zaobserwowanej trafności do czasu rekalibracji. Poniżej próbki minimalnej obowiązuje reguła z CF-7: `insufficient_data`, nie liczba.

### 3.2. Stan istniejący (dowody)

- Provenance pewności w monolicie: claim z ≥2 niezależnych źródeł 0,9 / pojedyncze źródło 0,7 / sprzeczność 0,2 (reguła Etapu 5; `packages/agents` i dokumentacja audytu monolitu).
- Scorecardy z dryfem i jawnym `smallSample`: SALDO `~/workspace/saldo/src/domain/learning.ts` (dryf ≥20 pp przy próbkach ≥3); edycja CF: `apps/cloudflare/src/learning.ts` — `computeScorecards()`, `METRIC_MIN_SAMPLE = 5`, koszt błędu w scorecardzie (`errorCostCritical()` — ulepszenie CF-7 względem obu oryginałów).
- Statusy uczciwego braku: `insufficient_data` (CF-7), `blocked/no_provider`, `unconfigured` — kultura nazywania braku zamiast wyniku istnieje; brakuje jej tylko jako wyniku zadania.

### 3.3. Czego brakuje

- Brak typu wyniku `abstain` w maszynie stanów kroków CF (jest w `brain_decisions` projektu CF-8 jako `abstained` dla decyzji — CF-10 ujednolica semantykę na kroki misji i wyniki Brain).
- Brak kubełków kalibracyjnych i sufitu pewności z obserwowanej trafności — scorecardy mierzą trafność, ale nie karmią nią z powrotem pewności bieżących wyników.
- Brak tabeli progów per typ zadania (dziś progi są rozsiane w regułach kroków).

### 3.4. Wbudowanie w CF

Kubełki kalibracyjne to agregaty w D1 aktualizowane przy rozstrzygnięciu zadania (1 zapis na rozstrzygnięcie — pomijalne wobec puli 100k/dzień). Sufit pewności jest liczony przy zapisie findingu, bez dodatkowych wywołań modeli. `abstain` nie konsumuje retry ani budżetu anty-powtórki — to nie jest porażka; ale seria abstainów tego samego agenta jest sygnałem jakościowym w §8.

### 3.5. Test dowodowy

- Krok z fałszywą pewnością modelu 0,99 przy werdykcie walidatora `warn` i jednym źródle → pewność systemowa nie przekracza sufitu reguły; poniżej progu typu zadania → `abstain` z kodem, zero findingów-faktów.
- 40 syntetycznych rozstrzygnięć o pewności 0,8 z trafnością 50% → dryf kalibracji wykryty, sufit agenta obniżony do 0,5, zdarzenie w raporcie §8.
- `abstain` nie tworzy wpisu Failure Memory jako porażka i nie blokuje anty-powtórki (test rozdzielenia semantyk).

---

## 4. Testy regresyjne z każdego błędu + testy własnościowe

**Gwarancja: niepowtarzalność.**

### 4.1. Mechanizm — regresja z błędu

1. Każde failure z Failure Memory, które zostało **rozstrzygnięte** (przyczyna znana, naprawa lub reguła zapobiegawcza ustalona), generuje **przypadek regresyjny jako dane**: zamrożone wejście kroku (po sanityzacji, jak kontekst Failure Memory), oczekiwany wynik albo oczekiwana blokada, fingerprint błędu, którego dotyczy.
2. Przypadek trafia do zestawu regresyjnego organizacji i jest wykonywany: przy każdej propozycji nauki (bramka CF-7d — propozycja nie przechodzi bez przejścia **wszystkich** przypadków), przy każdej zmianie strategii/modelu (§5) oraz w nocnym cyklu (§8, rotacyjnie, w granicach budżetu kroków).
3. Przypadek, który zaczyna failować po zmianie, blokuje zmianę (rollback §5) i otwiera incydent (§10) — regresja zestawu jest zdarzeniem, nie cichym logiem.
4. Przypadki nie są usuwane przy zmianie strategii; usunięcie wymaga decyzji człowieka z powodem (audyt). Zestaw rośnie monotonicznie — to jest cena niepowtarzalności, rozliczona w §11 (zapisy D1 są zerowe w stanie spoczynku; koszt to wykonania).

### 4.2. Testy własnościowe (property-based) — projekt harnessu

Dla funkcji krytycznych testy przykładowe nie wystarczają; CF-10 projektuje harness własnościowy (generator + minimalizacja kontrprzykładu, uruchamiany w CI Miniflare/Node, nie w produkcji):

| Funkcja | Własności, które muszą zachodzić dla każdego wejścia |
|---|---|
| Kanonizacja JSON (hash-chain, pakiety PCAFE) | determinizm (ta sama wartość → ten sam hash), odporność na permutację kluczy, brak kolizji trywialnych (różne wartości → różne hashe poza kolizjami kryptograficznymi) |
| Diff snapshotów (watch) | `diff(a,a) = ∅`; symetria obecności (dodanie w `diff(a,b)` = usunięcie w `diff(b,a)`); diff nie zgłasza zmiany przy samej zmianie kolejności pól kanonicznych |
| Budżety (kroki, Neurony, kolejka, GitHub) | suma rezerwacji nigdy nie przekracza limitu; rozliczenie zwraca dokładnie zarezerwowane minus zużyte; równoległe rezerwacje nie przekraczają puli (test współbieżny jak audyt CF dla hash-chaina) |
| Dedupe findingów/alertów | idempotencja (dwukrotne przetworzenie tego samego zdarzenia = jeden rekord); różne dedupeKey = brak kolizji |
| Sanityzacja kontekstu Failure Memory | żaden sekret z wzorców testowych (e-mail, IBAN, token, klucz) nie występuje w wyniku; wynik jest poprawnym JSON o ograniczonej głębokości |
| Egress (CF-8) | dla dowolnego wygenerowanego URL-a: albo host z rejestru i metoda dozwolona, albo odmowa — nigdy połączenie poza rejestrem |

Kontrprzykład znaleziony przez harness staje się automatycznie przypadkiem regresyjnym (§4.1) — własnościowe i regresyjne to jeden obieg, nie dwa narzędzia.

### 4.3. Stan istniejący (dowody)

- Przypadki regresyjne jako dane: monolit, migracja 0005 i `packages/agents/src/engine.ts` (wykonywalne scenariusze z błędów, nie generowany kod); cykl propozycji CF-7d wymaga shadow+backtestu na tych przypadkach (`apps/cloudflare/src/learning.ts`: `runProposalBacktest()`, `transitionProposal()`, `PROPOSAL_EVIDENCE_THRESHOLD = 3`).
- Sanityzacja i fingerprint: `apps/cloudflare/src/learning.ts` (`sanitizeContext()`, `failureFingerprint()`, `modelFailureFingerprint()`).
- Backtest propozycji na historycznych ustaleniach: SALDO `~/workspace/saldo/src/domain/learning.ts` (`backtestTuning`, `shadowCompareCategoryRule`).

### 4.4. Czego brakuje

- W CF przypadki regresyjne nie mają jeszcze własnej tabeli ani bramki „wszystkie muszą przejść” jako twardego warunku przejścia stanu propozycji (CF-7d ma backtest jako etap; CF-10 czyni z niego warunek konieczny z listą wyników per przypadek).
- Brak harnessu własnościowego — testy CF są przykładowe (60→71 scenariuszy Miniflare), co przy funkcjach typu kanonizacja/diff zostawia klasy błędów niewidoczne.
- Brak automatycznego generowania przypadku z rozstrzygniętego failure (dziś to krok ręczny/projektowy).

### 4.5. Test dowodowy

- Rozstrzygnięte failure z fixture generuje przypadek; propozycja nauki, przy której przypadek failuje, nie przechodzi bramki (przejście stanu odrzucone z listą failujących przypadków).
- Harness własnościowy z wstrzykniętą celową mutacją kanonizacji (np. brak sortowania kluczy) znajduje kontrprzykład i zapisuje go jako przypadek regresyjny.
- Zestaw regresyjny wykonany dwukrotnie daje identyczne wyniki (determinizm zestawu).

---

## 5. Tryb cienia (shadow) i kanarkowy, automatyczny rollback

**Gwarancja: odwracalność.**

### 5.1. Mechanizm

Każda zmiana strategii, kontraktu agenta, progu (§3) albo mapowania modelu na warstwę przechodzi trzy fazy, zamiast wejść w życie od razu:

1. **Shadow**: nowa wersja wykonuje te same kroki równolegle na tych samych wejściach, ale jej wyniki **nie mają skutków** (nie tworzą faktów, nie wysyłają, nie zmieniają pamięci) — są zapisywane jako findings ze statusem `shadow` i porównywane z wersją produkcyjną (zgodność ustaleń, rozjazdy, koszt). Minimum: określona liczba porównań albo okres (reguła z §3: próbka < minimalnej = `insufficient_data`, faza się nie kończy „na czuja”).
2. **Kanarek**: nowa wersja obsługuje ograniczony udział ruchu (projekt: 10% misji organizacji albo pierwsze N misji/dzień — w CF udział procentowy realizują flagi w D1 i deterministyczny hash `mission_id` mod 100, bez losowości trudnej do audytu). Metryki kanarka (trafność po weryfikacji, odsetek abstain, validator_block, koszt Neuronów/krok) porównywane z wersją produkcyjną na tym samym oknie.
3. **Promocja albo rollback**: przekroczenie progu regresji (projekt: spadek trafności ≥10 pp przy próbce ≥20, wzrost validator_block ≥2×, albo jakikolwiek błąd krytyczny przypisany nowej wersji) → **automatyczny rollback**: flaga ruchu wraca na poprzednią wersję, zdarzenie do audytu i incydent (§10). Promocja po czystym kanarku nadal wymaga approval człowieka dla zmian dotykających progów bezpieczeństwa i budżetów (zakresy zakazane z cyklu uczenia obu systemów).

### 5.2. Stan istniejący (dowody)

- Shadow + backtest propozycji strojenia: SALDO `~/workspace/saldo/src/domain/learning.ts`; cykl PROPOSE→REVIEW→TEST→APPROVE→DEPLOY→MONITOR→ROLLBACK z maszyną przejść i zakresami zakazanymi: SALDO `~/workspace/saldo/src/domain/memory.ts` (`PROPOSAL_STAGES`, `FORBIDDEN_LEARNING_SCOPES`).
- Edycja CF: `strategy_versions` i cykl propozycji z backtestem — `apps/cloudflare/src/learning.ts` (`transitionProposal()`, `getActiveStrategy()`, `sweepStaleStrategies()` — zapominanie po 90 dniach, `STRATEGY_STALE_DAYS`), migracja `0008_pyramid.sql` (tabele `learning_proposals`, `strategy_versions`).
- Rollback w monolicie: strategie wersjonowane z powrotem statusu do poprzedniej wersji (projekt CF-7 §4.5).

### 5.3. Czego brakuje

- Brak fazy shadow na żywym ruchu (jest backtest na historii — historia nie zawiera nowych typów zadań) i brak kanarka z metrykami porównawczymi.
- Brak automatycznego rollbacku po regresji metryk: dziś rollback jest możliwy, ale ręczny.
- Brak zakazu promocji przy próbce poniżej minimum (faza może się zakończyć bez danych).

### 5.4. Wbudowanie w CF

Shadow podwaja koszt modelowy porównywanych kroków — dlatego shadow działa tylko na próbce ruchu (projekt: te same 10% co późniejszy kanarek, jeden budżet łączny z §1: shadow i konsensus nie włączają się jednocześnie dla tego samego kroku, bo oba mnożą Neurony). Flagi i liczniki mieszkają w D1 przy `strategy_versions`; kroki Workflows czytają flagę na starcie kroku (bez nowych triggerów crona; porównania liczy nocny cykl §8 i bieżąca bramka promocji). Rollback automatyczny zmienia wyłącznie flagę wersji — nigdy dane historyczne.

### 5.5. Test dowodowy

- Zmiana strategii w shadow: wyniki shadow nie tworzą faktów w pamięci osób ani alertów (test izolacji skutków), a raport porównawczy pokazuje rozjazdy.
- Kanarek z wstrzykniętą regresją (fałszywy adapter gorszy dla nowej wersji) → automatyczny rollback po przekroczeniu progu, flaga wraca, incydent otwarty; kanarek czysty przy próbce poniżej minimum → promocja zablokowana z `insufficient_data`.

---

## 6. Redundancja źródeł faktów

**Gwarancje: wykrywalność, powstrzymywalność.**

### 6.1. Mechanizm (polityka mózgu)

- **Claim krytyczny** (wpływający na decyzję, fakt o osobie, alert wysokiej severity albo treść raportu `verified`) wymaga **2 niezależnych źródeł**. Niezależność jest definiowana w rejestrze źródeł: dwa różne wydawnictwa/endpointy o wspólnym pochodzeniu (np. ta sama agencja przepisana przez dwa portale, lustro tego samego API) liczą się jako **jedno** źródło — rejestr niesie pole `origin_group`, a zgodność w obrębie grupy nie spełnia reguły.
- Jedno źródło → claim dopuszczony jako `fact_single_source` z pewnością 0,7 (reguła monolitu) i zakazem użycia jako podstawa akcji nieodwracalnej (§7).
- **Sprzeczność źródeł = obie wersje + flaga `contradicted`** (pewność 0,2), prezentowane razem w wyniku; system nigdy nie wybiera po cichu jednej wersji ani nie uśrednia. Rozstrzygnięcie sprzeczności: nowsze źródło o wyższej randze rejestru może podnieść status do `resolved` wyłącznie z zapisem, która wersja przegrała i dlaczego — historia sprzeczności zostaje.
- Wyjątek nazwany: źródła z natury jednoźródłowe (oficjalny rejestr dla danego faktu, np. KRS dla danych spółki) są oznaczone w rejestrze jako `authoritative_single` — claim z nich jest pełny, ale z provenance wskazującym jedno źródło z definicji, nie przez niedopatrzenie.

### 6.2. Stan istniejący (dowody)

- Reguła i poziomy pewności: monolit, Etap 5 (`packages/providers`, reguła provenance 0,9/0,7/0,2 i status `contradicted` z obiema wersjami — opisana też w projekcie CF-7 §3 „Raportowanie”).
- Edycja CF: snapshoty i diff watch (CF-1..CF-5) dają materiał dowodowy; findings CF-7 niosą `evidence_json` i `confidence` (`apps/cloudflare/src/findings.ts`).

### 6.3. Czego brakuje

- Brak `origin_group` w rejestrze źródeł CF — dziś dwa lustra liczyłyby się jako dwa źródła.
- Reguła 2 źródeł nie jest polityką na poziomie claimów mózgu (Brain API CF-8), tylko praktyką raportów misji.
- Brak statusu `authoritative_single` — jednoźródłowe rejestry i zwykłe pojedyncze źródła wyglądają dziś tak samo.

### 6.4. Test dowodowy

- Claim krytyczny z jednym źródłem → status `fact_single_source`, akcja nieodwracalna na jego podstawie zablokowana (§7).
- Dwa źródła z tej samej `origin_group` → nadal `fact_single_source` (test definicji niezależności).
- Dwa niezależne źródła sprzeczne → wynik zawiera obie wersje i flagę `contradicted`; brak pola „wybrana wartość” w odpowiedzi.

---

## 7. Nieodwracalność tylko za bramką

**Gwarancje: powstrzymywalność, odwracalność.**

### 7.1. Mechanizm

- **Klasyfikacja akcji** w kontrakcie kroku: `reversible` (zapis lokalny, draft, alert — da się cofnąć lub jest bez skutku zewnętrznego), `external_draft` (przygotowanie bez wysłania), `irreversible` (cokolwiek, czego nie da się cofnąć: wysłanie, publikacja, usunięcie, zobowiązanie). Klasyfikacja jest polem kontraktu walidowanym jak reszta kontraktu CF-7 — agent nie może sam jej obniżyć.
- **Akcja nieodwracalna** wymaga łącznie: approval człowieka (gate CF-2), tokenu wykonania (CF-7: jednorazowy, TTL 5 min, hash powiązany z hashem zamrożonego pakietu), werdyktu GUARDIAN `pass` na zamrożonym pakiecie oraz — dla akcji opartych na claimach — claimów o statusie co najmniej `verified` (§6). Brak któregokolwiek elementu = krok nie wykonuje się; nie istnieje ścieżka „pilne, więc bez bramki” — pilność zmienia kolejkę dla człowieka, nie bramki.
- **Kill switch**: globalny (zatrzymuje wszystkie kroki i wywołania modeli edycji, poza zapisem audytu i odczytami) oraz per agent (agent wyłączony nie jest planowany; jego kroki w toku kończą się `blocked/kill_switch`). Przełączenie jest zdarzeniem audytowym z aktorem; zdjęcie kill switcha globalnego wymaga człowieka (nie agenta, nie propozycji nauki — zakres zakazany).
- Stan `needs_reconciliation` (z SALDO/PCAFE, przyjęty w CF-7) dla wyników niejednoznacznych akcji zewnętrznych: brak ślepego retry; człowiek rozstrzyga, czy akcja się odbyła.

### 7.2. Stan istniejący (dowody)

- Token wykonania i maszyna PCAFE z `needs_reconciliation`: SALDO `~/workspace/saldo/src/domain/autonomy.ts`; edycja CF: `apps/cloudflare/src/guardian.ts` — `issueExecutionToken()`, `consumeExecutionToken()`, `EXECUTION_TOKEN_TTL_MS = 5 min`, tabela `execution_tokens` w migracji `0008_pyramid.sql`.
- Approval gate misji: CF-2 (`apps/cloudflare/src/missions.ts`, `waiting_approval`, decyzja w D1 przed wznowieniem Workflow).
- Kill switch i poziom autonomii w monolicie: bramki silnika przed każdym krokiem (`packages/agents/src/engine.ts`, `organization_settings`); GUARDIAN SALDO: kill switch jako pierwsza kontrola `guardianGate()`.
- W edycji CF `canExecute` jest zawsze `false` dla agentów, a jedyne „wykonanie” to Web Push i zapis alertów przez kod platformy (projekt CF-7 §4.2) — powierzchnia nieodwracalności jest więc dziś mała z konstrukcji; CF-10 formalizuje klasyfikację, zanim Brain API ją powiększy.

### 7.3. Czego brakuje

- Brak pola klasyfikacji odwracalności w kontrakcie CF-7 i brak powiązania „claim `verified` jako warunek akcji”.
- Brak kill switcha jako encji w CF (jest koncepcja bramki warstwy 0 w `src/agents.ts` — SECURITY jako kod, nie agent; nie ma przełącznika globalnego/per agent z API i audytem).

### 7.4. Test dowodowy

- Próba wykonania kroku `irreversible` bez tokenu / po TTL / po zmianie pakietu po approval → odmowa w trzech wariantach, zero wywołań wychodzących (licznik egress CF-8 = 0).
- Kill switch per agent w trakcie misji → kolejne kroki tego agenta `blocked/kill_switch`, kroki innych agentów działają; kill switch globalny → zero wywołań modeli (fałszywy adapter nieotrzymujący wywołań), audyt kompletny.

---

## 8. Samokontrola ciągła (nocny cykl jakości)

**Gwarancje: wykrywalność, niepowtarzalność.**

### 8.1. Mechanizm

Nocny cykl (ten sam cron, który CF-9 DREAMS projektuje do konsolidacji — CF-10 dokłada mu sekcję jakości jako osobny, deterministyczny przebieg, bez modeli albo z modelami wyłącznie do streszczeń raportu) przelicza i raportuje **wyjątki, nie surowe metryki**:

1. Integralność hash-chaina audytu (pełna weryfikacja rotacyjnie: co noc fragment łańcucha tak, by cały łańcuch był zweryfikowany co najmniej raz w tygodniu — pełny skan co noc spalałby pulę odczytów przy długim łańcuchu; audyt CF policzył koszt pełnego verify jako ~2% dziennej puli odczytów przy 100k wpisów, więc rotacja jest wyborem, nie koniecznością — projekt przyjmuje rotację z oknem 7 dni).
2. Metryki jakości per agent/typ zadania: trafność, odsetek abstain, validator_block, dryf scorecardów i dryf kalibracji (§3).
3. Otwarte failures bez przypadku regresyjnego (§4) — lista z wiekiem; failure starsze niż 7 dni bez rozstrzygnięcia eskalują w raporcie.
4. Stan budżetów błędów (§9) i autonomii obniżonych agentów.
5. Stan rollou­tów shadow/kanarek (§5) i strategii `stale`.
6. Kompletność dowodów: odsetek wyników dnia bez pełnego provenance (cel: 0 dla wyników `verified`).

Raport trafia do właściciela tą samą drogą co brief CF-9 (push o ogólnym tekście + pełny raport w API), zawiera wyłącznie wyjątki i liczby, a każde odstępstwo ma właściciela następnego kroku (agent do rekalibracji, failure do rozstrzygnięcia, strategia do decyzji). Cykl niczego nie naprawia sam poza działaniami z góry zatwierdzonymi jako bezpieczne (np. obniżenie sufitu pewności §3) — naprawy idą przez propozycje CF-7.

### 8.2. Stan istniejący (dowody)

- Scorecardy z dryfem: `apps/cloudflare/src/learning.ts` (`computeScorecards()`); weryfikacja łańcucha: CF-1 (`apps/cloudflare/src/db.ts`, endpoint `/v1/audit/verify`).
- Nocny cykl jako koncepcja: CF-9 DREAMS (projekt właścicielski 2026-12-15) — konsolidacja pamięci i poranny brief; SALDO ma odpowiednik w schedulerze detekcji co 15 min z dedupe (`~/workspace/saldo/src/domain/autonomy-scaling.ts`) i pętlach LEARNING (`learning.ts`).

### 8.3. Czego brakuje

- Brak zdefiniowanego przebiegu jakości (DREAMS projektuje konsolidację pamięci, nie metryki niezawodności), brak rotacyjnej weryfikacji łańcucha i brak raportu wyjątków z właścicielami kroków.

### 8.4. Test dowodowy

- Fixture: łańcuch z manipulacją w nocnym fragmencie, failure bez przypadku regresyjnego starsze niż 7 dni, agent z dryfem kalibracji → raport nocny zawiera dokładnie te trzy wyjątki z identyfikatorami; czysty dzień → raport „brak wyjątków” (test, że cykl nie produkuje szumu).

---

## 9. Budżety błędów (error budgets) i degradacja autonomii

**Gwarancje: powstrzymywalność, wykrywalność.**

### 9.1. Mechanizm

- Per agent i per typ zadania obowiązuje **budżet błędów**: dopuszczalny odsetek błędów **wykrytych po fakcie** (przez feedback CF-8, człowieka albo §8) w oknie kroczącym (projekt: 30 dni, minimum 20 rozstrzygniętych zadań, poniżej — `insufficient_data` i budżet nie działa w żadną stronę). Błędy złapane przed skutkiem (validator_block, konsensus, abstain) **nie** spalają budżetu — spalają go tylko błędy, które przeszły wszystkie bramki. To jest celowa asymetria: budżet karze za przepuszczanie, nie za ostrożność.
- Przekroczenie budżetu → **automatyczne obniżenie poziomu autonomii agenta o jeden stopień** na drabinie: `auto` (wyniki akceptowane po bramkach) → `assisted` (wyniki krytyczne wymagają approval człowieka) → `draft_only` (agent produkuje wyłącznie drafty, wszystko wymaga approval) → `suspended` (agent nieplanowany do czasu decyzji człowieka). Obniżenie jest zdarzeniem audytowym i pozycją w raporcie §8.
- **Odzyskanie poziomu** nie jest automatyczne z upływem czasu: wymaga serii kolejnych rozstrzygniętych zadań bez błędu po fakcie (projekt: 20) i — dla powrotu z `suspended` — decyzji człowieka. Zapobiega to oscylacji i „przeczekiwaniu” kary.
- Budżet jest osobny od budżetu Neuronów/kroków: tamte są zasobami platformy, ten jest zasobem zaufania. Oba potrafią niezależnie zablokować krok, z różnymi kodami (`ai_budget_exhausted` vs `autonomy_reduced`).

### 9.2. Stan istniejący (dowody)

- Poziomy autonomii i bramki przed krokiem: monolit (`packages/agents/src/engine.ts`, poziomy 0–5 i kill switch w ustawieniach organizacji); delegowana autonomia tylko dla akcji bezpiecznych: SALDO `~/workspace/saldo/src/domain/autonomy-scaling.ts` (`delegatedGate`, `isSafeDelegatedAction`).
- Scorecardy i koszt błędu jako dane wejściowe: `apps/cloudflare/src/learning.ts` (`computeScorecards()`, `errorCostCritical()`); dryf jako sygnał: SALDO `learning.ts`.
- W CF-7 poziomy autonomii per agent nie istnieją — jest binarne: agent działa albo krok jest zablokowany z innych powodów.

### 9.3. Czego brakuje

- Cały mechanizm: tabela budżetów, liczenie błędów po fakcie jako osobnej klasy (dziś feedback tworzy experiences/failures, ale nie „spalanie budżetu”), drabina autonomii per agent, reguły odzyskiwania.

### 9.4. Test dowodowy

- Agent z serią syntetycznych błędów po fakcie przekracza budżet → poziom spada o stopień, kolejne zadanie krytyczne wymaga approval (test bramki); błędy złapane przez walidator w tej samej serii nie spalają budżetu (test asymetrii).
- 20 kolejnych czystych rozstrzygnięć → powrót o jeden stopień (nie od razu na `auto`); `suspended` bez decyzji człowieka nie wraca sam.

---

## 10. Pamięć incydentów

**Gwarancje: wykrywalność, niepowtarzalność.**

### 10.1. Mechanizm

- **Incydent** to błąd wykryty po fakcie — przez feedback aplikacji/użytkownika (CF-8 `POST /v1/brain/feedback` z `outcome: failure`), przez człowieka, przez nocny cykl (§8) albo przez regresję zestawu (§4). Incydent jest osobnym rekordem od failure: failure to sygnatura techniczna porażki kroku; incydent to zdarzenie „zły wynik dotarł do odbiorcy” z wpływem.
- Rekord incydentu: co się stało (odniesienie do zadania/findigu), jak wykryto, **analiza przyczyny** w zamkniętych kategoriach (`model_error`, `source_error`, `spec_ambiguity`, `validator_gap`, `consensus_correlated`, `stale_data`, `budget_pressure`, `platform`, `unknown` — `unknown` jest dozwolone i uczciwe, wymuszanie kategorii byłoby fabrykacją), **reguła zapobiegawcza** (co konkretnie dodano: przypadek regresyjny, reguła walidatora, próg, zmiana kontraktu) oraz powiązania: fingerprint Failure Memory, przypadek regresyjny, propozycja nauki, wersja strategii po naprawie.
- Incydent bez reguły zapobiegawczej nie może zostać zamknięty — może być `open` albo `accepted_risk` decyzją człowieka z powodem. To jest operacyjna definicja „uczymy się na błędach” na poziomie organizacyjnym, ponad techniczną anty-powtórkę CF-7.
- Incydenty karmią: budżety błędów (§9 — incydent to błąd po fakcie z definicji), kalibrację (§3), raport nocny (§8) i scorecardy.

### 10.2. Stan istniejący (dowody)

- Failure Memory z fingerprintem, próbami i anty-powtórką: `apps/cloudflare/src/learning.ts` (`recordFailure()`, `recordAttempt()`, `checkAntiRepeat()`, `ANTI_REPEAT_THRESHOLD = 2`, zwolnienie SECURITY).
- Feedback jako wejście uczenia: projekt CF-8 §3.5 (`brain_feedback` w migracji `0010_brain_tasks_memory.sql`) — feedback tworzy experiences/failures, ale nie omija bramek.
- Pamięć doświadczeń z wynikami `confirmed|refuted|partial`: SALDO `~/workspace/saldo/src/domain/experiences.ts`; CF: `recordExperience()` w `learning.ts`.

### 10.3. Czego brakuje

- Brak rekordu incydentu jako bytu: dziś błąd po fakcie rozpływa się między feedbackiem, experiences i failures bez wspólnego identyfikatora, kategorii przyczyny i wymuszonej reguły zapobiegawczej.
- Brak reguły „brak zamknięcia bez zapobiegania” i brak powiązania incydent → przypadek regresyjny jako warunku zamknięcia.

### 10.4. Test dowodowy

- Feedback `failure` na zadaniu Brain → incydent `open` powiązany z zadaniem i fingerprintem; próba zamknięcia bez reguły zapobiegawczej odrzucona; dodanie przypadku regresyjnego + reguły → zamknięcie dozwolone; incydent liczony do budżetu błędów agenta (§9).

---

## 11. Migracje i podział budowy CF-10a..c

Numery migracji: CF-7 zajęło `0008_pyramid.sql` (zbudowane), CF-8 projektuje `0009`–`0011`. **CF-10 zaczyna od `0012`** — pod warunkiem, że CF-8 powstanie przed CF-10; jeśli kolejność budowy się zmieni, CF-10 bierze pierwszy wolny numer po faktycznie ostatniej migracji, zachowując kolejność własnych plików.

### CF-10a — Pomiar i bramki (fundament)

**Migracja `0012_reliability_core.sql`:**
```sql
claim_verifications  (id, org_id, finding_id, claim_key, citation_status, recompute_status,
                      verdict, checked_at)              -- §2: wynik kontroli claimu/cytowania
calibration_buckets  (org_id, agent_id, task_type, bucket, resolved, correct,
                      PRIMARY KEY(org_id, agent_id, task_type, bucket))  -- §3
reliability_policies (org_id, task_type, min_confidence, consensus_mode, version,
                      PRIMARY KEY(org_id, task_type, version))         -- §3 progi, §1 tryb konsensusu
error_budgets        (org_id, agent_id, task_type, window_days, max_error_rate,
                      PRIMARY KEY(org_id, agent_id, task_type))        -- §9
autonomy_levels      (org_id, agent_id, level, changed_at, changed_by, reason,
                      PRIMARY KEY(org_id, agent_id))                   -- §9 drabina
kill_switches        (scope, scope_id, engaged, engaged_by, reason, updated_at,
                      PRIMARY KEY(scope, scope_id))                  -- §7: scope global|agent
action_classes       -- nie tabela: pole w kontrakcie agenta (CF-7 agent_contracts.contract_json)
```

Zakres: walidatory post-model z kontrolą cytowań na wszystkich wyjściach (§2), progi pewności + `abstain` + kubełki kalibracji z sufitem pewności (§3), klasyfikacja akcji + kill switch globalny/per agent (§7, część bramkowa), zalążek budżetów błędów z drabiną autonomii (§9).
Testy: §2.5, §3.5, §7.4, §9.4 (część dotycząca spalania i asymetrii) + regresja całej suity CF.

### CF-10b — Konsensus i źródła

**Migracja `0013_consensus_sources.sql`:**
```sql
consensus_runs   (id, org_id, mission_id, step_id, mode, outcome, created_at)
consensus_votes  (id, consensus_run_id, producer_kind, model, tier, result_hash,
                  findings_hash, neurons, created_at)
source_origins   (source_id, origin_group, authority, PRIMARY KEY(source_id))  -- §6: grupy pochodzenia + authoritative_single
consensus_day    (day, org_id, full_consensus_used, PRIMARY KEY(day, org_id)) -- §1: dzienny limit konsensusów pełnych
```

Zakres: produkcja równoległa 2+walidator (domyślna) i 3-głosowa (limitowana), zapis głosów, reguła obniżonej wagi jednej rodziny (§1), polityka 2 źródeł z `origin_group` i statusami claimów (§6).
Testy: §1.6, §6.4 + regresja.

### CF-10c — Regresje, rollouty, incydenty, samokontrola

**Migracja `0014_regression_rollouts_incidents.sql`:**
```sql
regression_cases   (id, org_id, failure_fingerprint, source_kind, input_json, expectation_json,
                    status, created_at)                -- §4: source_kind failure|property_counterexample|manual
regression_runs    (id, org_id, trigger, proposal_id, total, passed, failed_cases_json, created_at)
change_rollouts    (id, org_id, strategy_key, from_version, to_version, phase,
                    sample_pct, metrics_json, status, created_at, decided_at)  -- §5 shadow|canary|promoted|rolled_back
incidents          (id, org_id, task_id, finding_id, failure_fingerprint, detected_via,
                    cause_category, impact, preventive_rule, regression_case_id,
                    status, created_at, closed_at)     -- §10: open|closed|accepted_risk
```

Zakres: generowanie przypadków z rozstrzygniętych failures i harness własnościowy w CI (§4), shadow/kanarek z automatycznym rollbackiem (§5), rejestr incydentów z bramką zamknięcia (§10), nocna sekcja jakości w cyklu CF-9 (§8).
Testy: §4.5, §5.5, §8.4, §10.4 + regresja.

Każdy podplaster: regresja wszystkich wcześniejszych testów CF (Miniflare), typecheck, `wrangler deploy --dry-run` — jak w kryteriach CF-8.

---

## 12. Koszty w limitach Free — podsumowanie rachunków

| Mechanizm | Neurony | Kroki Workflows | Zapisy D1 | Uwaga |
|---|---|---|---|---|
| Walidatory deterministyczne (§2) | 0 | 0 ponad bieżący krok | ~1–2 na wynik (werdykt) | najtańsza niezawodność w całym dokumencie |
| Kontrola cytowań (§2) | 0 | 0 | odczyty snapshotów | łapie klasę błędów modeli w 100% wystąpień |
| Kalibracja i abstain (§3) | 0 (oszczędza: abstain nie woła kolejnych modeli) | 0 | 1 na rozstrzygnięcie | abstain jest tańszy niż zły wynik |
| Konsensus 2+walidator (§1) | ≈ 2× produkcji | 0 ponad krok | 2–4 (głosy) | wariant domyślny |
| Konsensus 3-głosowy (§1) | ≈ 4,5× produkcji (≈ 91 N/krok) | 0 ponad krok | 3–5 | limit dzienny per organizacja; ~55 kroków/dzień w puli warstwy worker przy pełnym konsensusie |
| Przypadki regresyjne (§4) | tylko gdy przypadek woła model | wg zestawu — wykonywane wsadowo przy propozycjach i nocą rotacyjnie | 0 w spoczynku | zestaw rośnie monotonicznie; rotacja nocna z limitem kroków |
| Shadow (§5) | ≈ 2× porównywanej próbki (10%) | ≈ +10% kroków próbki | findings shadow | nigdy jednocześnie z konsensusem na tym samym kroku |
| Kanarek (§5) | 1× (ruch prawdziwy) | 1× | metryki przy promocji/rollbacku | koszt to ryzyko próbki, nie Neurony |
| Budżety błędów, kill switch (§7, §9) | 0 | 0 | 1 na zmianę stanu | czysta księgowość deterministyczna |
| Nocna samokontrola (§8) | 0 (streszczenie raportu opcjonalnie modelowe — domyślnie nie) | wsadowo w istniejącym cronie | raport + wyjątki | rotacyjna weryfikacja łańcucha zamiast pełnej co noc |
| Incydenty (§10) | 0 | 0 | 1–3 na incydent | koszt znikomy, wartość w wymuszonej regule zapobiegawczej |

Reguła łączna: **mechanizmy deterministyczne są domyślne i wszędzie; mechanizmy modelowe (konsensus) są dawkowane** — bo w puli Free to Neurony, nie kroki ani zapisy, są walutą, która kończy się pierwsza.

---

## 13. Decyzje właściciela

1. **Progi pewności per typ zadania** (§3): wartości startowe z projektu (ekstrakcja 0,90, klasyfikacja 0,80) to propozycje — właściciel akceptuje albo ustala własne; progi są wersjonowane i ich zmiana przechodzi §5.
2. **Dzienny limit pełnych konsensusów** (§1): projekt proponuje twardy limit per organizacja z degradacją do wariantu 2-głosowego; wartość liczbowa do decyzji po pierwszych danych kalibracyjnych (przedtem: konserwatywnie niska).
3. **Budżety błędów** (§9): dopuszczalne odsetki per typ zadania i długość okna (projekt: 30 dni) — decyzja właściciela, bo to jest formalna definicja „jak dobry ma być system”, której nie da się wyprowadzić z kodu.
4. **Zakres akcji nieodwracalnych** (§7): w edycji CF powierzchnia jest dziś minimalna (push, alerty); czy klasyfikacja ma objąć przyszłe akcje Brain API (np. usuwanie osób z CF-8 jako akcja nieodwracalna z approval) — decyzja przy budowie CF-10a.
5. **Automatyczny rollback** (§5): projekt włącza go dla regresji metryk, ale promocje dotykające progów bezpieczeństwa i budżetów nadal wymagają człowieka — właściciel potwierdza tę granicę albo ją przesuwa.
6. **Język komunikacji**: właściciel potwierdza, że produkt mówi o gwarancjach z §0.2 (wykrywalność, powstrzymywalność, niepowtarzalność, odwracalność), a nie o „bezbłędności” — to decyzja o uczciwości produktu, nie o kodzie.

---

## 14. Trzy najsilniejsze mechanizmy (wg wpływu na niezawodność)

1. **Kontrola cytowań i przeliczeń po modelu (§2)** — jako jedyna łapie całą klasę błędów (nieistniejące oparcie, złe liczby) deterministycznie, w 100% wystąpień, za 0 Neuronów. Najwyższy stosunek wykrytych błędów do kosztu w całym systemie; działa też tam, gdzie konsensus jest ślepy.
2. **Regresja z każdego błędu + bramka propozycji (§4)** — zamienia pojedynczy błąd w trwałą odporność: to jedyny mechanizm, który sprawia, że system jest z czasem *mierzalnie* lepszy, a nie tylko *ostrożniejszy*. Bez niego pozostałe mechanizmy łapią te same błędy w kółko, płacąc za to codziennie.
3. **Budżety błędów z degradacją autonomii (§9)** — jedyny mechanizm, który zamyka pętlę między jakością a zaufaniem: agent, który przepuszcza błędy, sam traci uprawnienia do działania bez nadzoru, bez czekania na człowieka i bez zgadywania — na podstawie policzonych wyników, z regułami odzyskania.

Konsensus (§1) jest celowo poza podium: jest najdroższy, działa tylko na części zadań i przy skorelowanych modelach daje pewność siebie nieproporcjonalną do dowodu. W CF-10 jest narzędziem dawkowanym, nie fundamentem.

---

## 15. Podsumowanie dla właściciela

CF-10 nie obiecuje bezbłędności — obiecuje system, który **błędów nie ukrywa** (każdy wynik ma dowód, pewność i status), **łapie je przed skutkami** (walidatory, konsensus dawkowany, abstain, bramki nieodwracalności), **nie powtarza ich** (przypadek regresyjny z każdego rozstrzygniętego błędu jako warunek każdej zmiany) i **cofa się bez strat** (shadow, kanarek, automatyczny rollback, wersje). To jest maksimum, które da się uczciwie zbudować na modelach probabilistycznych, cudzych źródłach i darmowej puli Cloudflare — i jest to maksimum wymierne: każdą z czterech gwarancji da się policzyć z danych systemu, a nocny raport (§8) robi to co noc.
