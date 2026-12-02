#!/usr/bin/env bash
set -euo pipefail

# SilentSmile Exchange — Per-Environment PostgreSQL Backup Script
# Creates BOTH a native pg_dump custom-format snapshot AND a SHA-256 verified JSON manifest backup.
#
# Usage:
#   SILENT_SMILE_ENV=production ./deploy/postgres/backup.sh [/var/backups/silentsmile]
#   SILENT_SMILE_ENV=testnet    ./deploy/postgres/backup.sh

APP_ENV="${SILENT_SMILE_ENV:-development}"
BACKUP_ROOT="${1:-./data/backups/${APP_ENV}}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"

case "$APP_ENV" in
  production)
    DB_NAME="silent_smile_production"
    CONN_URL="${DATABASE_URL_PRODUCTION:-${DATABASE_URL:-}}"
    ;;
  testnet)
    DB_NAME="silent_smile_testnet"
    CONN_URL="${DATABASE_URL_TESTNET:-${DATABASE_URL:-}}"
    ;;
  development)
    DB_NAME="silent_smile_development"
    CONN_URL="${DATABASE_URL_DEVELOPMENT:-${DATABASE_URL:-}}"
    ;;
  *)
    echo "ERROR: Invalid SILENT_SMILE_ENV '$APP_ENV' (must be production|development|testnet)." >&2
    exit 1
    ;;
esac

mkdir -p "$BACKUP_ROOT"

if [ -n "$CONN_URL" ] && command -v pg_dump >/dev/null 2>&1; then
  DUMP_FILE="${BACKUP_ROOT}/${DB_NAME}_${TIMESTAMP}.dump"
  echo "[Backup:${APP_ENV}] Running pg_dump -> ${DUMP_FILE}"
  pg_dump --format=custom --no-owner --no-privileges --dbname="$CONN_URL" --file="$DUMP_FILE"
  sha256sum "$DUMP_FILE" > "${DUMP_FILE}.sha256"
  echo "[Backup:${APP_ENV}] pg_dump checksum recorded at ${DUMP_FILE}.sha256"
fi

echo "[Backup:${APP_ENV}] Running application-level ACID snapshot + ledger invariant check..."
SILENT_SMILE_ENV="$APP_ENV" npm run db:backup -- "$BACKUP_ROOT"

# Enforce retention policy (keep latest 14 backups per environment)
find "$BACKUP_ROOT" -maxdepth 1 -type f \( -name "*.dump" -o -name "*.json" -o -name "*.sha256" \) | sort -r | tail -n +43 | xargs -r rm -f
echo "[Backup:${APP_ENV}] Completed cleanly."
