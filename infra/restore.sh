#!/usr/bin/env bash
# RADAR — PostgreSQL restore (Stage 9).
#
#   TARGET_DATABASE_URL=postgres://user:pass@host:5432/radar_restored \
#     RESTORE_CONFIRM=yes ./infra/restore.sh backups/radar-backup-YYYYMMDDTHHMMSS.dump
#
# Safety contract:
#   - refuses to run without RESTORE_CONFIRM=yes (restore overwrites the
#     target database's contents via pg_restore --clean);
#   - verifies the .sha256 sidecar when one sits next to the dump;
#   - creates the target database when it does not exist yet;
#   - never touches any database other than TARGET_DATABASE_URL's.
set -euo pipefail

DUMP="${1:?usage: restore.sh <dump-file>}"
: "${TARGET_DATABASE_URL:?TARGET_DATABASE_URL is required}"
PGRESTORE="${PGRESTORE:-pg_restore}"
PSQL="${PSQL:-psql}"

if [ "${RESTORE_CONFIRM:-}" != "yes" ]; then
  echo "REFUSING: restore overwrites the target database. Re-run with RESTORE_CONFIRM=yes to confirm." >&2
  exit 1
fi
if [ ! -f "$DUMP" ]; then
  echo "dump file not found: $DUMP" >&2
  exit 1
fi
if [ -f "$DUMP.sha256" ]; then
  (cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256")
else
  echo "WARNING: no checksum sidecar next to $DUMP — integrity not verified" >&2
fi

# Create the target database if missing: connect to the maintenance db
# ("postgres") on the same server/credentials by swapping the db name in
# the URL's path segment.
admin_url="$(printf '%s' "$TARGET_DATABASE_URL" | sed -E 's|/[^/?]+(\?.*)?$|/postgres\1|')"
db_name="$(printf '%s' "$TARGET_DATABASE_URL" | sed -E 's|.*/([^/?]+)(\?.*)?$|\1|')"
exists="$("$PSQL" "$admin_url" -tAc "SELECT 1 FROM pg_database WHERE datname = '$db_name'")"
if [ "$exists" != "1" ]; then
  "$PSQL" "$admin_url" -c "CREATE DATABASE \"$db_name\""
  echo "created target database: $db_name"
fi

"$PGRESTORE" --dbname="$TARGET_DATABASE_URL" --clean --if-exists --no-owner "$DUMP"
echo "restore complete: $DUMP -> $db_name"
