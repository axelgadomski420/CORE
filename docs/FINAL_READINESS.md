# CORE — FINAL READINESS (dokument z okresu nazwy RADAR) (Etap 9, część kodowa)

| Pole | Wartość |
|---|---|
| Data | 2026-12-14 |
| Zakres | wyłącznie część kodowa Etapu 9; bez deploya, bez kont, bez pusha |
| Werdykt części kodowej | **GO** (dowody niżej) |
| Werdykt produkcyjny | **NO-GO do czasu decyzji/kont właściciela** (sekcja B) — kod nie zastępuje kont, domeny ani decyzji D1–D12 |

## A. Bramka KOD — status po Etapie 9

| # | Kryterium | Status | Dowód |
|---|---|---|---|
| A1 | Walidacja env przy starcie API i workera: odmowa startu z listą braków; opcjonalne integracje raportowane jako `unconfigured`, nie błędy | ✅ | `apps/api/src/config.ts`, `apps/worker/src/config.ts`; testy jednostkowe (API +3, worker +4) oraz żywa próba: start bez env kończy się listą brakujących zmiennych w obu procesach |
| A2 | Tryb production zaostrza wymagania: placeholderowe sekrety z plików example odrzucane, HTTPS dla WEB_ORIGIN, COOKIE_SECURE=true, worker wymaga ENCRYPTION_KEY_HEX | ✅ | testy `config.test.ts` (API i worker) |
| A3 | `/healthz` (liveness bez zależności) i `/readyz` (DB + migracje na bieżąco + metryka wieku kolejki, bez danych użytkowników); wersja i commit (GIT_SHA, domyślnie `dev`) | ✅ | 4 testy integracyjne na żywym harnessie: ready 200, pending migrations 503 (świeża baza, 10 pending), DB down 503 przy żywym /healthz; +2 kroki e2e smoke (99 kroków) |
| A4 | Pakiet wdrożeniowy: jeden wieloetapowy `infra/Dockerfile` (targety api/worker/web), `infra/docker-compose.prod.yml` (PG17+pgvector, limity pod A1 2 OCPU/12 GB), `.dockerignore`, `.env.production.example` kompletny względem schematów env | ✅ statycznie / ⚠️ bez testu uruchomieniowego | `python3 infra/check-deploy.py` → PASSED (YAML obu compose, targety Dockerfile, 29/29 zmiennych schematów udokumentowanych, 4 wymagane obecne). **Brak Dockera na VM = obrazy i compose NIE zostały uruchomione** — pierwszy `docker compose up` na hoście właściciela jest częścią wdrożenia, nie tego etapu |
| A5 | Backup/restore przetestowane naprawdę na lokalnym PG: dump + checksum, restore do świeżej bazy, weryfikacja migracji i danych, rotacja retencji, odmowa restore bez potwierdzenia | ✅ | `infra/test-backup-restore.sh` → PASSED: schema_migrations=10 po restore, tabele users/organizations/jobs/audit_logs/providers obecne, wiersz-marker przeżył backup→restore, retencja trzyma N najnowszych, restore bez `RESTORE_CONFIRM=yes` odrzucony |
| A6 | Runner migracji produkcyjnych: jedna komenda, flock przeciw współbieżności, status przed/po, re-run = no-op | ✅ | `infra/migrate.sh`, zweryfikowany w teście A5 (drugi przebieg: `applied: (none)`) |
| A7 | Runbooki: DEPLOY / ROLLBACK / INCIDENT / KEYS / STAGING | ✅ | `docs/runbooks/`; ROLLBACK uczciwie nazywa brak skryptów `down` i przerwę w hash-chain po rollbacku przez migrację 0010 |
| A8 | Smoke po wdrożeniu: healthz/readyz, strona główna PWA, manifest, trasa API bez auth = 401 | ✅ | `infra/smoke.sh` przeciw lokalnie uruchomionym API + zbudowanej PWA → SMOKE PASSED (5/5) |
| A9 | Regresja całości | ✅ | pełny harness `tests/e2e/run-local.sh`: **249 testów passed + 4 skipped** (baseline przed Etapem 9: 238 + 4; +11 nowych), **e2e 99 kroków** (było 97; +2 stage9), build i typecheck zielone |

### Znane ograniczenia kodu (nazwane, nieukrywane)

- Docker/compose niezweryfikowane uruchomieniowo (brak Dockera na VM) — A4.
- Biała Lista VAT: adapter kompletny, ale serwer MF zamyka TLS z tej VM (`temporarily_unavailable`) — ograniczenie sieciowe środowiska, nie kodu.
- Budżet routera w zakresie `user` raportowany, nieegzekwowany (decyzja odłożona w audycie Etapu 8 — przebudowa ledgeru).
- Licznik rate-limit kluczy API jest per proces (jak circuit breaker) — repliki API mnożyłyby limit.

## B. Bramka WŁAŚCICIEL — co blokuje produkcję (D1–D12)

| Decyzja | Status | Co odblokowuje |
|---|---|---|
| D1 repo public/private + Workflows permission dla `ci.yml` | ⏳ otwarte (repo publiczne; `ci.yml` tylko lokalnie) | CI na GitHubie; domknięcie przy pierwszym pushu przez git: `ci.yml` **oraz 3 ikony PNG** (snapshot push przyjmuje tylko UTF-8, manifest zdalnie wskazuje na pliki PNG, których tam nie ma) |
| D2 domena | ⏳ brak | WEB_ORIGIN produkcyjne, TLS, STAGING krok 2 |
| D3 konta Cloudflare + Oracle (region UE) | ⏳ brak kont | jakikolwiek deploy/staging — [runbook STAGING](runbooks/STAGING.md) |
| D4 klucze OpenRouter/OpenAI (BYOK) | ⏳ brak kluczy | wywołania modeli poza rejestrami; adaptery uczciwie `unconfigured` |
| D5 budżet miesięczny AI + search | ⏳ brak kwoty | płatne wywołania modeli (w tym Muse — klucz sam nie wystarcza) |
| D6 provider web search | ⏳ brak wyboru/kluczy | Tavily/Brave/Exa `unconfigured`; działają rejestry bezkluczowe, RSS, web-fetch |
| D7 zakres MVP | ✅ faktycznie zrealizowany (Etapy 1–8) | — |
| D8 ONION | ⏳ odroczone (osobny runtime, późniejsza faza) | sekcja ONION pozostaje planowana w UI |
| D9 SOCIAL | ⏳ zakres wstępnie ustalony (własne konta + manual capture + ASSIST) | implementacja późniejszej fazy |
| D10 cennik RADAR | ⏳ **brak decyzji — kod nie wymyśla cen** | monetyzacja; nie blokuje stagingu technicznego |
| D11 region danych UE + DPA z dostawcami | ⏳ częściowo: region UE w runbooku STAGING; DPA brak | produkcja na danych użytkowników |
| D12 zatwierdzenie blueprintu | ✅ (prace Faz 2–9 wykonane wg blueprintu) | — |
| Klucz Meta Model API + billing (dev.meta.ai) | ⏳ właściciel: „klucz później" | pierwsze żywe wywołanie Muse; do tego czasu adapter `unconfigured`, budżet płatny 0 |
| Klucze VAPID | ⏳ generowane przy wdrożeniu | Web Push produkcyjnie (`push_unconfigured` do tego czasu); procedura w [KEYS](runbooks/KEYS.md) |

## C. Kolejność odblokowania produkcji

1. D3 + D2 (konta i domena) → staging wg runbooka STAGING, pierwszy
   `docker compose up` weryfikuje uruchomieniowo pakiet A4.
2. Backup poza hostem + test restore na staging (A5 procedura).
3. D1 (git push domyka `ci.yml` i ikony PNG).
4. Klucze wg KEYS.md, każdy osobno; D5 przed jakimkolwiek płatnym
   wywołaniem; D11/DPA przed danymi prawdziwych użytkowników.
5. D10 dopiero dla monetyzacji — nie blokuje stagingu.

## D. Bramka CLOUDFLARE (nowa ścieżka właścicielska, 2026-12-14)

Decyzja właściciela: produkcja darmowa wyłącznie na Cloudflare
(zastępuje kolejność z sekcji C jako ścieżka domyślna; sekcja C zostaje
dla edycji pełnej na Oracle). Szczegóły i limity:
[CLOUDFLARE_ARCHITECTURE](CLOUDFLARE_ARCHITECTURE.md).

| Element | Status | Co odblokowuje |
|---|---|---|
| Konto Cloudflare (Free) | ⏳ brak — decyzja/konto właściciela | jakikolwiek deploy edycji CF |
| D1 `radar-cf` + prawdziwy `database_id` w `apps/cloudflare/wrangler.toml` | ⏳ placeholder w repo | `wrangler d1 migrations apply` + deploy Workera |
| Domena (D2) | ⏳ brak | własna domena dla Workera/Pages; do tego czasu tylko `*.workers.dev` |
| Testy Miniflare CF-1 | ⏳ napisane, **nieruchomione** — instalacja miniflare@^4 oznaczona przez kontrolę ryzyka; wymagana decyzja właściciela (zatwierdzić uruchomienie albo przepiąć na Miniflare v5) | dowód działania plastra CF przed deployem |
| PWA na Pages | ⏳ kod PWA istnieje (edycja główna); publikacja po założeniu konta | statyczny hosting free |
| Token Cloudflare Radar API | ⏳ po koncie: token tylko-do-odczytu Radar | integracja `cloudflare-radar` z `unconfigured` → connected |
| Klucze API RADAR dla edycji CF | ⏳ generowane poza pasmem (wrangler d1) — w CF-1 nie ma sesji użytkownika | dostęp do API edycji CF |

Werdykt CF: **kod plastra gotowy, produkcja NO-GO do założenia konta
Cloudflare**; sufity Free (zapisy D1 100k/dzień, Neurony AI 10k/dzień,
kroki Workflows 3k/dzień) są zaakceptowaną cechą tej ścieżki, nie
blokadą techniczną.
