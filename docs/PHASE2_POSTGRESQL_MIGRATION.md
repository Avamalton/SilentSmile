# SILENT SMILE — Phase 2: PostgreSQL Migration & Multi-Environment Isolation

## 1. Architecture Overview

SILENT SMILE replaces synchronous single-file `sql.js` (SQLite) persistence with asynchronous ACID **PostgreSQL 16** across every backend service, ledger, matching engine, bot worker, and maintenance process:

- **External PostgreSQL (`pg.Pool`)**: Used whenever `DATABASE_URL` / `DATABASE_URL_<ENV>` or `PGHOST` is configured (Staging / Production ECS).
- **Embedded PostgreSQL 16 (`@electric-sql/pglite`)**: Provides real PostgreSQL 16 SQL parsing, `NUMERIC`, `BIGINT`, `TIMESTAMPTZ`, `FOR UPDATE SKIP LOCKED`, `SAVEPOINT`, and MVCC transactions locally in development (`data/pgdata_development`), testnet (`data/pgdata_testnet`), and Vitest (`:memory:`).
- **Two Strictly Isolated Connection Lanes (`PgPoolManager`)**:
  - **`critical` pool lane** (`PG_CRITICAL_POOL_MAX`, default `20`): Reserved for authentication, ledger settlement, matching engine, wallet withdrawals, and user HTTP traffic.
  - **`worker` pool lane** (`PG_WORKER_POOL_MAX`, default `5`, capped `<= 10`): Used by `bot-worker`, `maintenance-worker`, and `market-data-worker` (`SKIP LOCKED` claims, heartbeats, outbox). Saturation on `worker` never exhausts `critical` connections.

---

## 2. Environment & Role Isolation Matrix

| Environment | Database Name | Migrator Role | App Role (`critical`) | Bot Worker Role (`worker`) | Read-Only Role |
|---|---|---|---|---|---|
| **Production** | `silent_smile_production` | `ss_prod_migrator` | `ss_prod_app` | `ss_prod_bot` (`CONN LIMIT 10`) | `ss_prod_readonly` |
| **Development** | `silent_smile_development` | `ss_dev_migrator` | `ss_dev_app` | `ss_dev_bot` (`CONN LIMIT 10`) | `ss_dev_readonly` |
| **Testnet** | `silent_smile_testnet` | `ss_testnet_migrator` | `ss_testnet_app` | `ss_testnet_bot` (`CONN LIMIT 10`) | `ss_testnet_readonly` |

### Fail-Closed Isolation Guards (`src/server/db/pg/envIsolation.ts` & `pgMigrations.ts`)
1. **Cross-Environment URL & Role Guard**: `development` and `testnet` fail immediately on startup (`CROSS_ENV_PROD_LEAK` / `CROSS_ENV_PROD_URL_REUSE`) if any connection string references `silent_smile_production`, `ss_prod_*`, or `DATABASE_URL_PRODUCTION`. Conversely, `production` refuses non-production databases/roles (`CROSS_ENV_NONPROD_IN_PROD`), and `development`/`testnet` cannot cross-connect.
2. **Metadata Fingerprint Lock (`db_environment_metadata`)**: Each migrated database records its authoritative environment row (`id = 1`). Booting an app configured for `testnet` against a DB stamped `production` aborts cleanly (`DB_METADATA_ENV_MISMATCH`).
3. **Bot Worker Least Privilege (`PRIVILEGED_BOT_DB_ROLE`)**: `bot-worker` and `maintenance-worker` reject superuser or `*_migrator` credentials.
4. **Production Auto-Migrate Guard**: Set `SKIP_AUTO_MIGRATE=true` in production containers so API/Engine restarts never run unreviewed DDL automatically; deploy pipelines execute `MIGRATOR_DATABASE_URL=... npm run db:migrate`.

---

## 3. PostgreSQL Data Types & Locking Guarantees

- **Financial Values**: All atomic integer ledger quantities use `BIGINT`; arbitrary decimal configuration/prices/supplies use `NUMERIC(36, 18)` / `NUMERIC(24, 8)` / numeric text checked with `^[0-9]+$`. Zero `REAL` or `DOUBLE PRECISION` financial columns exist.
- **Timestamps & Events**: Epoch integers stored as `BIGINT` alongside `TIMESTAMPTZ DEFAULT NOW()` audit columns; `engine_events.seq_id` uses `BIGSERIAL PRIMARY KEY`.
- **Transactions & Concurrency**:
  - `AsyncLocalStorage` transaction propagation ensures every helper inside `runInTransaction(...)` executes on the exact same checked-out PostgreSQL client (`BEGIN` -> `COMMIT` / `ROLLBACK`), with nested calls using `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
  - Configurable isolation levels (`READ COMMITTED`, `REPEATABLE READ` for consistent snapshots, `SERIALIZABLE` for full DB restores and SQLite cutovers).
  - Automatic `SET LOCAL statement_timeout` & `SET LOCAL lock_timeout`, plus exponential backoff retries on SQLSTATE `40P01` (deadlock) and `40001` (serialization failure).
  - Row locking (`SELECT ... FOR UPDATE` on ledger/order/withdrawal mutations; `SELECT ... FOR UPDATE SKIP LOCKED` on `bot_jobs` claims).

---

## 4. Provisioning & Cutover Runbook (Single ECS Server)

### A. Provision PostgreSQL Databases & Roles
```bash
psql -U postgres -v ON_ERROR_STOP=1 \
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
  -f deploy/postgres/init-environments.sql
```

### B. Apply Versioned Migrations Explicitly
```bash
SILENT_SMILE_ENV=production DATABASE_URL="$MIGRATOR_DATABASE_URL" npm run db:migrate
SILENT_SMILE_ENV=production DATABASE_URL="$MIGRATOR_DATABASE_URL" npm run db:status
```

### C. Cutover Existing SQLite Data -> PostgreSQL
1. Put ingress in brief maintenance mode (or stop write traffic) so final SQLite WAL flushes cleanly.
2. Snapshot legacy SQLite (`cp data/silentsmile.db data/silentsmile.db.pre_pg_cutover`).
3. Run the atomic migrator & parity verifier:
   ```bash
   SILENT_SMILE_ENV=production DATABASE_URL="$MIGRATOR_DATABASE_URL" \
     npm run db:migrate-sqlite -- data/silentsmile.db
   ```
4. Confirm JSON output reports `"verified": true`, `"ledgerDoubleEntryImbalances": 0`, and 100% table row & asset balance parity before starting `exchange-api` and `trading-engine`.

### D. Backup, Verification & Rollback Drill
- **Create Per-Environment Backup**:
  ```bash
  SILENT_SMILE_ENV=testnet ./deploy/postgres/backup.sh
  ```
- **Verify Integrity Offline (SHA-256 + Double-Entry Ledger Audit)**:
  ```bash
  SILENT_SMILE_ENV=testnet npm run db:verify-backup -- data/backups/testnet/bkp_testnet_xxx.json
  ```
- **Restore Cleanly**:
  ```bash
  SILENT_SMILE_ENV=testnet ./deploy/postgres/restore.sh data/backups/testnet/bkp_testnet_xxx.json
  ```
- **Schema Migration Rollback (non-prod, or `ALLOW_PROD_ROLLBACK=true` in emergency)**:
  ```bash
  SILENT_SMILE_ENV=development npm run db:rollback -- 2
  ```

---

## 5. Observability & Tuning

- **`GET /api/health`**: Exposes active PostgreSQL driver, environment, database name, `criticalPool` vs `workerPool` active/idle/waiting counts, slow queries (`> PG_SLOW_QUERY_MS`), deadlock/serialization retry counters, `pg_stat_activity` active/waiting locks, and `pg_stat_user_tables` live/dead tuples & autovacuum timestamps.
- **`GET /api/metrics`**: Exports `pg_pool_active`, `pg_pool_waiting`, `pg_slow_queries_total`, `pg_deadlock_retries_total`, `pg_serialization_retries_total`, `pg_tx_committed_total`, `pg_tx_rolled_back_total`, `pg_stat_activity_active`, and `pg_stat_activity_waiting_locks`.
- **`docker-compose.ecs.yml` Tunings**: Aggressive autovacuum (`autovacuum_vacuum_scale_factor=0.05`, `autovacuum_analyze_scale_factor=0.02`) for hot `orders`, `trades`, `ledger_entries`, and `bot_jobs` tables; `log_min_duration_statement=100` & `log_lock_waits=on`.
