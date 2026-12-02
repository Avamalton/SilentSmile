import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { DatabaseManager } from '../database';
import { AppEnvironment, EnvironmentIsolationError } from './envIsolation';

export interface MigrationDefinition {
  version: number;
  name: string;
  upSql: string;
  downSql: string;
  checksum: string;
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  checksum: string;
  environment: string;
  applied_at_ms: number;
  execution_ms: number;
}

export class MigrationChecksumMismatchError extends Error {
  constructor(version: number, name: string, expected: string, actual: string) {
    super(
      `Migration checksum mismatch for v${version} (${name}): expected ${expected}, found ${actual}. Refusing to boot against modified schema history.`
    );
    this.name = 'MigrationChecksumMismatchError';
  }
}

export class PendingProductionMigrationError extends Error {
  constructor(pendingVersions: number[]) {
    super(
      `Production safety guard: pending migrations [${pendingVersions.join(', ')}] detected while SKIP_AUTO_MIGRATE=true. Run explicit deployment migration step (npm run db:migrate) first.`
    );
    this.name = 'PendingProductionMigrationError';
  }
}

let cachedMigrations: MigrationDefinition[] | null = null;

function resolveSqlDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'src', 'server', 'db', 'pg', 'sql'),
  ];
  try {
    const currentFile = fileURLToPath(import.meta.url);
    candidates.push(path.resolve(path.dirname(currentFile), 'sql'));
  } catch {
    // Fallback if bundled in CJS context
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  throw new Error(`PostgreSQL SQL migrations directory not found. Checked: ${candidates.join(', ')}`);
}

export function loadMigrationDefinitions(forceReload = false): MigrationDefinition[] {
  if (cachedMigrations && !forceReload) return cachedMigrations;

  const sqlDir = resolveSqlDir();
  const files = fs.readdirSync(sqlDir).filter((f) => f.endsWith('.up.sql')).sort();

  const defs: MigrationDefinition[] = [];
  for (const file of files) {
    const match = file.match(/^(\d+)_([a-zA-Z0-9_]+)\.up\.sql$/);
    if (!match) continue;
    const version = Number(match[1]);
    const name = match[2];
    const upSql = fs.readFileSync(path.join(sqlDir, file), 'utf8');
    const downFile = `${match[1]}_${name}.down.sql`;
    const downPath = path.join(sqlDir, downFile);
    const downSql = fs.existsSync(downPath) ? fs.readFileSync(downPath, 'utf8') : '';
    const checksum = crypto.createHash('sha256').update(upSql).digest('hex');

    defs.push({ version, name, upSql, downSql, checksum });
  }

  defs.sort((a, b) => a.version - b.version);
  cachedMigrations = defs;
  return defs;
}

const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    version BIGINT PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    environment TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    applied_at_ms BIGINT NOT NULL,
    execution_ms INTEGER NOT NULL DEFAULT 0
);
`;

export async function getMigrationStatus(dbMgr: DatabaseManager): Promise<{
  environment: AppEnvironment;
  applied: AppliedMigrationRecord[];
  pending: Array<{ version: number; name: string; checksum: string }>;
  checksumMismatches: Array<{ version: number; name: string; expected: string; actual: string }>;
}> {
  const plan = dbMgr.getConnectionPlan();
  const defs = loadMigrationDefinitions();

  const regRow = await dbMgr.queryOne<{ reg: string | null }>(
    "SELECT to_regclass('public.schema_migrations') AS reg"
  );
  if (!regRow?.reg) {
    if (process.env.SKIP_AUTO_MIGRATE === 'true') {
      return {
        environment: plan.env,
        applied: [],
        pending: defs.map((d) => ({ version: d.version, name: d.name, checksum: d.checksum })),
        checksumMismatches: [],
      };
    }
    await dbMgr.execScript(SCHEMA_MIGRATIONS_DDL);
  }

  const applied = await dbMgr.query<AppliedMigrationRecord>(
    'SELECT version, name, checksum, environment, applied_at_ms, execution_ms FROM schema_migrations ORDER BY version ASC'
  );

  const appliedMap = new Map<number, AppliedMigrationRecord>();
  for (const row of applied) {
    appliedMap.set(Number(row.version), row);
  }

  const pending: Array<{ version: number; name: string; checksum: string }> = [];
  const checksumMismatches: Array<{ version: number; name: string; expected: string; actual: string }> = [];

  for (const def of defs) {
    const rec = appliedMap.get(def.version);
    if (!rec) {
      pending.push({ version: def.version, name: def.name, checksum: def.checksum });
    } else if (rec.checksum !== def.checksum) {
      checksumMismatches.push({
        version: def.version,
        name: def.name,
        expected: rec.checksum,
        actual: def.checksum,
      });
    }
  }

  return {
    environment: plan.env,
    applied,
    pending,
    checksumMismatches,
  };
}

export async function runPgMigrations(
  dbMgr: DatabaseManager,
  options: {
    skipAutoMigrate?: boolean;
    migrationOverrides?: MigrationDefinition[];
  } = {}
): Promise<{ appliedVersions: number[]; environment: AppEnvironment }> {
  const plan = dbMgr.getConnectionPlan();
  const defs = options.migrationOverrides || loadMigrationDefinitions();
  const skipAutoMigrate =
    options.skipAutoMigrate ?? (process.env.SKIP_AUTO_MIGRATE === 'true');

  const appliedVersions: number[] = [];

  await dbMgr.runInTransaction(async () => {
    // PostgreSQL transaction-scoped advisory lock prevents concurrent replicas racing on startup migrations
    if (plan.driver === 'pg') {
      await dbMgr.query('SELECT pg_advisory_xact_lock(707458901)');
    }

    // Read-only schema check first so least-privilege runtime roles (no CREATE on schema public)
    // never execute DDL when SKIP_AUTO_MIGRATE=true.
    const regRow = await dbMgr.queryOne<{ reg: string | null }>(
      "SELECT to_regclass('public.schema_migrations') AS reg"
    );
    if (!regRow?.reg) {
      if (skipAutoMigrate) {
        throw new PendingProductionMigrationError(defs.map((d) => d.version));
      }
      await dbMgr.execScript(SCHEMA_MIGRATIONS_DDL);
    }

    const existingRows = await dbMgr.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum, environment, applied_at_ms, execution_ms FROM schema_migrations ORDER BY version ASC'
    );
    const existingMap = new Map<number, AppliedMigrationRecord>();
    for (const r of existingRows) {
      existingMap.set(Number(r.version), r);
    }

    // 1. Validate checksums of all previously applied migrations
    for (const def of defs) {
      const existing = existingMap.get(def.version);
      if (existing && existing.checksum !== def.checksum) {
        throw new MigrationChecksumMismatchError(def.version, def.name, existing.checksum, def.checksum);
      }
    }

    // 2. Determine pending migrations
    const pendingDefs = defs.filter((d) => !existingMap.has(d.version));
    if (pendingDefs.length > 0 && skipAutoMigrate) {
      throw new PendingProductionMigrationError(pendingDefs.map((p) => p.version));
    }

    // 3. Apply sequentially
    for (const def of pendingDefs) {
      const t0 = Date.now();
      await dbMgr.execScript(def.upSql);
      const elapsed = Math.max(0, Date.now() - t0);

      await dbMgr.execute(
        `INSERT INTO schema_migrations (version, name, checksum, environment, applied_at_ms, execution_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [def.version, def.name, def.checksum, plan.env, Date.now(), elapsed]
      );
      appliedVersions.push(def.version);
    }

    // 4. Verify & record db_environment_metadata cross-environment isolation lock
    const envMeta = await dbMgr.queryOne<{ environment: string; expected_database: string }>(
      'SELECT environment, expected_database FROM db_environment_metadata WHERE id = 1'
    );
    if (envMeta && envMeta.environment !== plan.env) {
      throw new EnvironmentIsolationError(
        'DB_METADATA_ENV_MISMATCH',
        `Database belongs to environment "${envMeta.environment}" (${envMeta.expected_database}) but runtime is configured as "${plan.env}". Cross-environment contamination blocked.`
      );
    }

    if (!skipAutoMigrate) {
      await dbMgr.execute(
        `INSERT INTO db_environment_metadata (id, environment, expected_database)
         VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET updated_at = NOW()`,
        [plan.env, plan.profile.databaseName]
      );

      // 5. Sync least-privilege operational grants for environment-scoped roles (only in migrator mode)
      if (plan.driver === 'pg') {
        const envTag = plan.env === 'production' ? 'prod' : plan.env === 'development' ? 'dev' : 'testnet';
        const appRole = `ss_${envTag}_app`;
        const botRole = `ss_${envTag}_bot`;
        await dbMgr.execScript(`
          DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${appRole}') THEN
              GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${appRole};
              GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${appRole};
            END IF;
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${botRole}') THEN
              GRANT SELECT, INSERT, UPDATE ON
                bot_jobs, worker_heartbeats, outbox_events,
                volume_bots, volume_bot_orders, volume_bot_trades, volume_bot_logs,
                volume_bot_sim_events, mm_bots, cryptographic_audit_logs
              TO ${botRole};
              REVOKE ALL ON
                users, user_sessions, api_keys, kyc_applications, schema_migrations, db_backup_history
              FROM ${botRole};
            END IF;
          END
          $$;
        `);
      }
    }
  });

  return { appliedVersions, environment: plan.env };
}

export async function rollbackPgMigration(
  dbMgr: DatabaseManager,
  options: { targetVersion?: number; allowProductionRollback?: boolean } = {}
): Promise<{ rolledBackVersions: number[] }> {
  const plan = dbMgr.getConnectionPlan();
  if (plan.env === 'production' && !options.allowProductionRollback && process.env.ALLOW_PROD_ROLLBACK !== 'true') {
    throw new Error(
      'Production rollback guard: automatic rollback is disabled in production unless ALLOW_PROD_ROLLBACK=true is explicitly set.'
    );
  }

  const defs = loadMigrationDefinitions();
  const defMap = new Map<number, MigrationDefinition>();
  for (const d of defs) defMap.set(d.version, d);

  const rolledBackVersions: number[] = [];

  await dbMgr.runInTransaction(async () => {
    const applied = await dbMgr.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum, environment, applied_at_ms, execution_ms FROM schema_migrations ORDER BY version DESC'
    );
    if (applied.length === 0) return;

    const target = options.targetVersion ?? Number(applied[0].version) - 1;
    for (const row of applied) {
      const ver = Number(row.version);
      if (ver <= target) break;

      const def = defMap.get(ver);
      if (!def || !def.downSql.trim()) {
        throw new Error(`No rollback SQL found for migration v${ver} (${row.name})`);
      }

      await dbMgr.execScript(def.downSql);
      await dbMgr.execute('DELETE FROM schema_migrations WHERE version = ?', [ver]);
      rolledBackVersions.push(ver);
    }
  });

  return { rolledBackVersions };
}
