# UI_UNIFICATION.md — ujednolicenie UI ekosystemu (decyzje finalne + wdrożenie)

> Dokument zbiera WSZYSTKIE wiążące decyzje UI z rozmów właściciela (czat główny
> i czat CORE, 2026-12-15 23:22 – 2026-12-16 00:53) w jedno miejsce i wskazuje,
> jak zostały wdrożone jednym wspólnym przyrostem zamiast czterech redesignów.
> Źródło prawdy tokenów: rejestr LUMEN X (SALDO `src/domain/identity.ts`,
> lustro CORE `apps/cloudflare/src/identity.ts`). System bazowy: `docs/UI_SYSTEM.md`
> (v2 / CF-22 = finalny wygląd ekosystemu). Wdrożenie: przyrost UI-UNIF, 2026-12-16.

## 0. GŁÓWNA DECYZJA ARCHITEKTONICZNA: NAKŁADKA JEDNEGO UI (właściciel, 2026-12-16 01:30)

Całe ujednolicenie ma jeden nośnik: **NAKŁADKĘ JEDNEGO UI** — ten sam komponent
runtime, który żyje nad każdą aplikacją rodziny i nad obcymi stronami
w LUMLIST. Aplikacje nie budują własnego UI sterowania; są tylko
**gospodarzami nakładki**.

**Skład nakładki (zamknięta lista):**
1. **Pasek intencji** — zwijany, zawsze dostępny, nigdy nie zasłania treści
   (zasada widoczności LUMEN); to przez niego przechodzi sterowanie rozmową.
2. **Okienko czatu do CORE** — ta sama powierzchnia rozmowy w każdej aplikacji;
   komendy czatu są propozycjami pod bramką mandatów (silnik intencji CF-25).
3. **Sygnatura z konstelacji** — znak tożsamości rysowany z prawdziwych
   rekordów użytkownika; wewnątrz nakładki to ona nosi **per-podmiotowy akcent
   koloru z rejestru LUMEN X** — akcent jest znakiem tożsamości aplikacji-
   gospodarza, a nie dekoracją nakładki.
4. **Silnik motywu użytkownika** — pobiera motyw z profilu CORE (preferencje
   zapisane po stronie CORE, ustawiane rozmową wg D2 albo przełącznikami),
   stosuje tokeny do gospodarza i jest jedyną drogą zmiany wyglądu.

**Kontrakt gospodarza:** aplikacja udostępnia nakładce wyłącznie: (a) swój
identyfikator tożsamości z rejestru (akcent sygnatury), (b) powierzchnię
treści, której nakładka nie zasłania, (c) kanał zdarzeń (prawdziwe zdarzenia
do momentów WOW). Reszta — rozmowa, motyw, sygnatura, bramki — jest nakładki,
identyczna wszędzie. Nowa aplikacja rodziny = nowy gospodarz + jeden wpis
w rejestrze, zero nowego UI sterowania.

**LUMLIST jako gospodarz szczególny:** ta sama nakładka nakłada motyw
użytkownika na **obce strony internetowe** — kolory, czcionki, kontrast,
duży druk — przez mechanizm stylów nakładki ze specyfikacji LUMLIST,
rozszerzony o tokeny z profilu CORE (ten sam rekord preferencji, który
ustawia motyw aplikacji). Strona zachowuje treść i układ; nakładka zmienia
wyłącznie warstwę prezentacji z pakietu tokenów i tylko w granicach profili
dostępności użytkownika.

**Wdrożenie w tym przyroście:** rdzeń nakładki we wspólnym pakiecie CORE
(`apps/cloudflare/src/theme.ts`: silnik tokenów + kontrakt nakładki),
nakładka w CORE PWA jako dowód działania (pasek intencji CF-25 + okienko
czatu + sygnatura + silnik motywu w jednym komponencie runtime), w LUMLIST
rozbudowa mechanizmu stylów o tokeny z profilu CORE.

## 1. Decyzje finalne (kto, kiedy, gdzie)

| # | Decyzja | Źródło |
|---|---|---|
| D1 | **Jeden podstawowy LLM; reszta to piramida uczenia, nie agenci.** Koniec dokładania agentów i paneli wieloagentowych — także jako metody projektowania UI (jeden autor, nie komitet). | właściciel, czat CORE, 2026-12-15 23:31 |
| D2 | **Użytkownik decyduje o UI finalnie.** Na powierzchni tylko minimalistyczne funkcje główne i najczęściej używane; reszta za paskiem intencji / szukaniem. **Każda aplikacja ma okienko czatu do CORE**; wpisanie „zmień mi motyw" uruchamia zmianę motywu przez CORE wg wytycznych systemu: CORE podpytuje, co się nie podoba i co użytkownik woli, stosuje tokeny na żywo, zapisuje per użytkownik, odwracalnie czatem. Barierki: kontrast ≥ 4,5:1 i rozpoznawalność koloru podmiotu zostają. | właściciel, czat CORE, 2026-12-15 ~23:47 (wiadomość „Daj linki… użytkownik decyduje o ui finalnie…") |
| D3 | **Powrót do wcześniejszego UI ekosystemu jako bazy, podkręconego.** Baza = finalny wygląd CORE v2/CF-22 i strona wizji: kosmiczna głębia, sygnatura świetlna, bogate światło. Bogactwo żyje w ceremoniach i sygnaturze; ekrany pracy zostają spokojne. Obowiązkowy katalog zachowania „jak w grze": sprężyny z overshootem, antycypacja ruchu, decyzja jako fizyczny rzut karty, ukończenie sprawy jako rozbłysk konstelacji i trwałe zapalenie węzła, ceremonia z paskiem postępu i kartami-łupem, odpowiedź na dotyk w tej samej klatce, 60 fps. | właściciel, czat CORE, 2026-12-15 ~23:57 („Nie siedzą mi te UI, wróć do poprzedniego, tylko podkręć… ma się zachowywać jak gra") + korekta wykonawcza czatu CORE (seq 5590) |
| D4 | **Jeden język UI, każdy podmiot inny kolor — wyłącznie z rejestru.** LUMLIST dostaje własną tożsamość **„Światło": ciepłe złoto `#ffd166`** na ciepłej głębi; indygo jest kolorem CORE i LUMEN/LUMLIST nie wolno go nosić. Odstępstwo ekranu od kontraktu wizualnego = porażka bramki, nie „interpretacja". Tożsamość wchodzi do rejestru z testem zgodności tokenów i kontrastu, jak CORE w CF-22. | właściciel, czat CORE, 2026-12-15 ~23:38 („każdy podmiot inny kolor") + rozstrzygnięcie czatu CORE (seq 5574) |
| D5 | **Profile dostępności są warunkiem odbioru, nie dodatkiem.** Trzy profile z własnymi testami przejścia: (a) niewidomi — zdaniowy raport stanu („opowiedz moje sprawy"), tekstowy odpowiednik każdego efektu wizualnego, kolejka decyzji osiągalna głosem z potwierdzeniem skutku, duży druk i wysoki kontrast na pierwszym ekranie ustawień; (b) głusi — napisy na żywo i transkrypty, żaden sygnał wyłącznie dźwiękowy, alarmy wizualne + wibracyjne; (c) niemi — pełna parzystość dotyk/tekst o tej samej mocy co głos, tryb „Mów za mnie" z kartami fraz. Kryterium: WCAG 2.2 AA. Polski język migowy świadomie poza zakresem (kierunek kolejnej wersji). | właściciel, czat CORE, 2026-12-16 ~00:50 („Popraw lumen, udoskonal dla osób ślepych, głuchych i niemych") + specyfikacja czatu CORE (seq 5659) |
| D6 | **Tryb ruchu.** W ruchu: jedna sprawa naraz na pełny ekran, cele dotykowe ≥ 72 px, głos drogą główną, pisanie zastąpione dyktowaniem i kartami fraz; przy prędkości jazdy pisanie zablokowane („tylko głosem w ruchu"); decyzje krytyczne ponad linie mandatowe odkładane do zatrzymania — widocznie, nie po cichu; poniżej progu pewności rozpoznawania mowy wymagane potwierdzenie tekstowe po zatrzymaniu. | właściciel, czat CORE, 2026-12-16 ~00:53 („Pisanie i mowa w ruchu działa?") + specyfikacja czatu CORE (seq 5664) |
| D7 | **Finalny wygląd = UI_SYSTEM v2 (CF-22).** Koniec redesignów; zmiany tylko punktowe. Rejestr wygrywa nad żywymi akcentami aplikacji. Kontrast ≥ 4,5:1; kolor nigdy jedynym nośnikiem znaczenia (ikona + etykieta + nazwa); `prefers-reduced-motion` = statyka; momenty WOW tylko na prawdziwe zdarzenia, krótkie, jednorazowe, na liniach-podpisach. | UI_SYSTEM.md §9–§11 (decyzje właściciela 2026-12-15 12:35–12:54, rekonsyliacja CF-22) |
| D8 | **Powierzchnia minimalistyczna, kombajn w środku.** Ekran startowy: podpis + dokładnie jedna najważniejsza rzecz + rozmowa; reszta pod „Więcej". Zero wpisywania tego, co system już wie; sterowanie rozmową przez bramkę akceptacji (czat sam niczego nie wykonuje). Tekst ≥ 16 px, cele ≥ 44 px, jeden nagłówek i jedna akcja główna na ekran. | UI_SYSTEM.md §1, §3, §5 |

## 2. Kierunki jawnie odrzucone (nie wracać)

| Kierunek | Status | Powód / źródło |
|---|---|---|
| „Prawda w napięciu" jako nastrój i styl wizualny ekranów | **ODRZUCONY jako wygląd**; zostaje wyłącznie jako semantyka/mechanika rekordów pod spodem (migawki, zegar dowodu, kolejka decyzji) | właściciel: prototyp wizualny odrzucony („lata 90, przedszkole"), korekta D3 — nastrój wygrywa wcześniejsze UI ekosystemu |
| Minimalizm „przedszkolny" (płaskie karty, przypadkowa typografia, zero światła) jako wygląd docelowy | **ODRZUCONY** | właściciel, czat CORE ~23:41; minimalizm obowiązuje tylko w ZAKRESIE funkcji na powierzchni (D2/D8), nie jako ubóstwo światła |
| Chronos Mail jako osobny produkt / kokpit zasłaniający treść | **ODRZUCONY jako produkt**; dopuszczalny wyłącznie jako kinowa skórka na spokojnym szkielecie LUMLIST | czat główny 2026-12-15 23:00–23:03: właściciel odrzucił („Po co mi Chronos?"); zasada widoczności LUMEN |
| Indygo CORE `#3d348b` jako kolor LUMEN/LUMLIST | **ODRZUCONY** — cudzy kolor; LUMLIST = złoto „Światło" (D4). Przebieg 3 budowy LUMLIST użył indygo — korygowany w tym przyroście | czat CORE seq 5574 |
| Morski `#39d0c4` jako akcent CORE/HALO | **WYCOFANY** w CF-22 (siedział w rodzinie turkusu SALDO_JDG) | UI_SYSTEM.md §9–§10 |
| Panele/narady wieloagentowe jako metoda projektowania | **ODRZUCONE** — jeden autor + sito wet, potem jeden wykonawca | właściciel, czat CORE 23:31 (D1) i ~23:34 |
| Checklista „minimalizmu absolutnego" z narady UI-XXII jako zastępstwo wyglądu | **ZASTĄPIONA** decyzją D3 | czat CORE seq 5590 |

## 3. Pakiet tokenów ekosystemu (wdrożony)

Jedno źródło: rejestr LUMEN X. W tym przyroście rejestr uzupełniono o brakującą
tożsamość **LUMLIST** (D4): accentDark `#ffd166` (złoto z decyzji), accentLight
`#856800` (ciemne złoto spełniające kontrakt rejestru: ≥ 4,5:1 na jasnych
 tłach i dystans ≥ 28 od kolorów semantycznych oraz bursztynu rezerwy RADAR),
ikona `☼`, rodzina „Światło". Wpis dodany w rejestrze kanonicznym SALDO
i w lustrze CORE w tym samym przyroście (zasada CF-22).

Pakiet wdrożeniowy po stronie CORE: `apps/cloudflare/src/theme.ts` —
- tożsamości i akcenty wyłącznie z rejestru (projekcja `IDENTITY_REGISTRY`),
- typografia liczb-światła wg UI_SYSTEM §4, promienie i cienie wspólne,
- **fizyka ruchu jako stałe pakietu**: sprężyna karty decyzji
  (stiffness 320, damping 26, overshoot), antycypacja 90 ms, rozbłysk
  konstelacji przy ukończeniu, odpowiedź na dotyk w tej samej klatce;
  `motion: off` (reduced-motion / „mniej ruchu") zeruje czasy do statyki,
- **profile dostępności jako ustawienia pakietu**: `font_scale` (duży druk),
  `contrast` (wysoki kontrast), `motion` (pełny/redukowany), `motion_mode`
  (tryb ruchu D6: jedna sprawa, cele ≥ 72 px, odpowiedniki tekstowe efektów),
- **warianty motywu sterowane czatem** (D2): `jasniejszy`, `ciemniejszy`,
  `spokojniejszy`, `zywszy`, `wiekszy-druk`, `wysoki-kontrast`, `mniej-ruchu`,
  `domyslny` — każdy wariant to wyłącznie nadpisanie tokenów z pakietu,
  nigdy nowy kolor spoza rejestru.

## 4. Mechanizm motywu sterowanego czatem (D2) — jak działa

1. W okienku czatu dowolnej aplikacji (powierzchnia intencji CORE) użytkownik
   pisze np. „zmień mi motyw".
2. Silnik intencji (CF-25) rozpoznaje zdolność `core.theme.change`. Gdy zdanie
   nie niesie kierunku, CORE **podpytuje**: „Co Ci się nie podoba w obecnym
   motywie i co wolisz?" i podaje kierunki jako opcje (zdania do wysłania
   jednym tapnięciem). Gdy kierunek jest w zdaniu („za jasny jest, daj
   ciemniejszy"), plan powstaje od razu.
3. Zmiana motywu to zapis odwracalny: plan z zapowiedzią skutku → zatwierdzenie
   → zastosowanie tokenów na żywo (PWA pobiera efektywne tokeny z `GET /v1/theme`)
   → dowód w odpowiedzi intencji. **Cofnij** przywraca poprzednie tokeny
   (przechowywane w rekordzie preferencji). Preferencje zapisane per
   organizacja + klucz aplikacji w D1 (migracja 0030), więc motyw podąża za
   użytkownikiem między powierzchniami, a nie żyje w jednej przeglądarce.
4. Te same preferencje ustawiają wprost przełączniki w PWA (duży druk /
   wysoki kontrast / mniej ruchu / tryb ruchu) przez `PUT /v1/theme` —
   czat i przełączniki piszą do jednego rekordu.

## 5. Zastosowanie per aplikacja (stan po przyroście, 2026-12-16)

- **CORE 0.28.0-uiunif-nakladka** — pakiet `src/theme.ts` (silnik tokenów
  + kontrakt nakładki), migracja 0030 `user_theme_prefs`, intencja
  `core.theme.change` z podpytaniem (8 zdań do wyboru), trasy
  GET/PUT `/v1/theme`, karta „Motyw — Nakładka Jednego UI" w Ustawieniach
  PWA (wariant + duży druk + mniej ruchu + tryb ruchu ≥72 px), cache
  powłoki `core-shell-v21-uiunif`. Testy 270/270, w tym 7 nowych motywu
  na prawdziwym D1 (podpytanie → plan → zatwierdzenie → dowód → Cofnij).
  **Na żywo od 2026-12-16 ~02:14** (wdrożenie aa093332, wersja 32e9dbe9,
  100%): pełny przepływ motywu zweryfikowany na produkcji (podpytanie →
  plan → executed → tokeny ciemniejszego → Cofnij → domyślny), migracja
  0030 nałożona na żywe D1, push GitHub jednym commitem delty
  `2119cedf`. Znany brak kosmetyczny: binding APP_VERSION żywego Workera
  nadal brzmi 0.27.0-cf26-kolektyw (status tak raportuje; kod jest 0.28) —
  poprawka przez PATCH ustawień czeka na ponowne połączenie konektora
  Cloudflare przez właściciela.
- **LUMLIST** — korekta założenia roboczego: przebieg 3 budowy LUMLIST
  sam zamienił indygo na złoto ciepłej głębi (korekta właściciela
  2026-12-16 00:25), więc ten przyrost dodał wpis `LUMLIST_REGISTRY`
  w `src/identity.ts` LUMLIST (mapowanie: #ffe9b8 = odcień na głębię,
  #856800 = akcent rejestru na jasne powierzchnie) oraz most motywu
  `themeProfileFromCoreProfile` (`src/domain.ts` + bliźniak runtime
  w `src/app.ts`): DTO profilu CORE przekłada się na profil LUMLIST
  i nakłada na obce strony paskiem stylów Readera; brak DTO = własny
  profil LUMLIST. Testy LUMLIST 63/63. Bez deployu LUMLIST w tym
  przyroście (wdrożenia LUMLIST prowadzi jego własny wątek budowy).
- **SALDO** — rejestr kanoniczny uzupełniony o LUMLIST + test tożsamości
  zaktualizowany (9 tożsamości); testy identity/org-colors/
  profile-themes 25/25 lokalnie. Tokeny profili SALDO były już projekcją
  rejestru, więc zmian wizualnych nie było. Bez deployu (produkcja
  nietknięta; wpis rejestru nie zmienia zachowania aplikacji i jedzie
  z następnym planowym przyrostem SALDO).
- **HALO — znaleziony dryf produkcyjny:** żywe HALO (i lokalne repo)
  nadal świeciło pożyczonym morskim turkusem #39d0c4 — decyzja CF-22
  o różanej rodzinie HALO żyła tylko w rejestrach CORE/SALDO, nigdy
  w powłoce HALO. Przyrost zamienił całą rodzinę akcentu
  w `public/style.css` i `public/icon.svg` na róż rejestru (ciemny
  #ff9eb5, jasny #c2185b + odcienie pochodne), zasoby osadzone
  przeregenerowane, testy HALO 111/111. Powierzchnia rozmowy z CORE
  w HALO to jej widok rozmowy (cienki klient) — kontrakt bez zmian;
  most motywu CORE→HALO to kolejny krok po stronie HALO (ma własny
  przełącznik jasny/ciemny). Deploy HALO poza tym przyrostem — zmiana
  gotowa w repo, jedzie z najbliższym shipem HALO.
- **Delegacja do CORE (korekta właściciela 2026-12-16 01:30):**
  zadanie Brain a83ae1ce-2c95-46a0-8626-86abd4c28c0c („weryfikacja
  kontrastów LUMLIST") zakończyło się formalnie `done`, ale findings
  to dwa `step_error (provider): unknown`, `producer_model: null` —
  CORE analizy NIE wykonał (szablon market-scan nie ma kroku
  rachunkowego). Liczby zweryfikował deterministycznie wykonawca
  (te same kryteria; wyniki w §3/§4 i w testach trzech repozytoriów).
  Feedback o porażce zapisany do CORE (5624752a-5267-4596-90b3-
  68fb8fb4db8a) z wnioskiem: zadania rachunkowe potrzebują kroku
  narzędziowego w piramidzie, nie kroków providerowych.

## 6. Znany dryf poza zakresem (uczciwie)

Lustro kolorów semantycznych w CORE (`identity.ts`: success `#177245` itd.)
różni się wartościami od rejestru kanonicznego SALDO (`#136f2f` itd.).
Przyrost tego nie rusza (zmiana semantyki CORE wymagałaby osobnej decyzji
i przebudowy testów projekcji CSS); odnotowane jako dług do osobnego,
punktowego wyrównania — zgodnie z D7 (tylko poprawki punktowe).
