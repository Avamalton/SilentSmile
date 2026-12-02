import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { DatabaseManager } from '../database';
import { AppEnvironment, EnvironmentIsolationError } from './envIsolation';

export const ORDERED_PG_TABLES = [
  'users',
  'user_sessions',
  'kyc_applications',
  'ledger_accounts',
  'ledger_transactions',
  'ledger_entries',
  'market_pairs',
  'orders',
  'trades',
  'engine_events',
  'crypto_addresses',
  'withdrawals',
  'api_keys',
  'audit_logs',
  'listings',
  'listing_schedules',
  'market_access',
  'listing_events',
  'inventory_allocations',
  'assets',
  'asset_networks',
  'mm_bots',
  'fx_rates',
  'cryptographic_audit_logs',
  'volume_bots',
  'volume_bot_orders',
  'volume_bot_trades',
  'volume_bot_logs',
  'volume_bot_sim_events',
  'volume_bot_config_versions',
  'bot_jobs',
  'worker_heartbeats',
  'outbox_events',
] as const;

export interface PgBackupArtifact {
  format: 'silentsmile-pg-backup-v1';
  backupId: string;
  environment: AppEnvironment;
  databaseName: string;
  pgVersion: string;
  createdAt: number;
  createdAtIso: string;
  rowCounts: Record<string, number>;
  tableChecksums: Record<string, string>;
  data: Record<string, any[]>;
  manifestChecksum: string;
}

function stableRowHash(rows: any[]): string {
  const payload = JSON.stringify(rows);
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function computeManifestHash(artifact: Omit<PgBackupArtifact, 'manifestChecksum'>): string {
  const payload = JSON.stringify({
    format: artifact.format,
    backupId: artifact.backupId,
    environment: artifact.environment,
    databaseName: artifact.databaseName,
    createdAt: artifact.createdAt,
    rowCounts: artifact.rowCounts,
    tableChecksums: artifact.tableChecksums,
    data: artifact.data,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export async function createPgBackup(
  dbMgr: DatabaseManager,
  outputDir?: string
): Promise<{ filePath: string; artifact: PgBackupArtifact }> {
  const plan = dbMgr.getConnectionPlan();
  const backupId = `bkp_${plan.env}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const targetDir = outputDir
    ? path.resolve(outputDir)
    : path.resolve(process.cwd(), 'data', 'backups', plan.env);

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  let versionStr = 'PostgreSQL 16';
  const data: Record<string, any[]> = {};
  const rowCounts: Record<string, number> = {};
  const tableChecksums: Record<string, string> = {};

  // Consistent snapshot via REPEATABLE READ isolation
  await dbMgr.runInTransaction(
    async () => {
      const vRow = await dbMgr.queryOne<{ version: string }>('SELECT version() as version');
      if (vRow?.version) versionStr = vRow.version;

      for (const table of ORDERED_PG_TABLES) {
        const orderCol = table === 'engine_events' ? 'seq_id' : table === 'market_access' ? 'market_id' : table === 'worker_heartbeats' ? 'worker_id' : 'id';
        const rows = await dbMgr.query<any>(`SELECT * FROM ${table} ORDER BY ${orderCol} ASC`);
        // Normalize Date/TIMESTAMPTZ fields deterministically
        const normalized = rows.map((r) => {
          const out: Record<string, any> = {};
          for (const [k, v] of Object.entries(r)) {
            out[k] = v instanceof Date ? v.toISOString() : v;
          }
          return out;
        });
        data[table] = normalized;
        rowCounts[table] = normalized.length;
        tableChecksums[table] = stableRowHash(normalized);
      }
    },
    { isolationLevel: 'REPEATABLE READ' }
  );

  const createdAt = Date.now();
  const baseArtifact: Omit<PgBackupArtifact, 'manifestChecksum'> = {
    format: 'silentsmile-pg-backup-v1',
    backupId,
    environment: plan.env,
    databaseName: plan.profile.databaseName,
    pgVersion: versionStr,
    createdAt,
    createdAtIso: new Date(createdAt).toISOString(),
    rowCounts,
    tableChecksums,
    data,
  };

  const manifestChecksum = computeManifestHash(baseArtifact);
  const artifact: PgBackupArtifact = { ...baseArtifact, manifestChecksum };

  const filePath = path.join(targetDir, `${backupId}.json`);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(artifact, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);

  await dbMgr.execute(
    `INSERT INTO db_backup_history (id, environment, backup_path, checksum_sha256, row_counts_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'COMPLETED', ?)
     ON CONFLICT (id) DO NOTHING`,
    [backupId, plan.env, filePath, manifestChecksum, JSON.stringify(rowCounts), createdAt]
  );

  return { filePath, artifact };
}

export function verifyBackupFile(filePath: string): {
  valid: boolean;
  errors: string[];
  artifact: PgBackupArtifact | null;
} {
  const errors: string[] = [];
  if (!fs.existsSync(filePath)) {
    return { valid: false, errors: [`Backup file not found: ${filePath}`], artifact: null };
  }

  let parsed: PgBackupArtifact;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err: any) {
    return { valid: false, errors: [`Corrupted backup JSON: ${err.message}`], artifact: null };
  }

  if (parsed.format !== 'silentsmile-pg-backup-v1') {
    errors.push(`Unsupported backup format: ${parsed.format}`);
  }

  const { manifestChecksum, ...rest } = parsed;
  const computedManifest = computeManifestHash(rest);
  if (computedManifest !== manifestChecksum) {
    errors.push(`Manifest checksum mismatch: expected ${manifestChecksum}, computed ${computedManifest}`);
  }

  for (const table of ORDERED_PG_TABLES) {
    const rows = parsed.data?.[table] || [];
    if (rows.length !== (parsed.rowCounts?.[table] ?? 0)) {
      errors.push(`Row count mismatch on ${table}`);
    }
    const tHash = stableRowHash(rows);
    if (tHash !== parsed.tableChecksums?.[table]) {
      errors.push(`Table checksum mismatch on ${table}`);
    }
  }

  // Verify double-entry accounting invariant inside backup payload
  const entriesByTx = new Map<string, Map<string, number>>();
  for (const e of parsed.data?.ledger_entries || []) {
    let assetMap = entriesByTx.get(e.transaction_id);
    if (!assetMap) {
      assetMap = new Map();
      entriesByTx.set(e.transaction_id, assetMap);
    }
    const delta = (e.entry_type === 'CREDIT' ? 1 : -1) * Number(e.amount);
    assetMap.set(e.asset, (assetMap.get(e.asset) || 0) + delta);
  }
  for (const [txId, assetMap] of entriesByTx.entries()) {
    for (const [asset, net] of assetMap.entries()) {
      if (net !== 0) {
        errors.push(`Backup contains unbalanced ledger transaction ${txId} (${asset}): net=${net}`);
      }
    }
  }

  return { valid: errors.length === 0, errors, artifact: parsed };
}

export async function restorePgBackup(
  dbMgr: DatabaseManager,
  filePath: string,
  options: { allowCrossEnvironmentRestore?: boolean } = {}
): Promise<{
  restoredBackupId: string;
  environment: AppEnvironment;
  restoredRowCounts: Record<string, number>;
}> {
  const verification = verifyBackupFile(filePath);
  if (!verification.valid || !verification.artifact) {
    throw new Error(`Backup verification failed before restore: ${verification.errors.join('; ')}`);
  }

  const artifact = verification.artifact;
  const plan = dbMgr.getConnectionPlan();

  if (!options.allowCrossEnvironmentRestore && artifact.environment !== plan.env) {
    throw new EnvironmentIsolationError(
      'CROSS_ENV_RESTORE_BLOCKED',
      `Refusing to restore ${artifact.environment} backup into ${plan.env} database without explicit override.`
    );
  }

  const restoredRowCounts: Record<string, number> = {};

  await dbMgr.runInTransaction(
    async () => {
      // Clear tables in reverse dependency order
      for (const table of [...ORDERED_PG_TABLES].reverse()) {
        await dbMgr.execute(`DELETE FROM ${table}`);
      }

      // Insert rows in forward dependency order
      for (const table of ORDERED_PG_TABLES) {
        const rows = artifact.data[table] || [];
        restoredRowCounts[table] = rows.length;
        if (rows.length === 0) continue;

        const colInfo = await dbMgr.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?`,
          [table]
        );
        const validCols = new Set(colInfo.map((c) => c.column_name));

        for (const row of rows) {
          const cols = Object.keys(row).filter((k) => validCols.has(k));
          if (cols.length === 0) continue;
          const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
          const values = cols.map((c) => row[c]);
          await dbMgr.execute(
            `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
            values
          );
        }
      }

      // Synchronize BIGSERIAL sequence for engine_events
      await dbMgr.query(
        `SELECT setval(pg_get_serial_sequence('engine_events', 'seq_id'), COALESCE((SELECT MAX(seq_id) FROM engine_events), 0) + 1, false)`
      );

      await dbMgr.execute(
        `INSERT INTO db_backup_history (id, environment, backup_path, checksum_sha256, row_counts_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'RESTORED', ?)
         ON CONFLICT (id) DO UPDATE SET status = 'RESTORED'`,
        [
          `rst_${artifact.backupId}_${Date.now()}`,
          plan.env,
          filePath,
          artifact.manifestChecksum,
          JSON.stringify(restoredRowCounts),
          Date.now(),
        ]
      );
    },
    { isolationLevel: 'SERIALIZABLE' }
  );

  return {
    restoredBackupId: artifact.backupId,
    environment: plan.env,
    restoredRowCounts,
  };
}
