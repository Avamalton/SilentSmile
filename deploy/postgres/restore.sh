#!/usr/bin/env bash
set -euo pipefail

# SilentSmile Exchange — Per-Environment PostgreSQL Restore Script
# Supports restoring either native `.dump` (pg_restore) OR `.json` verified ledger snapshots.
# Blocks cross-environment restores by design unless explicitly overridden at CLI level.
#
# Usage:
#   SILENT_SMILE_ENV=testnet ./deploy/postgres/restore.sh data/backups/testnet/bkp_testnet_xxx.json

APP_ENV="${SILENT_SMILE_ENV:-}"
TARGET_FILE="${1:-}"

if [ -z "$APP_ENV" ] || [ -z "$TARGET_FILE" ]; then
  echo "Usage: SILENT_SMILE_ENV=<production|development|testnet> $0 <backup-file-path>" >&2
  exit 1
fi

if [ ! -f "$TARGET_FILE" ]; then
  echo "ERROR: Backup artifact not found: $TARGET_FILE" >&2
  exit 1
fi

if [[ "$TARGET_FILE" == *.dump ]]; then
  if [ -f "${TARGET_FILE}.sha256" ]; then
    sha256sum -c "${TARGET_FILE}.sha256"
  fi
  case "$APP_ENV" in
    production)  CONN_URL="${MIGRATOR_DATABASE_URL:-${DATABASE_URL_PRODUCTION:-${DATABASE_URL:-}}}" ;;
    testnet)     CONN_URL="${MIGRATOR_DATABASE_URL:-${DATABASE_URL_TESTNET:-${DATABASE_URL:-}}}" ;;
    development) CONN_URL="${MIGRATOR_DATABASE_URL:-${DATABASE_URL_DEVELOPMENT:-${DATABASE_URL:-}}}" ;;
    *) echo "ERROR: Invalid SILENT_SMILE_ENV '$APP_ENV'" >&2; exit 1 ;;
  esac
  if [ -z "$CONN_URL" ]; then
    echo "ERROR: Connection URL missing for PostgreSQL pg_restore in $APP_ENV" >&2
    exit 1
  fi
  echo "[Restore:${APP_ENV}] Executing atomic pg_restore (--single-transaction --clean --if-exists)..."
  pg_restore --single-transaction --clean --if-exists --no-owner --no-privileges --dbname="$CONN_URL" "$TARGET_FILE"
  echo "[Restore:${APP_ENV}] pg_restore complete."
else
  echo "[Restore:${APP_ENV}] Verifying JSON backup checksum & double-entry ledger balance..."
  SILENT_SMILE_ENV="$APP_ENV" npm run db:verify-backup -- "$TARGET_FILE"
  echo "[Restore:${APP_ENV}] Restoring inside SERIALIZABLE transaction..."
  SILENT_SMILE_ENV="$APP_ENV" npm run db:restore -- "$TARGET_FILE"
  echo "[Restore:${APP_ENV}] JSON restore complete."
fi
