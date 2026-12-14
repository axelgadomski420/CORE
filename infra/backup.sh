#!/usr/bin/env bash
# RADAR — PostgreSQL backup (Stage 9).
#
#   DATABASE_URL=postgres://user:pass@host:5432/radar ./infra/backup.sh
#
# Writes a custom-format pg_dump plus a SHA-256 sidecar into BACKUP_DIR
# (default: ./backups; in compose the postgres container mounts /backups).
# Retention: keeps the newest RETENTION_COUNT dumps (default 14) and
# deletes only files matching this script's own naming inside BACKUP_DIR.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_COUNT="${RETENTION_COUNT:-14}"
PGDUMP="${PGDUMP:-pg_dump}"

mkdir -p "$BACKUP_DIR"
# Resolve to an absolute path so the retention guard below can prove every
# deletion stays inside BACKUP_DIR.
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"

ts="$(date +%Y%m%dT%H%M%S)"
out="$BACKUP_DIR/radar-backup-$ts.dump"
"$PGDUMP" --format=custom --no-owner --file="$out" "$DATABASE_URL"
sha256sum "$out" > "$out.sha256"
echo "backup written: $out"
echo "checksum:       $out.sha256"

# Retention rotation (newest first; only our own dump files are eligible).
count=0
while IFS= read -r f; do
  count=$((count + 1))
  if [ "$count" -gt "$RETENTION_COUNT" ]; then
    case "$f" in
      "$BACKUP_DIR"/radar-backup-*.dump)
        rm -f "$f" "$f.sha256"
        echo "rotated out: $f"
        ;;
      *)
        echo "REFUSING to delete outside BACKUP_DIR: $f" >&2
        exit 1
        ;;
    esac
  fi
done < <(ls -t "$BACKUP_DIR"/radar-backup-*.dump 2>/dev/null || true)
echo "retention: kept at most $RETENTION_COUNT dumps in $BACKUP_DIR"
