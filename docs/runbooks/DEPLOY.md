# Runbook: DEPLOY (RADAR, Stage 9)

Kolejność jest obowiązkowa: **backup → migracje → api/worker → web → smoke**.
Deploy jest ręczny i wymaga decyzji właściciela (brak auto-deployu —
RADAR_INFRASTRUCTURE.md §6). Zakłada host z Dockerem (docelowo Oracle
Always Free A1, region UE) i repo na hoście.

## 0. Przygotowanie (raz, przed pierwszym deployem)

1. Właściciel zakłada konta i domenę — patrz [STAGING.md](STAGING.md).
2. Na hoście: `cp .env.production.example .env.production` i wypełnij
   prawdziwymi wartościami (generowanie sekretów: [KEYS.md](KEYS.md)).
   Plik `.env.production` nigdy nie trafia do repo ani do obrazu.
3. Zweryfikuj pakiet: `python3 infra/check-deploy.py`
   (składnia YAML compose, kompletność env względem schematów kodu).

## 1. Backup przed każdą zmianą

```bash
DATABASE_URL=postgres://<user>:<pass>@localhost:<port>/<db> ./infra/backup.sh
```

W compose: dump wykonaj z kontenera postgres lub z hosta po czasowym
wystawieniu portu; docelowo katalog `/backups` (wolumen `radar-backups`).
Bez świeżego backupu nie idź dalej — rollback bazy opiera się na nim.

## 2. Budowa obrazów z tagiem commita

```bash
export GIT_SHA=$(git rev-parse HEAD)
docker compose -f infra/docker-compose.prod.yml --env-file .env.production build
```

## 3. Migracje (osobny, jawny krok — nigdy przy starcie kontenera)

```bash
docker compose -f infra/docker-compose.prod.yml --env-file .env.production up -d postgres
RADAR_ENV_FILE=.env.production ./infra/migrate.sh
```

Uwaga: wewnątrz sieci compose `DATABASE_URL` w `.env.production` musi
wskazywać host `postgres`; jeśli migrujesz z hosta, wystaw chwilowo port
postgres i użyj URL-a hostowego. `migrate.sh` ma lock (flock) i pokazuje
status przed/po; ponowne uruchomienie jest no-op.

## 4. Start usług

```bash
docker compose -f infra/docker-compose.prod.yml --env-file .env.production up -d
docker compose -f infra/docker-compose.prod.yml ps   # api ma być (healthy)
```

API przy starcie waliduje env i odmawia startu z listą braków; worker tak
samo. Brak kluczy opcjonalnych providerów to status `unconfigured`
w logach startowych, nie błąd.

## 5. Smoke po wdrożeniu

```bash
./infra/smoke.sh https://<twoja-domena>
```

Sprawdza: `/healthz`, `/readyz` (DB + migracje na bieżąco), stronę główną
PWA, manifest i 401 dla trasy API bez auth. Czerwony smoke = nie ogłaszaj
deployu; diagnozuj albo rób [ROLLBACK](ROLLBACK.md).

## 6. Po deployu

- Sprawdź `/readyz` po kilku minutach: `checks.queue.oldest_queued_age_seconds`
  nie powinno rosnąć bez bound — rosnący wiek kolejki = worker nie pracuje.
- Zanotuj GIT_SHA wdrożonej wersji (to on wraca w `/healthz`).
