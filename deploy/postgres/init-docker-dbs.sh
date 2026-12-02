#!/bin/sh
set -eu

# Executed automatically on fresh container initialization by PostgreSQL /docker-entrypoint-initdb.d/
# Requires explicit role passwords injected via environment variables (no hardcoded production passwords).

SQL_FILE="/opt/silentsmile/init-environments.sql"
if [ ! -f "$SQL_FILE" ]; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
  SQL_FILE="${SCRIPT_DIR}/init-environments.sql"
fi

if [ ! -f "$SQL_FILE" ]; then
  echo "ERROR: PostgreSQL provisioning SQL not found at $SQL_FILE" >&2
  exit 1
fi

require_secret() {
  var_name="$1"
  eval "val=\${$var_name:-}"
  if [ -z "$val" ]; then
    echo "ERROR: Required PostgreSQL role secret $var_name is not set." >&2
    exit 1
  fi
}

for v in \
  PG_PROD_MIGRATOR_PASSWORD PG_PROD_APP_PASSWORD PG_PROD_BOT_PASSWORD PG_PROD_READONLY_PASSWORD \
  PG_DEV_MIGRATOR_PASSWORD PG_DEV_APP_PASSWORD PG_DEV_BOT_PASSWORD PG_DEV_READONLY_PASSWORD \
  PG_TESTNET_MIGRATOR_PASSWORD PG_TESTNET_APP_PASSWORD PG_TESTNET_BOT_PASSWORD PG_TESTNET_READONLY_PASSWORD; do
  require_secret "$v"
done

psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-postgres}" \
  -v prod_migrator_pw="$PG_PROD_MIGRATOR_PASSWORD" \
  -v prod_app_pw="$PG_PROD_APP_PASSWORD" \
  -v prod_bot_pw="$PG_PROD_BOT_PASSWORD" \
  -v prod_ro_pw="$PG_PROD_READONLY_PASSWORD" \
  -v dev_migrator_pw="$PG_DEV_MIGRATOR_PASSWORD" \
  -v dev_app_pw="$PG_DEV_APP_PASSWORD" \
  -v dev_bot_pw="$PG_DEV_BOT_PASSWORD" \
  -v dev_ro_pw="$PG_DEV_READONLY_PASSWORD" \
  -v testnet_migrator_pw="$PG_TESTNET_MIGRATOR_PASSWORD" \
  -v testnet_app_pw="$PG_TESTNET_APP_PASSWORD" \
  -v testnet_bot_pw="$PG_TESTNET_BOT_PASSWORD" \
  -v testnet_ro_pw="$PG_TESTNET_READONLY_PASSWORD" \
  -f "$SQL_FILE"
