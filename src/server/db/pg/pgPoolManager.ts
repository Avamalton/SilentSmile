import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { Pool, PoolClient, types as pgTypes } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import {
  PoolLane,
  ResolvedPgConnectionPlan,
  resolveAndValidatePgPlan,
} from './envIsolation';

// Configure deterministic, precision-safe type parsers for PostgreSQL OIDs on both pg & PGlite:
// OID 20 = INT8 (BIGINT), OID 1700 = NUMERIC
function parsePgInt8(val: string): number | string {
  const num = Number(val);
  return Number.isSafeInteger(num) ? num : val;
}

function parsePgNumeric(val: string): number | string {
  // Keep integers larger than MAX_SAFE_INTEGER as exact string
  if (/^-?\d+$/.test(val)) {
    const n = Number(val);
    return Number.isSafeInteger(n) ? n : val;
  }
  const f = Number(val);
  return Number.isFinite(f) ? f : val;
}

pgTypes.setTypeParser(20, parsePgInt8);
pgTypes.setTypeParser(1700, parsePgNumeric);

export interface PgTransactionOptions {
  isolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
  lane?: PoolLane;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  maxRetries?: number;
}

export interface PgPoolStats {
  driver: 'pg' | 'pglite';
  environment: string;
  databaseName: string;
  criticalPool: {
    max: number;
    active: number;
    idle: number;
    waiting: number;
    totalQueries: number;
  };
  workerPool: {
    max: number;
    active: number;
    idle: number;
    waiting: number;
    totalQueries: number;
  };
  metrics: {
    slowQueriesCount: number;
    deadlockRetriesCount: number;
    serializationRetriesCount: number;
    txCommittedCount: number;
    txRolledBackCount: number;
    errorsCount: number;
  };
}

export interface SlowQueryRecord {
  sql: string;
  durationMs: number;
  lane: PoolLane;
  timestamp: number;
}

interface TxContext {
  lane: PoolLane;
  depth: number;
  queryRaw: (sql: string, params: any[]) => Promise<{ rows: any[]; rowCount: number }>;
  execRaw: (sql: string) => Promise<void>;
}

/**
 * Converts SQLite/MySQL-style `?` positional parameters outside string literals and comments
 * into PostgreSQL `$1, $2, ...` placeholders. Already-numbered `$1` queries pass through untouched.
 */
export function compilePgPlaceholders(sql: string): string {
  if (!sql.includes('?')) return sql;

  let out = '';
  let paramIdx = 1;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += "'";
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"' && next === '"') {
        out += '"';
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      out += '--';
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '/*';
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === '?') {
      out += `$${paramIdx++}`;
      continue;
    }

    out += ch;
  }

  return out;
}

class AsyncLaneGate {
  private activeCount = 0;
  private waitQueue: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(private readonly maxConcurrent: number, private readonly acquireTimeoutMs: number = 3000) {}

  public async acquire(): Promise<() => void> {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.release();
      };
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          this.activeCount += 1;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.release();
          });
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };

      const timer = setTimeout(() => {
        const idx = this.waitQueue.indexOf(waiter);
        if (idx >= 0) this.waitQueue.splice(idx, 1);
        reject(new Error(`PostgreSQL pool acquire timeout after ${this.acquireTimeoutMs}ms (max=${this.maxConcurrent})`));
      }, this.acquireTimeoutMs);

      this.waitQueue.push(waiter);
    });
  }

  private release(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next.resolve();
    }
  }

  public getStats() {
    return {
      max: this.maxConcurrent,
      active: this.activeCount,
      idle: Math.max(0, this.maxConcurrent - this.activeCount),
      waiting: this.waitQueue.length,
    };
  }
}

// Process-wide cached in-memory PGlite singleton for rapid Vitest test schema resets
let sharedMemoryPglite: PGlite | null = null;
let sharedMemoryPglitePromise: Promise<PGlite> | null = null;

async function getSharedMemoryPglite(): Promise<PGlite> {
  if (sharedMemoryPglite) return sharedMemoryPglite;
  if (!sharedMemoryPglitePromise) {
    sharedMemoryPglitePromise = PGlite.create({
      parsers: {
        20: parsePgInt8,
        1700: parsePgNumeric,
      },
    }).then((instance) => {
      sharedMemoryPglite = instance;
      return instance;
    });
  }
  return sharedMemoryPglitePromise;
}

function normalizeErrorCode(err: any): string {
  return String(err?.code || err?.cause?.code || '');
}

function isRetryablePgError(err: any): boolean {
  const code = normalizeErrorCode(err);
  // 40P01 = deadlock_detected, 40001 = serialization_failure
  return code === '40P01' || code === '40001';
}

export class PgPoolManager {
  public readonly plan: ResolvedPgConnectionPlan;
  private criticalPool: Pool | null = null;
  private workerPool: Pool | null = null;
  private pglite: PGlite | null = null;
  private pgliteOwnerLockPath: string | null = null;
  private isSharedMemoryInstance = false;

  // Embedded/logical pool lane gates & mutex
  private criticalGate: AsyncLaneGate;
  private workerGate: AsyncLaneGate;
  private pgliteTxMutex: Promise<void> = Promise.resolve();

  private txStorage = new AsyncLocalStorage<TxContext>();
  private initialized = false;

  // Metrics
  private criticalQueries = 0;
  private workerQueries = 0;
  private slowQueries: SlowQueryRecord[] = [];
  private slowQueriesCount = 0;
  private deadlockRetriesCount = 0;
  private serializationRetriesCount = 0;
  private txCommittedCount = 0;
  private txRolledBackCount = 0;
  private errorsCount = 0;

  constructor(options: { storageOverride?: string; freshInstance?: boolean } = {}) {
    this.plan = resolveAndValidatePgPlan({ storageOverride: options.storageOverride });
    this.criticalGate = new AsyncLaneGate(this.plan.criticalPoolMax, 4000);
    this.workerGate = new AsyncLaneGate(this.plan.workerPoolMax, 1500);
    this._freshInstance = Boolean(options.freshInstance);
  }

  private _freshInstance = false;

  public async initialize(): Promise<void> {
    if (this.initialized) return;

    if (this.plan.driver === 'pg') {
      const sslConfig =
        this.plan.sslMode === 'disable'
          ? false
          : { rejectUnauthorized: this.plan.sslMode === 'verify-full' };

      this.criticalPool = new Pool({
        connectionString: this.plan.criticalConnectionString!,
        max: this.plan.criticalPoolMax,
        min: Math.min(this.plan.criticalPoolMin, this.plan.criticalPoolMax),
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 4000,
        statement_timeout: this.plan.statementTimeoutMs,
        lock_timeout: this.plan.lockTimeoutMs,
        application_name: `silentsmile_${this.plan.env}_critical`,
        ssl: sslConfig,
      });

      this.workerPool = new Pool({
        connectionString: this.plan.workerConnectionString || this.plan.criticalConnectionString!,
        max: this.plan.workerPoolMax,
        min: 1,
        idleTimeoutMillis: 15_000,
        connectionTimeoutMillis: 2000,
        statement_timeout: this.plan.statementTimeoutMs,
        lock_timeout: this.plan.lockTimeoutMs,
        application_name: `silentsmile_${this.plan.env}_worker`,
        ssl: sslConfig,
      });

      this.criticalPool.on('error', (err) => {
        this.errorsCount += 1;
        console.error('[PgPool:critical] Unexpected pool error:', err.message);
      });
      this.workerPool.on('error', (err) => {
        this.errorsCount += 1;
        console.error('[PgPool:worker] Unexpected pool error:', err.message);
      });

      // Verify connectivity eagerly (fail-closed)
      const client = await this.criticalPool.connect();
      try {
        await client.query('SELECT 1');
      } finally {
        client.release();
      }
      this.initialized = true;
      return;
    }

    // Embedded PostgreSQL 16 (@electric-sql/pglite)
    if (this.plan.pgliteStoragePath === ':memory:') {
      if (this._freshInstance) {
        this.pglite = await PGlite.create({
          parsers: {
            20: parsePgInt8,
            1700: parsePgNumeric,
          },
        });
        this.isSharedMemoryInstance = false;
      } else {
        this.pglite = await getSharedMemoryPglite();
        this.isSharedMemoryInstance = true;
        // Clean reset of public schema in ~10ms for isolated test cases
        await this.pglite.exec('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
      }
    } else {
      const targetDir = path.resolve(this.plan.pgliteStoragePath);
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      // Guard against stale postmaster.pid left behind after SIGKILL / abrupt container pause
      const ownerLockPath = path.join(targetDir, '.ss_owner_pid');
      if (fs.existsSync(ownerLockPath)) {
        const existingPid = Number(fs.readFileSync(ownerLockPath, 'utf8').trim());
        if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
          let ownerAlive = false;
          try {
            process.kill(existingPid, 0);
            ownerAlive = true;
          } catch {
            ownerAlive = false;
          }
          if (ownerAlive) {
            throw new Error(
              `PGlite directory ${targetDir} is already locked by running process PID ${existingPid}`
            );
          }
        }
      }

      // Prune any leftover non-prod recovery directories from prior ungraceful container stops
      if (this.plan.env !== 'production') {
        const parentDir = path.dirname(targetDir);
        const baseName = path.basename(targetDir);
        try {
          for (const entry of fs.readdirSync(parentDir)) {
            if (entry.startsWith(`${baseName}.corrupt.`) || entry.startsWith(`${baseName}.incomplete.`)) {
              fs.rmSync(path.join(parentDir, entry), { recursive: true, force: true });
            }
          }
        } catch {}
      }

      const pgVersionPath = path.join(targetDir, 'PG_VERSION');
      const pgConfPath = path.join(targetDir, 'postgresql.conf');
      if (fs.existsSync(pgVersionPath) && !fs.existsSync(pgConfPath)) {
        if (this.plan.env === 'production') {
          throw new Error(
            `PostgreSQL embedded directory ${targetDir} is incomplete (missing postgresql.conf). Refusing automatic reset in production; restore from backup.`
          );
        }
        console.log(
          `[PgPoolManager] Re-initializing incomplete ${this.plan.env} PGlite directory cleanly.`
        );
        fs.rmSync(targetDir, { recursive: true, force: true });
        fs.mkdirSync(targetDir, { recursive: true });
      }

      const stalePidFile = path.join(targetDir, 'postmaster.pid');
      if (fs.existsSync(stalePidFile)) {
        fs.rmSync(stalePidFile, { force: true });
      }
      fs.writeFileSync(ownerLockPath, String(process.pid), 'utf8');
      this.pgliteOwnerLockPath = ownerLockPath;

      try {
        this.pglite = await PGlite.create({
          dataDir: targetDir,
          parsers: {
            20: parsePgInt8,
            1700: parsePgNumeric,
          },
        });
      } catch (initErr: any) {
        if (this.plan.env === 'production') {
          throw initErr;
        }
        console.log(
          `[PgPoolManager] Re-initializing ${this.plan.env} PGlite workspace cleanly after ungraceful stop.`
        );
        fs.rmSync(targetDir, { recursive: true, force: true });
        fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(ownerLockPath, String(process.pid), 'utf8');
        this.pglite = await PGlite.create({
          dataDir: targetDir,
          parsers: {
            20: parsePgInt8,
            1700: parsePgNumeric,
          },
        });
      }
      await this.pglite.exec('CHECKPOINT;').catch(() => {});
      this.isSharedMemoryInstance = false;
    }

    this.initialized = true;
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  private recordTiming(sql: string, durationMs: number, lane: PoolLane): void {
    if (lane === 'critical') this.criticalQueries += 1;
    else this.workerQueries += 1;

    if (durationMs >= this.plan.slowQueryThresholdMs) {
      this.slowQueriesCount += 1;
      const condensed = sql.replace(/\s+/g, ' ').trim().slice(0, 220);
      this.slowQueries.push({ sql: condensed, durationMs, lane, timestamp: Date.now() });
      if (this.slowQueries.length > 100) this.slowQueries.shift();
      console.warn(`[PgSlowQuery:${lane}] ${durationMs.toFixed(1)}ms | ${condensed}`);
    }
  }

  private async runPgliteSerialized<T>(fn: (pg: PGlite) => Promise<T>): Promise<T> {
    if (!this.pglite) throw new Error('PostgreSQL database not initialized');
    const pg = this.pglite;
    const prev = this.pgliteTxMutex;
    let releaseMutex!: () => void;
    this.pgliteTxMutex = new Promise<void>((res) => {
      releaseMutex = res;
    });
    await prev;
    try {
      return await fn(pg);
    } finally {
      releaseMutex();
    }
  }

  public async query<T = any>(sql: string, params: any[] = [], lane: PoolLane = 'critical'): Promise<T[]> {
    const res = await this.rawQuery(sql, params, lane);
    return res.rows as T[];
  }

  public async queryOne<T = any>(sql: string, params: any[] = [], lane: PoolLane = 'critical'): Promise<T | null> {
    const rows = await this.query<T>(sql, params, lane);
    return rows.length > 0 ? rows[0] : null;
  }

  public async execute(sql: string, params: any[] = [], lane: PoolLane = 'critical'): Promise<{ rowCount: number; rows: any[] }> {
    return this.rawQuery(sql, params, lane);
  }

  public async execScript(sql: string): Promise<void> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      await activeTx.execRaw(sql);
      return;
    }

    if (this.plan.driver === 'pg') {
      const client = await this.criticalPool!.connect();
      try {
        await client.query(sql);
      } finally {
        client.release();
      }
      return;
    }

    await this.runPgliteSerialized(async (pg) => {
      await pg.exec(sql);
    });
  }

  private async rawQuery(
    sql: string,
    params: any[] = [],
    lane: PoolLane = 'critical'
  ): Promise<{ rows: any[]; rowCount: number }> {
    const compiled = compilePgPlaceholders(sql);
    const activeTx = this.txStorage.getStore();
    const start = performance.now();

    if (activeTx) {
      try {
        const res = await activeTx.queryRaw(compiled, params);
        this.recordTiming(compiled, performance.now() - start, activeTx.lane);
        return res;
      } catch (err) {
        this.errorsCount += 1;
        throw err;
      }
    }

    if (this.plan.driver === 'pg') {
      const pool = lane === 'worker' ? this.workerPool! : this.criticalPool!;
      const gate = lane === 'worker' ? this.workerGate : this.criticalGate;
      const releaseGate = await gate.acquire();
      let client: PoolClient | null = null;
      try {
        client = await pool.connect();
        const res = await client.query(compiled, params);
        this.recordTiming(compiled, performance.now() - start, lane);
        return { rows: res.rows || [], rowCount: res.rowCount ?? 0 };
      } catch (err) {
        this.errorsCount += 1;
        throw err;
      } finally {
        if (client) client.release();
        releaseGate();
      }
    }

    const gate = lane === 'worker' ? this.workerGate : this.criticalGate;
    const releaseGate = await gate.acquire();
    try {
      const res = await this.runPgliteSerialized(async (pg) => {
        const qRes = await pg.query(compiled, params);
        return { rows: (qRes.rows || []) as any[], rowCount: qRes.affectedRows ?? (qRes.rows?.length || 0) };
      });
      this.recordTiming(compiled, performance.now() - start, lane);
      return res;
    } catch (err) {
      this.errorsCount += 1;
      throw err;
    } finally {
      releaseGate();
    }
  }

  /**
   * Executes work inside a genuine PostgreSQL transaction (BEGIN / COMMIT / ROLLBACK)
   * with AsyncLocalStorage connection binding, configurable isolation levels,
   * SAVEPOINT nesting, statement/lock timeouts, and 40P01/40001 retries.
   */
  public async runInTransaction<T>(
    action: () => Promise<T> | T,
    options: PgTransactionOptions = {}
  ): Promise<T> {
    const existing = this.txStorage.getStore();
    if (existing) {
      const nextDepth = existing.depth + 1;
      const spName = `sp_${nextDepth}`;
      await existing.execRaw(`SAVEPOINT ${spName}`);
      try {
        const result = await this.txStorage.run(
          { ...existing, depth: nextDepth },
          async () => await action()
        );
        await existing.execRaw(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (err) {
        try {
          await existing.execRaw(`ROLLBACK TO SAVEPOINT ${spName}`);
        } catch {}
        throw err;
      }
    }

    const lane: PoolLane = options.lane || 'critical';
    const maxRetries = options.maxRetries ?? 3;
    const isolation = options.isolationLevel || 'READ COMMITTED';
    const stmtTimeout = options.statementTimeoutMs ?? this.plan.statementTimeoutMs;
    const lockTimeout = options.lockTimeoutMs ?? this.plan.lockTimeoutMs;

    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        return await this.executeTopLevelTransaction(
          action,
          lane,
          isolation,
          stmtTimeout,
          lockTimeout
        );
      } catch (err) {
        if (isRetryablePgError(err) && attempt <= maxRetries) {
          const code = normalizeErrorCode(err);
          if (code === '40P01') this.deadlockRetriesCount += 1;
          else this.serializationRetriesCount += 1;

          const backoffMs = Math.min(200, 15 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 15);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        throw err;
      }
    }
  }

  private async executeTopLevelTransaction<T>(
    action: () => Promise<T> | T,
    lane: PoolLane,
    isolation: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE',
    stmtTimeoutMs: number,
    lockTimeoutMs: number
  ): Promise<T> {
    const gate = lane === 'worker' ? this.workerGate : this.criticalGate;
    const releaseGate = await gate.acquire();

    if (this.plan.driver === 'pg') {
      const pool = lane === 'worker' ? this.workerPool! : this.criticalPool!;
      let client: PoolClient | null = null;
      try {
        client = await pool.connect();
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await client.query(`SET LOCAL statement_timeout = '${Math.trunc(stmtTimeoutMs)}ms'`);
        await client.query(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);

        const txCtx: TxContext = {
          lane,
          depth: 0,
          queryRaw: async (sql, params) => {
            const r = await client!.query(sql, params);
            return { rows: r.rows || [], rowCount: r.rowCount ?? 0 };
          },
          execRaw: async (sql) => {
            await client!.query(sql);
          },
        };

        const result = await this.txStorage.run(txCtx, async () => await action());
        await client.query('COMMIT');
        this.txCommittedCount += 1;
        return result;
      } catch (err) {
        if (client) {
          try {
            await client.query('ROLLBACK');
          } catch {}
        }
        this.txRolledBackCount += 1;
        throw err;
      } finally {
        if (client) client.release();
        releaseGate();
      }
    }

    // Embedded PGlite serialized transaction holding mutex for the entire BEGIN..COMMIT lifecycle
    try {
      return await this.runPgliteSerialized(async (pg) => {
        await pg.exec(`BEGIN ISOLATION LEVEL ${isolation}`);
        await pg.exec(`SET LOCAL statement_timeout = '${Math.trunc(stmtTimeoutMs)}ms'`);
        await pg.exec(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);

        const txCtx: TxContext = {
          lane,
          depth: 0,
          queryRaw: async (sql, params) => {
            const qRes = await pg.query(sql, params);
            return { rows: (qRes.rows || []) as any[], rowCount: qRes.affectedRows ?? (qRes.rows?.length || 0) };
          },
          execRaw: async (sql) => {
            await pg.exec(sql);
          },
        };

        try {
          const result = await this.txStorage.run(txCtx, async () => await action());
          await pg.exec('COMMIT');
          this.txCommittedCount += 1;
          return result;
        } catch (err) {
          try {
            await pg.exec('ROLLBACK');
          } catch {}
          this.txRolledBackCount += 1;
          throw err;
        }
      });
    } finally {
      releaseGate();
    }
  }

  public getPoolStats(): PgPoolStats {
    const critStats = this.criticalGate.getStats();
    const workStats = this.workerGate.getStats();

    if (this.plan.driver === 'pg' && this.criticalPool && this.workerPool) {
      return {
        driver: 'pg',
        environment: this.plan.env,
        databaseName: this.plan.profile.databaseName,
        criticalPool: {
          max: this.plan.criticalPoolMax,
          active: Math.max(critStats.active, this.criticalPool.totalCount - this.criticalPool.idleCount),
          idle: this.criticalPool.idleCount,
          waiting: Math.max(critStats.waiting, this.criticalPool.waitingCount),
          totalQueries: this.criticalQueries,
        },
        workerPool: {
          max: this.plan.workerPoolMax,
          active: Math.max(workStats.active, this.workerPool.totalCount - this.workerPool.idleCount),
          idle: this.workerPool.idleCount,
          waiting: Math.max(workStats.waiting, this.workerPool.waitingCount),
          totalQueries: this.workerQueries,
        },
        metrics: {
          slowQueriesCount: this.slowQueriesCount,
          deadlockRetriesCount: this.deadlockRetriesCount,
          serializationRetriesCount: this.serializationRetriesCount,
          txCommittedCount: this.txCommittedCount,
          txRolledBackCount: this.txRolledBackCount,
          errorsCount: this.errorsCount,
        },
      };
    }

    return {
      driver: 'pglite',
      environment: this.plan.env,
      databaseName: this.plan.profile.databaseName,
      criticalPool: {
        ...critStats,
        totalQueries: this.criticalQueries,
      },
      workerPool: {
        ...workStats,
        totalQueries: this.workerQueries,
      },
      metrics: {
        slowQueriesCount: this.slowQueriesCount,
        deadlockRetriesCount: this.deadlockRetriesCount,
        serializationRetriesCount: this.serializationRetriesCount,
        txCommittedCount: this.txCommittedCount,
        txRolledBackCount: this.txRolledBackCount,
        errorsCount: this.errorsCount,
      },
    };
  }

  public getRecentSlowQueries(): SlowQueryRecord[] {
    return [...this.slowQueries];
  }

  public async getPgMonitoringSnapshot(): Promise<{
    poolStats: PgPoolStats;
    slowQueries: SlowQueryRecord[];
    pgVersion: string;
    activeConnections: number;
    waitingLocks: number;
    tableHealth: Array<{
      tableName: string;
      liveTuples: number;
      deadTuples: number;
      lastAutovacuum: string | null;
      seqScan: number;
      idxScan: number;
    }>;
  }> {
    const versionRow = await this.queryOne<{ version: string }>('SELECT version() as version');
    let activeConnections = 1;
    let waitingLocks = 0;
    let tableHealth: Array<{
      tableName: string;
      liveTuples: number;
      deadTuples: number;
      lastAutovacuum: string | null;
      seqScan: number;
      idxScan: number;
    }> = [];

    try {
      const activity = await this.queryOne<{ active_cnt: number; waiting_cnt: number }>(
        `SELECT
           COUNT(*) FILTER (WHERE state = 'active') as active_cnt,
           COUNT(*) FILTER (WHERE wait_event_type = 'Lock') as waiting_cnt
         FROM pg_stat_activity
         WHERE datname = current_database()`
      );
      if (activity) {
        activeConnections = Number(activity.active_cnt || 0);
        waitingLocks = Number(activity.waiting_cnt || 0);
      }

      const statRows = await this.query<any>(
        `SELECT
           relname as table_name,
           n_live_tup as live_tuples,
           n_dead_tup as dead_tuples,
           last_autovacuum,
           seq_scan,
           idx_scan
         FROM pg_stat_user_tables
         ORDER BY n_live_tup DESC
         LIMIT 25`
      );
      tableHealth = statRows.map((r) => ({
        tableName: r.table_name,
        liveTuples: Number(r.live_tuples || 0),
        deadTuples: Number(r.dead_tuples || 0),
        lastAutovacuum: r.last_autovacuum ? String(r.last_autovacuum) : null,
        seqScan: Number(r.seq_scan || 0),
        idxScan: Number(r.idx_scan || 0),
      }));
    } catch {
      // Some stats views may be restricted or sparse in embedded mode
    }

    return {
      poolStats: this.getPoolStats(),
      slowQueries: this.getRecentSlowQueries(),
      pgVersion: versionRow?.version || 'PostgreSQL 16',
      activeConnections,
      waitingLocks,
      tableHealth,
    };
  }

  public async close(): Promise<void> {
    if (this.criticalPool) {
      await this.criticalPool.end().catch(() => {});
      this.criticalPool = null;
    }
    if (this.workerPool && this.workerPool !== this.criticalPool) {
      await this.workerPool.end().catch(() => {});
      this.workerPool = null;
    }
    if (this.pglite && !this.isSharedMemoryInstance) {
      await this.pglite.exec('CHECKPOINT;').catch(() => {});
      await this.pglite.close().catch(() => {});
    }
    if (this.pgliteOwnerLockPath && fs.existsSync(this.pgliteOwnerLockPath)) {
      fs.rmSync(this.pgliteOwnerLockPath, { force: true });
    }
    this.pgliteOwnerLockPath = null;
    this.pglite = null;
    this.initialized = false;
  }
}
