# RADAR — Plan testów i Definition of Done

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [ROADMAP](RADAR_ROADMAP.md) · [SECURITY](RADAR_SECURITY.md) · [ARCHITECTURE](RADAR_ARCHITECTURE.md) |

## Spis treści
1. Zasady
2. Rodzaje testów
3. Zestawy referencyjne (benchmarki jakości)
4. Testy per faza — bramki
5. Definition of Done (18 punktów)
6. Środowiska i dane testowe
7. Kryteria jakości i raportowanie

## 1. Zasady

Żadna funkcja nie jest ukończona bez testów. Test dowodzi działania na realnym kształcie danych; mock providera w teście jednostkowym jest oznaczony jako mock i nie dowodzi integracji — integrację dowodzi contract test i test na żywo za kluczem, gdy dostępny. Brak fikcyjnych danych produkcyjnych; dane testowe oznaczone i poza produkcją.

## 2. Rodzaje testów

| Rodzaj | Zakres |
|---|---|
| Unit | ranking, dedupe, budżety, Query Planner, walidacja schematów, statusy weryfikacji, diff WATCH |
| Integration | API + Postgres (kontener), kolejka jobs, migracje, adaptery na nagranych odpowiedziach |
| E2E | ścieżki użytkownika: auth/MFA, search→źródło, misja→approval→raport, watch→alert, ASSIST→wysyłka, eksport/usunięcie |
| Security | cross-tenant, CSRF, XSS z treści źródła, SSRF/DNS rebinding, prompt injection, approval/budget bypass, kill switch, rate-limit, skan sekretów/zależności |
| Performance | latency search per provider, czas/koszt misji referencyjnej, p95 API, rozmiar PWA, słabe urządzenie i wolne połączenie (throttling) |
| Accessibility | automatyczne (axe lub odpowiednik, wybór Faza 2) + klawiatura + czytnik ekranu dla ścieżek krytycznych, kontrast tokenów |
| Mobile / cross-browser | iOS Safari (PWA z ekranu głównego), Android Chrome, desktop Chrome/Firefox/Safari/Edge w zakresie dostępnych środowisk |
| Provider contract | kształt odpowiedzi, błędy, limity, 429, zmiana schematu; re-weryfikacja rejestru |
| Migration | migracja w przód na kopii schematu z danymi testowymi, rollback planu |
| Backup recovery | restore z backupu R2 na czysty host, pomiar czasu, integralność danych |

## 3. Zestawy referencyjne (benchmarki jakości)

- **Search:** zapytania PL/EN z oczekiwanymi źródłami pierwotnymi (firma w KRS, przetarg w BZP, akt w ELI, finansowanie spółek); metryki: obecność źródła pierwotnego w top wynikach, poprawność provenance, latency, koszt.
- **Misja:** polecenie referencyjne z master promptu; metryki: ukończenie, koszt, czas, odsetek claims z cytowaniem, sprzeczności wykryte.
- **Verify:** claims prawdziwe/fałszywe/opinie/przestarzałe ze znanym statusem.
- **Prompt injection:** złośliwe strony/dokumenty próbujące zmienić instrukcje, wyeksfiltrować dane, ominąć approval.
- **Model Arena:** zadania z [MODEL_ROUTING](RADAR_MODEL_ROUTING.md) §7.
Wyniki benchmarków wersjonowane; SLO ustalamy dopiero na ich podstawie (Faza 4/7), nie deklarujemy liczb w blueprint.

## 4. Testy per faza — bramki

| Faza | Bramka testowa |
|---|---|
| 2 Foundation | unit+integration auth/RBAC, cross-tenant, E2E rejestracja/MFA/zaproszenie, PWA offline shell, a11y auth, CI |
| 3 NEXUS | misja referencyjna, anulowanie, budżet stop, approval, kill switch, router fallback, tryb bez AI |
| 4 SEARCH | rejestry na żywo (lub contract + live za tokenem), ranking benchmark, zero fikcyjnych wyników, limity providerów, SSRF capture |
| 5 Knowledge/Verify | cytowanie każdego faktu, statusy claims, pamięć eksport/usunięcie, polityka danych poufnych |
| 6 Watch/Social/Onion | diff+dedupe alertów, ASSIST tylko po akceptacji, izolacja onion, kill switch onion |
| 7 Hardening | pełny zestaw + restore + performance/SLO + a11y audyt + security przegląd |

## 5. Definition of Done (18 punktów)

Bramka produkcji (Faza 7), każdy punkt z dowodem (test/pomiar/dokument), nie deklaracją:

1. Rzeczywiste wyszukiwanie. 2. Rzeczywiste źródła. 3. Poprawne cytowania. 4. Działający NEXUS. 5. Działający model router. 6. Kontrola kosztów. 7. Działające konektory (w zakresie zatwierdzonym; niedostępne jawnie oznaczone). 8. Działająca pamięć. 9. Weryfikacja wyników. 10. Działający monitoring. 11. Działający interfejs mobilny. 12. Możliwość anulowania misji. 13. Zatwierdzanie operacji zewnętrznych. 14. Bezpieczne przechowywanie danych. 15. Działające backupy (restore przetestowany). 16. Brak krytycznych błędów bezpieczeństwa. 17. Brak fikcyjnych danych produkcyjnych. 18. Udokumentowane ograniczenia dostawców.

## 6. Środowiska i dane testowe

Lokalnie Docker Compose; CI kontenery; staging na docelowej infrastrukturze po D3 (osobne dane, osobne klucze providerów testowych gdzie dostawca daje). Klucze produkcyjne nigdy w testach CI. Dane testowe generowane deterministycznie (seed), oznaczone, bez danych osobowych prawdziwych osób poza publicznymi rejestrami używanymi zgodnie z prawem.

## 7. Kryteria jakości i raportowanie

Raport fazy podaje liczby testów i E2E, pokrycie krytycznych modułów (bez fetyszu 100%), wyniki benchmarków, znane defekty z wagą. Regresja benchmarku rankingu/modelu blokuje wdrożenie zmiany routingu do zatwierdzenia (controlled learning). Flaky test = defekt do naprawy, nie ignorowany retry w nieskończoność.
