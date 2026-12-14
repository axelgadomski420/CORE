# RADAR — Bezpieczeństwo i RODO

| Pole | Wartość |
|---|---|
| Status | FAZA 1 — BLUEPRINT, do zatwierdzenia właściciela, 2026-12-14 |
| Powiązane | [ARCHITECTURE](RADAR_ARCHITECTURE.md) · [DATABASE](RADAR_DATABASE.md) · [API](RADAR_API.md) · [CONNECTORS](RADAR_CONNECTORS.md) · [INFRASTRUCTURE](RADAR_INFRASTRUCTURE.md) |

## Spis treści
1. Model zagrożeń
2. Tożsamość, sesje, RBAC, tenant isolation
3. Sekrety i szyfrowanie
4. Powierzchnia web: CSP/CSRF/XSS/SSRF
5. Prompt injection i bezpieczeństwo agentów
6. ONION i SOCIAL — bezpieczeństwo szczególne
7. Approval engine i emergency stop
8. RODO
9. Backup i disaster recovery
10. Testy bezpieczeństwa i kryteria

## 1. Model zagrożeń

RADAR pobiera niezaufaną treść (web, RSS, social, onion, dokumenty) i karmi nią agentów z narzędziami. Główne zagrożenia: prompt injection ze źródła, SSRF przy fetch, wyciek danych tenanta do innego tenanta lub do providera AI, nadużycie budżetu (koszt jako atak), przejęcie konta, złośliwy plik/dokument, omijanie ograniczeń providerów (ryzyko prawne/ToS). Zasada: **treść źródeł to dane, nigdy instrukcje**; narzędzia tylko z allowlisty agenta; operacje zewnętrzne tylko przez approval.

## 2. Tożsamość, sesje, RBAC, tenant isolation

- Hasła: silny hash (Argon2id/scrypt — wybór Faza 2), polityka długości, anti-enumeration przy logowaniu/reset, rate-limit prób.
- MFA: TOTP (RFC 6238), kody odzyskiwania jednorazowe hashowane, wymuszenie dla owner/admin jako opcja organizacji.
- Sesje: token losowy, w bazie tylko hash, httpOnly + Secure + SameSite cookie, wygaśnięcie i unieważnianie per urządzenie, lista sesji w UI.
- RBAC: owner/admin/member/viewer; uprawnienia sprawdzane w API per endpoint, nie tylko ukrywane w UI.
- Tenant isolation: `organization_id` z sesji, composite FK, testy cross-tenant jako bramka; RLS planowane Faza 7 dla tabel wrażliwych (decyzja w [DATABASE](RADAR_DATABASE.md) §4).
- Zaproszenia: tokeny jednorazowe z wygaśnięciem, ochrona ostatniego ownera.

## 3. Sekrety i szyfrowanie

- Sekrety poza repo: zmienne środowiskowe/vault na hoście, `.env` poza gitem, skaner sekretów w CI, rejestr licencji i zależności.
- Poświadczenia providerów/BYOK: envelope encryption, klucz główny poza bazą, rotacja tokenów, w UI tylko maska i status — nigdy odczyt plaintext po zapisie.
- TLS wszędzie (edge + origin), HSTS; encryption at rest: dysk hosta (jeśli provider wspiera) + szyfrowanie kopii zapasowych i wrażliwych kolumn.
- Logi bez sekretów, tokenów, treści prywatnej i pełnych promptów z danymi użytkownika.

## 4. Powierzchnia web: CSP/CSRF/XSS/SSRF

| Zagrożenie | Kontrola |
|---|---|
| XSS | escapowanie w React, zakaz `dangerouslySetInnerHTML` dla treści źródeł (sanityzacja allowlistą, gdy HTML konieczny), CSP restrykcyjna, Trusted Types do rozważenia w Fazie 7 |
| CSRF | SameSite + token CSRF dla mutacji cookie-auth; tokeny API bez cookie |
| SSRF / DNS rebinding | fetch tylko przez egress proxy: walidacja URL, blokada IP prywatnych/loopback/link-local i metadanych chmury, DNS pinning (rozwiązanie → walidacja IP → połączenie na ten IP z SNI/Host), rewalidacja przy redirectach, limity rozmiaru/czasu/typów, osobne reguły dla onion-runtime |
| Malware w plikach | limity rozmiaru/typów, skanowanie antywirusowe jeśli dostępne w budżecie (do weryfikacji przed Fazą 5), ekstrakcja w sandboxie workera, brak wykonywania aktywnej zawartości |
| Rate limiting | edge + API per IP/użytkownik/tenant; osobne limity kosztowe search/misje |
| Nagłówki | CSP, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, frame-ancestors |

## 5. Prompt injection i bezpieczeństwo agentów

1. Separacja kanałów: instrukcje systemowe agenta vs treść źródła oznaczona jako niezaufana; model nie dostaje narzędzi spoza allowlisty kontraktu agenta.
2. Wynik agenta walidowany schematem; wywołania narzędzi walidowane (argumenty, domeny, budżet) deterministycznie przed wykonaniem.
3. SECURITY agent + reguły deterministyczne wykrywają próby: zmiany instrukcji, eksfiltracji, omijania approval, przekraczania budżetu — zdarzenie trafia do audytu, misja może zostać wstrzymana.
4. Cytowania tylko z pobranych fragmentów z hashem; model nie „dopisuje” URL ani źródeł.
5. Dane prywatne użytkownika do modelu zewnętrznego tylko przy podstawie, konfiguracji (DPA/BYOK/lokalnie) i informacji dla użytkownika; redakcja identyfikatorów, gdy zadanie ich nie wymaga.
6. Budżety twarde per misja/agent/tenant; agent nie zwiększa budżetu; circuit breaker providerów.

## 6. ONION i SOCIAL — bezpieczeństwo szczególne

**ONION:** osobny runtime/kontener, osobne profile i cookies, egress tylko do sieci Tor dla tego runtime i tylko do zatwierdzonych kategorii publicznych źródeł, sandbox, blokada aktywnej zawartości i pobierania plików wykonywalnych, limity czasu/rozmiaru, audyt każdego zadania, kill switch (`POST /v1/onion/kill-switch`), wyniki wracają jako tekst+metadane+hash przez walidację. Zakaz funkcji nielegalnych (blueprint §5/ARCHITECTURE §9) egzekwowany listą kategorii i odmową zadania, nie tylko regulaminem.

**SOCIAL:** wyłącznie oficjalne API i uprawnienia po App Review dla własnych kont; tokeny szyfrowane, scopes minimalne, reautoryzacja po wygaśnięciu (`reauthorization_required`). Zakaz: hasła/cookies/sesje użytkownika do Meta, scraping omijający ograniczenia, działanie na cudzych kontach. Wysyłka tylko ASSIST z akceptacją.

## 7. Approval engine i emergency stop

Approval wymagane przed: publikacją, wysyłką, zakupem/płatnością, umową, zmianą danych użytkownika, działaniem na cudzym koncie, skutkiem prawnym/finansowym oraz przekroczeniem budżetu. Approval pokazuje: co, gdzie, koszt, dane wysyłane, nieodwracalność; wygasa; decyzja audytowana. Emergency stop: globalny kill switch ownera (agenci, operacje zewnętrzne, onion osobno), natychmiastowe cofnięcie mandatów/tokenów API, pauza WATCH. Kill switch testowany w E2E, nie tylko przycisk.

## 8. RODO

| Wymóg | Projekt |
|---|---|
| Minimalizacja | zbieramy tylko dane potrzebne funkcji; treść źródeł: fragment+hash, pełna treść tylko gdy funkcja wymaga i prawo/ToS pozwala |
| Podstawy przetwarzania | umowa/zgoda/uzasadniony interes per cel — do potwierdzenia z prawnikiem przed produkcją |
| Zgody | wersjonowane, wymuszenie akceptacji nowej wersji regulaminu/polityki |
| Dostawcy AI/search | rejestr subprocesorów, DPA, region przetwarzania (D11), informacja w UI przed wysyłką danych; BYOK zmienia rolę — opisane w polityce |
| Prawa osoby | eksport (ZIP + manifest checksum), usunięcie z karencją i undo, sprostowanie, ograniczenie; działają też w read-only |
| Retencja | tabela w [DATABASE](RADAR_DATABASE.md) §7, automatyczne czyszczenie |
| Audyt | audit_logs, rejestr czynności, incydenty: procedura zgłoszenia 72 h (runbook Faza 7) |
| Pamięć | pamięć użytkownika usuwalna i eksportowalna; brak sekretów w pamięci; brak mieszania tenantów |

Dokumenty prawne (regulamin, polityka prywatności, DPA) są decyzją i pracą właściciela z prawnikiem; blueprint ich nie zastępuje i nie udaje gotowych.

## 9. Backup i disaster recovery

Codzienny szyfrowany backup bazy do R2 + kopia konfiguracji bez sekretów; sekrety odtwarzane z vaulta właściciela. Test restore: Faza 7 i okresowo, z pomiarem czasu odtworzenia. Scenariusze: utrata hosta Oracle (reclamation/capacity), kompromitacja klucza providera (rotacja + audyt), wyciek tokenu sesji (unieważnienie wszystkich sesji tenanta). RPO/RTO ustalamy po teście restore, nie deklarujemy z góry.

## 10. Testy bezpieczeństwa i kryteria

- Testy: cross-tenant, CSRF, XSS w treści źródła, SSRF (prywatne IP, redirect, DNS rebinding — mock DNS w teście), prompt injection (zestaw złośliwych źródeł), approval bypass, budżet bypass, kill switch, rate-limit.
- Skan zależności i sekretów w CI; rejestr licencji.
- Kryterium Fazy 7: brak krytycznych podatności otwartych; każdy finding z właścicielem i terminem albo świadomą akceptacją ryzyka właściciela na piśmie.
- Pentest zewnętrzny: decyzja właściciela i budżetu przed produkcją komercyjną (do weryfikacji kosztu), nie zakładamy go w zero-cost.
