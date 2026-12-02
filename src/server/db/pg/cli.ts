import 'dotenv/config';
import { DatabaseManager } from '../database';
import { runMigrations } from '../migrations';
import { getMigrationStatus, rollbackPgMigration } from './pgMigrations';
import { createPgBackup, restorePgBackup, verifyBackupFile } from './backupManager';
import { migrateSqliteToPostgres } from './sqliteToPgMigrator';

async function main() {
  const command = process.argv[2] || 'status';
  const arg = process.argv[3];

  const dbMgr = DatabaseManager.getInstance();
  await dbMgr.initialize();

  try {
    switch (command) {
      case 'migrate': {
        await runMigrations(dbMgr);
        const status = await getMigrationStatus(dbMgr);
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: 'migrate',
              environment: status.environment,
              appliedCount: status.applied.length,
              pendingCount: status.pending.length,
            },
            null,
            2
          )
        );
        break;
      }

      case 'rollback': {
        const targetVer = arg !== undefined ? Number(arg) : undefined;
        const res = await rollbackPgMigration(dbMgr, {
          targetVersion: Number.isFinite(targetVer) ? targetVer : undefined,
        });
        console.log(JSON.stringify({ ok: true, command: 'rollback', ...res }, null, 2));
        break;
      }

      case 'status': {
        const status = await getMigrationStatus(dbMgr);
        const monitoring = await dbMgr.getPgMonitoringSnapshot();
        console.log(
          JSON.stringify(
            {
              ok: true,
              environment: status.environment,
              applied: status.applied,
              pending: status.pending,
              checksumMismatches: status.checksumMismatches,
              poolStats: monitoring.poolStats,
              pgVersion: monitoring.pgVersion,
            },
            null,
            2
          )
        );
        break;
      }

      case 'backup': {
        await runMigrations(dbMgr);
        const res = await createPgBackup(dbMgr, arg);
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: 'backup',
              backupId: res.artifact.backupId,
              environment: res.artifact.environment,
              filePath: res.filePath,
              manifestChecksum: res.artifact.manifestChecksum,
              rowCounts: res.artifact.rowCounts,
            },
            null,
            2
          )
        );
        break;
      }

      case 'verify-backup': {
        if (!arg) throw new Error('Usage: verify-backup <backup-file-path>');
        const verify = verifyBackupFile(arg);
        console.log(
          JSON.stringify(
            {
              ok: verify.valid,
              errors: verify.errors,
              backupId: verify.artifact?.backupId,
              environment: verify.artifact?.environment,
            },
            null,
            2
          )
        );
        if (!verify.valid) process.exitCode = 1;
        break;
      }

      case 'restore': {
        if (!arg) throw new Error('Usage: restore <backup-file-path>');
        await runMigrations(dbMgr);
        const res = await restorePgBackup(dbMgr, arg, {
          allowCrossEnvironmentRestore: process.argv.includes('--allow-cross-env'),
        });
        console.log(JSON.stringify({ ok: true, command: 'restore', ...res }, null, 2));
        break;
      }

      case 'migrate-sqlite': {
        const sqlitePath = arg || 'data/silentsmile.db';
        await runMigrations(dbMgr);
        const report = await migrateSqliteToPostgres(dbMgr, sqlitePath);
        console.log(JSON.stringify(report, null, 2));
        if (!report.verified) process.exitCode = 1;
        break;
      }

      default:
        throw new Error(
          `Unknown db command "${command}". Supported: migrate, rollback, status, backup, verify-backup, restore, migrate-sqlite`
        );
    }
  } finally {
    await dbMgr.close().catch(() => {});
  }
  process.exit(process.exitCode ?? 0);
}

main().catch((err) => {
  console.error('[PG CLI Error]:', err?.message || err);
  if (err?.stack) console.error(err.stack);
  process.exit(1);
});
