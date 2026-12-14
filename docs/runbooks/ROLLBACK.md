# Runbook: ROLLBACK (RADAR, Stage 9)

## Zasada

Rollback aplikacji = powrót do poprzedniego obrazu (tag GIT_SHA).
Rollback bazy = restore z backupu sprzed deployu ([DEPLOY.md](DEPLOY.md)
krok 1). To dwie osobne decyzje — najpierw próbuj samego obrazu.

## 1. Rollback obrazu (bez ruszania bazy)

Wszystkie migracje 0001–0010 są **addytywne na poziomie danych**: dodają
tabele, kolumny z wartościami domyślnymi i indeksy; żadna nie kasuje
danych użytkownika. Zmiany istniejących ograniczeń to wyłącznie ich
rozszerzenie (0003/0004: przebudowa FK zadań na kompozytowe; 0007:
poszerzenie CHECK `budgets.scope` i `model_calls.status`, zdjęcie
NOT NULL z `alerts.watch_id`). Dlatego poprzedni obraz co do zasady
pracuje na zmigrowanym schemacie:

```bash
git checkout <poprzedni-GIT_SHA>
export GIT_SHA=<poprzedni-GIT_SHA>
docker compose -f infra/docker-compose.prod.yml --env-file .env.production up -d --build
./infra/smoke.sh https://<twoja-domena>
```

## 2. Uczciwe ostrzeżenia

- **Migracja 0010 (hash-chain audytu):** stary kod zapisuje `audit_logs`
  bez łańcucha. Po rollbacku przez 0010 nowe wpisy będą niełańcuchowe,
  a endpoint weryfikacji (`GET /v1/integrations/audit-chain/verify`)
  zgłosi je jako `unchained_after_chain_start`. To oczekiwane zachowanie
  detektora, nie korupcja — ale okres rollbacku zostawia trwałą przerwę
  w łańcuchu. Zanotuj ją w dokumentacji incydentu.
- **Migracje nie mają skryptów `down`.** Runner jest forward-only
  (apps/api/src/db/migrate.ts). „Cofnięcie migracji" w sensie schematu
  nie istnieje — istnieje tylko restore bazy z backupu.
- **Dane zapisane przez nową wersję** (nowe tabele/kolumny) zostają
  w bazie po rollbacku obrazu; stary kod ich nie czyta. To bezpieczne
  dopóki zmiany są addytywne — przy pierwszej przyszłej migracji
  destrukcyjnej ten runbook wymaga aktualizacji PRZED jej wdrożeniem.

## 3. Rollback bazy (ostateczność)

Tylko gdy nowa wersja zapisała dane w sposób, który szkodzi starej,
albo schemat jest uszkodzony:

```bash
# STOP api i workera najpierw — restore pod piszącymi usługami to błąd.
docker compose -f infra/docker-compose.prod.yml stop api worker
TARGET_DATABASE_URL=postgres://<user>:<pass>@<host>:<port>/<db> \
  RESTORE_CONFIRM=yes ./infra/restore.sh backups/radar-backup-<przed-deployem>.dump
docker compose -f infra/docker-compose.prod.yml up -d
./infra/smoke.sh https://<twoja-domena>
```

Restore nadpisuje docelową bazę (`pg_restore --clean`) — tracisz zapisy
powstałe po backupie. Decyzja należy do właściciela, nie do operatora
wdrożenia.
