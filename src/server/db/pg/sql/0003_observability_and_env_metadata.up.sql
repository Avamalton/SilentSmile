-- 0003_observability_and_env_metadata.up.sql
-- Tracks environment isolation fingerprint & backup/recovery audit history inside PostgreSQL.

CREATE TABLE IF NOT EXISTS db_environment_metadata (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    environment TEXT NOT NULL CHECK (environment IN ('production', 'development', 'testnet')),
    expected_database TEXT NOT NULL,
    initialized_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS db_backup_history (
    id TEXT PRIMARY KEY,
    environment TEXT NOT NULL CHECK (environment IN ('production', 'development', 'testnet')),
    backup_path TEXT NOT NULL,
    checksum_sha256 TEXT NOT NULL,
    row_counts_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'VERIFIED', 'RESTORED', 'FAILED')),
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_backup_history_env_ts ON db_backup_history(environment, created_at DESC);
