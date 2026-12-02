import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { DatabaseManager } from '../database';
import { createPgBackup, ORDERED_PG_TABLES } from './backupManager';

export interface SqliteTableMigrationCount {
  table: string;
  sqliteRows: number;
  pgRows: number;
  match: boolean;
}

export interface SqliteToPgMigrationReport {
  sourcePath: string;
  targetEnvironment: string;
  targetDatabase: string;
  preMigrationBackupPath: string | null;
  startedAt: number;
  completedAt: number;
  tableCounts: SqliteTableMigrationCount[];
  ledgerAssetSums: Array<{
    asset: string;
    sqliteTotal: number;
    pgTotal: number;
    match: boolean;
  }>;
  ordersMatch: { sqliteCount: number; pgCount: number; sqliteAmountSum: number; pgAmountSum: number; match: boolean };
  tradesMatch: { sqliteCount: number; pgCount: number; sqliteAmountSum: number; pgAmountSum: number; match: boolean };
  ledgerDoubleEntryImbalances: number;
  verified: boolean;
  errors: string[];
}

export async function migrateSqliteToPostgres(
  pgDbMgr: DatabaseManager,
  sqliteDbPath: string
): Promise<SqliteToPgMigrationReport> {
  const startedAt = Date.now();
  const absSqlitePath = path.resolve(sqliteDbPath);
  if (!fs.existsSync(absSqlitePath)) {
    throw new Error(`Legacy SQLite database file not found: ${absSqlitePath}`);
  }

  const SQL = await initSqlJs();
  const fileBuf = fs.readFileSync(absSqlitePath);
  const sqliteDb = new SQL.Database(fileBuf);

  const errors: string[] = [];

  try {
    // 1. Source SQLite integrity check
    const integrityRes = sqliteDb.exec('PRAGMA integrity_check');
    const integrityVal = integrityRes[0]?.values?.[0]?.[0];
    if (String(integrityVal).toLowerCase() !== 'ok') {
      throw new Error(`Source SQLite failed PRAGMA integrity_check: ${integrityVal}`);
    }

    // Discover existing tables in SQLite source
    const sqliteTablesRes = sqliteDb.exec("SELECT name FROM sqlite_master WHERE type='table'");
    const sqliteTables = new Set<string>(
      (sqliteTablesRes[0]?.values || []).map((v) => String(v[0]))
    );

    const readSqliteRows = (table: string): any[] => {
      if (!sqliteTables.has(table)) return [];
      const stmt = sqliteDb.prepare(`SELECT * FROM ${table}`);
      const rows: any[] = [];
      try {
        while (stmt.step()) {
          rows.push(stmt.getAsObject());
        }
      } finally {
        stmt.free();
      }
      return rows;
    };

    // 2. Pre-migration backup of target PostgreSQL DB if it already contains rows
    let preMigrationBackupPath: string | null = null;
    const userCount = await pgDbMgr.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM users');
    const pairCount = await pgDbMgr.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM market_pairs');
    if (Number(userCount?.cnt || 0) > 0 || Number(pairCount?.cnt || 0) > 0) {
      const bkp = await createPgBackup(pgDbMgr);
      preMigrationBackupPath = bkp.filePath;
    }

    // 3. Migrate all data cleanly inside an atomic SERIALIZABLE PostgreSQL transaction
    const sqliteSnapshot: Record<string, any[]> = {};
    for (const table of ORDERED_PG_TABLES) {
      sqliteSnapshot[table] = readSqliteRows(table);
    }

    await pgDbMgr.runInTransaction(
      async () => {
        // Clear seeded defaults so migrated data owns exact authoritative state
        for (const table of [...ORDERED_PG_TABLES].reverse()) {
          await pgDbMgr.execute(`DELETE FROM ${table}`);
        }

        for (const table of ORDERED_PG_TABLES) {
          const rows = sqliteSnapshot[table] || [];
          if (rows.length === 0) continue;

          const colRows = await pgDbMgr.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?`,
            [table]
          );
          const pgColumns = new Set(colRows.map((c) => c.column_name));

          for (const row of rows) {
            const cols = Object.keys(row).filter((k) => pgColumns.has(k));
            if (cols.length === 0) continue;

            const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
            const values = cols.map((c) => (row[c] === undefined ? null : row[c]));

            await pgDbMgr.execute(
              `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
              values
            );
          }
        }

        // Advance BIGSERIAL sequence past migrated seq_id
        await pgDbMgr.query(
          `SELECT setval(pg_get_serial_sequence('engine_events', 'seq_id'), COALESCE((SELECT MAX(seq_id) FROM engine_events), 0) + 1, false)`
        );
      },
      { isolationLevel: 'SERIALIZABLE', statementTimeoutMs: 60_000 }
    );

    // 4. Comprehensive post-migration verification
    const tableCounts: SqliteTableMigrationCount[] = [];
    for (const table of ORDERED_PG_TABLES) {
      const sqliteCount = sqliteSnapshot[table].length;
      const pgCntRow = await pgDbMgr.queryOne<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM ${table}`);
      const pgCount = Number(pgCntRow?.cnt || 0);
      const match = sqliteCount === pgCount;
      if (!match) {
        errors.push(`Row count mismatch in ${table}: SQLite=${sqliteCount}, PG=${pgCount}`);
      }
      tableCounts.push({ table, sqliteRows: sqliteCount, pgRows: pgCount, match });
    }

    // Verify per-asset ledger balance totals
    const sqliteAssetSums = new Map<string, number>();
    for (const acc of sqliteSnapshot.ledger_accounts || []) {
      sqliteAssetSums.set(acc.asset, (sqliteAssetSums.get(acc.asset) || 0) + Number(acc.balance || 0));
    }
    const pgAssetRows = await pgDbMgr.query<{ asset: string; total_bal: number }>(
      `SELECT asset, SUM(balance) as total_bal FROM ledger_accounts GROUP BY asset`
    );
    const pgAssetSums = new Map<string, number>(
      pgAssetRows.map((r) => [r.asset, Number(r.total_bal || 0)])
    );
    const allAssets = new Set<string>([...sqliteAssetSums.keys(), ...pgAssetSums.keys()]);
    const ledgerAssetSums = Array.from(allAssets)
      .sort()
      .map((asset) => {
        const s = sqliteAssetSums.get(asset) || 0;
        const p = pgAssetSums.get(asset) || 0;
        const match = s === p;
        if (!match) errors.push(`Ledger balance sum mismatch for ${asset}: SQLite=${s}, PG=${p}`);
        return { asset, sqliteTotal: s, pgTotal: p, match };
      });

    // Verify orders & trades consistency
    const sqliteOrdAmount = (sqliteSnapshot.orders || []).reduce((acc, o) => acc + Number(o.amount || 0), 0);
    const pgOrdAgg = await pgDbMgr.queryOne<{ cnt: number; amt: number }>(
      'SELECT COUNT(*) as cnt, COALESCE(SUM(amount), 0) as amt FROM orders'
    );
    const ordersMatch = {
      sqliteCount: (sqliteSnapshot.orders || []).length,
      pgCount: Number(pgOrdAgg?.cnt || 0),
      sqliteAmountSum: sqliteOrdAmount,
      pgAmountSum: Number(pgOrdAgg?.amt || 0),
      match:
        (sqliteSnapshot.orders || []).length === Number(pgOrdAgg?.cnt || 0) &&
        sqliteOrdAmount === Number(pgOrdAgg?.amt || 0),
    };
    if (!ordersMatch.match) errors.push('Orders count or amount sum mismatch after migration');

    const sqliteTrdAmount = (sqliteSnapshot.trades || []).reduce((acc, t) => acc + Number(t.amount || 0), 0);
    const pgTrdAgg = await pgDbMgr.queryOne<{ cnt: number; amt: number }>(
      'SELECT COUNT(*) as cnt, COALESCE(SUM(amount), 0) as amt FROM trades'
    );
    const tradesMatch = {
      sqliteCount: (sqliteSnapshot.trades || []).length,
      pgCount: Number(pgTrdAgg?.cnt || 0),
      sqliteAmountSum: sqliteTrdAmount,
      pgAmountSum: Number(pgTrdAgg?.amt || 0),
      match:
        (sqliteSnapshot.trades || []).length === Number(pgTrdAgg?.cnt || 0) &&
        sqliteTrdAmount === Number(pgTrdAgg?.amt || 0),
    };
    if (!tradesMatch.match) errors.push('Trades count or amount sum mismatch after migration');

    // Verify double-entry accounting invariant in PG
    const imbalanceRow = await pgDbMgr.queryOne<{ mismatch_count: number }>(
      `SELECT COUNT(*) as mismatch_count FROM (
         SELECT transaction_id
         FROM ledger_entries
         GROUP BY transaction_id
         HAVING SUM(CASE WHEN entry_type = 'DEBIT' THEN amount ELSE 0 END)
             != SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END)
       ) AS imbalanced_txs`
    );
    const ledgerDoubleEntryImbalances = Number(imbalanceRow?.mismatch_count || 0);
    if (ledgerDoubleEntryImbalances > 0) {
      errors.push(`Detected ${ledgerDoubleEntryImbalances} unbalanced double-entry ledger transactions`);
    }

    const plan = pgDbMgr.getConnectionPlan();
    return {
      sourcePath: absSqlitePath,
      targetEnvironment: plan.env,
      targetDatabase: plan.profile.databaseName,
      preMigrationBackupPath,
      startedAt,
      completedAt: Date.now(),
      tableCounts,
      ledgerAssetSums,
      ordersMatch,
      tradesMatch,
      ledgerDoubleEntryImbalances,
      verified: errors.length === 0,
      errors,
    };
  } finally {
    sqliteDb.close();
  }
}
