import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseManager } from '../src/server/db/database';
import { runMigrations } from '../src/server/db/migrations';
import {
  EnvironmentIsolationError,
  resolveAndValidatePgPlan,
} from '../src/server/db/pg/envIsolation';
import {
  MigrationChecksumMismatchError,
  PendingProductionMigrationError,
  getMigrationStatus,
  loadMigrationDefinitions,
  rollbackPgMigration,
  runPgMigrations,
} from '../src/server/db/pg/pgMigrations';
import {
  createPgBackup,
  restorePgBackup,
  verifyBackupFile,
} from '../src/server/db/pg/backupManager';
import { migrateSqliteToPostgres } from '../src/server/db/pg/sqliteToPgMigrator';
import { LedgerService } from '../src/server/ledger/ledgerService';
import { EngineManager } from '../src/server/engine/engineManager';
import { KycService } from '../src/server/kyc/kycService';
import { WalletService } from '../src/server/wallet/walletService';

describe('Phase 2 — PostgreSQL Migration, Environment Isolation, ACID Locking & Recovery', () => {
  let tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(async () => {
    await DatabaseManager.resetInstance();
  });

  afterEach(async () => {
    await DatabaseManager.resetInstance();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it('1. Enforces strict multi-environment isolation & least-privilege DB credentials', async () => {
    // Rejects production DB/role inside development
    expect(() =>
      resolveAndValidatePgPlan({
        envInput: {
          SILENT_SMILE_ENV: 'development',
          DATABASE_URL: 'postgresql://ss_prod_app:test_pw@pg.internal:5432/silent_smile_production',
        } as any,
      })
    ).toThrow(EnvironmentIsolationError);

    // Rejects production DB/role inside testnet
    expect(() =>
      resolveAndValidatePgPlan({
        envInput: {
          SILENT_SMILE_ENV: 'testnet',
          DATABASE_URL: 'postgresql://ss_prod_app:test_pw@pg.internal:5432/silent_smile_production',
        } as any,
      })
    ).toThrow(EnvironmentIsolationError);

    // Rejects reusing DATABASE_URL_PRODUCTION in development even with obscured DB name
    expect(() =>
      resolveAndValidatePgPlan({
        envInput: {
          SILENT_SMILE_ENV: 'development',
          DATABASE_URL: 'postgresql://user_x:test_pw@pg.internal:5432/shared_cluster',
          DATABASE_URL_PRODUCTION: 'postgresql://user_x:test_pw@pg.internal:5432/shared_cluster',
        } as any,
      })
    ).toThrow(EnvironmentIsolationError);

    // Rejects development/testnet credentials in production
    expect(() =>
      resolveAndValidatePgPlan({
        envInput: {
          SILENT_SMILE_ENV: 'production',
          DATABASE_URL: 'postgresql://ss_dev_app:test_pw@pg.internal:5432/silent_smile_development',
        } as any,
      })
    ).toThrow(EnvironmentIsolationError);

    // Rejects cross-targeting testnet <-> development
    expect(() =>
      resolveAndValidatePgPlan({
        envInput: {
          SILENT_SMILE_ENV: 'testnet',
          DATABASE_URL: 'postgresql://ss_dev_app:test_pw@pg.internal:5432/silent_smile_development',
        } as any,
      })
    ).toThrow(EnvironmentIsolationError);

    // Rejects bot-worker / maintenance-worker connecting with privileged/migrator DB role
    expect(() =>
      resolveAndValidatePgPlan({
        serviceRole: 'bot-worker',
        envInput: {
          SILENT_SMILE_ENV: 'production',
          DATABASE_URL: 'postgresql://ss_prod_migrator:test_pw@pg.internal:5432/silent_smile_production',
          WORKER_DATABASE_URL: 'postgresql://ss_prod_migrator:test_pw@pg.internal:5432/silent_smile_production',
        } as any,
      })
    ).toThrow(EnvironmentIsolationError);

    // Valid isolated production bot-worker configuration passes cleanly
    const validBotPlan = resolveAndValidatePgPlan({
      serviceRole: 'bot-worker',
      envInput: {
        SILENT_SMILE_ENV: 'production',
        DATABASE_URL: 'postgresql://ss_prod_app:test_pw@pg.internal:5432/silent_smile_production',
        WORKER_DATABASE_URL: 'postgresql://ss_prod_bot:test_pw@pg.internal:5432/silent_smile_production',
      } as any,
    });
    expect(validBotPlan.env).toBe('production');
    expect(validBotPlan.profile.databaseName).toBe('silent_smile_production');
    expect(validBotPlan.driver).toBe('pg');

    // Cross-environment db_environment_metadata check fails closed if a DB is booted under another env
    const dbDir = makeTempDir('ss-pg-envmeta-');
    const prevEnv = process.env.SILENT_SMILE_ENV;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.SILENT_SMILE_ENV = 'testnet';
      process.env.NODE_ENV = 'test';
      const testnetDb = DatabaseManager.createIsolated(dbDir);
      await testnetDb.initialize();
      await runMigrations(testnetDb);
      const metaRow = await testnetDb.queryOne<{ environment: string }>(
        'SELECT environment FROM db_environment_metadata WHERE id = 1'
      );
      expect(metaRow?.environment).toBe('testnet');
      await testnetDb.close();

      // Re-open the exact testnet storage directory under development -> must block with DB_METADATA_ENV_MISMATCH
      process.env.SILENT_SMILE_ENV = 'development';
      const devMismatchDb = DatabaseManager.createIsolated(dbDir);
      await devMismatchDb.initialize();
      await expect(runMigrations(devMismatchDb)).rejects.toThrow(/Cross-environment contamination blocked/i);
      await devMismatchDb.close();
    } finally {
      if (prevEnv === undefined) delete process.env.SILENT_SMILE_ENV;
      else process.env.SILENT_SMILE_ENV = prevEnv;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  }, 20_000);

  it('2. Enforces versioned PG migrations, SHA-256 tamper protection, SKIP_AUTO_MIGRATE guard, and exact numeric column types', async () => {
    const dbMgr = DatabaseManager.createIsolated(':memory:', { freshInstance: true });
    await dbMgr.initialize();

    try {
      // Production auto-migrate guard blocks startup if pending migrations exist
      await expect(runPgMigrations(dbMgr, { skipAutoMigrate: true })).rejects.toThrow(
        PendingProductionMigrationError
      );

      // Explicit migration applies all 3 base SQL versions cleanly
      const firstRun = await runPgMigrations(dbMgr, { skipAutoMigrate: false });
      expect(firstRun.appliedVersions).toEqual([1, 2, 3]);

      const status = await getMigrationStatus(dbMgr);
      expect(status.applied).toHaveLength(3);
      expect(status.pending).toHaveLength(0);
      expect(status.checksumMismatches).toHaveLength(0);

      // Idempotent second run does not re-apply
      const secondRun = await runPgMigrations(dbMgr, { skipAutoMigrate: false });
      expect(secondRun.appliedVersions).toEqual([]);

      // SHA-256 tamper detection blocks boot if a previously applied migration was edited
      const defs = loadMigrationDefinitions();
      const tampered = defs.map((d) =>
        d.version === 1 ? { ...d, checksum: 'tampered_sha256_hash_value' } : d
      );
      await expect(
        runPgMigrations(dbMgr, { skipAutoMigrate: false, migrationOverrides: tampered })
      ).rejects.toThrow(MigrationChecksumMismatchError);

      // Verify NO floating-point (REAL / DOUBLE PRECISION) columns exist anywhere in schema
      const floatCols = await dbMgr.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND data_type IN ('real', 'double precision')`
      );
      expect(floatCols).toEqual([]);

      // Verify exact PostgreSQL types on financial & audit tables
      const keyTypes = await dbMgr.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND ((table_name = 'ledger_accounts' AND column_name = 'balance')
             OR (table_name = 'orders' AND column_name IN ('price', 'amount'))
             OR (table_name = 'fx_rates' AND column_name = 'rate')
             OR (table_name = 'engine_events' AND column_name IN ('seq_id', 'created_at_ts')))`
      );
      const typeMap = new Map(keyTypes.map((r) => [`${r.table_name}.${r.column_name}`, r.data_type]));
      expect(typeMap.get('ledger_accounts.balance')).toBe('bigint');
      expect(typeMap.get('orders.price')).toBe('bigint');
      expect(typeMap.get('orders.amount')).toBe('bigint');
      expect(typeMap.get('fx_rates.rate')).toBe('numeric');
      expect(typeMap.get('engine_events.seq_id')).toBe('bigint');
      expect(typeMap.get('engine_events.created_at_ts')).toBe('timestamp with time zone');

      // Rollback v3 cleanly in non-prod and re-apply
      const rolledBack = await rollbackPgMigration(dbMgr, { targetVersion: 2 });
      expect(rolledBack.rolledBackVersions).toEqual([3]);
      const statusAfterRollback = await getMigrationStatus(dbMgr);
      expect(statusAfterRollback.pending.map((p) => p.version)).toEqual([3]);

      const reApplied = await runPgMigrations(dbMgr, { skipAutoMigrate: false });
      expect(reApplied.appliedVersions).toEqual([3]);

      // Least-privilege runtime role (no CREATE privilege on schema public) must succeed with skipAutoMigrate=true
      await dbMgr.execScript(`
        CREATE ROLE ss_test_app_nocreate WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
        REVOKE CREATE ON SCHEMA public FROM PUBLIC;
        GRANT USAGE ON SCHEMA public TO ss_test_app_nocreate;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ss_test_app_nocreate;
        GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ss_test_app_nocreate;
      `);
      await dbMgr.runInTransaction(async () => {
        await dbMgr.execScript('SET LOCAL ROLE ss_test_app_nocreate');
        const check = await runPgMigrations(dbMgr, { skipAutoMigrate: true });
        expect(check.appliedVersions).toEqual([]);
        const statusCheck = await getMigrationStatus(dbMgr);
        expect(statusCheck.applied).toHaveLength(3);
      });
    } finally {
      await dbMgr.close();
    }
  }, 20_000);

  it('3. Prevents double-spend under concurrent orders & withdrawals via ACID locking and supports SAVEPOINT + deadlock retry', async () => {
    const dbMgr = DatabaseManager.createIsolated(':memory:', { freshInstance: true });
    await dbMgr.initialize();
    await runMigrations(dbMgr);

    try {
      const ledger = new LedgerService(dbMgr);
      const kyc = new KycService(dbMgr);
      const wallet = new WalletService(dbMgr, ledger, kyc);
      const engineMgr = new EngineManager(dbMgr, ledger);
      await engineMgr.initialize();

      const now = Date.now();
      await dbMgr.execute(
        `INSERT INTO users (id, email, password_hash, role, status, kyc_level, created_at, updated_at)
         VALUES ('usr_race_buyer', 'race_buyer@test.io', 'hash', 'trader', 'active', 2, ?, ?),
                ('usr_race_wtd', 'race_wtd@test.io', 'hash', 'trader', 'active', 2, ?, ?)`,
        [now, now, now, now]
      );

      // Give usr_race_buyer enough IDR for ONLY 1 BTC order of 0.1 BTC @ 1,000,000,000 IDR (= 100,000,000 IDR)
      await ledger.deposit('usr_race_buyer', 'IDR', 120_000_000, 'race_dep_buyer');
      const engine = engineMgr.getEngine('BTC/IDR');

      const orderResults = await Promise.allSettled([
        engine.submitOrder({
          userId: 'usr_race_buyer',
          side: 'BUY',
          orderType: 'LIMIT',
          price: 1_000_000_000,
          amount: 10_000_000, // 100M IDR
        }),
        engine.submitOrder({
          userId: 'usr_race_buyer',
          side: 'BUY',
          orderType: 'LIMIT',
          price: 1_000_000_000,
          amount: 10_000_000, // 100M IDR
        }),
        engine.submitOrder({
          userId: 'usr_race_buyer',
          side: 'BUY',
          orderType: 'LIMIT',
          price: 1_000_000_000,
          amount: 10_000_000, // 100M IDR
        }),
      ]);

      const succeededOrders = orderResults.filter((r) => r.status === 'fulfilled');
      const rejectedOrders = orderResults.filter((r) => r.status === 'rejected');
      expect(succeededOrders).toHaveLength(1);
      expect(rejectedOrders).toHaveLength(2);

      // Concurrent withdrawals against 50,000 USDT atomic balance: each requests 35,000 -> max 1 succeeds
      await ledger.deposit('usr_race_wtd', 'USDT', 50_000, 'race_dep_wtd');
      const wtdResults = await Promise.allSettled([
        wallet.requestWithdrawal({
          userId: 'usr_race_wtd',
          asset: 'USDT',
          amount: 35_000,
          fee: 1,
          destinationAddress: 'TTestAddress111111111111111111111',
        }),
        wallet.requestWithdrawal({
          userId: 'usr_race_wtd',
          asset: 'USDT',
          amount: 35_000,
          fee: 1,
          destinationAddress: 'TTestAddress222222222222222222222',
        }),
      ]);
      expect(wtdResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(wtdResults.filter((r) => r.status === 'rejected')).toHaveLength(1);

      const balAfterRace = await ledger.getBalance('usr_race_wtd', 'USDT');
      expect(balAfterRace.available).toBe(15_000);
      expect(balAfterRace.lockedWithdraw).toBe(35_000);

      // Transaction rollback reverts partial changes atomically
      await expect(
        dbMgr.runInTransaction(async () => {
          await ledger.deposit('usr_rollback_check', 'USDT', 999, 'tx_should_rollback');
          throw new Error('SIMULATED_MID_TX_CRASH');
        })
      ).rejects.toThrow('SIMULATED_MID_TX_CRASH');
      const rolledBal = await ledger.getBalance('usr_rollback_check', 'USDT');
      expect(rolledBal.total).toBe(0);

      // Nested SAVEPOINT isolates inner error while outer transaction commits cleanly
      await dbMgr.runInTransaction(async () => {
        await ledger.deposit('usr_savepoint_check', 'USDT', 500, 'tx_outer_ok');
        await expect(
          dbMgr.runInTransaction(async () => {
            await ledger.deposit('usr_savepoint_check', 'USDT', 1000, 'tx_inner_fail');
            throw new Error('INNER_SAVEPOINT_ROLLBACK');
          })
        ).rejects.toThrow('INNER_SAVEPOINT_ROLLBACK');
      });
      const spBal = await ledger.getBalance('usr_savepoint_check', 'USDT');
      expect(spBal.available).toBe(500);

      // Exponential retry on PostgreSQL SQLSTATE 40P01 (deadlock) & 40001 (serialization)
      let attempts = 0;
      const retryResult = await dbMgr.runInTransaction(
        async () => {
          attempts += 1;
          if (attempts === 1) {
            const err: any = new Error('deadlock detected');
            err.code = '40P01';
            throw err;
          }
          if (attempts === 2) {
            const err: any = new Error('could not serialize access');
            err.code = '40001';
            throw err;
          }
          return 'recovered_ok';
        },
        { maxRetries: 3 }
      );
      expect(retryResult).toBe('recovered_ok');
      expect(attempts).toBe(3);

      const stats = dbMgr.getPoolStats();
      expect(stats.metrics.deadlockRetriesCount).toBe(1);
      expect(stats.metrics.serializationRetriesCount).toBe(1);

      const audit = await ledger.verifyLedgerIntegrity();
      expect(audit.isValid).toBe(true);
      expect(audit.errors).toEqual([]);
    } finally {
      await dbMgr.close();
    }
  }, 20_000);

  it('4. Isolates critical vs worker pool lanes and exposes PostgreSQL monitoring snapshot', async () => {
    const dbMgr = DatabaseManager.createIsolated(':memory:', { freshInstance: true });
    await dbMgr.initialize();
    await runMigrations(dbMgr);

    try {
      const workerMax = dbMgr.getConnectionPlan().workerPoolMax;

      // Saturate ALL worker lane slots + queue overflow concurrently without filling critical lane queue
      let criticalQueueWaitingDuringWorkerBurst = 0;
      let workerQueueActiveOrWaiting = 0;
      const workerTasks = Array.from({ length: workerMax + 2 }, () =>
        dbMgr.runInTransaction(
          async () => {
            await new Promise((r) => setTimeout(r, 15));
            return true;
          },
          { lane: 'worker' }
        )
      );

      // Sample pool queues mid-burst and verify critical query still executes promptly
      const burstStats = dbMgr.getPoolStats();
      workerQueueActiveOrWaiting = burstStats.workerPool.active + burstStats.workerPool.waiting;
      criticalQueueWaitingDuringWorkerBurst = burstStats.criticalPool.waiting;

      const criticalStart = Date.now();
      const critRes = await dbMgr.queryOne<{ val: number }>('SELECT 42 as val', [], 'critical');
      const criticalElapsed = Date.now() - criticalStart;
      expect(critRes?.val).toBe(42);
      expect(criticalElapsed).toBeLessThan(250);
      expect(workerQueueActiveOrWaiting).toBeGreaterThanOrEqual(workerMax);
      expect(criticalQueueWaitingDuringWorkerBurst).toBe(0);

      await Promise.all(workerTasks);

      const snapshot = await dbMgr.getPgMonitoringSnapshot();
      expect(snapshot.poolStats.driver).toBe('pglite');
      expect(snapshot.poolStats.criticalPool.max).toBeGreaterThan(snapshot.poolStats.workerPool.max);
      expect(snapshot.pgVersion.toLowerCase()).toContain('postgresql');
      expect(snapshot.poolStats.criticalPool.totalQueries).toBeGreaterThan(0);
      expect(snapshot.poolStats.workerPool.totalQueries).toBeGreaterThanOrEqual(0);
      expect(snapshot.activeConnections).toBeGreaterThanOrEqual(0);
    } finally {
      await dbMgr.close();
    }
  }, 15_000);

  it('5. Persists full ledger, open order book, trades, and engine_events across disk restart recovery', async () => {
    const persistDir = makeTempDir('ss-pg-restart-');
    const prevEnv = process.env.SILENT_SMILE_ENV;
    process.env.SILENT_SMILE_ENV = 'development';

    try {
      // Boot #1: Deposit, rest maker ask, partially fill with taker bid, close cleanly
      const db1 = DatabaseManager.createIsolated(persistDir);
      await db1.initialize();
      await runMigrations(db1);
      const ledger1 = new LedgerService(db1);
      const engMgr1 = new EngineManager(db1, ledger1);
      await engMgr1.initialize();

      const now = Date.now();
      await db1.execute(
        `INSERT INTO users (id, email, password_hash, role, status, kyc_level, created_at, updated_at)
         VALUES ('u_rst_maker', 'rmaker@test.io', 'h', 'trader', 'active', 2, ?, ?),
                ('u_rst_taker', 'rtaker@test.io', 'h', 'trader', 'active', 2, ?, ?)`,
        [now, now, now, now]
      );
      await ledger1.deposit('u_rst_maker', 'BTC', 100_000_000, 'rst_dep_btc');
      await ledger1.deposit('u_rst_taker', 'IDR', 2_000_000_000, 'rst_dep_idr');

      const eng1 = engMgr1.getEngine('BTC/IDR');
      await eng1.submitOrder({
        userId: 'u_rst_maker',
        side: 'SELL',
        orderType: 'LIMIT',
        price: 1_500_000_000,
        amount: 50_000_000,
      });
      await eng1.submitOrder({
        userId: 'u_rst_taker',
        side: 'BUY',
        orderType: 'LIMIT',
        price: 1_500_000_000,
        amount: 20_000_000,
      });
      await db1.close();

      // Boot #2: Fresh DatabaseManager & EngineManager against same PostgreSQL storage dir
      const db2 = DatabaseManager.createIsolated(persistDir);
      await db2.initialize();
      await runMigrations(db2);
      const ledger2 = new LedgerService(db2);
      const engMgr2 = new EngineManager(db2, ledger2);
      await engMgr2.initialize();

      const depth = engMgr2.getDepth('BTC/IDR', 10);
      expect(depth.asks).toHaveLength(1);
      expect(depth.asks[0].price).toBe(1_500_000_000);
      expect(depth.asks[0].amount).toBe(30_000_000);

      const makerBtc = await ledger2.getBalance('u_rst_maker', 'BTC');
      expect(makerBtc.available).toBe(50_000_000);
      expect(makerBtc.lockedOrder).toBe(30_000_000);

      const tradesCount = await db2.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM trades');
      expect(Number(tradesCount?.cnt)).toBe(1);

      const audit = await ledger2.verifyLedgerIntegrity();
      expect(audit.isValid).toBe(true);
      await db2.close();
    } finally {
      if (prevEnv === undefined) delete process.env.SILENT_SMILE_ENV;
      else process.env.SILENT_SMILE_ENV = prevEnv;
    }
  }, 20_000);

  it('6. Creates SHA-256 verified backups, detects tampering, blocks cross-env restore, and restores wiped state cleanly', async () => {
    const backupDir = makeTempDir('ss-pg-bkp-');
    const prevEnv = process.env.SILENT_SMILE_ENV;
    process.env.SILENT_SMILE_ENV = 'development';

    const dbMgr = DatabaseManager.createIsolated(':memory:', { freshInstance: true });
    await dbMgr.initialize();
    await runMigrations(dbMgr);

    try {
      const ledger = new LedgerService(dbMgr);
      const engMgr = new EngineManager(dbMgr, ledger);
      await engMgr.initialize();

      const now = Date.now();
      await dbMgr.execute(
        `INSERT INTO users (id, email, password_hash, role, status, kyc_level, created_at, updated_at)
         VALUES ('u_bkp', 'bkp@test.io', 'h', 'trader', 'active', 2, ?, ?)`,
        [now, now]
      );
      await ledger.deposit('u_bkp', 'USDT', 75_000, 'dep_bkp_usdt');
      await ledger.deposit('u_bkp', 'BTC', 1_000_000, 'dep_bkp_btc');
      await engMgr.getEngine('BTC/IDR').submitOrder({
        userId: 'u_bkp',
        side: 'SELL',
        orderType: 'LIMIT',
        price: 1_500_000_000,
        amount: 500_000,
      });

      const { filePath, artifact } = await createPgBackup(dbMgr, backupDir);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(artifact.rowCounts.orders).toBe(1);
      expect(verifyBackupFile(filePath).valid).toBe(true);

      // Tampering detection
      const tamperedPath = path.join(backupDir, 'tampered.json');
      const tamperedObj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      tamperedObj.data.ledger_accounts[0].balance = 999999999;
      fs.writeFileSync(tamperedPath, JSON.stringify(tamperedObj), 'utf8');
      const tamperCheck = verifyBackupFile(tamperedPath);
      expect(tamperCheck.valid).toBe(false);
      expect(tamperCheck.errors.length).toBeGreaterThan(0);

      // Cross-environment restore guard (backup created in 'development' cannot restore into 'testnet' without override)
      process.env.SILENT_SMILE_ENV = 'testnet';
      const testnetDb = DatabaseManager.createIsolated(':memory:', { freshInstance: true });
      await testnetDb.initialize();
      await runMigrations(testnetDb);
      await expect(restorePgBackup(testnetDb, filePath)).rejects.toThrow(/Refusing to restore/i);
      await testnetDb.close();
      process.env.SILENT_SMILE_ENV = 'development';

      // Wipe orders, ledger entries/transactions/accounts, and restore from backup cleanly
      await dbMgr.execute('DELETE FROM engine_events');
      await dbMgr.execute('DELETE FROM orders');
      await dbMgr.execute('DELETE FROM ledger_entries');
      await dbMgr.execute('DELETE FROM ledger_transactions');
      await dbMgr.execute('DELETE FROM ledger_accounts');
      expect((await ledger.getBalance('u_bkp', 'USDT')).available).toBe(0);

      const restoreSummary = await restorePgBackup(dbMgr, filePath);
      expect(restoreSummary.restoredBackupId).toBe(artifact.backupId);
      expect((await ledger.getBalance('u_bkp', 'USDT')).available).toBe(75_000);
      expect((await ledger.getBalance('u_bkp', 'BTC')).lockedOrder).toBe(500_000);
      expect((await ledger.verifyLedgerIntegrity()).isValid).toBe(true);

      // Verify BIGSERIAL sequence on engine_events was synchronized past restored max(seq_id)
      const seqInsert = await dbMgr.execute(
        `INSERT INTO engine_events (pair_id, event_type, payload_json, timestamp)
         VALUES ('BTC/IDR', 'TEST_POST_RESTORE', '{}', ?) RETURNING seq_id`,
        [Date.now()]
      );
      expect(Number(seqInsert.rows[0].seq_id)).toBeGreaterThan(1);
    } finally {
      if (prevEnv === undefined) delete process.env.SILENT_SMILE_ENV;
      else process.env.SILENT_SMILE_ENV = prevEnv;
      await dbMgr.close();
    }
  }, 20_000);

  it('7. Migrates legacy SQLite database into PostgreSQL with 100% row, asset sum, order/trade, and double-entry parity', async () => {
    const sqliteDir = makeTempDir('ss-sqlite-src-');
    const sqlitePath = path.join(sqliteDir, 'legacy.db');

    // Create a genuine legacy SQLite file via sql.js
    const SQL = await initSqlJs();
    const sdb = new SQL.Database();
    const now = Date.now();

    sdb.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, role TEXT, status TEXT, kyc_level INTEGER, daily_withdraw_limit_idr INTEGER, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE market_pairs (id TEXT PRIMARY KEY, base_asset TEXT, quote_asset TEXT, base_precision INTEGER, quote_precision INTEGER, min_order_size INTEGER, maker_fee_bps INTEGER, taker_fee_bps INTEGER, is_active INTEGER, trading_status TEXT);
      CREATE TABLE ledger_accounts (id TEXT PRIMARY KEY, user_id TEXT, asset TEXT, account_type TEXT, balance INTEGER, created_at INTEGER);
      CREATE TABLE ledger_transactions (id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE, category TEXT, description TEXT, actor_id TEXT, created_at INTEGER);
      CREATE TABLE ledger_entries (id TEXT PRIMARY KEY, transaction_id TEXT, account_id TEXT, asset TEXT, entry_type TEXT, amount INTEGER, balance_before INTEGER, balance_after INTEGER, created_at INTEGER);
      CREATE TABLE orders (id TEXT PRIMARY KEY, user_id TEXT, pair_id TEXT, side TEXT, order_type TEXT, price INTEGER, amount INTEGER, filled_amount INTEGER, remaining_amount INTEGER, status TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE trades (id TEXT PRIMARY KEY, pair_id TEXT, price INTEGER, amount INTEGER, total INTEGER, side TEXT, maker_order_id TEXT, taker_order_id TEXT, maker_user_id TEXT, taker_user_id TEXT, maker_fee INTEGER, taker_fee INTEGER, timestamp INTEGER);
      CREATE TABLE withdrawals (id TEXT PRIMARY KEY, user_id TEXT, asset TEXT, amount INTEGER, fee INTEGER, destination_address TEXT, status TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE mm_bots (id TEXT PRIMARY KEY, name TEXT, strategy TEXT, account_id TEXT, target_market_symbol TEXT, mapping_config_json TEXT, risk_profile_json TEXT, status TEXT, created_by TEXT, created_at INTEGER, updated_at INTEGER);
    `);

    sdb.run(
      `INSERT INTO users VALUES ('u_leg_1', 'legacy@test.io', 'hash_abc', 'trader', 'active', 2, 50000000, ?, ?)`,
      [now, now]
    );
    sdb.run(
      `INSERT INTO market_pairs VALUES ('BTC/IDR', 'BTC', 'IDR', 8, 0, 10000, 10, 15, 1, 'OPEN')`
    );
    sdb.run(
      `INSERT INTO ledger_accounts VALUES
        ('acc_sys_idr', 'sys_treasury', 'IDR', 'AVAILABLE', -100000000, ?),
        ('acc_u1_idr', 'u_leg_1', 'IDR', 'AVAILABLE', 100000000, ?)`,
      [now, now]
    );
    sdb.run(
      `INSERT INTO ledger_transactions VALUES ('ltx_1', 'idem_leg_1', 'DEPOSIT', 'Legacy VA deposit', 'u_leg_1', ?)`,
      [now]
    );
    sdb.run(
      `INSERT INTO ledger_entries VALUES
        ('le_1', 'ltx_1', 'acc_sys_idr', 'IDR', 'DEBIT', 100000000, 0, -100000000, ?),
        ('le_2', 'ltx_1', 'acc_u1_idr', 'IDR', 'CREDIT', 100000000, 0, 100000000, ?)`,
      [now, now]
    );
    sdb.run(
      `INSERT INTO orders VALUES ('ord_leg_1', 'u_leg_1', 'BTC/IDR', 'BUY', 'LIMIT', 1500000000, 5000000, 5000000, 0, 'FILLED', ?, ?)`,
      [now, now]
    );
    sdb.run(
      `INSERT INTO trades VALUES ('trd_leg_1', 'BTC/IDR', 1500000000, 5000000, 75000000, 'BUY', 'ord_m', 'ord_leg_1', 'u_mm', 'u_leg_1', 0, 7500, ?)`,
      [now]
    );
    sdb.run(
      `INSERT INTO mm_bots VALUES ('bot_leg_1', 'Legacy MM', 'DEPTH_LIQUIDITY', 'u_leg_1', 'BTC/IDR', '{}', '{}', 'STOPPED', 'u_leg_1', ?, ?)`,
      [now, now]
    );

    fs.writeFileSync(sqlitePath, Buffer.from(sdb.export()));
    sdb.close();

    const pgDb = DatabaseManager.createIsolated(':memory:', { freshInstance: true });
    await pgDb.initialize();
    await runMigrations(pgDb);

    try {
      const report = await migrateSqliteToPostgres(pgDb, sqlitePath);
      expect(report.verified).toBe(true);
      expect(report.errors).toEqual([]);
      expect(report.ledgerDoubleEntryImbalances).toBe(0);
      expect(report.ordersMatch).toEqual({
        sqliteCount: 1,
        pgCount: 1,
        sqliteAmountSum: 5000000,
        pgAmountSum: 5000000,
        match: true,
      });
      expect(report.tradesMatch.match).toBe(true);
      expect(report.ledgerAssetSums).toEqual([
        { asset: 'IDR', sqliteTotal: 0, pgTotal: 0, match: true },
      ]);

      const ledger = new LedgerService(pgDb);
      const u1Bal = await ledger.getBalance('u_leg_1', 'IDR');
      expect(u1Bal.available).toBe(100_000_000);
      expect((await ledger.verifyLedgerIntegrity()).isValid).toBe(true);
    } finally {
      await pgDb.close();
    }
  }, 20_000);
});
