#!/usr/bin/env bash
# RADAR Stage 9 — REAL backup/restore test against a throwaway PostgreSQL.
#
# Starts its own PG (port 55433, data in /tmp), migrates a source database,
# seeds a marker row, runs infra/backup.sh, restores into a FRESH database
# with infra/restore.sh, and verifies: migration count, core tables, and
# the marker row all survived. Also exercises retention rotation.
# Cleans up everything it created. This is the runtime proof for the
# backup tooling — Docker is not involved.
set -euo pipefail
cd "$(dirname "$0")/.."

PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PGDATA="${PGDATA:-/tmp/radar-backup-test-data}"
PGPORT="${PGPORT:-55433}"
BACKUP_DIR_TEST="${BACKUP_DIR_TEST:-/tmp/radar-backup-test-backups}"
SRC_URL="postgres://radar:radar@localhost:${PGPORT}/radar_src"
DST_URL="postgres://radar:radar@localhost:${PGPORT}/radar_restored"

cleanup() {
  if [ -d "$PGDATA" ]; then su postgres -c "'$PGBIN/pg_ctl' -D '$PGDATA' stop -m fast" >/dev/null 2>&1 || true; fi
  rm -rf "$PGDATA" "$BACKUP_DIR_TEST"
}
trap cleanup EXIT
cleanup

run_pg() { su postgres -c "$*"; }
run_pg "mkdir -p '$PGDATA'"
run_pg "'$PGBIN/initdb' -D '$PGDATA' -U radar --auth=trust" >/dev/null
run_pg "'$PGBIN/pg_ctl' -D '$PGDATA' -o '-p $PGPORT -k /tmp' -l /tmp/radar-backup-test.log start" >/dev/null
"$PGBIN/createdb" -h /tmp -p "$PGPORT" -U radar radar_src

export DATABASE_URL="$SRC_URL"
export SESSION_SECRET=test-session-secret-at-least-32-chars
export CSRF_SECRET=test-csrf-secret-at-least-32-chars-long
export ENCRYPTION_KEY_HEX=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

echo "== migrate source db =="
./infra/migrate.sh >/tmp/radar-migrate-test.log 2>&1
echo "== migrate again (must be a no-op) =="
./infra/migrate.sh >>/tmp/radar-migrate-test.log 2>&1
grep -q "applied: (none)" /tmp/radar-migrate-test.log && echo "ok: second migrate run applied nothing"

"$PGBIN/psql" "$SRC_URL" -c "INSERT INTO providers (code, name, category, docs_url, auth_method, status) VALUES ('backup-probe', 'Backup Probe', 'test', 'https://example.invalid', 'none', 'disabled') ON CONFLICT (code) DO NOTHING" >/dev/null

echo "== backup =="
BACKUP_DIR="$BACKUP_DIR_TEST" "$PWD/infra/backup.sh"
DUMP="$(ls -t "$BACKUP_DIR_TEST"/radar-backup-*.dump | head -1)"
[ -f "$DUMP.sha256" ] && echo "ok: dump + checksum sidecar exist"

echo "== retention (keep 2 of 4) =="
touch "$BACKUP_DIR_TEST/radar-backup-20000101T000000.dump" "$BACKUP_DIR_TEST/radar-backup-20000102T000000.dump"
BACKUP_DIR="$BACKUP_DIR_TEST" RETENTION_COUNT=2 "$PWD/infra/backup.sh" >/dev/null
remaining="$(ls "$BACKUP_DIR_TEST"/radar-backup-*.dump | wc -l)"
[ "$remaining" = "2" ] && echo "ok: retention kept 2 newest dumps" || { echo "FAIL: retention kept $remaining"; exit 1; }

echo "== restore into fresh db =="
DUMP="$(ls -t "$BACKUP_DIR_TEST"/radar-backup-*.dump | head -1)"
TARGET_DATABASE_URL="$DST_URL" RESTORE_CONFIRM=yes "$PWD/infra/restore.sh" "$DUMP"

echo "== verify restored db =="
expected_migrations="$(ls apps/api/migrations/*.sql | wc -l)"
got_migrations="$("$PGBIN/psql" "$DST_URL" -tAc 'SELECT count(*) FROM schema_migrations')"
[ "$got_migrations" = "$expected_migrations" ] && echo "ok: schema_migrations = $got_migrations" || { echo "FAIL: migrations $got_migrations != $expected_migrations"; exit 1; }
for t in users organizations jobs audit_logs providers; do
  "$PGBIN/psql" "$DST_URL" -tAc "SELECT to_regclass('public.$t')" | grep -q "$t" && echo "ok: table $t present" || { echo "FAIL: table $t missing"; exit 1; }
done
marker="$("$PGBIN/psql" "$DST_URL" -tAc "SELECT count(*) FROM providers WHERE code = 'backup-probe'")"
[ "$marker" = "1" ] && echo "ok: marker row survived backup/restore" || { echo "FAIL: marker row count $marker"; exit 1; }

echo "== restore refuses without confirmation =="
if TARGET_DATABASE_URL="$DST_URL" "$PWD/infra/restore.sh" "$DUMP" 2>/dev/null; then
  echo "FAIL: restore ran without RESTORE_CONFIRM=yes"; exit 1
else
  echo "ok: restore refused without RESTORE_CONFIRM=yes"
fi

echo "BACKUP/RESTORE TEST PASSED"
