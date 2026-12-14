#!/usr/bin/env bash
# RADAR — production migration runner (Stage 9).
#
# One command, safe to re-run (applied migrations are skipped and reported):
#
#   RADAR_ENV_FILE=.env.production ./infra/migrate.sh
#   # or export DATABASE_URL + secrets yourself and run ./infra/migrate.sh
#
# A flock on MIGRATE_LOCK_FILE (default /tmp/radar-migrate.lock) prevents two
# operators/processes from migrating concurrently on the same host. The
# runner itself applies each migration in its own transaction and verifies
# checksums of already-applied files (apps/api/src/db/migrate.ts).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -n "${RADAR_ENV_FILE:-}" ]; then
  if [ ! -f "$RADAR_ENV_FILE" ]; then
    echo "env file not found: $RADAR_ENV_FILE" >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1090
  . "$RADAR_ENV_FILE"
  set +a
fi
: "${DATABASE_URL:?DATABASE_URL is required (export it or set RADAR_ENV_FILE)}"

LOCK_FILE="${MIGRATE_LOCK_FILE:-/tmp/radar-migrate.lock}"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "another migration run holds $LOCK_FILE — refusing to run concurrently" >&2
  exit 1
fi

echo "== migration status (before) =="
pnpm --filter @radar/api db:migrate status
echo "== applying pending migrations =="
pnpm --filter @radar/api db:migrate
echo "== migration status (after) =="
pnpm --filter @radar/api db:migrate status
