-- SilentSmile Exchange — Phase 2 PostgreSQL Multi-Environment & Least-Privilege Provisioning
-- Provisions three strictly isolated databases and 12 scoped roles:
--   1. silent_smile_production  (ss_prod_migrator, ss_prod_app, ss_prod_bot, ss_prod_readonly)
--   2. silent_smile_development (ss_dev_migrator, ss_dev_app, ss_dev_bot, ss_dev_readonly)
--   3. silent_smile_testnet     (ss_testnet_migrator, ss_testnet_app, ss_testnet_bot, ss_testnet_readonly)
--
-- Usage with psql (never hardcode real passwords in SQL files):
--   psql -U postgres -v ON_ERROR_STOP=1 \
--     -v prod_migrator_pw="$PG_PROD_MIGRATOR_PASSWORD" \
--     -v prod_app_pw="$PG_PROD_APP_PASSWORD" \
--     -v prod_bot_pw="$PG_PROD_BOT_PASSWORD" \
--     -v prod_ro_pw="$PG_PROD_READONLY_PASSWORD" \
--     -v dev_migrator_pw="$PG_DEV_MIGRATOR_PASSWORD" \
--     -v dev_app_pw="$PG_DEV_APP_PASSWORD" \
--     -v dev_bot_pw="$PG_DEV_BOT_PASSWORD" \
--     -v dev_ro_pw="$PG_DEV_READONLY_PASSWORD" \
--     -v testnet_migrator_pw="$PG_TESTNET_MIGRATOR_PASSWORD" \
--     -v testnet_app_pw="$PG_TESTNET_APP_PASSWORD" \
--     -v testnet_bot_pw="$PG_TESTNET_BOT_PASSWORD" \
--     -v testnet_ro_pw="$PG_TESTNET_READONLY_PASSWORD" \
--     -f deploy/postgres/init-environments.sql

\set ON_ERROR_STOP on

-- ============================================================================
-- 1. Create Environment-Scoped Roles (NO SUPERUSER, NO CREATEDB, NO CREATEROLE)
--    Set session custom GUCs outside DO $$ because psql never interpolates
--    :'var' inside dollar-quoted ($$) blocks.
-- ============================================================================
SET ss.prod_migrator_pw    = :'prod_migrator_pw';
SET ss.prod_app_pw         = :'prod_app_pw';
SET ss.prod_bot_pw         = :'prod_bot_pw';
SET ss.prod_ro_pw          = :'prod_ro_pw';
SET ss.dev_migrator_pw     = :'dev_migrator_pw';
SET ss.dev_app_pw          = :'dev_app_pw';
SET ss.dev_bot_pw          = :'dev_bot_pw';
SET ss.dev_ro_pw           = :'dev_ro_pw';
SET ss.testnet_migrator_pw = :'testnet_migrator_pw';
SET ss.testnet_app_pw      = :'testnet_app_pw';
SET ss.testnet_bot_pw      = :'testnet_bot_pw';
SET ss.testnet_ro_pw       = :'testnet_ro_pw';

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('ss_prod_migrator',     current_setting('ss.prod_migrator_pw', true)),
      ('ss_prod_app',          current_setting('ss.prod_app_pw', true)),
      ('ss_prod_bot',          current_setting('ss.prod_bot_pw', true)),
      ('ss_prod_readonly',     current_setting('ss.prod_ro_pw', true)),
      ('ss_dev_migrator',      current_setting('ss.dev_migrator_pw', true)),
      ('ss_dev_app',           current_setting('ss.dev_app_pw', true)),
      ('ss_dev_bot',           current_setting('ss.dev_bot_pw', true)),
      ('ss_dev_readonly',      current_setting('ss.dev_ro_pw', true)),
      ('ss_testnet_migrator',  current_setting('ss.testnet_migrator_pw', true)),
      ('ss_testnet_app',       current_setting('ss.testnet_app_pw', true)),
      ('ss_testnet_bot',       current_setting('ss.testnet_bot_pw', true)),
      ('ss_testnet_readonly',  current_setting('ss.testnet_ro_pw', true))
    ) AS t(role_name, role_pw)
  LOOP
    IF r.role_pw IS NULL OR length(trim(r.role_pw)) < 12 THEN
      RAISE EXCEPTION 'Missing or weak password (<12 chars) for PostgreSQL role %', r.role_name;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role_name) THEN
      EXECUTE format(
        'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
        r.role_name, r.role_pw
      );
    ELSE
      EXECUTE format(
        'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
        r.role_name, r.role_pw
      );
    END IF;
  END LOOP;
END
$$;

RESET ss.prod_migrator_pw;
RESET ss.prod_app_pw;
RESET ss.prod_bot_pw;
RESET ss.prod_ro_pw;
RESET ss.dev_migrator_pw;
RESET ss.dev_app_pw;
RESET ss.dev_bot_pw;
RESET ss.dev_ro_pw;
RESET ss.testnet_migrator_pw;
RESET ss.testnet_app_pw;
RESET ss.testnet_bot_pw;
RESET ss.testnet_ro_pw;

-- ============================================================================
-- 2. Create Separate Databases Owned by Each Environment's Migrator Role
-- ============================================================================
SELECT 'CREATE DATABASE silent_smile_production OWNER ss_prod_migrator ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'silent_smile_production')\gexec

SELECT 'CREATE DATABASE silent_smile_development OWNER ss_dev_migrator ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'silent_smile_development')\gexec

SELECT 'CREATE DATABASE silent_smile_testnet OWNER ss_testnet_migrator ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'silent_smile_testnet')\gexec

-- Prevent cross-environment access via PUBLIC database privileges
REVOKE ALL ON DATABASE silent_smile_production  FROM PUBLIC;
REVOKE ALL ON DATABASE silent_smile_development FROM PUBLIC;
REVOKE ALL ON DATABASE silent_smile_testnet     FROM PUBLIC;

-- ============================================================================
-- 3. Configure silent_smile_production Permissions & Connection Limits
-- ============================================================================
GRANT CONNECT, TEMP ON DATABASE silent_smile_production TO ss_prod_migrator, ss_prod_app, ss_prod_bot, ss_prod_readonly;
ALTER ROLE ss_prod_bot CONNECTION LIMIT 10;
ALTER ROLE ss_prod_readonly CONNECTION LIMIT 5;

\connect silent_smile_production
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT USAGE, CREATE ON SCHEMA public TO ss_prod_migrator;
GRANT USAGE ON SCHEMA public TO ss_prod_app, ss_prod_bot, ss_prod_readonly;

-- Default privileges for tables & sequences created by ss_prod_migrator
ALTER DEFAULT PRIVILEGES FOR ROLE ss_prod_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ss_prod_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ss_prod_migrator IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ss_prod_app;

ALTER DEFAULT PRIVILEGES FOR ROLE ss_prod_migrator IN SCHEMA public
  GRANT SELECT ON TABLES TO ss_prod_readonly;

-- Explicit least-privilege for ss_prod_bot (can process queues/bots after tables exist)
ALTER DEFAULT PRIVILEGES FOR ROLE ss_prod_migrator IN SCHEMA public
  GRANT SELECT ON TABLES TO ss_prod_bot;
ALTER DEFAULT PRIVILEGES FOR ROLE ss_prod_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ss_prod_bot;

-- ============================================================================
-- 4. Configure silent_smile_development Permissions
-- ============================================================================
\connect postgres
GRANT CONNECT, TEMP ON DATABASE silent_smile_development TO ss_dev_migrator, ss_dev_app, ss_dev_bot, ss_dev_readonly;
ALTER ROLE ss_dev_bot CONNECTION LIMIT 10;

\connect silent_smile_development
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT USAGE, CREATE ON SCHEMA public TO ss_dev_migrator;
GRANT USAGE ON SCHEMA public TO ss_dev_app, ss_dev_bot, ss_dev_readonly;

ALTER DEFAULT PRIVILEGES FOR ROLE ss_dev_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ss_dev_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ss_dev_migrator IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ss_dev_app;

ALTER DEFAULT PRIVILEGES FOR ROLE ss_dev_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ss_dev_bot;
ALTER DEFAULT PRIVILEGES FOR ROLE ss_dev_migrator IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ss_dev_bot;

ALTER DEFAULT PRIVILEGES FOR ROLE ss_dev_migrator IN SCHEMA public
  GRANT SELECT ON TABLES TO ss_dev_readonly;

-- ============================================================================
-- 5. Configure silent_smile_testnet Permissions
-- ============================================================================
\connect postgres
GRANT CONNECT, TEMP ON DATABASE silent_smile_testnet TO ss_testnet_migrator, ss_testnet_app, ss_testnet_bot, ss_testnet_readonly;
ALTER ROLE ss_testnet_bot CONNECTION LIMIT 10;

\connect silent_smile_testnet
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT USAGE, CREATE ON SCHEMA public TO ss_testnet_migrator;
GRANT USAGE ON SCHEMA public TO ss_testnet_app, ss_testnet_bot, ss_testnet_readonly;

ALTER DEFAULT PRIVILEGES FOR ROLE ss_testnet_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ss_testnet_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ss_testnet_migrator IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ss_testnet_app;

ALTER DEFAULT PRIVILEGES FOR ROLE ss_testnet_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ss_testnet_bot;
ALTER DEFAULT PRIVILEGES FOR ROLE ss_testnet_migrator IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ss_testnet_bot;

ALTER DEFAULT PRIVILEGES FOR ROLE ss_testnet_migrator IN SCHEMA public
  GRANT SELECT ON TABLES TO ss_testnet_readonly;

\connect postgres
-- After running migrations as ss_<env>_migrator, run grant_bot_worker_tables(env)
-- or execute the operational bot grants block:
--   GRANT SELECT, INSERT, UPDATE ON bot_jobs, worker_heartbeats, outbox_events,
--     volume_bots, volume_bot_orders, volume_bot_trades, volume_bot_logs,
--     volume_bot_sim_events, mm_bots, cryptographic_audit_logs TO ss_prod_bot;
--   REVOKE ALL ON users, user_sessions, api_keys, kyc_applications, schema_migrations, db_backup_history FROM ss_prod_bot;
