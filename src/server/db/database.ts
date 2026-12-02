import { PoolLane, ResolvedPgConnectionPlan } from './pg/envIsolation';
import { PgPoolManager, PgPoolStats, PgTransactionOptions, SlowQueryRecord } from './pg/pgPoolManager';

export class DatabaseManager {
  private static instance: DatabaseManager | null = null;
  private poolMgr: PgPoolManager;

  private constructor(storageOverride?: string, options?: { freshInstance?: boolean }) {
    this.poolMgr = new PgPoolManager({
      storageOverride,
      freshInstance: options?.freshInstance,
    });
  }

  public static getInstance(storageOverride?: string): DatabaseManager {
    if (!DatabaseManager.instance) {
      DatabaseManager.instance = new DatabaseManager(storageOverride);
    }
    return DatabaseManager.instance;
  }

  public static createIsolated(storageOverride?: string, options?: { freshInstance?: boolean }): DatabaseManager {
    return new DatabaseManager(storageOverride || ':memory:', options);
  }

  public static async resetInstance(): Promise<void> {
    if (DatabaseManager.instance) {
      await DatabaseManager.instance.close();
      DatabaseManager.instance = null;
    }
  }

  public async initialize(): Promise<void> {
    await this.poolMgr.initialize();
  }

  public isInitialized(): boolean {
    return this.poolMgr.isInitialized();
  }

  public getConnectionPlan(): ResolvedPgConnectionPlan {
    return this.poolMgr.plan;
  }

  /**
   * Compatibility no-op: PostgreSQL commits changes durably inside queries/transactions.
   */
  public saveToFile(): void {
    // Durable persistence is handled natively by PostgreSQL ACID commits.
  }

  /**
   * Executes parameterized SELECT query and returns array of rows
   */
  public async query<T = any>(sql: string, params: any[] = [], lane: PoolLane = 'critical'): Promise<T[]> {
    return this.poolMgr.query<T>(sql, params, lane);
  }

  /**
   * Executes parameterized SELECT returning a single row or null
   */
  public async queryOne<T = any>(sql: string, params: any[] = [], lane: PoolLane = 'critical'): Promise<T | null> {
    return this.poolMgr.queryOne<T>(sql, params, lane);
  }

  /**
   * Executes parameterized INSERT/UPDATE/DELETE statement
   */
  public async execute(
    sql: string,
    params: any[] = [],
    lane: PoolLane = 'critical'
  ): Promise<{ rowCount: number; rows: any[] }> {
    return this.poolMgr.execute(sql, params, lane);
  }

  /**
   * Executes raw SQL DDL/migration scripts (used strictly by versioned migrations/restore)
   */
  public async execScript(sql: string): Promise<void> {
    await this.poolMgr.execScript(sql);
  }

  /**
   * Executes multiple statements inside an atomic PostgreSQL transaction
   * with dedicated pooled client checkout, isolation level, timeouts, and deadlock retry.
   */
  public async runInTransaction<T>(
    action: () => Promise<T> | T,
    options?: PgTransactionOptions
  ): Promise<T> {
    return this.poolMgr.runInTransaction(action, options);
  }

  public async transaction<T>(
    action: () => Promise<T> | T,
    options?: PgTransactionOptions
  ): Promise<T> {
    return this.runInTransaction(action, options);
  }

  public getPoolStats(): PgPoolStats {
    return this.poolMgr.getPoolStats();
  }

  public getRecentSlowQueries(): SlowQueryRecord[] {
    return this.poolMgr.getRecentSlowQueries();
  }

  public async getPgMonitoringSnapshot() {
    return this.poolMgr.getPgMonitoringSnapshot();
  }

  public async close(): Promise<void> {
    await this.poolMgr.close();
    if (DatabaseManager.instance === this) {
      DatabaseManager.instance = null;
    }
  }
}

export const dbManager = DatabaseManager.getInstance();
