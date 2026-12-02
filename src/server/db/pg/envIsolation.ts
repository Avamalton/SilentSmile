import path from 'node:path';
import { ServiceRole } from '../types';

export type AppEnvironment = 'production' | 'development' | 'testnet';
export type PoolLane = 'critical' | 'worker';

export interface EnvironmentDbProfile {
  env: AppEnvironment;
  databaseName: string;
  appRole: string;
  botRole: string;
  migratorRole: string;
  readonlyRole: string;
  defaultDataDir: string;
  pgliteDir: string;
}

export const ENVIRONMENT_DB_PROFILES: Record<AppEnvironment, EnvironmentDbProfile> = {
  production: {
    env: 'production',
    databaseName: 'silent_smile_production',
    appRole: 'ss_prod_app',
    botRole: 'ss_prod_bot',
    migratorRole: 'ss_prod_migrator',
    readonlyRole: 'ss_prod_readonly',
    defaultDataDir: 'data/pgdata_production',
    pgliteDir: path.resolve(process.cwd(), 'data', 'pgdata_production'),
  },
  development: {
    env: 'development',
    databaseName: 'silent_smile_development',
    appRole: 'ss_dev_app',
    botRole: 'ss_dev_bot',
    migratorRole: 'ss_dev_migrator',
    readonlyRole: 'ss_dev_readonly',
    defaultDataDir: 'data/pgdata_development',
    pgliteDir: path.resolve(process.cwd(), 'data', 'pgdata_development'),
  },
  testnet: {
    env: 'testnet',
    databaseName: 'silent_smile_testnet',
    appRole: 'ss_testnet_app',
    botRole: 'ss_testnet_bot',
    migratorRole: 'ss_testnet_migrator',
    readonlyRole: 'ss_testnet_readonly',
    defaultDataDir: 'data/pgdata_testnet',
    pgliteDir: path.resolve(process.cwd(), 'data', 'pgdata_testnet'),
  },
};

export class EnvironmentIsolationError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'EnvironmentIsolationError';
    this.code = code;
  }
}

export function resolveAppEnvironment(envInput: NodeJS.ProcessEnv = process.env): AppEnvironment {
  const raw = String(
    envInput.SILENT_SMILE_ENV ||
      envInput.APP_ENV ||
      (envInput.NODE_ENV === 'production' ? 'production' : envInput.NODE_ENV === 'testnet' ? 'testnet' : 'development')
  )
    .trim()
    .toLowerCase();

  if (raw === 'production' || raw === 'prod') return 'production';
  if (raw === 'testnet' || raw === 'stage' || raw === 'staging') return 'testnet';
  return 'development';
}

export function parseValidPgUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  // Reject AI Studio platform 64-hex placeholders or non-postgres strings cleanly
  if (/^[a-f0-9]{32,128}$/i.test(trimmed)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export interface ResolvedPgConnectionPlan {
  env: AppEnvironment;
  profile: EnvironmentDbProfile;
  driver: 'pg' | 'pglite';
  serviceRole: ServiceRole;
  criticalConnectionString: string | null;
  workerConnectionString: string | null;
  migratorConnectionString: string | null;
  pgliteStoragePath: string;
  sslMode: 'disable' | 'require' | 'verify-full';
  criticalPoolMax: number;
  criticalPoolMin: number;
  workerPoolMax: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  slowQueryThresholdMs: number;
}

function extractPgMeta(connStr: string | null, fallbackDb?: string, fallbackUser?: string): { dbName: string; user: string; host: string } {
  if (!connStr) {
    return {
      dbName: (fallbackDb || '').trim().toLowerCase(),
      user: (fallbackUser || '').trim().toLowerCase(),
      host: '',
    };
  }
  try {
    const u = new URL(connStr);
    return {
      dbName: u.pathname.replace(/^\/+/, '').trim().toLowerCase(),
      user: decodeURIComponent(u.username || '').trim().toLowerCase(),
      host: u.hostname.trim().toLowerCase(),
    };
  } catch {
    return { dbName: '', user: '', host: '' };
  }
}

function isProductionMarker(value: string): boolean {
  if (!value) return false;
  return (
    value === 'silent_smile_production' ||
    /(^|[_-])prod(uction)?([_-]|$)/i.test(value) ||
    value.includes('silent_smile_prod')
  );
}

function isNonProductionMarker(value: string): boolean {
  if (!value) return false;
  return (
    value === 'silent_smile_development' ||
    value === 'silent_smile_testnet' ||
    /(^|[_-])(dev|development|testnet|sandbox)([_-]|$)/i.test(value)
  );
}

function isPrivilegedRole(role: string): boolean {
  if (!role) return false;
  const r = role.toLowerCase();
  return (
    r === 'postgres' ||
    r === 'rdsadmin' ||
    r === 'superuser' ||
    r.endsWith('_migrator') ||
    r.endsWith('_admin') ||
    r === 'admin'
  );
}

/**
 * Validates and resolves strict environment-isolated PostgreSQL connection settings.
 * Fails closed if credentials, hosts, or databases cross environment boundaries or violate worker least-privilege.
 */
export function resolveAndValidatePgPlan(
  options: {
    storageOverride?: string;
    envInput?: NodeJS.ProcessEnv;
    serviceRole?: ServiceRole;
  } = {}
): ResolvedPgConnectionPlan {
  const envInput = options.envInput || process.env;
  const appEnv = resolveAppEnvironment(envInput);
  const profile = ENVIRONMENT_DB_PROFILES[appEnv];
  const serviceRole = (options.serviceRole || envInput.SERVICE_ROLE || 'all') as ServiceRole;

  const isExplicitMemory = options.storageOverride === ':memory:';
  const isCustomDir = Boolean(
    options.storageOverride &&
      options.storageOverride !== ':memory:' &&
      !options.storageOverride.startsWith('postgres://') &&
      !options.storageOverride.startsWith('postgresql://')
  );

  // Resolve environment-scoped connection URL if provided
  const envSpecificUrlKey =
    appEnv === 'production'
      ? 'DATABASE_URL_PRODUCTION'
      : appEnv === 'testnet'
      ? 'DATABASE_URL_TESTNET'
      : 'DATABASE_URL_DEVELOPMENT';

  let criticalUrl =
    parseValidPgUrl(options.storageOverride) ||
    parseValidPgUrl(envInput[envSpecificUrlKey]) ||
    parseValidPgUrl(envInput.DATABASE_URL) ||
    parseValidPgUrl(envInput.POSTGRES_URL);

  // Support standard PGHOST / PGDATABASE / PGUSER / PGPASSWORD / PGPORT composition
  if (!criticalUrl && !isExplicitMemory && !isCustomDir && envInput.PGHOST && !/^[a-f0-9]{32,128}$/i.test(envInput.PGHOST.trim())) {
    const host = envInput.PGHOST.trim();
    const port = envInput.PGPORT ? Number(envInput.PGPORT) : 5432;
    const db = (envInput.PGDATABASE || profile.databaseName).trim();
    const user = (envInput.PGUSER || profile.appRole).trim();
    const pass = envInput.PGPASSWORD ? `:${encodeURIComponent(envInput.PGPASSWORD)}` : '';
    criticalUrl = `postgresql://${encodeURIComponent(user)}${pass}@${host}:${port}/${encodeURIComponent(db)}`;
  }

  const workerUrl =
    parseValidPgUrl(envInput.WORKER_DATABASE_URL) ||
    parseValidPgUrl(envInput[`WORKER_DATABASE_URL_${appEnv.toUpperCase()}`]) ||
    criticalUrl;

  const migratorUrl =
    parseValidPgUrl(envInput.MIGRATOR_DATABASE_URL) ||
    parseValidPgUrl(envInput[`MIGRATOR_DATABASE_URL_${appEnv.toUpperCase()}`]) ||
    criticalUrl;

  const useExternalPg = Boolean(!isExplicitMemory && !isCustomDir && criticalUrl);

  // Strict cross-environment boundary checks
  const allCandidateUrls = [
    { label: 'critical', url: criticalUrl },
    { label: 'worker', url: workerUrl },
    { label: 'migrator', url: migratorUrl },
  ];

  const prodUrlIfPresent = parseValidPgUrl(envInput.DATABASE_URL_PRODUCTION);

  for (const item of allCandidateUrls) {
    if (!item.url && !envInput.PGDATABASE && !envInput.PGUSER) continue;
    const meta = extractPgMeta(item.url, envInput.PGDATABASE, envInput.PGUSER);

    if (appEnv === 'development' || appEnv === 'testnet') {
      if (isProductionMarker(meta.dbName) || isProductionMarker(meta.user)) {
        throw new EnvironmentIsolationError(
          'CROSS_ENV_PROD_LEAK',
          `Security violation: ${appEnv} runtime attempted to use production DB/role (${meta.dbName || 'unset'} / ${meta.user || 'unset'}). Production credentials cannot be used in ${appEnv}.`
        );
      }
      if (prodUrlIfPresent && item.url && item.url === prodUrlIfPresent) {
        throw new EnvironmentIsolationError(
          'CROSS_ENV_PROD_URL_REUSE',
          `Security violation: ${appEnv} connection string matches DATABASE_URL_PRODUCTION.`
        );
      }
    }

    if (appEnv === 'production') {
      if (isNonProductionMarker(meta.dbName) || isNonProductionMarker(meta.user)) {
        throw new EnvironmentIsolationError(
          'CROSS_ENV_NONPROD_IN_PROD',
          `Configuration violation: production runtime attempted to connect to non-production DB/role (${meta.dbName || 'unset'} / ${meta.user || 'unset'}).`
        );
      }
    }

    // Explicitly prevent testnet targeting development and vice-versa when named explicitly
    if (appEnv === 'testnet' && (meta.dbName === 'silent_smile_development' || meta.user.includes('_dev_'))) {
      throw new EnvironmentIsolationError(
        'CROSS_ENV_DEV_IN_TESTNET',
        `Configuration violation: testnet runtime cannot target development DB/role (${meta.dbName} / ${meta.user}).`
      );
    }
    if (appEnv === 'development' && (meta.dbName === 'silent_smile_testnet' || meta.user.includes('_testnet_'))) {
      throw new EnvironmentIsolationError(
        'CROSS_ENV_TESTNET_IN_DEV',
        `Configuration violation: development runtime cannot target testnet DB/role (${meta.dbName} / ${meta.user}).`
      );
    }
  }

  // Bot/Maintenance worker least-privilege check
  if (useExternalPg && (serviceRole === 'bot-worker' || serviceRole === 'maintenance-worker')) {
    const workerMeta = extractPgMeta(workerUrl, envInput.PGDATABASE, envInput.PGUSER);
    if (isPrivilegedRole(workerMeta.user)) {
      throw new EnvironmentIsolationError(
        'PRIVILEGED_BOT_DB_ROLE',
        `Security violation: ${serviceRole} cannot connect using privileged/migrator DB role "${workerMeta.user}". Provision and assign "${profile.botRole}".`
      );
    }
  }

  const pgliteStoragePath = isExplicitMemory
    ? ':memory:'
    : isCustomDir && options.storageOverride
    ? options.storageOverride
    : envInput.PG_DATA_DIR
    ? path.resolve(envInput.PG_DATA_DIR)
    : profile.pgliteDir;

  // Reject cross-env PGlite path collisions
  if (!isExplicitMemory && !isCustomDir) {
    const normPath = pgliteStoragePath.toLowerCase();
    if ((appEnv === 'development' || appEnv === 'testnet') && normPath.includes('pgdata_production')) {
      throw new EnvironmentIsolationError(
        'CROSS_ENV_DIR_LEAK',
        `Security violation: ${appEnv} cannot mount production storage path "${pgliteStoragePath}".`
      );
    }
  }

  const sslRaw = String(envInput.PG_SSL_MODE || (appEnv === 'production' ? 'require' : 'disable')).toLowerCase();
  const sslMode: 'disable' | 'require' | 'verify-full' =
    sslRaw === 'verify-full' ? 'verify-full' : sslRaw === 'require' || sslRaw === 'true' ? 'require' : 'disable';

  return {
    env: appEnv,
    profile,
    driver: useExternalPg ? 'pg' : 'pglite',
    serviceRole,
    criticalConnectionString: criticalUrl,
    workerConnectionString: workerUrl,
    migratorConnectionString: migratorUrl,
    pgliteStoragePath,
    sslMode,
    criticalPoolMax: Math.max(2, Number(envInput.PG_CRITICAL_POOL_MAX || 20)),
    criticalPoolMin: Math.max(1, Number(envInput.PG_CRITICAL_POOL_MIN || 4)),
    workerPoolMax: Math.max(1, Math.min(10, Number(envInput.PG_WORKER_POOL_MAX || 5))),
    statementTimeoutMs: Math.max(500, Number(envInput.PG_STATEMENT_TIMEOUT_MS || 8000)),
    lockTimeoutMs: Math.max(200, Number(envInput.PG_LOCK_TIMEOUT_MS || 3000)),
    slowQueryThresholdMs: Math.max(10, Number(envInput.PG_SLOW_QUERY_MS || 100)),
  };
}
