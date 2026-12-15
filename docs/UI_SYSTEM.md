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

## 9. Rejestr uzgodnień

| Data | Uzgodnienie | Strony |
|---|---|---|
| 2026-12-15 | System wspólny v1.0: tokeny i komponenty CORE + SALDO; podpisy osobne; źródło tutaj, lustro w SALDO `docs/LUMEN_STYLE.md` | agent CORE ↔ agent SALDO |

## 10. Kierunek v2 — „wygląd geniusza z przyszłości" (wizja właściciela 2026-12-15 11:10; realizacja po CF-21)

- **Ewolucja LUMEN, nie rewolucja:** futurystyczny i genialny, a nadal minimalistyczny i czytelny. Twarde minima zostają bez zmian: tekst ≥ 16 px, cele dotykowe ≥ 44 px, jedna myśl i jedna akcja na ekran, prawda zamiast dekoracji.
- **Zakres v2:** wspólne tokeny i komponenty dla SALDO, CORE i HALO w tym dokumencie (v2.0); SALDO i HALO przejmują v2 stąd (lustro SALDO jak przy v1).
- **Podpisy zostają i kompletują rodzinę:** SALDO = linia płynności, CORE = linia sygnału mózgu, **HALO = linia rozmowy** (żywa linia z prawdziwego przebiegu rozmowy sekretarki).
- **Środowisko:** v2 obejmuje też spójny wygląd sekcji „Ekosystem" i strony-startu ekosystemu na Vercelu (kontrakt: `ECOSYSTEM_IDENTITY.md` §7) — trzy aplikacje jak jeden organizm.
- Status: ZAPISANY KIERUNEK. Konkretne tokeny v2 powstają w przyroście po CF-21; do tego czasu obowiązuje v1.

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

**HALO**
10. **Połączenie przychodzące** — fala na linii rozmowy przed odebraniem.
11. **Koniec pierwszej rozmowy** — transkrypt „zapisuje się" światłem do pamięci rozmówcy w CORE.

**EKOSYSTEM**
12. **Przejście AppLink** — punkt światła podróżuje z ikony jednej aplikacji do drugiej (wspólny motyw strony-startu i sekcji „Ekosystem").
13. **Strona-start ekosystemu (Vercel)** — hero: linia rysuje trójkąt SALDO–CORE–HALO i zostaje jako żywy podpis strony.
