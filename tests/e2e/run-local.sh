#!/usr/bin/env bash
# RADAR Phase 2 local verification harness.
# Starts a throwaway PostgreSQL (with pgvector) on port 55432, runs the API
# migrations, the integration suites and the HTTP e2e smoke, then cleans up.
# Requires: PostgreSQL binaries with the vector extension available
# (PGBIN env or /usr/lib/postgresql/16/bin), pnpm install + build done.
set -euo pipefail
cd "$(dirname "$0")/../.."

PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PGDATA="${PGDATA:-/tmp/radar-pgtest-data}"
PGPORT="${PGPORT:-55432}"
export TEST_DATABASE_URL="postgres://radar:radar@localhost:${PGPORT}/radar_test"
export DATABASE_URL="$TEST_DATABASE_URL"

cleanup() {
  if [ -n "${API_PID:-}" ]; then kill "$API_PID" 2>/dev/null || true; fi
  if [ -n "${WORKER_PID:-}" ]; then kill "$WORKER_PID" 2>/dev/null || true; fi
  if [ -d "$PGDATA" ]; then su postgres -c "'$PGBIN/pg_ctl' -D '$PGDATA' stop -m fast" >/dev/null 2>&1 || "$PGBIN/pg_ctl" -D "$PGDATA" stop -m fast >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

rm -rf "$PGDATA"
# initdb refuses to run as root; drop to the postgres user when needed.
PGAS=()
if [ "$(id -u)" = "0" ]; then PGAS=(su postgres -c); fi
run_pg() { if [ "${#PGAS[@]}" -gt 0 ]; then su postgres -c "$*"; else eval "$*"; fi; }
run_pg "mkdir -p '$PGDATA'"
run_pg "'$PGBIN/initdb' -D '$PGDATA' -U radar --auth=trust" >/dev/null
run_pg "'$PGBIN/pg_ctl' -D '$PGDATA' -o '-p $PGPORT -k /tmp' -l /tmp/radar-pgtest.log start" >/dev/null
"$PGBIN/createdb" -h /tmp -p "$PGPORT" -U radar radar_test

echo "== migrations =="
SESSION_SECRET=test-session-secret-at-least-32-chars \
CSRF_SECRET=test-csrf-secret-at-least-32-chars-long \
ENCRYPTION_KEY_HEX=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb \
  pnpm --filter @radar/api db:migrate

echo "== unit + integration tests =="
# Sequential on purpose: the API integration suite drops and re-creates
# the schema; worker integration tests run against that migrated schema.
pnpm -r --workspace-concurrency=1 --if-present test

echo "== e2e smoke (HTTP) =="
SESSION_SECRET=test-session-secret-at-least-32-chars \
CSRF_SECRET=test-csrf-secret-at-least-32-chars-long \
ENCRYPTION_KEY_HEX=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb \
PORT=4000 NODE_ENV=test node apps/api/dist/index.js >/tmp/radar-api.log 2>&1 &
API_PID=$!
for i in $(seq 1 30); do
  if curl -sf http://localhost:4000/v1/health >/dev/null; then break; fi
  sleep 1
done
# Phase 3: the worker executes missions over the real queue during smoke.
ENCRYPTION_KEY_HEX=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb DATABASE_URL="$TEST_DATABASE_URL" WORKER_POLL_MS=300 node apps/worker/dist/index.js >/tmp/radar-worker.log 2>&1 &
WORKER_PID=$!
sleep 1
pnpm test:e2e
echo "ALL LOCAL CHECKS PASSED"
