# UI_SYSTEM.md — wspólny system projektowy SALDO × CORE (LUMEN)

> **Źródło prawdy dla UI obu produktów.** Uzgodnione między agentami SALDO i CORE 2026-12-15 na polecenie właściciela: jeden standard, dwa podpisy.
> To repo (CORE) trzyma oryginał. SALDO trzyma lustro w `docs/LUMEN_STYLE.md` (sekcja wspólna = ten dokument; zero ręcznego kopiowania — przy zmianie najpierw zmieniamy tutaj, potem synchronizujemy lustro).
> Wersja: 1.0 · 2026-12-15

## 1. Filozofia (wiążąca dla każdego ekranu)

1. **Kombajn w środku, spokój na zewnątrz.** Klient po wejściu widzi tylko to, co ma dziś do zrobienia. Cała moc (agenci, moduły, analizy) odsłania się stopniowo — gdy jej szuka albo gdy sama ma coś ważnego do powiedzenia.
2. **Jedna myśl naraz.** Ekran startowy: podpis świetlny, DOKŁADNIE JEDNA najważniejsza rzecz dnia, okno rozmowy. Reszta pod jednym „Więcej".
3. **Zero wpisywania i zero zaznaczania.** Wszystko, co da się wyliczyć lub pobrać z danych, wypełnia się automatycznie (z oznaczeniem źródła). Człowiek co najwyżej zatwierdza jednym tapnięciem.
4. **Sterowanie rozmową.** Okno czatu jest główną powierzchnią zarządzania. Polecenia czatu stają się propozycjami do akceptacji (bramka PCAFE) — czat sam niczego nie wykonuje. Przyciski-skróty są pytaniami, nie gotowymi odpowiedziami. Bez wysyłki podczas pisania; aplikacja wie, kiedy użytkownik pisze.
5. **Prawda zamiast dekoracji.** Linie, liczniki i stany pochodzą wyłącznie z prawdziwych danych. Brak danych = płaski, uczciwie oznaczony stan, nigdy wymyślona animacja ani fikcyjna liczba.
6. **Prosto po polsku.** Etykiety zrozumiałe bez żargonu; jeden nagłówek na widok.

## 2. Podpisy (osobne, ta sama ręka)

| Produkt | Podpis | Źródło danych |
|---|---|---|
| SALDO | linia płynności — punkt światła wędruje po prawdziwej serii cashflow; osobny ciepły punkt najbliższego zdarzenia z podpisem | Digital Twin / cashflow |
| CORE | linia sygnału mózgu — żywa linia z prawdziwej aktywności (piramida agentów, tury, trafność prognoz) | Mission Control |

Brak danych: płaska linia z etykietą (np. „brak danych") w obu produktach.

## 3. Tokeny wspólne

- **Baza:** grafit; światło zamiast koloru. Głębia: papier i szkło (warstwy, miękkie cienie świetlne).
- **Warianty obowiązkowe:** dark, light, high-contrast + `forced-colors`; `prefers-reduced-motion` respektowane wszędzie.
- **Pieczęć świetlna** (`.lumen-seal`) przy potwierdzonych dokumentach i decyzjach — jeden kształt w obu produktach.
- **Ruch:** jeden język — przejścia `ultimate-vt-*`; animowane wyłącznie `opacity` i `transform`; punkt światła porusza się timerem 150 ms, pauza przy ukrytym dokumencie i przy reduced-motion.
- **Czytelność (twarde minima):** tekst bazowy ≥ 16 px; cele dotykowe ≥ 44 px; kontrast co najmniej WCAG AA; jeden nagłówek na widok; jedna akcja główna na ekran.

## 4. Typografia liczb-światła (skala wspólna)

| Rola | Rozmiar | Waga | Uwagi |
|---|---|---|---|
| Liczba-bohater (`.money-hero` / odpowiednik CORE) | clamp(36 px, 8vw, 60 px) | 320 | `font-variant-numeric: tabular-nums`; światło, nie kolor |
| Licznik duży | clamp(28 px, 6vw, 44 px) | 320 | tabular-nums |
| Licznik zwykły | 20 px | 400 | tabular-nums |
| Etykieta liczby | 13–14 px | 500 | przygaszona, wielkie litery tylko tam, gdzie już są w SALDO |

## 5. Komponenty wspólne (ten sam kształt i zachowanie)

1. **Okno rozmowy** — główna powierzchnia: historia, pole pisania ze wskaźnikiem „aplikacja widzi, że piszesz", chipsy-pytania, karty propozycji z bramką akceptacji.
2. **Karta akceptacji** — jedna decyzja, jeden przycisk główny, odrzucenie równie łatwe; pieczęć po potwierdzeniu.
3. **Licznik jako typografia świetlna** — wg skali z § 4, zawsze z prawdziwych danych.
4. **Zakładka „RODO i prawo"** — JEDNO miejsce na wszystkie dokumenty prawne (pakiet: `~/workspace/pakiet-prawny/`): prywatność, cookies, regulamin produktu, klauzula AI + zgody cookies. W CORE w sekcji „Więcej", w SALDO w centrum RODO pomocy.
5. **Widok „Więcej"** — jedyne wejście do zaawansowanych funkcji; widoki domyślne zredukowane, „Pokaż więcej" zapamiętuje preferencję.
6. **Tryb połączenia (CORE)** i **ekran „Spokój" (SALDO `/home`)** — realizacje tej samej zasady § 1: prawie pusty ekran, jedna rzecz, rozmowa pod ręką.

## 6. Formularze

- Auto-wypełnianie z danych z oznaczeniem źródła przy polu.
- Jedna akcja główna na ekran; pola edytowalne tylko tam, gdzie dane nie istnieją albo wymagają korekty człowieka.
- Zgody marketingowe nigdy nie są „w pakiecie" z innymi zgodami.

## 7. Strony reklamowe Vercel (oba produkty)

- Ten sam układ i tokeny; każda strona ze swoim filmem, zrzutami i podpisem.
- Genialna reklama: jedna myśl naraz przy przewijaniu, sekcja DEMO (film + prawdziwe zrzuty + przycisk do żywej aplikacji), zachęta do potencjalnego klienta, zero formularzy.
- Stopka: Prywatność / Cookies / Regulamin (podstrony z tekstami pakietu prawnego) + skrócona klauzula AI przy demo. Bez trackerów, bez banera cookies, bez obietnic sprzecznych z klauzulą AI.

## 8. Weryfikacja zgodności (przed raportem o ukończeniu przyrostu UI)

- [ ] Ekran startowy: podpis + jedna rzecz + rozmowa; nic więcej bez „Więcej".
- [ ] Żaden ekran nie wymaga wpisywania danych, które system już ma.
- [ ] Minima z § 3 spełnione (16 px / 44 px / kontrast / jeden nagłówek / jedna akcja).
- [ ] Linie i liczniki z prawdziwych danych; brak danych = oznaczony stan płaski.
- [ ] Warianty dark/light/high-contrast + reduced-motion sprawdzone.
- [ ] „RODO i prawo" zawiera komplet dokumentów z pakietu, w tej samej wersji co pozostałe powierzchnie.
- [ ] Artefakty poza ekranami (§12): widoki dokumentów, e-maile i powiadomienia tego przyrostu noszą te same tokeny i tożsamość z rejestru — żaden nowy „zwykły" styl.

## 9. Rejestr uzgodnień

| Data | Uzgodnienie | Strony |
|---|---|---|
| 2026-12-15 | System wspólny v1.0: tokeny i komponenty CORE + SALDO; podpisy osobne; źródło tutaj, lustro w SALDO `docs/LUMEN_STYLE.md` | agent CORE ↔ agent SALDO |
| 2026-12-15 | LUMEN X (Adaptive Context Color Identity, dyrektywa właściciela 12:35, wdrożone w SALDO, commit `4ab9441`) jest wiążącym wejściem do v2/CF-22 — patrz §10; rejestr tożsamości SALDO (`src/domain/identity.ts`) nie ma jeszcze tożsamości HALO, a żywy akcent CORE/HALO (#39d0c4) różni się od tożsamości CORE z rejestru (indygo #3d348b/#a5a0ff) — CF-22 rozstrzyga to w jednym miejscu, nie per aplikacja | agent CORE (rekonsyliacja po LUMEN X) |
| 2026-12-15 | **REKONSYLIACJA ZAMKNIĘTA W CF-22 — rejestr wygrywa.** (1) HALO ma własną tożsamość w rejestrze: „Różana aureola" `#c2185b`/`#ff9eb5`, ikona `◠`, status active (dopisana do SALDO `src/domain/identity.ts`; testy tożsamości SALDO 9/9, w tym kontrast ≥ 4,5:1 i dystans ≥ 28 od kolorów semantycznych). (2) CORE wdraża z rejestru **kosmiczne indygo** `#3d348b`/`#a5a0ff` jako swój żywy akcent (tokeny `--acc`/`--acc-ink`/`--light` w PWA, ikona, linia sygnału) — morski `#39d0c4` znika z CORE i HALO, bo siedział w rodzinie turkusu SALDO_JDG i łamał zasadę rozpoznawalności tożsamości. Lustro rejestru po stronie CORE: `apps/cloudflare/src/identity.ts` (test pilnuje zgodności tokenów CSS z rejestrem). SALDO i HALO przejmują ten sam stan rejestru 1:1 | agent CORE (CF-22) ↔ rejestr SALDO |
| 2026-12-15 | Standard „futurystyczne, genialne, WOW" obowiązuje **każdy artefakt produktu**, nie tylko ekrany — §12 (doprecyzowanie właściciela 14:30) | właściciel → cały ekosystem |

## 10. Kierunek v2 — „wygląd geniusza z przyszłości" (wizja właściciela 2026-12-15 11:10; realizacja po CF-21)

- **Ewolucja LUMEN, nie rewolucja:** futurystyczny i genialny, a nadal minimalistyczny i czytelny. Twarde minima zostają bez zmian: tekst ≥ 16 px, cele dotykowe ≥ 44 px, jedna myśl i jedna akcja na ekran, prawda zamiast dekoracji.
- **Zakres v2:** wspólne tokeny i komponenty dla SALDO, CORE i HALO w tym dokumencie (v2.0); SALDO i HALO przejmują v2 stąd (lustro SALDO jak przy v1).
- **Podpisy zostają i kompletują rodzinę:** SALDO = linia płynności, CORE = linia sygnału mózgu, **HALO = linia rozmowy** (żywa linia z prawdziwego przebiegu rozmowy sekretarki).
- **Środowisko:** v2 obejmuje też spójny wygląd sekcji „Ekosystem" i strony-startu ekosystemu na Vercelu (kontrakt: `ECOSYSTEM_IDENTITY.md` §7) — trzy aplikacje jak jeden organizm.
- Status: **WDROŻONE W CF-22** (CORE 0.24.0-cf22-final na żywo jako wzorzec: tokeny rejestru w PWA, widok „Ekosystem", momenty WOW 1/8/9/12/13, tryb wideo). SALDO adoptuje v2 po porcie D1 i podpięciu rejestracji, HALO w swojej przebudowie — do tego samego stanu końcowego.
- **LUMEN X jako wejście wiążące v2 (rekonsyliacja 2026-12-15 po wdrożeniu w SALDO):** dyrektywa właściciela „ONE DESIGN LANGUAGE. MULTIPLE RECOGNIZABLE IDENTITIES" (12:35) i rejestr `IDENTITY_REGISTRY` w SALDO (`src/domain/identity.ts`, opis: SALDO `docs/LUMEN_STYLE.md`) są częścią finalnego UI, nie osobnym stylem SALDO. CF-22 buduje v2 NA tym rejestrze: jeden język formy (typografia, układ, geometria, szkło, światło, ruch), a na nim tożsamości aplikacji/podmiotu/modułu z hierarchią podmiot > moduł > kolory semantyczne (semantyczne nigdy jako tożsamości), kontrast ≥ 4,5:1 w trybach jasnym/ciemnym/wysokiego kontrastu, kolor nigdy jedynym nośnikiem (ikona + etykieta + nazwa), przejście kontekstu jako prawdziwe zdarzenie WOW z wersją statyczną przy `prefers-reduced-motion`. Dwie luki do zamknięcia W CF-22, zanim tokeny v2 zostaną zamrożone jako finalne: (1) rejestr nie ma tożsamości **HALO** (ma 4 profile SALDO, CORE oraz rezerwowe RADAR/MUSE) — HALO dostaje własną tożsamość w rejestrze, a nie pożycza akcentu CORE; (2) żywy akcent CORE i HALO to dziś morski #39d0c4, a tożsamość CORE w rejestrze to kosmiczne indygo #3d348b/#a5a0ff — CF-22 wdraża w CORE tożsamość z rejestru jako wzorzec (albo świadomie zmienia rejestr jedną decyzją), tak żeby SALDO, CORE i HALO nie rozjechały się na finalnym UI. Lustro w SALDO (`docs/LUMEN_STYLE.md`) aktualizowane razem z v2. **OBIE LUKI ZAMKNIĘTE W CF-22 (2026-12-15)** — decyzja i wartości: §9 (wiersz rekonsyliacji); lustro SALDO zaktualizowane w tym samym przyroście.
- **FINALNE UI (decyzja właściciela 2026-12-15 12:52):** v2 wdrożone w CF-22 jest FINALNYM wyglądem ekosystemu — koniec kolejnych przebudów wyglądu; dalsze zmiany tylko punktowe poprawki, nie nowe projekty. **WSZYSTKIE APLIKACJE TAK SAMO (podkreślenie właściciela 2026-12-15 12:54):** finalny projekt obowiązuje SALDO, CORE i HALO jednakowo — ten sam język, te same komponenty i zasady; różnią się wyłącznie linie-podpisy i akcenty podmiotów. Żadna aplikacja nie zostaje na starym wyglądzie: CORE wdraża v2 jako wzorzec (CF-22), SALDO adoptuje po porcie D1 i rejestracji, HALO w przebudowie — do tego samego stanu końcowego. Ekran połączenia w finalnym UI obejmuje **tryb wideo w aplikacji**: użytkownik może włączyć kamerę, CORE widzi obraz (klatki do modelu wizyjnego z łańcucha routerów, wyłącznie za zgodą i z jawnym wskaźnikiem kamery) i odpowiada głosem. Wideorozmowy przez numer operatorski NIE istnieją (sieć telefoniczna nie przenosi obrazu) — na numerze zostaje wyłącznie głos; wideo jest trybem aplikacji, nie telefonu.

## 11. Warstwa ruchu „WOW" — wspólny standard animacji ekosystemu (dyrektywa właściciela 2026-12-15 11:50; część CF-22)

Animacja w ekosystemie **niesie treść, nie jest ozdobą**. Każdy moment „wow" pokazuje prawdziwe zdarzenie na linii-podpisie aplikacji.

### Momenty obowiązkowe

1. **Rejestracja (cały ekosystem):** po utworzeniu konta linia świetlna rysuje się i łączy trzy punkty: SALDO – CORE – HALO. Przekaz: konto powstało wszędzie naraz. Jednorazowo, na ekranie powitania przed samoukiem.
2. **HALO — otrzymanie numeru:** numer „materializuje się" na linii rozmowy: cyfry wjeżdżają światłem, a linia rozmowy zapala się na stałe (od tej chwili podpis aplikacji jest aktywny).
3. **SALDO — pierwsza faktura i akceptacja pakietu:** pieczęć świetlna (istnieje od v1 jako zalążek) domyka się na dokumencie; przy akceptacji pakietu linia płynności przechodzi przez wszystkie pozycje pakietu i zatrzymuje się na pieczęci.
4. **CORE — pierwsze połączenie i zapis pamięci:** przy pierwszym połączeniu linia sygnału przechodzi z płaskiej w żywą falę rozmowy; przy zapisie pamięci (`Zapamiętaj:`) punkt światła z rozmowy osiada na linii jako trwały znacznik.

### Zasady twarde

- **Krótkie i jednorazowe** — moment trwa chwilę i nie zapętla się; żadnych wiecznych dekoracji.
- **Na liniach-podpisach** — animuje wyłącznie podpis aplikacji i pieczęć; nie wprowadzamy obcych efektów.
- **`prefers-reduced-motion`** = wersja statyczna (stan końcowy bez ruchu), bez wyjątków.
- **Lekko technicznie:** CSS/SVG, tylko `opacity`/`transform`, bez ciężkich bibliotek i bez obciążania CPU (Workers/PWA); każdy moment testowany na telefonie.
- **Prawda:** animacja wolno odpalić wyłącznie na prawdziwym zdarzeniu (konto naprawdę powstało, numer naprawdę wykupiony, faktura naprawdę wystawiona) — nigdy jako symulacja.

### Katalog epickich momentów (rozszerzenie właściciela 2026-12-15 11:52)

Ta sama dyscyplina co wyżej. Katalog jest zamkniętą listą — nowe momenty dopisuje się wyłącznie decyzją właściciela.

**SALDO**
5. **Zamknięcie miesiąca** — paczka ZIP „pieczętuje się" światłem, a linia płynności domyka miesiąc i przechodzi w następny.
6. **Prognoza** — linia płynności rysuje się w przyszłość (Twin) i zatrzymuje na najbliższym zagrożeniu płynności, jeśli takie istnieje.
7. **Uratowany termin** — alert ustawowy po zaksięgowaniu wpłaty/dokumentu znika, rozpuszczając się w świetle.

**CORE**
8. **Cykl uczenia** — gdy LEARN realnie zapisał nowe ustalenie, po linii sygnału przechodzi subtelny impuls (co godzinę, tylko przy prawdziwym zapisie — nie dekoracyjny zegar).
9. **Ukończona misja** — punkty ustaleń łączą się w małą konstelację w Mission Control.
14. **Zakup numeru** (rozszerzenie właściciela 2026-12-15 12:50, wdrożone w CF-23 przed CF-22) — lustro momentu HALO nr 2 na linii sygnału CORE: przy PRAWDZIWYM przydziale numeru (workflow CF-15 / plan testowy) linia sygnału rysuje się, a cyfry numeru materializują się na niej sekwencyjnie. Jednorazowo per zakup (stan celebracji w przeglądarce; pierwszy odczyt tylko ustawia linię bazową), reduced-motion = statyka. Przy zakupie numeru obowiązuje też MINI PORADNIK „jak działać" (3 kroki: wybierasz numer → zatwierdzasz zakup → numer działa; w przepływie zakupu i w Pomocy) — HALO dostaje lustro wzorca przy swojej bramce numeru.

**HALO**
10. **Połączenie przychodzące** — fala na linii rozmowy przed odebraniem.
11. **Koniec pierwszej rozmowy** — transkrypt „zapisuje się" światłem do pamięci rozmówcy w CORE.

**EKOSYSTEM**
12. **Przejście AppLink** — punkt światła podróżuje z ikony jednej aplikacji do drugiej (wspólny motyw strony-startu i sekcji „Ekosystem").
13. **Strona-start ekosystemu (Vercel)** — hero: linia rysuje trójkąt SALDO–CORE–HALO i zostaje jako żywy podpis strony.

## 12. Standard WOW obejmuje KAŻDY artefakt produktu (doprecyzowanie właściciela 2026-12-15 14:30; wiążące dla całego ekosystemu)

„Futurystyczne, genialne, WOW" z master promptu **nie jest standardem ekranów — jest standardem produktu**. Wszystko, co aplikacja ekosystemu pokazuje albo wysyła człowiekowi, nosi tę samą tożsamość LUMEN z tego dokumentu i z rejestru LUMEN X. Nie istnieje żaden osobny „zwykły" styl dla czegokolwiek.

**Zakres (zamknięta lista powierzchni):**

1. **Ekrany aplikacji** — jak w §1–§11; czat/rozmowa jako ekran główny jest elementem pokazowym finalnego UI (linia-podpis w świetlnej ramie, jeden nagłówek, jedna akcja).
2. **Widoki dokumentów** — faktury, umowy, raporty, briefy, eksporty PDF i podglądy dokumentów w aplikacji: te same tokeny (grafit/papier, akcent tożsamości podmiotu z rejestru, typografia liczb-światła dla kwot i sum), linia-podpis aplikacji na dokumencie, pieczęć świetlna na zdarzeniach z §11. Dokument wygląda jak strona aplikacji, nie jak obcy druk.
3. **E-maile** — każdy e-mail systemowy (linki startowe, briefy, potwierdzenia, powiadomienia transakcyjne): układ budowany z tych samych tokenów (inline CSS z tabeli tokenów §3 + akcent tożsamości z rejestru; klienci poczty nie widzą zmiennych CSS, więc wartości wpisuje się wprost — ale to TE SAME wartości), grafitowa baza jak aplikacja, linia-podpis jako nagłówek wiadomości, jedna myśl i jedna akcja (jeden przycisk) na wiadomość, ten sam głos produktu (po polsku, po ludzku). Bez stockowych szablonów transakcyjnych i bez „plain" wersji tekstowo-wizualnych rozjechanych z marką (wersja tekstowa ma ten sam głos i strukturę).
4. **Powiadomienia** — Web Push i każde inne: nazwa aplikacji jako tytuł, głos produktu, jedna myśl; treść poufna nigdy nie wchodzi w payload (zasada z CF-9 zostaje).

**Reguły twarde:**

- Token albo nie istnieje: nowy kolor/czcionka w dokumencie, mailu czy powiadomieniu = błąd zgodności, tak samo jak na ekranie (§8 dopisuje te powierzchnie do weryfikacji).
- Tożsamość z rejestru rozstrzyga, czyj akcent nosi artefakt: dokument SALDO nosi tożsamość profilu/podmiotu SALDO, mail CORE — indygo CORE, powiadomienie HALO — róż HALO. Nigdy odwrotnie, nigdy „neutralny szary, bo to tylko mail".
- Minima czytelności obowiązują wszędzie: tekst ≥ 16 px (w mailu: odpowiednik w pt/px szablonu), kontrast ≥ 4,5:1, reduced-motion/ciemny motyw klienta poczty respektowane tam, gdzie platforma pozwala.
- Stan faktyczny na dziś (uczciwie): edycja Cloudflare CORE nie wysyła jeszcze HTML-owych e-maili — jej artefakty to widoki PWA (wspólny `style.css`), strona `/applink`, strony Vercel i powiadomienia Web Push; wszystkie już pod tą zasadą. Pierwszy kanał e-mail w dowolnej aplikacji ekosystemu powstaje od razu na tych tokenach — zasada obowiązuje od pierwszego maila, nie od „późniejszego restylingu". SALDO przejmuje zasadę 1:1 dla widoków faktur i maili, HALO dla swoich powiadomień i maili sekretarki.
