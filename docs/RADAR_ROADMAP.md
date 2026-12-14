# RADAR — Roadmapa Faz 0–7

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [BLUEPRINT](RADAR_PRODUCTION_BLUEPRINT.md) · [TEST_PLAN](RADAR_TEST_PLAN.md) · [COST_ANALYSIS](RADAR_COST_ANALYSIS.md) |

## Spis treści
1. Zasady fazowania
2. Faza 0 — Audyt (wykonana)
3. Faza 1 — Blueprint (ten zestaw dokumentów)
4. Faza 2 — Foundation
5. Faza 3 — NEXUS
6. Faza 4 — SEARCH
7. Faza 5 — KNOWLEDGE / VERIFY / RESEARCH
8. Faza 6 — WATCH / SOCIAL / ONION
9. Faza 7 — Production hardening
10. Po każdej fazie: raport i GO/NO-GO

## 1. Zasady fazowania

MVP rekomendowane: Fazy 2–4 (decyzja D7). Każda faza kończy się testami, audytem, raportem, kosztem, ryzykami, kryteriami akceptacji i decyzją GO/NO-GO właściciela. Brak push/produkcji bez zatwierdzenia. Funkcja niedokończona nie wchodzi do UI jako atrapa — pokazuje status fazy/konektora.

## 2. Faza 0 — Audyt (wykonana 2026-12-14)

Repo puste i publiczne, zero kodu; zweryfikowane limity Cloudflare/Oracle/OpenRouter, ceny search API, ograniczenia Meta/iOS, rejestry PL. Wynik: [BLUEPRINT](RADAR_PRODUCTION_BLUEPRINT.md) §2–5.

**GO/NO-GO:** GO do blueprintu — wykonane.

## 3. Faza 1 — Blueprint (2026-12-14)

12 dokumentów w `docs/`, decyzje D1..D12, korekty założeń.

**Kryteria akceptacji:** dokumenty konkretne i implementowalne, fakty z datami i źródłami, ograniczenia nazwane, brak wymyślonych cen/wersji.
**GO/NO-GO:** zatwierdzenie właściciela (D12) + D1/D7 rozstrzygnięte lub świadomie odroczone.

## 4. Faza 2 — Foundation

Zakres: monorepo (pnpm workspaces, TypeScript, najnowsze stabilne zależności w dniu startu, lockfile, rejestr licencji), design system Obsidian/Pearl, PWA instalowalna (Workbox, offline shell), PL/EN, motyw systemowy, auth (rejestracja, logowanie, MFA TOTP, sesje/urządzenia, reset hasła, zaproszenia, RBAC), PostgreSQL + migracje identity/tenancy/audit/jobs, API szkielet z kontraktami i OpenAPI, CI (po D1), Docker Compose lokalnie, status providerów w HOME (rejestr seedowany faktami z blueprintu).

**Kryteria GO:** E2E rejestracja→MFA→organizacja→zaproszenie; testy cross-tenant; PWA instaluje się i działa offline w zakresie shella; CI zielone; brak sekretów w repo; a11y ścieżek auth.
**Ryzyka/koszt:** D1 (private/Workflows), D2 domena do stagingu; koszt 0 USD lokalnie.

## 5. Faza 3 — NEXUS

Zakres: orkiestrator i agent runtime (kontrakty 17 agentów, na start aktywne: ORCHESTRATOR, PLANNER, SEARCH-szkielet, VERIFY-szkielet, CRITIC, MEMORY-szkielet, SECURITY; reszta rejestrowana z jawnym statusem fazy), cykl misji z planem/approval/postępem SSE/anulowaniem, model router FREE-FIRST z katalogiem OpenRouter, budżety twarde, BYOK, tryb bez AI, approval engine podstawa, kill switch, Control Center (misje, modele, koszty, kolejki), RADAR HOME z misjami.

**Kryteria GO:** misja referencyjna przechodzi plan→approval→wykonanie→raport z kosztem; anulowanie działa; budżet zatrzymuje misję; brak klucza AI = jawny tryb bez AI, nie atrapa; prompt-injection test podstawowy.
**Decyzje:** D4 (OpenRouter/BYOK), D5 (budżet).

## 6. Faza 4 — SEARCH

Zakres: Search Provider Abstraction, Query Planner, ranking wyjaśnialny, deduplikacja, provenance; adaptery: KRS, Biała Lista VAT, CEIDG (po potwierdzeniu limitu w dokumentacji), e-Zamówienia/BZP, ELI, dane.gov.pl wybrane zbiory, RSS; jeden provider web opcjonalnie (Tavily free start / Brave / Exa — D6); czytnik źródła, manual capture, zakładki/historia; benchmark rankingu i latency.

**Kryteria GO:** zapytania referencyjne zwracają realne źródła pierwotne z cytowalnym fragmentem i hashem; zero fikcyjnych wyników (test); provider bez klucza widoczny jako skipped/disabled; koszt search raportowany; limity rejestrów respektowane.
**Decyzje:** D6 provider web i karta, budżet search D5.

## 7. Faza 5 — KNOWLEDGE / VERIFY / RESEARCH

Zakres: pamięć typowana z provenance (FTS + embeddingi pgvector), encje i relacje, VERIFY (claims, statusy, sprzeczności, cytowania), raporty misji z eksportem, dokumenty użytkownika (ekstrakcja; OCR przez providera albo jawny brak), DEEP RESEARCH/DOCUMENTS/VISION aktywne wg kontraktów.

**Kryteria GO:** raport, w którym każdy fakt ma cytowanie albo status unverified/opinion; pamięć usuwalna/eksportowalna; sprzeczność źródeł wykryta w teście; dane poufne nie idą do modelu bez DPA (test polityki).

## 8. Faza 6 — WATCH / SOCIAL / ONION

Zakres: WATCH (harmonogramy, diff, alerty, koszt), SOCIAL (Meta hub własnych kont po App Review, ASSIST, manual capture), ONION (osobny runtime, izolacja, kill switch, publiczne źródła), powiadomienia (push gdzie platforma pozwala, e-mail), monitoring 15 min tylko w limitach.

**Kryteria GO:** zmiana na stronie testowej wykryta z diff i jednym alertem (dedupe); draft social wysłany tylko po akceptacji; onion-runtime nie ma dostępu do bazy rdzenia (test izolacji), kill switch zatrzymuje zadania; brak funkcji nielegalnych onion (przegląd kategorii).
**Decyzje:** D8 onion, D9 social, App Review Meta.

## 9. Faza 7 — Production hardening

Zakres: security hardening (RLS dla tabel wrażliwych wg decyzji, nagłówki, skany, ewentualny pentest — decyzja budżetowa), wydajność (benchmarki → SLO), a11y audyt, backup/restore testowane, runbooki, dokumenty prawne z prawnikiem, rejestr subprocesorów/DPA, stabilizacja, Definition of Done 18 punktów ([TEST_PLAN](RADAR_TEST_PLAN.md)).

**Kryteria GO produkcji:** DoD spełnione punkt po punkcie z dowodem; restore przetestowany; brak krytycznych podatności; decyzje D10 (cennik) i D11 (region/DPA) rozstrzygnięte, jeśli produkt komercyjny.

## 10. Po każdej fazie: raport i GO/NO-GO

Raport fazy: co powstało, testy (liczby), E2E, commit (po zatwierdzeniu push), koszt rzeczywisty, ryzyka, ograniczenia uczciwie nazwane, kryteria akceptacji spełnione/niespełnione, rekomendacja GO/NO-GO i następny krok jako opcje dla właściciela.
