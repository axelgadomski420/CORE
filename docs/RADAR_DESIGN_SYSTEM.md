# RADAR — Design System i UX

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [BLUEPRINT](RADAR_PRODUCTION_BLUEPRINT.md) · [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [API](RADAR_API.md) |

## Spis treści
1. Kierunek wizualny i tokeny
2. Zasady UX
3. Ekrany i nawigacja
4. Komponenty kluczowe
5. Stany: loading/empty/error/offline
6. Dostępność WCAG 2.2 AA
7. PWA: instalacja, platformy, ograniczenia iOS
8. i18n PL/EN, motyw systemowy
9. Kryteria akceptacji UI

Inspiracje jakości (nie kopiowanie interfejsów): precyzja Apple, prostota Linear, organizacja Arc, czytelność narzędzi researchowych, nowoczesne interfejsy AI.

## 1. Kierunek wizualny i tokeny

| Token | Rola |
|---|---|
| Obsidian | tryb ciemny: głęboka czerń/grafit, warstwy szkła, precyzyjne cienie |
| Pearl | tryb jasny: chłodna biel, srebrne separatory |
| Muse Violet | akcent inteligencji: NEXUS, akcje AI, postęp misji |
| Signal Green | status potwierdzony: verified, connected, zakończone z dowodem |
| (statusowe) | bursztyn = wymaga uwagi/approval, czerwień = błąd/contradicted, szarość = disabled/unverified |

Tokeny jako CSS variables w `packages/ui`: kolory semantyczne (bg, surface, surface-muted, text, muted, border, accent, on-accent, success, warning, danger, focus), typografia (skala, wagi, tabular numbers dla kosztów), spacing, radius, cienie, motion (czasy/krzywe, `prefers-reduced-motion`). Kontrast każdej pary tekst/tło ≥ 4.5:1 (AA) w obu motywach — test automatyczny tokenów. Ikony: własny zestaw SVG (nie emoji jako system ikon), spójna grubość linii, `currentColor`.

Subtelne szkło i głębia tylko tam, gdzie nie szkodzi czytelności i wydajności słabych urządzeń; blur z fallbackiem i wyłączeniem przy reduced-transparency/wydajności.

## 2. Zasady UX

- Mobile-first, brak poziomego scrollowania, brak przeładowania; najważniejsze działanie zawsze w zasięgu kciuka / skrótu klawiatury.
- Natychmiastowa reakcja UI (optymistyczne stany tylko tam, gdzie bezpieczne; operacje kosztowe/zewnętrzne nigdy optymistycznie „udane”).
- Długie zadania: czytelny status, postęp, koszt na bieżąco, anulowanie; błędy prostym językiem z następnym krokiem.
- Brak niepotrzebnych modali i dekoracyjnych przycisków; każdy przycisk działa albo jest jawnie disabled z powodem (np. „Brave: brak klucza — skonfiguruj w Źródłach”).
- Statusy uczciwe: `verified` tylko z dowodem, provider `disabled` widoczny, koszt szacowany vs rzeczywisty rozróżniony, data publikacji nieznana = „data nieznana”.
- Klawiatura: pełna obsługa, widoczny focus, skróty (np. `/` szukaj, `Esc` zamknij/anuluj dialog), paleta komend jako opcja desktop.

## 3. Ekrany i nawigacja

| Ekran | Zawartość |
|---|---|
| RADAR HOME | pole inteligentnego wyszukiwania, NEXUS, ostatnie projekty/wyszukiwania, monitoring i alerty, skróty modułów, aktywne misje, szybkie działania, status usług/źródeł |
| Wyniki SEARCH | lista z provenance (provider, domena, data, primary/secondary), składowe rankingu, filtry kategorii/providera/daty, podgląd źródła |
| Czytnik źródła (Browser Experience) | wyekstraktowana treść, metadane, hash, link do oryginału (systemowe otwarcie), capture do projektu, cytowanie |
| Misja (NEXUS) | cel, plan, agenci, źródła, budżet/koszt, postęp SSE, approval, anulowanie, historia kroków |
| Raport | wnioski, claims ze statusami weryfikacji, cytowania do fragmentów, sprzeczności, eksport |
| Projekty / Knowledge | pamięć typowana, provenance, wyszukiwanie FTS/semantyczne, relacje encji |
| Watch | monitoringi, harmonogram, koszt, alerty z diff |
| Social | własne konta, drafty ASSIST, kolejka akceptacji |
| Onion | publiczne źródła, klasyfikacja, limity, kill switch (Faza 6) |
| Control Center (użytkownik) | konektory, budżety, zużycie, sesje, MFA, eksport/usunięcie, kill switch |
| Control Center (admin) | użytkownicy, organizacje, konektory, modele/routing, koszty, agenci, misje, kolejki, błędy, źródła, bezpieczeństwo, eksperymenty, audyt, wdrożenia, monitoring usług — bez zbędnej treści prywatnej użytkowników |

Nawigacja: dolny pasek na mobile (Home, Search, Misje, Watch, Więcej), sidebar na desktop; stan nawigacji zachowywany, deep-linki do misji/raportów/źródeł.

## 4. Komponenty kluczowe

SearchField (tekst/link/dokument/obraz/głos jeśli dostępny, kontekst projektu), MissionCard (status, postęp, koszt, anuluj), SourceCard (provenance), ClaimBadge (status weryfikacji), ProviderStatus, BudgetMeter, ApprovalCard (co/gdzie/koszt/dane/nieodwracalność), DiffView, EmptyState, ErrorState, Skeleton, Toast (tylko potwierdzenia, nie błędy krytyczne), DataTable responsywna (karty na mobile).

Każdy komponent: stany default/hover/focus/active/disabled/loading/error, warianty Obsidian/Pearl, test wizualny i a11y.

## 5. Stany: loading/empty/error/offline

- Skeleton zamiast spinnera przy listach; postęp misji ze zdarzeń SSE, nie animacja udająca postęp.
- Empty: wyjaśnia, dlaczego pusto i jaka jest następna akcja (np. „Brak konektorów web search — działają rejestry PL i RSS; dodaj klucz Brave/Tavily/Exa”).
- Error: prosty język, kod błędu dla wsparcia, retry gdy sensowny, zachowane dane formularza.
- Offline: banner, zakres dostępny offline (cache projektów/raportów), kolejka zapytań do wysłania, synchronizacja po powrocie sieci z wynikiem.

## 6. Dostępność WCAG 2.2 AA

Cel jakościowy AA: kontrast, focus widoczny i logiczna kolejność, cele dotykowe ≥ 24×24 px (AA 2.2) z preferencją większych, etykiety i aria dla statusów/postępu (live regions dla misji i alertów, bez zalewania), obsługa czytników ekranu, reduced motion, skalowanie tekstu do 200% bez utraty funkcji, brak informacji przekazywanej samym kolorem (status = kolor + ikona + tekst). Testy: automatyczne (axe lub odpowiednik — wybór Faza 2) + ręczne przejście klawiaturą i czytnikiem dla ścieżek krytycznych.

## 7. PWA: instalacja, platformy, ograniczenia iOS

- Manifest, ikony, splash, `display: standalone`, Workbox: precache shella, runtime cache statycznych assetów, strategia offline dla odczytów; aktualizacje z komunikatem i bezpiecznym przeładowaniem (nie w trakcie misji bez zapisu stanu).
- Platformy: iPhone, iPad, Android, Windows, macOS, Linux — responsywne breakpointy, dotyk i mysz/klawiatura.
- iOS uczciwie: instalacja ręczna „Dodaj do ekranu głównego” z instrukcją (brak `beforeinstallprompt`), Web Push tylko z ekranu głównego iOS 16.4+ po geście użytkownika, brak Background/Periodic Sync (sync foreground), brak Bluetooth/NFC/USB. UI nie obiecuje funkcji niedostępnych na platformie — wykrywa i wyjaśnia.
- Słabe urządzenia: budżet JS i obrazów mierzony w CI (limity ustalamy po pierwszym buildzie Fazy 2), code splitting per moduł, lazy loading raportów/wykresów.

## 8. i18n PL/EN, motyw systemowy

PL/EN od startu, język systemowy domyślnie, przełącznik w ustawieniach; formaty dat/liczb/walut per locale; treści źródeł nie tłumaczymy bez oznaczenia tłumaczenia. Motyw: systemowy domyślnie, Obsidian/Pearl ręcznie; preferencja zapisywana per użytkownik i lokalnie (brak błysku złego motywu przy starcie).

## 9. Kryteria akceptacji UI

1. Ścieżki krytyczne (szukaj → źródło → misja → approval → raport) przechodzą E2E mobile + desktop.
2. Brak poziomego scrolla na szerokościach testowych; brak przycisków bez działania (audyt UI w teście).
3. Kontrast tokenów AA, focus widoczny, reduced motion respektowane.
4. Stany empty/error/offline istnieją dla każdego ekranu listowego.
5. Status providera i koszt widoczne tam, gdzie operacja kosztuje lub zależy od konektora.
