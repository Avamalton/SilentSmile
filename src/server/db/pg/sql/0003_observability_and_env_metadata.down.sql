-- 0003_observability_and_env_metadata.down.sql

DROP INDEX IF EXISTS idx_backup_history_env_ts;
DROP TABLE IF EXISTS db_backup_history;
DROP TABLE IF EXISTS db_environment_metadata;
