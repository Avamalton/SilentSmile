// src/server/app.ts
import "dotenv/config";

// src/server/processes/exchangeApi.ts
import "dotenv/config";
import express from "express";
import http from "node:http";
import path4 from "node:path";
import fs3 from "node:fs";
import crypto14 from "node:crypto";
import { fork } from "node:child_process";
import cookieParser from "cookie-parser";
import { WebSocketServer, WebSocket as WebSocket3 } from "ws";

// src/server/db/pg/pgPoolManager.ts
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path2 from "node:path";
import { Pool, types as pgTypes } from "pg";
import { PGlite } from "@electric-sql/pglite";

// src/server/db/pg/envIsolation.ts
import path from "node:path";
var ENVIRONMENT_DB_PROFILES = {
  production: {
    env: "production",
    databaseName: "silent_smile_production",
    appRole: "ss_prod_app",
    botRole: "ss_prod_bot",
    migratorRole: "ss_prod_migrator",
    readonlyRole: "ss_prod_readonly",
    defaultDataDir: "data/pgdata_production",
    pgliteDir: path.resolve(process.cwd(), "data", "pgdata_production")
  },
  development: {
    env: "development",
    databaseName: "silent_smile_development",
    appRole: "ss_dev_app",
    botRole: "ss_dev_bot",
    migratorRole: "ss_dev_migrator",
    readonlyRole: "ss_dev_readonly",
    defaultDataDir: "data/pgdata_development",
    pgliteDir: path.resolve(process.cwd(), "data", "pgdata_development")
  },
  testnet: {
    env: "testnet",
    databaseName: "silent_smile_testnet",
    appRole: "ss_testnet_app",
    botRole: "ss_testnet_bot",
    migratorRole: "ss_testnet_migrator",
    readonlyRole: "ss_testnet_readonly",
    defaultDataDir: "data/pgdata_testnet",
    pgliteDir: path.resolve(process.cwd(), "data", "pgdata_testnet")
  }
};
var EnvironmentIsolationError = class extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EnvironmentIsolationError";
    this.code = code;
  }
};
function resolveAppEnvironment(envInput = process.env) {
  const raw = String(
    envInput.SILENT_SMILE_ENV || envInput.APP_ENV || (envInput.NODE_ENV === "production" ? "production" : envInput.NODE_ENV === "testnet" ? "testnet" : "development")
  ).trim().toLowerCase();
  if (raw === "production" || raw === "prod") return "production";
  if (raw === "testnet" || raw === "stage" || raw === "staging") return "testnet";
  return "development";
}
function parseValidPgUrl(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^[a-f0-9]{32,128}$/i.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
function extractPgMeta(connStr, fallbackDb, fallbackUser) {
  if (!connStr) {
    return {
      dbName: (fallbackDb || "").trim().toLowerCase(),
      user: (fallbackUser || "").trim().toLowerCase(),
      host: ""
    };
  }
  try {
    const u = new URL(connStr);
    return {
      dbName: u.pathname.replace(/^\/+/, "").trim().toLowerCase(),
      user: decodeURIComponent(u.username || "").trim().toLowerCase(),
      host: u.hostname.trim().toLowerCase()
    };
  } catch {
    return { dbName: "", user: "", host: "" };
  }
}
function isProductionMarker(value) {
  if (!value) return false;
  return value === "silent_smile_production" || /(^|[_-])prod(uction)?([_-]|$)/i.test(value) || value.includes("silent_smile_prod");
}
function isNonProductionMarker(value) {
  if (!value) return false;
  return value === "silent_smile_development" || value === "silent_smile_testnet" || /(^|[_-])(dev|development|testnet|sandbox)([_-]|$)/i.test(value);
}
function isPrivilegedRole(role) {
  if (!role) return false;
  const r = role.toLowerCase();
  return r === "postgres" || r === "rdsadmin" || r === "superuser" || r.endsWith("_migrator") || r.endsWith("_admin") || r === "admin";
}
function resolveAndValidatePgPlan(options = {}) {
  const envInput = options.envInput || process.env;
  const appEnv = resolveAppEnvironment(envInput);
  const profile = ENVIRONMENT_DB_PROFILES[appEnv];
  const serviceRole = options.serviceRole || envInput.SERVICE_ROLE || "all";
  const isExplicitMemory = options.storageOverride === ":memory:";
  const isCustomDir = Boolean(
    options.storageOverride && options.storageOverride !== ":memory:" && !options.storageOverride.startsWith("postgres://") && !options.storageOverride.startsWith("postgresql://")
  );
  const envSpecificUrlKey = appEnv === "production" ? "DATABASE_URL_PRODUCTION" : appEnv === "testnet" ? "DATABASE_URL_TESTNET" : "DATABASE_URL_DEVELOPMENT";
  let criticalUrl = parseValidPgUrl(options.storageOverride) || parseValidPgUrl(envInput[envSpecificUrlKey]) || parseValidPgUrl(envInput.DATABASE_URL) || parseValidPgUrl(envInput.POSTGRES_URL);
  if (!criticalUrl && !isExplicitMemory && !isCustomDir && envInput.PGHOST && !/^[a-f0-9]{32,128}$/i.test(envInput.PGHOST.trim())) {
    const host = envInput.PGHOST.trim();
    const port = envInput.PGPORT ? Number(envInput.PGPORT) : 5432;
    const db = (envInput.PGDATABASE || profile.databaseName).trim();
    const user = (envInput.PGUSER || profile.appRole).trim();
    const pass = envInput.PGPASSWORD ? `:${encodeURIComponent(envInput.PGPASSWORD)}` : "";
    criticalUrl = `postgresql://${encodeURIComponent(user)}${pass}@${host}:${port}/${encodeURIComponent(db)}`;
  }
  const workerUrl = parseValidPgUrl(envInput.WORKER_DATABASE_URL) || parseValidPgUrl(envInput[`WORKER_DATABASE_URL_${appEnv.toUpperCase()}`]) || criticalUrl;
  const migratorUrl = parseValidPgUrl(envInput.MIGRATOR_DATABASE_URL) || parseValidPgUrl(envInput[`MIGRATOR_DATABASE_URL_${appEnv.toUpperCase()}`]) || criticalUrl;
  const useExternalPg = Boolean(!isExplicitMemory && !isCustomDir && criticalUrl);
  const allCandidateUrls = [
    { label: "critical", url: criticalUrl },
    { label: "worker", url: workerUrl },
    { label: "migrator", url: migratorUrl }
  ];
  const prodUrlIfPresent = parseValidPgUrl(envInput.DATABASE_URL_PRODUCTION);
  for (const item of allCandidateUrls) {
    if (!item.url && !envInput.PGDATABASE && !envInput.PGUSER) continue;
    const meta = extractPgMeta(item.url, envInput.PGDATABASE, envInput.PGUSER);
    if (appEnv === "development" || appEnv === "testnet") {
      if (isProductionMarker(meta.dbName) || isProductionMarker(meta.user)) {
        throw new EnvironmentIsolationError(
          "CROSS_ENV_PROD_LEAK",
          `Security violation: ${appEnv} runtime attempted to use production DB/role (${meta.dbName || "unset"} / ${meta.user || "unset"}). Production credentials cannot be used in ${appEnv}.`
        );
      }
      if (prodUrlIfPresent && item.url && item.url === prodUrlIfPresent) {
        throw new EnvironmentIsolationError(
          "CROSS_ENV_PROD_URL_REUSE",
          `Security violation: ${appEnv} connection string matches DATABASE_URL_PRODUCTION.`
        );
      }
    }
    if (appEnv === "production") {
      if (isNonProductionMarker(meta.dbName) || isNonProductionMarker(meta.user)) {
        throw new EnvironmentIsolationError(
          "CROSS_ENV_NONPROD_IN_PROD",
          `Configuration violation: production runtime attempted to connect to non-production DB/role (${meta.dbName || "unset"} / ${meta.user || "unset"}).`
        );
      }
    }
    if (appEnv === "testnet" && (meta.dbName === "silent_smile_development" || meta.user.includes("_dev_"))) {
      throw new EnvironmentIsolationError(
        "CROSS_ENV_DEV_IN_TESTNET",
        `Configuration violation: testnet runtime cannot target development DB/role (${meta.dbName} / ${meta.user}).`
      );
    }
    if (appEnv === "development" && (meta.dbName === "silent_smile_testnet" || meta.user.includes("_testnet_"))) {
      throw new EnvironmentIsolationError(
        "CROSS_ENV_TESTNET_IN_DEV",
        `Configuration violation: development runtime cannot target testnet DB/role (${meta.dbName} / ${meta.user}).`
      );
    }
  }
  if (useExternalPg && (serviceRole === "bot-worker" || serviceRole === "maintenance-worker")) {
    const workerMeta = extractPgMeta(workerUrl, envInput.PGDATABASE, envInput.PGUSER);
    if (isPrivilegedRole(workerMeta.user)) {
      throw new EnvironmentIsolationError(
        "PRIVILEGED_BOT_DB_ROLE",
        `Security violation: ${serviceRole} cannot connect using privileged/migrator DB role "${workerMeta.user}". Provision and assign "${profile.botRole}".`
      );
    }
  }
  const pgliteStoragePath = isExplicitMemory ? ":memory:" : isCustomDir && options.storageOverride ? options.storageOverride : envInput.PG_DATA_DIR ? path.resolve(envInput.PG_DATA_DIR) : profile.pgliteDir;
  if (!isExplicitMemory && !isCustomDir) {
    const normPath = pgliteStoragePath.toLowerCase();
    if ((appEnv === "development" || appEnv === "testnet") && normPath.includes("pgdata_production")) {
      throw new EnvironmentIsolationError(
        "CROSS_ENV_DIR_LEAK",
        `Security violation: ${appEnv} cannot mount production storage path "${pgliteStoragePath}".`
      );
    }
  }
  const sslRaw = String(envInput.PG_SSL_MODE || (appEnv === "production" ? "require" : "disable")).toLowerCase();
  const sslMode = sslRaw === "verify-full" ? "verify-full" : sslRaw === "require" || sslRaw === "true" ? "require" : "disable";
  return {
    env: appEnv,
    profile,
    driver: useExternalPg ? "pg" : "pglite",
    serviceRole,
    criticalConnectionString: criticalUrl,
    workerConnectionString: workerUrl,
    migratorConnectionString: migratorUrl,
    pgliteStoragePath,
    sslMode,
    criticalPoolMax: Math.max(2, Number(envInput.PG_CRITICAL_POOL_MAX || 20)),
    criticalPoolMin: Math.max(1, Number(envInput.PG_CRITICAL_POOL_MIN || 4)),
    workerPoolMax: Math.max(1, Math.min(10, Number(envInput.PG_WORKER_POOL_MAX || 5))),
    statementTimeoutMs: Math.max(500, Number(envInput.PG_STATEMENT_TIMEOUT_MS || 8e3)),
    lockTimeoutMs: Math.max(200, Number(envInput.PG_LOCK_TIMEOUT_MS || 3e3)),
    slowQueryThresholdMs: Math.max(10, Number(envInput.PG_SLOW_QUERY_MS || 100))
  };
}

// src/server/db/pg/pgPoolManager.ts
function parsePgInt8(val) {
  const num = Number(val);
  return Number.isSafeInteger(num) ? num : val;
}
function parsePgNumeric(val) {
  if (/^-?\d+$/.test(val)) {
    const n = Number(val);
    return Number.isSafeInteger(n) ? n : val;
  }
  const f = Number(val);
  return Number.isFinite(f) ? f : val;
}
pgTypes.setTypeParser(20, parsePgInt8);
pgTypes.setTypeParser(1700, parsePgNumeric);
function compilePgPlaceholders(sql) {
  if (!sql.includes("?")) return sql;
  let out = "";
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
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === "*" && next === "/") {
        out += "/";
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
    if (ch === "-" && next === "-") {
      inLineComment = true;
      out += "--";
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out += "/*";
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
    if (ch === "?") {
      out += `$${paramIdx++}`;
      continue;
    }
    out += ch;
  }
  return out;
}
var AsyncLaneGate = class {
  constructor(maxConcurrent, acquireTimeoutMs = 3e3) {
    this.maxConcurrent = maxConcurrent;
    this.acquireTimeoutMs = acquireTimeoutMs;
    this.activeCount = 0;
    this.waitQueue = [];
  }
  async acquire() {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.release();
      };
    }
    return new Promise((resolve, reject) => {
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
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      };
      const timer = setTimeout(() => {
        const idx = this.waitQueue.indexOf(waiter);
        if (idx >= 0) this.waitQueue.splice(idx, 1);
        reject(new Error(`PostgreSQL pool acquire timeout after ${this.acquireTimeoutMs}ms (max=${this.maxConcurrent})`));
      }, this.acquireTimeoutMs);
      this.waitQueue.push(waiter);
    });
  }
  release() {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next.resolve();
    }
  }
  getStats() {
    return {
      max: this.maxConcurrent,
      active: this.activeCount,
      idle: Math.max(0, this.maxConcurrent - this.activeCount),
      waiting: this.waitQueue.length
    };
  }
};
var sharedMemoryPglite = null;
var sharedMemoryPglitePromise = null;
async function getSharedMemoryPglite() {
  if (sharedMemoryPglite) return sharedMemoryPglite;
  if (!sharedMemoryPglitePromise) {
    sharedMemoryPglitePromise = PGlite.create({
      parsers: {
        20: parsePgInt8,
        1700: parsePgNumeric
      }
    }).then((instance) => {
      sharedMemoryPglite = instance;
      return instance;
    });
  }
  return sharedMemoryPglitePromise;
}
function normalizeErrorCode(err) {
  return String(err?.code || err?.cause?.code || "");
}
function isRetryablePgError(err) {
  const code = normalizeErrorCode(err);
  return code === "40P01" || code === "40001";
}
var PgPoolManager = class {
  constructor(options = {}) {
    this.criticalPool = null;
    this.workerPool = null;
    this.pglite = null;
    this.pgliteOwnerLockPath = null;
    this.isSharedMemoryInstance = false;
    this.pgliteTxMutex = Promise.resolve();
    this.txStorage = new AsyncLocalStorage();
    this.initialized = false;
    // Metrics
    this.criticalQueries = 0;
    this.workerQueries = 0;
    this.slowQueries = [];
    this.slowQueriesCount = 0;
    this.deadlockRetriesCount = 0;
    this.serializationRetriesCount = 0;
    this.txCommittedCount = 0;
    this.txRolledBackCount = 0;
    this.errorsCount = 0;
    this._freshInstance = false;
    this.plan = resolveAndValidatePgPlan({ storageOverride: options.storageOverride });
    this.criticalGate = new AsyncLaneGate(this.plan.criticalPoolMax, 4e3);
    this.workerGate = new AsyncLaneGate(this.plan.workerPoolMax, 1500);
    this._freshInstance = Boolean(options.freshInstance);
  }
  async initialize() {
    if (this.initialized) return;
    if (this.plan.driver === "pg") {
      const sslConfig = this.plan.sslMode === "disable" ? false : { rejectUnauthorized: this.plan.sslMode === "verify-full" };
      this.criticalPool = new Pool({
        connectionString: this.plan.criticalConnectionString,
        max: this.plan.criticalPoolMax,
        min: Math.min(this.plan.criticalPoolMin, this.plan.criticalPoolMax),
        idleTimeoutMillis: 3e4,
        connectionTimeoutMillis: 4e3,
        statement_timeout: this.plan.statementTimeoutMs,
        lock_timeout: this.plan.lockTimeoutMs,
        application_name: `silentsmile_${this.plan.env}_critical`,
        ssl: sslConfig
      });
      this.workerPool = new Pool({
        connectionString: this.plan.workerConnectionString || this.plan.criticalConnectionString,
        max: this.plan.workerPoolMax,
        min: 1,
        idleTimeoutMillis: 15e3,
        connectionTimeoutMillis: 2e3,
        statement_timeout: this.plan.statementTimeoutMs,
        lock_timeout: this.plan.lockTimeoutMs,
        application_name: `silentsmile_${this.plan.env}_worker`,
        ssl: sslConfig
      });
      this.criticalPool.on("error", (err) => {
        this.errorsCount += 1;
        console.error("[PgPool:critical] Unexpected pool error:", err.message);
      });
      this.workerPool.on("error", (err) => {
        this.errorsCount += 1;
        console.error("[PgPool:worker] Unexpected pool error:", err.message);
      });
      const client = await this.criticalPool.connect();
      try {
        await client.query("SELECT 1");
      } finally {
        client.release();
      }
      this.initialized = true;
      return;
    }
    if (this.plan.pgliteStoragePath === ":memory:") {
      if (this._freshInstance) {
        this.pglite = await PGlite.create({
          parsers: {
            20: parsePgInt8,
            1700: parsePgNumeric
          }
        });
        this.isSharedMemoryInstance = false;
      } else {
        this.pglite = await getSharedMemoryPglite();
        this.isSharedMemoryInstance = true;
        await this.pglite.exec("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      }
    } else {
      const targetDir = path2.resolve(this.plan.pgliteStoragePath);
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      const ownerLockPath = path2.join(targetDir, ".ss_owner_pid");
      if (fs.existsSync(ownerLockPath)) {
        const existingPid = Number(fs.readFileSync(ownerLockPath, "utf8").trim());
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
      if (this.plan.env !== "production") {
        const parentDir = path2.dirname(targetDir);
        const baseName = path2.basename(targetDir);
        try {
          for (const entry of fs.readdirSync(parentDir)) {
            if (entry.startsWith(`${baseName}.corrupt.`) || entry.startsWith(`${baseName}.incomplete.`)) {
              fs.rmSync(path2.join(parentDir, entry), { recursive: true, force: true });
            }
          }
        } catch {
        }
      }
      const pgVersionPath = path2.join(targetDir, "PG_VERSION");
      const pgConfPath = path2.join(targetDir, "postgresql.conf");
      if (fs.existsSync(pgVersionPath) && !fs.existsSync(pgConfPath)) {
        if (this.plan.env === "production") {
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
      const stalePidFile = path2.join(targetDir, "postmaster.pid");
      if (fs.existsSync(stalePidFile)) {
        fs.rmSync(stalePidFile, { force: true });
      }
      fs.writeFileSync(ownerLockPath, String(process.pid), "utf8");
      this.pgliteOwnerLockPath = ownerLockPath;
      try {
        this.pglite = await PGlite.create({
          dataDir: targetDir,
          parsers: {
            20: parsePgInt8,
            1700: parsePgNumeric
          }
        });
      } catch (initErr) {
        if (this.plan.env === "production") {
          throw initErr;
        }
        console.log(
          `[PgPoolManager] Re-initializing ${this.plan.env} PGlite workspace cleanly after ungraceful stop.`
        );
        fs.rmSync(targetDir, { recursive: true, force: true });
        fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(ownerLockPath, String(process.pid), "utf8");
        this.pglite = await PGlite.create({
          dataDir: targetDir,
          parsers: {
            20: parsePgInt8,
            1700: parsePgNumeric
          }
        });
      }
      await this.pglite.exec("CHECKPOINT;").catch(() => {
      });
      this.isSharedMemoryInstance = false;
    }
    this.initialized = true;
  }
  isInitialized() {
    return this.initialized;
  }
  recordTiming(sql, durationMs, lane) {
    if (lane === "critical") this.criticalQueries += 1;
    else this.workerQueries += 1;
    if (durationMs >= this.plan.slowQueryThresholdMs) {
      this.slowQueriesCount += 1;
      const condensed = sql.replace(/\s+/g, " ").trim().slice(0, 220);
      this.slowQueries.push({ sql: condensed, durationMs, lane, timestamp: Date.now() });
      if (this.slowQueries.length > 100) this.slowQueries.shift();
      console.warn(`[PgSlowQuery:${lane}] ${durationMs.toFixed(1)}ms | ${condensed}`);
    }
  }
  async runPgliteSerialized(fn) {
    if (!this.pglite) throw new Error("PostgreSQL database not initialized");
    const pg = this.pglite;
    const prev = this.pgliteTxMutex;
    let releaseMutex;
    this.pgliteTxMutex = new Promise((res) => {
      releaseMutex = res;
    });
    await prev;
    try {
      return await fn(pg);
    } finally {
      releaseMutex();
    }
  }
  async query(sql, params = [], lane = "critical") {
    const res = await this.rawQuery(sql, params, lane);
    return res.rows;
  }
  async queryOne(sql, params = [], lane = "critical") {
    const rows = await this.query(sql, params, lane);
    return rows.length > 0 ? rows[0] : null;
  }
  async execute(sql, params = [], lane = "critical") {
    return this.rawQuery(sql, params, lane);
  }
  async execScript(sql) {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      await activeTx.execRaw(sql);
      return;
    }
    if (this.plan.driver === "pg") {
      const client = await this.criticalPool.connect();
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
  async rawQuery(sql, params = [], lane = "critical") {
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
    if (this.plan.driver === "pg") {
      const pool = lane === "worker" ? this.workerPool : this.criticalPool;
      const gate2 = lane === "worker" ? this.workerGate : this.criticalGate;
      const releaseGate2 = await gate2.acquire();
      let client = null;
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
        releaseGate2();
      }
    }
    const gate = lane === "worker" ? this.workerGate : this.criticalGate;
    const releaseGate = await gate.acquire();
    try {
      const res = await this.runPgliteSerialized(async (pg) => {
        const qRes = await pg.query(compiled, params);
        return { rows: qRes.rows || [], rowCount: qRes.affectedRows ?? (qRes.rows?.length || 0) };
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
  async runInTransaction(action, options = {}) {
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
        } catch {
        }
        throw err;
      }
    }
    const lane = options.lane || "critical";
    const maxRetries = options.maxRetries ?? 3;
    const isolation = options.isolationLevel || "READ COMMITTED";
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
          if (code === "40P01") this.deadlockRetriesCount += 1;
          else this.serializationRetriesCount += 1;
          const backoffMs = Math.min(200, 15 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 15);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        throw err;
      }
    }
  }
  async executeTopLevelTransaction(action, lane, isolation, stmtTimeoutMs, lockTimeoutMs) {
    const gate = lane === "worker" ? this.workerGate : this.criticalGate;
    const releaseGate = await gate.acquire();
    if (this.plan.driver === "pg") {
      const pool = lane === "worker" ? this.workerPool : this.criticalPool;
      let client = null;
      try {
        client = await pool.connect();
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await client.query(`SET LOCAL statement_timeout = '${Math.trunc(stmtTimeoutMs)}ms'`);
        await client.query(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
        const txCtx = {
          lane,
          depth: 0,
          queryRaw: async (sql, params) => {
            const r = await client.query(sql, params);
            return { rows: r.rows || [], rowCount: r.rowCount ?? 0 };
          },
          execRaw: async (sql) => {
            await client.query(sql);
          }
        };
        const result = await this.txStorage.run(txCtx, async () => await action());
        await client.query("COMMIT");
        this.txCommittedCount += 1;
        return result;
      } catch (err) {
        if (client) {
          try {
            await client.query("ROLLBACK");
          } catch {
          }
        }
        this.txRolledBackCount += 1;
        throw err;
      } finally {
        if (client) client.release();
        releaseGate();
      }
    }
    try {
      return await this.runPgliteSerialized(async (pg) => {
        await pg.exec(`BEGIN ISOLATION LEVEL ${isolation}`);
        await pg.exec(`SET LOCAL statement_timeout = '${Math.trunc(stmtTimeoutMs)}ms'`);
        await pg.exec(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
        const txCtx = {
          lane,
          depth: 0,
          queryRaw: async (sql, params) => {
            const qRes = await pg.query(sql, params);
            return { rows: qRes.rows || [], rowCount: qRes.affectedRows ?? (qRes.rows?.length || 0) };
          },
          execRaw: async (sql) => {
            await pg.exec(sql);
          }
        };
        try {
          const result = await this.txStorage.run(txCtx, async () => await action());
          await pg.exec("COMMIT");
          this.txCommittedCount += 1;
          return result;
        } catch (err) {
          try {
            await pg.exec("ROLLBACK");
          } catch {
          }
          this.txRolledBackCount += 1;
          throw err;
        }
      });
    } finally {
      releaseGate();
    }
  }
  getPoolStats() {
    const critStats = this.criticalGate.getStats();
    const workStats = this.workerGate.getStats();
    if (this.plan.driver === "pg" && this.criticalPool && this.workerPool) {
      return {
        driver: "pg",
        environment: this.plan.env,
        databaseName: this.plan.profile.databaseName,
        criticalPool: {
          max: this.plan.criticalPoolMax,
          active: Math.max(critStats.active, this.criticalPool.totalCount - this.criticalPool.idleCount),
          idle: this.criticalPool.idleCount,
          waiting: Math.max(critStats.waiting, this.criticalPool.waitingCount),
          totalQueries: this.criticalQueries
        },
        workerPool: {
          max: this.plan.workerPoolMax,
          active: Math.max(workStats.active, this.workerPool.totalCount - this.workerPool.idleCount),
          idle: this.workerPool.idleCount,
          waiting: Math.max(workStats.waiting, this.workerPool.waitingCount),
          totalQueries: this.workerQueries
        },
        metrics: {
          slowQueriesCount: this.slowQueriesCount,
          deadlockRetriesCount: this.deadlockRetriesCount,
          serializationRetriesCount: this.serializationRetriesCount,
          txCommittedCount: this.txCommittedCount,
          txRolledBackCount: this.txRolledBackCount,
          errorsCount: this.errorsCount
        }
      };
    }
    return {
      driver: "pglite",
      environment: this.plan.env,
      databaseName: this.plan.profile.databaseName,
      criticalPool: {
        ...critStats,
        totalQueries: this.criticalQueries
      },
      workerPool: {
        ...workStats,
        totalQueries: this.workerQueries
      },
      metrics: {
        slowQueriesCount: this.slowQueriesCount,
        deadlockRetriesCount: this.deadlockRetriesCount,
        serializationRetriesCount: this.serializationRetriesCount,
        txCommittedCount: this.txCommittedCount,
        txRolledBackCount: this.txRolledBackCount,
        errorsCount: this.errorsCount
      }
    };
  }
  getRecentSlowQueries() {
    return [...this.slowQueries];
  }
  async getPgMonitoringSnapshot() {
    const versionRow = await this.queryOne("SELECT version() as version");
    let activeConnections = 1;
    let waitingLocks = 0;
    let tableHealth = [];
    try {
      const activity = await this.queryOne(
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
      const statRows = await this.query(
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
        idxScan: Number(r.idx_scan || 0)
      }));
    } catch {
    }
    return {
      poolStats: this.getPoolStats(),
      slowQueries: this.getRecentSlowQueries(),
      pgVersion: versionRow?.version || "PostgreSQL 16",
      activeConnections,
      waitingLocks,
      tableHealth
    };
  }
  async close() {
    if (this.criticalPool) {
      await this.criticalPool.end().catch(() => {
      });
      this.criticalPool = null;
    }
    if (this.workerPool && this.workerPool !== this.criticalPool) {
      await this.workerPool.end().catch(() => {
      });
      this.workerPool = null;
    }
    if (this.pglite && !this.isSharedMemoryInstance) {
      await this.pglite.exec("CHECKPOINT;").catch(() => {
      });
      await this.pglite.close().catch(() => {
      });
    }
    if (this.pgliteOwnerLockPath && fs.existsSync(this.pgliteOwnerLockPath)) {
      fs.rmSync(this.pgliteOwnerLockPath, { force: true });
    }
    this.pgliteOwnerLockPath = null;
    this.pglite = null;
    this.initialized = false;
  }
};

// src/server/db/database.ts
var DatabaseManager = class _DatabaseManager {
  static {
    this.instance = null;
  }
  constructor(storageOverride, options) {
    this.poolMgr = new PgPoolManager({
      storageOverride,
      freshInstance: options?.freshInstance
    });
  }
  static getInstance(storageOverride) {
    if (!_DatabaseManager.instance) {
      _DatabaseManager.instance = new _DatabaseManager(storageOverride);
    }
    return _DatabaseManager.instance;
  }
  static createIsolated(storageOverride, options) {
    return new _DatabaseManager(storageOverride || ":memory:", options);
  }
  static async resetInstance() {
    if (_DatabaseManager.instance) {
      await _DatabaseManager.instance.close();
      _DatabaseManager.instance = null;
    }
  }
  async initialize() {
    await this.poolMgr.initialize();
  }
  isInitialized() {
    return this.poolMgr.isInitialized();
  }
  getConnectionPlan() {
    return this.poolMgr.plan;
  }
  /**
   * Compatibility no-op: PostgreSQL commits changes durably inside queries/transactions.
   */
  saveToFile() {
  }
  /**
   * Executes parameterized SELECT query and returns array of rows
   */
  async query(sql, params = [], lane = "critical") {
    return this.poolMgr.query(sql, params, lane);
  }
  /**
   * Executes parameterized SELECT returning a single row or null
   */
  async queryOne(sql, params = [], lane = "critical") {
    return this.poolMgr.queryOne(sql, params, lane);
  }
  /**
   * Executes parameterized INSERT/UPDATE/DELETE statement
   */
  async execute(sql, params = [], lane = "critical") {
    return this.poolMgr.execute(sql, params, lane);
  }
  /**
   * Executes raw SQL DDL/migration scripts (used strictly by versioned migrations/restore)
   */
  async execScript(sql) {
    await this.poolMgr.execScript(sql);
  }
  /**
   * Executes multiple statements inside an atomic PostgreSQL transaction
   * with dedicated pooled client checkout, isolation level, timeouts, and deadlock retry.
   */
  async runInTransaction(action, options) {
    return this.poolMgr.runInTransaction(action, options);
  }
  async transaction(action, options) {
    return this.runInTransaction(action, options);
  }
  getPoolStats() {
    return this.poolMgr.getPoolStats();
  }
  getRecentSlowQueries() {
    return this.poolMgr.getRecentSlowQueries();
  }
  async getPgMonitoringSnapshot() {
    return this.poolMgr.getPgMonitoringSnapshot();
  }
  async close() {
    await this.poolMgr.close();
    if (_DatabaseManager.instance === this) {
      _DatabaseManager.instance = null;
    }
  }
};
var dbManager = DatabaseManager.getInstance();

// src/server/db/pg/pgMigrations.ts
import fs2 from "node:fs";
import path3 from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
var MigrationChecksumMismatchError = class extends Error {
  constructor(version, name, expected, actual) {
    super(
      `Migration checksum mismatch for v${version} (${name}): expected ${expected}, found ${actual}. Refusing to boot against modified schema history.`
    );
    this.name = "MigrationChecksumMismatchError";
  }
};
var PendingProductionMigrationError = class extends Error {
  constructor(pendingVersions) {
    super(
      `Production safety guard: pending migrations [${pendingVersions.join(", ")}] detected while SKIP_AUTO_MIGRATE=true. Run explicit deployment migration step (npm run db:migrate) first.`
    );
    this.name = "PendingProductionMigrationError";
  }
};
var cachedMigrations = null;
function resolveSqlDir() {
  const candidates = [
    path3.resolve(process.cwd(), "src", "server", "db", "pg", "sql")
  ];
  try {
    const currentFile = fileURLToPath(import.meta.url);
    candidates.push(path3.resolve(path3.dirname(currentFile), "sql"));
  } catch {
  }
  for (const dir of candidates) {
    if (fs2.existsSync(dir)) return dir;
  }
  throw new Error(`PostgreSQL SQL migrations directory not found. Checked: ${candidates.join(", ")}`);
}
function loadMigrationDefinitions(forceReload = false) {
  if (cachedMigrations && !forceReload) return cachedMigrations;
  const sqlDir = resolveSqlDir();
  const files = fs2.readdirSync(sqlDir).filter((f) => f.endsWith(".up.sql")).sort();
  const defs = [];
  for (const file of files) {
    const match = file.match(/^(\d+)_([a-zA-Z0-9_]+)\.up\.sql$/);
    if (!match) continue;
    const version = Number(match[1]);
    const name = match[2];
    const upSql = fs2.readFileSync(path3.join(sqlDir, file), "utf8");
    const downFile = `${match[1]}_${name}.down.sql`;
    const downPath = path3.join(sqlDir, downFile);
    const downSql = fs2.existsSync(downPath) ? fs2.readFileSync(downPath, "utf8") : "";
    const checksum = crypto.createHash("sha256").update(upSql).digest("hex");
    defs.push({ version, name, upSql, downSql, checksum });
  }
  defs.sort((a, b) => a.version - b.version);
  cachedMigrations = defs;
  return defs;
}
var SCHEMA_MIGRATIONS_DDL = `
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
async function runPgMigrations(dbMgr, options = {}) {
  const plan = dbMgr.getConnectionPlan();
  const defs = options.migrationOverrides || loadMigrationDefinitions();
  const skipAutoMigrate = options.skipAutoMigrate ?? process.env.SKIP_AUTO_MIGRATE === "true";
  const appliedVersions = [];
  await dbMgr.runInTransaction(async () => {
    if (plan.driver === "pg") {
      await dbMgr.query("SELECT pg_advisory_xact_lock(707458901)");
    }
    const regRow = await dbMgr.queryOne(
      "SELECT to_regclass('public.schema_migrations') AS reg"
    );
    if (!regRow?.reg) {
      if (skipAutoMigrate) {
        throw new PendingProductionMigrationError(defs.map((d) => d.version));
      }
      await dbMgr.execScript(SCHEMA_MIGRATIONS_DDL);
    }
    const existingRows = await dbMgr.query(
      "SELECT version, name, checksum, environment, applied_at_ms, execution_ms FROM schema_migrations ORDER BY version ASC"
    );
    const existingMap = /* @__PURE__ */ new Map();
    for (const r of existingRows) {
      existingMap.set(Number(r.version), r);
    }
    for (const def of defs) {
      const existing = existingMap.get(def.version);
      if (existing && existing.checksum !== def.checksum) {
        throw new MigrationChecksumMismatchError(def.version, def.name, existing.checksum, def.checksum);
      }
    }
    const pendingDefs = defs.filter((d) => !existingMap.has(d.version));
    if (pendingDefs.length > 0 && skipAutoMigrate) {
      throw new PendingProductionMigrationError(pendingDefs.map((p) => p.version));
    }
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
    const envMeta = await dbMgr.queryOne(
      "SELECT environment, expected_database FROM db_environment_metadata WHERE id = 1"
    );
    if (envMeta && envMeta.environment !== plan.env) {
      throw new EnvironmentIsolationError(
        "DB_METADATA_ENV_MISMATCH",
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
      if (plan.driver === "pg") {
        const envTag = plan.env === "production" ? "prod" : plan.env === "development" ? "dev" : "testnet";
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

// src/server/db/migrations.ts
async function runMigrations(dbMgr) {
  await runPgMigrations(dbMgr);
  const now = Date.now();
  const systemAccounts = [
    { userId: "sys_treasury", asset: "IDR" },
    { userId: "sys_treasury", asset: "BTC" },
    { userId: "sys_treasury", asset: "ETH" },
    { userId: "sys_treasury", asset: "SOL" },
    { userId: "sys_treasury", asset: "DNA" },
    { userId: "sys_treasury", asset: "USDT" },
    { userId: "sys_fee_vault", asset: "IDR" },
    { userId: "sys_fee_vault", asset: "BTC" },
    { userId: "sys_fee_vault", asset: "ETH" },
    { userId: "sys_fee_vault", asset: "SOL" },
    { userId: "sys_fee_vault", asset: "DNA" },
    { userId: "sys_fee_vault", asset: "USDT" }
  ];
  await dbMgr.runInTransaction(async () => {
    for (const acc of systemAccounts) {
      const id = `acc_${acc.userId}_${acc.asset}_AVAILABLE`;
      await dbMgr.execute(
        `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
         VALUES (?, ?, ?, 'AVAILABLE', 0, ?)
         ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
        [id, acc.userId, acc.asset, now]
      );
    }
    const pairCount = await dbMgr.queryOne("SELECT COUNT(*) as count FROM market_pairs");
    if (!pairCount || Number(pairCount.count) === 0) {
      const defaultPairs = [
        { id: "BTC/IDR", base: "BTC", quote: "IDR", basePrec: 8, quotePrec: 0, minSize: 1e4, maker: 10, taker: 15 },
        { id: "ETH/IDR", base: "ETH", quote: "IDR", basePrec: 6, quotePrec: 0, minSize: 1e5, maker: 10, taker: 15 },
        { id: "SOL/IDR", base: "SOL", quote: "IDR", basePrec: 4, quotePrec: 0, minSize: 1e6, maker: 10, taker: 15 },
        { id: "DNA/IDR", base: "DNA", quote: "IDR", basePrec: 2, quotePrec: 0, minSize: 1e6, maker: 10, taker: 15 },
        { id: "USDT/IDR", base: "USDT", quote: "IDR", basePrec: 2, quotePrec: 0, minSize: 100, maker: 5, taker: 10 }
      ];
      for (const p of defaultPairs) {
        await dbMgr.execute(
          `INSERT INTO market_pairs (id, base_asset, quote_asset, base_precision, quote_precision, min_order_size, maker_fee_bps, taker_fee_bps, is_active, trading_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'OPEN')
           ON CONFLICT (id) DO NOTHING`,
          [p.id, p.base, p.quote, p.basePrec, p.quotePrec, p.minSize, p.maker, p.taker]
        );
      }
    }
    const listingCount = await dbMgr.queryOne("SELECT COUNT(*) as count FROM listings");
    if (!listingCount || Number(listingCount.count) === 0) {
      const initialListingsSeed = [
        {
          id: "list_mock_01",
          market_id: "MOCK/IDR",
          base: "MOCK",
          quote: "IDR",
          status: "PREPARING",
          mm_phase: "ORDER_SETUP_OPEN",
          trading_status: "PREPARATION_ONLY",
          deposit_status: "OPEN",
          withdrawal_status: "CLOSED",
          public_visibility: "UPCOMING",
          assigned_mm: "usr_mm_01",
          price: 25e3,
          sch_at: now - 36e5 * 2,
          mm_fund_at: now - 36e5,
          mm_setup_at: now - 18e5,
          trade_at: now + 18e5,
          badge_at: now + 864e5 * 3,
          dep_at: now - 36e5,
          wth_at: now + 864e5,
          min_base: 5e3,
          min_quote: 1e8,
          spread: 0.35
        },
        {
          id: "list_aurora_01",
          market_id: "AURORA/IDR",
          base: "AURORA",
          quote: "IDR",
          status: "SCHEDULED",
          mm_phase: "NOT_STARTED",
          trading_status: "CLOSED",
          deposit_status: "CLOSED",
          withdrawal_status: "CLOSED",
          public_visibility: "UPCOMING",
          assigned_mm: "usr_mm_01",
          price: 15e3,
          sch_at: now - 36e5,
          mm_fund_at: now + 36e5,
          mm_setup_at: now + 72e5,
          trade_at: now + 108e5,
          badge_at: now + 108e5 + 864e5 * 3,
          dep_at: now + 36e5,
          wth_at: now + 864e5 * 2,
          min_base: 2e3,
          min_quote: 5e7,
          spread: 0.4
        }
      ];
      for (const l of initialListingsSeed) {
        await dbMgr.execute(
          `INSERT INTO market_pairs (id, base_asset, quote_asset, base_precision, quote_precision, min_order_size, maker_fee_bps, taker_fee_bps, is_active, trading_status)
           VALUES (?, ?, ?, 2, 0, 100, 10, 15, 0, ?)
           ON CONFLICT (id) DO NOTHING`,
          [l.market_id, l.base, l.quote, l.trading_status]
        );
        await dbMgr.execute(
          `INSERT INTO listings (
            id, market_id, status, mm_phase, trading_status, deposit_status, withdrawal_status,
            public_visibility, assigned_mm_account, initial_price, price_precision, amount_precision,
            min_order_amount, maker_fee_bps, taker_fee_bps, approved_by, approved_at, scheduled_at,
            new_badge_expires_at, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2, 1, 10, 15, 'usr_admin_01', ?, ?, ?, 1, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          [
            l.id,
            l.market_id,
            l.status,
            l.mm_phase,
            l.trading_status,
            l.deposit_status,
            l.withdrawal_status,
            l.public_visibility,
            l.assigned_mm,
            l.price,
            l.sch_at,
            l.sch_at,
            l.badge_at,
            l.sch_at,
            now
          ]
        );
        await dbMgr.execute(
          `INSERT INTO listing_schedules (
            id, listing_id, market_id, timezone, scheduled_listing_at, mm_funding_opens_at,
            mm_setup_opens_at, trading_opens_at, new_badge_expires_at, deposit_opens_at,
            withdrawal_opens_at, minimum_mm_base_inventory, minimum_mm_quote_inventory,
            minimum_bid_depth, minimum_ask_depth, maximum_initial_spread_pct, schedule_version,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, 'Asia/Jakarta', ?, ?, ?, ?, ?, ?, ?, ?, ?, 5, 5, ?, 1, 'usr_admin_01', ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          [
            `sch_${l.id}`,
            l.id,
            l.market_id,
            l.sch_at,
            l.mm_fund_at,
            l.mm_setup_at,
            l.trade_at,
            l.badge_at,
            l.dep_at,
            l.wth_at,
            l.min_base,
            l.min_quote,
            l.spread,
            l.sch_at,
            now
          ]
        );
        await dbMgr.execute(
          `INSERT INTO listing_events (
            id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version
          ) VALUES (?, ?, 'LISTING_INITIALIZED', 'DRAFT', ?, 'usr_admin_01', ?, 1)
          ON CONFLICT (id) DO NOTHING`,
          [`evt_init_${l.id}`, l.id, l.status, now]
        );
      }
    }
    const assetCount = await dbMgr.queryOne("SELECT COUNT(*) as count FROM assets");
    if (!assetCount || Number(assetCount.count) === 0) {
      const assetsSeed = [
        {
          id: "ast_idr",
          symbol: "IDR",
          name: "Rupiah Indonesia (Virtual)",
          decimals: 0,
          category: "FIAT",
          color: "#22D3EE",
          listingId: null,
          primaryChain: "Bank Indonesia / National Settlement",
          tokenStandard: "Fiat / Virtual Account & QRIS",
          contractAddress: "Bank Indonesia BI-FAST & QRIS Gateway",
          totalSupply: 1e12,
          maxSupply: null,
          circulatingSupply: 1e12,
          description: "Mata uang fiat resmi Republik Indonesia untuk deposit instan via Virtual Account Bank (BCA, Mandiri) dan QRIS.",
          websiteUrl: "https://www.bi.go.id",
          whitepaperUrl: null,
          explorerUrl: null,
          genesisDate: "1945-10-30",
          initialPrice: 1,
          status: "ACTIVE"
        },
        {
          id: "ast_btc",
          symbol: "BTC",
          name: "Bitcoin (Spot)",
          decimals: 8,
          category: "CRYPTO",
          color: "#F7931A",
          listingId: null,
          primaryChain: "Bitcoin Native (UTXO)",
          tokenStandard: "Native (SegWit & Lightning)",
          contractAddress: "Layer 1 Genesis Blockchain",
          totalSupply: 1978e4,
          maxSupply: 21e6,
          circulatingSupply: 1978e4,
          description: "Aset kripto terdesentralisasi pertama di dunia dan penyimpan nilai digital dengan pasokan terbatas 21 Juta BTC.",
          websiteUrl: "https://bitcoin.org",
          whitepaperUrl: "https://bitcoin.org/bitcoin.pdf",
          explorerUrl: "https://mempool.space",
          genesisDate: "2009-01-03",
          initialPrice: 155e7,
          status: "ACTIVE"
        },
        {
          id: "ast_eth",
          symbol: "ETH",
          name: "Ethereum (Spot)",
          decimals: 18,
          category: "CRYPTO",
          color: "#627EEA",
          listingId: null,
          primaryChain: "Ethereum Mainnet (EVM)",
          tokenStandard: "Native / ERC-20 Standard Parent",
          contractAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
          totalSupply: 12025e4,
          maxSupply: null,
          circulatingSupply: 12025e4,
          description: "Platform komputasi terdesentralisasi dunia untuk smart contract, DeFi, dan ekosistem aplikasi Web3 global.",
          websiteUrl: "https://ethereum.org",
          whitepaperUrl: "https://ethereum.org/en/whitepaper/",
          explorerUrl: "https://etherscan.io",
          genesisDate: "2015-07-30",
          initialPrice: 425e5,
          status: "ACTIVE"
        },
        {
          id: "ast_usdt",
          symbol: "USDT",
          name: "Tether USD",
          decimals: 6,
          category: "CRYPTO",
          color: "#26A17B",
          listingId: null,
          primaryChain: "TRON / Ethereum Multichain",
          tokenStandard: "TRC-20 / ERC-20 / SPL",
          contractAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
          totalSupply: 118e9,
          maxSupply: null,
          circulatingSupply: 118e9,
          description: "Stablecoin terbesar di dunia terpatok 1:1 terhadap Dolar AS yang didukung oleh cadangan kas dan surat berharga.",
          websiteUrl: "https://tether.to",
          whitepaperUrl: "https://tether.to/en/transparency/",
          explorerUrl: "https://tronscan.org",
          genesisDate: "2014-10-06",
          initialPrice: 16200,
          status: "ACTIVE"
        },
        {
          id: "ast_sol",
          symbol: "SOL",
          name: "Solana (Spot)",
          decimals: 9,
          category: "CRYPTO",
          color: "#14F195",
          listingId: null,
          primaryChain: "Solana (Sealevel Engine)",
          tokenStandard: "Native (SPL Token)",
          contractAddress: "So11111111111111111111111111111111111111112",
          totalSupply: 585e6,
          maxSupply: null,
          circulatingSupply: 468e6,
          description: "Blockchain Layer 1 berkecepatan tinggi dengan mekanisme Proof of History untuk throughput transaksi hingga ribuan TPS.",
          websiteUrl: "https://solana.com",
          whitepaperUrl: "https://solana.com/solana-whitepaper.pdf",
          explorerUrl: "https://solscan.io",
          genesisDate: "2020-03-16",
          initialPrice: 285e4,
          status: "ACTIVE"
        },
        {
          id: "ast_dna",
          symbol: "DNA",
          name: "Denata Network Asset",
          decimals: 2,
          category: "TOKEN",
          color: "#8B5CF6",
          listingId: null,
          primaryChain: "Ethereum (ERC-20)",
          tokenStandard: "ERC-20",
          contractAddress: "0x8894dB58F6961c0Fe908fF878D32dF88d752B3C0",
          totalSupply: 5e8,
          maxSupply: 1e9,
          circulatingSupply: 15e7,
          description: "Denata Network Asset: Native utility dan governance token ekosistem likuiditas SilentSmile Exchange.",
          websiteUrl: "https://denata.network",
          whitepaperUrl: "https://denata.network/whitepaper",
          explorerUrl: "https://etherscan.io/token/0x8894dB58F6961c0Fe908fF878D32dF88d752B3C0",
          genesisDate: "2024-01-15",
          initialPrice: 14500,
          status: "ACTIVE"
        },
        {
          id: "ast_aurora",
          symbol: "AURORA",
          name: "Aurora Protocol",
          decimals: 3,
          category: "TOKEN",
          color: "#A855F7",
          listingId: "list_aurora_01",
          primaryChain: "Ethereum (ERC-20)",
          tokenStandard: "ERC-20",
          contractAddress: "0xaaaa111122223333444455556666777788889999",
          totalSupply: 1e9,
          maxSupply: 1e9,
          circulatingSupply: 25e7,
          description: "Aurora Protocol token untuk smart contract layer dan integrasi komputasi terdesentralisasi.",
          websiteUrl: "https://aurora.internal",
          whitepaperUrl: null,
          explorerUrl: "https://etherscan.io",
          genesisDate: "2025-06-01",
          initialPrice: 12500,
          status: "ACTIVE"
        },
        {
          id: "ast_mock",
          symbol: "MOCK",
          name: "Mock Genesis Asset",
          decimals: 2,
          category: "TOKEN",
          color: "#EC4899",
          listingId: "list_mock_01",
          primaryChain: "Ethereum Sepolia (ERC-20)",
          tokenStandard: "ERC-20 Testnet",
          contractAddress: "0xmock99887766554433221100aabbccddeeff0011",
          totalSupply: 5e7,
          maxSupply: 5e7,
          circulatingSupply: 1e7,
          description: "Mock Genesis Asset untuk simulasi stress-testing matching engine dan initial listing.",
          websiteUrl: null,
          whitepaperUrl: null,
          explorerUrl: "https://sepolia.etherscan.io",
          genesisDate: "2026-01-01",
          initialPrice: 2e3,
          status: "ACTIVE"
        }
      ];
      for (const a of assetsSeed) {
        await dbMgr.execute(
          `INSERT INTO assets (
            id, symbol, name, decimals, category, color, deposit_enabled, withdrawal_enabled, listing_id,
            primary_chain, token_standard, contract_address, total_supply, max_supply, circulating_supply,
            description, website_url, whitepaper_url, explorer_url, genesis_date, initial_price, status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          [
            a.id,
            a.symbol,
            a.name,
            a.decimals,
            a.category,
            a.color,
            a.listingId,
            a.primaryChain,
            a.tokenStandard,
            a.contractAddress,
            a.totalSupply,
            a.maxSupply,
            a.circulatingSupply,
            a.description,
            a.websiteUrl,
            a.whitepaperUrl,
            a.explorerUrl,
            a.genesisDate,
            a.initialPrice,
            a.status,
            now,
            now
          ]
        );
      }
      const networksSeed = [
        { assetId: "ast_idr", netId: "idr-va-bca", name: "BCA Virtual Account", chain: "EVM", curr: "IDR", contract: null, dec: 0, minDep: 1e4, conf: 1, depStatus: "OPEN", wtdStatus: "OPEN", fee: 4500, minWtd: 5e4, memo: 0, txUrl: "https://bankbca.co.id/ref/{txHash}", addrUrl: "https://bankbca.co.id", rpc: null },
        { assetId: "ast_idr", netId: "idr-qris", name: "QRIS Real-Time National QR", chain: "EVM", curr: "IDR", contract: null, dec: 0, minDep: 5e3, conf: 1, depStatus: "OPEN", wtdStatus: "OPEN", fee: 2500, minWtd: 25e3, memo: 0, txUrl: "https://aspi.or.id/{txHash}", addrUrl: "https://aspi.or.id", rpc: null },
        { assetId: "ast_btc", netId: "btc-mainnet", name: "Bitcoin Native (SegWit)", chain: "BITCOIN", curr: "BTC", contract: null, dec: 8, minDep: 1e-4, conf: 2, depStatus: "OPEN", wtdStatus: "OPEN", fee: 2e-4, minWtd: 5e-4, memo: 0, txUrl: "https://mempool.space/tx/{txHash}", addrUrl: "https://mempool.space/address/{address}", rpc: "https://bitcoin-mainnet.silent-node.internal:8332" },
        { assetId: "ast_btc", netId: "btc-lightning", name: "Lightning Network (Instant)", chain: "BITCOIN", curr: "BTC", contract: null, dec: 8, minDep: 5e-5, conf: 1, depStatus: "OPEN", wtdStatus: "OPEN", fee: 1e-5, minWtd: 1e-4, memo: 1, txUrl: "https://1ml.com/tx/{txHash}", addrUrl: "https://1ml.com", rpc: null },
        { assetId: "ast_eth", netId: "eth-mainnet", name: "Ethereum Mainnet (ERC-20)", chain: "EVM", curr: "ETH", contract: null, dec: 18, minDep: 5e-3, conf: 12, depStatus: "OPEN", wtdStatus: "OPEN", fee: 15e-4, minWtd: 0.01, memo: 0, txUrl: "https://etherscan.io/tx/{txHash}", addrUrl: "https://etherscan.io/address/{address}", rpc: "https://eth-mainnet.alchemyapi.io/v2/demo" },
        { assetId: "ast_eth", netId: "eth-arbitrum", name: "Arbitrum One (L2 Low Cost)", chain: "EVM", curr: "ETH", contract: null, dec: 18, minDep: 1e-3, conf: 20, depStatus: "OPEN", wtdStatus: "OPEN", fee: 3e-4, minWtd: 5e-3, memo: 0, txUrl: "https://arbiscan.io/tx/{txHash}", addrUrl: "https://arbiscan.io/address/{address}", rpc: "https://arb1.arbitrum.io/rpc" },
        { assetId: "ast_usdt", netId: "usdt-trc20", name: "TRON (TRC-20)", chain: "TRON", curr: "TRX", contract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", dec: 6, minDep: 1, conf: 19, depStatus: "OPEN", wtdStatus: "OPEN", fee: 1.5, minWtd: 10, memo: 0, txUrl: "https://tronscan.org/#/transaction/{txHash}", addrUrl: "https://tronscan.org/#/address/{address}", rpc: "https://api.trongrid.io" },
        { assetId: "ast_usdt", netId: "usdt-erc20", name: "Ethereum (ERC-20)", chain: "EVM", curr: "ETH", contract: "0xdac17f958d2ee523a2206206994597c13d831ec7", dec: 6, minDep: 10, conf: 12, depStatus: "OPEN", wtdStatus: "OPEN", fee: 4.5, minWtd: 25, memo: 0, txUrl: "https://etherscan.io/tx/{txHash}", addrUrl: "https://etherscan.io/address/{address}", rpc: "https://eth-mainnet.alchemyapi.io/v2/demo" },
        { assetId: "ast_usdt", netId: "usdt-arbitrum", name: "Arbitrum One (ERC-20 L2)", chain: "EVM", curr: "ETH", contract: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", dec: 6, minDep: 1, conf: 20, depStatus: "OPEN", wtdStatus: "OPEN", fee: 0.8, minWtd: 5, memo: 0, txUrl: "https://arbiscan.io/tx/{txHash}", addrUrl: "https://arbiscan.io/address/{address}", rpc: "https://arb1.arbitrum.io/rpc" },
        { assetId: "ast_usdt", netId: "usdt-solana", name: "Solana (SPL)", chain: "SOLANA", curr: "SOL", contract: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", dec: 6, minDep: 1, conf: 32, depStatus: "OPEN", wtdStatus: "OPEN", fee: 1, minWtd: 5, memo: 0, txUrl: "https://solscan.io/tx/{txHash}", addrUrl: "https://solscan.io/account/{address}", rpc: "https://api.mainnet-beta.solana.com" },
        { assetId: "ast_sol", netId: "solana-mainnet", name: "Solana Mainnet", chain: "SOLANA", curr: "SOL", contract: null, dec: 9, minDep: 0.05, conf: 32, depStatus: "OPEN", wtdStatus: "OPEN", fee: 5e-3, minWtd: 0.1, memo: 0, txUrl: "https://solscan.io/tx/{txHash}", addrUrl: "https://solscan.io/account/{address}", rpc: "https://api.mainnet-beta.solana.com" },
        { assetId: "ast_dna", netId: "dna-erc20", name: "Ethereum (ERC-20)", chain: "EVM", curr: "ETH", contract: "0x8894dB58F6961c0Fe908fF878D32dF88d752B3C0", dec: 2, minDep: 10, conf: 12, depStatus: "OPEN", wtdStatus: "OPEN", fee: 25, minWtd: 50, memo: 0, txUrl: "https://etherscan.io/tx/{txHash}", addrUrl: "https://etherscan.io/address/{address}", rpc: "https://eth-mainnet.alchemyapi.io/v2/demo" },
        { assetId: "ast_aurora", netId: "aurora-erc20", name: "Ethereum (ERC-20)", chain: "EVM", curr: "ETH", contract: "0xaaaa111122223333444455556666777788889999", dec: 3, minDep: 1, conf: 12, depStatus: "OPEN", wtdStatus: "CLOSED", fee: 0.5, minWtd: 5, memo: 0, txUrl: "https://etherscan.io/tx/{txHash}", addrUrl: "https://etherscan.io/address/{address}", rpc: null },
        { assetId: "ast_mock", netId: "mock-erc20", name: "Ethereum Sepolia (ERC-20)", chain: "EVM", curr: "ETH", contract: "0xmock99887766554433221100aabbccddeeff0011", dec: 2, minDep: 5, conf: 6, depStatus: "OPEN", wtdStatus: "CLOSED", fee: 2, minWtd: 10, memo: 0, txUrl: "https://sepolia.etherscan.io/tx/{txHash}", addrUrl: "https://sepolia.etherscan.io/address/{address}", rpc: null }
      ];
      for (const n of networksSeed) {
        await dbMgr.execute(
          `INSERT INTO asset_networks (
            id, asset_id, network_id, network_name, chain_type, native_currency, contract_address,
            decimals, min_deposit, deposit_confirmations, deposit_status, withdrawal_status,
            withdrawal_fee, min_withdrawal, is_memo_required, explorer_tx_url, explorer_address_url,
            rpc_endpoint, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (asset_id, network_id) DO NOTHING`,
          [
            `net_${n.assetId}_${n.netId}`,
            n.assetId,
            n.netId,
            n.name,
            n.chain,
            n.curr,
            n.contract,
            n.dec,
            n.minDep,
            n.conf,
            n.depStatus,
            n.wtdStatus,
            n.fee,
            n.minWtd,
            n.memo,
            n.txUrl,
            n.addrUrl,
            n.rpc,
            now,
            now
          ]
        );
      }
    }
  });
}

// src/server/auth/authService.ts
import crypto3 from "node:crypto";
import jwt from "jsonwebtoken";

// src/server/auth/totpService.ts
import crypto2 from "node:crypto";
var BASE32_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
var TotpService = class {
  /**
   * Generates a secure random Base32 secret for 2FA TOTP setup.
   */
  static generateSecret(length = 20) {
    const randomBytes = crypto2.randomBytes(length);
    let secret = "";
    for (let i = 0; i < randomBytes.length; i++) {
      secret += BASE32_CHARS[randomBytes[i] % 32];
    }
    return secret;
  }
  /**
   * Decodes a Base32 string into a Buffer.
   */
  static base32Decode(base32Str) {
    const cleanStr = base32Str.toUpperCase().replace(/[^A-Z2-7]/g, "");
    let bits = 0;
    let value = 0;
    const output = [];
    for (let i = 0; i < cleanStr.length; i++) {
      const idx = BASE32_CHARS.indexOf(cleanStr[i]);
      if (idx === -1) continue;
      value = value << 5 | idx;
      bits += 5;
      if (bits >= 8) {
        output.push(value >>> bits - 8 & 255);
        bits -= 8;
      }
    }
    return Buffer.from(output);
  }
  /**
   * Generates standard 6-digit TOTP code for a given timestamp and secret.
   * Time step: 30 seconds (RFC 6238)
   */
  static generateCode(secret, timestampMs = Date.now()) {
    const timeStep = Math.floor(timestampMs / 1e3 / 30);
    const timeBuffer = Buffer.alloc(8);
    timeBuffer.writeBigInt64BE(BigInt(timeStep));
    const key = this.base32Decode(secret);
    const hmac = crypto2.createHmac("sha1", key);
    hmac.update(timeBuffer);
    const hash = hmac.digest();
    const offset = hash[hash.length - 1] & 15;
    const binary = (hash[offset] & 127) << 24 | (hash[offset + 1] & 255) << 16 | (hash[offset + 2] & 255) << 8 | hash[offset + 3] & 255;
    const otp = binary % 1e6;
    return otp.toString().padStart(6, "0");
  }
  /**
   * Verifies a 6-digit TOTP code against a secret.
   * Supports window tolerance of +- 1 step (prev step, current step, next step)
   * to accommodate slight device clock drift.
   */
  static verifyCode(token, secret, windowTolerance = 1) {
    if (!token || token.length !== 6 || !secret) {
      return false;
    }
    const now = Date.now();
    for (let i = -windowTolerance; i <= windowTolerance; i++) {
      const checkTime = now + i * 30 * 1e3;
      const expected = this.generateCode(secret, checkTime);
      if (crypto2.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
        return true;
      }
    }
    return false;
  }
  /**
   * Generates otpauth:// URI for QR codes and authenticator apps (Google Authenticator, Authy).
   */
  static getOtpauthUri(secret, email, issuer = "SilentSmile Exchange") {
    const encodedIssuer = encodeURIComponent(issuer);
    const encodedAccount = encodeURIComponent(email);
    return `otpauth://totp/${encodedIssuer}:${encodedAccount}?secret=${secret}&issuer=${encodedIssuer}&algorithm=SHA1&digits=6&period=30`;
  }
};

// src/server/auth/authService.ts
var JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "silentsmile-access-secret-production-key-9988";
var ACCESS_TOKEN_TTL = 15 * 60;
var REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var AuthService = class _AuthService {
  static {
    this.failedAttempts = /* @__PURE__ */ new Map();
  }
  constructor(dbMgr) {
    this.dbMgr = dbMgr;
  }
  static hashPassword(password) {
    const salt = crypto3.randomBytes(16).toString("hex");
    const hash = crypto3.pbkdf2Sync(password, salt, 1e5, 64, "sha512").toString("hex");
    return `${salt}:${hash}`;
  }
  static verifyPassword(password, storedHash) {
    const parts = storedHash.split(":");
    if (parts.length !== 2) return false;
    const [salt, originalHash] = parts;
    const testHash = crypto3.pbkdf2Sync(password, salt, 1e5, 64, "sha512").toString("hex");
    return crypto3.timingSafeEqual(Buffer.from(testHash, "hex"), Buffer.from(originalHash, "hex"));
  }
  static checkLockout(identifier) {
    const now = Date.now();
    const info = _AuthService.failedAttempts.get(identifier);
    if (info && info.lockedUntil > now) {
      const waitMinutes = Math.ceil((info.lockedUntil - now) / 6e4);
      throw new Error(`Too many failed attempts. Account temporarily locked. Try again in ${waitMinutes} minutes.`);
    }
  }
  static recordFailedAttempt(identifier) {
    const now = Date.now();
    const info = _AuthService.failedAttempts.get(identifier) || { attempts: 0, lockedUntil: 0 };
    info.attempts += 1;
    if (info.attempts >= 5) {
      info.lockedUntil = now + 15 * 60 * 1e3;
    }
    _AuthService.failedAttempts.set(identifier, info);
  }
  static clearFailedAttempts(identifier) {
    _AuthService.failedAttempts.delete(identifier);
  }
  // --- Registration ---
  async register(email, password, role = "trader") {
    const normalizedEmail = email.toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      throw new Error("Invalid email address format");
    }
    if (!password || password.length < 8) {
      throw new Error("Password must be at least 8 characters long");
    }
    const existing = await this.dbMgr.queryOne("SELECT id FROM users WHERE email = ?", [
      normalizedEmail
    ]);
    if (existing) {
      throw new Error("An account with this email already exists");
    }
    const userId = `usr_${crypto3.randomBytes(8).toString("hex")}`;
    const passwordHash = _AuthService.hashPassword(password);
    const now = Date.now();
    const dailyLimit = 5e7;
    await this.dbMgr.runInTransaction(async () => {
      await this.dbMgr.execute(
        `INSERT INTO users (id, email, password_hash, role, status, kyc_level, totp_secret, totp_enabled, daily_withdraw_limit_idr, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 0, NULL, 0, ?, ?, ?)`,
        [userId, normalizedEmail, passwordHash, role, dailyLimit, now, now]
      );
      const assets = ["IDR", "BTC", "ETH", "SOL", "DNA", "USDT"];
      for (const asset of assets) {
        await this.dbMgr.execute(
          `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
           VALUES (?, ?, ?, 'AVAILABLE', 0, ?)
           ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
          [`acc_${userId}_${asset}_AVAILABLE`, userId, asset, now]
        );
        await this.dbMgr.execute(
          `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
           VALUES (?, ?, ?, 'LOCKED_ORDER', 0, ?)
           ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
          [`acc_${userId}_${asset}_LOCKED_ORDER`, userId, asset, now]
        );
        await this.dbMgr.execute(
          `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
           VALUES (?, ?, ?, 'LOCKED_WITHDRAW', 0, ?)
           ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
          [`acc_${userId}_${asset}_LOCKED_WITHDRAW`, userId, asset, now]
        );
      }
    });
    const user = await this.getUserById(userId);
    if (!user) throw new Error("User creation failed");
    return user;
  }
  // --- Login with Brute-Force Protection & 2FA ---
  async login(email, password, ipAddress, userAgent, totpCode) {
    const normalizedEmail = email.toLowerCase().trim();
    const lockoutKey = `${normalizedEmail}_${ipAddress}`;
    _AuthService.checkLockout(lockoutKey);
    const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE email = ?", [
      normalizedEmail
    ]);
    if (!user) {
      _AuthService.recordFailedAttempt(lockoutKey);
      throw new Error("Invalid email or password");
    }
    if (user.status === "frozen") {
      throw new Error("Account is frozen due to compliance or security hold. Contact support.");
    }
    if (user.status === "suspended") {
      throw new Error("Account has been suspended.");
    }
    const isValidPassword = _AuthService.verifyPassword(password, user.password_hash);
    if (!isValidPassword) {
      _AuthService.recordFailedAttempt(lockoutKey);
      throw new Error("Invalid email or password");
    }
    if (user.totp_enabled === 1) {
      if (!totpCode) {
        const tempToken = jwt.sign(
          { userId: user.id, email: user.email, stage: "2FA_PENDING" },
          JWT_ACCESS_SECRET,
          { expiresIn: "5m" }
        );
        return { requires2FA: true, tempToken };
      }
      if (!user.totp_secret || !TotpService.verifyCode(totpCode, user.totp_secret)) {
        _AuthService.recordFailedAttempt(lockoutKey);
        throw new Error("Invalid 2FA authentication code");
      }
    }
    _AuthService.clearFailedAttempts(lockoutKey);
    return this.createSessionAndTokens(user, ipAddress, userAgent);
  }
  // --- Complete 2FA Login ---
  async complete2FALogin(tempToken, totpCode, ipAddress, userAgent) {
    let payload;
    try {
      payload = jwt.verify(tempToken, JWT_ACCESS_SECRET);
    } catch {
      throw new Error("2FA session expired. Please log in again.");
    }
    if (payload.stage !== "2FA_PENDING" || !payload.userId) {
      throw new Error("Invalid 2FA authentication token.");
    }
    const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE id = ?", [
      payload.userId
    ]);
    if (!user || !user.totp_secret || user.totp_enabled !== 1) {
      throw new Error("2FA is not properly configured for this user.");
    }
    if (!TotpService.verifyCode(totpCode, user.totp_secret)) {
      throw new Error("Invalid 2FA authentication code");
    }
    return this.createSessionAndTokens(user, ipAddress, userAgent);
  }
  async createSessionAndTokens(user, ipAddress, userAgent) {
    const sessionId = `ses_${crypto3.randomBytes(12).toString("hex")}`;
    const rawRefreshToken = crypto3.randomBytes(32).toString("hex");
    const refreshTokenHash = crypto3.createHash("sha256").update(rawRefreshToken).digest("hex");
    const now = Date.now();
    const expiresAt = now + REFRESH_TOKEN_TTL_MS;
    let deviceName = "Desktop Browser";
    if (/mobile/i.test(userAgent)) deviceName = "Mobile Device";
    if (/iphone|ipad/i.test(userAgent)) deviceName = "iOS Device";
    if (/android/i.test(userAgent)) deviceName = "Android Device";
    await this.dbMgr.execute(
      `INSERT INTO user_sessions (id, user_id, refresh_token_hash, ip_address, user_agent, device_name, is_revoked, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [sessionId, user.id, refreshTokenHash, ipAddress, userAgent, deviceName, expiresAt, now]
    );
    const tokenPayload = {
      userId: user.id,
      email: user.email,
      role: user.role,
      kycLevel: user.kyc_level,
      sessionId
    };
    const accessToken = jwt.sign(tokenPayload, JWT_ACCESS_SECRET, { expiresIn: ACCESS_TOKEN_TTL });
    const refreshToken = `${sessionId}:${rawRefreshToken}`;
    const { password_hash, totp_secret, ...safeUser } = user;
    const session = await this.dbMgr.queryOne(
      "SELECT * FROM user_sessions WHERE id = ?",
      [sessionId]
    );
    return {
      requires2FA: false,
      accessToken,
      refreshToken,
      user: safeUser,
      session: session || void 0
    };
  }
  // --- Refresh Token Rotation (atomic FOR UPDATE lock + persistent reuse revocation) ---
  async refreshTokens(refreshTokenStr, ipAddress, userAgent) {
    const parts = refreshTokenStr.split(":");
    if (parts.length !== 2) {
      throw new Error("Invalid refresh token format");
    }
    const [sessionId, rawRefreshToken] = parts;
    const hash = crypto3.createHash("sha256").update(rawRefreshToken).digest("hex");
    let tokenReuseDetected = false;
    const rotated = await this.dbMgr.runInTransaction(async () => {
      const session = await this.dbMgr.queryOne(
        "SELECT * FROM user_sessions WHERE id = ? FOR UPDATE",
        [sessionId]
      );
      if (!session) {
        throw new Error("Session not found");
      }
      if (session.is_revoked === 1) {
        throw new Error("Session has been revoked");
      }
      if (session.expires_at < Date.now()) {
        throw new Error("Session expired. Please log in again.");
      }
      if (session.refresh_token_hash !== hash) {
        await this.dbMgr.execute("UPDATE user_sessions SET is_revoked = 1 WHERE id = ?", [
          sessionId
        ]);
        tokenReuseDetected = true;
        return null;
      }
      const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE id = ?", [
        session.user_id
      ]);
      if (!user || user.status !== "active") {
        throw new Error("User account is not active");
      }
      const newRawRefreshToken = crypto3.randomBytes(32).toString("hex");
      const newHash = crypto3.createHash("sha256").update(newRawRefreshToken).digest("hex");
      const now = Date.now();
      const newExpiresAt = now + REFRESH_TOKEN_TTL_MS;
      await this.dbMgr.execute(
        `UPDATE user_sessions
         SET refresh_token_hash = ?, ip_address = ?, user_agent = ?, expires_at = ?
         WHERE id = ?`,
        [newHash, ipAddress, userAgent, newExpiresAt, sessionId]
      );
      const tokenPayload = {
        userId: user.id,
        email: user.email,
        role: user.role,
        kycLevel: user.kyc_level,
        sessionId
      };
      const newAccessToken = jwt.sign(tokenPayload, JWT_ACCESS_SECRET, {
        expiresIn: ACCESS_TOKEN_TTL
      });
      const newRefreshToken = `${sessionId}:${newRawRefreshToken}`;
      return {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken
      };
    });
    if (tokenReuseDetected || !rotated) {
      throw new Error("Token reuse detected. Session revoked for security.");
    }
    return rotated;
  }
  // --- Session Management ---
  async listSessions(userId) {
    return this.dbMgr.query(
      "SELECT id, user_id, ip_address, user_agent, device_name, is_revoked, expires_at, created_at FROM user_sessions WHERE user_id = ? ORDER BY created_at DESC",
      [userId]
    );
  }
  async revokeSession(userId, sessionId) {
    await this.dbMgr.execute(
      "UPDATE user_sessions SET is_revoked = 1 WHERE id = ? AND user_id = ?",
      [sessionId, userId]
    );
  }
  async revokeAllOtherSessions(userId, currentSessionId) {
    await this.dbMgr.execute(
      "UPDATE user_sessions SET is_revoked = 1 WHERE user_id = ? AND id != ?",
      [userId, currentSessionId]
    );
  }
  // --- 2FA Management ---
  async setup2FA(userId) {
    const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE id = ?", [userId]);
    if (!user) throw new Error("User not found");
    const secret = TotpService.generateSecret();
    await this.dbMgr.execute("UPDATE users SET totp_secret = ? WHERE id = ?", [secret, userId]);
    const otpauthUri = TotpService.getOtpauthUri(secret, user.email);
    return { secret, otpauthUri };
  }
  async enable2FA(userId, code) {
    const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE id = ?", [userId]);
    if (!user || !user.totp_secret) {
      throw new Error("Please initiate 2FA setup first");
    }
    const isValid = TotpService.verifyCode(code, user.totp_secret);
    if (!isValid) {
      throw new Error("Invalid verification code");
    }
    await this.dbMgr.execute("UPDATE users SET totp_enabled = 1, updated_at = ? WHERE id = ?", [
      Date.now(),
      userId
    ]);
    return true;
  }
  async disable2FA(userId, code) {
    const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE id = ?", [userId]);
    if (!user || !user.totp_secret || user.totp_enabled === 0) {
      throw new Error("2FA is not enabled");
    }
    const isValid = TotpService.verifyCode(code, user.totp_secret);
    if (!isValid) {
      throw new Error("Invalid 2FA authentication code");
    }
    await this.dbMgr.execute(
      "UPDATE users SET totp_enabled = 0, totp_secret = NULL, updated_at = ? WHERE id = ?",
      [Date.now(), userId]
    );
    return true;
  }
  async getUserById(userId) {
    const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE id = ?", [userId]);
    if (!user) return null;
    const { password_hash, totp_secret, ...safeUser } = user;
    return safeUser;
  }
  async verifyAccessToken(token) {
    try {
      const decoded = jwt.verify(token, JWT_ACCESS_SECRET);
      const session = await this.dbMgr.queryOne(
        "SELECT is_revoked, expires_at FROM user_sessions WHERE id = ?",
        [decoded.sessionId]
      );
      if (!session || session.is_revoked === 1 || session.expires_at < Date.now()) {
        throw new Error("Session is invalid or has been revoked");
      }
      return decoded;
    } catch (err) {
      throw new Error(`Authentication token invalid: ${err.message}`);
    }
  }
};

// src/server/ledger/ledgerService.ts
import crypto4 from "node:crypto";

// src/server/ledger/integerMath.ts
function formatFromIntegerUnits(units, decimals) {
  const num = typeof units === "bigint" ? Number(units) : units;
  const isNegative = num < 0;
  const absNum = Math.abs(num);
  if (decimals === 0) {
    return `${isNegative ? "-" : ""}${absNum.toString()}`;
  }
  const divisor = Math.pow(10, decimals);
  const whole = Math.floor(absNum / divisor);
  const frac = (absNum % divisor).toString().padStart(decimals, "0");
  return `${isNegative ? "-" : ""}${whole}.${frac}`;
}
function calculateBpsFee(amount, feeBps) {
  if (amount < 0 || feeBps < 0) {
    throw new Error(`Amount and fee bps must be non-negative: amount=${amount}, bps=${feeBps}`);
  }
  if (feeBps === 0 || amount === 0) {
    return { netAmount: amount, feeAmount: 0 };
  }
  const feeAmount = Math.floor(amount * feeBps / 1e4);
  const netAmount = amount - feeAmount;
  return { netAmount, feeAmount };
}
function computeTradeTotal(price, amount, baseDecimals) {
  if (price < 0 || amount < 0) {
    throw new Error("Price and amount must be non-negative");
  }
  const scale = Math.pow(10, baseDecimals);
  const bigPrice = BigInt(price);
  const bigAmount = BigInt(amount);
  const bigScale = BigInt(scale);
  const bigTotal = bigPrice * bigAmount / bigScale;
  return Number(bigTotal);
}

// src/server/ledger/ledgerService.ts
var LedgerService = class {
  constructor(dbMgr) {
    this.dbMgr = dbMgr;
  }
  /**
   * Helper to format account ID deterministically
   */
  getAccountId(userId, asset, accountType) {
    return `acc_${userId}_${asset}_${accountType}`;
  }
  /**
   * Retrieves or creates a ledger account record with 0 initial balance
   */
  async getOrCreateAccount(userId, asset, accountType) {
    const accountId = this.getAccountId(userId, asset, accountType);
    let account = await this.dbMgr.queryOne(
      "SELECT * FROM ledger_accounts WHERE user_id = ? AND asset = ? AND account_type = ?",
      [userId, asset, accountType]
    );
    if (!account) {
      const now = Date.now();
      await this.dbMgr.execute(
        `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
         VALUES (?, ?, ?, ?, 0, ?)
         ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
        [accountId, userId, asset, accountType, now]
      );
      account = await this.dbMgr.queryOne(
        "SELECT * FROM ledger_accounts WHERE user_id = ? AND asset = ? AND account_type = ?",
        [userId, asset, accountType]
      );
      if (!account) {
        throw new Error(`Failed to initialize account: ${accountId}`);
      }
    }
    return account;
  }
  /**
   * Get balance overview for a single user and asset
   */
  async getBalance(userId, asset) {
    const avail = (await this.getOrCreateAccount(userId, asset, "AVAILABLE")).balance;
    const lockedOrd = (await this.getOrCreateAccount(userId, asset, "LOCKED_ORDER")).balance;
    const lockedWtd = (await this.getOrCreateAccount(userId, asset, "LOCKED_WITHDRAW")).balance;
    return {
      asset,
      available: avail,
      lockedOrder: lockedOrd,
      lockedWithdraw: lockedWtd,
      total: avail + lockedOrd + lockedWtd
    };
  }
  /**
   * Get all asset balances for a user
   */
  async getAllBalances(userId) {
    const assets = ["IDR", "BTC", "ETH", "SOL", "DNA", "USDT", "MOCK"];
    const result = {};
    for (const a of assets) {
      result[a] = await this.getBalance(userId, a);
    }
    return result;
  }
  /**
   * Post a double-entry transaction.
   * Uses PostgreSQL ACID transaction with deterministic sorted `SELECT ... FOR UPDATE`
   * row locking and automatic deadlock retry to guarantee linearizable financial invariants.
   */
  async postTransaction(idempotencyKey, category, description, actorId, mutations) {
    if (mutations.length < 2) {
      throw new Error("Double-entry transaction requires at least 2 entries");
    }
    const existing = await this.dbMgr.queryOne(
      "SELECT * FROM ledger_transactions WHERE idempotency_key = ?",
      [idempotencyKey]
    );
    if (existing) {
      return existing;
    }
    for (const m of mutations) {
      if (m.amount <= 0 || !Number.isInteger(m.amount)) {
        throw new Error(`Invalid mutation amount: ${m.amount}. Must be positive integer.`);
      }
    }
    const assetNet = /* @__PURE__ */ new Map();
    for (const m of mutations) {
      const net = (m.entryType === "CREDIT" ? 1 : -1) * m.amount;
      assetNet.set(m.asset, (assetNet.get(m.asset) || 0) + net);
    }
    for (const [asset, net] of assetNet.entries()) {
      if (net !== 0) {
        throw new Error(
          `Unbalanced double-entry ledger transaction for asset ${asset}: net sum is ${net}, expected 0`
        );
      }
    }
    return this.dbMgr.runInTransaction(
      async () => {
        const txExisting = await this.dbMgr.queryOne(
          "SELECT * FROM ledger_transactions WHERE idempotency_key = ?",
          [idempotencyKey]
        );
        if (txExisting) {
          return txExisting;
        }
        const now = Date.now();
        const txId = `ltx_${crypto4.randomBytes(8).toString("hex")}`;
        await this.dbMgr.execute(
          `INSERT INTO ledger_transactions (id, idempotency_key, category, description, actor_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [txId, idempotencyKey, category, description, actorId, now]
        );
        const uniqueTargets = /* @__PURE__ */ new Map();
        for (const m of mutations) {
          const accountId = this.getAccountId(m.userId, m.asset, m.accountType);
          if (!uniqueTargets.has(accountId)) {
            uniqueTargets.set(accountId, {
              accountId,
              userId: m.userId,
              asset: m.asset,
              accountType: m.accountType
            });
          }
        }
        const sortedTargets = Array.from(uniqueTargets.values()).sort(
          (a, b) => a.accountId.localeCompare(b.accountId)
        );
        const accountBalances = /* @__PURE__ */ new Map();
        for (const target of sortedTargets) {
          await this.dbMgr.execute(
            `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
             VALUES (?, ?, ?, ?, 0, ?)
             ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
            [target.accountId, target.userId, target.asset, target.accountType, now]
          );
          const lockedRow = await this.dbMgr.queryOne(
            "SELECT * FROM ledger_accounts WHERE id = ? FOR UPDATE",
            [target.accountId]
          );
          if (!lockedRow) {
            throw new Error(`Failed to lock ledger account: ${target.accountId}`);
          }
          accountBalances.set(target.accountId, Number(lockedRow.balance));
        }
        for (const m of mutations) {
          const accountId = this.getAccountId(m.userId, m.asset, m.accountType);
          const before = accountBalances.get(accountId) ?? 0;
          const delta = m.entryType === "CREDIT" ? m.amount : -m.amount;
          const after = before + delta;
          if (after < 0 && !m.userId.startsWith("sys_")) {
            throw new Error(
              `Insufficient balance for account ${accountId}. Available: ${before}, required: ${m.amount}`
            );
          }
          accountBalances.set(accountId, after);
          const entryId = `len_${crypto4.randomBytes(8).toString("hex")}`;
          await this.dbMgr.execute(
            `INSERT INTO ledger_entries (id, transaction_id, account_id, asset, entry_type, amount, balance_before, balance_after, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [entryId, txId, accountId, m.asset, m.entryType, m.amount, before, after, now]
          );
          await this.dbMgr.execute("UPDATE ledger_accounts SET balance = ? WHERE id = ?", [
            after,
            accountId
          ]);
        }
        const createdTx = await this.dbMgr.queryOne(
          "SELECT * FROM ledger_transactions WHERE id = ?",
          [txId]
        );
        if (!createdTx) throw new Error("Transaction creation failed");
        return createdTx;
      },
      { maxRetries: 3 }
    );
  }
  /**
   * Deposit: external funding into user available balance.
   */
  async deposit(userId, asset, amount, idempotencyKey, description = "Deposit") {
    return this.postTransaction(idempotencyKey, "DEPOSIT", description, userId, [
      { userId: "sys_treasury", asset, accountType: "AVAILABLE", entryType: "DEBIT", amount },
      { userId, asset, accountType: "AVAILABLE", entryType: "CREDIT", amount }
    ]);
  }
  /**
   * Transfer: balanced double-entry movement between two accounts.
   */
  async transfer(fromUserId, toUserId, asset, amount, idempotencyKey, category = "TRANSFER", description = "Transfer") {
    return this.postTransaction(idempotencyKey, category, description, fromUserId, [
      { userId: fromUserId, asset, accountType: "AVAILABLE", entryType: "DEBIT", amount },
      { userId: toUserId, asset, accountType: "AVAILABLE", entryType: "CREDIT", amount }
    ]);
  }
  /**
   * Lock funds when an order is placed: AVAILABLE -> LOCKED_ORDER
   */
  async lockOrderFunds(userId, asset, amount, idempotencyKey, orderId) {
    return this.postTransaction(
      idempotencyKey,
      "ORDER_LOCK",
      `Locked funds for order ${orderId}`,
      userId,
      [
        { userId, asset, accountType: "AVAILABLE", entryType: "DEBIT", amount },
        { userId, asset, accountType: "LOCKED_ORDER", entryType: "CREDIT", amount }
      ]
    );
  }
  /**
   * Unlock funds when an order is cancelled or partially unfulfilled: LOCKED_ORDER -> AVAILABLE
   */
  async unlockOrderFunds(userId, asset, amount, idempotencyKey, reason = "Order Cancellation") {
    return this.postTransaction(idempotencyKey, "ORDER_UNLOCK", reason, userId, [
      { userId, asset, accountType: "LOCKED_ORDER", entryType: "DEBIT", amount },
      { userId, asset, accountType: "AVAILABLE", entryType: "CREDIT", amount }
    ]);
  }
  /**
   * Request withdrawal: AVAILABLE -> LOCKED_WITHDRAW
   */
  async lockWithdrawalFunds(userId, asset, amount, idempotencyKey, withdrawalId) {
    return this.postTransaction(
      idempotencyKey,
      "WITHDRAW_LOCK",
      `Reserved funds for withdrawal ${withdrawalId}`,
      userId,
      [
        { userId, asset, accountType: "AVAILABLE", entryType: "DEBIT", amount },
        { userId, asset, accountType: "LOCKED_WITHDRAW", entryType: "CREDIT", amount }
      ]
    );
  }
  /**
   * Finalize approved withdrawal: LOCKED_WITHDRAW -> sys_treasury & sys_fee_vault
   */
  async executeWithdrawal(userId, asset, totalAmount, feeAmount, idempotencyKey, withdrawalId) {
    const netPayout = totalAmount - feeAmount;
    if (netPayout < 0) {
      throw new Error("Fee cannot exceed withdrawal amount");
    }
    const mutations = [
      { userId, asset, accountType: "LOCKED_WITHDRAW", entryType: "DEBIT", amount: totalAmount },
      { userId: "sys_treasury", asset, accountType: "AVAILABLE", entryType: "CREDIT", amount: netPayout }
    ];
    if (feeAmount > 0) {
      mutations.push({
        userId: "sys_fee_vault",
        asset,
        accountType: "AVAILABLE",
        entryType: "CREDIT",
        amount: feeAmount
      });
    }
    return this.postTransaction(
      idempotencyKey,
      "WITHDRAW_EXECUTE",
      `Executed withdrawal ${withdrawalId}`,
      userId,
      mutations
    );
  }
  /**
   * Reject / Cancel withdrawal: LOCKED_WITHDRAW -> AVAILABLE
   */
  async rejectWithdrawalFunds(userId, asset, amount, idempotencyKey, withdrawalId) {
    return this.postTransaction(
      idempotencyKey,
      "WITHDRAW_REJECT",
      `Returned rejected withdrawal ${withdrawalId}`,
      userId,
      [
        { userId, asset, accountType: "LOCKED_WITHDRAW", entryType: "DEBIT", amount },
        { userId, asset, accountType: "AVAILABLE", entryType: "CREDIT", amount }
      ]
    );
  }
  /**
   * Settle trade execution between Buyer and Seller with Maker/Taker fees.
   */
  async settleTrade(params) {
    const {
      pairId,
      baseAsset,
      quoteAsset,
      price,
      amount,
      quoteTotal,
      buyerId,
      sellerId,
      buyerFeeBps,
      sellerFeeBps,
      makerOrderId,
      takerOrderId,
      idempotencyKey
    } = params;
    const { netAmount: buyerBaseReceived, feeAmount: buyerBaseFee } = calculateBpsFee(
      amount,
      buyerFeeBps
    );
    const { netAmount: sellerQuoteReceived, feeAmount: sellerQuoteFee } = calculateBpsFee(
      quoteTotal,
      sellerFeeBps
    );
    const baseMutations = [
      { userId: sellerId, asset: baseAsset, accountType: "LOCKED_ORDER", entryType: "DEBIT", amount },
      { userId: buyerId, asset: baseAsset, accountType: "AVAILABLE", entryType: "CREDIT", amount: buyerBaseReceived }
    ];
    if (buyerBaseFee > 0) {
      baseMutations.push({
        userId: "sys_fee_vault",
        asset: baseAsset,
        accountType: "AVAILABLE",
        entryType: "CREDIT",
        amount: buyerBaseFee
      });
    }
    const quoteMutations = [
      { userId: buyerId, asset: quoteAsset, accountType: "LOCKED_ORDER", entryType: "DEBIT", amount: quoteTotal },
      { userId: sellerId, asset: quoteAsset, accountType: "AVAILABLE", entryType: "CREDIT", amount: sellerQuoteReceived }
    ];
    if (sellerQuoteFee > 0) {
      quoteMutations.push({
        userId: "sys_fee_vault",
        asset: quoteAsset,
        accountType: "AVAILABLE",
        entryType: "CREDIT",
        amount: sellerQuoteFee
      });
    }
    const allMutations = [...baseMutations, ...quoteMutations];
    return this.postTransaction(
      idempotencyKey,
      "TRADE_SETTLEMENT",
      `Settled trade on ${pairId}: ${amount} @ ${price} (Maker: ${makerOrderId}, Taker: ${takerOrderId})`,
      "sys_matching_engine",
      allMutations
    );
  }
  /**
   * Complete Ledger Audit & Invariance Check
   */
  async verifyLedgerIntegrity() {
    const errors = [];
    const txCountRow = await this.dbMgr.queryOne(
      "SELECT COUNT(*) AS cnt FROM ledger_transactions"
    );
    const accCountRow = await this.dbMgr.queryOne(
      "SELECT COUNT(*) AS cnt FROM ledger_accounts"
    );
    const unbalanced = await this.dbMgr.query(
      `SELECT transaction_id, asset,
              SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE -amount END) AS net
       FROM ledger_entries
       GROUP BY transaction_id, asset
       HAVING SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE -amount END) != 0`
    );
    for (const row of unbalanced) {
      errors.push(
        `Transaction ${row.transaction_id} is unbalanced for ${row.asset}: net delta ${row.net}`
      );
    }
    const mismatchedAccounts = await this.dbMgr.query(
      `SELECT a.id, a.balance,
              COALESCE(SUM(CASE WHEN e.entry_type = 'CREDIT' THEN e.amount ELSE -e.amount END), 0) AS computed
       FROM ledger_accounts a
       LEFT JOIN ledger_entries e ON e.account_id = a.id
       GROUP BY a.id, a.balance
       HAVING a.balance != COALESCE(SUM(CASE WHEN e.entry_type = 'CREDIT' THEN e.amount ELSE -e.amount END), 0)`
    );
    for (const acc of mismatchedAccounts) {
      errors.push(
        `Account ${acc.id} balance mismatch: recorded ${acc.balance}, computed from entries ${acc.computed}`
      );
    }
    return {
      isValid: errors.length === 0,
      errors,
      transactionCount: Number(txCountRow?.cnt || 0),
      accountCount: Number(accCountRow?.cnt || 0)
    };
  }
};

// src/server/engine/matchingEngine.ts
import crypto5 from "node:crypto";

// src/server/engine/orderBook.ts
var OrderBook = class {
  constructor(pairId) {
    // Bids sorted descending by price (highest buy price first).
    // At same price, sorted ascending by timestamp (FIFO).
    this.bids = [];
    // Asks sorted ascending by price (lowest sell price first).
    // At same price, sorted ascending by timestamp (FIFO).
    this.asks = [];
    // Map of orderId -> BookOrder for O(1) lookups and cancellations
    this.orderMap = /* @__PURE__ */ new Map();
    this.pairId = pairId;
  }
  /**
   * Insert limit order into book maintaining price-time priority
   */
  addLimitOrder(order) {
    this.orderMap.set(order.id, order);
    if (order.side === "BUY") {
      let idx = 0;
      while (idx < this.bids.length && (this.bids[idx].price > order.price || this.bids[idx].price === order.price && this.bids[idx].timestamp <= order.timestamp)) {
        idx++;
      }
      this.bids.splice(idx, 0, order);
    } else {
      let idx = 0;
      while (idx < this.asks.length && (this.asks[idx].price < order.price || this.asks[idx].price === order.price && this.asks[idx].timestamp <= order.timestamp)) {
        idx++;
      }
      this.asks.splice(idx, 0, order);
    }
  }
  /**
   * Cancel and remove an order from book
   */
  cancelOrder(orderId) {
    const order = this.orderMap.get(orderId);
    if (!order) return null;
    this.orderMap.delete(orderId);
    if (order.side === "BUY") {
      const idx = this.bids.findIndex((o) => o.id === orderId);
      if (idx !== -1) this.bids.splice(idx, 1);
    } else {
      const idx = this.asks.findIndex((o) => o.id === orderId);
      if (idx !== -1) this.asks.splice(idx, 1);
    }
    return order;
  }
  /**
   * Get aggregated L2 depth up to a given limit
   */
  getDepth(levels = 20) {
    const aggregate = (orders) => {
      const priceMap = /* @__PURE__ */ new Map();
      for (const ord of orders) {
        const existing = priceMap.get(ord.price) || { amount: 0, count: 0 };
        existing.amount += ord.remainingAmount;
        existing.count += 1;
        priceMap.set(ord.price, existing);
      }
      const result = [];
      for (const [price, val] of priceMap.entries()) {
        result.push({ price, amount: val.amount, orderCount: val.count });
        if (result.length >= levels) break;
      }
      return result;
    };
    return {
      bids: aggregate(this.bids),
      asks: aggregate(this.asks),
      timestamp: Date.now()
    };
  }
  /**
   * Reset / clear book
   */
  clear() {
    this.bids = [];
    this.asks = [];
    this.orderMap.clear();
  }
};

// src/server/engine/matchingEngine.ts
var MatchingEngine = class {
  constructor(pairConfig, dbMgr, ledger) {
    this.commandQueue = [];
    this.isProcessingQueue = false;
    this.listeners = [];
    this.pairConfig = pairConfig;
    this.dbMgr = dbMgr;
    this.ledger = ledger;
    this.book = new OrderBook(pairConfig.id);
  }
  addListener(listener) {
    this.listeners.push(listener);
  }
  async emitEvent(eventType, payload, pendingBroadcasts) {
    const now = Date.now();
    const payloadStr = JSON.stringify(payload);
    const res = await this.dbMgr.execute(
      `INSERT INTO engine_events (pair_id, event_type, payload_json, timestamp)
       VALUES (?, ?, ?, ?)
       RETURNING seq_id`,
      [this.pairConfig.id, eventType, payloadStr, now]
    );
    const seqId = Number(res.rows[0]?.seq_id || 0);
    const event = {
      seqId,
      pairId: this.pairConfig.id,
      eventType,
      payload,
      timestamp: now
    };
    if (pendingBroadcasts) {
      pendingBroadcasts.push(event);
    } else {
      this.dispatchEvent(event);
    }
    return event;
  }
  dispatchEvent(event) {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        console.error("Error in engine listener:", err);
      }
    }
  }
  /**
   * Enqueues an operation to ensure single-threaded execution per pair
   */
  enqueue(operation) {
    return new Promise((resolve, reject) => {
      this.commandQueue.push(async () => {
        try {
          const res = await operation();
          resolve(res);
        } catch (err) {
          reject(err);
        }
      });
      this.processQueue();
    });
  }
  async processQueue() {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;
    while (this.commandQueue.length > 0) {
      const task = this.commandQueue.shift();
      if (task) {
        try {
          await task();
        } catch (err) {
          console.error(`Error processing queue task for ${this.pairConfig.id}:`, err);
        }
      }
    }
    this.isProcessingQueue = false;
  }
  /**
   * Replays active orders from PostgreSQL on startup or rollback recovery
   */
  async recover() {
    this.book.clear();
    const openOrders = await this.dbMgr.query(
      `SELECT * FROM orders WHERE pair_id = ? AND status IN ('NEW', 'PARTIALLY_FILLED') ORDER BY created_at ASC`,
      [this.pairConfig.id]
    );
    for (const o of openOrders) {
      this.book.addLimitOrder({
        id: o.id,
        userId: o.user_id,
        side: o.side,
        price: Number(o.price),
        amount: Number(o.amount),
        filledAmount: Number(o.filled_amount),
        remainingAmount: Number(o.remaining_amount),
        timestamp: Number(o.created_at)
      });
    }
  }
  /**
   * Submits a new limit or market order inside a PostgreSQL ACID transaction
   */
  async submitOrder(cmd) {
    return this.enqueue(async () => {
      if (this.pairConfig.tradingStatus === "HALTED") {
        throw new Error(`Trading for pair ${this.pairConfig.id} is currently halted`);
      }
      if (cmd.amount < this.pairConfig.minOrderSize) {
        throw new Error(`Order size below minimum allowed size of ${this.pairConfig.minOrderSize}`);
      }
      const orderId = cmd.orderId || `ord_${crypto5.randomBytes(8).toString("hex")}`;
      const now = Date.now();
      const pendingBroadcasts = [];
      try {
        const result = await this.dbMgr.runInTransaction(
          async () => {
            if (cmd.side === "BUY") {
              let lockAmount;
              if (cmd.orderType === "LIMIT") {
                if (cmd.price <= 0) throw new Error("Limit order price must be greater than zero");
                lockAmount = computeTradeTotal(cmd.price, cmd.amount, this.pairConfig.basePrecision);
              } else {
                if (this.book.asks.length === 0) {
                  throw new Error("Market order rejected: insufficient order book liquidity on ask side");
                }
                let requiredQuote = 0;
                let remainingToFill = cmd.amount;
                for (const ask of this.book.asks) {
                  const takeAmount = Math.min(remainingToFill, ask.remainingAmount);
                  requiredQuote += computeTradeTotal(ask.price, takeAmount, this.pairConfig.basePrecision);
                  remainingToFill -= takeAmount;
                  if (remainingToFill <= 0) break;
                }
                if (remainingToFill > 0) {
                  throw new Error("Market order rejected: insufficient depth to fill order");
                }
                lockAmount = Math.floor(requiredQuote * 1.05);
              }
              await this.ledger.lockOrderFunds(
                cmd.userId,
                this.pairConfig.quoteAsset,
                lockAmount,
                `lock_${orderId}`,
                orderId
              );
            } else {
              await this.ledger.lockOrderFunds(
                cmd.userId,
                this.pairConfig.baseAsset,
                cmd.amount,
                `lock_${orderId}`,
                orderId
              );
            }
            await this.dbMgr.execute(
              `INSERT INTO orders (id, client_order_id, user_id, pair_id, side, order_type, price, amount, filled_amount, remaining_amount, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'NEW', ?, ?)`,
              [
                orderId,
                cmd.clientOrderId || null,
                cmd.userId,
                this.pairConfig.id,
                cmd.side,
                cmd.orderType,
                cmd.price,
                cmd.amount,
                cmd.amount,
                now,
                now
              ]
            );
            await this.emitEvent(
              "ORDER_ACCEPTED",
              {
                orderId,
                userId: cmd.userId,
                side: cmd.side,
                orderType: cmd.orderType,
                price: cmd.price,
                amount: cmd.amount,
                timestamp: now
              },
              pendingBroadcasts
            );
            const fills = [];
            let remainingAmount = cmd.amount;
            if (cmd.side === "BUY") {
              while (remainingAmount > 0 && this.book.asks.length > 0) {
                const bestAsk = this.book.asks[0];
                if (cmd.orderType === "LIMIT" && bestAsk.price > cmd.price) {
                  break;
                }
                if (bestAsk.userId === cmd.userId) {
                  await this.internalCancelOrder(
                    bestAsk.id,
                    "SELF_TRADE_PREVENTION",
                    pendingBroadcasts
                  );
                  continue;
                }
                const fillAmount = Math.min(remainingAmount, bestAsk.remainingAmount);
                const matchPrice = bestAsk.price;
                const quoteTotal = computeTradeTotal(
                  matchPrice,
                  fillAmount,
                  this.pairConfig.basePrecision
                );
                const trade = await this.executeTradeMatch(
                  {
                    makerOrder: bestAsk,
                    takerOrderId: orderId,
                    takerUserId: cmd.userId,
                    takerSide: "BUY",
                    matchPrice,
                    matchAmount: fillAmount,
                    quoteTotal
                  },
                  pendingBroadcasts
                );
                fills.push(trade);
                remainingAmount -= fillAmount;
                bestAsk.remainingAmount -= fillAmount;
                bestAsk.filledAmount += fillAmount;
                if (bestAsk.remainingAmount === 0) {
                  this.book.cancelOrder(bestAsk.id);
                  await this.updateOrderStatus(bestAsk.id, "FILLED", bestAsk.filledAmount, 0);
                } else {
                  await this.updateOrderStatus(
                    bestAsk.id,
                    "PARTIALLY_FILLED",
                    bestAsk.filledAmount,
                    bestAsk.remainingAmount
                  );
                }
              }
            } else {
              while (remainingAmount > 0 && this.book.bids.length > 0) {
                const bestBid = this.book.bids[0];
                if (cmd.orderType === "LIMIT" && bestBid.price < cmd.price) {
                  break;
                }
                if (bestBid.userId === cmd.userId) {
                  await this.internalCancelOrder(
                    bestBid.id,
                    "SELF_TRADE_PREVENTION",
                    pendingBroadcasts
                  );
                  continue;
                }
                const fillAmount = Math.min(remainingAmount, bestBid.remainingAmount);
                const matchPrice = bestBid.price;
                const quoteTotal = computeTradeTotal(
                  matchPrice,
                  fillAmount,
                  this.pairConfig.basePrecision
                );
                const trade = await this.executeTradeMatch(
                  {
                    makerOrder: bestBid,
                    takerOrderId: orderId,
                    takerUserId: cmd.userId,
                    takerSide: "SELL",
                    matchPrice,
                    matchAmount: fillAmount,
                    quoteTotal
                  },
                  pendingBroadcasts
                );
                fills.push(trade);
                remainingAmount -= fillAmount;
                bestBid.remainingAmount -= fillAmount;
                bestBid.filledAmount += fillAmount;
                if (bestBid.remainingAmount === 0) {
                  this.book.cancelOrder(bestBid.id);
                  await this.updateOrderStatus(bestBid.id, "FILLED", bestBid.filledAmount, 0);
                } else {
                  await this.updateOrderStatus(
                    bestBid.id,
                    "PARTIALLY_FILLED",
                    bestBid.filledAmount,
                    bestBid.remainingAmount
                  );
                }
              }
            }
            const filledAmount = cmd.amount - remainingAmount;
            let finalStatus = "NEW";
            if (remainingAmount === 0) {
              finalStatus = "FILLED";
              await this.updateOrderStatus(orderId, "FILLED", filledAmount, 0);
            } else if (filledAmount > 0) {
              if (cmd.orderType === "LIMIT") {
                finalStatus = "PARTIALLY_FILLED";
                await this.updateOrderStatus(
                  orderId,
                  "PARTIALLY_FILLED",
                  filledAmount,
                  remainingAmount
                );
                this.book.addLimitOrder({
                  id: orderId,
                  userId: cmd.userId,
                  side: cmd.side,
                  price: cmd.price,
                  amount: cmd.amount,
                  filledAmount,
                  remainingAmount,
                  timestamp: now
                });
              } else {
                finalStatus = "CANCELLED";
                await this.updateOrderStatus(orderId, "CANCELLED", filledAmount, remainingAmount);
              }
            } else {
              if (cmd.orderType === "LIMIT") {
                finalStatus = "NEW";
                this.book.addLimitOrder({
                  id: orderId,
                  userId: cmd.userId,
                  side: cmd.side,
                  price: cmd.price,
                  amount: cmd.amount,
                  filledAmount: 0,
                  remainingAmount: cmd.amount,
                  timestamp: now
                });
              } else {
                finalStatus = "CANCELLED";
                await this.updateOrderStatus(orderId, "CANCELLED", 0, cmd.amount);
              }
            }
            return { orderId, fills, status: finalStatus };
          },
          { maxRetries: 0 }
        );
        for (const evt of pendingBroadcasts) {
          this.dispatchEvent(evt);
        }
        return result;
      } catch (err) {
        await this.recover().catch(() => {
        });
        throw err;
      }
    });
  }
  /**
   * Cancel an existing order atomically
   */
  async cancelOrder(orderId, userId) {
    return this.enqueue(async () => {
      const pendingBroadcasts = [];
      try {
        await this.dbMgr.runInTransaction(
          async () => {
            const order = await this.dbMgr.queryOne(
              "SELECT * FROM orders WHERE id = ? FOR UPDATE",
              [orderId]
            );
            if (!order) throw new Error("Order not found");
            if (order.user_id !== userId && userId !== "admin") {
              throw new Error("Unauthorized to cancel this order");
            }
            if (["FILLED", "CANCELLED", "REJECTED"].includes(order.status)) {
              throw new Error(`Order cannot be cancelled in status ${order.status}`);
            }
            await this.internalCancelOrder(orderId, "USER_REQUEST", pendingBroadcasts);
          },
          { maxRetries: 0 }
        );
        for (const evt of pendingBroadcasts) {
          this.dispatchEvent(evt);
        }
        return true;
      } catch (err) {
        await this.recover().catch(() => {
        });
        throw err;
      }
    });
  }
  async internalCancelOrder(orderId, reason, pendingBroadcasts) {
    const bookOrder = this.book.cancelOrder(orderId);
    const order = await this.dbMgr.queryOne("SELECT * FROM orders WHERE id = ? FOR UPDATE", [
      orderId
    ]);
    if (!order) return;
    const remaining = bookOrder ? bookOrder.remainingAmount : Number(order.remaining_amount);
    if (remaining > 0) {
      if (order.side === "BUY") {
        const unlockQuote = computeTradeTotal(
          Number(order.price),
          remaining,
          this.pairConfig.basePrecision
        );
        await this.ledger.unlockOrderFunds(
          order.user_id,
          this.pairConfig.quoteAsset,
          unlockQuote,
          `unlock_${orderId}_${Date.now()}`,
          reason
        );
      } else {
        await this.ledger.unlockOrderFunds(
          order.user_id,
          this.pairConfig.baseAsset,
          remaining,
          `unlock_${orderId}_${Date.now()}`,
          reason
        );
      }
    }
    await this.updateOrderStatus(orderId, "CANCELLED", Number(order.filled_amount), remaining);
    await this.emitEvent(
      "ORDER_CANCELLED",
      { orderId, reason, remainingAmount: remaining },
      pendingBroadcasts
    );
  }
  async executeTradeMatch(params, pendingBroadcasts) {
    const tradeId = `trd_${crypto5.randomBytes(8).toString("hex")}`;
    const now = Date.now();
    const isBuyerTaker = params.takerSide === "BUY";
    const buyerId = isBuyerTaker ? params.takerUserId : params.makerOrder.userId;
    const sellerId = isBuyerTaker ? params.makerOrder.userId : params.takerUserId;
    await this.ledger.settleTrade({
      pairId: this.pairConfig.id,
      baseAsset: this.pairConfig.baseAsset,
      quoteAsset: this.pairConfig.quoteAsset,
      price: params.matchPrice,
      amount: params.matchAmount,
      quoteTotal: params.quoteTotal,
      buyerId,
      sellerId,
      buyerIsTaker: isBuyerTaker,
      buyerFeeBps: isBuyerTaker ? this.pairConfig.takerFeeBps : this.pairConfig.makerFeeBps,
      sellerFeeBps: isBuyerTaker ? this.pairConfig.makerFeeBps : this.pairConfig.takerFeeBps,
      makerOrderId: params.makerOrder.id,
      takerOrderId: params.takerOrderId,
      idempotencyKey: `trade_settle_${tradeId}`
    });
    const makerFee = isBuyerTaker ? calculateBpsFee(params.quoteTotal, this.pairConfig.makerFeeBps).feeAmount : calculateBpsFee(params.matchAmount, this.pairConfig.makerFeeBps).feeAmount;
    const takerFee = isBuyerTaker ? calculateBpsFee(params.matchAmount, this.pairConfig.takerFeeBps).feeAmount : calculateBpsFee(params.quoteTotal, this.pairConfig.takerFeeBps).feeAmount;
    await this.dbMgr.execute(
      `INSERT INTO trades (id, pair_id, price, amount, total, side, maker_order_id, taker_order_id, maker_user_id, taker_user_id, maker_fee, taker_fee, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tradeId,
        this.pairConfig.id,
        params.matchPrice,
        params.matchAmount,
        params.quoteTotal,
        params.takerSide,
        params.makerOrder.id,
        params.takerOrderId,
        params.makerOrder.userId,
        params.takerUserId,
        makerFee,
        takerFee,
        now
      ]
    );
    const trade = {
      id: tradeId,
      pairId: this.pairConfig.id,
      price: params.matchPrice,
      amount: params.matchAmount,
      total: params.quoteTotal,
      side: params.takerSide,
      makerOrderId: params.makerOrder.id,
      takerOrderId: params.takerOrderId,
      makerUserId: params.makerOrder.userId,
      takerUserId: params.takerUserId,
      makerFee,
      takerFee,
      timestamp: now
    };
    await this.emitEvent("TRADE_EXECUTED", trade, pendingBroadcasts);
    return trade;
  }
  async updateOrderStatus(orderId, status, filled, remaining) {
    await this.dbMgr.execute(
      `UPDATE orders SET status = ?, filled_amount = ?, remaining_amount = ?, updated_at = ? WHERE id = ?`,
      [status, filled, remaining, Date.now(), orderId]
    );
  }
  getDepth(levels = 20) {
    return this.book.getDepth(levels);
  }
};

// src/server/engine/klineAggregator.ts
var KLINE_INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d"];
var INTERVAL_SECONDS = {
  "1m": 60,
  "5m": 5 * 60,
  "15m": 15 * 60,
  "1h": 60 * 60,
  "4h": 4 * 60 * 60,
  "1d": 24 * 60 * 60
};
var KlineAggregator = class _KlineAggregator {
  constructor() {
    // Map of `${pairId}:${interval}` -> Map<bucketSec, CandleBar>
    this.candles = /* @__PURE__ */ new Map();
    // Deduplication set for trade IDs so duplicate WS/replay events never double-count OHLCV
    this.processedTradeIds = /* @__PURE__ */ new Set();
  }
  static {
    this.MAX_TRACKED_TRADE_IDS = 5e4;
  }
  static isValidInterval(val) {
    return KLINE_INTERVALS.includes(val);
  }
  static getBucketSec(timestampMs, interval) {
    const stepSec = INTERVAL_SECONDS[interval];
    const tsSec = Math.floor(timestampMs / 1e3);
    return Math.floor(tsSec / stepSec) * stepSec;
  }
  static formatBar(bar, basePrecision, quotePrecision) {
    const openStr = formatFromIntegerUnits(bar.open, quotePrecision);
    const highStr = formatFromIntegerUnits(bar.high, quotePrecision);
    const lowStr = formatFromIntegerUnits(bar.low, quotePrecision);
    const closeStr = formatFromIntegerUnits(bar.close, quotePrecision);
    const volumeStr = formatFromIntegerUnits(bar.volumeAtomic, basePrecision);
    const quoteVolumeStr = formatFromIntegerUnits(bar.quoteVolumeAtomic, quotePrecision);
    return {
      time: bar.time,
      open: Number(openStr),
      high: Number(highStr),
      low: Number(lowStr),
      close: Number(closeStr),
      volume: Number(volumeStr),
      quoteVolume: Number(quoteVolumeStr),
      openStr,
      highStr,
      lowStr,
      closeStr,
      volumeStr,
      quoteVolumeStr,
      count: bar.count
    };
  }
  /**
   * Pure aggregation over a sorted/unsorted list of executed trade rows using integer/BigInt math.
   * Used for deterministic historical pagination directly from SQLite trades.
   */
  static aggregateTradeRows(trades, interval, basePrecision, quotePrecision) {
    if (!trades || trades.length === 0) return [];
    const buckets = /* @__PURE__ */ new Map();
    const seen = /* @__PURE__ */ new Set();
    const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp);
    for (const t of sorted) {
      if (t.id) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
      }
      const priceInt = Math.trunc(Number(t.price));
      const amountInt = Math.trunc(Number(t.amount));
      const totalInt = Math.trunc(Number(t.total));
      if (!Number.isFinite(priceInt) || priceInt <= 0 || amountInt < 0) continue;
      const bucketSec = _KlineAggregator.getBucketSec(t.timestamp, interval);
      const existing = buckets.get(bucketSec);
      if (!existing) {
        const volBig = BigInt(amountInt);
        const quoteVolBig = BigInt(Math.max(0, totalInt));
        buckets.set(bucketSec, {
          time: bucketSec,
          open: priceInt,
          high: priceInt,
          low: priceInt,
          close: priceInt,
          volume: Number(volBig),
          quoteVolume: Number(quoteVolBig),
          volumeAtomic: volBig,
          quoteVolumeAtomic: quoteVolBig,
          count: 1
        });
      } else {
        if (priceInt > existing.high) existing.high = priceInt;
        if (priceInt < existing.low) existing.low = priceInt;
        existing.close = priceInt;
        existing.volumeAtomic += BigInt(amountInt);
        existing.quoteVolumeAtomic += BigInt(Math.max(0, totalInt));
        existing.volume = Number(existing.volumeAtomic);
        existing.quoteVolume = Number(existing.quoteVolumeAtomic);
        existing.count += 1;
      }
    }
    return Array.from(buckets.values()).sort((a, b) => a.time - b.time).map((bar) => _KlineAggregator.formatBar(bar, basePrecision, quotePrecision));
  }
  /**
   * Records a genuine executed trade across all supported intervals using integer & BigInt arithmetic.
   * Returns updated CandleBar per interval, or null if tradeId was already processed (duplicate protection).
   */
  recordTrade(pairId, price, amount, total, timestampMs = Date.now(), tradeId) {
    if (tradeId) {
      const dedupeKey = `${pairId}:${tradeId}`;
      if (this.processedTradeIds.has(dedupeKey)) {
        return null;
      }
      if (this.processedTradeIds.size >= _KlineAggregator.MAX_TRACKED_TRADE_IDS) {
        const firstKey = this.processedTradeIds.values().next().value;
        if (firstKey) this.processedTradeIds.delete(firstKey);
      }
      this.processedTradeIds.add(dedupeKey);
    }
    const priceInt = Math.trunc(Number(price));
    const amountBig = BigInt(Math.max(0, Math.trunc(Number(amount))));
    const totalBig = BigInt(Math.max(0, Math.trunc(Number(total))));
    const updated = {};
    for (const interval of KLINE_INTERVALS) {
      const bucketSec = _KlineAggregator.getBucketSec(timestampMs, interval);
      const key = `${pairId}:${interval}`;
      let pairMap = this.candles.get(key);
      if (!pairMap) {
        pairMap = /* @__PURE__ */ new Map();
        this.candles.set(key, pairMap);
      }
      let existing = pairMap.get(bucketSec);
      if (!existing) {
        existing = {
          time: bucketSec,
          open: priceInt,
          high: priceInt,
          low: priceInt,
          close: priceInt,
          volume: Number(amountBig),
          quoteVolume: Number(totalBig),
          volumeAtomic: amountBig,
          quoteVolumeAtomic: totalBig,
          count: 1
        };
        pairMap.set(bucketSec, existing);
      } else {
        if (priceInt > existing.high) existing.high = priceInt;
        if (priceInt < existing.low) existing.low = priceInt;
        existing.close = priceInt;
        existing.volumeAtomic += amountBig;
        existing.quoteVolumeAtomic += totalBig;
        existing.volume = Number(existing.volumeAtomic);
        existing.quoteVolume = Number(existing.quoteVolumeAtomic);
        existing.count += 1;
      }
      updated[interval] = { ...existing };
    }
    return updated;
  }
  getCandles(pairId, interval = "1m", limit = 300) {
    const key = `${pairId}:${interval}`;
    const pairMap = this.candles.get(key);
    if (!pairMap) return [];
    const sorted = Array.from(pairMap.values()).sort((a, b) => a.time - b.time);
    return sorted.slice(-Math.max(1, limit));
  }
  getCandlesRange(pairId, interval = "1m", options = {}) {
    const key = `${pairId}:${interval}`;
    const pairMap = this.candles.get(key);
    if (!pairMap) return [];
    let bars = Array.from(pairMap.values()).sort((a, b) => a.time - b.time);
    if (options.fromSec !== void 0 && Number.isFinite(options.fromSec)) {
      bars = bars.filter((b) => b.time >= options.fromSec);
    }
    if (options.toSec !== void 0 && Number.isFinite(options.toSec)) {
      bars = bars.filter((b) => b.time <= options.toSec);
    }
    const cap = options.countBack ?? options.limit ?? 300;
    if (cap > 0 && bars.length > cap) {
      bars = bars.slice(-cap);
    }
    return bars;
  }
  /**
   * Seed historical candles from database trades on boot (sorted chronologically).
   */
  seedFromTrades(trades) {
    const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp);
    for (const t of sorted) {
      this.recordTrade(t.pair_id, t.price, t.amount, t.total, t.timestamp, t.id);
    }
  }
};

// src/server/engine/engineManager.ts
var EngineManager = class _EngineManager {
  constructor(dbMgr, ledger) {
    this.engines = /* @__PURE__ */ new Map();
    this.pairConfigs = /* @__PURE__ */ new Map();
    this.broadcastHandler = null;
    this.dbMgr = dbMgr;
    this.ledger = ledger;
    this.klineAggregator = new KlineAggregator();
  }
  static {
    this.instance = null;
  }
  static getInstance(dbMgr, ledger) {
    if (!_EngineManager.instance) {
      if (!dbMgr || !ledger) {
        throw new Error("DatabaseManager and LedgerService required for first initialization");
      }
      _EngineManager.instance = new _EngineManager(dbMgr, ledger);
    }
    return _EngineManager.instance;
  }
  setBroadcastHandler(handler) {
    this.broadcastHandler = handler;
  }
  attachEngineListeners(engine, config) {
    engine.addListener((evt) => {
      if (evt.eventType === "TRADE_EXECUTED") {
        const trade = evt.payload;
        this.processTradeEvent(trade, config, engine);
      } else if (evt.eventType === "ORDER_ACCEPTED" || evt.eventType === "ORDER_CANCELLED") {
        if (this.broadcastHandler) {
          this.broadcastHandler(`depth:${evt.pairId}`, engine.getDepth(25));
        }
      }
    });
  }
  processTradeEvent(trade, config, engine) {
    const updatedBars = this.klineAggregator.recordTrade(
      trade.pairId,
      trade.price,
      trade.amount,
      trade.total,
      trade.timestamp,
      trade.id
    );
    let formattedByInterval = null;
    if (updatedBars) {
      const temp = {};
      for (const interval of KLINE_INTERVALS) {
        temp[interval] = KlineAggregator.formatBar(
          updatedBars[interval],
          config.basePrecision,
          config.quotePrecision
        );
      }
      formattedByInterval = temp;
    }
    if (this.broadcastHandler) {
      this.broadcastHandler(`trade:${trade.pairId}`, trade);
      if (engine) {
        this.broadcastHandler(`depth:${trade.pairId}`, engine.getDepth(25));
      }
      const handler = this.broadcastHandler;
      void this.getTicker(trade.pairId).then((ticker) => {
        handler(`ticker:${trade.pairId}`, ticker);
      }).catch(() => {
      });
      if (formattedByInterval) {
        for (const interval of KLINE_INTERVALS) {
          this.broadcastHandler(`kline:${trade.pairId}:${interval}`, {
            pairId: trade.pairId,
            interval,
            tradeId: trade.id,
            timestamp: trade.timestamp,
            basePrecision: config.basePrecision,
            quotePrecision: config.quotePrecision,
            candle: formattedByInterval[interval]
          });
        }
      }
    }
    return formattedByInterval;
  }
  async initialize() {
    const pairs = await this.dbMgr.query("SELECT * FROM market_pairs");
    for (const p of pairs) {
      const config = {
        id: p.id,
        baseAsset: p.base_asset,
        quoteAsset: p.quote_asset,
        basePrecision: Number(p.base_precision),
        quotePrecision: Number(p.quote_precision),
        minOrderSize: Number(p.min_order_size),
        makerFeeBps: Number(p.maker_fee_bps),
        takerFeeBps: Number(p.taker_fee_bps),
        isActive: Number(p.is_active),
        tradingStatus: p.trading_status || "OPEN"
      };
      const engine = new MatchingEngine(config, this.dbMgr, this.ledger);
      await engine.recover();
      this.attachEngineListeners(engine, config);
      this.engines.set(config.id, engine);
      this.pairConfigs.set(config.id, config);
    }
    const recentTrades = await this.dbMgr.query(
      "SELECT id, pair_id, price, amount, total, timestamp FROM trades ORDER BY timestamp ASC LIMIT 10000"
    );
    this.klineAggregator.seedFromTrades(recentTrades);
  }
  async ensurePairRegistered(pairInput) {
    const normalizedId = decodeURIComponent(pairInput.id || "").trim().replace(/^SILENTSMILE:/i, "").replace(/[-_]/g, "/").toUpperCase();
    const existingResolved = this.resolvePairId(normalizedId);
    if (existingResolved) {
      const existingCfg = this.pairConfigs.get(existingResolved);
      if (pairInput.isActive !== void 0 || pairInput.tradingStatus !== void 0) {
        const nextActive = pairInput.isActive !== void 0 ? pairInput.isActive ? 1 : 0 : existingCfg.isActive;
        const nextStatus = pairInput.tradingStatus === "HALTED" ? "HALTED" : pairInput.tradingStatus ? "OPEN" : existingCfg.tradingStatus;
        existingCfg.isActive = nextActive;
        existingCfg.tradingStatus = nextStatus;
        await this.dbMgr.execute(
          "UPDATE market_pairs SET is_active = ?, trading_status = ? WHERE id = ?",
          [nextActive, nextStatus, existingCfg.id]
        );
      }
      return existingCfg;
    }
    const parts = normalizedId.split("/");
    const baseAsset = (pairInput.baseAsset || parts[0] || normalizedId).toUpperCase();
    const quoteAsset = (pairInput.quoteAsset || parts[1] || "IDR").toUpperCase();
    const basePrecision = Number.isFinite(Number(pairInput.basePrecision)) ? Number(pairInput.basePrecision) : 4;
    const quotePrecision = Number.isFinite(Number(pairInput.quotePrecision)) ? Number(pairInput.quotePrecision) : 0;
    const minOrderSize = Math.max(1, Math.round(Number(pairInput.minOrderSize) || 1));
    const makerFeeBps = Number.isFinite(Number(pairInput.makerFeeBps)) ? Number(pairInput.makerFeeBps) : 10;
    const takerFeeBps = Number.isFinite(Number(pairInput.takerFeeBps)) ? Number(pairInput.takerFeeBps) : 15;
    const isActive = pairInput.isActive === false || pairInput.isActive === 0 ? 0 : 1;
    const tradingStatus = pairInput.tradingStatus === "HALTED" ? "HALTED" : "OPEN";
    await this.dbMgr.execute(
      `INSERT INTO market_pairs (id, base_asset, quote_asset, base_precision, quote_precision, min_order_size, maker_fee_bps, taker_fee_bps, is_active, trading_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [
        normalizedId,
        baseAsset,
        quoteAsset,
        basePrecision,
        quotePrecision,
        minOrderSize,
        makerFeeBps,
        takerFeeBps,
        isActive,
        tradingStatus
      ]
    );
    const config = {
      id: normalizedId,
      baseAsset,
      quoteAsset,
      basePrecision,
      quotePrecision,
      minOrderSize,
      makerFeeBps,
      takerFeeBps,
      isActive,
      tradingStatus
    };
    const engine = new MatchingEngine(config, this.dbMgr, this.ledger);
    await engine.recover();
    this.attachEngineListeners(engine, config);
    this.engines.set(config.id, engine);
    this.pairConfigs.set(config.id, config);
    return config;
  }
  async recordExecutedTrade(input) {
    const cfg = await this.ensurePairRegistered({
      id: input.pairId,
      ...input.pairMeta || {}
    });
    const tradeId = String(
      input.id || `trd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    );
    const existingRow = await this.dbMgr.queryOne(
      "SELECT id FROM trades WHERE id = ?",
      [tradeId]
    );
    if (existingRow) {
      return {
        recorded: false,
        tradeId,
        pairId: cfg.id,
        candlesByInterval: null
      };
    }
    const quoteScale = Math.pow(10, Math.max(0, cfg.quotePrecision));
    const baseScale = Math.pow(10, Math.max(0, cfg.basePrecision));
    const humanPrice = Number(input.price);
    const humanAmount = Number(input.amount);
    if (!Number.isFinite(humanPrice) || humanPrice <= 0 || !Number.isFinite(humanAmount) || humanAmount <= 0) {
      throw new Error(`Invalid trade price/amount for ${cfg.id}`);
    }
    const priceInt = Math.max(1, Math.round(humanPrice * quoteScale));
    const amountInt = Math.max(1, Math.round(humanAmount * baseScale));
    const humanTotal = input.total !== void 0 && Number.isFinite(Number(input.total)) ? Number(input.total) : humanPrice * humanAmount;
    const totalInt = Math.max(1, Math.round(humanTotal * quoteScale));
    const tsMs = Number.isFinite(Number(input.timestamp)) ? Math.floor(Number(input.timestamp)) : Date.now();
    const normSide = String(input.side || "buy").toLowerCase() === "sell" ? "SELL" : "BUY";
    const makerOrderId = String(input.makerOrderId || `ord_m_${tradeId}`);
    const takerOrderId = String(input.takerOrderId || `ord_t_${tradeId}`);
    const makerUserId = String(input.makerUserId || "usr_mm_01");
    const takerUserId = String(input.takerUserId || "usr_trader_01");
    const makerFee = Math.max(0, Math.round(Number(input.makerFee || 0) * quoteScale));
    const takerFee = Math.max(0, Math.round(Number(input.takerFee || 0) * quoteScale));
    await this.dbMgr.execute(
      `INSERT INTO trades (id, pair_id, price, amount, total, side, maker_order_id, taker_order_id, maker_user_id, taker_user_id, maker_fee, taker_fee, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [
        tradeId,
        cfg.id,
        priceInt,
        amountInt,
        totalInt,
        normSide,
        makerOrderId,
        takerOrderId,
        makerUserId,
        takerUserId,
        makerFee,
        takerFee,
        tsMs
      ]
    );
    const engineTrade = {
      id: tradeId,
      pairId: cfg.id,
      price: priceInt,
      amount: amountInt,
      total: totalInt,
      side: normSide,
      makerOrderId,
      takerOrderId,
      makerUserId,
      takerUserId,
      makerFee,
      takerFee,
      timestamp: tsMs
    };
    const candlesByInterval = this.processTradeEvent(engineTrade, cfg, this.engines.get(cfg.id));
    return {
      recorded: true,
      tradeId,
      pairId: cfg.id,
      candlesByInterval
    };
  }
  resolvePairId(rawSymbol) {
    const cleaned = decodeURIComponent(rawSymbol || "").trim().replace(/^SILENTSMILE:/i, "").toUpperCase();
    if (this.engines.has(cleaned)) return cleaned;
    const normalized = cleaned.replace(/[-_]/g, "/");
    if (this.engines.has(normalized)) return normalized;
    const compact = cleaned.replace(/[-_/]/g, "");
    for (const pairId of this.engines.keys()) {
      if (pairId.replace(/[-_/]/g, "").toUpperCase() === compact) {
        return pairId;
      }
    }
    return null;
  }
  getPairConfig(pairId) {
    const resolved = this.resolvePairId(pairId) || pairId;
    const cfg = this.pairConfigs.get(resolved);
    if (!cfg) {
      throw new Error(`Market pair ${pairId} not found`);
    }
    return cfg;
  }
  getEngine(pairId) {
    const resolved = this.resolvePairId(pairId) || pairId;
    const engine = this.engines.get(resolved);
    if (!engine) {
      throw new Error(`Trading engine for pair ${pairId} not found`);
    }
    return engine;
  }
  async submitOrder(pairId, cmd) {
    const engine = this.getEngine(pairId);
    return engine.submitOrder(cmd);
  }
  async cancelOrder(pairId, orderId, userId) {
    const engine = this.getEngine(pairId);
    return engine.cancelOrder(orderId, userId);
  }
  getDepth(pairId, levels = 20) {
    const engine = this.getEngine(pairId);
    return engine.getDepth(levels);
  }
  async getRecentTrades(pairId, limit = 50) {
    const resolved = this.resolvePairId(pairId) || pairId;
    return this.dbMgr.query(
      "SELECT * FROM trades WHERE pair_id = ? ORDER BY timestamp DESC LIMIT ?",
      [resolved, limit]
    );
  }
  getCandles(pairId, interval = "1m", limit = 300) {
    const resolved = this.resolvePairId(pairId) || pairId;
    return this.klineAggregator.getCandles(resolved, interval, limit);
  }
  async getFormattedCandles(pairId, interval = "1m", options = {}) {
    const cfg = this.getPairConfig(pairId);
    const resolvedId = cfg.id;
    const stepSec = INTERVAL_SECONDS[interval];
    const limit = Math.min(1e3, Math.max(1, options.countBack || options.limit || 300));
    if (options.fromSec !== void 0 || options.toSec !== void 0) {
      const fromBucketSec = options.fromSec !== void 0 ? Math.floor(options.fromSec / stepSec) * stepSec : 0;
      const toBucketEndSec = options.toSec !== void 0 ? Math.floor(options.toSec / stepSec) * stepSec + stepSec - 1 : Math.floor(Date.now() / 1e3) + stepSec;
      const rows = await this.dbMgr.query(
        `SELECT id, pair_id, price, amount, total, timestamp
         FROM trades
         WHERE pair_id = ? AND timestamp >= ? AND timestamp <= ?
         ORDER BY timestamp ASC`,
        [resolvedId, fromBucketSec * 1e3, toBucketEndSec * 1e3 + 999]
      );
      let formatted = KlineAggregator.aggregateTradeRows(
        rows,
        interval,
        cfg.basePrecision,
        cfg.quotePrecision
      );
      if (options.fromSec !== void 0) {
        formatted = formatted.filter((b) => b.time >= fromBucketSec);
      }
      if (options.toSec !== void 0) {
        formatted = formatted.filter((b) => b.time <= options.toSec);
      }
      if (formatted.length > limit) {
        formatted = formatted.slice(-limit);
      }
      let nextTime;
      if (formatted.length === 0 && options.fromSec !== void 0) {
        const olderTrade = await this.dbMgr.queryOne(
          "SELECT timestamp FROM trades WHERE pair_id = ? AND timestamp < ? ORDER BY timestamp DESC LIMIT 1",
          [resolvedId, fromBucketSec * 1e3]
        );
        if (olderTrade) {
          nextTime = KlineAggregator.getBucketSec(Number(olderTrade.timestamp), interval);
        }
      }
      return {
        pairId: resolvedId,
        interval,
        basePrecision: cfg.basePrecision,
        quotePrecision: cfg.quotePrecision,
        candles: formatted,
        noData: formatted.length === 0,
        nextTime
      };
    }
    let rawBars = this.klineAggregator.getCandlesRange(resolvedId, interval, options);
    if (rawBars.length === 0) {
      const dbRows = await this.dbMgr.query(
        "SELECT id, pair_id, price, amount, total, timestamp FROM trades WHERE pair_id = ? ORDER BY timestamp ASC LIMIT 5000",
        [resolvedId]
      );
      if (dbRows.length > 0) {
        this.klineAggregator.seedFromTrades(dbRows);
        rawBars = this.klineAggregator.getCandlesRange(resolvedId, interval, options);
      }
    }
    const candles = rawBars.map(
      (b) => KlineAggregator.formatBar(b, cfg.basePrecision, cfg.quotePrecision)
    );
    return {
      pairId: resolvedId,
      interval,
      basePrecision: cfg.basePrecision,
      quotePrecision: cfg.quotePrecision,
      candles,
      noData: candles.length === 0
    };
  }
  async getTicker(pairId) {
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1e3;
    const trades24h = await this.dbMgr.query(
      "SELECT price, amount, total FROM trades WHERE pair_id = ? AND timestamp >= ? ORDER BY timestamp ASC",
      [pairId, dayAgo]
    );
    const latestTrade = await this.dbMgr.queryOne(
      "SELECT price FROM trades WHERE pair_id = ? ORDER BY timestamp DESC LIMIT 1",
      [pairId]
    );
    const lastPrice = latestTrade ? Number(latestTrade.price) : 0;
    if (trades24h.length === 0) {
      return {
        pairId,
        lastPrice,
        priceChange24h: 0,
        priceChangePercent24h: 0,
        high24h: lastPrice,
        low24h: lastPrice,
        volume24h: 0,
        quoteVolume24h: 0,
        timestamp: now
      };
    }
    const firstPrice = Number(trades24h[0].price);
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    let quoteVolume = 0;
    for (const t of trades24h) {
      const p = Number(t.price);
      if (p > high) high = p;
      if (p < low) low = p;
      volume += Number(t.amount);
      quoteVolume += Number(t.total);
    }
    const change = lastPrice - firstPrice;
    const changePct = firstPrice > 0 ? change / firstPrice * 100 : 0;
    return {
      pairId,
      lastPrice,
      priceChange24h: change,
      priceChangePercent24h: Number(changePct.toFixed(2)),
      high24h: high,
      low24h: low,
      volume24h: volume,
      quoteVolume24h: quoteVolume,
      timestamp: now
    };
  }
  async getAllTickers() {
    const tickers = [];
    for (const pairId of this.engines.keys()) {
      tickers.push(await this.getTicker(pairId));
    }
    return tickers;
  }
  async setTradingStatus(pairId, status) {
    const engine = this.getEngine(pairId);
    engine.pairConfig.tradingStatus = status;
    await this.dbMgr.execute("UPDATE market_pairs SET trading_status = ? WHERE id = ?", [
      status,
      pairId
    ]);
  }
  async updateFees(pairId, makerBps, takerBps) {
    const engine = this.getEngine(pairId);
    engine.pairConfig.makerFeeBps = makerBps;
    engine.pairConfig.takerFeeBps = takerBps;
    await this.dbMgr.execute(
      "UPDATE market_pairs SET maker_fee_bps = ?, taker_fee_bps = ? WHERE id = ?",
      [makerBps, takerBps, pairId]
    );
  }
};

// src/server/kyc/kycService.ts
import crypto6 from "node:crypto";
var KycService = class {
  constructor(dbMgr) {
    this.dbMgr = dbMgr;
  }
  async submitApplication(params) {
    const { userId, fullName, idNumber, idCardUrl, selfieUrl } = params;
    if (!fullName || fullName.trim().length < 3) {
      throw new Error("Full name matching government ID is required");
    }
    if (!idNumber || idNumber.trim().length < 8) {
      throw new Error("Valid NIK / National ID number is required");
    }
    const existingPending = await this.dbMgr.queryOne(
      `SELECT * FROM kyc_applications WHERE user_id = ? AND status = 'pending'`,
      [userId]
    );
    if (existingPending) {
      throw new Error("You already have a pending KYC application under review");
    }
    const appId = `kyc_${crypto6.randomBytes(8).toString("hex")}`;
    const vendorRef = `sumsub_applicant_${crypto6.randomBytes(6).toString("hex")}`;
    const now = Date.now();
    await this.dbMgr.execute(
      `INSERT INTO kyc_applications (id, user_id, full_name, id_number, id_card_url, selfie_url, status, reject_reason, reviewer_id, reviewed_at, vendor_reference, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?)`,
      [appId, userId, fullName.trim(), idNumber.trim(), idCardUrl, selfieUrl, vendorRef, now]
    );
    const created = await this.dbMgr.queryOne(
      "SELECT * FROM kyc_applications WHERE id = ?",
      [appId]
    );
    if (!created) throw new Error("Failed to record KYC application");
    return created;
  }
  async getApplicationByUserId(userId) {
    return this.dbMgr.queryOne(
      "SELECT * FROM kyc_applications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
      [userId]
    );
  }
  async getPendingApplications() {
    return this.dbMgr.query(
      `SELECT * FROM kyc_applications WHERE status = 'pending' ORDER BY created_at ASC`
    );
  }
  async reviewApplication(params) {
    const { applicationId, reviewerId, decision, rejectReason } = params;
    const now = Date.now();
    await this.dbMgr.runInTransaction(async () => {
      const app = await this.dbMgr.queryOne(
        "SELECT * FROM kyc_applications WHERE id = ? FOR UPDATE",
        [applicationId]
      );
      if (!app) throw new Error("KYC Application not found");
      if (app.status !== "pending") {
        throw new Error(`Application already decided with status: ${app.status}`);
      }
      await this.dbMgr.execute(
        `UPDATE kyc_applications
         SET status = ?, reject_reason = ?, reviewer_id = ?, reviewed_at = ?
         WHERE id = ?`,
        [decision, rejectReason || null, reviewerId, now, applicationId]
      );
      if (decision === "approved") {
        await this.dbMgr.execute(
          `UPDATE users SET kyc_level = 1, daily_withdraw_limit_idr = 100000000, updated_at = ? WHERE id = ?`,
          [now, app.user_id]
        );
      }
    });
    const updated = await this.dbMgr.queryOne(
      "SELECT * FROM kyc_applications WHERE id = ?",
      [applicationId]
    );
    return updated;
  }
  async simulateSumsubWebhook(params) {
    const app = await this.dbMgr.queryOne(
      "SELECT * FROM kyc_applications WHERE vendor_reference = ?",
      [params.vendorReference]
    );
    if (!app) {
      return { success: false, message: `No applicant found with reference: ${params.vendorReference}` };
    }
    const decision = params.reviewResult === "GREEN" ? "approved" : "rejected";
    const reason = params.reviewResult === "GREEN" ? void 0 : params.moderationComment || "Failed facial biometric verification";
    await this.reviewApplication({
      applicationId: app.id,
      reviewerId: "sys_sumsub_webhook",
      decision,
      rejectReason: reason
    });
    return {
      success: true,
      message: `Applicant ${params.vendorReference} processed with status: ${decision}`,
      applicationId: app.id
    };
  }
};

// src/server/wallet/walletService.ts
import crypto7 from "node:crypto";
var WalletService = class {
  constructor(dbMgr, ledger, kycService) {
    this.dbMgr = dbMgr;
    this.ledger = ledger;
    this.kycService = kycService;
  }
  /**
   * Generates or retrieves an on-chain deposit address for a user.
   */
  async getOrCreateDepositAddress(userId, asset, chain) {
    const existing = await this.dbMgr.queryOne(
      "SELECT * FROM crypto_addresses WHERE user_id = ? AND asset = ? AND chain = ?",
      [userId, asset, chain]
    );
    if (existing) return existing;
    const id = `addr_${crypto7.randomBytes(8).toString("hex")}`;
    let address = "";
    const memoTag = null;
    if (chain.toUpperCase() === "BITCOIN") {
      address = `bc1q${crypto7.randomBytes(16).toString("hex").substring(0, 32)}`;
    } else if (chain.toUpperCase() === "SOLANA") {
      address = `${crypto7.randomBytes(22).toString("base64url").substring(0, 44)}`;
    } else if (chain.toUpperCase() === "TRON") {
      address = `T${crypto7.randomBytes(16).toString("hex").substring(0, 33)}`;
    } else {
      address = `0x${crypto7.randomBytes(20).toString("hex")}`;
    }
    const now = Date.now();
    await this.dbMgr.execute(
      `INSERT INTO crypto_addresses (id, user_id, asset, chain, address, memo_tag, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, asset, chain, address, memoTag, now]
    );
    return await this.dbMgr.queryOne(
      "SELECT * FROM crypto_addresses WHERE id = ?",
      [id]
    );
  }
  /**
   * Simulates an incoming blockchain deposit event with N-block confirmation.
   */
  async simulateChainDeposit(params) {
    const { address, amount, txHash, confirmations = 6 } = params;
    const addrRecord = await this.dbMgr.queryOne(
      "SELECT * FROM crypto_addresses WHERE address = ?",
      [address]
    );
    if (!addrRecord) {
      throw new Error(`Deposit address ${address} does not belong to any registered user`);
    }
    const hash = txHash || `0x${crypto7.randomBytes(32).toString("hex")}`;
    const idempotencyKey = `dep_chain_${hash}`;
    const tx = await this.ledger.deposit(
      addrRecord.user_id,
      addrRecord.asset,
      amount,
      idempotencyKey,
      `On-chain deposit via ${addrRecord.chain} (${confirmations} confirmations)`
    );
    return {
      success: true,
      txId: tx.id,
      message: `Successfully credited ${amount} ${addrRecord.asset} after ${confirmations} block confirmations.`
    };
  }
  /**
   * Request a withdrawal (Crypto or IDR Fiat) inside an atomic transaction.
   */
  async requestWithdrawal(params) {
    const { userId, asset, amount, fee, destinationAddress, destinationBankName, destinationAccountName } = params;
    if (amount <= 0 || !Number.isInteger(amount)) {
      throw new Error("Withdrawal amount must be a positive integer");
    }
    const user = await this.dbMgr.queryOne("SELECT * FROM users WHERE id = ?", [userId]);
    if (!user) throw new Error("User not found");
    if (user.status === "frozen") {
      throw new Error("Account is currently frozen. Withdrawals disabled.");
    }
    if (user.kyc_level === 0) {
      throw new Error("KYC verification required before requesting withdrawals. Please complete KYC Level 1.");
    }
    if (asset === "IDR") {
      if (!destinationAccountName || !destinationBankName) {
        throw new Error("Bank name and account holder name required for IDR withdrawal");
      }
      const kycApp = await this.kycService.getApplicationByUserId(userId);
      if (!kycApp || kycApp.status !== "approved") {
        throw new Error("Approved KYC required for IDR bank disbursement");
      }
      const cleanKycName = kycApp.full_name.trim().toLowerCase();
      const cleanBankName = destinationAccountName.trim().toLowerCase();
      if (!cleanKycName.includes(cleanBankName) && !cleanBankName.includes(cleanKycName)) {
        throw new Error(
          `Bank account name mismatch: Destination name '${destinationAccountName}' does not match KYC verified name '${kycApp.full_name}'. By regulatory compliance, third-party withdrawals are prohibited.`
        );
      }
    }
    const withdrawalId = `wtd_${crypto7.randomBytes(8).toString("hex")}`;
    const idempotencyKey = `lock_${withdrawalId}`;
    const now = Date.now();
    return this.dbMgr.runInTransaction(async () => {
      await this.ledger.lockWithdrawalFunds(userId, asset, amount, idempotencyKey, withdrawalId);
      await this.dbMgr.execute(
        `INSERT INTO withdrawals (id, user_id, asset, amount, fee, destination_address, destination_bank_name, destination_account_name, status, approved_by, tx_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', NULL, NULL, ?, ?)`,
        [
          withdrawalId,
          userId,
          asset,
          amount,
          fee,
          destinationAddress,
          destinationBankName || null,
          destinationAccountName || null,
          now,
          now
        ]
      );
      return await this.dbMgr.queryOne(
        "SELECT * FROM withdrawals WHERE id = ?",
        [withdrawalId]
      );
    });
  }
  /**
   * Admin approve and execute withdrawal with SELECT ... FOR UPDATE row locking.
   */
  async approveWithdrawal(withdrawalId, reviewerId, txHash) {
    const hash = txHash || `0x${crypto7.randomBytes(32).toString("hex")}`;
    const idempotencyKey = `exec_${withdrawalId}`;
    const now = Date.now();
    await this.dbMgr.runInTransaction(async () => {
      const wtd = await this.dbMgr.queryOne(
        "SELECT * FROM withdrawals WHERE id = ? FOR UPDATE",
        [withdrawalId]
      );
      if (!wtd) throw new Error("Withdrawal record not found");
      if (wtd.status !== "pending_approval") {
        throw new Error(`Withdrawal cannot be approved in status ${wtd.status}`);
      }
      await this.ledger.executeWithdrawal(
        wtd.user_id,
        wtd.asset,
        wtd.amount,
        wtd.fee,
        idempotencyKey,
        withdrawalId
      );
      await this.dbMgr.execute(
        `UPDATE withdrawals
         SET status = 'completed', approved_by = ?, tx_hash = ?, updated_at = ?
         WHERE id = ?`,
        [reviewerId, hash, now, withdrawalId]
      );
    });
    return await this.dbMgr.queryOne(
      "SELECT * FROM withdrawals WHERE id = ?",
      [withdrawalId]
    );
  }
  /**
   * Admin reject withdrawal with SELECT ... FOR UPDATE row locking.
   */
  async rejectWithdrawal(withdrawalId, reviewerId, _reason) {
    const idempotencyKey = `reject_${withdrawalId}`;
    const now = Date.now();
    await this.dbMgr.runInTransaction(async () => {
      const wtd = await this.dbMgr.queryOne(
        "SELECT * FROM withdrawals WHERE id = ? FOR UPDATE",
        [withdrawalId]
      );
      if (!wtd) throw new Error("Withdrawal record not found");
      if (wtd.status !== "pending_approval") {
        throw new Error(`Withdrawal cannot be rejected in status ${wtd.status}`);
      }
      await this.ledger.rejectWithdrawalFunds(
        wtd.user_id,
        wtd.asset,
        wtd.amount,
        idempotencyKey,
        withdrawalId
      );
      await this.dbMgr.execute(
        `UPDATE withdrawals
         SET status = 'rejected', approved_by = ?, updated_at = ?
         WHERE id = ?`,
        [reviewerId, now, withdrawalId]
      );
    });
    return await this.dbMgr.queryOne(
      "SELECT * FROM withdrawals WHERE id = ?",
      [withdrawalId]
    );
  }
  /**
   * Virtual Account Sandbox Adapter
   */
  async createVirtualAccount(userId, bankCode) {
    const user = await this.dbMgr.queryOne("SELECT email FROM users WHERE id = ?", [userId]);
    const cleanBank = bankCode.toUpperCase();
    const bankPrefixes = {
      BCA: "8808",
      MANDIRI: "8910",
      BRI: "0220",
      BNI: "9880"
    };
    const prefix = bankPrefixes[cleanBank] || "8888";
    const accNum = `${prefix}${userId.replace(/[^0-9]/g, "").padEnd(8, "0").slice(0, 8)}`;
    const expiresAt = Date.now() + 24 * 60 * 60 * 1e3;
    return {
      bankCode: cleanBank,
      accountNumber: accNum,
      accountName: `SILENT SMILE - ${user?.email.split("@")[0].toUpperCase() || "USER"}`,
      expiresAt
    };
  }
  /**
   * Virtual Account Webhook Simulator
   */
  async simulateVaPaymentWebhook(params) {
    const { virtualAccountNumber, paidAmount, userId } = params;
    if (paidAmount <= 0) {
      throw new Error("Paid amount must be greater than zero");
    }
    const idempotencyKey = `va_pay_${virtualAccountNumber}_${Date.now()}`;
    const tx = await this.ledger.deposit(
      userId,
      "IDR",
      paidAmount,
      idempotencyKey,
      `IDR Virtual Account payment (${virtualAccountNumber})`
    );
    return {
      success: true,
      txId: tx.id,
      message: `Payment of Rp ${paidAmount.toLocaleString()} received and credited to user account.`
    };
  }
};

// src/server/api/apiKeyService.ts
import crypto8 from "node:crypto";
var ApiKeyService = class _ApiKeyService {
  static {
    this.rateLimitMap = /* @__PURE__ */ new Map();
  }
  constructor(dbMgr) {
    this.dbMgr = dbMgr;
  }
  /**
   * Generates a new API key pair.
   * Enforces security policy: 'withdraw' permission is never permitted on API keys.
   */
  async createApiKey(userId, permissions = ["read", "trade"], ipWhitelist, rateLimitRpm = 120) {
    const allowedPerms = permissions.filter((p) => p === "read" || p === "trade");
    if (allowedPerms.length === 0) {
      allowedPerms.push("read");
    }
    const keyId = `smi_${crypto8.randomBytes(16).toString("hex")}`;
    const rawSecret = crypto8.randomBytes(32).toString("hex");
    const secretHash = crypto8.createHash("sha256").update(rawSecret).digest("hex");
    const id = `apk_${crypto8.randomBytes(8).toString("hex")}`;
    const now = Date.now();
    await this.dbMgr.execute(
      `INSERT INTO api_keys (id, user_id, key_id, secret_hash, permissions, ip_whitelist, rate_limit_rpm, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        id,
        userId,
        keyId,
        secretHash,
        JSON.stringify(allowedPerms),
        ipWhitelist || null,
        rateLimitRpm,
        now
      ]
    );
    return {
      keyId,
      secret: rawSecret,
      permissions: allowedPerms,
      ipWhitelist: ipWhitelist || null,
      rateLimitRpm
    };
  }
  async listApiKeys(userId) {
    return this.dbMgr.query(
      `SELECT id, user_id, key_id, permissions, ip_whitelist, rate_limit_rpm, is_active, created_at
       FROM api_keys WHERE user_id = ? ORDER BY created_at DESC`,
      [userId]
    );
  }
  async revokeApiKey(userId, keyId) {
    await this.dbMgr.execute("UPDATE api_keys SET is_active = 0 WHERE key_id = ? AND user_id = ?", [
      keyId,
      userId
    ]);
  }
  /**
   * Verify HMAC-SHA256 signature and validate rate limits + IP whitelist
   */
  async verifySignature(params) {
    const { keyId, timestamp, signature, method, path: path5, body, clientIp, requiredPermission } = params;
    const now = Date.now();
    if (Math.abs(now - timestamp) > 3e4) {
      return { valid: false, error: "Timestamp drift exceeds 30 seconds" };
    }
    const key = await this.dbMgr.queryOne("SELECT * FROM api_keys WHERE key_id = ?", [
      keyId
    ]);
    if (!key || key.is_active !== 1) {
      return { valid: false, error: "Invalid or deactivated API key" };
    }
    if (key.ip_whitelist) {
      const allowedIps = key.ip_whitelist.split(",").map((s) => s.trim());
      if (!allowedIps.includes(clientIp) && !allowedIps.includes("127.0.0.1") && !allowedIps.includes("::1")) {
        return { valid: false, error: "IP address not in API key whitelist" };
      }
    }
    const perms = JSON.parse(key.permissions || "[]");
    if (!perms.includes(requiredPermission)) {
      return { valid: false, error: `API key lacks required permission: ${requiredPermission}` };
    }
    const windowStart = now - 6e4;
    const timestamps = _ApiKeyService.rateLimitMap.get(keyId) || [];
    const validTimestamps = timestamps.filter((t) => t > windowStart);
    if (validTimestamps.length >= key.rate_limit_rpm) {
      return { valid: false, error: `Rate limit exceeded: max ${key.rate_limit_rpm} requests/min` };
    }
    validTimestamps.push(now);
    _ApiKeyService.rateLimitMap.set(keyId, validTimestamps);
    const payload = `${timestamp}${method.toUpperCase()}${path5}${body || ""}`;
    const expectedSig = crypto8.createHmac("sha256", key.secret_hash).update(payload).digest("hex");
    if (expectedSig !== signature.toLowerCase()) {
      return { valid: false, error: "Invalid HMAC signature" };
    }
    return { valid: true, userId: key.user_id };
  }
};

// src/server/compliance/complianceService.ts
import crypto9 from "node:crypto";
var ComplianceService = class {
  constructor(dbMgr) {
    this.dbMgr = dbMgr;
  }
  /**
   * Append-only immutable audit log record
   */
  async logAudit(actorId, action, resource, payload, ipAddress) {
    const id = `aud_${crypto9.randomBytes(8).toString("hex")}`;
    const now = Date.now();
    const payloadJson = payload ? JSON.stringify(payload) : null;
    await this.dbMgr.execute(
      `INSERT INTO audit_logs (id, actor_id, action, resource, ip_address, payload_json, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, actorId, action, resource, ipAddress || null, payloadJson, now]
    );
  }
  async getAuditLogs(limit = 100) {
    return this.dbMgr.query(
      "SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?",
      [limit]
    );
  }
  async freezeAccount(userId, reason, adminId, ipAddress) {
    await this.dbMgr.execute(`UPDATE users SET status = 'frozen', updated_at = ? WHERE id = ?`, [
      Date.now(),
      userId
    ]);
    await this.logAudit(adminId, "ACCOUNT_FREEZE", `user:${userId}`, { reason }, ipAddress);
  }
  async unfreezeAccount(userId, reason, adminId, ipAddress) {
    await this.dbMgr.execute(`UPDATE users SET status = 'active', updated_at = ? WHERE id = ?`, [
      Date.now(),
      userId
    ]);
    await this.logAudit(adminId, "ACCOUNT_UNFREEZE", `user:${userId}`, { reason }, ipAddress);
  }
  async scanSuspiciousActivities() {
    const alerts = [];
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1e3;
    const largeWithdrawals = await this.dbMgr.query(
      `SELECT * FROM withdrawals WHERE amount >= 500000000 AND created_at >= ?`,
      [dayAgo]
    );
    for (const w of largeWithdrawals) {
      alerts.push({
        id: `alt_${w.id}`,
        severity: "HIGH",
        userId: w.user_id,
        type: "LARGE_WITHDRAWAL_THRESHOLD",
        description: `Single withdrawal of ${Number(w.amount).toLocaleString()} ${w.asset} exceeds 500M IDR threshold`,
        timestamp: w.created_at
      });
    }
    const userWithdrawCount = await this.dbMgr.query(
      `SELECT user_id, COUNT(*) as count FROM withdrawals WHERE created_at >= ? GROUP BY user_id HAVING COUNT(*) >= 3`,
      [dayAgo]
    );
    for (const u of userWithdrawCount) {
      alerts.push({
        id: `alt_freq_${u.user_id}`,
        severity: "MEDIUM",
        userId: u.user_id,
        type: "HIGH_FREQUENCY_WITHDRAWAL",
        description: `User initiated ${u.count} withdrawals within 24 hours`,
        timestamp: now
      });
    }
    return alerts;
  }
  async generateComplianceReport(type) {
    if (type === "TRADES") {
      const trades = await this.dbMgr.query(
        "SELECT * FROM trades ORDER BY timestamp DESC LIMIT 1000"
      );
      const headers2 = "ID,Pair,Price,Amount,Total,Side,MakerID,TakerID,Timestamp\n";
      const rows2 = trades.map(
        (t) => `${t.id},${t.pair_id},${t.price},${t.amount},${t.total},${t.side},${t.maker_user_id},${t.taker_user_id},${new Date(Number(t.timestamp)).toISOString()}`
      ).join("\n");
      return headers2 + rows2;
    }
    if (type === "AUDIT") {
      const logs = await this.dbMgr.query(
        "SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT 1000"
      );
      const headers2 = "ID,ActorID,Action,Resource,IPAddress,Timestamp\n";
      const rows2 = logs.map(
        (l) => `${l.id},${l.actor_id},${l.action},${l.resource},${l.ip_address || ""},${new Date(Number(l.timestamp)).toISOString()}`
      ).join("\n");
      return headers2 + rows2;
    }
    const entries = await this.dbMgr.query(
      "SELECT * FROM ledger_entries ORDER BY created_at DESC LIMIT 1000"
    );
    const headers = "ID,TransactionID,AccountID,Asset,EntryType,Amount,BalanceBefore,BalanceAfter,Timestamp\n";
    const rows = entries.map(
      (e) => `${e.id},${e.transaction_id},${e.account_id},${e.asset},${e.entry_type},${e.amount},${e.balance_before},${e.balance_after},${new Date(Number(e.created_at)).toISOString()}`
    ).join("\n");
    return headers + rows;
  }
};

// src/server/isolation/eventLoopMonitor.ts
import { monitorEventLoopDelay } from "node:perf_hooks";
var EventLoopMonitor = class {
  constructor(resolutionMs = 20) {
    this.startedAt = Date.now();
    this.lastCpuUsage = process.cpuUsage();
    this.lastSampleAt = Date.now();
    this.lastCpuPct = 0;
    this.histogram = monitorEventLoopDelay({ resolution: resolutionMs });
    this.histogram.enable();
  }
  sample() {
    const now = Date.now();
    const elapsedMs = Math.max(1, now - this.lastSampleAt);
    if (elapsedMs >= 250) {
      const diff = process.cpuUsage(this.lastCpuUsage);
      const totalCpuMicros = diff.user + diff.system;
      const pct = totalCpuMicros / (elapsedMs * 1e3) * 100;
      this.lastCpuPct = Number(Math.max(0, Math.min(100, pct)).toFixed(2));
      this.lastCpuUsage = process.cpuUsage();
      this.lastSampleAt = now;
    }
    const nsToMs = (ns) => {
      if (!Number.isFinite(ns) || ns <= 0) return 0;
      return Number((ns / 1e6).toFixed(2));
    };
    const mem = process.memoryUsage();
    const meanMs = nsToMs(this.histogram.mean);
    const p99Ms = nsToMs(this.histogram.percentile(99));
    const maxMs = nsToMs(this.histogram.max);
    return {
      cpuPct: this.lastCpuPct,
      eventLoopLagMeanMs: meanMs,
      eventLoopLagP99Ms: p99Ms,
      eventLoopLagMaxMs: maxMs,
      memoryRssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      uptimeSeconds: Math.floor((now - this.startedAt) / 1e3)
    };
  }
  reset() {
    this.histogram.reset();
  }
  stop() {
    this.histogram.disable();
  }
};

// src/server/isolation/botJobQueueService.ts
import crypto10 from "node:crypto";
var QueueBackpressureError = class extends Error {
  constructor(queueDepth, maxQueueDepth) {
    super(`Bot job queue saturated (${queueDepth}/${maxQueueDepth}); backpressure active`);
    this.name = "QueueBackpressureError";
    this.queueDepth = queueDepth;
    this.maxQueueDepth = maxQueueDepth;
  }
};
var BotJobQueueService = class {
  constructor(dbMgr, options = {}) {
    this.dbMgr = dbMgr;
    this.maxQueueDepth = Math.max(
      1,
      options.maxQueueDepth ?? Number(process.env.MAX_BOT_QUEUE_DEPTH || 500)
    );
    this.defaultLeaseMs = Math.max(
      100,
      options.defaultLeaseMs ?? Number(process.env.BOT_JOB_LEASE_MS || 15e3)
    );
    this.baseRetryDelayMs = Math.max(
      50,
      options.baseRetryDelayMs ?? Number(process.env.BOT_JOB_RETRY_DELAY_MS || 1e3)
    );
  }
  async enqueueJob(input, nowMs = Date.now()) {
    const existing = await this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE idempotency_key = ?",
      [input.idempotencyKey],
      "worker"
    );
    if (existing) {
      return { job: existing, deduplicated: true };
    }
    const activeRow = await this.dbMgr.queryOne(
      "SELECT COUNT(*) as cnt FROM bot_jobs WHERE status IN ('PENDING', 'CLAIMED', 'RUNNING')",
      [],
      "worker"
    );
    const activeDepth = Number(activeRow?.cnt || 0);
    if (activeDepth >= this.maxQueueDepth) {
      throw new QueueBackpressureError(activeDepth, this.maxQueueDepth);
    }
    const id = `bjob_${crypto10.randomBytes(8).toString("hex")}`;
    const maxRetries = Math.max(0, input.maxRetries ?? 3);
    const nextRunAt = input.runAtMs ?? nowMs;
    await this.dbMgr.execute(
      `INSERT INTO bot_jobs (
        id, bot_id, bot_type, user_id, environment, idempotency_key,
        status, priority, payload_json, retry_count, max_retries,
        next_run_at, worker_id, locked_until, started_at, finished_at,
        failure_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, 0, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      [
        id,
        input.botId,
        input.botType,
        input.userId,
        (input.environment || "DEMO").toUpperCase(),
        input.idempotencyKey,
        input.priority ?? 100,
        JSON.stringify(input.payload || {}),
        maxRetries,
        nextRunAt,
        nowMs,
        nowMs
      ],
      "worker"
    );
    const created = await this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE id = ?",
      [id],
      "worker"
    );
    if (!created) {
      throw new Error("Failed to persist bot job");
    }
    return { job: created, deduplicated: false };
  }
  async claimNextJobs(workerId, limit = 1, leaseMs = this.defaultLeaseMs, botTypes, nowMs = Date.now()) {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const lockUntil = nowMs + Math.max(100, leaseMs);
    return this.dbMgr.runInTransaction(
      async () => {
        let sql = `
          SELECT * FROM bot_jobs
          WHERE status = 'PENDING'
            AND next_run_at <= ?
        `;
        const params = [nowMs];
        if (botTypes && botTypes.length > 0) {
          const placeholders = botTypes.map(() => "?").join(",");
          sql += ` AND bot_type IN (${placeholders})`;
          params.push(...botTypes);
        }
        sql += ` ORDER BY priority ASC, next_run_at ASC, created_at ASC LIMIT ? FOR UPDATE SKIP LOCKED`;
        params.push(safeLimit);
        const candidates = await this.dbMgr.query(sql, params, "worker");
        const claimed = [];
        for (const job of candidates) {
          await this.dbMgr.execute(
            `UPDATE bot_jobs
             SET status = 'CLAIMED',
                 worker_id = ?,
                 locked_until = ?,
                 updated_at = ?
             WHERE id = ? AND status = 'PENDING'`,
            [workerId, lockUntil, nowMs, job.id],
            "worker"
          );
          const refreshed = await this.dbMgr.queryOne(
            "SELECT * FROM bot_jobs WHERE id = ? AND worker_id = ? AND status = 'CLAIMED'",
            [job.id, workerId],
            "worker"
          );
          if (refreshed) {
            claimed.push(refreshed);
          }
        }
        return claimed;
      },
      { lane: "worker", maxRetries: 2 }
    );
  }
  async markRunning(jobId, workerId, leaseMs = this.defaultLeaseMs, nowMs = Date.now()) {
    const lockUntil = nowMs + Math.max(100, leaseMs);
    const current = await this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE id = ?",
      [jobId],
      "worker"
    );
    if (!current || current.worker_id !== workerId || !["CLAIMED", "RUNNING"].includes(current.status)) {
      return false;
    }
    await this.dbMgr.execute(
      `UPDATE bot_jobs
       SET status = 'RUNNING',
           locked_until = ?,
           started_at = COALESCE(started_at, ?),
           updated_at = ?
       WHERE id = ? AND worker_id = ?`,
      [lockUntil, nowMs, nowMs, jobId, workerId],
      "worker"
    );
    return true;
  }
  async extendLease(jobId, workerId, extendMs = this.defaultLeaseMs, nowMs = Date.now()) {
    const current = await this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE id = ?",
      [jobId],
      "worker"
    );
    if (!current || current.worker_id !== workerId || !["CLAIMED", "RUNNING"].includes(current.status)) {
      return false;
    }
    const newLock = nowMs + Math.max(100, extendMs);
    await this.dbMgr.execute(
      "UPDATE bot_jobs SET locked_until = ?, updated_at = ? WHERE id = ? AND worker_id = ?",
      [newLock, nowMs, jobId, workerId],
      "worker"
    );
    return true;
  }
  async completeJob(jobId, workerId, nowMs = Date.now()) {
    const current = await this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE id = ?",
      [jobId],
      "worker"
    );
    if (!current || current.worker_id !== workerId) {
      return current;
    }
    await this.dbMgr.execute(
      `UPDATE bot_jobs
       SET status = 'COMPLETED',
           locked_until = NULL,
           finished_at = ?,
           failure_reason = NULL,
           updated_at = ?
       WHERE id = ? AND worker_id = ?`,
      [nowMs, nowMs, jobId, workerId],
      "worker"
    );
    return this.dbMgr.queryOne("SELECT * FROM bot_jobs WHERE id = ?", [jobId], "worker");
  }
  async failJob(jobId, workerId, reason, retryDelayMs = this.baseRetryDelayMs, nowMs = Date.now()) {
    const current = await this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE id = ?",
      [jobId],
      "worker"
    );
    if (!current || current.worker_id !== workerId) {
      return current;
    }
    const nextRetry = Number(current.retry_count) + 1;
    const exhausted = nextRetry > Number(current.max_retries);
    if (exhausted) {
      await this.dbMgr.execute(
        `UPDATE bot_jobs
         SET status = 'DEAD_LETTER',
             retry_count = ?,
             locked_until = NULL,
             finished_at = ?,
             failure_reason = ?,
             updated_at = ?
         WHERE id = ?`,
        [nextRetry, nowMs, reason, nowMs, jobId],
        "worker"
      );
    } else {
      const backoffMs = Math.min(6e4, Math.max(50, retryDelayMs) * Math.pow(2, nextRetry - 1));
      await this.dbMgr.execute(
        `UPDATE bot_jobs
         SET status = 'PENDING',
             retry_count = ?,
             next_run_at = ?,
             worker_id = NULL,
             locked_until = NULL,
             failure_reason = ?,
             updated_at = ?
         WHERE id = ?`,
        [nextRetry, nowMs + backoffMs, reason, nowMs, jobId],
        "worker"
      );
    }
    return this.dbMgr.queryOne("SELECT * FROM bot_jobs WHERE id = ?", [jobId], "worker");
  }
  async releaseWorkerJobs(workerId, nowMs = Date.now()) {
    const held = await this.dbMgr.query(
      "SELECT id FROM bot_jobs WHERE worker_id = ? AND status IN ('CLAIMED', 'RUNNING')",
      [workerId],
      "worker"
    );
    if (held.length === 0) return 0;
    await this.dbMgr.execute(
      `UPDATE bot_jobs
       SET status = 'PENDING',
           worker_id = NULL,
           locked_until = NULL,
           next_run_at = ?,
           updated_at = ?
       WHERE worker_id = ? AND status IN ('CLAIMED', 'RUNNING')`,
      [nowMs, nowMs, workerId],
      "worker"
    );
    return held.length;
  }
  async reclaimStaleJobs(nowMs = Date.now()) {
    return this.dbMgr.runInTransaction(
      async () => {
        const stale = await this.dbMgr.query(
          `SELECT * FROM bot_jobs
           WHERE status IN ('CLAIMED', 'RUNNING')
             AND locked_until IS NOT NULL
             AND locked_until <= ?
           FOR UPDATE SKIP LOCKED`,
          [nowMs],
          "worker"
        );
        let requeued = 0;
        let deadLettered = 0;
        for (const job of stale) {
          const nextRetry = Number(job.retry_count) + 1;
          if (nextRetry > Number(job.max_retries)) {
            await this.dbMgr.execute(
              `UPDATE bot_jobs
               SET status = 'DEAD_LETTER',
                   retry_count = ?,
                   worker_id = NULL,
                   locked_until = NULL,
                   finished_at = ?,
                   failure_reason = ?,
                   updated_at = ?
               WHERE id = ?`,
              [nextRetry, nowMs, "LEASE_EXPIRED_MAX_RETRIES_EXCEEDED", nowMs, job.id],
              "worker"
            );
            deadLettered += 1;
          } else {
            await this.dbMgr.execute(
              `UPDATE bot_jobs
               SET status = 'PENDING',
                   retry_count = ?,
                   worker_id = NULL,
                   locked_until = NULL,
                   next_run_at = ?,
                   failure_reason = ?,
                   updated_at = ?
               WHERE id = ?`,
              [nextRetry, nowMs, "LEASE_EXPIRED_STALE_WORKER", nowMs, job.id],
              "worker"
            );
            requeued += 1;
          }
        }
        return { requeued, deadLettered };
      },
      { lane: "worker", maxRetries: 2 }
    );
  }
  async getJobById(jobId) {
    return this.dbMgr.queryOne("SELECT * FROM bot_jobs WHERE id = ?", [jobId], "worker");
  }
  async getJobByIdempotencyKey(key) {
    return this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE idempotency_key = ?",
      [key],
      "worker"
    );
  }
  async listDeadLetterJobs(limit = 100) {
    return this.dbMgr.query(
      "SELECT * FROM bot_jobs WHERE status = 'DEAD_LETTER' ORDER BY updated_at DESC LIMIT ?",
      [Math.max(1, Math.min(500, limit))],
      "worker"
    );
  }
  async requeueDeadLetterJob(jobId, nowMs = Date.now()) {
    const existing = await this.dbMgr.queryOne(
      "SELECT * FROM bot_jobs WHERE id = ?",
      [jobId],
      "worker"
    );
    if (!existing || existing.status !== "DEAD_LETTER") {
      return null;
    }
    await this.dbMgr.execute(
      `UPDATE bot_jobs
       SET status = 'PENDING',
           retry_count = 0,
           worker_id = NULL,
           locked_until = NULL,
           next_run_at = ?,
           finished_at = NULL,
           failure_reason = NULL,
           updated_at = ?
       WHERE id = ?`,
      [nowMs, nowMs, jobId],
      "worker"
    );
    return this.dbMgr.queryOne("SELECT * FROM bot_jobs WHERE id = ?", [jobId], "worker");
  }
  async pruneCompletedJobs(olderThanMs = 24 * 60 * 60 * 1e3, nowMs = Date.now()) {
    const cutoff = nowMs - Math.max(6e4, olderThanMs);
    const toDelete = await this.dbMgr.queryOne(
      "SELECT COUNT(*) as cnt FROM bot_jobs WHERE status = 'COMPLETED' AND finished_at IS NOT NULL AND finished_at < ?",
      [cutoff],
      "worker"
    );
    const count = Number(toDelete?.cnt || 0);
    if (count > 0) {
      await this.dbMgr.execute(
        "DELETE FROM bot_jobs WHERE status = 'COMPLETED' AND finished_at IS NOT NULL AND finished_at < ?",
        [cutoff],
        "worker"
      );
    }
    return count;
  }
  async getQueueStats(nowMs = Date.now()) {
    const rows = await this.dbMgr.query(
      "SELECT status, COUNT(*) as cnt FROM bot_jobs GROUP BY status",
      [],
      "worker"
    );
    const map = {};
    for (const r of rows) {
      map[r.status] = Number(r.cnt || 0);
    }
    const pending = map.PENDING || 0;
    const claimed = map.CLAIMED || 0;
    const running = map.RUNNING || 0;
    const completed = map.COMPLETED || 0;
    const failed = map.FAILED || 0;
    const deadLetter = map.DEAD_LETTER || 0;
    const activeDepth = pending + claimed + running;
    const oldest = await this.dbMgr.queryOne(
      "SELECT MIN(created_at) as min_ts FROM bot_jobs WHERE status = 'PENDING'",
      [],
      "worker"
    );
    const oldestPendingAgeMs = oldest?.min_ts ? Math.max(0, nowMs - Number(oldest.min_ts)) : 0;
    return {
      pending,
      claimed,
      running,
      completed,
      failed,
      deadLetter,
      activeDepth,
      maxQueueDepth: this.maxQueueDepth,
      utilizationPct: Number((activeDepth / this.maxQueueDepth * 100).toFixed(2)),
      oldestPendingAgeMs
    };
  }
};

// src/server/isolation/workerHeartbeatService.ts
import os from "node:os";
var WorkerHeartbeatService = class {
  constructor(dbMgr, staleThresholdMs = 15e3) {
    this.dbMgr = dbMgr;
    this.staleThresholdMs = staleThresholdMs;
  }
  async upsertHeartbeat(input) {
    const now = input.nowMs ?? Date.now();
    await this.dbMgr.execute(
      `INSERT INTO worker_heartbeats (
        worker_id, service_role, pid, hostname, status,
        cpu_pct, event_loop_lag_ms, event_loop_lag_p99_ms,
        memory_rss_mb, heap_used_mb, active_jobs, concurrency_limit,
        last_heartbeat_at, started_at, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (worker_id) DO UPDATE SET
        service_role = EXCLUDED.service_role,
        pid = EXCLUDED.pid,
        hostname = EXCLUDED.hostname,
        status = EXCLUDED.status,
        cpu_pct = EXCLUDED.cpu_pct,
        event_loop_lag_ms = EXCLUDED.event_loop_lag_ms,
        event_loop_lag_p99_ms = EXCLUDED.event_loop_lag_p99_ms,
        memory_rss_mb = EXCLUDED.memory_rss_mb,
        heap_used_mb = EXCLUDED.heap_used_mb,
        active_jobs = EXCLUDED.active_jobs,
        concurrency_limit = EXCLUDED.concurrency_limit,
        last_heartbeat_at = EXCLUDED.last_heartbeat_at,
        started_at = EXCLUDED.started_at,
        meta_json = EXCLUDED.meta_json`,
      [
        input.workerId,
        input.serviceRole,
        input.pid ?? process.pid,
        input.hostname ?? os.hostname(),
        input.status,
        input.cpuPct,
        input.eventLoopLagMs,
        input.eventLoopLagP99Ms,
        input.memoryRssMb,
        input.heapUsedMb,
        input.activeJobs,
        input.concurrencyLimit,
        now,
        input.startedAt,
        input.meta ? JSON.stringify(input.meta) : null
      ],
      "worker"
    );
  }
  async markStopped(workerId, nowMs = Date.now()) {
    await this.dbMgr.execute(
      `UPDATE worker_heartbeats SET status = 'STOPPED', active_jobs = 0, last_heartbeat_at = ? WHERE worker_id = ?`,
      [nowMs, workerId],
      "worker"
    );
  }
  async listHeartbeats(nowMs = Date.now()) {
    const rows = await this.dbMgr.query(
      "SELECT * FROM worker_heartbeats ORDER BY service_role ASC, last_heartbeat_at DESC",
      [],
      "worker"
    );
    return rows.map((row) => {
      const ageMs = Math.max(0, nowMs - Number(row.last_heartbeat_at || 0));
      let parsedMeta = {};
      if (row.meta_json) {
        try {
          parsedMeta = JSON.parse(row.meta_json);
        } catch {
        }
      }
      return {
        ...row,
        ageMs,
        isStale: row.status !== "STOPPED" && ageMs > this.staleThresholdMs,
        meta: parsedMeta
      };
    });
  }
  async pruneStoppedHeartbeats(olderThanMs = 36e5, nowMs = Date.now()) {
    const cutoff = nowMs - Math.max(6e4, olderThanMs);
    const cntRow = await this.dbMgr.queryOne(
      "SELECT COUNT(*) as cnt FROM worker_heartbeats WHERE status = 'STOPPED' AND last_heartbeat_at < ?",
      [cutoff],
      "worker"
    );
    const count = Number(cntRow?.cnt || 0);
    if (count > 0) {
      await this.dbMgr.execute(
        "DELETE FROM worker_heartbeats WHERE status = 'STOPPED' AND last_heartbeat_at < ?",
        [cutoff],
        "worker"
      );
    }
    return count;
  }
};

// src/server/isolation/outboxService.ts
import crypto11 from "node:crypto";
var OutboxService = class {
  constructor(dbMgr, maxRetries = 5) {
    this.dbMgr = dbMgr;
    this.maxRetries = maxRetries;
  }
  async enqueue(params) {
    const id = `obx_${crypto11.randomBytes(8).toString("hex")}`;
    const now = params.nowMs ?? Date.now();
    const payloadJson = JSON.stringify(params.payload ?? {});
    await this.dbMgr.execute(
      `INSERT INTO outbox_events (
        id, aggregate_type, aggregate_id, event_type, topic, payload_json,
        status, retry_count, created_at, published_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, NULL)`,
      [id, params.aggregateType, params.aggregateId, params.eventType, params.topic, payloadJson, now]
    );
    const row = await this.dbMgr.queryOne("SELECT * FROM outbox_events WHERE id = ?", [
      id
    ]);
    if (!row) throw new Error("Failed to insert outbox event");
    return row;
  }
  async fetchPending(limit = 50) {
    return this.dbMgr.query(
      "SELECT * FROM outbox_events WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT ?",
      [Math.max(1, Math.min(500, limit))],
      "worker"
    );
  }
  async markPublished(eventId, nowMs = Date.now()) {
    await this.dbMgr.execute(
      `UPDATE outbox_events SET status = 'PUBLISHED', published_at = ? WHERE id = ?`,
      [nowMs, eventId],
      "worker"
    );
  }
  async markRetryOrDeadLetter(eventId) {
    const row = await this.dbMgr.queryOne(
      "SELECT * FROM outbox_events WHERE id = ?",
      [eventId],
      "worker"
    );
    if (!row) return;
    const nextRetry = Number(row.retry_count) + 1;
    if (nextRetry >= this.maxRetries) {
      await this.dbMgr.execute(
        `UPDATE outbox_events SET status = 'DEAD_LETTER', retry_count = ? WHERE id = ?`,
        [nextRetry, eventId],
        "worker"
      );
    } else {
      await this.dbMgr.execute(
        `UPDATE outbox_events SET retry_count = ? WHERE id = ?`,
        [nextRetry, eventId],
        "worker"
      );
    }
  }
  async prunePublished(olderThanMs = 6 * 36e5, nowMs = Date.now()) {
    const cutoff = nowMs - Math.max(6e4, olderThanMs);
    const cntRow = await this.dbMgr.queryOne(
      "SELECT COUNT(*) as cnt FROM outbox_events WHERE status = 'PUBLISHED' AND published_at IS NOT NULL AND published_at < ?",
      [cutoff],
      "worker"
    );
    const count = Number(cntRow?.cnt || 0);
    if (count > 0) {
      await this.dbMgr.execute(
        "DELETE FROM outbox_events WHERE status = 'PUBLISHED' AND published_at IS NOT NULL AND published_at < ?",
        [cutoff],
        "worker"
      );
    }
    return count;
  }
  async getStats() {
    const rows = await this.dbMgr.query(
      "SELECT status, COUNT(*) as cnt FROM outbox_events GROUP BY status",
      [],
      "worker"
    );
    const m = {};
    for (const r of rows) m[r.status] = Number(r.cnt || 0);
    return {
      pending: m.PENDING || 0,
      published: m.PUBLISHED || 0,
      deadLetter: m.DEAD_LETTER || 0
    };
  }
};

// src/server/observability/metrics.ts
var MetricsCollector = class _MetricsCollector {
  static {
    this.startTime = Date.now();
  }
  constructor(dbMgr, serviceRole = process.env.SERVICE_ROLE || "exchange-api") {
    this.dbMgr = dbMgr;
    this.serviceRole = serviceRole;
    this.eventLoopMonitor = new EventLoopMonitor(20);
    this.jobQueue = new BotJobQueueService(dbMgr);
    this.heartbeatService = new WorkerHeartbeatService(dbMgr);
    this.outboxService = new OutboxService(dbMgr);
  }
  getTelemetrySnapshot() {
    return this.eventLoopMonitor.sample();
  }
  async getHealth() {
    const telemetry = this.eventLoopMonitor.sample();
    let dbStatus = "healthy";
    let pgSnapshot = null;
    try {
      await this.dbMgr.queryOne("SELECT 1");
      pgSnapshot = await this.dbMgr.getPgMonitoringSnapshot();
    } catch {
      dbStatus = "unhealthy";
    }
    let workersSummary = {};
    let queueStats = {};
    let outboxStats = {};
    try {
      const [heartbeats, qStats, oStats] = await Promise.all([
        this.heartbeatService.listHeartbeats(),
        this.jobQueue.getQueueStats(),
        this.outboxService.getStats()
      ]);
      const activeWorkers = heartbeats.filter((w) => w.status !== "STOPPED" && !w.isStale).length;
      const staleWorkers = heartbeats.filter((w) => w.isStale).length;
      workersSummary = {
        totalRegistered: heartbeats.length,
        activeWorkers,
        staleWorkers,
        roles: heartbeats.map((w) => ({
          workerId: w.worker_id,
          role: w.service_role,
          status: w.isStale ? "STALE" : w.status,
          pid: w.pid,
          cpuPct: w.cpu_pct,
          eventLoopLagMs: w.event_loop_lag_ms,
          memoryRssMb: w.memory_rss_mb,
          activeJobs: w.active_jobs,
          concurrencyLimit: w.concurrency_limit,
          ageMs: w.ageMs
        }))
      };
      queueStats = qStats;
      outboxStats = oStats;
    } catch {
    }
    const poolStats = pgSnapshot?.poolStats || this.dbMgr.getPoolStats();
    const slowQueries = pgSnapshot?.slowQueries || this.dbMgr.getRecentSlowQueries();
    return {
      status: dbStatus === "healthy" ? "UP" : "DOWN",
      serviceRole: this.serviceRole,
      pid: process.pid,
      uptimeSeconds: Math.floor((Date.now() - _MetricsCollector.startTime) / 1e3),
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      database: dbStatus,
      postgresql: {
        driver: poolStats.driver,
        environment: poolStats.environment,
        databaseName: poolStats.databaseName,
        version: pgSnapshot?.pgVersion || "PostgreSQL 16",
        activeConnections: pgSnapshot?.activeConnections ?? 1,
        waitingLocks: pgSnapshot?.waitingLocks ?? 0,
        criticalPool: poolStats.criticalPool,
        workerPool: poolStats.workerPool,
        metrics: poolStats.metrics,
        recentSlowQueriesCount: slowQueries.length,
        recentSlowQueries: slowQueries.slice(-5),
        tableHealth: (pgSnapshot?.tableHealth || []).slice(0, 10)
      },
      cpuPct: telemetry.cpuPct,
      eventLoop: {
        lagMeanMs: telemetry.eventLoopLagMeanMs,
        lagP99Ms: telemetry.eventLoopLagP99Ms,
        lagMaxMs: telemetry.eventLoopLagMaxMs
      },
      memory: {
        rssMb: telemetry.memoryRssMb,
        heapUsedMb: telemetry.heapUsedMb,
        heapTotalMb: telemetry.heapTotalMb
      },
      botQueue: queueStats,
      outbox: outboxStats,
      workers: workersSummary
    };
  }
  /**
   * Generates Prometheus exposition format (text/plain) metrics
   */
  async getPrometheusMetrics() {
    const lines = [];
    const uptime = Math.floor((Date.now() - _MetricsCollector.startTime) / 1e3);
    const telemetry = this.eventLoopMonitor.sample();
    lines.push("# HELP process_uptime_seconds The process uptime in seconds.");
    lines.push("# TYPE process_uptime_seconds gauge");
    lines.push(`process_uptime_seconds ${uptime}`);
    lines.push("# HELP nodejs_eventloop_lag_mean_ms Mean Node.js event loop delay in milliseconds.");
    lines.push("# TYPE nodejs_eventloop_lag_mean_ms gauge");
    lines.push(`nodejs_eventloop_lag_mean_ms ${telemetry.eventLoopLagMeanMs}`);
    lines.push("# HELP nodejs_eventloop_lag_p99_ms 99th percentile Node.js event loop delay in milliseconds.");
    lines.push("# TYPE nodejs_eventloop_lag_p99_ms gauge");
    lines.push(`nodejs_eventloop_lag_p99_ms ${telemetry.eventLoopLagP99Ms}`);
    lines.push("# HELP process_cpu_usage_pct Approximate CPU usage percentage for this process.");
    lines.push("# TYPE process_cpu_usage_pct gauge");
    lines.push(`process_cpu_usage_pct ${telemetry.cpuPct}`);
    lines.push("# HELP process_memory_rss_mb Resident set size memory in MB.");
    lines.push("# TYPE process_memory_rss_mb gauge");
    lines.push(`process_memory_rss_mb ${telemetry.memoryRssMb}`);
    const now = Date.now();
    const [ordersCount, tradesCount, openOrdersCount, ledgerCount, sessionsCount] = await Promise.all([
      this.dbMgr.queryOne("SELECT COUNT(*) as count FROM orders").catch(() => null),
      this.dbMgr.queryOne("SELECT COUNT(*) as count FROM trades").catch(() => null),
      this.dbMgr.queryOne(`SELECT COUNT(*) as count FROM orders WHERE status IN ('NEW', 'PARTIALLY_FILLED')`).catch(() => null),
      this.dbMgr.queryOne("SELECT COUNT(*) as count FROM ledger_transactions").catch(() => null),
      this.dbMgr.queryOne(`SELECT COUNT(*) as count FROM user_sessions WHERE is_revoked = 0 AND expires_at > ?`, [now]).catch(() => null)
    ]);
    lines.push("# HELP exchange_orders_total Total number of orders placed.");
    lines.push("# TYPE exchange_orders_total counter");
    lines.push(`exchange_orders_total ${Number(ordersCount?.count || 0)}`);
    lines.push("# HELP exchange_trades_total Total number of executed trades.");
    lines.push("# TYPE exchange_trades_total counter");
    lines.push(`exchange_trades_total ${Number(tradesCount?.count || 0)}`);
    lines.push("# HELP exchange_open_orders Total currently active open orders in matching book.");
    lines.push("# TYPE exchange_open_orders gauge");
    lines.push(`exchange_open_orders ${Number(openOrdersCount?.count || 0)}`);
    lines.push("# HELP exchange_ledger_transactions_total Total immutable ledger double-entry transactions.");
    lines.push("# TYPE exchange_ledger_transactions_total counter");
    lines.push(`exchange_ledger_transactions_total ${Number(ledgerCount?.count || 0)}`);
    lines.push("# HELP exchange_active_sessions Currently active user sessions.");
    lines.push("# TYPE exchange_active_sessions gauge");
    lines.push(`exchange_active_sessions ${Number(sessionsCount?.count || 0)}`);
    try {
      const pgSnap = await this.dbMgr.getPgMonitoringSnapshot();
      const ps = pgSnap.poolStats;
      lines.push("# HELP pg_pool_active Active checked-out PostgreSQL connections by lane.");
      lines.push("# TYPE pg_pool_active gauge");
      lines.push(`pg_pool_active{lane="critical"} ${ps.criticalPool.active}`);
      lines.push(`pg_pool_active{lane="worker"} ${ps.workerPool.active}`);
      lines.push("# HELP pg_pool_waiting Waiting callers in PostgreSQL pool queue by lane.");
      lines.push("# TYPE pg_pool_waiting gauge");
      lines.push(`pg_pool_waiting{lane="critical"} ${ps.criticalPool.waiting}`);
      lines.push(`pg_pool_waiting{lane="worker"} ${ps.workerPool.waiting}`);
      lines.push("# HELP pg_slow_queries_total Queries exceeding slow threshold.");
      lines.push("# TYPE pg_slow_queries_total counter");
      lines.push(`pg_slow_queries_total ${ps.metrics.slowQueriesCount}`);
      lines.push("# HELP pg_deadlock_retries_total Total PostgreSQL deadlock retries (SQLSTATE 40P01).");
      lines.push("# TYPE pg_deadlock_retries_total counter");
      lines.push(`pg_deadlock_retries_total ${ps.metrics.deadlockRetriesCount}`);
      lines.push("# HELP pg_serialization_retries_total Total PostgreSQL serialization retries (SQLSTATE 40001).");
      lines.push("# TYPE pg_serialization_retries_total counter");
      lines.push(`pg_serialization_retries_total ${ps.metrics.serializationRetriesCount}`);
      lines.push("# HELP pg_tx_committed_total Committed PostgreSQL transactions.");
      lines.push("# TYPE pg_tx_committed_total counter");
      lines.push(`pg_tx_committed_total ${ps.metrics.txCommittedCount}`);
      lines.push("# HELP pg_tx_rolled_back_total Rolled-back PostgreSQL transactions.");
      lines.push("# TYPE pg_tx_rolled_back_total counter");
      lines.push(`pg_tx_rolled_back_total ${ps.metrics.txRolledBackCount}`);
      lines.push("# HELP pg_stat_activity_active Active connections in pg_stat_activity.");
      lines.push("# TYPE pg_stat_activity_active gauge");
      lines.push(`pg_stat_activity_active ${pgSnap.activeConnections}`);
      lines.push("# HELP pg_stat_activity_waiting_locks Connections waiting on locks in pg_stat_activity.");
      lines.push("# TYPE pg_stat_activity_waiting_locks gauge");
      lines.push(`pg_stat_activity_waiting_locks ${pgSnap.waitingLocks}`);
    } catch {
    }
    try {
      const q = await this.jobQueue.getQueueStats(now);
      lines.push("# HELP bot_queue_active_depth Number of PENDING + CLAIMED + RUNNING bot jobs.");
      lines.push("# TYPE bot_queue_active_depth gauge");
      lines.push(`bot_queue_active_depth ${q.activeDepth}`);
      lines.push("# HELP bot_queue_dead_letter_total Total bot jobs moved to DEAD_LETTER.");
      lines.push("# TYPE bot_queue_dead_letter_total gauge");
      lines.push(`bot_queue_dead_letter_total ${q.deadLetter}`);
      lines.push("# HELP bot_queue_utilization_pct Percentage of max bot queue capacity currently in use.");
      lines.push("# TYPE bot_queue_utilization_pct gauge");
      lines.push(`bot_queue_utilization_pct ${q.utilizationPct}`);
      const workers = await this.heartbeatService.listHeartbeats(now);
      const activeWorkers = workers.filter((w) => w.status !== "STOPPED" && !w.isStale).length;
      const staleWorkers = workers.filter((w) => w.isStale).length;
      lines.push("# HELP worker_heartbeats_active Number of healthy active worker processes.");
      lines.push("# TYPE worker_heartbeats_active gauge");
      lines.push(`worker_heartbeats_active ${activeWorkers}`);
      lines.push("# HELP worker_heartbeats_stale Number of worker processes with stale heartbeats.");
      lines.push("# TYPE worker_heartbeats_stale gauge");
      lines.push(`worker_heartbeats_stale ${staleWorkers}`);
      for (const w of workers) {
        const safeRole = w.service_role.replace(/[^a-zA-Z0-9_-]/g, "_");
        const safeId = w.worker_id.replace(/[^a-zA-Z0-9_-]/g, "_");
        lines.push(`worker_event_loop_lag_ms{role="${safeRole}",worker="${safeId}"} ${w.event_loop_lag_ms}`);
        lines.push(`worker_cpu_usage_pct{role="${safeRole}",worker="${safeId}"} ${w.cpu_pct}`);
      }
    } catch {
    }
    return lines.join("\n") + "\n";
  }
};

// src/server/routes.ts
import { Router as Router2 } from "express";

// src/server/auth/authMiddleware.ts
function createAuthMiddleware(authService) {
  return {
    requireAuth: async (req, res, next) => {
      let token;
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        token = authHeader.substring(7).trim();
      } else if (req.cookies && req.cookies.token) {
        token = req.cookies.token;
      }
      if (!token) {
        res.status(401).json({ success: false, error: "Unauthorized: Authentication token missing" });
        return;
      }
      try {
        const payload = await authService.verifyAccessToken(token);
        req.user = payload;
        next();
      } catch (err) {
        res.status(401).json({ success: false, error: err.message || "Unauthorized token" });
      }
    },
    requireRole: (...allowedRoles) => {
      return (req, res, next) => {
        if (!req.user) {
          res.status(401).json({ success: false, error: "Unauthorized: Not logged in" });
          return;
        }
        if (!allowedRoles.includes(req.user.role)) {
          res.status(403).json({ success: false, error: "Forbidden: Insufficient privileges" });
          return;
        }
        next();
      };
    },
    requireKyc: (minLevel) => {
      return (req, res, next) => {
        if (!req.user) {
          res.status(401).json({ success: false, error: "Unauthorized" });
          return;
        }
        if (req.user.kycLevel < minLevel) {
          res.status(403).json({
            success: false,
            error: `KYC verification Level ${minLevel} required to perform this action. Your current level is ${req.user.kycLevel}.`,
            currentLevel: req.user.kycLevel,
            requiredLevel: minLevel
          });
          return;
        }
        next();
      };
    }
  };
}

// src/server/engine/listingService.ts
var ListingService = class {
  constructor(dbMgr, ledgerService, _engineManager) {
    this.dbMgr = dbMgr;
    this.ledgerService = ledgerService;
    this._engineManager = _engineManager;
  }
  async getAllListings() {
    const listings = await this.dbMgr.query(`
      SELECT l.*, 
             s.timezone, s.scheduled_listing_at, s.mm_funding_opens_at, s.mm_setup_opens_at,
             s.trading_opens_at, s.deposit_opens_at, s.withdrawal_opens_at,
             s.minimum_mm_base_inventory, s.minimum_mm_quote_inventory,
             s.minimum_bid_depth, s.minimum_ask_depth, s.maximum_initial_spread_pct,
             s.schedule_version, s.reschedule_reason
      FROM listings l
      LEFT JOIN listing_schedules s ON l.id = s.listing_id
      ORDER BY l.created_at DESC
    `);
    return listings.map((l) => ({
      ...l,
      schedule: {
        announcement_at: l.scheduled_at || l.created_at,
        mm_funding_opens_at: l.mm_funding_opens_at,
        mm_setup_opens_at: l.mm_setup_opens_at,
        public_trading_opens_at: l.trading_opens_at,
        deposit_opens_at: l.deposit_opens_at,
        withdrawal_opens_at: l.withdrawal_opens_at,
        new_badge_expires_at: l.new_badge_expires_at,
        min_base_inventory: l.minimum_mm_base_inventory,
        min_quote_inventory: l.minimum_mm_quote_inventory,
        target_spread_bps: Math.round((Number(l.maximum_initial_spread_pct) || 0.4) * 100),
        min_depth_levels: l.minimum_bid_depth || 5,
        schedule_version: l.schedule_version || 1
      }
    }));
  }
  async getListingById(id) {
    const listing = await this.dbMgr.queryOne(
      `
      SELECT l.*, 
             s.timezone, s.scheduled_listing_at, s.mm_funding_opens_at, s.mm_setup_opens_at,
             s.trading_opens_at, s.deposit_opens_at, s.withdrawal_opens_at,
             s.minimum_mm_base_inventory, s.minimum_mm_quote_inventory,
             s.minimum_bid_depth, s.minimum_ask_depth, s.maximum_initial_spread_pct,
             s.schedule_version, s.reschedule_reason
      FROM listings l
      LEFT JOIN listing_schedules s ON l.id = s.listing_id
      WHERE l.id = ?
    `,
      [id]
    );
    if (!listing) return null;
    const events = await this.dbMgr.query(
      `SELECT * FROM listing_events WHERE listing_id = ? ORDER BY timestamp DESC`,
      [id]
    );
    return {
      ...listing,
      audit_trail: events,
      schedule: {
        announcement_at: listing.scheduled_at || listing.created_at,
        mm_funding_opens_at: listing.mm_funding_opens_at,
        mm_setup_opens_at: listing.mm_setup_opens_at,
        public_trading_opens_at: listing.trading_opens_at,
        deposit_opens_at: listing.deposit_opens_at,
        withdrawal_opens_at: listing.withdrawal_opens_at,
        new_badge_expires_at: listing.new_badge_expires_at,
        min_base_inventory: listing.minimum_mm_base_inventory,
        min_quote_inventory: listing.minimum_mm_quote_inventory,
        target_spread_bps: Math.round((Number(listing.maximum_initial_spread_pct) || 0.4) * 100),
        min_depth_levels: listing.minimum_bid_depth || 5,
        schedule_version: listing.schedule_version || 1
      }
    };
  }
  async createMarketPairDraft(params) {
    const base = params.baseAsset.trim().toUpperCase();
    const quote = params.quoteAsset.trim().toUpperCase();
    const symbol = `${base}/${quote}`;
    if (!base || !quote) {
      throw new Error("Both base and quote assets must be specified.");
    }
    if (base === quote) {
      throw new Error("Base and quote asset cannot be the same asset.");
    }
    const existing = await this.dbMgr.queryOne("SELECT id FROM market_pairs WHERE id = ?", [symbol]);
    if (existing) {
      throw new Error(`Market pair ${symbol} already exists.`);
    }
    const now = Date.now();
    const listingId = `list_${base.toLowerCase()}_${Date.now()}`;
    const initialPrice = params.initialPrice || 1e4;
    await this.dbMgr.transaction(async () => {
      await this.dbMgr.execute(
        `INSERT INTO market_pairs (
          id, base_asset, quote_asset, base_precision, quote_precision, min_order_size,
          maker_fee_bps, taker_fee_bps, is_active, trading_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'CLOSED')`,
        [
          symbol,
          base,
          quote,
          params.quantityPrecision ?? 2,
          params.pricePrecision ?? 0,
          params.minQuantity ?? 1,
          params.makerFeeBps ?? 10,
          params.takerFeeBps ?? 15
        ]
      );
      await this.dbMgr.execute(
        `INSERT INTO listings (
          id, market_id, status, mm_phase, trading_status, deposit_status, withdrawal_status,
          public_visibility, assigned_mm_account, initial_price, price_precision, amount_precision,
          min_order_amount, maker_fee_bps, taker_fee_bps, review_notes, version, created_at, updated_at
        ) VALUES (?, ?, 'DRAFT', 'NOT_STARTED', 'CLOSED', 'CLOSED', 'CLOSED', 'HIDDEN', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          listingId,
          symbol,
          params.assignedMMAccount || "usr_mm_01",
          initialPrice,
          params.pricePrecision ?? 0,
          params.quantityPrecision ?? 2,
          params.minQuantity ?? 1,
          params.makerFeeBps ?? 10,
          params.takerFeeBps ?? 15,
          params.notes || "",
          now,
          now
        ]
      );
      await this.dbMgr.execute(
        `INSERT INTO listing_events (
          id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version, metadata_json
        ) VALUES (?, ?, 'MARKET_PAIR_CREATED', 'NONE', 'DRAFT', ?, ?, 1, ?)`,
        [
          `evt_${now}_${Math.random().toString(36).slice(2, 6)}`,
          listingId,
          params.actorId,
          now,
          JSON.stringify({ symbol, base, quote, initialPrice })
        ]
      );
    });
    return this.getListingById(listingId);
  }
  async reviewListing(listingId, action, reviewerId, reason) {
    const now = Date.now();
    await this.dbMgr.transaction(async () => {
      const listing = await this.dbMgr.queryOne("SELECT * FROM listings WHERE id = ? FOR UPDATE", [
        listingId
      ]);
      if (!listing) throw new Error("Listing not found");
      const from = listing.status;
      let target = from;
      if (action === "submit") {
        if (from !== "DRAFT") throw new Error(`Cannot submit listing from ${from}`);
        target = "UNDER_REVIEW";
      } else if (action === "approve") {
        if (from !== "UNDER_REVIEW") throw new Error(`Cannot approve listing from ${from}`);
        target = "APPROVED";
      } else if (action === "reject") {
        target = "CANCELLED";
      } else if (action === "draft") {
        target = "DRAFT";
      }
      await this.dbMgr.execute(
        `UPDATE listings SET status = ?, approved_by = ?, approved_at = ?, review_notes = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        [
          target,
          action === "approve" ? reviewerId : listing.approved_by,
          action === "approve" ? now : listing.approved_at,
          reason || listing.review_notes,
          now,
          listingId
        ]
      );
      await this.dbMgr.execute(
        `INSERT INTO listing_events (
          id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `evt_${now}_${Math.random().toString(36).slice(2, 6)}`,
          listingId,
          `LISTING_${action.toUpperCase()}`,
          from,
          target,
          reviewerId,
          now,
          listing.version + 1,
          JSON.stringify({ reason })
        ]
      );
    });
    return this.getListingById(listingId);
  }
  async scheduleListing(listingId, params) {
    if (params.mmFundingOpensAt > params.tradingOpensAt) {
      throw new Error("MM funding open time must be before or equal to trading open time.");
    }
    if (params.mmSetupOpensAt < params.mmFundingOpensAt) {
      throw new Error("MM setup open time must be after or equal to MM funding open time.");
    }
    if (params.mmSetupOpensAt > params.tradingOpensAt) {
      throw new Error("MM setup open time cannot be after trading open time.");
    }
    const now = Date.now();
    const scheduleId = `sch_${listingId}`;
    const tz = params.timezone || "Asia/Jakarta";
    const badgeExpiry = params.newBadgeExpiresAt || params.tradingOpensAt + 864e5 * 3;
    await this.dbMgr.transaction(async () => {
      const listing = await this.dbMgr.queryOne("SELECT * FROM listings WHERE id = ? FOR UPDATE", [
        listingId
      ]);
      if (!listing) throw new Error("Listing not found");
      if (listing.status !== "APPROVED" && listing.status !== "SCHEDULED" && listing.status !== "POSTPONED") {
        throw new Error(
          `Cannot schedule listing with status ${listing.status}. Must be APPROVED first.`
        );
      }
      await this.dbMgr.execute(`DELETE FROM listing_schedules WHERE listing_id = ?`, [listingId]);
      await this.dbMgr.execute(
        `INSERT INTO listing_schedules (
          id, listing_id, market_id, timezone, scheduled_listing_at, mm_funding_opens_at,
          mm_setup_opens_at, trading_opens_at, new_badge_expires_at, deposit_opens_at,
          withdrawal_opens_at, minimum_mm_base_inventory, minimum_mm_quote_inventory,
          minimum_bid_depth, minimum_ask_depth, maximum_initial_spread_pct, schedule_version,
          created_by, created_at, updated_at, reschedule_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          scheduleId,
          listingId,
          listing.market_id,
          tz,
          params.scheduledListingAt,
          params.mmFundingOpensAt,
          params.mmSetupOpensAt,
          params.tradingOpensAt,
          badgeExpiry,
          params.depositOpensAt,
          params.withdrawalOpensAt,
          params.minBaseInventory,
          params.minQuoteInventory,
          params.minBidDepth || 5,
          params.minAskDepth || 5,
          params.maxInitialSpreadPct || 0.4,
          listing.version + 1,
          params.actorId,
          now,
          now,
          params.reason || ""
        ]
      );
      await this.dbMgr.execute(
        `UPDATE listings SET status = 'SCHEDULED', public_visibility = 'UPCOMING', scheduled_at = ?, new_badge_expires_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        [params.scheduledListingAt, badgeExpiry, now, listingId]
      );
      await this.dbMgr.execute(
        `INSERT INTO listing_events (
          id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version, metadata_json
        ) VALUES (?, ?, 'LISTING_SCHEDULED', ?, 'SCHEDULED', ?, ?, ?, ?)`,
        [
          `evt_${now}_${Math.random().toString(36).slice(2, 6)}`,
          listingId,
          listing.status,
          params.actorId,
          now,
          listing.version + 1,
          JSON.stringify({ params })
        ]
      );
    });
    return this.getListingById(listingId);
  }
  async allocateTreasuryFunding(listingId, asset, amount, actorId, idempotencyKey) {
    const listing = await this.dbMgr.queryOne("SELECT * FROM listings WHERE id = ?", [
      listingId
    ]);
    if (!listing) throw new Error("Listing not found");
    const targetAccount = listing.assigned_mm_account || "usr_mm_01";
    const sourceAccount = "sys_treasury";
    const now = Date.now();
    const existingAlloc = await this.dbMgr.queryOne(
      "SELECT id FROM inventory_allocations WHERE idempotency_key = ?",
      [idempotencyKey]
    );
    if (existingAlloc) {
      throw new Error(`Allocation with key ${idempotencyKey} has already been processed.`);
    }
    let txId = "";
    await this.dbMgr.transaction(async () => {
      const tx = await this.ledgerService.transfer(
        sourceAccount,
        targetAccount,
        asset,
        amount,
        idempotencyKey,
        "MM_TREASURY_ALLOCATION",
        `MM Treasury Capital Allocation for ${listing.market_id} by ${actorId}`
      );
      txId = tx.id;
      const allocId = `alloc_${now}_${Math.random().toString(36).slice(2, 6)}`;
      await this.dbMgr.execute(
        `INSERT INTO inventory_allocations (
          id, listing_id, source_account, target_account, asset, amount, actor_id, idempotency_key, tx_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [allocId, listingId, sourceAccount, targetAccount, asset, amount, actorId, idempotencyKey, txId, now]
      );
      await this.dbMgr.execute(
        `INSERT INTO listing_events (
          id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version, metadata_json
        ) VALUES (?, ?, 'MM_TREASURY_ALLOCATED', ?, ?, ?, ?, ?, ?)`,
        [
          `evt_${now}_${Math.random().toString(36).slice(2, 6)}`,
          listingId,
          listing.mm_phase,
          listing.mm_phase,
          actorId,
          now,
          listing.version,
          JSON.stringify({ asset, amount, txId, targetAccount })
        ]
      );
    });
    return { success: true, txId };
  }
  async toggleFeatureAccess(listingId, feature, status, actorId) {
    const col = feature === "deposit" ? "deposit_status" : "withdrawal_status";
    const now = Date.now();
    await this.dbMgr.transaction(async () => {
      const listing = await this.dbMgr.queryOne("SELECT * FROM listings WHERE id = ? FOR UPDATE", [
        listingId
      ]);
      if (!listing) throw new Error("Listing not found");
      const prev = listing[col];
      await this.dbMgr.execute(
        `UPDATE listings SET ${col} = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        [status, now, listingId]
      );
      await this.dbMgr.execute(
        `INSERT INTO listing_events (
          id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `evt_${now}_${Math.random().toString(36).slice(2, 6)}`,
          listingId,
          `${feature.toUpperCase()}_STATUS_${status}`,
          prev,
          status,
          actorId,
          now,
          listing.version + 1,
          JSON.stringify({ feature, status })
        ]
      );
    });
    return this.getListingById(listingId);
  }
  async reconcileSchedules(currentTime = Date.now()) {
    const listings = await this.getAllListings();
    const transitions = [];
    for (const l of listings) {
      if (l.status === "COMPLETED" || l.status === "CANCELLED") continue;
      const sch = l.schedule;
      if (!sch) continue;
      if (l.status === "SCHEDULED" && currentTime >= sch.mm_funding_opens_at && currentTime < sch.public_trading_opens_at) {
        await this.dbMgr.transaction(async () => {
          await this.dbMgr.execute(
            `UPDATE listings SET status = 'PREPARING', mm_phase = 'FUNDING_OPEN', trading_status = 'PREPARATION_ONLY', version = version + 1, updated_at = ? WHERE id = ?`,
            [currentTime, l.id]
          );
          await this.dbMgr.execute(
            `INSERT INTO listing_events (id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version)
             VALUES (?, ?, 'TRANSITION_TO_PREPARING', 'SCHEDULED', 'PREPARING', 'system_scheduler', ?, ?)`,
            [`evt_${currentTime}_${Math.random().toString(36).slice(2, 6)}`, l.id, currentTime, l.version + 1]
          );
        });
        transitions.push({ listingId: l.id, action: "TRANSITION_TO_PREPARING" });
      }
      if (currentTime >= sch.deposit_opens_at && l.deposit_status === "CLOSED") {
        await this.dbMgr.transaction(async () => {
          await this.dbMgr.execute(
            `UPDATE listings SET deposit_status = 'OPEN', version = version + 1, updated_at = ? WHERE id = ?`,
            [currentTime, l.id]
          );
          await this.dbMgr.execute(
            `INSERT INTO listing_events (id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version)
             VALUES (?, ?, 'DEPOSIT_AUTO_OPENED', 'CLOSED', 'OPEN', 'system_scheduler', ?, ?)`,
            [`evt_${currentTime}_${Math.random().toString(36).slice(2, 6)}`, l.id, currentTime, l.version + 1]
          );
        });
        transitions.push({ listingId: l.id, action: "DEPOSIT_AUTO_OPENED" });
      }
      if (currentTime >= sch.withdrawal_opens_at && l.withdrawal_status === "CLOSED") {
        await this.dbMgr.transaction(async () => {
          await this.dbMgr.execute(
            `UPDATE listings SET withdrawal_status = 'OPEN', version = version + 1, updated_at = ? WHERE id = ?`,
            [currentTime, l.id]
          );
          await this.dbMgr.execute(
            `INSERT INTO listing_events (id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version)
             VALUES (?, ?, 'WITHDRAWAL_AUTO_OPENED', 'CLOSED', 'OPEN', 'system_scheduler', ?, ?)`,
            [`evt_${currentTime}_${Math.random().toString(36).slice(2, 6)}`, l.id, currentTime, l.version + 1]
          );
        });
        transitions.push({ listingId: l.id, action: "WITHDRAWAL_AUTO_OPENED" });
      }
      if ((l.status === "SCHEDULED" || l.status === "PREPARING") && currentTime >= sch.public_trading_opens_at) {
        await this.dbMgr.transaction(async () => {
          await this.dbMgr.execute(
            `UPDATE listings SET status = 'LIVE', mm_phase = 'READY', trading_status = 'OPEN', public_visibility = 'LIVE', actual_launch_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
            [currentTime, currentTime, l.id]
          );
          await this.dbMgr.execute(
            `UPDATE market_pairs SET is_active = 1, trading_status = 'OPEN' WHERE id = ?`,
            [l.market_id]
          );
          await this.dbMgr.execute(
            `INSERT INTO listing_events (id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version)
             VALUES (?, ?, 'MARKET_LAUNCHED_LIVE', ?, 'LIVE', 'system_scheduler', ?, ?)`,
            [`evt_${currentTime}_${Math.random().toString(36).slice(2, 6)}`, l.id, l.status, currentTime, l.version + 1]
          );
        });
        transitions.push({ listingId: l.id, action: "MARKET_LAUNCHED_LIVE" });
      }
    }
    return transitions;
  }
};

// src/server/workers/wsClientMiddleware.ts
import { WebSocket } from "ws";
var WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3
};
var WsClientMiddleware = class {
  constructor(options) {
    this.ws = null;
    this.isRunning = false;
    this.status = "DISCONNECTED";
    this.retryAttempt = 0;
    this.totalErrors = 0;
    this.totalReconnects = 0;
    this.lastError = null;
    this.lastErrorAt = null;
    this.lastOpenAt = null;
    this.lastMessageAt = 0;
    this.connectingStartedAt = null;
    this.severedSince = null;
    this.isSeveredTooLong = false;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.watchdogTimer = null;
    this.provider = options.provider;
    this.urlFactory = options.urlFactory;
    this.socketFactory = options.socketFactory || ((url) => new WebSocket(url, {
      handshakeTimeout: options.connectTimeoutMs ?? 8e3
    }));
    this.initialRetryDelayMs = Math.max(50, options.initialRetryDelayMs ?? 1e3);
    this.backoffMultiplier = Math.max(1.1, options.backoffMultiplier ?? 2);
    this.maxRetryDelayMs = Math.max(this.initialRetryDelayMs, options.maxRetryDelayMs ?? 3e4);
    this.severedThresholdMs = Math.max(100, options.severedThresholdMs ?? 5e3);
    this.watchdogIntervalMs = Math.max(50, options.watchdogIntervalMs ?? 1e3);
    this.heartbeatIntervalMs = Math.max(500, options.heartbeatIntervalMs ?? 2e4);
    this.connectTimeoutMs = Math.max(200, options.connectTimeoutMs ?? 1e4);
    this.nextRetryDelayMs = this.initialRetryDelayMs;
    this.onOpenCb = options.onOpen;
    this.onMessageCb = options.onMessage;
    this.onHeartbeatCb = options.onHeartbeat;
    this.onErrorCb = options.onError;
    this.onSeveredTooLongCb = options.onSeveredTooLong;
    this.onRecoverCb = options.onRecover;
  }
  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    const now = Date.now();
    this.severedSince = now;
    this.isSeveredTooLong = false;
    this.startWatchdog();
    this.connect();
  }
  stop() {
    this.isRunning = false;
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    this.clearWatchdogTimer();
    this.cleanupSocket(true);
    this.status = "DISCONNECTED";
    this.connectingStartedAt = null;
    this.severedSince = null;
    this.isSeveredTooLong = false;
    this.retryAttempt = 0;
    this.nextRetryDelayMs = this.initialRetryDelayMs;
  }
  isActive() {
    return this.isRunning;
  }
  getReadyState() {
    return this.ws ? this.ws.readyState : null;
  }
  getCurrentSocket() {
    return this.ws;
  }
  safeSend(data) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_READY_STATE.OPEN) {
      const stateLabel = ws ? ws.readyState : "null";
      this.handleSocketError(
        new Error(`WebSocket send aborted (${this.provider}): readyState=${stateLabel} is not OPEN`),
        "send"
      );
      return false;
    }
    try {
      ws.send(data, (err) => {
        if (err) {
          this.handleSocketError(err, "send");
        }
      });
      return true;
    } catch (err) {
      this.handleSocketError(err instanceof Error ? err : new Error(String(err)), "send");
      return false;
    }
  }
  /**
   * Evaluates socket readyState & severed duration. Called automatically by the watchdog
   * and can also be invoked synchronously for immediate health checks.
   */
  evaluateHealth(now = Date.now()) {
    if (!this.isRunning) {
      return this.getMetrics(now);
    }
    const readyState = this.ws ? this.ws.readyState : null;
    if (readyState !== WS_READY_STATE.OPEN) {
      if (this.severedSince === null) {
        this.severedSince = now;
      }
      if (this.ws && readyState === WS_READY_STATE.CONNECTING && this.connectingStartedAt !== null && now - this.connectingStartedAt > this.connectTimeoutMs) {
        this.handleSocketError(
          new Error(`WebSocket handshake timeout (${this.provider}) after ${now - this.connectingStartedAt}ms`),
          "watchdog"
        );
      } else if (!this.reconnectTimer && (!this.ws || readyState === WS_READY_STATE.CLOSING || readyState === WS_READY_STATE.CLOSED)) {
        this.status = "RECONNECTING";
        this.scheduleReconnect();
      }
      const severedDurationMs = Math.max(0, now - (this.severedSince ?? now));
      if (severedDurationMs > this.severedThresholdMs) {
        this.isSeveredTooLong = true;
        try {
          this.onSeveredTooLongCb?.({
            provider: this.provider,
            severedSince: this.severedSince ?? now,
            severedDurationMs,
            lastError: this.lastError
          });
        } catch {
        }
      }
    } else {
      this.severedSince = null;
      this.isSeveredTooLong = false;
    }
    return this.getMetrics(now);
  }
  getMetrics(now = Date.now()) {
    const readyState = this.ws ? this.ws.readyState : null;
    const isSevered = this.isRunning && readyState !== WS_READY_STATE.OPEN;
    const severedDurationMs = isSevered && this.severedSince !== null ? Math.max(0, now - this.severedSince) : 0;
    return {
      provider: this.provider,
      status: this.status,
      readyState,
      retryAttempt: this.retryAttempt,
      nextRetryDelayMs: this.nextRetryDelayMs,
      totalErrors: this.totalErrors,
      totalReconnects: this.totalReconnects,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      lastOpenAt: this.lastOpenAt,
      lastMessageAt: this.lastMessageAt,
      severedSince: isSevered ? this.severedSince : null,
      severedDurationMs,
      isSeveredTooLong: isSevered && (this.isSeveredTooLong || severedDurationMs > this.severedThresholdMs)
    };
  }
  computeBackoffDelay(attempt = this.retryAttempt) {
    const raw = this.initialRetryDelayMs * Math.pow(this.backoffMultiplier, Math.max(0, attempt));
    return Math.min(Math.round(raw), this.maxRetryDelayMs);
  }
  connect() {
    if (!this.isRunning) return;
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    this.cleanupSocket(true);
    const now = Date.now();
    this.status = this.retryAttempt > 0 ? "RECONNECTING" : "CONNECTING";
    this.connectingStartedAt = now;
    if (this.severedSince === null) {
      this.severedSince = now;
    }
    let ws;
    try {
      const url = this.urlFactory();
      ws = this.socketFactory(url);
      this.ws = ws;
    } catch (err) {
      this.handleSocketError(
        err instanceof Error ? err : new Error(err?.message || `Failed to initialize ${this.provider} WebSocket`),
        "connect"
      );
      return;
    }
    this.attachSocketListeners(ws);
    if (ws.readyState === WS_READY_STATE.CLOSING || ws.readyState === WS_READY_STATE.CLOSED) {
      this.handleSocketError(
        new Error(`WebSocket (${this.provider}) initialized in non-OPEN readyState=${ws.readyState}`),
        "connect"
      );
    }
  }
  attachSocketListeners(ws) {
    ws.on("open", () => {
      if (this.ws !== ws) return;
      if (!this.isRunning) {
        this.cleanupSocket(true);
        return;
      }
      const now = Date.now();
      const wasSevered = this.severedSince !== null;
      this.status = "CONNECTED";
      this.connectingStartedAt = null;
      this.lastOpenAt = now;
      this.lastMessageAt = now;
      this.lastError = null;
      this.retryAttempt = 0;
      this.nextRetryDelayMs = this.initialRetryDelayMs;
      this.severedSince = null;
      this.isSeveredTooLong = false;
      this.clearReconnectTimer();
      this.startHeartbeat(ws);
      try {
        this.onOpenCb?.(ws);
      } catch (err) {
        this.handleSocketError(err instanceof Error ? err : new Error(String(err)), "socket");
        return;
      }
      if (wasSevered) {
        try {
          this.onRecoverCb?.({ provider: this.provider, timestamp: now });
        } catch {
        }
      }
    });
    ws.on("message", (data) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      try {
        this.onMessageCb?.(data);
      } catch (err) {
        this.handleSocketError(err instanceof Error ? err : new Error(String(err)), "socket");
      }
    });
    ws.on("unexpected-response", (_req, res) => {
      if (this.ws !== ws) return;
      const statusCode = res?.statusCode ?? "unknown";
      try {
        res?.resume?.();
      } catch {
      }
      this.handleSocketError(
        new Error(`Unexpected HTTP ${statusCode} response from ${this.provider} stream`),
        "unexpected-response"
      );
    });
    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      const normalized = err instanceof Error ? err : new Error(err?.message || `${this.provider} WebSocket error`);
      this.handleSocketError(normalized, "socket");
    });
    ws.on("close", (code, reason) => {
      if (this.ws !== ws) return;
      this.clearHeartbeatTimer();
      this.connectingStartedAt = null;
      this.ws = null;
      if (!this.isRunning) {
        this.status = "DISCONNECTED";
        return;
      }
      if (this.severedSince === null) {
        this.severedSince = Date.now();
      }
      if (!this.lastError && code && code !== 1e3) {
        const reasonStr = reason ? reason.toString() : "";
        this.lastError = `Socket closed (code ${code}${reasonStr ? `: ${reasonStr}` : ""})`;
      }
      this.status = "RECONNECTING";
      this.scheduleReconnect();
    });
  }
  handleSocketError(err, phase) {
    const now = Date.now();
    const readyState = this.ws ? this.ws.readyState : null;
    this.totalErrors += 1;
    this.lastError = err.message || `${this.provider} WebSocket error`;
    this.lastErrorAt = now;
    this.connectingStartedAt = null;
    if (this.severedSince === null) {
      this.severedSince = now;
    }
    const severedDurationMs = Math.max(0, now - this.severedSince);
    try {
      this.onErrorCb?.(err, {
        phase,
        readyState,
        attempt: this.retryAttempt,
        severedDurationMs,
        timestamp: now
      });
    } catch {
    }
    this.clearHeartbeatTimer();
    if (this.ws && (phase !== "send" || this.ws.readyState !== WS_READY_STATE.OPEN)) {
      this.cleanupSocket(true);
    }
    if (!this.isRunning) {
      this.status = "DISCONNECTED";
      return;
    }
    this.status = "RECONNECTING";
    if (!this.ws || this.ws.readyState !== WS_READY_STATE.OPEN) {
      this.scheduleReconnect();
    }
  }
  scheduleReconnect() {
    if (!this.isRunning || this.reconnectTimer) return;
    if (this.ws && this.ws.readyState === WS_READY_STATE.OPEN) return;
    const delayMs = this.computeBackoffDelay(this.retryAttempt);
    this.retryAttempt += 1;
    this.totalReconnects += 1;
    this.nextRetryDelayMs = this.computeBackoffDelay(this.retryAttempt);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }
  startHeartbeat(ws) {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isRunning || this.ws !== ws) return;
      if (ws.readyState !== WS_READY_STATE.OPEN) {
        this.handleSocketError(
          new Error(`Heartbeat detected non-OPEN readyState=${ws.readyState} for ${this.provider}`),
          "heartbeat"
        );
        return;
      }
      try {
        if (this.onHeartbeatCb) {
          this.onHeartbeatCb(ws);
        } else if (typeof ws.ping === "function") {
          ws.ping();
        }
      } catch (err) {
        this.handleSocketError(err instanceof Error ? err : new Error(String(err)), "heartbeat");
      }
    }, this.heartbeatIntervalMs);
  }
  startWatchdog() {
    this.clearWatchdogTimer();
    this.watchdogTimer = setInterval(() => {
      this.evaluateHealth(Date.now());
    }, this.watchdogIntervalMs);
  }
  cleanupSocket(terminate) {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      ws.removeAllListeners?.();
    } catch {
    }
    if (terminate && ws.readyState !== WS_READY_STATE.CLOSED) {
      try {
        if (typeof ws.terminate === "function") {
          ws.terminate();
        } else if (typeof ws.close === "function") {
          ws.close();
        }
      } catch {
      }
    }
  }
  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
  clearHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
  clearWatchdogTimer() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }
};

// src/server/workers/binanceWsHandler.ts
var BinanceWsHandler = class {
  constructor(symbols, options) {
    this.symbols = [
      "btcusdt",
      "ethusdt",
      "solusdt",
      "bnbusdt",
      "dogeusdt",
      "xrpusdt",
      "adausdt",
      "avaxusdt",
      "linkusdt"
    ];
    this.lastMessageTime = 0;
    this.lastLatencyMs = 35;
    this.onTickerCallbacks = /* @__PURE__ */ new Set();
    this.onSeveredCallbacks = /* @__PURE__ */ new Set();
    if (symbols && symbols.length > 0) {
      this.symbols = symbols.map((s) => s.toLowerCase().replace(/[-_/]/g, ""));
    }
    this.middleware = new WsClientMiddleware({
      provider: "binance",
      urlFactory: () => {
        const streamNames = this.symbols.map((s) => `${s}@ticker`).join("/");
        return `wss://stream.binance.com:9443/stream?streams=${streamNames}`;
      },
      socketFactory: options?.socketFactory,
      initialRetryDelayMs: options?.initialRetryDelayMs ?? 1e3,
      backoffMultiplier: options?.backoffMultiplier ?? 2,
      maxRetryDelayMs: options?.maxRetryDelayMs ?? 3e4,
      severedThresholdMs: options?.severedThresholdMs ?? 5e3,
      watchdogIntervalMs: options?.watchdogIntervalMs ?? 1e3,
      heartbeatIntervalMs: options?.heartbeatIntervalMs ?? 3e4,
      connectTimeoutMs: options?.connectTimeoutMs ?? 8e3,
      onOpen: () => {
        this.lastMessageTime = Date.now();
      },
      onMessage: (data) => {
        this.lastMessageTime = Date.now();
        try {
          const parsed = JSON.parse(data.toString());
          const payload = parsed.data || parsed;
          this.handleRawTicker(payload);
        } catch {
        }
      },
      onHeartbeat: (ws) => {
        if (ws.readyState === WS_READY_STATE.OPEN && typeof ws.ping === "function") {
          ws.ping();
        }
      },
      onSeveredTooLong: (event) => {
        for (const cb of this.onSeveredCallbacks) {
          try {
            cb(event);
          } catch {
          }
        }
      }
    });
  }
  onTicker(cb) {
    this.onTickerCallbacks.add(cb);
  }
  removeTickerListener(cb) {
    this.onTickerCallbacks.delete(cb);
  }
  onSevered(cb) {
    this.onSeveredCallbacks.add(cb);
  }
  removeSeveredListener(cb) {
    this.onSeveredCallbacks.delete(cb);
  }
  getMiddleware() {
    return this.middleware;
  }
  evaluateConnectionHealth(now = Date.now()) {
    return this.middleware.evaluateHealth(now);
  }
  getStatus() {
    const metrics = this.middleware.getMetrics();
    return {
      provider: "binance",
      status: metrics.status,
      readyState: metrics.readyState,
      endpoint: `wss://stream.binance.com:9443/stream?streams=${this.symbols.map((s) => `${s}@ticker`).join("/")}`,
      symbolsTracked: this.symbols,
      lastMessageTime: this.lastMessageTime,
      latencyMs: this.lastLatencyMs,
      lastError: metrics.lastError,
      retryAttempt: metrics.retryAttempt,
      nextRetryDelayMs: metrics.nextRetryDelayMs,
      totalErrors: metrics.totalErrors,
      severedSince: metrics.severedSince,
      severedDurationMs: metrics.severedDurationMs,
      isSeveredTooLong: metrics.isSeveredTooLong,
      fallbackActive: false
    };
  }
  start() {
    this.middleware.start();
  }
  stop() {
    this.middleware.stop();
  }
  handleRawTicker(p) {
    if (!p || !p.s) return;
    const sym = String(p.s).toUpperCase();
    const rawLast = parseFloat(p.c);
    const rawBid = parseFloat(p.b);
    const rawAsk = parseFloat(p.a);
    const hasLast = Number.isFinite(rawLast) && rawLast > 0;
    const hasBid = Number.isFinite(rawBid) && rawBid > 0;
    const hasAsk = Number.isFinite(rawAsk) && rawAsk > 0;
    if (!hasLast && (!hasBid || !hasAsk)) return;
    const lastPrice = hasLast ? rawLast : (rawBid + rawAsk) / 2;
    const bidPrice = hasBid ? rawBid : lastPrice;
    const askPrice = hasAsk ? rawAsk : lastPrice;
    if (!Number.isFinite(lastPrice) || !Number.isFinite(bidPrice) || !Number.isFinite(askPrice)) return;
    if (lastPrice <= 0 || bidPrice <= 0 || askPrice <= 0) return;
    const rawQuoteVol = parseFloat(p.q);
    const rawBaseVol = parseFloat(p.v);
    const volume24h = Number.isFinite(rawQuoteVol) && rawQuoteVol >= 0 ? rawQuoteVol : Number.isFinite(rawBaseVol) && rawBaseVol >= 0 ? rawBaseVol * lastPrice : 0;
    const rawHigh = parseFloat(p.h);
    const rawLow = parseFloat(p.l);
    const now = Date.now();
    const eventTime = Number(p.E || p.T || 0);
    const latency = eventTime > 0 ? Math.max(1, now - eventTime) : 22;
    this.lastLatencyMs = latency;
    const ticker = {
      provider: "binance",
      symbol: sym,
      bidPrice,
      askPrice,
      lastPrice,
      volume24h,
      high24h: Number.isFinite(rawHigh) && rawHigh > 0 ? rawHigh : void 0,
      low24h: Number.isFinite(rawLow) && rawLow > 0 ? rawLow : void 0,
      timestamp: now,
      latencyMs: latency
    };
    for (const cb of this.onTickerCallbacks) {
      try {
        cb(ticker);
      } catch {
      }
    }
  }
};

// src/server/workers/bybitWsHandler.ts
var BybitWsHandler = class {
  constructor(symbols, options) {
    this.url = "wss://stream.bybit.com/v5/public/spot";
    this.symbols = [
      "BTCUSDT",
      "ETHUSDT",
      "SOLUSDT",
      "BNBUSDT",
      "DOGEUSDT",
      "XRPUSDT",
      "ADAUSDT",
      "AVAXUSDT",
      "LINKUSDT"
    ];
    this.lastMessageTime = 0;
    this.lastLatencyMs = 42;
    this.onTickerCallbacks = /* @__PURE__ */ new Set();
    this.onSeveredCallbacks = /* @__PURE__ */ new Set();
    this.symbolSnapshots = /* @__PURE__ */ new Map();
    if (symbols && symbols.length > 0) {
      this.symbols = symbols.map((s) => s.toUpperCase().replace(/[-_/]/g, ""));
    }
    this.middleware = new WsClientMiddleware({
      provider: "bybit",
      urlFactory: () => this.url,
      socketFactory: options?.socketFactory,
      initialRetryDelayMs: options?.initialRetryDelayMs ?? 1e3,
      backoffMultiplier: options?.backoffMultiplier ?? 2,
      maxRetryDelayMs: options?.maxRetryDelayMs ?? 3e4,
      severedThresholdMs: options?.severedThresholdMs ?? 5e3,
      watchdogIntervalMs: options?.watchdogIntervalMs ?? 1e3,
      heartbeatIntervalMs: options?.heartbeatIntervalMs ?? 2e4,
      connectTimeoutMs: options?.connectTimeoutMs ?? 8e3,
      onOpen: () => {
        this.lastMessageTime = Date.now();
        this.symbolSnapshots.clear();
        const subscribeMsg = {
          op: "subscribe",
          args: this.symbols.map((sym) => `tickers.${sym}`)
        };
        this.middleware.safeSend(JSON.stringify(subscribeMsg));
      },
      onMessage: (data) => {
        this.lastMessageTime = Date.now();
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed.topic && parsed.topic.startsWith("tickers.") && parsed.data) {
            this.handleBybitTicker(parsed.data, parsed.ts);
          }
        } catch {
        }
      },
      onHeartbeat: (ws) => {
        if (ws.readyState === WS_READY_STATE.OPEN) {
          this.middleware.safeSend(JSON.stringify({ op: "ping" }));
        }
      },
      onSeveredTooLong: (event) => {
        for (const cb of this.onSeveredCallbacks) {
          try {
            cb(event);
          } catch {
          }
        }
      }
    });
  }
  onTicker(cb) {
    this.onTickerCallbacks.add(cb);
  }
  removeTickerListener(cb) {
    this.onTickerCallbacks.delete(cb);
  }
  onSevered(cb) {
    this.onSeveredCallbacks.add(cb);
  }
  removeSeveredListener(cb) {
    this.onSeveredCallbacks.delete(cb);
  }
  getMiddleware() {
    return this.middleware;
  }
  evaluateConnectionHealth(now = Date.now()) {
    return this.middleware.evaluateHealth(now);
  }
  getStatus() {
    const metrics = this.middleware.getMetrics();
    return {
      provider: "bybit",
      status: metrics.status,
      readyState: metrics.readyState,
      endpoint: this.url,
      symbolsTracked: this.symbols,
      lastMessageTime: this.lastMessageTime,
      latencyMs: this.lastLatencyMs,
      lastError: metrics.lastError,
      retryAttempt: metrics.retryAttempt,
      nextRetryDelayMs: metrics.nextRetryDelayMs,
      totalErrors: metrics.totalErrors,
      severedSince: metrics.severedSince,
      severedDurationMs: metrics.severedDurationMs,
      isSeveredTooLong: metrics.isSeveredTooLong,
      fallbackActive: false
    };
  }
  start() {
    this.middleware.start();
  }
  stop() {
    this.middleware.stop();
  }
  handleBybitTicker(d, ts) {
    if (!d || !d.symbol) return;
    const sym = String(d.symbol).toUpperCase();
    const prev = this.symbolSnapshots.get(sym) || {};
    const parsedLast = parseFloat(d.lastPrice);
    const parsedBid = parseFloat(d.bid1Price);
    const parsedAsk = parseFloat(d.ask1Price);
    const parsedTurnover = parseFloat(d.turnover24h);
    const parsedBaseVol = parseFloat(d.volume24h);
    const parsedHigh = parseFloat(d.highPrice24h);
    const parsedLow = parseFloat(d.lowPrice24h);
    const lastPriceCandidate = Number.isFinite(parsedLast) && parsedLast > 0 ? parsedLast : prev.lastPrice;
    const bidCandidate = Number.isFinite(parsedBid) && parsedBid > 0 ? parsedBid : prev.bidPrice;
    const askCandidate = Number.isFinite(parsedAsk) && parsedAsk > 0 ? parsedAsk : prev.askPrice;
    const lastPrice = lastPriceCandidate && lastPriceCandidate > 0 ? lastPriceCandidate : bidCandidate && askCandidate ? (bidCandidate + askCandidate) / 2 : 0;
    const bidPrice = bidCandidate && bidCandidate > 0 ? bidCandidate : lastPrice;
    const askPrice = askCandidate && askCandidate > 0 ? askCandidate : lastPrice;
    if (!Number.isFinite(lastPrice) || !Number.isFinite(bidPrice) || !Number.isFinite(askPrice)) return;
    if (lastPrice <= 0 || bidPrice <= 0 || askPrice <= 0) return;
    const volume24h = Number.isFinite(parsedTurnover) && parsedTurnover >= 0 ? parsedTurnover : Number.isFinite(parsedBaseVol) && parsedBaseVol >= 0 ? parsedBaseVol * lastPrice : prev.volume24h ?? 0;
    const high24h = Number.isFinite(parsedHigh) && parsedHigh > 0 ? parsedHigh : prev.high24h;
    const low24h = Number.isFinite(parsedLow) && parsedLow > 0 ? parsedLow : prev.low24h;
    this.symbolSnapshots.set(sym, {
      lastPrice,
      bidPrice,
      askPrice,
      volume24h,
      high24h,
      low24h
    });
    const now = Date.now();
    const latency = ts && Number.isFinite(Number(ts)) ? Math.max(1, now - Number(ts)) : 28;
    this.lastLatencyMs = latency;
    const ticker = {
      provider: "bybit",
      symbol: sym,
      bidPrice,
      askPrice,
      lastPrice,
      volume24h,
      high24h,
      low24h,
      timestamp: now,
      latencyMs: latency
    };
    for (const cb of this.onTickerCallbacks) {
      try {
        cb(ticker);
      } catch {
      }
    }
  }
};

// src/server/workers/coinGeckoUsdtService.ts
var DEFAULT_COINGECKO_URL = "https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=idr,usd&include_last_updated_at=true";
var CoinGeckoUsdtService = class {
  constructor(options) {
    this.lastQuote = null;
    this.lastFetchAt = null;
    this.lastError = null;
    this.consecutiveErrors = 0;
    this.nextRetryAt = null;
    this.inFlightPromise = null;
    this.fetchFn = options?.fetchFn || fetch;
    this.endpointUrl = options?.endpointUrl || DEFAULT_COINGECKO_URL;
    this.timeoutMs = Math.max(1e3, options?.timeoutMs ?? 5e3);
    this.minRefreshIntervalMs = Math.max(1e3, options?.minRefreshIntervalMs ?? 3e4);
    this.backoffMs = Math.max(5e3, options?.backoffMs ?? 12e4);
  }
  getLatestQuote() {
    return this.lastQuote ? { ...this.lastQuote } : null;
  }
  getStatus() {
    const now = Date.now();
    let status = "IDLE";
    if (this.nextRetryAt && now < this.nextRetryAt) {
      status = "BACKOFF";
    } else if (this.lastError && !this.lastQuote) {
      status = "ERROR";
    } else if (this.lastQuote) {
      status = "ACTIVE";
    }
    return {
      provider: "coingecko",
      status,
      lastQuote: this.getLatestQuote(),
      lastFetchAt: this.lastFetchAt,
      lastError: this.lastError,
      consecutiveErrors: this.consecutiveErrors,
      nextRetryAt: this.nextRetryAt
    };
  }
  /**
   * Fetches latest Tether (USDT) price in IDR & USD from CoinGecko public API.
   * Respects minRefreshIntervalMs & rate-limit backoff, and keeps the last valid
   * quote cached if CoinGecko temporarily errors.
   */
  async fetchUsdtPrice(force = false) {
    const now = Date.now();
    if (this.nextRetryAt && now < this.nextRetryAt) {
      return this.getLatestQuote();
    }
    if (!force && this.lastQuote && this.lastFetchAt && now - this.lastFetchAt < this.minRefreshIntervalMs) {
      return this.getLatestQuote();
    }
    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }
    this.inFlightPromise = this.performFetch().finally(() => {
      this.inFlightPromise = null;
    });
    return this.inFlightPromise;
  }
  async performFetch() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(this.endpointUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "SilentSmileExchange/1.0"
        },
        signal: controller.signal
      });
      this.lastFetchAt = Date.now();
      if (response.status === 429) {
        this.consecutiveErrors += 1;
        this.lastError = "CoinGecko rate limited (HTTP 429)";
        this.nextRetryAt = Date.now() + this.backoffMs;
        return this.getLatestQuote();
      }
      if (!response.ok) {
        this.consecutiveErrors += 1;
        this.lastError = `CoinGecko HTTP ${response.status}`;
        if (this.consecutiveErrors >= 3) {
          this.nextRetryAt = Date.now() + this.backoffMs;
        }
        return this.getLatestQuote();
      }
      const payload = await response.json();
      const tether = payload?.tether;
      const rawIdr = Number(tether?.idr);
      const rawUsd = Number(tether?.usd);
      const rawUpdatedSec = Number(tether?.last_updated_at);
      if (!Number.isFinite(rawIdr) || rawIdr < 1e4 || rawIdr > 25e3) {
        this.consecutiveErrors += 1;
        this.lastError = `Invalid CoinGecko USDT/IDR price: ${tether?.idr}`;
        return this.getLatestQuote();
      }
      const validUsd = Number.isFinite(rawUsd) && rawUsd >= 0.5 && rawUsd <= 1.5 ? rawUsd : 1;
      const now = Date.now();
      const lastUpdated = Number.isFinite(rawUpdatedSec) && rawUpdatedSec > 0 ? rawUpdatedSec * 1e3 : now;
      this.lastQuote = {
        idrPrice: Math.round(rawIdr * 100) / 100,
        usdPrice: Math.round(validUsd * 1e4) / 1e4,
        lastUpdated,
        fetchedAt: now
      };
      this.lastError = null;
      this.consecutiveErrors = 0;
      this.nextRetryAt = null;
      return this.getLatestQuote();
    } catch (err) {
      this.lastFetchAt = Date.now();
      this.consecutiveErrors += 1;
      this.lastError = err?.name === "AbortError" ? "CoinGecko request timeout" : err?.message || "CoinGecko fetch error";
      if (this.consecutiveErrors >= 3) {
        this.nextRetryAt = Date.now() + Math.min(this.backoffMs, 6e4);
      }
      return this.getLatestQuote();
    } finally {
      clearTimeout(timer);
    }
  }
};

// src/server/workers/priceAggregatorWorker.ts
var PriceAggregatorWorker = class {
  constructor(binanceHandler, bybitHandler, options) {
    this.latestBinance = /* @__PURE__ */ new Map();
    this.latestBybit = /* @__PURE__ */ new Map();
    this.aggregatedCache = /* @__PURE__ */ new Map();
    this.listeners = /* @__PURE__ */ new Set();
    this.clearedListeners = /* @__PURE__ */ new Set();
    this.fxRate = {
      source: "BANK_INDONESIA",
      usdtIdrRate: 16250,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 864e5,
      updatedBy: "system",
      isStale: false
    };
    this.aggregationInterval = null;
    this.coinGeckoInterval = null;
    this.isRunning = false;
    this.clearedAggregatesCount = 0;
    this.lastClearedAt = null;
    this.binanceHandler = binanceHandler || new BinanceWsHandler();
    this.bybitHandler = bybitHandler || new BybitWsHandler();
    this.coinGeckoService = options?.coinGeckoService || new CoinGeckoUsdtService();
    this.staleThresholdMs = Math.max(100, options?.staleThresholdMs ?? 5e3);
    this.coinGeckoPollIntervalMs = Math.max(5e3, options?.coinGeckoPollIntervalMs ?? 6e4);
    this.binanceHandler.onTicker((ticker) => {
      this.latestBinance.set(ticker.symbol, ticker);
      this.recalculateSymbol(ticker.symbol);
    });
    this.bybitHandler.onTicker((ticker) => {
      this.latestBybit.set(ticker.symbol, ticker);
      this.recalculateSymbol(ticker.symbol);
    });
    this.binanceHandler.onSevered?.(() => {
      this.clearStaleAggregatesForProvider("binance", Date.now());
    });
    this.bybitHandler.onSevered?.(() => {
      this.clearStaleAggregatesForProvider("bybit", Date.now());
    });
  }
  onPriceUpdate(cb) {
    this.listeners.add(cb);
  }
  removePriceListener(cb) {
    this.listeners.delete(cb);
  }
  onAggregatesCleared(cb) {
    this.clearedListeners.add(cb);
  }
  removeAggregatesClearedListener(cb) {
    this.clearedListeners.delete(cb);
  }
  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.binanceHandler.start();
    this.bybitHandler.start();
    void this.refreshUsdtFromCoinGecko(true);
    this.coinGeckoInterval = setInterval(() => {
      void this.refreshUsdtFromCoinGecko(false);
    }, this.coinGeckoPollIntervalMs);
    this.aggregationInterval = setInterval(() => {
      this.recalculateAll();
    }, 1e3);
  }
  stop() {
    this.isRunning = false;
    if (this.aggregationInterval) {
      clearInterval(this.aggregationInterval);
      this.aggregationInterval = null;
    }
    if (this.coinGeckoInterval) {
      clearInterval(this.coinGeckoInterval);
      this.coinGeckoInterval = null;
    }
    this.binanceHandler.stop();
    this.bybitHandler.stop();
  }
  /**
   * Fetches latest USDT price from CoinGecko as automatic fallback when Binance/Bybit
   * lacks direct USDT/IDR quotes and no active manual admin override is configured.
   */
  async refreshUsdtFromCoinGecko(force = false) {
    const quote = await this.coinGeckoService.fetchUsdtPrice(force);
    const now = Date.now();
    if (quote && quote.idrPrice > 0) {
      const hasActiveManualAdmin = this.fxRate.source === "MANUAL_ADMIN" && now <= this.fxRate.expiresAt;
      if (!hasActiveManualAdmin) {
        this.fxRate = {
          source: "COINGECKO_FEED",
          usdtIdrRate: Math.round(quote.idrPrice),
          lastUpdated: quote.lastUpdated || now,
          expiresAt: now + 36e5,
          updatedBy: "coingecko_fallback",
          isStale: false
        };
      }
      this.syncUsdtFallbackAggregates(now);
    }
    return this.getFxRate();
  }
  setFxRate(newRate, source = "MANUAL_ADMIN", updatedBy = "admin") {
    this.fxRate = {
      source,
      usdtIdrRate: newRate,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 864e5,
      updatedBy,
      isStale: false
    };
    this.recalculateAll();
  }
  getFxRate() {
    const isStale = Date.now() > this.fxRate.expiresAt;
    return { ...this.fxRate, isStale };
  }
  getAggregatedPrice(symbol) {
    const cleanSym = symbol.toUpperCase().replace(/[-_/]/g, "");
    return this.aggregatedCache.get(cleanSym);
  }
  getAllAggregatedPrices() {
    return Array.from(this.aggregatedCache.values());
  }
  getFeedHealth() {
    return {
      binance: this.binanceHandler.getStatus(),
      bybit: this.bybitHandler.getStatus(),
      coinGecko: this.coinGeckoService.getStatus(),
      activeSymbolsCount: this.aggregatedCache.size,
      fxRate: this.getFxRate(),
      staleThresholdMs: this.staleThresholdMs,
      clearedAggregatesCount: this.clearedAggregatesCount,
      lastClearedAt: this.lastClearedAt
    };
  }
  /**
   * Clears all cached price ticks and recomputes/purges stale aggregated entries
   * for a provider whose WebSocket connection has been severed beyond the threshold.
   */
  clearStaleAggregatesForProvider(provider, now = Date.now()) {
    const tickerMap = provider === "binance" ? this.latestBinance : this.latestBybit;
    const affectedSymbols = new Set(tickerMap.keys());
    for (const [sym, agg] of this.aggregatedCache.entries()) {
      if (agg.primaryProvider === provider || agg.secondaryProvider === provider) {
        affectedSymbols.add(sym);
      }
    }
    if (affectedSymbols.size === 0) return 0;
    tickerMap.clear();
    const clearedSymbols = [];
    for (const sym of affectedSymbols) {
      const existed = this.aggregatedCache.has(sym);
      this.recalculateSymbol(sym, now);
      if (existed && !this.aggregatedCache.has(sym)) {
        clearedSymbols.push(sym);
      }
    }
    if (clearedSymbols.length > 0) {
      this.clearedAggregatesCount += clearedSymbols.length;
      this.lastClearedAt = now;
      for (const cb of this.clearedListeners) {
        try {
          cb({ symbols: clearedSymbols, provider, timestamp: now });
        } catch {
        }
      }
    }
    return clearedSymbols.length;
  }
  /**
   * Evaluates provider WebSocket health and clears stale price aggregates whenever
   * a connection remains severed (non-OPEN) for more than maxAgeMs (default 5000ms).
   */
  clearStaleAggregates(maxAgeMs = this.staleThresholdMs, now = Date.now()) {
    this.binanceHandler.evaluateConnectionHealth?.(now);
    this.bybitHandler.evaluateConnectionHealth?.(now);
    const binanceStatus = this.binanceHandler.getStatus();
    const bybitStatus = this.bybitHandler.getStatus();
    let totalCleared = 0;
    if (binanceStatus.isSeveredTooLong || binanceStatus.severedDurationMs > maxAgeMs) {
      totalCleared += this.clearStaleAggregatesForProvider("binance", now);
    }
    if (bybitStatus.isSeveredTooLong || bybitStatus.severedDurationMs > maxAgeMs) {
      totalCleared += this.clearStaleAggregatesForProvider("bybit", now);
    }
    const affected = /* @__PURE__ */ new Set();
    if (binanceStatus.status !== "CONNECTED") {
      for (const [sym, ticker] of this.latestBinance.entries()) {
        if (now - ticker.timestamp > maxAgeMs) {
          this.latestBinance.delete(sym);
          affected.add(sym);
        }
      }
    }
    if (bybitStatus.status !== "CONNECTED") {
      for (const [sym, ticker] of this.latestBybit.entries()) {
        if (now - ticker.timestamp > maxAgeMs) {
          this.latestBybit.delete(sym);
          affected.add(sym);
        }
      }
    }
    for (const [sym, agg] of this.aggregatedCache.entries()) {
      if (agg.primaryProvider === "internal" || agg.primaryProvider === "coingecko" || agg.primaryProvider === "manual") {
        continue;
      }
      if (!this.latestBinance.has(sym) && !this.latestBybit.has(sym) && now - agg.lastUpdated > maxAgeMs) {
        affected.add(sym);
      }
    }
    const extraCleared = [];
    for (const sym of affected) {
      const existed = this.aggregatedCache.has(sym);
      this.recalculateSymbol(sym, now);
      if (existed && !this.aggregatedCache.has(sym)) {
        extraCleared.push(sym);
      }
    }
    if (extraCleared.length > 0) {
      totalCleared += extraCleared.length;
      this.clearedAggregatesCount += extraCleared.length;
      this.lastClearedAt = now;
      for (const cb of this.clearedListeners) {
        try {
          cb({ symbols: extraCleared, timestamp: now });
        } catch {
        }
      }
    }
    return totalCleared;
  }
  recalculateSymbol(symbol, now = Date.now()) {
    const cleanSym = symbol.toUpperCase().replace(/[-_/]/g, "");
    const binance = this.latestBinance.get(cleanSym);
    const bybit = this.latestBybit.get(cleanSym);
    if (!binance && !bybit) {
      this.aggregatedCache.delete(cleanSym);
      return;
    }
    let agg;
    if (binance && !bybit) {
      const isStale = now - binance.timestamp > 15e3;
      agg = {
        symbol: cleanSym,
        primaryPrice: binance.lastPrice,
        finalPrice: binance.lastPrice,
        bidPrice: binance.bidPrice,
        askPrice: binance.askPrice,
        spreadBps: Math.round((binance.askPrice - binance.bidPrice) / binance.lastPrice * 1e4),
        primaryProvider: "binance",
        confidenceScore: isStale ? 35 : 80,
        status: isStale ? "STALE" : "FRESH",
        lastUpdated: binance.timestamp,
        rejectionReason: isStale ? "Binance feed data age exceeded 15s threshold" : void 0,
        sourceCount: 1
      };
    } else if (!binance && bybit) {
      const isStale = now - bybit.timestamp > 15e3;
      agg = {
        symbol: cleanSym,
        primaryPrice: bybit.lastPrice,
        finalPrice: bybit.lastPrice,
        bidPrice: bybit.bidPrice,
        askPrice: bybit.askPrice,
        spreadBps: Math.round((bybit.askPrice - bybit.bidPrice) / bybit.lastPrice * 1e4),
        primaryProvider: "bybit",
        confidenceScore: isStale ? 35 : 80,
        status: isStale ? "STALE" : "FRESH",
        lastUpdated: bybit.timestamp,
        rejectionReason: isStale ? "Bybit feed data age exceeded 15s threshold" : void 0,
        sourceCount: 1
      };
    } else {
      const p1 = binance.lastPrice;
      const p2 = bybit.lastPrice;
      const avg = (p1 + p2) / 2;
      const deviationBps = Math.abs((p1 - p2) / avg) * 1e4;
      const maxAge = Math.max(now - binance.timestamp, now - bybit.timestamp);
      if (maxAge > 2e4) {
        agg = {
          symbol: cleanSym,
          primaryPrice: p1,
          secondaryPrice: p2,
          finalPrice: avg,
          bidPrice: Math.min(binance.bidPrice, bybit.bidPrice),
          askPrice: Math.max(binance.askPrice, bybit.askPrice),
          spreadBps: Math.round(deviationBps),
          primaryProvider: "binance",
          secondaryProvider: "bybit",
          confidenceScore: 30,
          status: "STALE",
          lastUpdated: Math.max(binance.timestamp, bybit.timestamp),
          rejectionReason: "Exceeded maximum allowable data age (>20s)",
          sourceCount: 2
        };
      } else if (deviationBps > 250) {
        agg = {
          symbol: cleanSym,
          primaryPrice: p1,
          secondaryPrice: p2,
          finalPrice: p1,
          // Default conservative
          bidPrice: binance.bidPrice,
          askPrice: binance.askPrice,
          spreadBps: Math.round(deviationBps),
          primaryProvider: "binance",
          secondaryProvider: "bybit",
          confidenceScore: 50,
          status: "DISPUTED",
          lastUpdated: Math.max(binance.timestamp, bybit.timestamp),
          rejectionReason: `Excessive deviation between Binance and Bybit: ${deviationBps.toFixed(1)} bps`,
          sourceCount: 2
        };
      } else {
        const rawFinal = p1 * 0.6 + p2 * 0.4;
        const factor = rawFinal < 10 ? 1e4 : 100;
        const finalPrice = Math.round(rawFinal * factor) / factor;
        const bidPrice = Math.round((binance.bidPrice * 0.6 + bybit.bidPrice * 0.4) * factor) / factor;
        const askPrice = Math.round((binance.askPrice * 0.6 + bybit.askPrice * 0.4) * factor) / factor;
        agg = {
          symbol: cleanSym,
          primaryPrice: p1,
          secondaryPrice: p2,
          finalPrice,
          bidPrice,
          askPrice,
          spreadBps: Math.round((askPrice - bidPrice) / finalPrice * 1e4),
          primaryProvider: "binance",
          secondaryProvider: "bybit",
          confidenceScore: 98,
          status: "FRESH",
          lastUpdated: Math.max(binance.timestamp, bybit.timestamp),
          sourceCount: 2
        };
      }
    }
    this.aggregatedCache.set(cleanSym, agg);
    for (const listener of this.listeners) {
      try {
        listener(agg);
      } catch {
      }
    }
  }
  syncUsdtFallbackAggregates(now = Date.now()) {
    const cgQuote = this.coinGeckoService.getLatestQuote();
    if (!this.latestBinance.has("USDTIDR") && !this.latestBybit.has("USDTIDR")) {
      const hasActiveManualAdmin = this.fxRate.source === "MANUAL_ADMIN" && now <= this.fxRate.expiresAt;
      const isCoinGecko = !hasActiveManualAdmin && (this.fxRate.source === "COINGECKO_FEED" || Boolean(cgQuote));
      const rate = hasActiveManualAdmin ? this.fxRate.usdtIdrRate : cgQuote ? Math.round(cgQuote.idrPrice) : this.fxRate.usdtIdrRate || 16250;
      const primaryProvider = hasActiveManualAdmin ? "manual" : isCoinGecko ? "coingecko" : "internal";
      const halfSpread = Math.max(1, Math.round(rate * 3e-4));
      const usdtIdrAgg = {
        symbol: "USDTIDR",
        primaryPrice: rate,
        finalPrice: rate,
        bidPrice: rate - halfSpread,
        askPrice: rate + halfSpread,
        spreadBps: 6,
        primaryProvider,
        confidenceScore: hasActiveManualAdmin ? 99 : isCoinGecko ? 92 : 80,
        status: this.getFxRate().isStale ? "STALE" : "FRESH",
        lastUpdated: cgQuote?.lastUpdated || this.fxRate.lastUpdated || now,
        sourceCount: 1
      };
      this.aggregatedCache.set("USDTIDR", usdtIdrAgg);
      for (const listener of this.listeners) {
        try {
          listener(usdtIdrAgg);
        } catch {
        }
      }
    }
    if (cgQuote && cgQuote.usdPrice > 0 && !this.latestBinance.has("USDTUSD") && !this.latestBybit.has("USDTUSD")) {
      const usd = cgQuote.usdPrice;
      const usdtUsdAgg = {
        symbol: "USDTUSD",
        primaryPrice: usd,
        finalPrice: usd,
        bidPrice: Math.round((usd - 3e-4) * 1e4) / 1e4,
        askPrice: Math.round((usd + 3e-4) * 1e4) / 1e4,
        spreadBps: 6,
        primaryProvider: "coingecko",
        confidenceScore: 92,
        status: now - cgQuote.fetchedAt > 3e5 ? "STALE" : "FRESH",
        lastUpdated: cgQuote.lastUpdated || now,
        sourceCount: 1
      };
      this.aggregatedCache.set("USDTUSD", usdtUsdAgg);
      for (const listener of this.listeners) {
        try {
          listener(usdtUsdAgg);
        } catch {
        }
      }
    }
  }
  recalculateAll() {
    const now = Date.now();
    this.clearStaleAggregates(this.staleThresholdMs, now);
    const symbols = /* @__PURE__ */ new Set([
      ...Array.from(this.latestBinance.keys()),
      ...Array.from(this.latestBybit.keys())
    ]);
    for (const sym of symbols) {
      this.recalculateSymbol(sym, now);
    }
    this.syncUsdtFallbackAggregates(now);
  }
};

// src/utils/formatters.ts
function safeRound(num, decimals = 8) {
  const factor = Math.pow(10, decimals);
  return Math.round((num + Number.EPSILON) * factor) / factor;
}

// src/simulation/quantLadder.ts
function resolveReferencePriceFromAggregate(agg, provider) {
  if (!agg || agg.status === "INVALID" || agg.status === "STALE") {
    return 0;
  }
  if (provider === "binance") {
    if (agg.primaryProvider === "binance" && agg.primaryPrice > 0) return agg.primaryPrice;
    if (agg.secondaryProvider === "binance" && (agg.secondaryPrice || 0) > 0) return agg.secondaryPrice;
    return 0;
  }
  if (provider === "bybit") {
    if (agg.primaryProvider === "bybit" && agg.primaryPrice > 0) return agg.primaryPrice;
    if (agg.secondaryProvider === "bybit" && (agg.secondaryPrice || 0) > 0) return agg.secondaryPrice;
    return 0;
  }
  return agg.finalPrice > 0 ? agg.finalPrice : 0;
}
function roundToPrecision(val, decimals) {
  const factor = Math.pow(10, Math.max(0, decimals));
  return Math.round(val * factor) / factor;
}
function buildQuantBotLadder(params) {
  const {
    bot,
    refCurrent: rawRefCurrent,
    fxRateIdr,
    pairLastPrice,
    amountDecimals,
    priceDecimals = 0,
    deterministic = false
  } = params;
  const refSym = bot.mapping?.referenceMarketSymbol || "BTCUSDT";
  const refCurrent = rawRefCurrent > 0 ? rawRefCurrent : bot.mapping?.referenceAnchorPrice > 0 ? bot.mapping.referenceAnchorPrice : 0;
  if (refCurrent <= 0) {
    return {
      refCurrent: 0,
      targetCalculatedMid: pairLastPrice > 0 ? pairLastPrice : 0,
      bestBid: 0,
      bestAsk: 0,
      effectiveSpreadBps: 0,
      bidLevels: [],
      askLevels: [],
      totalBidValue: 0,
      totalAskQty: 0,
      totalAskValue: 0,
      warning: `Menunggu feed WebSocket live untuk ${refSym} (${bot.mapping?.referenceProvider || "aggregated"})`
    };
  }
  const refAnchor = bot.mapping?.referenceAnchorPrice > 0 ? bot.mapping.referenceAnchorPrice : refCurrent;
  const targetAnchor = bot.mapping?.targetAnchorPrice > 0 ? bot.mapping.targetAnchorPrice : pairLastPrice;
  const beta = bot.mapping?.sensitivityBeta ?? 1;
  let targetMid = targetAnchor;
  const mode = bot.mapping?.mappingMode;
  const isDirectFeedMode = mode === "FX_CONVERTED_REFERENCE" || mode === "DIRECT_EQUIVALENT" || mode === "DIRECT_PRICE" || bot.mapping?.requiresFxConversion && mode !== "PERCENTAGE_RETURN" && mode !== "BETA_SCALED_RETURN";
  if (mode === "FX_CONVERTED_REFERENCE" || mode === "DIRECT_EQUIVALENT" || bot.mapping?.requiresFxConversion && mode !== "PERCENTAGE_RETURN" && mode !== "BETA_SCALED_RETURN") {
    targetMid = refSym === "USDTIDR" ? refCurrent : refCurrent * (fxRateIdr > 0 ? fxRateIdr : 16250);
  } else if (mode === "DIRECT_PRICE") {
    targetMid = refCurrent;
  } else {
    const refReturn = refAnchor > 0 ? (refCurrent - refAnchor) / refAnchor : 0;
    targetMid = targetAnchor * (1 + beta * refReturn);
  }
  if (!isDirectFeedMode && bot.mapping?.maxDeviationBps && bot.mapping.maxDeviationBps > 0 && targetAnchor > 0) {
    const maxDev = bot.mapping.maxDeviationBps / 1e4;
    targetMid = Math.min(targetAnchor * (1 + maxDev), Math.max(targetAnchor * (1 - maxDev), targetMid));
  }
  const minPriceStep = priceDecimals > 0 ? Math.pow(10, -priceDecimals) : 1;
  const tick = bot.riskProfile?.customTickSize && bot.riskProfile.customTickSize > 0 ? bot.riskProfile.customTickSize : minPriceStep;
  targetMid = Math.max(tick, roundToPrecision(Math.round(targetMid / tick) * tick, priceDecimals));
  const minSpr = Math.max(1, bot.depthConfig?.minSpreadBps ?? bot.targetSpreadBps ?? 15);
  const maxSpr = Math.max(minSpr, bot.depthConfig?.maxSpreadBps ?? Math.max(minSpr * 2, 60));
  const halfMinSpread = targetMid * (minSpr / 1e4) / 2;
  const bestBid = Math.max(
    tick,
    roundToPrecision(Math.floor((targetMid - halfMinSpread) / tick) * tick, priceDecimals)
  );
  const bestAsk = Math.max(
    roundToPrecision(bestBid + tick, priceDecimals),
    roundToPrecision(Math.ceil((targetMid + halfMinSpread) / tick) * tick, priceDecimals)
  );
  const minLot = bot.riskProfile?.minimumLotSize && bot.riskProfile.minimumLotSize > 0 ? bot.riskProfile.minimumLotSize : Math.pow(10, -Math.max(1, amountDecimals));
  const rawBaseQty = bot.depthConfig?.amountOrderLevel !== void 0 && bot.depthConfig.amountOrderLevel > 0 ? bot.depthConfig.amountOrderLevel : 0.05;
  const minLevelQty = bot.depthConfig?.minAmountOrderLevel !== void 0 && bot.depthConfig.minAmountOrderLevel > 0 ? bot.depthConfig.minAmountOrderLevel : minLot;
  const maxLevelQty = bot.depthConfig?.maxAmountOrderLevel !== void 0 && bot.depthConfig.maxAmountOrderLevel > 0 ? Math.max(minLevelQty, bot.depthConfig.maxAmountOrderLevel) : Math.max(minLevelQty, rawBaseQty * 10);
  const minOrderBid = Math.max(
    minLot,
    bot.depthConfig?.minOrderBid !== void 0 && bot.depthConfig.minOrderBid > 0 ? bot.depthConfig.minOrderBid : minLot
  );
  const minOrderAsk = Math.max(
    minLot,
    bot.depthConfig?.minOrderAsk !== void 0 && bot.depthConfig.minOrderAsk > 0 ? bot.depthConfig.minOrderAsk : minLot
  );
  const randPct = Math.max(0, bot.depthConfig?.qtyAmountRandom ?? 15) / 100;
  const configuredBidLevels = bot.strategy === "PRICE_FOLLOWER" ? 1 : Math.max(1, Math.min(20, bot.depthConfig?.numberOfBidLevels ?? 5));
  const configuredAskLevels = bot.strategy === "PRICE_FOLLOWER" ? 1 : Math.max(1, Math.min(20, bot.depthConfig?.numberOfAskLevels ?? 5));
  const maxOpenOrders = Math.max(1, bot.riskProfile?.maxOpenOrders ?? 20);
  let bidCap = Math.min(configuredBidLevels, Math.ceil(maxOpenOrders / 2));
  let askCap = Math.min(configuredAskLevels, maxOpenOrders - bidCap);
  if (bidCap + askCap < maxOpenOrders) {
    if (bidCap < configuredBidLevels) {
      bidCap = Math.min(configuredBidLevels, maxOpenOrders - askCap);
    } else if (askCap < configuredAskLevels) {
      askCap = Math.min(configuredAskLevels, maxOpenOrders - bidCap);
    }
  }
  const maxTotalBidVal = bot.riskProfile?.maxTotalBidValue !== void 0 && bot.riskProfile.maxTotalBidValue > 0 ? bot.riskProfile.maxTotalBidValue : Number.POSITIVE_INFINITY;
  const maxTotalAskQty = bot.riskProfile?.maxTotalAskQty !== void 0 && bot.riskProfile.maxTotalAskQty > 0 ? bot.riskProfile.maxTotalAskQty : Number.POSITIVE_INFINITY;
  const bidLevels = [];
  const askLevels = [];
  let totalBidValue = 0;
  let totalAskQty = 0;
  let totalAskValue = 0;
  const warnings = [];
  const computeQty = (levelIdx, sideMin) => {
    const variance = deterministic ? levelIdx % 2 === 0 ? randPct * 0.35 : -randPct * 0.35 : (Math.random() * 2 - 1) * randPct;
    let qty = rawBaseQty * (1 + variance);
    const lowerBound = Math.max(sideMin, minLevelQty);
    const upperBound = Math.max(lowerBound, maxLevelQty);
    qty = Math.max(lowerBound, Math.min(upperBound, qty));
    const lotSteps = Math.max(1, Math.round(qty / minLot));
    qty = safeRound(lotSteps * minLot, amountDecimals);
    return Math.max(minLot, qty);
  };
  for (let i = 0; i < bidCap; i++) {
    const halfMaxDeltaFrac = configuredBidLevels > 1 ? i * ((maxSpr - minSpr) / 2 / (configuredBidLevels - 1)) / 1e4 : 0;
    const bPrice = Math.max(
      tick,
      roundToPrecision(Math.floor((bestBid - halfMaxDeltaFrac * targetMid) / tick) * tick, priceDecimals)
    );
    const bQty = computeQty(i, minOrderBid);
    const notional = bPrice * bQty;
    if (totalBidValue + notional > maxTotalBidVal) {
      warnings.push(
        `Bid L${i + 1} capped by Max Total Bid Value (${Math.round(maxTotalBidVal).toLocaleString("en-US")})`
      );
      break;
    }
    bidLevels.push({
      level: i + 1,
      side: "buy",
      offsetBps: Math.round((targetMid - bPrice) / targetMid * 1e4),
      price: bPrice,
      quantity: bQty,
      totalValue: notional
    });
    totalBidValue += notional;
  }
  for (let i = 0; i < askCap; i++) {
    const halfMaxDeltaFrac = configuredAskLevels > 1 ? i * ((maxSpr - minSpr) / 2 / (configuredAskLevels - 1)) / 1e4 : 0;
    const aPrice = Math.max(
      roundToPrecision(bestBid + tick, priceDecimals),
      roundToPrecision(Math.ceil((bestAsk + halfMaxDeltaFrac * targetMid) / tick) * tick, priceDecimals)
    );
    const aQty = computeQty(i, minOrderAsk);
    if (totalAskQty + aQty > maxTotalAskQty) {
      warnings.push(`Ask L${i + 1} capped by Max Total Ask Qty (${maxTotalAskQty})`);
      break;
    }
    const notional = aPrice * aQty;
    askLevels.push({
      level: i + 1,
      side: "sell",
      offsetBps: Math.round((aPrice - targetMid) / targetMid * 1e4),
      price: aPrice,
      quantity: aQty,
      totalValue: notional
    });
    totalAskQty += aQty;
    totalAskValue += notional;
  }
  const effectiveSpreadBps = bidLevels.length > 0 && askLevels.length > 0 ? Math.round((askLevels[0].price - bidLevels[0].price) / targetMid * 1e4) : Math.round((bestAsk - bestBid) / targetMid * 1e4);
  return {
    refCurrent,
    targetCalculatedMid: targetMid,
    bestBid,
    bestAsk,
    effectiveSpreadBps,
    bidLevels,
    askLevels,
    totalBidValue,
    totalAskQty,
    totalAskValue,
    warning: warnings.length > 0 ? warnings[0] : void 0
  };
}

// src/server/workers/mmBotWorker.ts
var MMBotWorker = class {
  constructor(dbMgr, ledger, engineManager, priceAggregator) {
    this.isRunning = false;
    this.isDraining = false;
    this.inFlightPromise = null;
    this.loopInterval = null;
    this.botExecutionTimes = /* @__PURE__ */ new Map();
    this.botActiveOrderIds = /* @__PURE__ */ new Map();
    this.dbMgr = dbMgr;
    this.ledger = ledger;
    this.engineManager = engineManager;
    this.priceAggregator = priceAggregator;
  }
  setPriceAggregator(priceAggregator) {
    this.priceAggregator = priceAggregator;
  }
  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.isDraining = false;
    this.loopInterval = setInterval(() => {
      this.inFlightPromise = this.executeCycle().catch((err) => {
        console.error("[MMBotWorker] Execution cycle error:", err);
      });
    }, 1e3);
  }
  stop() {
    this.isRunning = false;
    if (this.loopInterval) {
      clearInterval(this.loopInterval);
      this.loopInterval = null;
    }
  }
  async drainAndStop(timeoutMs = 1e4) {
    this.isDraining = true;
    this.stop();
    if (this.inFlightPromise) {
      await Promise.race([
        this.inFlightPromise,
        new Promise((resolve) => setTimeout(resolve, timeoutMs))
      ]);
    }
  }
  async executeSingleBot(botId) {
    if (this.isDraining) return;
    const row = await this.dbMgr.queryOne("SELECT * FROM mm_bots WHERE id = ?", [botId], "worker");
    if (!row) return;
    const bot = this.hydrateBot(row);
    if (bot.status !== "RUNNING" || bot.riskProfile?.killSwitchActive) {
      const normalizedPair = bot.targetMarketSymbol.replace("_", "/");
      const pairRow = await this.dbMgr.queryOne(
        "SELECT id FROM market_pairs WHERE id = ? OR id = ? OR REPLACE(id, '/', '_') = ?",
        [bot.targetMarketSymbol, normalizedPair, bot.targetMarketSymbol],
        "worker"
      );
      if (pairRow) {
        await this.cancelExistingBotOrders(bot.id, bot.accountId, pairRow.id);
        await this.dbMgr.execute(
          "UPDATE mm_bots SET active_open_orders_count = 0, total_bid_exposure = 0, total_ask_exposure = 0, updated_at = ? WHERE id = ?",
          [Date.now(), bot.id],
          "worker"
        );
      }
      return;
    }
    await this.processBot(bot);
  }
  async cancelOrdersForBot(botId, userId, pairId) {
    return this.cancelExistingBotOrders(botId, userId, pairId);
  }
  async executeCycle() {
    if (!this.isRunning) return;
    const allRows = await this.dbMgr.query("SELECT * FROM mm_bots", [], "worker");
    if (!allRows || allRows.length === 0) return;
    for (const row of allRows) {
      try {
        const bot = this.hydrateBot(row);
        if (bot.status !== "RUNNING" || bot.riskProfile?.killSwitchActive) {
          if (this.botActiveOrderIds.has(bot.id) || (bot.activeOpenOrdersCount || 0) > 0) {
            const normalizedPair = bot.targetMarketSymbol.replace("_", "/");
            const pairRow = await this.dbMgr.queryOne(
              "SELECT id FROM market_pairs WHERE id = ? OR id = ? OR REPLACE(id, '/', '_') = ?",
              [bot.targetMarketSymbol, normalizedPair, bot.targetMarketSymbol],
              "worker"
            );
            if (pairRow) {
              await this.cancelExistingBotOrders(bot.id, bot.accountId, pairRow.id);
              await this.dbMgr.execute(
                "UPDATE mm_bots SET active_open_orders_count = 0, total_bid_exposure = 0, total_ask_exposure = 0, updated_at = ? WHERE id = ?",
                [Date.now(), bot.id],
                "worker"
              );
            }
          }
          continue;
        }
        await this.processBot(bot);
      } catch (err) {
        console.error(`[MMBotWorker] Error processing bot ${row.id}:`, err);
        try {
          await this.dbMgr.execute(
            "UPDATE mm_bots SET error_message = ?, updated_at = ? WHERE id = ?",
            [err?.message || "Worker execution error", Date.now(), row.id],
            "worker"
          );
        } catch {
        }
      }
    }
  }
  hydrateBot(row) {
    const parseJson = (val) => {
      if (!val) return {};
      if (typeof val === "object") return val;
      try {
        return JSON.parse(val);
      } catch {
        return {};
      }
    };
    return {
      id: row.id,
      name: row.name,
      strategy: row.strategy,
      accountId: row.account_id,
      apiKeyId: row.api_key_id,
      targetMarketSymbol: row.target_market_symbol || row.target_pair,
      mapping: parseJson(row.mapping_config_json || row.mapping_config),
      depthConfig: parseJson(row.depth_config_json || row.depth_config),
      riskProfile: parseJson(row.risk_profile_json || row.risk_profile),
      status: row.status,
      dryRun: Boolean(Number(row.dry_run)),
      minRepriceIntervalMs: Number(row.min_reprice_interval_ms ?? 2e3),
      minPriceChangeBps: Number(row.min_price_change_bps ?? 10),
      targetSpreadBps: Number(row.target_spread_bps ?? 20),
      activeOpenOrdersCount: Number(row.active_open_orders_count ?? row.active_orders_count ?? 0),
      totalBidExposure: Number(row.total_bid_exposure ?? 0),
      totalAskExposure: Number(row.total_ask_exposure ?? 0),
      currentBaseInventory: Number(row.current_base_inventory ?? row.current_inventory_base ?? 0),
      currentQuoteInventory: Number(row.current_quote_inventory ?? row.current_inventory_quote ?? 0),
      realizedPnl: Number(row.realized_pnl ?? 0),
      unrealizedPnl: Number(row.unrealized_pnl ?? 0),
      dailyTurnover: Number(row.daily_turnover ?? 0),
      version: Number(row.version || 1),
      createdBy: row.created_by || "admin",
      createdAt: Number(row.created_at || Date.now()),
      updatedAt: Number(row.updated_at || Date.now())
    };
  }
  async processBot(bot) {
    const now = Date.now();
    const lastRun = this.botExecutionTimes.get(bot.id) || 0;
    const minDelay = Math.max(0, bot.depthConfig?.delayMinMs ?? bot.minRepriceIntervalMs ?? 1500);
    const maxDelay = Math.max(minDelay, bot.depthConfig?.delayMaxMs ?? Math.max(minDelay, 4e3));
    const randomizedDelay = maxDelay > minDelay ? minDelay + Math.floor(Math.random() * (maxDelay - minDelay)) : minDelay;
    if (lastRun > 0 && now - lastRun < randomizedDelay) {
      return;
    }
    this.botExecutionTimes.set(bot.id, now);
    const refSymbol = bot.mapping?.referenceMarketSymbol || "BTCUSDT";
    const refProvider = bot.mapping?.referenceProvider || "aggregated";
    const refAgg = this.priceAggregator.getAggregatedPrice(refSymbol);
    const refCurrent = resolveReferencePriceFromAggregate(refAgg, refProvider);
    if (!refAgg || refCurrent <= 0) {
      await this.dbMgr.execute(
        "UPDATE mm_bots SET error_message = ?, updated_at = ? WHERE id = ?",
        [`Waiting for live ${refProvider} WS feed (${refSymbol})`, now, bot.id],
        "worker"
      );
      return;
    }
    const targetSymbolNormalized = bot.targetMarketSymbol.replace("_", "/");
    const pairRow = await this.dbMgr.queryOne(
      "SELECT * FROM market_pairs WHERE id = ? OR id = ? OR REPLACE(id, '/', '_') = ?",
      [bot.targetMarketSymbol, targetSymbolNormalized, bot.targetMarketSymbol],
      "worker"
    );
    if (!pairRow || !Number(pairRow.is_active)) {
      await this.dbMgr.execute(
        "UPDATE mm_bots SET error_message = ?, updated_at = ? WHERE id = ?",
        [`Market pair ${bot.targetMarketSymbol} inactive or missing`, now, bot.id],
        "worker"
      );
      return;
    }
    const fxRate = this.priceAggregator.getFxRate();
    if (bot.riskProfile?.antiStackingActive ?? true) {
      await this.cancelExistingBotOrders(bot.id, bot.accountId, pairRow.id);
    }
    const basePrec = pairRow.base_precision !== void 0 && pairRow.base_precision !== null ? Number(pairRow.base_precision) : 8;
    const quotePrec = pairRow.quote_precision !== void 0 && pairRow.quote_precision !== null ? Number(pairRow.quote_precision) : 0;
    const baseBalRec = await this.ledger.getBalance(bot.accountId, pairRow.base_asset);
    const quoteBalRec = await this.ledger.getBalance(bot.accountId, pairRow.quote_asset);
    let remainingBaseBalance = (baseBalRec?.available || 0) / Math.pow(10, basePrec);
    let remainingQuoteBalance = (quoteBalRec?.available || 0) / Math.pow(10, quotePrec);
    const maxInventoryBase = bot.riskProfile?.maxInventoryBase ?? 1e3;
    const ladder = buildQuantBotLadder({
      bot,
      refCurrent,
      fxRateIdr: fxRate.usdtIdrRate || 16250,
      pairLastPrice: Number(pairRow.last_price) || 1e9,
      amountDecimals: basePrec,
      priceDecimals: quotePrec,
      deterministic: false
    });
    const newOrdersPlaced = [];
    let totalBidPlacedValue = 0;
    let totalAskPlacedQty = 0;
    let totalAskPlacedValue = 0;
    let lastError = ladder.warning || null;
    if (bot.dryRun) {
      await this.dbMgr.execute(
        "UPDATE mm_bots SET last_repriced_at = ?, error_message = ?, updated_at = ? WHERE id = ?",
        [now, lastError, now, bot.id],
        "worker"
      );
      return;
    }
    for (const bidLevel of ladder.bidLevels) {
      if (remainingBaseBalance >= maxInventoryBase) break;
      const orderValue = bidLevel.price * bidLevel.quantity;
      if (orderValue > remainingQuoteBalance) {
        lastError = `Insufficient ${pairRow.quote_asset} balance for Bid L${bidLevel.level}`;
        break;
      }
      const atomicAmount = Math.round(bidLevel.quantity * Math.pow(10, basePrec));
      if (atomicAmount < (Number(pairRow.min_order_size) || 1)) continue;
      try {
        const orderResult = await this.engineManager.submitOrder(pairRow.id, {
          userId: bot.accountId,
          side: "BUY",
          orderType: "LIMIT",
          price: Math.round(bidLevel.price * Math.pow(10, quotePrec)),
          amount: atomicAmount
        });
        if (orderResult && orderResult.orderId) {
          newOrdersPlaced.push(orderResult.orderId);
          totalBidPlacedValue += orderValue;
          remainingQuoteBalance -= orderValue;
        }
      } catch (err) {
        lastError = err?.message || "Bid order submission failed";
      }
    }
    for (const askLevel of ladder.askLevels) {
      if (askLevel.quantity > remainingBaseBalance) {
        lastError = `Insufficient ${pairRow.base_asset} balance for Ask L${askLevel.level}`;
        break;
      }
      const atomicAmount = Math.round(askLevel.quantity * Math.pow(10, basePrec));
      if (atomicAmount < (Number(pairRow.min_order_size) || 1)) continue;
      try {
        const orderResult = await this.engineManager.submitOrder(pairRow.id, {
          userId: bot.accountId,
          side: "SELL",
          orderType: "LIMIT",
          price: Math.round(askLevel.price * Math.pow(10, quotePrec)),
          amount: atomicAmount
        });
        if (orderResult && orderResult.orderId) {
          newOrdersPlaced.push(orderResult.orderId);
          totalAskPlacedQty += askLevel.quantity;
          totalAskPlacedValue += askLevel.price * askLevel.quantity;
          remainingBaseBalance -= askLevel.quantity;
        }
      } catch (err) {
        lastError = err?.message || "Ask order submission failed";
      }
    }
    let activeSet = this.botActiveOrderIds.get(bot.id);
    if (!activeSet) {
      activeSet = /* @__PURE__ */ new Set();
      this.botActiveOrderIds.set(bot.id, activeSet);
    }
    for (const oid of newOrdersPlaced) {
      activeSet.add(oid);
    }
    const activeRow = await this.dbMgr.queryOne(
      "SELECT COUNT(*) as cnt FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
      [bot.accountId, pairRow.id],
      "worker"
    );
    await this.dbMgr.execute(
      `UPDATE mm_bots
       SET active_open_orders_count = ?,
           total_bid_exposure = ?,
           total_ask_exposure = ?,
           current_base_inventory = ?,
           current_quote_inventory = ?,
           last_repriced_at = ?,
           error_message = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        activeRow ? Number(activeRow.cnt) : activeSet.size,
        Math.round(totalBidPlacedValue),
        Math.round(totalAskPlacedValue),
        remainingBaseBalance,
        remainingQuoteBalance,
        now,
        lastError,
        now,
        bot.id
      ],
      "worker"
    );
  }
  async cancelExistingBotOrders(botId, userId, pairId) {
    const existingOrders = await this.dbMgr.query(
      "SELECT id FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
      [userId, pairId],
      "worker"
    );
    let cancelled = 0;
    for (const ord of existingOrders) {
      try {
        await this.engineManager.cancelOrder(pairId, ord.id, userId);
        cancelled++;
      } catch {
      }
    }
    this.botActiveOrderIds.delete(botId);
    return cancelled;
  }
};

// src/server/services/bots/VolumeExecutionV2Service.ts
import crypto12 from "node:crypto";

// src/server/ledger/PrecisionMath.ts
var POW10_CACHE = /* @__PURE__ */ new Map();
function pow10(decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(`Invalid decimals precision: ${decimals}`);
  }
  const cached = POW10_CACHE.get(decimals);
  if (cached !== void 0) return cached;
  const val = 10n ** BigInt(decimals);
  POW10_CACHE.set(decimals, val);
  return val;
}
function safeBigInt(value, fallback = 0n) {
  if (value === null || value === void 0 || value === "") return fallback;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return fallback;
    return BigInt(Math.trunc(value));
  }
  const clean = value.trim();
  if (!clean) return fallback;
  if (/^-?\d+$/.test(clean)) {
    return BigInt(clean);
  }
  throw new Error(`Invalid atomic integer string: "${value}"`);
}
function minBigInt(a, b) {
  return a < b ? a : b;
}
function maxBigInt(a, b) {
  return a > b ? a : b;
}
function absBigInt(a) {
  return a < 0n ? -a : a;
}
function parseDecimalToAtomic(value, decimals, options = {}) {
  if (typeof value === "bigint") {
    if (!options.allowNegative && value < 0n) {
      throw new Error("Negative value is not allowed");
    }
    return value;
  }
  let raw = typeof value === "number" ? value.toString() : String(value ?? "");
  raw = raw.trim().replace(/,/g, "");
  if (!raw) return 0n;
  if (/^-?\d+(\.\d+)?[eE][+-]?\d+$/.test(raw)) {
    raw = expandScientificNotation(raw);
  }
  const isNegative = raw.startsWith("-");
  if (isNegative && !options.allowNegative) {
    throw new Error(`Negative numeric value not allowed: "${value}"`);
  }
  const absStr = isNegative ? raw.slice(1) : raw;
  if (!/^\d+(\.\d+)?$/.test(absStr)) {
    throw new Error(`Invalid decimal numeric format: "${value}"`);
  }
  const [wholePart = "0", fracPartRaw = ""] = absStr.split(".");
  if (options.strictScale && fracPartRaw.length > decimals) {
    const extra = fracPartRaw.slice(decimals);
    if (!/^0*$/.test(extra)) {
      throw new Error(`Value "${value}" exceeds maximum precision of ${decimals} decimals`);
    }
  }
  const fracPart = decimals === 0 ? "" : fracPartRaw.length > decimals ? fracPartRaw.slice(0, decimals) : fracPartRaw.padEnd(decimals, "0");
  const combined = `${wholePart}${fracPart}`.replace(/^0+(?=\d)/, "") || "0";
  const result = BigInt(combined);
  return isNegative && result > 0n ? -result : result;
}
function expandScientificNotation(input) {
  const isNeg = input.startsWith("-");
  const clean = isNeg ? input.slice(1) : input;
  const [mantissa, expStr] = clean.toLowerCase().split("e");
  const exp = parseInt(expStr, 10);
  const [whole, frac = ""] = mantissa.split(".");
  const digits = whole + frac;
  const decimalPos = whole.length + exp;
  let out;
  if (decimalPos <= 0) {
    out = "0." + "0".repeat(Math.abs(decimalPos)) + digits;
  } else if (decimalPos >= digits.length) {
    out = digits + "0".repeat(decimalPos - digits.length);
  } else {
    out = digits.slice(0, decimalPos) + "." + digits.slice(decimalPos);
  }
  return (isNeg ? "-" : "") + out;
}
function formatAtomicToDecimal(atomic, decimals, trimTrailingZeros = false) {
  const value = safeBigInt(atomic);
  const isNegative = value < 0n;
  const absVal = isNegative ? -value : value;
  if (decimals === 0) {
    return `${isNegative ? "-" : ""}${absVal.toString()}`;
  }
  const scale = pow10(decimals);
  const whole = absVal / scale;
  const fracRaw = (absVal % scale).toString().padStart(decimals, "0");
  const frac = trimTrailingZeros ? fracRaw.replace(/0+$/, "") : fracRaw;
  if (!frac) {
    return `${isNegative ? "-" : ""}${whole.toString()}`;
  }
  return `${isNegative ? "-" : ""}${whole.toString()}.${frac}`;
}
function normalizePriceToTick(priceAtomic, tickSizeAtomic, mode = "round") {
  if (priceAtomic <= 0n) return 0n;
  if (tickSizeAtomic <= 1n) return priceAtomic;
  const remainder = priceAtomic % tickSizeAtomic;
  if (remainder === 0n) return priceAtomic;
  const base = priceAtomic - remainder;
  if (mode === "floor") return base;
  if (mode === "ceil") return base + tickSizeAtomic;
  return remainder * 2n >= tickSizeAtomic ? base + tickSizeAtomic : base;
}
function normalizeQtyToLot(qtyAtomic, lotSizeAtomic, mode = "floor") {
  if (qtyAtomic <= 0n) return 0n;
  if (lotSizeAtomic <= 1n) return qtyAtomic;
  const remainder = qtyAtomic % lotSizeAtomic;
  if (remainder === 0n) return qtyAtomic;
  const base = qtyAtomic - remainder;
  return mode === "ceil" ? base + lotSizeAtomic : base;
}
function computeQuoteNotionalAtomic(priceAtomic, baseQtyAtomic, basePrecision) {
  if (priceAtomic < 0n || baseQtyAtomic < 0n) {
    throw new Error("Price and quantity must be non-negative");
  }
  const scale = pow10(basePrecision);
  return priceAtomic * baseQtyAtomic / scale;
}
function computeBaseQtyFromQuoteAtomic(quoteBudgetAtomic, priceAtomic, basePrecision) {
  if (quoteBudgetAtomic <= 0n || priceAtomic <= 0n) return 0n;
  const scale = pow10(basePrecision);
  return quoteBudgetAtomic * scale / priceAtomic;
}
function calculateFeeBpsAtomic(amountAtomic, feeBps) {
  const bps = typeof feeBps === "bigint" ? feeBps : BigInt(Math.max(0, Math.trunc(feeBps)));
  if (amountAtomic < 0n || bps < 0n) {
    throw new Error("Amount and feeBps must be non-negative");
  }
  if (amountAtomic === 0n || bps === 0n) {
    return { feeAtomic: 0n, netAtomic: amountAtomic };
  }
  const feeAtomic = amountAtomic * bps / 10000n;
  return { feeAtomic, netAtomic: amountAtomic - feeAtomic };
}
function applySlippageBpsAtomic(refPriceAtomic, slippageBps, side) {
  if (refPriceAtomic <= 0n) return 0n;
  const bps = BigInt(Math.max(0, Math.min(9999, Math.trunc(slippageBps))));
  if (side === "BUY") {
    return refPriceAtomic * (10000n + bps) / 10000n;
  }
  return refPriceAtomic * (10000n - bps) / 10000n;
}
function applyTickOffsetAtomic(basePriceAtomic, tickSizeAtomic, ticks) {
  const step = maxBigInt(1n, tickSizeAtomic);
  const shifted = basePriceAtomic + step * BigInt(Math.trunc(ticks));
  return shifted > 0n ? shifted : step;
}
function computePriceDeviationBps(execPriceAtomic, refPriceAtomic) {
  if (refPriceAtomic <= 0n || execPriceAtomic <= 0n) return 0n;
  const diff = absBigInt(execPriceAtomic - refPriceAtomic);
  return diff * 10000n / refPriceAtomic;
}
function computeWeightedAveragePrice(weightedPriceNumeratorAtomic, totalExecutedBaseAtomic) {
  if (totalExecutedBaseAtomic <= 0n || weightedPriceNumeratorAtomic <= 0n) return 0n;
  return weightedPriceNumeratorAtomic / totalExecutedBaseAtomic;
}
function deterministicBigIntInRange(minVal, maxVal, entropyInt) {
  if (maxVal <= minVal) return minVal;
  const span = maxVal - minVal + 1n;
  const positiveEntropy = entropyInt < 0n ? -entropyInt : entropyInt;
  return minVal + positiveEntropy % span;
}
var PrecisionMath = {
  pow10,
  safeBigInt,
  minBigInt,
  maxBigInt,
  absBigInt,
  parseDecimalToAtomic,
  formatAtomicToDecimal,
  normalizePriceToTick,
  normalizeQtyToLot,
  computeQuoteNotionalAtomic,
  computeBaseQtyFromQuoteAtomic,
  calculateFeeBpsAtomic,
  applySlippageBpsAtomic,
  applyTickOffsetAtomic,
  computePriceDeviationBps,
  computeWeightedAveragePrice,
  deterministicBigIntInRange
};

// src/server/services/bots/VolumeExecutionV2Service.ts
function currentUtcDay() {
  return (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
}
function defaultCheckpoint() {
  return {
    nextScheduledAt: 0,
    sliceIndex: 0,
    recentOrderTimestamps: [],
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastIdempotencyNonce: 0,
    lastReferencePriceAtomic: "0",
    lastSliceRetryCount: 0,
    lastActionReason: "INITIALIZED"
  };
}
function defaultRiskState() {
  return {
    riskLocked: false,
    riskLockReason: null,
    emergencyStopped: false,
    lastRiskCheckAt: 0,
    lastBalanceAvailableBaseAtomic: "0",
    lastBalanceAvailableQuoteAtomic: "0",
    lastBalanceLockedBaseAtomic: "0",
    lastBalanceLockedQuoteAtomic: "0",
    openOrdersCount: 0,
    activeExposureQuoteAtomic: "0",
    staleDataBlocked: false,
    collarBreaches: 0,
    slippageBreaches: 0,
    balanceRejections: 0,
    stpInterceptions: 0
  };
}
var VolumeExecutionV2Service = class {
  constructor(dbMgr, ledger, engineManager, priceAggregator) {
    this.isRunning = false;
    this.isDraining = false;
    this.inFlightPromise = null;
    this.loopInterval = null;
    this.processingBotIds = /* @__PURE__ */ new Set();
    this.dbMgr = dbMgr;
    this.ledger = ledger;
    this.engineManager = engineManager;
    this.priceAggregator = priceAggregator;
  }
  setPriceAggregator(aggregator) {
    this.priceAggregator = aggregator;
  }
  start(intervalMs = 1e3) {
    if (this.isRunning) return;
    this.isRunning = true;
    this.isDraining = false;
    this.recoverAll().catch((err) => {
      console.error("[VolumeExecutionV2Service] Startup recovery error:", err);
    });
    this.loopInterval = setInterval(() => {
      if (this.isDraining) return;
      this.inFlightPromise = this.executeSchedulerTick().catch((err) => {
        console.error("[VolumeExecutionV2Service] Scheduler tick error:", err);
      });
    }, Math.max(250, intervalMs));
  }
  stop() {
    this.isRunning = false;
    if (this.loopInterval) {
      clearInterval(this.loopInterval);
      this.loopInterval = null;
    }
  }
  async drainAndStop(timeoutMs = 1e4) {
    this.isDraining = true;
    this.stop();
    if (this.inFlightPromise) {
      await Promise.race([
        this.inFlightPromise,
        new Promise((resolve) => setTimeout(resolve, timeoutMs))
      ]);
    }
  }
  // =========================================================================
  // AUTHORIZATION & VALIDATION HELPERS
  // =========================================================================
  assertAuthorizedForRead(actor, bot) {
    if (actor.role === "admin" || actor.role === "compliance") return;
    if (actor.role === "market_maker" && (bot.owner_id === actor.userId || bot.account_id === actor.userId || bot.account_id === "usr_mm_01")) {
      return;
    }
    if (bot.owner_id === actor.userId || bot.account_id === actor.userId) return;
    throw new Error("Forbidden: You do not have access to this volume bot");
  }
  assertAuthorizedForWrite(actor, bot) {
    if (actor.role === "admin") return;
    if (actor.role === "market_maker" && (bot.owner_id === actor.userId || bot.account_id === actor.userId || bot.account_id === "usr_mm_01")) {
      return;
    }
    if (bot.owner_id === actor.userId) return;
    throw new Error("Forbidden: Insufficient privileges to modify this volume bot");
  }
  async assertAccountExists(accountId, executionMode) {
    if (executionMode === "SIMULATION") return;
    const user = await this.dbMgr.queryOne("SELECT id, status FROM users WHERE id = ?", [accountId], "worker");
    if (!user) {
      throw new Error(`Execution account "${accountId}" does not exist for LIVE execution`);
    }
    if (user.status !== "active") {
      throw new Error(`Execution account "${accountId}" is not active (status=${user.status})`);
    }
  }
  getPairConfigStrict(pairId) {
    const resolved = this.engineManager.resolvePairId(pairId);
    if (!resolved) {
      throw new Error(`Market pair "${pairId}" is not registered`);
    }
    return this.engineManager.getPairConfig(resolved);
  }
  async normalizeAndValidateConfig(raw, actor) {
    if (!raw.pairId) throw new Error("pairId is required");
    const pair = this.getPairConfigStrict(raw.pairId);
    const environment = ["DEMO", "SANDBOX", "STAGING", "PRODUCTION"].includes(
      String(raw.environment || "DEMO").toUpperCase()
    ) ? String(raw.environment || "DEMO").toUpperCase() : "DEMO";
    const executionMode = raw.executionMode === "LIVE" ? "LIVE" : "SIMULATION";
    if (environment === "PRODUCTION" && actor.role !== "admin" && actor.role !== "market_maker") {
      throw new Error("Forbidden: Only admin or market_maker can configure PRODUCTION bots");
    }
    const accountId = (raw.accountId || (actor.role === "admin" ? "usr_mm_01" : actor.userId)).trim();
    await this.assertAccountExists(accountId, executionMode);
    const executionSide = raw.executionSide === "SELL" ? "SELL" : "BUY";
    const validStrategies = [
      "TWAP",
      "VWAP",
      "ICEBERG",
      "PASSIVE_LIMIT",
      "AGGRESSIVE_LIMIT"
    ];
    const strategy = validStrategies.includes(raw.strategy) ? raw.strategy : "TWAP";
    const botName = (raw.botName || `${pair.id} ${strategy} Volume Bot`).trim();
    if (!botName) throw new Error("botName is required");
    const defaultTick = pair.quotePrecision === 0 ? "100" : PrecisionMath.formatAtomicToDecimal(1n, pair.quotePrecision);
    const defaultLot = PrecisionMath.formatAtomicToDecimal(BigInt(Math.max(1, pair.minOrderSize)), pair.basePrecision);
    const tickSizeStr = String(raw.tickSize ?? defaultTick);
    const lotSizeStr = String(raw.lotSize ?? defaultLot);
    const tickAtomic = PrecisionMath.parseDecimalToAtomic(tickSizeStr, pair.quotePrecision);
    const lotAtomic = PrecisionMath.parseDecimalToAtomic(lotSizeStr, pair.basePrecision);
    if (tickAtomic <= 0n) throw new Error("tickSize must be greater than zero");
    if (lotAtomic <= 0n) throw new Error("lotSize must be greater than zero");
    const rawTargetAtomic = PrecisionMath.parseDecimalToAtomic(raw.targetVolume ?? "0", pair.basePrecision);
    const targetQtyAtomic = PrecisionMath.normalizeQtyToLot(rawTargetAtomic, lotAtomic, "floor");
    if (targetQtyAtomic <= 0n) throw new Error("targetVolume must be greater than zero and at least 1 lot");
    const rawMinSliceAtomic = PrecisionMath.parseDecimalToAtomic(raw.minSliceSize ?? lotSizeStr, pair.basePrecision);
    const minSliceAtomic = PrecisionMath.maxBigInt(
      BigInt(pair.minOrderSize),
      PrecisionMath.normalizeQtyToLot(rawMinSliceAtomic, lotAtomic, "ceil")
    );
    const rawMaxSliceAtomic = PrecisionMath.parseDecimalToAtomic(raw.maxSliceSize ?? String(raw.targetVolume ?? lotSizeStr), pair.basePrecision);
    let maxSliceAtomic = PrecisionMath.normalizeQtyToLot(rawMaxSliceAtomic, lotAtomic, "floor");
    if (maxSliceAtomic < minSliceAtomic) maxSliceAtomic = minSliceAtomic;
    if (raw.maxOrderQty !== void 0 && raw.maxOrderQty !== "") {
      const maxOrderQtyAtomic = PrecisionMath.parseDecimalToAtomic(raw.maxOrderQty, pair.basePrecision);
      if (maxOrderQtyAtomic > 0n && maxOrderQtyAtomic < minSliceAtomic) {
        throw new Error("maxOrderQty cannot be smaller than minSliceSize");
      }
    }
    const minIntervalMs = Math.max(250, Math.trunc(Number(raw.minIntervalMs ?? 3e3)));
    const maxIntervalMs = Math.max(minIntervalMs, Math.trunc(Number(raw.maxIntervalMs ?? Math.max(minIntervalMs, 8e3))));
    const maxOrdersPerMinute = Math.max(1, Math.min(600, Math.trunc(Number(raw.maxOrdersPerMinute ?? 20))));
    const orderTimeoutMs = Math.max(1e3, Math.trunc(Number(raw.orderTimeoutMs ?? 3e4)));
    const partialFillRetryLimit = Math.max(0, Math.min(20, Math.trunc(Number(raw.partialFillRetryLimit ?? 3))));
    const cooldownAfterFailureMs = Math.max(0, Math.trunc(Number(raw.cooldownAfterFailureMs ?? 5e3)));
    const pauseBetweenWindowsMs = Math.max(0, Math.trunc(Number(raw.pauseBetweenWindowsMs ?? 0)));
    const minCollarAtomic = PrecisionMath.parseDecimalToAtomic(raw.minPriceCollar ?? "0", pair.quotePrecision);
    const maxCollarAtomic = PrecisionMath.parseDecimalToAtomic(raw.maxPriceCollar ?? "0", pair.quotePrecision);
    if (minCollarAtomic > 0n && maxCollarAtomic > 0n && minCollarAtomic > maxCollarAtomic) {
      throw new Error("minPriceCollar cannot exceed maxPriceCollar");
    }
    const maxSlippageBps = Math.max(1, Math.min(5e3, Math.trunc(Number(raw.maxSlippageBps ?? 100))));
    const maxParticipationRateBps = Math.max(1, Math.min(1e4, Math.trunc(Number(raw.maxParticipationRateBps ?? 3e3))));
    const staleMarketDataMaxAgeMs = Math.max(1e3, Math.trunc(Number(raw.staleMarketDataMaxAgeMs ?? 3e4)));
    const maxOpenOrders = Math.max(1, Math.min(100, Math.trunc(Number(raw.maxOpenOrders ?? 5))));
    const maxOrderNotionalAtomic = PrecisionMath.parseDecimalToAtomic(raw.maxOrderNotional ?? "0", pair.quotePrecision);
    const maxCumulativeExposureAtomic = PrecisionMath.parseDecimalToAtomic(raw.maxCumulativeExposure ?? "0", pair.quotePrecision);
    const dailyExecutionLimitAtomic = PrecisionMath.parseDecimalToAtomic(raw.dailyExecutionLimit ?? "0", pair.quotePrecision);
    const maxBaseInventoryAtomic = PrecisionMath.parseDecimalToAtomic(raw.maxBaseInventory ?? "0", pair.basePrecision);
    const maxQuoteInventoryAtomic = PrecisionMath.parseDecimalToAtomic(raw.maxQuoteInventory ?? "0", pair.quotePrecision);
    const config = {
      botName,
      presetId: raw.presetId || "CUSTOM",
      pairId: pair.id,
      accountId,
      environment,
      executionMode,
      executionSide,
      targetVolume: PrecisionMath.formatAtomicToDecimal(targetQtyAtomic, pair.basePrecision, true),
      minSliceSize: PrecisionMath.formatAtomicToDecimal(minSliceAtomic, pair.basePrecision, true),
      maxSliceSize: PrecisionMath.formatAtomicToDecimal(maxSliceAtomic, pair.basePrecision, true),
      autoStopOnTarget: raw.autoStopOnTarget !== false,
      maxOrderQty: raw.maxOrderQty ? String(raw.maxOrderQty) : void 0,
      minIntervalMs,
      maxIntervalMs,
      executionWindowStartMs: raw.executionWindowStartMs ?? null,
      executionWindowEndMs: raw.executionWindowEndMs ?? null,
      pauseBetweenWindowsMs,
      maxOrdersPerMinute,
      orderTimeoutMs,
      partialFillRetryLimit,
      cooldownAfterFailureMs,
      strategy,
      twapDurationMs: Math.max(minIntervalMs, Math.trunc(Number(raw.twapDurationMs ?? 3e5))),
      vwapLookbackMinutes: Math.max(1, Math.trunc(Number(raw.vwapLookbackMinutes ?? 30))),
      icebergVisibleRatioPct: Math.max(1, Math.min(100, Math.trunc(Number(raw.icebergVisibleRatioPct ?? 20)))),
      passiveOffsetTicks: Math.max(0, Math.trunc(Number(raw.passiveOffsetTicks ?? 1))),
      aggressiveMaxTicks: Math.max(0, Math.trunc(Number(raw.aggressiveMaxTicks ?? 2))),
      referencePriceSource: ["INTERNAL_BOOK", "AGGREGATED_FEED", "HYBRID"].includes(
        String(raw.referencePriceSource || "HYBRID")
      ) ? raw.referencePriceSource : "HYBRID",
      referenceProvider: ["aggregated", "binance", "bybit"].includes(
        String(raw.referenceProvider || "aggregated")
      ) ? raw.referenceProvider : "aggregated",
      minPriceCollar: PrecisionMath.formatAtomicToDecimal(minCollarAtomic, pair.quotePrecision, true),
      maxPriceCollar: PrecisionMath.formatAtomicToDecimal(maxCollarAtomic, pair.quotePrecision, true),
      maxSlippageBps,
      maxParticipationRateBps,
      staleMarketDataMaxAgeMs,
      tickSize: PrecisionMath.formatAtomicToDecimal(tickAtomic, pair.quotePrecision, true),
      lotSize: PrecisionMath.formatAtomicToDecimal(lotAtomic, pair.basePrecision, true),
      maxBaseInventory: PrecisionMath.formatAtomicToDecimal(maxBaseInventoryAtomic, pair.basePrecision, true),
      maxQuoteInventory: PrecisionMath.formatAtomicToDecimal(maxQuoteInventoryAtomic, pair.quotePrecision, true),
      maxOrderNotional: PrecisionMath.formatAtomicToDecimal(maxOrderNotionalAtomic, pair.quotePrecision, true),
      maxCumulativeExposure: PrecisionMath.formatAtomicToDecimal(maxCumulativeExposureAtomic, pair.quotePrecision, true),
      dailyExecutionLimit: PrecisionMath.formatAtomicToDecimal(dailyExecutionLimitAtomic, pair.quotePrecision, true),
      maxOpenOrders,
      selfTradePrevention: true
    };
    return { config, pair, targetQtyAtomic };
  }
  // =========================================================================
  // CRUD, LIFECYCLE, CLONE, MIGRATION & VERSION ROLLBACK
  // =========================================================================
  async createBot(rawConfig, actor, options) {
    const { config, pair, targetQtyAtomic } = await this.normalizeAndValidateConfig(rawConfig, actor);
    const botId = `vbot_${Date.now()}_${crypto12.randomBytes(4).toString("hex")}`;
    const now = Date.now();
    const status = options?.deploy ? "READY" : "DRAFT";
    const checkpoint = defaultCheckpoint();
    const riskState = defaultRiskState();
    await this.dbMgr.runInTransaction(async () => {
      await this.dbMgr.execute(
        `INSERT INTO volume_bots (
          id, name, owner_id, account_id, pair_id, environment, execution_mode, execution_side,
          strategy, status, enabled, config_version, config_json, target_qty_atomic, remaining_qty_atomic,
          executed_qty_atomic, executed_quote_atomic, total_fees_atomic, weighted_price_num_atomic,
          daily_executed_quote_atomic, daily_reset_day, checkpoint_json, risk_state_json,
          migrated_from_legacy_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, '0', '0', '0', '0', '0', ?, ?, ?, ?, ?, ?)`,
        [
          botId,
          config.botName,
          actor.userId,
          config.accountId,
          pair.id,
          config.environment,
          config.executionMode,
          config.executionSide,
          config.strategy,
          status,
          JSON.stringify(config),
          targetQtyAtomic.toString(),
          targetQtyAtomic.toString(),
          currentUtcDay(),
          JSON.stringify(checkpoint),
          JSON.stringify(riskState),
          options?.migratedFromLegacyId || null,
          now,
          now
        ],
        "worker"
      );
      await this.saveConfigVersionSnapshot(botId, 1, config, actor.userId, options?.migratedFromLegacyId ? "MIGRATED_FROM_LEGACY" : "INITIAL_CREATE");
      await this.insertLog(botId, config.executionMode, "INFO", "BOT_CREATED", `Volume Bot "${config.botName}" created on ${pair.id} (${config.executionMode}/${config.environment})`, {
        strategy: config.strategy,
        targetVolume: config.targetVolume
      });
    }, { lane: "worker" });
    return this.getBotById(botId, actor);
  }
  async updateBot(botId, rawConfig, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    if (row.status === "RUNNING") {
      throw new Error("Pause or stop the bot before editing configuration");
    }
    const existingConfig = this.parseConfig(row);
    const merged = { ...existingConfig, ...rawConfig };
    const { config, pair, targetQtyAtomic } = await this.normalizeAndValidateConfig(merged, actor);
    const executedQtyAtomic = PrecisionMath.safeBigInt(row.executed_qty_atomic);
    const remainingQtyAtomic = targetQtyAtomic > executedQtyAtomic ? targetQtyAtomic - executedQtyAtomic : 0n;
    const nextVersion = Number(row.config_version) + 1;
    const now = Date.now();
    let nextStatus = row.status;
    if (row.status === "COMPLETED" && remainingQtyAtomic > 0n) {
      nextStatus = "READY";
    }
    await this.dbMgr.runInTransaction(async () => {
      await this.dbMgr.execute(
        `UPDATE volume_bots
         SET name = ?, account_id = ?, pair_id = ?, environment = ?, execution_mode = ?,
             execution_side = ?, strategy = ?, status = ?, config_version = ?, config_json = ?,
             target_qty_atomic = ?, remaining_qty_atomic = ?, updated_at = ?
         WHERE id = ?`,
        [
          config.botName,
          config.accountId,
          pair.id,
          config.environment,
          config.executionMode,
          config.executionSide,
          config.strategy,
          nextStatus,
          nextVersion,
          JSON.stringify(config),
          targetQtyAtomic.toString(),
          remainingQtyAtomic.toString(),
          now,
          botId
        ],
        "worker"
      );
      await this.saveConfigVersionSnapshot(botId, nextVersion, config, actor.userId, "CONFIG_UPDATED");
      await this.insertLog(botId, config.executionMode, "INFO", "BOT_CONFIG_UPDATED", `Configuration updated to v${nextVersion}`, {
        strategy: config.strategy,
        targetVolume: config.targetVolume
      });
    }, { lane: "worker" });
    return this.getBotById(botId, actor);
  }
  async rollbackBotConfig(botId, targetVersion, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    if (row.status === "RUNNING") {
      throw new Error("Pause or stop the bot before rolling back configuration");
    }
    const snap = await this.dbMgr.queryOne(
      "SELECT config_json FROM volume_bot_config_versions WHERE bot_id = ? AND config_version = ?",
      [botId, targetVersion],
      "worker"
    );
    if (!snap) {
      throw new Error(`Configuration version v${targetVersion} not found for bot ${botId}`);
    }
    const parsed = JSON.parse(snap.config_json);
    const updated = await this.updateBot(botId, parsed, actor);
    await this.insertLog(botId, updated.executionMode, "WARN", "CONFIG_ROLLBACK", `Rolled back configuration from snapshot v${targetVersion}`, {
      restoredVersion: targetVersion,
      newVersion: updated.configVersion
    });
    return updated;
  }
  async deployBot(botId, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    if (row.status === "RUNNING") {
      throw new Error("Bot is already RUNNING");
    }
    const config = this.parseConfig(row);
    await this.assertAccountExists(row.account_id, row.execution_mode);
    await this.dbMgr.execute(
      `UPDATE volume_bots SET status = 'READY', emergency_stopped = 0, last_error = NULL, updated_at = ? WHERE id = ?`,
      [Date.now(), botId],
      "worker"
    );
    await this.insertLog(botId, config.executionMode, "INFO", "BOT_DEPLOYED", `Bot deployed and ready on ${row.pair_id}`);
    return this.getBotById(botId, actor);
  }
  async startBot(botId, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    const config = this.parseConfig(row);
    await this.assertAccountExists(row.account_id, row.execution_mode);
    const remaining = PrecisionMath.safeBigInt(row.remaining_qty_atomic);
    if (config.autoStopOnTarget && remaining <= 0n) {
      throw new Error("Target volume is already completed. Increase targetVolume or clone bot to start again.");
    }
    const riskState = this.parseRiskState(row);
    riskState.riskLocked = false;
    riskState.riskLockReason = null;
    riskState.emergencyStopped = false;
    const checkpoint = this.parseCheckpoint(row);
    checkpoint.cooldownUntil = 0;
    checkpoint.consecutiveFailures = 0;
    checkpoint.nextScheduledAt = 0;
    checkpoint.lastActionReason = "STARTED";
    await this.dbMgr.execute(
      `UPDATE volume_bots
       SET status = 'RUNNING', enabled = 1, emergency_stopped = 0, last_error = NULL,
           checkpoint_json = ?, risk_state_json = ?, updated_at = ?
       WHERE id = ?`,
      [JSON.stringify(checkpoint), JSON.stringify(riskState), Date.now(), botId],
      "worker"
    );
    await this.insertLog(botId, config.executionMode, "INFO", "BOT_STARTED", `Bot started in ${config.executionMode} mode (${config.strategy})`);
    return this.getBotById(botId, actor);
  }
  async pauseBot(botId, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    const cancelledCount = await this.cancelBotOwnedOpenOrders(row, "BOT_PAUSED");
    await this.dbMgr.execute(
      `UPDATE volume_bots SET status = 'PAUSED', enabled = 0, updated_at = ? WHERE id = ?`,
      [Date.now(), botId],
      "worker"
    );
    await this.insertLog(botId, row.execution_mode, "INFO", "BOT_PAUSED", `Bot paused (cancelled ${cancelledCount} bot-owned open orders)`);
    return this.getBotById(botId, actor);
  }
  async resumeBot(botId, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    if (row.status !== "PAUSED" && row.status !== "READY" && row.status !== "STOPPED" && row.status !== "RISK_LOCKED") {
      throw new Error(`Cannot resume bot from status ${row.status}`);
    }
    return this.startBot(botId, actor);
  }
  async stopBot(botId, actor, reason = "BOT_STOPPED") {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    const cancelledCount = await this.cancelBotOwnedOpenOrders(row, reason);
    await this.dbMgr.execute(
      `UPDATE volume_bots SET status = 'STOPPED', enabled = 0, updated_at = ? WHERE id = ?`,
      [Date.now(), botId],
      "worker"
    );
    await this.insertLog(botId, row.execution_mode, "INFO", "BOT_STOPPED", `Bot stopped (${reason}); cancelled ${cancelledCount} bot-owned open orders`);
    return this.getBotById(botId, actor);
  }
  async emergencyStopBot(botId, actor, reason = "OPERATOR_EMERGENCY_STOP") {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    const cancelledCount = await this.cancelBotOwnedOpenOrders(row, reason);
    const riskState = this.parseRiskState(row);
    riskState.emergencyStopped = true;
    riskState.riskLocked = true;
    riskState.riskLockReason = reason;
    await this.dbMgr.execute(
      `UPDATE volume_bots
       SET status = 'STOPPED', enabled = 0, emergency_stopped = 1, last_error = ?,
           risk_state_json = ?, updated_at = ?
       WHERE id = ?`,
      [reason, JSON.stringify(riskState), Date.now(), botId],
      "worker"
    );
    await this.insertLog(botId, row.execution_mode, "RISK", "EMERGENCY_STOP", `Emergency stop triggered: ${reason} (cancelled ${cancelledCount} bot-owned orders)`);
    return this.getBotById(botId, actor);
  }
  async cloneBot(botId, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForRead(actor, row);
    const cfg = this.parseConfig(row);
    return this.createBot(
      {
        ...cfg,
        botName: `${cfg.botName} (Clone)`
      },
      actor,
      { deploy: false }
    );
  }
  async deleteBot(botId, actor) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForWrite(actor, row);
    await this.cancelBotOwnedOpenOrders(row, "BOT_DELETED");
    await this.dbMgr.execute("DELETE FROM volume_bots WHERE id = ?", [botId], "worker");
  }
  async migrateLegacyAutoTradeBot(input, actor) {
    const legacyKey = input.id || `legacy_${input.targetPair}`;
    const existing = await this.dbMgr.queryOne(
      "SELECT * FROM volume_bots WHERE migrated_from_legacy_id = ?",
      [legacyKey],
      "worker"
    );
    if (existing) {
      return this.toDTO(existing);
    }
    const pair = this.getPairConfigStrict(input.targetPair);
    const side = input.executionMode === "sell_first" ? "SELL" : "BUY";
    const intervalMs = Math.max(1e3, Math.round((input.intervalSeconds || 3) * 1e3));
    const defaultLot = PrecisionMath.formatAtomicToDecimal(BigInt(pair.minOrderSize), pair.basePrecision);
    const defaultTick = pair.quotePrecision === 0 ? "100" : PrecisionMath.formatAtomicToDecimal(1n, pair.quotePrecision);
    const created = await this.createBot(
      {
        botName: `${pair.id} Volume Bot (Migrated)`,
        presetId: "CUSTOM",
        pairId: pair.id,
        accountId: input.accountId || (actor.role === "admin" ? "usr_mm_01" : actor.userId),
        environment: input.environment || "DEMO",
        executionMode: "SIMULATION",
        executionSide: side,
        targetVolume: String(input.targetVolume || 1),
        minSliceSize: String(Math.max(Number(defaultLot), input.minOrderSize || Number(defaultLot))),
        maxSliceSize: String(Math.max(input.maxOrderSize || 0.1, input.minOrderSize || Number(defaultLot))),
        autoStopOnTarget: input.autoStopOnTarget !== false,
        minIntervalMs: intervalMs,
        maxIntervalMs: intervalMs + 1e3,
        pauseBetweenWindowsMs: 0,
        maxOrdersPerMinute: 30,
        orderTimeoutMs: 3e4,
        partialFillRetryLimit: 3,
        cooldownAfterFailureMs: 5e3,
        strategy: "TWAP",
        twapDurationMs: Math.max(intervalMs * 10, 6e4),
        referencePriceSource: "HYBRID",
        minPriceCollar: "0",
        maxPriceCollar: "0",
        maxSlippageBps: 800,
        maxParticipationRateBps: 5e3,
        staleMarketDataMaxAgeMs: 6e4,
        tickSize: defaultTick,
        lotSize: defaultLot,
        maxBaseInventory: "0",
        maxQuoteInventory: "0",
        maxOrderNotional: "0",
        maxCumulativeExposure: "0",
        dailyExecutionLimit: "0",
        maxOpenOrders: 5,
        selfTradePrevention: true
      },
      actor,
      { deploy: true, migratedFromLegacyId: legacyKey }
    );
    return created;
  }
  // =========================================================================
  // READS & QUERIES
  // =========================================================================
  async listBots(actor, filters) {
    let sql = "SELECT * FROM volume_bots WHERE 1=1";
    const params = [];
    if (actor.role !== "admin" && actor.role !== "compliance") {
      if (actor.role === "market_maker") {
        sql += " AND (owner_id = ? OR account_id = ? OR account_id = 'usr_mm_01')";
        params.push(actor.userId, actor.userId);
      } else {
        sql += " AND (owner_id = ? OR account_id = ?)";
        params.push(actor.userId, actor.userId);
      }
    }
    if (filters?.environment) {
      sql += " AND environment = ?";
      params.push(filters.environment.toUpperCase());
    }
    if (filters?.executionMode) {
      sql += " AND execution_mode = ?";
      params.push(filters.executionMode.toUpperCase());
    }
    if (filters?.pairId) {
      sql += " AND pair_id = ?";
      params.push(filters.pairId);
    }
    sql += " ORDER BY updated_at DESC";
    const rows = await this.dbMgr.query(sql, params, "worker");
    return Promise.all(rows.map((r) => this.toDTO(r)));
  }
  async getBotById(botId, actor) {
    let row = await this.getRowStrict(botId);
    this.assertAuthorizedForRead(actor, row);
    if (row.execution_mode === "LIVE") {
      await this.reconcileBotOrdersAndTrades(row, this.getPairConfigStrict(row.pair_id), Date.now());
      row = await this.getRowStrict(botId);
    }
    return this.toDTO(row);
  }
  async getBotHistory(botId, actor, limit = 100) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForRead(actor, row);
    if (row.execution_mode === "LIVE") {
      await this.reconcileBotOrdersAndTrades(row, this.getPairConfigStrict(row.pair_id), Date.now());
    }
    const safeLimit = Math.max(1, Math.min(500, limit));
    const [orders, trades, simEvents, configVersions] = await Promise.all([
      this.dbMgr.query(
        "SELECT * FROM volume_bot_orders WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?",
        [botId, safeLimit],
        "worker"
      ),
      this.dbMgr.query(
        "SELECT * FROM volume_bot_trades WHERE bot_id = ? ORDER BY timestamp DESC LIMIT ?",
        [botId, safeLimit],
        "worker"
      ),
      this.dbMgr.query(
        "SELECT * FROM volume_bot_sim_events WHERE bot_id = ? ORDER BY timestamp DESC LIMIT ?",
        [botId, safeLimit],
        "worker"
      ),
      this.dbMgr.query(
        "SELECT id, bot_id, config_version, changed_by, reason, created_at FROM volume_bot_config_versions WHERE bot_id = ? ORDER BY config_version DESC LIMIT 50",
        [botId],
        "worker"
      )
    ]);
    return { orders, trades, simEvents, configVersions };
  }
  async getBotLogs(botId, actor, limit = 100) {
    const row = await this.getRowStrict(botId);
    this.assertAuthorizedForRead(actor, row);
    const safeLimit = Math.max(1, Math.min(500, limit));
    return this.dbMgr.query(
      "SELECT * FROM volume_bot_logs WHERE bot_id = ? ORDER BY timestamp DESC LIMIT ?",
      [botId, safeLimit],
      "worker"
    );
  }
  // =========================================================================
  // AUTHORITATIVE SCHEDULER & EXECUTION CYCLE
  // =========================================================================
  async executeSchedulerTick(nowMs = Date.now()) {
    const runningBots = await this.dbMgr.query(
      "SELECT * FROM volume_bots WHERE status = 'RUNNING' AND enabled = 1 AND emergency_stopped = 0",
      [],
      "worker"
    );
    for (const botRow of runningBots) {
      await this.executeBotCycle(botRow.id, nowMs);
    }
  }
  async executeBotCycle(botId, nowMs = Date.now()) {
    if (this.processingBotIds.has(botId)) {
      return this.toDTO(await this.getRowStrict(botId));
    }
    this.processingBotIds.add(botId);
    try {
      let row = await this.getRowStrict(botId);
      if (row.status !== "RUNNING" || !row.enabled || row.emergency_stopped) {
        return this.toDTO(row);
      }
      const config = this.parseConfig(row);
      const pair = this.getPairConfigStrict(row.pair_id);
      const checkpoint = this.parseCheckpoint(row);
      const riskState = this.parseRiskState(row);
      const today = currentUtcDay();
      if (row.daily_reset_day !== today) {
        await this.dbMgr.execute(
          "UPDATE volume_bots SET daily_executed_quote_atomic = '0', daily_reset_day = ?, updated_at = ? WHERE id = ?",
          [today, nowMs, botId],
          "worker"
        );
        row = await this.getRowStrict(botId);
      }
      await this.reconcileBotOrdersAndTrades(row, pair, nowMs);
      row = await this.getRowStrict(botId);
      const remainingQty = PrecisionMath.safeBigInt(row.remaining_qty_atomic);
      if (config.autoStopOnTarget && remainingQty <= 0n) {
        await this.cancelBotOwnedOpenOrders(row, "TARGET_COMPLETED");
        await this.dbMgr.execute(
          `UPDATE volume_bots SET status = 'COMPLETED', enabled = 0, updated_at = ? WHERE id = ?`,
          [nowMs, botId],
          "worker"
        );
        await this.insertLog(botId, row.execution_mode, "EXECUTION", "TARGET_COMPLETED", "Target execution volume reached 100% from verified trade records");
        return this.toDTO(await this.getRowStrict(botId));
      }
      await this.expireTimedOutOrders(row, config, checkpoint, riskState, nowMs);
      row = await this.getRowStrict(botId);
      if (checkpoint.lastSliceRetryCount > config.partialFillRetryLimit && config.partialFillRetryLimit > 0) {
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        await this.lockBotRisk(row, riskState, `PARTIAL_FILL_RETRY_LIMIT_EXCEEDED (${checkpoint.lastSliceRetryCount}/${config.partialFillRetryLimit})`, nowMs);
        return this.toDTO(await this.getRowStrict(botId));
      }
      if (!pair.isActive || pair.tradingStatus !== "OPEN") {
        checkpoint.lastActionReason = `MARKET_NOT_OPEN (${pair.tradingStatus})`;
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        return this.toDTO(await this.getRowStrict(botId));
      }
      if (config.executionWindowStartMs && nowMs < config.executionWindowStartMs) {
        checkpoint.lastActionReason = "BEFORE_EXECUTION_WINDOW";
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        return this.toDTO(await this.getRowStrict(botId));
      }
      if (config.executionWindowEndMs && nowMs > config.executionWindowEndMs) {
        await this.cancelBotOwnedOpenOrders(row, "EXECUTION_WINDOW_ENDED");
        await this.dbMgr.execute("UPDATE volume_bots SET status = 'PAUSED', enabled = 0, updated_at = ? WHERE id = ?", [nowMs, botId], "worker");
        await this.insertLog(botId, row.execution_mode, "INFO", "WINDOW_ENDED", "Execution window ended; bot paused");
        return this.toDTO(await this.getRowStrict(botId));
      }
      if (checkpoint.cooldownUntil > nowMs) {
        checkpoint.lastActionReason = "COOLDOWN_ACTIVE";
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        return this.toDTO(await this.getRowStrict(botId));
      }
      if (checkpoint.nextScheduledAt > nowMs) {
        return this.toDTO(row);
      }
      const oneMinuteAgo = nowMs - 6e4;
      checkpoint.recentOrderTimestamps = (checkpoint.recentOrderTimestamps || []).filter((ts) => ts >= oneMinuteAgo);
      if (checkpoint.recentOrderTimestamps.length >= config.maxOrdersPerMinute) {
        checkpoint.lastActionReason = "RATE_LIMIT_MAX_ORDERS_PER_MIN";
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        return this.toDTO(await this.getRowStrict(botId));
      }
      const openBotOrders = await this.getOpenBotOrders(botId);
      riskState.openOrdersCount = openBotOrders.length;
      if (openBotOrders.length >= config.maxOpenOrders) {
        checkpoint.lastActionReason = `MAX_OPEN_ORDERS_REACHED (${openBotOrders.length}/${config.maxOpenOrders})`;
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        return this.toDTO(await this.getRowStrict(botId));
      }
      if (config.strategy === "ICEBERG" && openBotOrders.length > 0) {
        checkpoint.lastActionReason = "ICEBERG_WAITING_VISIBLE_CLIP";
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        return this.toDTO(await this.getRowStrict(botId));
      }
      const refCheck = await this.resolveReferencePriceAtomic(pair, config, nowMs);
      if (!refCheck.ok || refCheck.priceAtomic <= 0n) {
        if (refCheck.stale) riskState.staleDataBlocked = true;
        checkpoint.lastActionReason = refCheck.reason;
        checkpoint.cooldownUntil = nowMs + config.cooldownAfterFailureMs;
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        await this.insertLog(botId, row.execution_mode, "RISK", "REF_PRICE_BLOCKED", refCheck.reason);
        return this.toDTO(await this.getRowStrict(botId));
      }
      riskState.staleDataBlocked = false;
      const refPriceAtomic = refCheck.priceAtomic;
      checkpoint.lastReferencePriceAtomic = refPriceAtomic.toString();
      const plan = await this.planStrategySlice(row, config, pair, refPriceAtomic, openBotOrders, nowMs);
      if (!plan.ok) {
        if (plan.riskCode === "COLLAR") riskState.collarBreaches += 1;
        if (plan.riskCode === "SLIPPAGE") riskState.slippageBreaches += 1;
        if (plan.riskCode === "STP") riskState.stpInterceptions += 1;
        checkpoint.lastActionReason = plan.reason;
        checkpoint.nextScheduledAt = nowMs + this.computeNextDelayMs(config, checkpoint.sliceIndex);
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        await this.insertLog(botId, row.execution_mode, plan.riskCode ? "RISK" : "WARN", plan.riskCode || "SLICE_SKIPPED", plan.reason);
        return this.toDTO(await this.getRowStrict(botId));
      }
      const riskDecision = await this.checkPreTradeRiskAndBalances(
        row,
        config,
        pair,
        plan.orderPriceAtomic,
        plan.sliceQtyAtomic,
        openBotOrders,
        riskState,
        nowMs
      );
      if (!riskDecision.ok) {
        const formattedReason = `[${riskDecision.code}] ${riskDecision.reason}`;
        checkpoint.consecutiveFailures += 1;
        checkpoint.cooldownUntil = nowMs + config.cooldownAfterFailureMs;
        checkpoint.lastActionReason = formattedReason;
        await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
        if (riskDecision.hardLock) {
          await this.lockBotRisk(row, riskState, formattedReason, nowMs);
        } else {
          await this.insertLog(botId, row.execution_mode, "RISK", riskDecision.code, formattedReason);
        }
        return this.toDTO(await this.getRowStrict(botId));
      }
      checkpoint.sliceIndex += 1;
      checkpoint.lastIdempotencyNonce += 1;
      const idempotencyKey = `vbot_${botId}_v${row.config_version}_s${checkpoint.sliceIndex}_n${checkpoint.lastIdempotencyNonce}`;
      await this.submitPlannedSliceOrder({
        row,
        config,
        pair,
        orderPriceAtomic: plan.orderPriceAtomic,
        sliceQtyAtomic: plan.sliceQtyAtomic,
        refPriceAtomic,
        idempotencyKey,
        checkpoint,
        riskState,
        nowMs
      });
      checkpoint.consecutiveFailures = 0;
      checkpoint.recentOrderTimestamps.push(nowMs);
      checkpoint.nextScheduledAt = nowMs + this.computeNextDelayMs(config, checkpoint.sliceIndex);
      checkpoint.lastActionReason = "ORDER_SUBMITTED";
      await this.saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs);
      const refreshed = await this.getRowStrict(botId);
      if (config.autoStopOnTarget && PrecisionMath.safeBigInt(refreshed.remaining_qty_atomic) <= 0n) {
        await this.cancelBotOwnedOpenOrders(refreshed, "TARGET_COMPLETED");
        await this.dbMgr.execute("UPDATE volume_bots SET status = 'COMPLETED', enabled = 0, updated_at = ? WHERE id = ?", [nowMs, botId], "worker");
        await this.insertLog(botId, refreshed.execution_mode, "EXECUTION", "TARGET_COMPLETED", "Target volume completed 100%");
      }
      return this.toDTO(await this.getRowStrict(botId));
    } finally {
      this.processingBotIds.delete(botId);
    }
  }
  // =========================================================================
  // ORDER SUBMISSION (IDEMPOTENT, SIMULATION-ISOLATED, LIVE-ENGINE)
  // =========================================================================
  async submitIdempotentOrderForBot(params) {
    const existing = await this.dbMgr.queryOne(
      "SELECT * FROM volume_bot_orders WHERE idempotency_key = ?",
      [params.idempotencyKey],
      "worker"
    );
    if (existing) {
      return { order: existing, duplicate: true };
    }
    const row = await this.getRowStrict(params.botId);
    const config = this.parseConfig(row);
    const pair = this.getPairConfigStrict(row.pair_id);
    const checkpoint = this.parseCheckpoint(row);
    const riskState = this.parseRiskState(row);
    const nowMs = params.nowMs ?? Date.now();
    const refCheck = await this.resolveReferencePriceAtomic(pair, config, nowMs);
    const refPriceAtomic = refCheck.priceAtomic > 0n ? refCheck.priceAtomic : params.priceAtomic;
    await this.submitPlannedSliceOrder({
      row,
      config,
      pair,
      orderPriceAtomic: params.priceAtomic,
      sliceQtyAtomic: params.amountAtomic,
      refPriceAtomic,
      idempotencyKey: params.idempotencyKey,
      checkpoint,
      riskState,
      nowMs
    });
    const created = await this.dbMgr.queryOne(
      "SELECT * FROM volume_bot_orders WHERE idempotency_key = ?",
      [params.idempotencyKey],
      "worker"
    );
    if (!created) throw new Error("Order persistence failed");
    return { order: created, duplicate: false };
  }
  async submitPlannedSliceOrder(params) {
    const { row, config, pair, orderPriceAtomic, sliceQtyAtomic, refPriceAtomic, idempotencyKey, nowMs } = params;
    const dup = await this.dbMgr.queryOne(
      "SELECT * FROM volume_bot_orders WHERE idempotency_key = ?",
      [idempotencyKey],
      "worker"
    );
    if (dup) return;
    const expiresAt = nowMs + config.orderTimeoutMs;
    if (row.execution_mode === "SIMULATION") {
      const simOrderId = `simord_${crypto12.randomBytes(8).toString("hex")}`;
      await this.dbMgr.execute(
        `INSERT INTO volume_bot_orders (
          id, bot_id, idempotency_key, pair_id, execution_mode, side, order_type,
          price_atomic, amount_atomic, filled_amount_atomic, remaining_amount_atomic,
          status, retry_count, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'SIMULATION', ?, 'LIMIT', ?, ?, '0', ?, 'ACCEPTED', 0, ?, ?, ?)`,
        [
          simOrderId,
          row.id,
          idempotencyKey,
          pair.id,
          row.execution_side,
          orderPriceAtomic.toString(),
          sliceQtyAtomic.toString(),
          sliceQtyAtomic.toString(),
          expiresAt,
          nowMs,
          nowMs
        ],
        "worker"
      );
      await this.dbMgr.execute(
        "UPDATE volume_bots SET submitted_orders_count = submitted_orders_count + 1, accepted_orders_count = accepted_orders_count + 1, last_execution_at = ?, updated_at = ? WHERE id = ?",
        [nowMs, nowMs, row.id],
        "worker"
      );
      const simMatch = this.evaluateSimulatedMatch(pair, row.execution_side, orderPriceAtomic, sliceQtyAtomic, row.account_id);
      if (simMatch.filledAtomic > 0n) {
        const simTradeId = `simtrd_${crypto12.randomBytes(8).toString("hex")}`;
        const feeBps = simMatch.isTaker ? pair.takerFeeBps : pair.makerFeeBps;
        const feeAsset = row.execution_side === "BUY" ? pair.baseAsset : pair.quoteAsset;
        const feeBaseSource = row.execution_side === "BUY" ? simMatch.filledAtomic : simMatch.quoteTotalAtomic;
        const { feeAtomic } = PrecisionMath.calculateFeeBpsAtomic(feeBaseSource, feeBps);
        const slippageBps = Number(PrecisionMath.computePriceDeviationBps(simMatch.execPriceAtomic, refPriceAtomic));
        await this.dbMgr.runInTransaction(async () => {
          const remainingAfter = sliceQtyAtomic - simMatch.filledAtomic;
          const nextOrdStatus = remainingAfter === 0n ? "FILLED" : "PARTIALLY_FILLED";
          await this.dbMgr.execute(
            `UPDATE volume_bot_orders
             SET filled_amount_atomic = ?, remaining_amount_atomic = ?, status = ?, updated_at = ?
             WHERE id = ?`,
            [simMatch.filledAtomic.toString(), remainingAfter.toString(), nextOrdStatus, nowMs, simOrderId],
            "worker"
          );
          await this.dbMgr.execute(
            `INSERT INTO volume_bot_sim_events (
              id, bot_id, pair_id, event_type, side, price_atomic, amount_atomic, quote_total_atomic,
              fee_atomic, order_id, trade_id, details_json, timestamp
            ) VALUES (?, ?, ?, 'SIM_FILL', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              `simevt_${crypto12.randomBytes(8).toString("hex")}`,
              row.id,
              pair.id,
              row.execution_side,
              simMatch.execPriceAtomic.toString(),
              simMatch.filledAtomic.toString(),
              simMatch.quoteTotalAtomic.toString(),
              feeAtomic.toString(),
              simOrderId,
              simTradeId,
              JSON.stringify({ strategy: config.strategy, referencePriceAtomic: refPriceAtomic.toString() }),
              nowMs
            ],
            "worker"
          );
          await this.recordBotTradeAtomic({
            botId: row.id,
            tradeId: simTradeId,
            orderId: simOrderId,
            pairId: pair.id,
            executionMode: "SIMULATION",
            side: row.execution_side,
            priceAtomic: simMatch.execPriceAtomic,
            amountAtomic: simMatch.filledAtomic,
            quoteTotalAtomic: simMatch.quoteTotalAtomic,
            feeAtomic,
            feeAsset,
            slippageBps,
            timestamp: nowMs,
            orderStatusAfter: nextOrdStatus
          });
        }, { lane: "worker" });
        await this.insertLog(
          row.id,
          "SIMULATION",
          "EXECUTION",
          "SIM_TRADE_EXECUTED",
          `[SIM] Filled ${PrecisionMath.formatAtomicToDecimal(simMatch.filledAtomic, pair.basePrecision, true)} ${pair.baseAsset} @ ${PrecisionMath.formatAtomicToDecimal(simMatch.execPriceAtomic, pair.quotePrecision, true)} ${pair.quoteAsset}`,
          { orderId: simOrderId, tradeId: simTradeId, slippageBps }
        );
      } else {
        await this.insertLog(
          row.id,
          "SIMULATION",
          "INFO",
          "SIM_ORDER_RESTING",
          `[SIM] Placed resting ${row.execution_side} LIMIT ${PrecisionMath.formatAtomicToDecimal(sliceQtyAtomic, pair.basePrecision, true)} ${pair.baseAsset} @ ${PrecisionMath.formatAtomicToDecimal(orderPriceAtomic, pair.quotePrecision, true)}`,
          { orderId: simOrderId }
        );
      }
      return;
    }
    const engine = this.engineManager.getEngine(pair.id);
    const liveOrderId = `vord_${crypto12.randomBytes(8).toString("hex")}`;
    await this.dbMgr.execute(
      `INSERT INTO volume_bot_orders (
        id, bot_id, idempotency_key, pair_id, execution_mode, side, order_type,
        price_atomic, amount_atomic, filled_amount_atomic, remaining_amount_atomic,
        status, retry_count, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'LIVE', ?, 'LIMIT', ?, ?, '0', ?, 'SUBMITTED', 0, ?, ?, ?)`,
      [
        liveOrderId,
        row.id,
        idempotencyKey,
        pair.id,
        row.execution_side,
        orderPriceAtomic.toString(),
        sliceQtyAtomic.toString(),
        sliceQtyAtomic.toString(),
        expiresAt,
        nowMs,
        nowMs
      ],
      "worker"
    );
    await this.dbMgr.execute(
      "UPDATE volume_bots SET submitted_orders_count = submitted_orders_count + 1, last_execution_at = ?, updated_at = ? WHERE id = ?",
      [nowMs, nowMs, row.id],
      "worker"
    );
    try {
      const result = await engine.submitOrder({
        orderId: liveOrderId,
        clientOrderId: idempotencyKey,
        userId: row.account_id,
        side: row.execution_side,
        orderType: "LIMIT",
        price: Number(orderPriceAtomic),
        amount: Number(sliceQtyAtomic)
      });
      const mappedStatus = result.status === "NEW" ? "ACCEPTED" : result.status === "PARTIALLY_FILLED" ? "PARTIALLY_FILLED" : result.status === "FILLED" ? "FILLED" : result.status === "CANCELLED" ? "CANCELLED" : "REJECTED";
      const dbOrder = await this.dbMgr.queryOne("SELECT filled_amount, remaining_amount FROM orders WHERE id = ?", [liveOrderId]);
      const filledAtomic = dbOrder ? PrecisionMath.safeBigInt(dbOrder.filled_amount) : 0n;
      const remainingAtomic = dbOrder ? PrecisionMath.safeBigInt(dbOrder.remaining_amount) : sliceQtyAtomic;
      await this.dbMgr.runInTransaction(async () => {
        await this.dbMgr.execute(
          `UPDATE volume_bot_orders
           SET status = ?, filled_amount_atomic = ?, remaining_amount_atomic = ?, updated_at = ?
           WHERE id = ?`,
          [mappedStatus, filledAtomic.toString(), remainingAtomic.toString(), nowMs, liveOrderId],
          "worker"
        );
        await this.dbMgr.execute(
          "UPDATE volume_bots SET accepted_orders_count = accepted_orders_count + 1, updated_at = ? WHERE id = ?",
          [nowMs, row.id],
          "worker"
        );
        for (const fill of result.fills) {
          const fillPriceAtomic = PrecisionMath.safeBigInt(fill.price);
          const fillAmountAtomic = PrecisionMath.safeBigInt(fill.amount);
          const fillTotalAtomic = PrecisionMath.safeBigInt(fill.total);
          const fillFeeAtomic = PrecisionMath.safeBigInt(fill.takerFee);
          const feeAsset = row.execution_side === "BUY" ? pair.baseAsset : pair.quoteAsset;
          const slippageBps = Number(PrecisionMath.computePriceDeviationBps(fillPriceAtomic, refPriceAtomic));
          await this.recordBotTradeAtomic({
            botId: row.id,
            tradeId: fill.id,
            orderId: liveOrderId,
            pairId: pair.id,
            executionMode: "LIVE",
            side: row.execution_side,
            priceAtomic: fillPriceAtomic,
            amountAtomic: fillAmountAtomic,
            quoteTotalAtomic: fillTotalAtomic,
            feeAtomic: fillFeeAtomic,
            feeAsset,
            slippageBps,
            timestamp: fill.timestamp,
            orderStatusAfter: mappedStatus
          });
        }
      }, { lane: "worker" });
      await this.insertLog(
        row.id,
        "LIVE",
        result.fills.length > 0 ? "EXECUTION" : "INFO",
        result.fills.length > 0 ? "LIVE_ORDER_FILLED" : "LIVE_ORDER_ACCEPTED",
        `Order ${liveOrderId} -> ${mappedStatus} (${result.fills.length} fills)`,
        { orderId: liveOrderId, filledAtomic: filledAtomic.toString(), status: mappedStatus }
      );
    } catch (err) {
      const msg = err?.message || "MatchingEngine order rejected";
      await this.dbMgr.execute(
        `UPDATE volume_bot_orders SET status = 'REJECTED', last_error = ?, updated_at = ? WHERE id = ?`,
        [msg, nowMs, liveOrderId],
        "worker"
      );
      await this.dbMgr.execute(
        "UPDATE volume_bots SET rejected_orders_count = rejected_orders_count + 1, last_error = ?, updated_at = ? WHERE id = ?",
        [msg, nowMs, row.id],
        "worker"
      );
      await this.insertLog(row.id, "LIVE", "ERROR", "LIVE_ORDER_REJECTED", msg, { orderId: liveOrderId });
      throw err;
    }
  }
  // =========================================================================
  // TRADE DEDUPLICATION & ACCOUNTING (STRICTLY TRADE-DRIVEN)
  // =========================================================================
  /**
   * Records a trade atomically ONLY ONCE per (botId, tradeId, executionMode).
   * Submitted/open/cancelled/rejected orders never call this and never increment executed volume.
   */
  async recordBotTradeAtomic(params) {
    if (params.amountAtomic <= 0n) return false;
    return this.dbMgr.runInTransaction(async () => {
      const existing = await this.dbMgr.queryOne(
        "SELECT id FROM volume_bot_trades WHERE bot_id = ? AND trade_id = ? AND execution_mode = ?",
        [params.botId, params.tradeId, params.executionMode],
        "worker"
      );
      if (existing) {
        return false;
      }
      const bot = await this.dbMgr.queryOne(
        "SELECT * FROM volume_bots WHERE id = ? FOR UPDATE",
        [params.botId],
        "worker"
      );
      if (!bot) throw new Error(`Volume bot "${params.botId}" not found`);
      const targetAtomic = PrecisionMath.safeBigInt(bot.target_qty_atomic);
      const prevExecutedAtomic = PrecisionMath.safeBigInt(bot.executed_qty_atomic);
      const prevExecutedQuote = PrecisionMath.safeBigInt(bot.executed_quote_atomic);
      const prevTotalFees = PrecisionMath.safeBigInt(bot.total_fees_atomic);
      const prevWeightedNum = PrecisionMath.safeBigInt(bot.weighted_price_num_atomic);
      const prevDailyQuote = bot.daily_reset_day === currentUtcDay() ? PrecisionMath.safeBigInt(bot.daily_executed_quote_atomic) : 0n;
      const prevSlippageSum = PrecisionMath.safeBigInt(bot.total_slippage_bps_sum);
      const nextExecutedAtomic = prevExecutedAtomic + params.amountAtomic;
      const nextRemainingAtomic = targetAtomic > nextExecutedAtomic ? targetAtomic - nextExecutedAtomic : 0n;
      const nextExecutedQuote = prevExecutedQuote + params.quoteTotalAtomic;
      const nextTotalFees = prevTotalFees + params.feeAtomic;
      const nextWeightedNum = prevWeightedNum + params.priceAtomic * params.amountAtomic;
      const nextDailyQuote = prevDailyQuote + params.quoteTotalAtomic;
      const nextSlippageSum = prevSlippageSum + BigInt(Math.max(0, Math.trunc(params.slippageBps)));
      const partialDelta = params.orderStatusAfter === "PARTIALLY_FILLED" ? 1 : 0;
      const filledDelta = params.orderStatusAfter === "FILLED" ? 1 : 0;
      await this.dbMgr.execute(
        `INSERT INTO volume_bot_trades (
          id, trade_id, bot_id, order_id, pair_id, execution_mode, side,
          price_atomic, amount_atomic, quote_total_atomic, fee_atomic, fee_asset, slippage_bps, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `vbtrd_${crypto12.randomBytes(8).toString("hex")}`,
          params.tradeId,
          params.botId,
          params.orderId,
          params.pairId,
          params.executionMode,
          params.side,
          params.priceAtomic.toString(),
          params.amountAtomic.toString(),
          params.quoteTotalAtomic.toString(),
          params.feeAtomic.toString(),
          params.feeAsset,
          Math.max(0, Math.trunc(params.slippageBps)),
          params.timestamp
        ],
        "worker"
      );
      await this.dbMgr.execute(
        `UPDATE volume_bots
         SET executed_qty_atomic = ?, remaining_qty_atomic = ?, executed_quote_atomic = ?,
             total_fees_atomic = ?, weighted_price_num_atomic = ?, daily_executed_quote_atomic = ?,
             daily_reset_day = ?, total_trades_count = total_trades_count + 1,
             partial_fills_count = partial_fills_count + ?, filled_orders_count = filled_orders_count + ?,
             total_slippage_bps_sum = ?, last_execution_at = ?, updated_at = ?
         WHERE id = ?`,
        [
          nextExecutedAtomic.toString(),
          nextRemainingAtomic.toString(),
          nextExecutedQuote.toString(),
          nextTotalFees.toString(),
          nextWeightedNum.toString(),
          nextDailyQuote.toString(),
          currentUtcDay(),
          partialDelta,
          filledDelta,
          nextSlippageSum.toString(),
          params.timestamp,
          Date.now(),
          params.botId
        ],
        "worker"
      );
      return true;
    }, { lane: "worker" });
  }
  // =========================================================================
  // STRATEGY SLICING, PRICE PROTECTION, RISK & BALANCE CHECKS
  // =========================================================================
  async resolveReferencePriceAtomic(pair, config, nowMs) {
    const engine = this.engineManager.getEngine(pair.id);
    const depth = engine.getDepth(5);
    const bestBid = depth.bids[0]?.price || 0;
    const bestAsk = depth.asks[0]?.price || 0;
    let bookMidAtomic = 0n;
    if (bestBid > 0 && bestAsk > 0) {
      bookMidAtomic = (BigInt(bestBid) + BigInt(bestAsk)) / 2n;
    } else if (bestBid > 0) {
      bookMidAtomic = BigInt(bestBid);
    } else if (bestAsk > 0) {
      bookMidAtomic = BigInt(bestAsk);
    } else {
      const lastTrade = await this.dbMgr.queryOne(
        "SELECT price FROM trades WHERE pair_id = ? ORDER BY timestamp DESC LIMIT 1",
        [pair.id],
        "worker"
      );
      if (lastTrade && Number(lastTrade.price) > 0) {
        bookMidAtomic = BigInt(Math.trunc(Number(lastTrade.price)));
      }
    }
    if (config.referencePriceSource === "INTERNAL_BOOK") {
      if (bookMidAtomic <= 0n) {
        return { ok: false, priceAtomic: 0n, reason: "INTERNAL_BOOK_NO_REFERENCE_PRICE" };
      }
      return { ok: true, priceAtomic: bookMidAtomic, reason: "INTERNAL_BOOK_MID" };
    }
    const refProvider = config.referenceProvider || "aggregated";
    const refSymbol = pair.baseAsset === "USDT" && pair.quoteAsset === "IDR" ? "USDTIDR" : `${pair.baseAsset}USDT`;
    const agg = this.priceAggregator?.getAggregatedPrice(refSymbol);
    const fxCfg = this.priceAggregator?.getFxRate();
    const fxRate = fxCfg && fxCfg.usdtIdrRate > 0 ? fxCfg.usdtIdrRate : 16250;
    const providerPrice = resolveReferencePriceFromAggregate(agg, refProvider);
    if (agg && providerPrice > 0) {
      const ageMs = nowMs - agg.lastUpdated;
      const fxStale = pair.quoteAsset === "IDR" && refSymbol !== "USDTIDR" && Boolean(fxCfg?.isStale);
      if (ageMs > config.staleMarketDataMaxAgeMs || agg.status === "STALE" || agg.status === "INVALID" || fxStale) {
        if (config.referencePriceSource === "AGGREGATED_FEED") {
          return {
            ok: false,
            priceAtomic: 0n,
            stale: true,
            reason: `STALE_REFERENCE_DATA (${refProvider}:${refSymbol}, age=${ageMs}ms > max=${config.staleMarketDataMaxAgeMs}ms, fxStale=${fxStale})`
          };
        }
      } else {
        const quoteMultiplier = refSymbol === "USDTIDR" ? 1 : pair.quoteAsset === "IDR" ? fxRate : 1;
        const estimatedQuote = (providerPrice * quoteMultiplier).toFixed(pair.quotePrecision);
        const feedAtomic = PrecisionMath.parseDecimalToAtomic(estimatedQuote, pair.quotePrecision);
        if (feedAtomic > 0n) {
          return {
            ok: true,
            priceAtomic: feedAtomic,
            reason: `WS_FEED_${refProvider.toUpperCase()} (${refSymbol})`
          };
        }
      }
    } else if (config.referencePriceSource === "AGGREGATED_FEED") {
      return {
        ok: false,
        priceAtomic: 0n,
        stale: true,
        reason: `AGGREGATED_FEED_UNAVAILABLE (${refProvider}:${refSymbol})`
      };
    }
    if (bookMidAtomic > 0n) {
      return { ok: true, priceAtomic: bookMidAtomic, reason: "HYBRID_BOOK_FALLBACK" };
    }
    return { ok: false, priceAtomic: 0n, reason: "NO_VALID_REFERENCE_PRICE" };
  }
  async planStrategySlice(row, config, pair, refPriceAtomic, openBotOrders, nowMs) {
    const tickAtomic = PrecisionMath.parseDecimalToAtomic(config.tickSize, pair.quotePrecision);
    const lotAtomic = PrecisionMath.parseDecimalToAtomic(config.lotSize, pair.basePrecision);
    const minSliceAtomic = PrecisionMath.parseDecimalToAtomic(config.minSliceSize, pair.basePrecision);
    const maxSliceAtomic = PrecisionMath.parseDecimalToAtomic(config.maxSliceSize, pair.basePrecision);
    const remainingQtyAtomic = PrecisionMath.safeBigInt(row.remaining_qty_atomic);
    const openLockedBase = openBotOrders.reduce(
      (sum, o) => sum + PrecisionMath.safeBigInt(o.remaining_amount_atomic),
      0n
    );
    let effectiveRemaining = remainingQtyAtomic > openLockedBase ? remainingQtyAtomic - openLockedBase : remainingQtyAtomic;
    if (effectiveRemaining <= 0n) {
      return { ok: false, orderPriceAtomic: 0n, sliceQtyAtomic: 0n, reason: "REMAINING_QTY_COVERED_BY_OPEN_ORDERS" };
    }
    let rawSliceAtomic = minSliceAtomic;
    if (config.strategy === "TWAP") {
      const avgInterval = Math.max(500, Math.trunc((config.minIntervalMs + config.maxIntervalMs) / 2));
      const totalSlices = Math.max(1, Math.trunc((config.twapDurationMs || 3e5) / avgInterval));
      const targetPerSlice = PrecisionMath.safeBigInt(row.target_qty_atomic) / BigInt(totalSlices);
      rawSliceAtomic = PrecisionMath.maxBigInt(minSliceAtomic, PrecisionMath.minBigInt(maxSliceAtomic, targetPerSlice));
    } else if (config.strategy === "VWAP") {
      const lookbackMs = (config.vwapLookbackMinutes || 30) * 6e4;
      const recentMarketTrades = await this.dbMgr.query(
        "SELECT amount FROM trades WHERE pair_id = ? AND timestamp >= ?",
        [pair.id, nowMs - lookbackMs],
        "worker"
      );
      if (recentMarketTrades.length > 0) {
        let totalVolAtomic = 0n;
        for (const t of recentMarketTrades) {
          totalVolAtomic += PrecisionMath.safeBigInt(t.amount);
        }
        const participationCap = totalVolAtomic * BigInt(config.maxParticipationRateBps) / 10000n;
        const avgSlice = totalVolAtomic / BigInt(Math.max(1, recentMarketTrades.length));
        const vwapTarget = PrecisionMath.minBigInt(participationCap > 0n ? participationCap : maxSliceAtomic, avgSlice > 0n ? avgSlice : minSliceAtomic);
        rawSliceAtomic = PrecisionMath.maxBigInt(minSliceAtomic, PrecisionMath.minBigInt(maxSliceAtomic, vwapTarget));
      } else {
        rawSliceAtomic = minSliceAtomic;
      }
    } else if (config.strategy === "ICEBERG") {
      const ratioBps = BigInt(Math.max(1, Math.min(100, config.icebergVisibleRatioPct || 20)) * 100);
      const clip = effectiveRemaining * ratioBps / 10000n;
      rawSliceAtomic = PrecisionMath.maxBigInt(minSliceAtomic, PrecisionMath.minBigInt(maxSliceAtomic, clip));
    } else {
      const span = maxSliceAtomic - minSliceAtomic;
      if (span > 0n) {
        const entropy = BigInt(nowMs) + BigInt(row.submitted_orders_count + 1) * 7919n;
        rawSliceAtomic = PrecisionMath.deterministicBigIntInRange(minSliceAtomic, maxSliceAtomic, entropy);
      } else {
        rawSliceAtomic = minSliceAtomic;
      }
    }
    let sliceQtyAtomic = PrecisionMath.minBigInt(rawSliceAtomic, effectiveRemaining);
    if (config.maxOrderQty) {
      const maxOrderQtyAtomic = PrecisionMath.parseDecimalToAtomic(config.maxOrderQty, pair.basePrecision);
      if (maxOrderQtyAtomic > 0n) {
        sliceQtyAtomic = PrecisionMath.minBigInt(sliceQtyAtomic, maxOrderQtyAtomic);
      }
    }
    sliceQtyAtomic = PrecisionMath.normalizeQtyToLot(sliceQtyAtomic, lotAtomic, "floor");
    if (sliceQtyAtomic < BigInt(pair.minOrderSize)) {
      if (effectiveRemaining >= BigInt(pair.minOrderSize) && effectiveRemaining <= maxSliceAtomic) {
        sliceQtyAtomic = PrecisionMath.normalizeQtyToLot(effectiveRemaining, lotAtomic, "floor");
      }
    }
    if (sliceQtyAtomic < BigInt(pair.minOrderSize) || sliceQtyAtomic <= 0n) {
      return { ok: false, orderPriceAtomic: 0n, sliceQtyAtomic: 0n, reason: "SLICE_BELOW_MIN_ORDER_SIZE" };
    }
    const engine = this.engineManager.getEngine(pair.id);
    const oppositeBook = row.execution_side === "BUY" ? engine.book.asks : engine.book.bids;
    const sameBook = row.execution_side === "BUY" ? engine.book.bids : engine.book.asks;
    const bestOppositeNonSelf = oppositeBook.find((o) => o.userId !== row.account_id);
    const bestOppositeAny = oppositeBook[0];
    const bestSame = sameBook[0];
    let targetPriceAtomic = refPriceAtomic;
    if (config.strategy === "PASSIVE_LIMIT") {
      const anchor = bestSame ? BigInt(bestSame.price) : refPriceAtomic;
      const offsetTicks = Math.max(0, config.passiveOffsetTicks ?? 1);
      targetPriceAtomic = row.execution_side === "BUY" ? PrecisionMath.applyTickOffsetAtomic(anchor, tickAtomic, -offsetTicks) : PrecisionMath.applyTickOffsetAtomic(anchor, tickAtomic, offsetTicks);
      if (bestOppositeAny) {
        const oppPrice = BigInt(bestOppositeAny.price);
        if (row.execution_side === "BUY" && targetPriceAtomic >= oppPrice) {
          targetPriceAtomic = oppPrice > tickAtomic ? oppPrice - tickAtomic : oppPrice;
        } else if (row.execution_side === "SELL" && targetPriceAtomic <= oppPrice) {
          targetPriceAtomic = oppPrice + tickAtomic;
        }
      }
    } else if (config.strategy === "AGGRESSIVE_LIMIT") {
      if (!bestOppositeAny) {
        targetPriceAtomic = refPriceAtomic;
      } else if (!bestOppositeNonSelf) {
        return {
          ok: false,
          orderPriceAtomic: 0n,
          sliceQtyAtomic: 0n,
          riskCode: "STP",
          reason: "SELF_TRADE_PREVENTION: Only own-account orders exist on opposite book"
        };
      } else {
        const aggTicks = Math.max(0, config.aggressiveMaxTicks ?? 1);
        const oppPrice = BigInt(bestOppositeNonSelf.price);
        targetPriceAtomic = row.execution_side === "BUY" ? PrecisionMath.applyTickOffsetAtomic(oppPrice, tickAtomic, aggTicks) : PrecisionMath.applyTickOffsetAtomic(oppPrice, tickAtomic, -aggTicks);
      }
    } else {
      if (bestOppositeNonSelf) {
        const oppPrice = BigInt(bestOppositeNonSelf.price);
        const dev = PrecisionMath.computePriceDeviationBps(oppPrice, refPriceAtomic);
        if (dev <= BigInt(config.maxSlippageBps)) {
          targetPriceAtomic = oppPrice;
        } else {
          return {
            ok: false,
            orderPriceAtomic: 0n,
            sliceQtyAtomic: 0n,
            riskCode: "SLIPPAGE",
            reason: `MAX_SLIPPAGE_EXCEEDED: best opposite ${oppPrice} deviates ${dev} bps > limit ${config.maxSlippageBps} bps from ref ${refPriceAtomic}`
          };
        }
      } else if (bestOppositeAny && bestOppositeAny.userId === row.account_id) {
        targetPriceAtomic = row.execution_side === "BUY" ? PrecisionMath.minBigInt(refPriceAtomic, BigInt(bestOppositeAny.price) > tickAtomic ? BigInt(bestOppositeAny.price) - tickAtomic : refPriceAtomic) : PrecisionMath.maxBigInt(refPriceAtomic, BigInt(bestOppositeAny.price) + tickAtomic);
      }
    }
    const orderPriceAtomic = PrecisionMath.normalizePriceToTick(
      targetPriceAtomic,
      tickAtomic,
      row.execution_side === "BUY" ? "floor" : "ceil"
    );
    if (orderPriceAtomic <= 0n) {
      return { ok: false, orderPriceAtomic: 0n, sliceQtyAtomic: 0n, reason: "NORMALIZED_PRICE_ZERO" };
    }
    const minCollarAtomic = PrecisionMath.parseDecimalToAtomic(config.minPriceCollar || "0", pair.quotePrecision);
    const maxCollarAtomic = PrecisionMath.parseDecimalToAtomic(config.maxPriceCollar || "0", pair.quotePrecision);
    if (minCollarAtomic > 0n && orderPriceAtomic < minCollarAtomic) {
      return {
        ok: false,
        orderPriceAtomic: 0n,
        sliceQtyAtomic: 0n,
        riskCode: "COLLAR",
        reason: `PRICE_COLLAR_BREACH: price ${orderPriceAtomic} < minPriceCollar ${minCollarAtomic}`
      };
    }
    if (maxCollarAtomic > 0n && orderPriceAtomic > maxCollarAtomic) {
      return {
        ok: false,
        orderPriceAtomic: 0n,
        sliceQtyAtomic: 0n,
        riskCode: "COLLAR",
        reason: `PRICE_COLLAR_BREACH: price ${orderPriceAtomic} > maxPriceCollar ${maxCollarAtomic}`
      };
    }
    const deviationBps = PrecisionMath.computePriceDeviationBps(orderPriceAtomic, refPriceAtomic);
    if (deviationBps > BigInt(config.maxSlippageBps)) {
      return {
        ok: false,
        orderPriceAtomic: 0n,
        sliceQtyAtomic: 0n,
        riskCode: "SLIPPAGE",
        reason: `MAX_SLIPPAGE_EXCEEDED: orderPrice ${orderPriceAtomic} deviates ${deviationBps} bps > max ${config.maxSlippageBps} bps`
      };
    }
    if (bestOppositeNonSelf && config.maxParticipationRateBps < 1e4) {
      const crossingOpposite = row.execution_side === "BUY" && BigInt(bestOppositeNonSelf.price) <= orderPriceAtomic || row.execution_side === "SELL" && BigInt(bestOppositeNonSelf.price) >= orderPriceAtomic;
      if (crossingOpposite) {
        let eligibleDepthAtomic = 0n;
        for (const o of oppositeBook) {
          if (o.userId === row.account_id) continue;
          const p = BigInt(o.price);
          if (row.execution_side === "BUY" && p <= orderPriceAtomic || row.execution_side === "SELL" && p >= orderPriceAtomic) {
            eligibleDepthAtomic += BigInt(o.remainingAmount);
          }
        }
        const maxParticipate = PrecisionMath.normalizeQtyToLot(
          eligibleDepthAtomic * BigInt(config.maxParticipationRateBps) / 10000n,
          lotAtomic,
          "floor"
        );
        if (maxParticipate >= BigInt(pair.minOrderSize) && sliceQtyAtomic > maxParticipate) {
          sliceQtyAtomic = maxParticipate;
        }
      }
    }
    return { ok: true, orderPriceAtomic, sliceQtyAtomic, reason: "PLANNED" };
  }
  async checkPreTradeRiskAndBalances(row, config, pair, orderPriceAtomic, sliceQtyAtomic, openBotOrders, riskState, nowMs) {
    const sliceNotionalAtomic = PrecisionMath.computeQuoteNotionalAtomic(orderPriceAtomic, sliceQtyAtomic, pair.basePrecision);
    const maxOrderNotionalAtomic = PrecisionMath.parseDecimalToAtomic(config.maxOrderNotional || "0", pair.quotePrecision);
    if (maxOrderNotionalAtomic > 0n && sliceNotionalAtomic > maxOrderNotionalAtomic) {
      return {
        ok: false,
        code: "MAX_ORDER_NOTIONAL_EXCEEDED",
        reason: `Order notional ${sliceNotionalAtomic} exceeds maxOrderNotional ${maxOrderNotionalAtomic}`
      };
    }
    let openExposureQuote = 0n;
    for (const o of openBotOrders) {
      openExposureQuote += PrecisionMath.computeQuoteNotionalAtomic(
        PrecisionMath.safeBigInt(o.price_atomic),
        PrecisionMath.safeBigInt(o.remaining_amount_atomic),
        pair.basePrecision
      );
    }
    riskState.activeExposureQuoteAtomic = openExposureQuote.toString();
    const executedQuoteAtomic = PrecisionMath.safeBigInt(row.executed_quote_atomic);
    const maxCumulativeExposureAtomic = PrecisionMath.parseDecimalToAtomic(config.maxCumulativeExposure || "0", pair.quotePrecision);
    if (maxCumulativeExposureAtomic > 0n && executedQuoteAtomic + openExposureQuote + sliceNotionalAtomic > maxCumulativeExposureAtomic) {
      return {
        ok: false,
        code: "MAX_CUMULATIVE_EXPOSURE_REACHED",
        reason: `Cumulative exposure limit reached (${executedQuoteAtomic + openExposureQuote + sliceNotionalAtomic} > ${maxCumulativeExposureAtomic})`,
        hardLock: true
      };
    }
    const dailyExecutedAtomic = PrecisionMath.safeBigInt(row.daily_executed_quote_atomic);
    const dailyLimitAtomic = PrecisionMath.parseDecimalToAtomic(config.dailyExecutionLimit || "0", pair.quotePrecision);
    if (dailyLimitAtomic > 0n && dailyExecutedAtomic + sliceNotionalAtomic > dailyLimitAtomic) {
      return {
        ok: false,
        code: "DAILY_EXECUTION_LIMIT_REACHED",
        reason: `Daily execution limit reached (${dailyExecutedAtomic + sliceNotionalAtomic} > ${dailyLimitAtomic})`,
        hardLock: true
      };
    }
    riskState.lastRiskCheckAt = nowMs;
    if (row.execution_mode === "LIVE") {
      const [baseBal, quoteBal] = await Promise.all([
        this.ledger.getBalance(row.account_id, pair.baseAsset),
        this.ledger.getBalance(row.account_id, pair.quoteAsset)
      ]);
      const availBase = BigInt(baseBal.available);
      const availQuote = BigInt(quoteBal.available);
      const lockedBase = BigInt(baseBal.lockedOrder);
      const lockedQuote = BigInt(quoteBal.lockedOrder);
      riskState.lastBalanceAvailableBaseAtomic = availBase.toString();
      riskState.lastBalanceAvailableQuoteAtomic = availQuote.toString();
      riskState.lastBalanceLockedBaseAtomic = lockedBase.toString();
      riskState.lastBalanceLockedQuoteAtomic = lockedQuote.toString();
      if (row.execution_side === "BUY" && availQuote < sliceNotionalAtomic) {
        riskState.balanceRejections += 1;
        return {
          ok: false,
          code: "INSUFFICIENT_QUOTE_BALANCE",
          reason: `Insufficient ${pair.quoteAsset} balance on ${row.account_id}: available=${availQuote}, required=${sliceNotionalAtomic}`,
          hardLock: true
        };
      }
      if (row.execution_side === "SELL" && availBase < sliceQtyAtomic) {
        riskState.balanceRejections += 1;
        return {
          ok: false,
          code: "INSUFFICIENT_BASE_BALANCE",
          reason: `Insufficient ${pair.baseAsset} balance on ${row.account_id}: available=${availBase}, required=${sliceQtyAtomic}`,
          hardLock: true
        };
      }
      const maxBaseInv = PrecisionMath.parseDecimalToAtomic(config.maxBaseInventory || "0", pair.basePrecision);
      if (maxBaseInv > 0n && row.execution_side === "BUY" && BigInt(baseBal.total) + sliceQtyAtomic > maxBaseInv) {
        return {
          ok: false,
          code: "MAX_BASE_INVENTORY_CAP",
          reason: `Base inventory cap exceeded: total=${baseBal.total} + slice=${sliceQtyAtomic} > maxBaseInventory=${maxBaseInv}`,
          hardLock: true
        };
      }
      const maxQuoteInv = PrecisionMath.parseDecimalToAtomic(config.maxQuoteInventory || "0", pair.quotePrecision);
      if (maxQuoteInv > 0n && row.execution_side === "SELL" && BigInt(quoteBal.total) + sliceNotionalAtomic > maxQuoteInv) {
        return {
          ok: false,
          code: "MAX_QUOTE_INVENTORY_CAP",
          reason: `Quote inventory cap exceeded: total=${quoteBal.total} + notional=${sliceNotionalAtomic} > maxQuoteInventory=${maxQuoteInv}`,
          hardLock: true
        };
      }
    } else {
      const maxBaseInv = PrecisionMath.parseDecimalToAtomic(config.maxBaseInventory || "0", pair.basePrecision);
      const executedBase = PrecisionMath.safeBigInt(row.executed_qty_atomic);
      if (maxBaseInv > 0n && row.execution_side === "BUY" && executedBase + sliceQtyAtomic > maxBaseInv) {
        return {
          ok: false,
          code: "MAX_BASE_INVENTORY_CAP",
          reason: `[SIM] Base inventory cap exceeded: ${executedBase + sliceQtyAtomic} > ${maxBaseInv}`,
          hardLock: true
        };
      }
      const maxQuoteInv = PrecisionMath.parseDecimalToAtomic(config.maxQuoteInventory || "0", pair.quotePrecision);
      if (maxQuoteInv > 0n && row.execution_side === "SELL" && executedQuoteAtomic + sliceNotionalAtomic > maxQuoteInv) {
        return {
          ok: false,
          code: "MAX_QUOTE_INVENTORY_CAP",
          reason: `[SIM] Quote inventory cap exceeded: ${executedQuoteAtomic + sliceNotionalAtomic} > ${maxQuoteInv}`,
          hardLock: true
        };
      }
    }
    return { ok: true, code: "OK", reason: "RISK_PASSED" };
  }
  // =========================================================================
  // RECONCILIATION, EXPIRY & CANCEL-ONLY-BOT-OWNED ORDERS
  // =========================================================================
  async recoverAll() {
    const bots = await this.dbMgr.query("SELECT * FROM volume_bots", [], "worker");
    const now = Date.now();
    for (const bot of bots) {
      try {
        const pair = this.getPairConfigStrict(bot.pair_id);
        await this.reconcileBotOrdersAndTrades(bot, pair, now);
        if (bot.status !== "RUNNING" || bot.emergency_stopped) {
          await this.cancelBotOwnedOpenOrders(bot, "STARTUP_RECONCILE_STOPPED_BOT");
        }
      } catch (err) {
        console.error(`[VolumeExecutionV2Service] Recovery error for bot ${bot.id}:`, err);
      }
    }
  }
  async reconcileBotOrdersAndTrades(row, pair, nowMs) {
    if (row.execution_mode !== "LIVE") return;
    const botOrders = await this.dbMgr.query(
      "SELECT * FROM volume_bot_orders WHERE bot_id = ? AND execution_mode = 'LIVE' AND status IN ('SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED')",
      [row.id],
      "worker"
    );
    for (const botOrd of botOrders) {
      const dbOrd = await this.dbMgr.queryOne("SELECT * FROM orders WHERE id = ?", [botOrd.id], "worker");
      if (!dbOrd) continue;
      const mappedStatus = dbOrd.status === "NEW" ? "ACCEPTED" : dbOrd.status === "PARTIALLY_FILLED" ? "PARTIALLY_FILLED" : dbOrd.status === "FILLED" ? "FILLED" : dbOrd.status === "CANCELLED" ? "CANCELLED" : "REJECTED";
      const filledAtomic = PrecisionMath.safeBigInt(dbOrd.filled_amount);
      const remainingAtomic = PrecisionMath.safeBigInt(dbOrd.remaining_amount);
      if (mappedStatus !== botOrd.status || filledAtomic.toString() !== botOrd.filled_amount_atomic || remainingAtomic.toString() !== botOrd.remaining_amount_atomic) {
        await this.dbMgr.execute(
          "UPDATE volume_bot_orders SET status = ?, filled_amount_atomic = ?, remaining_amount_atomic = ?, updated_at = ? WHERE id = ?",
          [mappedStatus, filledAtomic.toString(), remainingAtomic.toString(), nowMs, botOrd.id],
          "worker"
        );
      }
      const engineTrades = await this.dbMgr.query(
        "SELECT * FROM trades WHERE taker_order_id = ? OR maker_order_id = ?",
        [botOrd.id, botOrd.id],
        "worker"
      );
      for (const t of engineTrades) {
        const isMaker = t.maker_order_id === botOrd.id;
        const fee = isMaker ? t.maker_fee : t.taker_fee;
        const feeAsset = botOrd.side === "BUY" ? pair.baseAsset : pair.quoteAsset;
        await this.recordBotTradeAtomic({
          botId: row.id,
          tradeId: t.id,
          orderId: botOrd.id,
          pairId: pair.id,
          executionMode: "LIVE",
          side: botOrd.side,
          priceAtomic: PrecisionMath.safeBigInt(t.price),
          amountAtomic: PrecisionMath.safeBigInt(t.amount),
          quoteTotalAtomic: PrecisionMath.safeBigInt(t.total),
          feeAtomic: PrecisionMath.safeBigInt(fee),
          feeAsset,
          slippageBps: 0,
          timestamp: Number(t.timestamp),
          orderStatusAfter: mappedStatus
        });
      }
    }
  }
  async expireTimedOutOrders(row, _config, checkpoint, _riskState, nowMs) {
    const expiredOrders = await this.dbMgr.query(
      `SELECT * FROM volume_bot_orders
       WHERE bot_id = ? AND status IN ('SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED')
       AND expires_at IS NOT NULL AND expires_at <= ?`,
      [row.id, nowMs],
      "worker"
    );
    if (expiredOrders.length === 0) return;
    const engine = row.execution_mode === "LIVE" ? this.engineManager.getEngine(row.pair_id) : null;
    for (const ord of expiredOrders) {
      if (engine) {
        try {
          await engine.cancelOrder(ord.id, row.account_id);
        } catch {
        }
      }
      const isPartial = PrecisionMath.safeBigInt(ord.filled_amount_atomic) > 0n;
      if (isPartial) {
        checkpoint.lastSliceRetryCount += 1;
      }
      await this.dbMgr.runInTransaction(async () => {
        await this.dbMgr.execute(
          `UPDATE volume_bot_orders SET status = 'EXPIRED', retry_count = retry_count + 1, updated_at = ? WHERE id = ?`,
          [nowMs, ord.id],
          "worker"
        );
        await this.dbMgr.execute(
          "UPDATE volume_bots SET expired_orders_count = expired_orders_count + 1, cancelled_orders_count = cancelled_orders_count + 1, updated_at = ? WHERE id = ?",
          [nowMs, row.id],
          "worker"
        );
      }, { lane: "worker" });
      await this.insertLog(row.id, row.execution_mode, "WARN", "ORDER_EXPIRED", `Order ${ord.id} timed out and expired`, {
        orderId: ord.id,
        filledAtomic: ord.filled_amount_atomic,
        partialRetryCount: checkpoint.lastSliceRetryCount
      });
    }
    await this.saveCheckpointAndRisk(row.id, checkpoint, _riskState, nowMs);
  }
  /**
   * Cancels ONLY orders belonging explicitly to this bot in `volume_bot_orders`.
   * Never touches manual orders or other bots' orders on the same account.
   */
  async cancelBotOwnedOpenOrders(row, reason) {
    const openOrders = await this.getOpenBotOrders(row.id);
    if (openOrders.length === 0) return 0;
    let cancelled = 0;
    const now = Date.now();
    const engine = row.execution_mode === "LIVE" ? this.engineManager.getEngine(row.pair_id) : null;
    for (const ord of openOrders) {
      if (engine) {
        try {
          await engine.cancelOrder(ord.id, row.account_id);
        } catch {
        }
      }
      await this.dbMgr.execute(
        `UPDATE volume_bot_orders SET status = 'CANCELLED', last_error = ?, updated_at = ? WHERE id = ? AND bot_id = ?`,
        [reason, now, ord.id, row.id],
        "worker"
      );
      cancelled += 1;
    }
    if (cancelled > 0) {
      await this.dbMgr.execute(
        "UPDATE volume_bots SET cancelled_orders_count = cancelled_orders_count + ?, updated_at = ? WHERE id = ?",
        [cancelled, now, row.id],
        "worker"
      );
    }
    return cancelled;
  }
  async lockBotRisk(row, riskState, reason, nowMs) {
    await this.cancelBotOwnedOpenOrders(row, reason);
    riskState.riskLocked = true;
    riskState.riskLockReason = reason;
    await this.dbMgr.execute(
      `UPDATE volume_bots SET status = 'RISK_LOCKED', enabled = 0, last_error = ?, risk_state_json = ?, updated_at = ? WHERE id = ?`,
      [reason, JSON.stringify(riskState), nowMs, row.id],
      "worker"
    );
    await this.insertLog(row.id, row.execution_mode, "RISK", "BOT_RISK_LOCKED", reason);
  }
  // =========================================================================
  // SIMULATION MATCH EVALUATOR (READ-ONLY BOOK SNAPSHOT, ZERO MUTATION)
  // =========================================================================
  evaluateSimulatedMatch(pair, side, orderPriceAtomic, sliceQtyAtomic, botAccountId) {
    const engine = this.engineManager.getEngine(pair.id);
    const oppositeBook = side === "BUY" ? engine.book.asks : engine.book.bids;
    let remaining = sliceQtyAtomic;
    let totalFilled = 0n;
    let totalQuote = 0n;
    let weightedNum = 0n;
    for (const level of oppositeBook) {
      if (level.userId === botAccountId) continue;
      const levelPrice = BigInt(level.price);
      const crosses = side === "BUY" ? levelPrice <= orderPriceAtomic : levelPrice >= orderPriceAtomic;
      if (!crosses) break;
      const avail = BigInt(level.remainingAmount);
      const take = PrecisionMath.minBigInt(remaining, avail);
      if (take <= 0n) continue;
      const notional = PrecisionMath.computeQuoteNotionalAtomic(levelPrice, take, pair.basePrecision);
      totalFilled += take;
      totalQuote += notional;
      weightedNum += levelPrice * take;
      remaining -= take;
      if (remaining <= 0n) break;
    }
    if (totalFilled === 0n) {
      return { filledAtomic: 0n, execPriceAtomic: 0n, quoteTotalAtomic: 0n, isTaker: false };
    }
    const avgPrice = PrecisionMath.computeWeightedAveragePrice(weightedNum, totalFilled);
    return { filledAtomic: totalFilled, execPriceAtomic: avgPrice, quoteTotalAtomic: totalQuote, isTaker: true };
  }
  // =========================================================================
  // SERIALIZATION & HELPERS
  // =========================================================================
  async getRowStrict(botId) {
    const row = await this.dbMgr.queryOne("SELECT * FROM volume_bots WHERE id = ?", [botId], "worker");
    if (!row) throw new Error(`Volume bot "${botId}" not found`);
    return row;
  }
  async getOpenBotOrders(botId) {
    return this.dbMgr.query(
      `SELECT * FROM volume_bot_orders WHERE bot_id = ? AND status IN ('SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED') ORDER BY created_at ASC`,
      [botId],
      "worker"
    );
  }
  parseConfig(row) {
    return JSON.parse(row.config_json);
  }
  parseCheckpoint(row) {
    try {
      return { ...defaultCheckpoint(), ...JSON.parse(row.checkpoint_json || "{}") || {} };
    } catch {
      return defaultCheckpoint();
    }
  }
  parseRiskState(row) {
    try {
      return { ...defaultRiskState(), ...JSON.parse(row.risk_state_json || "{}") || {} };
    } catch {
      return defaultRiskState();
    }
  }
  async saveCheckpointAndRisk(botId, checkpoint, riskState, nowMs) {
    await this.dbMgr.execute(
      "UPDATE volume_bots SET checkpoint_json = ?, risk_state_json = ?, updated_at = ? WHERE id = ?",
      [JSON.stringify(checkpoint), JSON.stringify(riskState), nowMs, botId],
      "worker"
    );
  }
  async saveConfigVersionSnapshot(botId, version, config, changedBy, reason) {
    await this.dbMgr.execute(
      `INSERT INTO volume_bot_config_versions (id, bot_id, config_version, config_json, changed_by, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        `vcfg_${crypto12.randomBytes(8).toString("hex")}`,
        botId,
        version,
        JSON.stringify(config),
        changedBy,
        reason,
        Date.now()
      ],
      "worker"
    );
  }
  async insertLog(botId, executionMode, level, eventType, message, details) {
    await this.dbMgr.execute(
      `INSERT INTO volume_bot_logs (id, bot_id, execution_mode, level, event_type, message, details_json, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `vblog_${crypto12.randomBytes(8).toString("hex")}`,
        botId,
        executionMode,
        level,
        eventType,
        message,
        details ? JSON.stringify(details) : null,
        Date.now()
      ],
      "worker"
    );
  }
  computeNextDelayMs(config, seed) {
    if (config.maxIntervalMs <= config.minIntervalMs) return config.minIntervalMs;
    const span = config.maxIntervalMs - config.minIntervalMs;
    const offset = seed * 2654435761 % (span + 1);
    return config.minIntervalMs + Math.abs(offset);
  }
  async toDTO(row) {
    const pair = this.getPairConfigStrict(row.pair_id);
    const config = this.parseConfig(row);
    const checkpoint = this.parseCheckpoint(row);
    const riskState = this.parseRiskState(row);
    const openOrdersCount = (await this.getOpenBotOrders(row.id)).length;
    riskState.openOrdersCount = openOrdersCount;
    const targetAtomic = PrecisionMath.safeBigInt(row.target_qty_atomic);
    const executedAtomic = PrecisionMath.safeBigInt(row.executed_qty_atomic);
    const remainingAtomic = PrecisionMath.safeBigInt(row.remaining_qty_atomic);
    const executedQuoteAtomic = PrecisionMath.safeBigInt(row.executed_quote_atomic);
    const totalFeesAtomic = PrecisionMath.safeBigInt(row.total_fees_atomic);
    const weightedNumAtomic = PrecisionMath.safeBigInt(row.weighted_price_num_atomic);
    const dailyQuoteAtomic = row.daily_reset_day === currentUtcDay() ? PrecisionMath.safeBigInt(row.daily_executed_quote_atomic) : 0n;
    const avgFillAtomic = PrecisionMath.computeWeightedAveragePrice(weightedNumAtomic, executedAtomic);
    const completionPct = targetAtomic > 0n ? Number(PrecisionMath.minBigInt(targetAtomic, executedAtomic) * 10000n / targetAtomic) / 100 : 0;
    const totalTrades = Number(row.total_trades_count || 0);
    const slippageSum = PrecisionMath.safeBigInt(row.total_slippage_bps_sum);
    const avgSlippageBps = totalTrades > 0 ? Number(slippageSum / BigInt(totalTrades)) : 0;
    return {
      id: row.id,
      name: row.name,
      ownerId: row.owner_id,
      accountId: row.account_id,
      pairId: row.pair_id,
      baseAsset: pair.baseAsset,
      quoteAsset: pair.quoteAsset,
      basePrecision: pair.basePrecision,
      quotePrecision: pair.quotePrecision,
      environment: row.environment,
      executionMode: row.execution_mode,
      executionSide: row.execution_side,
      strategy: row.strategy,
      status: row.status,
      enabled: Boolean(Number(row.enabled)),
      configVersion: Number(row.config_version),
      config,
      metrics: {
        targetVolume: PrecisionMath.formatAtomicToDecimal(targetAtomic, pair.basePrecision, true),
        targetQtyAtomic: targetAtomic.toString(),
        executedVolume: PrecisionMath.formatAtomicToDecimal(executedAtomic, pair.basePrecision, true),
        executedQtyAtomic: executedAtomic.toString(),
        remainingVolume: PrecisionMath.formatAtomicToDecimal(remainingAtomic, pair.basePrecision, true),
        remainingQtyAtomic: remainingAtomic.toString(),
        completionPct,
        executedQuoteNotional: PrecisionMath.formatAtomicToDecimal(executedQuoteAtomic, pair.quotePrecision, true),
        executedQuoteAtomic: executedQuoteAtomic.toString(),
        averageFillPrice: PrecisionMath.formatAtomicToDecimal(avgFillAtomic, pair.quotePrecision, true),
        averageFillPriceAtomic: avgFillAtomic.toString(),
        totalFees: PrecisionMath.formatAtomicToDecimal(totalFeesAtomic, pair.quotePrecision, true),
        totalFeesAtomic: totalFeesAtomic.toString(),
        dailyExecutedQuote: PrecisionMath.formatAtomicToDecimal(dailyQuoteAtomic, pair.quotePrecision, true),
        dailyExecutedQuoteAtomic: dailyQuoteAtomic.toString(),
        submittedOrdersCount: Number(row.submitted_orders_count || 0),
        acceptedOrdersCount: Number(row.accepted_orders_count || 0),
        partialFillsCount: Number(row.partial_fills_count || 0),
        filledOrdersCount: Number(row.filled_orders_count || 0),
        cancelledOrdersCount: Number(row.cancelled_orders_count || 0),
        rejectedOrdersCount: Number(row.rejected_orders_count || 0),
        expiredOrdersCount: Number(row.expired_orders_count || 0),
        totalTradesCount: totalTrades,
        averageSlippageBps: avgSlippageBps,
        openOrdersCount
      },
      riskState,
      checkpoint,
      emergencyStopped: Boolean(Number(row.emergency_stopped)),
      lastExecutionAt: row.last_execution_at ? Number(row.last_execution_at) : null,
      lastError: row.last_error,
      migratedFromLegacyId: row.migrated_from_legacy_id,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }
};

// src/server/workers/index.ts
var WorkerSupervisor = class _WorkerSupervisor {
  constructor(dbMgr, ledger, engineManager) {
    this.isRunning = false;
    this.binanceHandler = new BinanceWsHandler();
    this.bybitHandler = new BybitWsHandler();
    this.priceAggregator = new PriceAggregatorWorker(this.binanceHandler, this.bybitHandler);
    this.mmBotWorker = new MMBotWorker(dbMgr, ledger, engineManager, this.priceAggregator);
    this.volumeExecutionService = new VolumeExecutionV2Service(dbMgr, ledger, engineManager, this.priceAggregator);
  }
  static {
    this.instance = null;
  }
  static initialize(dbMgr, ledger, engineManager) {
    if (!_WorkerSupervisor.instance) {
      _WorkerSupervisor.instance = new _WorkerSupervisor(dbMgr, ledger, engineManager);
    }
    return _WorkerSupervisor.instance;
  }
  static getInstance() {
    if (!_WorkerSupervisor.instance) {
      throw new Error("WorkerSupervisor has not been initialized. Call initialize() first.");
    }
    return _WorkerSupervisor.instance;
  }
  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    console.log("[WorkerSupervisor] Starting Market Maker background workers & price feed handlers...");
    this.priceAggregator.start();
    this.mmBotWorker.start();
    this.volumeExecutionService.start(1e3);
  }
  stop() {
    if (!this.isRunning) return;
    this.isRunning = false;
    console.log("[WorkerSupervisor] Stopping Market Maker background workers...");
    this.volumeExecutionService.stop();
    this.mmBotWorker.stop();
    this.priceAggregator.stop();
  }
  getStatus() {
    return {
      isRunning: this.isRunning,
      feedHealth: this.priceAggregator.getFeedHealth(),
      aggregatedPrices: this.priceAggregator.getAllAggregatedPrices()
    };
  }
};

// src/server/routes/volumeExecutionV2.ts
import { Router } from "express";
function getActor(req) {
  return {
    userId: req.user.userId,
    role: req.user.role
  };
}
function handleRouteError(res, err) {
  const msg = err?.message || "Internal error";
  const status = msg.startsWith("Forbidden") ? 403 : msg.includes("not found") ? 404 : msg.includes("Unauthorized") ? 401 : 400;
  res.status(status).json({ success: false, error: msg });
}
function createVolumeExecutionV2Router(dbMgr, authService, complianceService, getVolumeService) {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(authService);
  const requireBotOperatorRole = (req, res, next) => {
    if (!req.user) {
      res.status(401).json({ success: false, error: "Unauthorized: Authentication required" });
      return;
    }
    if (req.user.role !== "admin" && req.user.role !== "market_maker") {
      res.status(403).json({
        success: false,
        error: "Forbidden: Market Maker or Admin role required for Volume Execution Engine"
      });
      return;
    }
    next();
  };
  const logAudit = async (req, action, resource, payload) => {
    const actorId = req.user?.userId || "anonymous";
    const ip = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    await complianceService.logAudit(actorId, action, resource, payload, ip);
  };
  router.get("/bots", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bots = await svc.listBots(getActor(req), {
        environment: req.query.environment,
        executionMode: req.query.executionMode,
        pairId: req.query.pairId
      });
      res.json({ success: true, bots });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const deploy = Boolean(req.body?.deploy);
      const bot = await svc.createBot(req.body || {}, getActor(req), { deploy });
      await logAudit(req, "VOLUME_BOT_CREATE", `vbot:${bot.id}`, {
        pairId: bot.pairId,
        strategy: bot.strategy,
        executionMode: bot.executionMode,
        environment: bot.environment
      });
      res.status(201).json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/migrate-legacy", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const legacyItems = Array.isArray(req.body?.bots) ? req.body.bots : [req.body];
      const migrated = [];
      for (const item of legacyItems) {
        if (item && item.targetPair) {
          migrated.push(await svc.migrateLegacyAutoTradeBot(item, getActor(req)));
        }
      }
      await logAudit(req, "VOLUME_BOT_MIGRATE_LEGACY", "vbot:batch", { count: migrated.length });
      res.json({ success: true, bots: migrated });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.put("/bots/:id", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.updateBot(req.params.id, req.body || {}, getActor(req));
      await logAudit(req, "VOLUME_BOT_UPDATE", `vbot:${bot.id}`, { configVersion: bot.configVersion });
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/rollback", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const targetVersion = Number(req.body?.configVersion);
      if (!Number.isInteger(targetVersion) || targetVersion < 1) {
        return res.status(400).json({ success: false, error: "Valid configVersion integer is required" });
      }
      const bot = await svc.rollbackBotConfig(req.params.id, targetVersion, getActor(req));
      await logAudit(req, "VOLUME_BOT_ROLLBACK", `vbot:${bot.id}`, { targetVersion, newVersion: bot.configVersion });
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/deploy", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.deployBot(req.params.id, getActor(req));
      await logAudit(req, "VOLUME_BOT_DEPLOY", `vbot:${bot.id}`);
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/start", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.startBot(req.params.id, getActor(req));
      await logAudit(req, "VOLUME_BOT_START", `vbot:${bot.id}`, { executionMode: bot.executionMode });
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/pause", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.pauseBot(req.params.id, getActor(req));
      await logAudit(req, "VOLUME_BOT_PAUSE", `vbot:${bot.id}`);
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/resume", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.resumeBot(req.params.id, getActor(req));
      await logAudit(req, "VOLUME_BOT_RESUME", `vbot:${bot.id}`);
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/stop", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.stopBot(req.params.id, getActor(req), req.body?.reason || "OPERATOR_STOP");
      await logAudit(req, "VOLUME_BOT_STOP", `vbot:${bot.id}`);
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/emergency-stop", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.emergencyStopBot(req.params.id, getActor(req), req.body?.reason || "OPERATOR_EMERGENCY_STOP");
      await logAudit(req, "VOLUME_BOT_EMERGENCY_STOP", `vbot:${bot.id}`);
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/tick", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const actor = getActor(req);
      await svc.getBotById(req.params.id, actor);
      const bot = await svc.executeBotCycle(req.params.id);
      res.json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.post("/bots/:id/clone", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.cloneBot(req.params.id, getActor(req));
      await logAudit(req, "VOLUME_BOT_CLONE", `vbot:${bot.id}`, { sourceBotId: req.params.id });
      res.status(201).json({ success: true, bot });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.delete("/bots/:id", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      await svc.deleteBot(req.params.id, getActor(req));
      await logAudit(req, "VOLUME_BOT_DELETE", `vbot:${req.params.id}`);
      res.json({ success: true, message: "Volume bot deleted and bot-owned open orders cancelled" });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.get("/bots/:id/status", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.getBotById(req.params.id, getActor(req));
      res.json({
        success: true,
        status: bot.status,
        enabled: bot.enabled,
        executionMode: bot.executionMode,
        environment: bot.environment,
        emergencyStopped: bot.emergencyStopped,
        checkpoint: bot.checkpoint,
        lastError: bot.lastError,
        bot
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.get("/bots/:id/stats", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.getBotById(req.params.id, getActor(req));
      res.json({ success: true, metrics: bot.metrics });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.get("/bots/:id/history", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const limit = Number(req.query.limit) || 100;
      const history = await svc.getBotHistory(req.params.id, getActor(req), limit);
      res.json({ success: true, ...history });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.get("/bots/:id/risk", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const bot = await svc.getBotById(req.params.id, getActor(req));
      res.json({ success: true, riskState: bot.riskState });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  router.get("/bots/:id/logs", requireAuth, requireBotOperatorRole, async (req, res) => {
    try {
      const svc = getVolumeService();
      const limit = Number(req.query.limit) || 100;
      const logs = await svc.getBotLogs(req.params.id, getActor(req), limit);
      res.json({ success: true, logs });
    } catch (err) {
      handleRouteError(res, err);
    }
  });
  return router;
}
function createMMConsoleVolumeBotAdapter(dbMgr, authService, complianceService, getVolumeService) {
  const router = Router();
  const v2Router = createVolumeExecutionV2Router(dbMgr, authService, complianceService, getVolumeService);
  router.post("/create", (req, res, next) => {
    req.url = "/bots";
    v2Router(req, res, next);
  });
  router.use("/", v2Router);
  return router;
}

// src/server/routes.ts
function createApiRouter(dbMgr, authService, ledgerService, engineManager, kycService, walletService, apiKeyService, complianceService, metricsCollector, isolationDeps = {}) {
  const router = Router2();
  const listingService = new ListingService(dbMgr, ledgerService, engineManager);
  const { requireAuth, requireRole, requireKyc } = createAuthMiddleware(authService);
  const jobQueue = isolationDeps.jobQueue || new BotJobQueueService(dbMgr);
  const heartbeatService = isolationDeps.heartbeatService || new WorkerHeartbeatService(dbMgr);
  const outboxService = isolationDeps.outboxService || new OutboxService(dbMgr);
  const resolveMarketDataProvider = () => {
    if (isolationDeps.marketDataProvider) return isolationDeps.marketDataProvider;
    try {
      return WorkerSupervisor.getInstance().priceAggregator;
    } catch {
      return null;
    }
  };
  const logAudit = async (req, action, resource, payload) => {
    const actorId = req.user?.userId || "anonymous";
    const ip = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    await complianceService.logAudit(actorId, action, resource, payload, ip);
  };
  router.get("/health", async (_req, res) => {
    try {
      res.json(await metricsCollector.getHealth());
    } catch (err) {
      res.status(500).json({ status: "error", error: err.message });
    }
  });
  router.get("/metrics", async (_req, res) => {
    try {
      res.setHeader("Content-Type", "text/plain; version=0.0.4");
      res.send(await metricsCollector.getPrometheusMetrics());
    } catch (err) {
      res.status(500).send(`# error ${err.message}
`);
    }
  });
  router.post("/auth/register", async (req, res) => {
    try {
      const { email, password, role } = req.body;
      const user = await authService.register(email, password, role);
      await logAudit(req, "USER_REGISTER", `user:${user.id}`, { email });
      res.json({ success: true, user });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  const setAuthTokenCookie = (req, res, token) => {
    const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
    res.cookie("token", token, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? "none" : "lax",
      maxAge: 9e5
    });
  };
  router.post("/auth/login", async (req, res) => {
    try {
      const { email, password, totpCode } = req.body;
      const ip = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
      const userAgent = req.headers["user-agent"] || "Unknown";
      const result = await authService.login(email, password, ip, userAgent, totpCode);
      if (result.accessToken) {
        setAuthTokenCookie(req, res, result.accessToken);
        await logAudit(req, "USER_LOGIN", `user:${result.user?.id}`, { email, ip });
      }
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(401).json({ success: false, error: err.message });
    }
  });
  router.post("/auth/login-2fa", async (req, res) => {
    try {
      const { tempToken, totpCode } = req.body;
      const ip = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
      const userAgent = req.headers["user-agent"] || "Unknown";
      const result = await authService.complete2FALogin(tempToken, totpCode, ip, userAgent);
      if (result.accessToken) {
        setAuthTokenCookie(req, res, result.accessToken);
        await logAudit(req, "USER_LOGIN_2FA", `user:${result.user?.id}`, { ip });
      }
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(401).json({ success: false, error: err.message });
    }
  });
  router.post("/auth/refresh", async (req, res) => {
    try {
      const { refreshToken } = req.body;
      const ip = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
      const userAgent = req.headers["user-agent"] || "Unknown";
      const tokens = await authService.refreshTokens(refreshToken, ip, userAgent);
      setAuthTokenCookie(req, res, tokens.accessToken);
      res.json({ success: true, ...tokens });
    } catch (err) {
      res.status(401).json({ success: false, error: err.message });
    }
  });
  router.get("/auth/me", requireAuth, async (req, res) => {
    const user = await authService.getUserById(req.user.userId);
    res.json({ success: true, user });
  });
  router.post("/auth/logout", requireAuth, async (req, res) => {
    await authService.revokeSession(req.user.userId, req.user.sessionId);
    const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
    res.clearCookie("token", { httpOnly: true, secure: isHttps, sameSite: isHttps ? "none" : "lax" });
    res.json({ success: true, message: "Logged out successfully" });
  });
  router.get("/auth/sessions", requireAuth, async (req, res) => {
    const sessions = await authService.listSessions(req.user.userId);
    res.json({ success: true, sessions, currentSessionId: req.user.sessionId });
  });
  router.post("/auth/sessions/revoke", requireAuth, async (req, res) => {
    const { sessionId } = req.body;
    await authService.revokeSession(req.user.userId, sessionId);
    res.json({ success: true, message: "Session revoked" });
  });
  router.post("/auth/2fa/setup", requireAuth, async (req, res) => {
    const result = await authService.setup2FA(req.user.userId);
    res.json({ success: true, ...result });
  });
  router.post("/auth/2fa/enable", requireAuth, async (req, res) => {
    try {
      const { code } = req.body;
      await authService.enable2FA(req.user.userId, code);
      await logAudit(req, "2FA_ENABLED", `user:${req.user.userId}`);
      res.json({ success: true, message: "2FA enabled successfully" });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/auth/2fa/disable", requireAuth, async (req, res) => {
    try {
      const { code } = req.body;
      await authService.disable2FA(req.user.userId, code);
      await logAudit(req, "2FA_DISABLED", `user:${req.user.userId}`);
      res.json({ success: true, message: "2FA disabled successfully" });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/market/pairs", async (_req, res) => {
    const pairs = await dbMgr.query("SELECT * FROM market_pairs ORDER BY is_active DESC, id ASC");
    res.json({
      success: true,
      exchange: "SILENTSMILE",
      timezone: "Asia/Jakarta",
      supportedResolutions: ["1", "5", "15", "60", "240", "1D"],
      pairs
    });
  });
  router.post("/market/pairs/sync", async (req, res) => {
    try {
      const body = req.body || {};
      if (!body.id) {
        return res.status(400).json({ success: false, error: "Pair id is required" });
      }
      const cfg = await engineManager.ensurePairRegistered({
        id: String(body.id),
        baseAsset: body.baseAsset,
        quoteAsset: body.quoteAsset,
        basePrecision: body.basePrecision,
        quotePrecision: body.quotePrecision,
        minOrderSize: body.minOrderSize,
        makerFeeBps: body.makerFeeBps,
        takerFeeBps: body.takerFeeBps,
        isActive: body.isActive,
        tradingStatus: body.tradingStatus
      });
      res.json({ success: true, pair: cfg });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/market/symbol/:pair", (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const cfg = engineManager.getPairConfig(pairId);
      res.json({
        success: true,
        symbol: {
          id: cfg.id,
          ticker: cfg.id,
          name: cfg.id,
          description: `${cfg.baseAsset} / ${cfg.quoteAsset} Spot`,
          exchange: "SILENTSMILE",
          timezone: "Asia/Jakarta",
          currencyCode: cfg.quoteAsset,
          baseAsset: cfg.baseAsset,
          quoteAsset: cfg.quoteAsset,
          basePrecision: cfg.basePrecision,
          quotePrecision: cfg.quotePrecision,
          minOrderSize: cfg.minOrderSize,
          tradingStatus: cfg.tradingStatus,
          supportedResolutions: ["1", "5", "15", "60", "240", "1D"]
        }
      });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/market/tickers", async (_req, res) => {
    const tickers = await engineManager.getAllTickers();
    res.json({ success: true, tickers });
  });
  router.get("/market/ticker/:pair", async (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const ticker = await engineManager.getTicker(pairId);
      res.json({ success: true, ticker });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/market/depth/:pair", (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const limit = parseInt(req.query.limit, 10) || 25;
      const depth = engineManager.getDepth(pairId, limit);
      res.json({ success: true, depth });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/market/trades/:pair", async (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const limit = parseInt(req.query.limit, 10) || 50;
      const trades = await engineManager.getRecentTrades(pairId, limit);
      res.json({ success: true, trades });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/market/klines/:pair", async (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const rawInterval = String(req.query.interval || "1m").trim();
      const normalizedInterval = rawInterval === "1D" ? "1d" : rawInterval;
      if (!KlineAggregator.isValidInterval(normalizedInterval)) {
        return res.status(400).json({
          success: false,
          error: `Unsupported interval "${rawInterval}". Supported: 1m, 5m, 15m, 1h, 4h, 1d`
        });
      }
      const fromSec = req.query.from !== void 0 ? Number(req.query.from) : void 0;
      const toSec = req.query.to !== void 0 ? Number(req.query.to) : void 0;
      const countBack = req.query.countBack !== void 0 ? parseInt(String(req.query.countBack), 10) : void 0;
      const limit = req.query.limit !== void 0 ? parseInt(String(req.query.limit), 10) : 300;
      const result = await engineManager.getFormattedCandles(pairId, normalizedInterval, {
        fromSec: fromSec !== void 0 && Number.isFinite(fromSec) ? fromSec : void 0,
        toSec: toSec !== void 0 && Number.isFinite(toSec) ? toSec : void 0,
        countBack: countBack !== void 0 && Number.isFinite(countBack) ? countBack : void 0,
        limit: Number.isFinite(limit) ? limit : 300
      });
      res.json({
        success: true,
        ...result
      });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.post("/market/trades/record", async (req, res) => {
    try {
      const body = req.body || {};
      const pairMeta = body.pair && typeof body.pair === "object" ? body.pair : void 0;
      const rawTrades = Array.isArray(body.trades) ? body.trades : body.pairId && body.price && body.amount ? [body] : [];
      if (rawTrades.length === 0) {
        return res.status(400).json({ success: false, error: "No valid executed trades supplied" });
      }
      const results = [];
      let recordedCount = 0;
      for (const trd of rawTrades) {
        const targetPairId = trd.pairId || trd.pair || pairMeta?.id;
        if (!targetPairId) continue;
        const r = await engineManager.recordExecutedTrade({
          id: String(trd.id || `trd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
          pairId: String(targetPairId),
          price: Number(trd.price),
          amount: Number(trd.amount),
          total: trd.total !== void 0 ? Number(trd.total) : void 0,
          side: String(trd.side || "buy"),
          makerOrderId: trd.makerOrderId,
          takerOrderId: trd.takerOrderId,
          makerUserId: trd.makerUserId,
          takerUserId: trd.takerUserId,
          makerFee: trd.makerFee,
          takerFee: trd.takerFee,
          timestamp: trd.timestamp !== void 0 ? Number(trd.timestamp) : Date.now(),
          pairMeta
        });
        if (r.recorded) recordedCount += 1;
        results.push(r);
      }
      res.json({
        success: true,
        recordedCount,
        results
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/orders", requireAuth, async (req, res) => {
    try {
      const { pairId, side, orderType, price, amount, clientOrderId } = req.body;
      const result = await engineManager.submitOrder(pairId, {
        userId: req.user.userId,
        side,
        orderType,
        price: parseInt(price, 10),
        amount: parseInt(amount, 10),
        clientOrderId
      });
      await logAudit(req, "PLACE_ORDER", `order:${result.orderId}`, { pairId, side, orderType, price, amount });
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/orders/cancel", requireAuth, async (req, res) => {
    try {
      const { pairId, orderId } = req.body;
      await engineManager.cancelOrder(pairId, orderId, req.user.userId);
      await logAudit(req, "CANCEL_ORDER", `order:${orderId}`, { pairId });
      res.json({ success: true, message: "Order successfully cancelled" });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/orders/open", requireAuth, async (req, res) => {
    const pairId = req.query.pairId ? decodeURIComponent(req.query.pairId) : null;
    let sql = `SELECT * FROM orders WHERE user_id = ? AND status IN ('NEW', 'PARTIALLY_FILLED')`;
    const params = [req.user.userId];
    if (pairId) {
      sql += " AND pair_id = ?";
      params.push(pairId);
    }
    sql += " ORDER BY created_at DESC";
    const orders = await dbMgr.query(sql, params);
    res.json({ success: true, orders });
  });
  router.get("/orders/history", requireAuth, async (req, res) => {
    const orders = await dbMgr.query(
      `SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`,
      [req.user.userId]
    );
    res.json({ success: true, orders });
  });
  router.get("/wallet/balances", requireAuth, async (req, res) => {
    const balances = await ledgerService.getAllBalances(req.user.userId);
    res.json({ success: true, balances });
  });
  router.get("/wallet/deposit/crypto-address", requireAuth, async (req, res) => {
    try {
      const asset = req.query.asset || "BTC";
      const chain = req.query.chain || "Bitcoin";
      const address = await walletService.getOrCreateDepositAddress(req.user.userId, asset, chain);
      res.json({ success: true, address });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/wallet/deposit/simulate-chain", requireAuth, async (req, res) => {
    try {
      const { address, amount, confirmations } = req.body;
      const result = await walletService.simulateChainDeposit({
        address,
        amount: parseInt(amount, 10),
        confirmations: confirmations || 6
      });
      await logAudit(req, "SIMULATE_CHAIN_DEPOSIT", `address:${address}`, { amount });
      res.json(result);
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/wallet/deposit/va-create", requireAuth, async (req, res) => {
    try {
      const { bankCode } = req.body;
      const va = await walletService.createVirtualAccount(req.user.userId, bankCode || "BCA");
      res.json({ success: true, virtualAccount: va });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/wallet/deposit/va-simulate-webhook", requireAuth, async (req, res) => {
    try {
      const { virtualAccountNumber, amount } = req.body;
      const result = await walletService.simulateVaPaymentWebhook({
        virtualAccountNumber,
        paidAmount: parseInt(amount, 10),
        userId: req.user.userId
      });
      await logAudit(req, "SIMULATE_VA_PAYMENT", `va:${virtualAccountNumber}`, { amount });
      res.json(result);
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/wallet/withdraw", requireAuth, async (req, res) => {
    try {
      const { asset, amount, fee, destinationAddress, destinationBankName, destinationAccountName } = req.body;
      const result = await walletService.requestWithdrawal({
        userId: req.user.userId,
        asset,
        amount: parseInt(amount, 10),
        fee: parseInt(fee || "0", 10),
        destinationAddress,
        destinationBankName,
        destinationAccountName
      });
      await logAudit(req, "REQUEST_WITHDRAWAL", `withdrawal:${result.id}`, { asset, amount, destinationAddress });
      res.json({ success: true, withdrawal: result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/wallet/withdrawals", requireAuth, async (req, res) => {
    const list = await dbMgr.query(
      "SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC LIMIT 50",
      [req.user.userId]
    );
    res.json({ success: true, withdrawals: list });
  });
  router.get("/wallet/admin/withdrawals", requireAuth, requireRole("admin"), async (_req, res) => {
    const list = await dbMgr.query(
      `SELECT w.*, u.email as user_email, u.name as user_name
       FROM withdrawals w
       JOIN users u ON w.user_id = u.id
       ORDER BY w.created_at DESC LIMIT 100`
    );
    res.json({ success: true, withdrawals: list });
  });
  router.post("/wallet/withdrawals/:id/approve", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { txHash } = req.body;
      const result = await walletService.approveWithdrawal(req.params.id, req.user.userId, txHash);
      await logAudit(req, "APPROVE_WITHDRAWAL", `withdrawal:${req.params.id}`, { txHash });
      res.json({ success: true, withdrawal: result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/wallet/withdrawals/:id/reject", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { reason } = req.body;
      const result = await walletService.rejectWithdrawal(req.params.id, req.user.userId, reason || "Rejected by administrator");
      await logAudit(req, "REJECT_WITHDRAWAL", `withdrawal:${req.params.id}`, { reason });
      res.json({ success: true, withdrawal: result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/assets", async (_req, res) => {
    try {
      const assets = await dbMgr.query(
        `SELECT a.*, l.status as listing_status, l.deposit_status as listing_deposit_status, l.withdrawal_status as listing_withdrawal_status
         FROM assets a
         LEFT JOIN listings l ON a.listing_id = l.id
         ORDER BY a.category ASC, a.symbol ASC`
      );
      const networks = await dbMgr.query(
        `SELECT * FROM asset_networks ORDER BY asset_id ASC, network_name ASC`
      );
      const result = assets.map((a) => {
        const assetNets = networks.filter((n) => n.asset_id === a.id);
        return {
          ...a,
          networks: assetNets
        };
      });
      res.json({ success: true, assets: result });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/assets/:symbol/networks", async (req, res) => {
    try {
      const symbol = req.params.symbol.toUpperCase();
      const asset = await dbMgr.queryOne("SELECT * FROM assets WHERE symbol = ?", [symbol]);
      if (!asset) {
        return res.status(404).json({ success: false, error: "Asset not found" });
      }
      const networks = await dbMgr.query(
        "SELECT * FROM asset_networks WHERE asset_id = ? ORDER BY network_name ASC",
        [asset.id]
      );
      res.json({ success: true, asset, networks });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/assets/:symbol/networks", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const symbol = req.params.symbol.toUpperCase();
      const asset = await dbMgr.queryOne("SELECT * FROM assets WHERE symbol = ?", [symbol]);
      if (!asset) {
        return res.status(404).json({ success: false, error: "Asset not found" });
      }
      const {
        networkId,
        networkName,
        chainType,
        nativeCurrency,
        contractAddress,
        decimals,
        minDeposit,
        depositConfirmations,
        depositStatus,
        withdrawalStatus,
        withdrawalFee,
        minWithdrawal,
        maxDailyWithdrawal,
        isMemoRequired,
        explorerTxUrl,
        explorerAddressUrl,
        rpcEndpoint
      } = req.body;
      const now = Date.now();
      const id = `net_${asset.id}_${networkId}`;
      await dbMgr.execute(
        `INSERT INTO asset_networks (
          id, asset_id, network_id, network_name, chain_type, native_currency, contract_address,
          decimals, min_deposit, deposit_confirmations, deposit_status, withdrawal_status,
          withdrawal_fee, min_withdrawal, max_daily_withdrawal, is_memo_required,
          explorer_tx_url, explorer_address_url, rpc_endpoint, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id, network_id) DO UPDATE SET
          network_name = excluded.network_name,
          chain_type = excluded.chain_type,
          native_currency = excluded.native_currency,
          contract_address = excluded.contract_address,
          decimals = excluded.decimals,
          min_deposit = excluded.min_deposit,
          deposit_confirmations = excluded.deposit_confirmations,
          deposit_status = excluded.deposit_status,
          withdrawal_status = excluded.withdrawal_status,
          withdrawal_fee = excluded.withdrawal_fee,
          min_withdrawal = excluded.min_withdrawal,
          max_daily_withdrawal = excluded.max_daily_withdrawal,
          is_memo_required = excluded.is_memo_required,
          explorer_tx_url = excluded.explorer_tx_url,
          explorer_address_url = excluded.explorer_address_url,
          rpc_endpoint = excluded.rpc_endpoint,
          updated_at = excluded.updated_at`,
        [
          id,
          asset.id,
          networkId,
          networkName,
          chainType || "EVM",
          nativeCurrency || symbol,
          contractAddress || null,
          decimals || 18,
          minDeposit || 0,
          depositConfirmations || 12,
          depositStatus || "OPEN",
          withdrawalStatus || "OPEN",
          withdrawalFee || 0,
          minWithdrawal || 0,
          maxDailyWithdrawal || null,
          isMemoRequired ? 1 : 0,
          explorerTxUrl || "",
          explorerAddressUrl || "",
          rpcEndpoint || null,
          now,
          now
        ]
      );
      await logAudit(req, "CONFIG_ASSET_NETWORK", `asset:${symbol}:${networkId}`, { networkName, chainType, withdrawalFee });
      const updated = await dbMgr.queryOne("SELECT * FROM asset_networks WHERE id = ?", [id]);
      res.json({ success: true, network: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/assets/:symbol/toggle-status", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const symbol = req.params.symbol.toUpperCase();
      const { feature, status, networkId } = req.body;
      const asset = await dbMgr.queryOne("SELECT * FROM assets WHERE symbol = ?", [symbol]);
      if (!asset) return res.status(404).json({ success: false, error: "Asset not found" });
      const now = Date.now();
      if (networkId) {
        const field = feature === "deposit" ? "deposit_status" : "withdrawal_status";
        await dbMgr.execute(
          `UPDATE asset_networks SET ${field} = ?, updated_at = ? WHERE asset_id = ? AND network_id = ?`,
          [status, now, asset.id, networkId]
        );
      } else {
        const field = feature === "deposit" ? "deposit_enabled" : "withdrawal_enabled";
        const val = status === "OPEN" || status === 1 ? 1 : 0;
        await dbMgr.execute(`UPDATE assets SET ${field} = ?, updated_at = ? WHERE id = ?`, [val, now, asset.id]);
      }
      await logAudit(req, "TOGGLE_ASSET_STATUS", `asset:${symbol}`, { feature, status, networkId });
      res.json({ success: true, message: `Status updated successfully for ${symbol}` });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/wallet/ledger-entries", requireAuth, async (req, res) => {
    const entries = await dbMgr.query(
      `SELECT e.*, t.category, t.description
       FROM ledger_entries e
       JOIN ledger_accounts a ON e.account_id = a.id
       JOIN ledger_transactions t ON e.transaction_id = t.id
       WHERE a.user_id = ?
       ORDER BY e.created_at DESC LIMIT 100`,
      [req.user.userId]
    );
    res.json({ success: true, entries });
  });
  router.get("/kyc/me", requireAuth, async (req, res) => {
    const app = await kycService.getApplicationByUserId(req.user.userId);
    const user = await authService.getUserById(req.user.userId);
    res.json({ success: true, application: app, kycLevel: user?.kyc_level || 0 });
  });
  router.post("/kyc/submit", requireAuth, async (req, res) => {
    try {
      const { fullName, idNumber, idCardUrl, selfieUrl } = req.body;
      const app = await kycService.submitApplication({
        userId: req.user.userId,
        fullName,
        idNumber,
        idCardUrl,
        selfieUrl
      });
      await logAudit(req, "SUBMIT_KYC", `kyc:${app.id}`, { fullName, idNumber });
      res.json({ success: true, application: app });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/kyc/sumsub-webhook", async (req, res) => {
    try {
      const { vendorReference, reviewResult, moderationComment } = req.body;
      const result = await kycService.simulateSumsubWebhook({
        vendorReference,
        reviewResult,
        moderationComment
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/keys/create", requireAuth, async (req, res) => {
    try {
      const { permissions, ipWhitelist, rateLimitRpm } = req.body;
      const key = await apiKeyService.createApiKey(
        req.user.userId,
        permissions,
        ipWhitelist,
        parseInt(rateLimitRpm || "120", 10)
      );
      await logAudit(req, "CREATE_API_KEY", `key:${key.keyId}`);
      res.json({ success: true, apiKey: key });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/keys", requireAuth, async (req, res) => {
    const keys = await apiKeyService.listApiKeys(req.user.userId);
    res.json({ success: true, keys });
  });
  router.post("/keys/revoke", requireAuth, async (req, res) => {
    const { keyId } = req.body;
    await apiKeyService.revokeApiKey(req.user.userId, keyId);
    await logAudit(req, "REVOKE_API_KEY", `key:${keyId}`);
    res.json({ success: true, message: "API key revoked" });
  });
  router.get("/admin/users", requireAuth, requireRole("admin"), async (_req, res) => {
    const users = await dbMgr.query(
      "SELECT id, email, role, status, kyc_level, totp_enabled, daily_withdraw_limit_idr, created_at FROM users ORDER BY created_at DESC LIMIT 200"
    );
    res.json({ success: true, users });
  });
  router.post("/admin/users/freeze", requireAuth, requireRole("admin"), async (req, res) => {
    const { targetUserId, reason } = req.body;
    await complianceService.freezeAccount(targetUserId, reason || "Compliance Hold", req.user.userId, req.ip);
    res.json({ success: true, message: `Account ${targetUserId} has been frozen` });
  });
  router.post("/admin/users/unfreeze", requireAuth, requireRole("admin"), async (req, res) => {
    const { targetUserId, reason } = req.body;
    await complianceService.unfreezeAccount(targetUserId, reason || "Hold Released", req.user.userId, req.ip);
    res.json({ success: true, message: `Account ${targetUserId} has been un-frozen` });
  });
  router.get("/admin/kyc/pending", requireAuth, requireRole("admin"), async (_req, res) => {
    const pending = await kycService.getPendingApplications();
    res.json({ success: true, applications: pending });
  });
  router.post("/admin/kyc/review", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { applicationId, decision, rejectReason } = req.body;
      const updated = await kycService.reviewApplication({
        applicationId,
        reviewerId: req.user.userId,
        decision,
        rejectReason
      });
      await logAudit(req, "REVIEW_KYC", `kyc:${applicationId}`, { decision, rejectReason });
      res.json({ success: true, application: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/admin/withdrawals/pending", requireAuth, requireRole("admin"), async (_req, res) => {
    const pending = await dbMgr.query(
      `SELECT w.*, u.email, u.kyc_level
       FROM withdrawals w
       JOIN users u ON w.user_id = u.id
       WHERE w.status = 'pending_approval' ORDER BY w.created_at ASC`
    );
    res.json({ success: true, withdrawals: pending });
  });
  router.post("/admin/withdrawals/approve", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { withdrawalId, txHash } = req.body;
      const updated = await walletService.approveWithdrawal(withdrawalId, req.user.userId, txHash);
      await logAudit(req, "APPROVE_WITHDRAWAL", `withdrawal:${withdrawalId}`, { txHash });
      res.json({ success: true, withdrawal: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/admin/withdrawals/reject", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { withdrawalId, reason } = req.body;
      const updated = await walletService.rejectWithdrawal(withdrawalId, req.user.userId, reason || "Rejected by admin");
      await logAudit(req, "REJECT_WITHDRAWAL", `withdrawal:${withdrawalId}`, { reason });
      res.json({ success: true, withdrawal: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/admin/pairs/halt", requireAuth, requireRole("admin"), async (req, res) => {
    const { pairId, status } = req.body;
    await engineManager.setTradingStatus(pairId, status);
    await logAudit(req, "HALT_PAIR", `pair:${pairId}`, { status });
    res.json({ success: true, message: `Pair ${pairId} status updated to ${status}` });
  });
  router.post("/admin/pairs/fees", requireAuth, requireRole("admin"), async (req, res) => {
    const { pairId, makerBps, takerBps } = req.body;
    await engineManager.updateFees(pairId, parseInt(makerBps, 10), parseInt(takerBps, 10));
    await logAudit(req, "UPDATE_FEES", `pair:${pairId}`, { makerBps, takerBps });
    res.json({ success: true, message: `Pair ${pairId} fees updated to ${makerBps}/${takerBps} bps` });
  });
  router.get("/admin/audit-logs", requireAuth, requireRole("admin"), async (_req, res) => {
    const logs = await complianceService.getAuditLogs(100);
    res.json({ success: true, logs });
  });
  router.get("/admin/compliance-alerts", requireAuth, requireRole("admin"), async (_req, res) => {
    const alerts = await complianceService.scanSuspiciousActivities();
    res.json({ success: true, alerts });
  });
  router.get("/admin/compliance-report", requireAuth, requireRole("admin"), async (req, res) => {
    const type = (req.query.type || "TRADES").toUpperCase();
    const csvData = await complianceService.generateComplianceReport(type);
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename=compliance_${type.toLowerCase()}_${Date.now()}.csv`);
    res.send(csvData);
  });
  router.get("/admin/ledger-audit", requireAuth, requireRole("admin"), async (_req, res) => {
    const audit = await ledgerService.verifyLedgerIntegrity();
    res.json({ success: true, audit });
  });
  router.get("/listings", async (_req, res) => {
    try {
      const listings = await listingService.getAllListings();
      res.json({ success: true, listings });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/listings/:id", async (req, res) => {
    try {
      const listing = await listingService.getListingById(req.params.id);
      if (!listing) return res.status(404).json({ success: false, error: "Listing not found" });
      res.json({ success: true, listing });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/listings/pair", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const listing = await listingService.createMarketPairDraft({
        ...req.body,
        actorId: req.user.userId
      });
      await logAudit(req, "CREATE_MARKET_PAIR", `pair:${listing.market_id}`, req.body);
      res.json({ success: true, listing });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/listings/:id/review", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { action, reason } = req.body;
      const listing = await listingService.reviewListing(req.params.id, action, req.user.userId, reason);
      await logAudit(req, `LISTING_REVIEW_${action.toUpperCase()}`, `listing:${req.params.id}`, { reason });
      res.json({ success: true, listing });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/listings/:id/schedule", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const listing = await listingService.scheduleListing(req.params.id, {
        ...req.body,
        actorId: req.user.userId
      });
      await logAudit(req, "SCHEDULE_LISTING", `listing:${req.params.id}`, req.body);
      res.json({ success: true, listing });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/listings/:id/allocate-funding", requireAuth, async (req, res) => {
    try {
      if (req.user?.role !== "admin" && req.user?.role !== "market_maker") {
        return res.status(403).json({ success: false, error: "Unauthorized" });
      }
      const { asset, amount, idempotencyKey } = req.body;
      const result = await listingService.allocateTreasuryFunding(
        req.params.id,
        asset,
        parseInt(amount, 10),
        req.user.userId,
        idempotencyKey || `alloc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      );
      await logAudit(req, "ALLOCATE_MM_FUNDING", `listing:${req.params.id}`, { asset, amount });
      res.json(result);
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/listings/:id/toggle-access", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { feature, status } = req.body;
      const listing = await listingService.toggleFeatureAccess(req.params.id, feature, status, req.user.userId);
      await logAudit(req, "TOGGLE_FEATURE_ACCESS", `listing:${req.params.id}`, { feature, status });
      res.json({ success: true, listing });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/listings/reconcile", async (_req, res) => {
    try {
      const transitions = await listingService.reconcileSchedules();
      res.json({ success: true, transitions });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/assets", async (_req, res) => {
    try {
      const assets = await dbMgr.query("SELECT * FROM assets ORDER BY created_at ASC");
      const networks = await dbMgr.query("SELECT * FROM asset_networks ORDER BY created_at ASC");
      const fullAssets = assets.map((a) => ({
        ...a,
        networks: networks.filter((n) => n.asset_id === a.id)
      }));
      res.json({ success: true, assets: fullAssets });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/assets", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const {
        symbol,
        name,
        decimals,
        category,
        color,
        primaryChain,
        tokenStandard,
        contractAddress,
        totalSupply,
        maxSupply,
        circulatingSupply,
        description,
        websiteUrl,
        whitepaperUrl,
        explorerUrl,
        genesisDate,
        initialPrice,
        initialNetwork
      } = req.body;
      if (!symbol || !name) {
        return res.status(400).json({ success: false, error: "Simbol dan nama aset wajib diisi." });
      }
      const cleanSymbol = symbol.trim().toUpperCase();
      const existing = await dbMgr.queryOne("SELECT id FROM assets WHERE symbol = ?", [cleanSymbol]);
      if (existing) {
        return res.status(400).json({ success: false, error: `Aset dengan simbol ${cleanSymbol} sudah terdaftar.` });
      }
      const assetId = `ast_${cleanSymbol.toLowerCase()}`;
      const now = Date.now();
      await dbMgr.execute(
        `INSERT INTO assets (
          id, symbol, name, decimals, category, color, deposit_enabled, withdrawal_enabled,
          primary_chain, token_standard, contract_address, total_supply, max_supply, circulating_supply,
          description, website_url, whitepaper_url, explorer_url, genesis_date, initial_price, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
        [
          assetId,
          cleanSymbol,
          name.trim(),
          Number(decimals ?? 18),
          category || "TOKEN",
          color || "#A855F7",
          primaryChain || "Ethereum (ERC-20)",
          tokenStandard || "ERC-20",
          contractAddress || null,
          Number(totalSupply ?? 1e9),
          maxSupply !== void 0 && maxSupply !== null ? Number(maxSupply) : null,
          Number(circulatingSupply ?? (totalSupply ? Number(totalSupply) * 0.25 : 25e7)),
          description || null,
          websiteUrl || null,
          whitepaperUrl || null,
          explorerUrl || null,
          genesisDate || (/* @__PURE__ */ new Date()).toISOString().slice(0, 10),
          Number(initialPrice ?? 1e4),
          now,
          now
        ]
      );
      if (initialNetwork) {
        const netId = initialNetwork.networkId || `${cleanSymbol.toLowerCase()}-default`;
        await dbMgr.execute(
          `INSERT INTO asset_networks (
            id, asset_id, network_id, network_name, chain_type, native_currency, contract_address,
            decimals, min_deposit, deposit_confirmations, deposit_status, withdrawal_status,
            withdrawal_fee, min_withdrawal, is_memo_required, explorer_tx_url, explorer_address_url,
            rpc_endpoint, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', 'OPEN', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            `net_${assetId}_${netId}`,
            assetId,
            netId,
            initialNetwork.networkName || `${primaryChain || "Default"} Network`,
            initialNetwork.chainType || "EVM",
            initialNetwork.nativeCurrency || "ETH",
            contractAddress || null,
            Number(decimals ?? 18),
            Number(initialNetwork.minDeposit ?? 1),
            Number(initialNetwork.depositConfirmations ?? 12),
            Number(initialNetwork.withdrawalFee ?? 0.1),
            Number(initialNetwork.minWithdrawal ?? 1),
            initialNetwork.isMemoRequired ? 1 : 0,
            initialNetwork.explorerTxUrl || "https://etherscan.io/tx/{txHash}",
            initialNetwork.explorerAddressUrl || "https://etherscan.io/address/{address}",
            initialNetwork.rpcEndpoint || null,
            now,
            now
          ]
        );
      }
      await logAudit(req, "CREATE_BASE_ASSET", `asset:${cleanSymbol}`, { symbol: cleanSymbol, name });
      res.json({
        success: true,
        asset: {
          id: assetId,
          symbol: cleanSymbol,
          name: name.trim(),
          primaryChain,
          tokenStandard,
          contractAddress,
          totalSupply,
          circulatingSupply
        }
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.put("/assets/:symbol", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const symbol = req.params.symbol.toUpperCase();
      const existing = await dbMgr.queryOne("SELECT * FROM assets WHERE symbol = ?", [symbol]);
      if (!existing) {
        return res.status(404).json({ success: false, error: `Aset ${symbol} tidak ditemukan.` });
      }
      const {
        name,
        category,
        color,
        primaryChain,
        tokenStandard,
        contractAddress,
        totalSupply,
        maxSupply,
        circulatingSupply,
        description,
        websiteUrl,
        whitepaperUrl,
        explorerUrl,
        genesisDate,
        initialPrice,
        status
      } = req.body;
      const now = Date.now();
      await dbMgr.execute(
        `UPDATE assets SET
          name = COALESCE(?, name),
          category = COALESCE(?, category),
          color = COALESCE(?, color),
          primary_chain = COALESCE(?, primary_chain),
          token_standard = COALESCE(?, token_standard),
          contract_address = COALESCE(?, contract_address),
          total_supply = COALESCE(?, total_supply),
          max_supply = ?,
          circulating_supply = COALESCE(?, circulating_supply),
          description = COALESCE(?, description),
          website_url = COALESCE(?, website_url),
          whitepaper_url = COALESCE(?, whitepaper_url),
          explorer_url = COALESCE(?, explorer_url),
          genesis_date = COALESCE(?, genesis_date),
          initial_price = COALESCE(?, initial_price),
          status = COALESCE(?, status),
          updated_at = ?
         WHERE symbol = ?`,
        [
          name,
          category,
          color,
          primaryChain,
          tokenStandard,
          contractAddress,
          totalSupply !== void 0 ? Number(totalSupply) : null,
          maxSupply !== void 0 ? maxSupply === null ? null : Number(maxSupply) : existing.max_supply,
          circulatingSupply !== void 0 ? Number(circulatingSupply) : null,
          description,
          websiteUrl,
          whitepaperUrl,
          explorerUrl,
          genesisDate,
          initialPrice !== void 0 ? Number(initialPrice) : null,
          status,
          now,
          symbol
        ]
      );
      await logAudit(req, "UPDATE_BASE_ASSET", `asset:${symbol}`, req.body);
      res.json({ success: true, message: `Aset ${symbol} berhasil diperbarui.` });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/assets/:symbol/networks", async (req, res) => {
    try {
      const symbol = req.params.symbol.toUpperCase();
      const networks = await dbMgr.query(
        "SELECT an.* FROM asset_networks an JOIN assets a ON an.asset_id = a.id WHERE a.symbol = ?",
        [symbol]
      );
      res.json({ success: true, networks });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/assets/:symbol/networks", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const symbol = req.params.symbol.toUpperCase();
      const asset = await dbMgr.queryOne("SELECT id FROM assets WHERE symbol = ?", [symbol]);
      if (!asset) return res.status(404).json({ success: false, error: "Aset tidak ditemukan" });
      const n = req.body;
      const now = Date.now();
      await dbMgr.execute(
        `INSERT INTO asset_networks (
          id, asset_id, network_id, network_name, chain_type, native_currency, contract_address,
          decimals, min_deposit, deposit_confirmations, deposit_status, withdrawal_status,
          withdrawal_fee, min_withdrawal, is_memo_required, explorer_tx_url, explorer_address_url,
          rpc_endpoint, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id, network_id) DO UPDATE SET
          network_name = excluded.network_name,
          chain_type = excluded.chain_type,
          native_currency = excluded.native_currency,
          contract_address = excluded.contract_address,
          decimals = excluded.decimals,
          min_deposit = excluded.min_deposit,
          deposit_confirmations = excluded.deposit_confirmations,
          deposit_status = excluded.deposit_status,
          withdrawal_status = excluded.withdrawal_status,
          withdrawal_fee = excluded.withdrawal_fee,
          min_withdrawal = excluded.min_withdrawal,
          is_memo_required = excluded.is_memo_required,
          explorer_tx_url = excluded.explorer_tx_url,
          explorer_address_url = excluded.explorer_address_url,
          rpc_endpoint = excluded.rpc_endpoint,
          updated_at = excluded.updated_at`,
        [
          `net_${asset.id}_${n.networkId}`,
          asset.id,
          n.networkId,
          n.networkName,
          n.chainType,
          n.nativeCurrency,
          n.contractAddress || null,
          n.decimals || 18,
          n.minDeposit || 0,
          n.depositConfirmations || 12,
          n.depositStatus || "OPEN",
          n.withdrawalStatus || "OPEN",
          n.withdrawalFee || 0,
          n.minWithdrawal || 0,
          n.isMemoRequired ? 1 : 0,
          n.explorerTxUrl,
          n.explorerAddressUrl,
          n.rpcEndpoint || null,
          now,
          now
        ]
      );
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/assets/:symbol/toggle-status", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const symbol = req.params.symbol.toUpperCase();
      const { feature, enabled } = req.body;
      const col = feature === "deposit" ? "deposit_enabled" : "withdrawal_enabled";
      await dbMgr.execute(`UPDATE assets SET ${col} = ?, updated_at = ? WHERE symbol = ?`, [
        enabled ? 1 : 0,
        Date.now(),
        symbol
      ]);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/mm/bots", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      let bots;
      if (user.role === "admin") {
        bots = await dbMgr.query("SELECT * FROM mm_bots ORDER BY updated_at DESC");
      } else {
        bots = await dbMgr.query("SELECT * FROM mm_bots WHERE account_id = ? ORDER BY updated_at DESC", [user.userId]);
      }
      const parsed = bots.map((b) => ({
        ...b,
        mapping: JSON.parse(b.mapping_config_json || "{}"),
        depthConfig: b.depth_config_json ? JSON.parse(b.depth_config_json) : void 0,
        riskProfile: JSON.parse(b.risk_profile_json || "{}")
      }));
      res.json({ success: true, bots: parsed });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/mm/bots", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (user.role !== "admin" && user.role !== "market_maker") {
        return res.status(403).json({ success: false, error: "Unauthorized: Market Maker or Admin role required" });
      }
      const {
        id: requestedId,
        name,
        strategy,
        accountId,
        targetMarketSymbol,
        mapping,
        depthConfig,
        riskProfile,
        minRepriceIntervalMs,
        minPriceChangeBps,
        targetSpreadBps,
        dryRun,
        apiKeyId,
        status: initialStatus
      } = req.body;
      if (!name || !targetMarketSymbol) {
        return res.status(400).json({ success: false, error: "Bot name and target market symbol are required" });
      }
      const botId = requestedId || `bot_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const now = Date.now();
      const targetAccountId = accountId || (user.role === "admin" ? "usr_mm_01" : user.userId);
      const botStatus = initialStatus === "RUNNING" ? "RUNNING" : "STOPPED";
      await dbMgr.execute(
        `INSERT INTO mm_bots (
          id, name, strategy, account_id, api_key_id, target_market_symbol,
          mapping_config_json, depth_config_json, risk_profile_json, status,
          dry_run, min_reprice_interval_ms, min_price_change_bps, target_spread_bps,
          version, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          name = excluded.name,
          strategy = excluded.strategy,
          account_id = excluded.account_id,
          api_key_id = excluded.api_key_id,
          target_market_symbol = excluded.target_market_symbol,
          mapping_config_json = excluded.mapping_config_json,
          depth_config_json = excluded.depth_config_json,
          risk_profile_json = excluded.risk_profile_json,
          status = excluded.status,
          dry_run = excluded.dry_run,
          min_reprice_interval_ms = excluded.min_reprice_interval_ms,
          min_price_change_bps = excluded.min_price_change_bps,
          target_spread_bps = excluded.target_spread_bps,
          updated_at = excluded.updated_at`,
        [
          botId,
          name.trim(),
          strategy || "DEPTH_LIQUIDITY_LADDER",
          targetAccountId,
          apiKeyId || null,
          targetMarketSymbol,
          JSON.stringify(mapping || {}),
          depthConfig ? JSON.stringify(depthConfig) : null,
          JSON.stringify(riskProfile || {}),
          botStatus,
          dryRun ? 1 : 0,
          minRepriceIntervalMs ?? 2500,
          minPriceChangeBps ?? 15,
          targetSpreadBps ?? 25,
          user.userId,
          now,
          now
        ]
      );
      await logAudit(req, "CREATE_MM_BOT", `bot:${botId}`, { name, targetMarketSymbol });
      res.json({ success: true, botId, message: "Bot successfully created and configured" });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.put("/mm/bots/:id", requireAuth, async (req, res) => {
    try {
      const bot = await dbMgr.queryOne("SELECT * FROM mm_bots WHERE id = ?", [req.params.id]);
      if (!bot) return res.status(404).json({ success: false, error: "Bot not found" });
      const {
        name,
        strategy,
        targetMarketSymbol,
        mapping,
        depthConfig,
        riskProfile,
        minRepriceIntervalMs,
        minPriceChangeBps,
        targetSpreadBps,
        dryRun
      } = req.body;
      await dbMgr.execute(
        `UPDATE mm_bots
         SET name = COALESCE(?, name),
             strategy = COALESCE(?, strategy),
             target_market_symbol = COALESCE(?, target_market_symbol),
             mapping_config_json = COALESCE(?, mapping_config_json),
             depth_config_json = COALESCE(?, depth_config_json),
             risk_profile_json = COALESCE(?, risk_profile_json),
             min_reprice_interval_ms = COALESCE(?, min_reprice_interval_ms),
             min_price_change_bps = COALESCE(?, min_price_change_bps),
             target_spread_bps = COALESCE(?, target_spread_bps),
             dry_run = COALESCE(?, dry_run),
             version = version + 1,
             updated_at = ?
         WHERE id = ?`,
        [
          name ? name.trim() : null,
          strategy || null,
          targetMarketSymbol || null,
          mapping ? JSON.stringify(mapping) : null,
          depthConfig ? JSON.stringify(depthConfig) : null,
          riskProfile ? JSON.stringify(riskProfile) : null,
          minRepriceIntervalMs !== void 0 ? Number(minRepriceIntervalMs) : null,
          minPriceChangeBps !== void 0 ? Number(minPriceChangeBps) : null,
          targetSpreadBps !== void 0 ? Number(targetSpreadBps) : null,
          dryRun !== void 0 ? dryRun ? 1 : 0 : null,
          Date.now(),
          req.params.id
        ]
      );
      await logAudit(req, "UPDATE_MM_BOT", `bot:${req.params.id}`, { name, targetMarketSymbol });
      res.json({ success: true, message: "Bot configuration updated" });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.delete("/mm/bots/:id", requireAuth, async (req, res) => {
    try {
      const bot = await dbMgr.queryOne("SELECT * FROM mm_bots WHERE id = ?", [req.params.id]);
      if (!bot) return res.status(404).json({ success: false, error: "Bot not found" });
      try {
        const supervisor = WorkerSupervisor.getInstance();
        await supervisor.mmBotWorker.cancelOrdersForBot(bot.id, bot.account_id, bot.target_market_symbol);
      } catch {
        const openOrds = await dbMgr.query(
          "SELECT id FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
          [bot.account_id, bot.target_market_symbol]
        );
        for (const o of openOrds) {
          try {
            await engineManager.cancelOrder(bot.target_market_symbol, o.id, bot.account_id);
          } catch {
          }
        }
      }
      await dbMgr.execute("DELETE FROM mm_bots WHERE id = ?", [req.params.id]);
      await logAudit(req, "DELETE_MM_BOT", `bot:${req.params.id}`, { name: bot.name });
      res.json({ success: true, message: "Bot deleted" });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/mm/bots/:id/lifecycle", requireAuth, async (req, res) => {
    try {
      const { action } = req.body;
      const bot = await dbMgr.queryOne("SELECT * FROM mm_bots WHERE id = ?", [req.params.id]);
      if (!bot) return res.status(404).json({ success: false, error: "Bot not found" });
      let nextStatus = bot.status;
      if (action === "START" || action === "RESUME") nextStatus = "RUNNING";
      else if (action === "PAUSE") nextStatus = "PAUSED";
      else if (action === "STOP" || action === "EMERGENCY_STOP") nextStatus = "STOPPED";
      if (nextStatus !== "RUNNING") {
        try {
          const supervisor = WorkerSupervisor.getInstance();
          await supervisor.mmBotWorker.cancelOrdersForBot(bot.id, bot.account_id, bot.target_market_symbol);
        } catch {
          const openOrds = await dbMgr.query(
            "SELECT id FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
            [bot.account_id, bot.target_market_symbol]
          );
          for (const o of openOrds) {
            try {
              await engineManager.cancelOrder(bot.target_market_symbol, o.id, bot.account_id);
            } catch {
            }
          }
        }
      }
      await dbMgr.execute(
        `UPDATE mm_bots SET status = ?, active_open_orders_count = CASE WHEN CAST(? AS TEXT) != 'RUNNING' THEN 0 ELSE active_open_orders_count END, error_message = NULL, updated_at = ? WHERE id = ?`,
        [nextStatus, nextStatus, Date.now(), req.params.id]
      );
      if (nextStatus === "RUNNING") {
        try {
          const supervisor = WorkerSupervisor.getInstance();
          supervisor.mmBotWorker.executeCycle().catch(() => {
          });
        } catch {
          try {
            await jobQueue.enqueueJob({
              botId: bot.id,
              botType: "MM_BOT_TICK",
              userId: bot.account_id,
              idempotencyKey: `mm_start_${bot.id}_${Math.floor(Date.now() / 1e3)}`,
              priority: 10
            });
          } catch {
          }
        }
      }
      await logAudit(req, `MM_BOT_${action}`, `bot:${req.params.id}`, { previousStatus: bot.status, nextStatus });
      res.json({ success: true, status: nextStatus, message: `Bot status updated to ${nextStatus}` });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/mm/bots/emergency-stop", requireAuth, async (req, res) => {
    try {
      const runningBots = await dbMgr.query("SELECT * FROM mm_bots WHERE status = 'RUNNING'");
      try {
        const supervisor = WorkerSupervisor.getInstance();
        for (const bot of runningBots) {
          await supervisor.mmBotWorker.cancelOrdersForBot(bot.id, bot.account_id, bot.target_market_symbol);
        }
      } catch {
        for (const bot of runningBots) {
          const openOrds = await dbMgr.query(
            "SELECT id FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
            [bot.account_id, bot.target_market_symbol]
          );
          for (const o of openOrds) {
            try {
              await engineManager.cancelOrder(bot.target_market_symbol, o.id, bot.account_id);
            } catch {
            }
          }
        }
      }
      await dbMgr.execute(
        "UPDATE mm_bots SET status = 'STOPPED', active_open_orders_count = 0, total_bid_exposure = 0, total_ask_exposure = 0, updated_at = ?",
        [Date.now()]
      );
      await logAudit(req, "GLOBAL_EMERGENCY_STOP", "mm_bots:all", { stoppedCount: runningBots.length });
      res.json({ success: true, stoppedCount: runningBots.length });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/mm/bots/:id/clone", requireAuth, async (req, res) => {
    try {
      const sourceBot = await dbMgr.queryOne("SELECT * FROM mm_bots WHERE id = ?", [req.params.id]);
      if (!sourceBot) return res.status(404).json({ success: false, error: "Source bot not found" });
      const newBotId = `bot_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const now = Date.now();
      const clonedName = `${sourceBot.name} (Clone)`;
      await dbMgr.execute(
        `INSERT INTO mm_bots (
          id, name, strategy, account_id, api_key_id, target_market_symbol,
          mapping_config_json, depth_config_json, risk_profile_json, status,
          dry_run, min_reprice_interval_ms, min_price_change_bps, target_spread_bps,
          version, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 'STOPPED', ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          newBotId,
          clonedName,
          sourceBot.strategy,
          sourceBot.account_id || req.user.userId,
          sourceBot.target_market_symbol,
          sourceBot.mapping_config_json,
          sourceBot.depth_config_json,
          sourceBot.risk_profile_json,
          sourceBot.dry_run,
          sourceBot.min_reprice_interval_ms,
          sourceBot.min_price_change_bps,
          sourceBot.target_spread_bps,
          req.user.userId,
          now,
          now
        ]
      );
      await logAudit(req, "CLONE_MM_BOT", `bot:${newBotId}`, { sourceBotId: req.params.id });
      res.json({ success: true, botId: newBotId, message: `Bot successfully cloned as ${clonedName}` });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/mm/fx-rate", async (_req, res) => {
    try {
      const now = Date.now();
      const latestFx = await dbMgr.queryOne("SELECT * FROM fx_rates ORDER BY created_at DESC LIMIT 1");
      if (latestFx && latestFx.source === "MANUAL_ADMIN" && Number(latestFx.expires_at) > now) {
        return res.json({
          success: true,
          rate: latestFx.rate,
          source: latestFx.source,
          expiresAt: latestFx.expires_at
        });
      }
      try {
        const mdProvider = resolveMarketDataProvider();
        if (mdProvider) {
          let fx = mdProvider.getFxRate();
          if (fx.source !== "COINGECKO_FEED") {
            fx = await mdProvider.refreshUsdtFromCoinGecko(false);
          }
          return res.json({
            success: true,
            rate: fx.usdtIdrRate,
            source: fx.source,
            expiresAt: fx.expiresAt
          });
        }
      } catch {
      }
      return res.json({
        success: true,
        rate: latestFx ? latestFx.rate : 16250,
        source: latestFx ? latestFx.source : "BANK_INDONESIA",
        expiresAt: latestFx ? latestFx.expires_at : now + 864e5
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/mm/fx-rate", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const { rate, source, durationHours } = req.body;
      const numRate = Number(rate);
      if (!numRate || numRate < 1e4 || numRate > 25e3) {
        return res.status(400).json({ success: false, error: "Nilai kurs tidak wajar (wajib Rp 10.000 - Rp 25.000)" });
      }
      const now = Date.now();
      const expiresAt = now + (durationHours || 24) * 36e5;
      await dbMgr.execute(
        "INSERT INTO fx_rates (id, source, pair, rate, expires_at, updated_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [`fx_${now}`, source || "MANUAL_ADMIN", "USDT/IDR", numRate, expiresAt, req.user.userId, now]
      );
      try {
        const mdProvider = resolveMarketDataProvider();
        mdProvider?.setFxRate(numRate, source || "MANUAL_ADMIN", req.user.userId);
      } catch {
      }
      await logAudit(req, "SET_MANUAL_FX_RATE", "USDT/IDR", { rate: numRate, source, expiresAt });
      res.json({ success: true, rate: numRate, expiresAt });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/mm/cryptographic-audit", requireAuth, async (_req, res) => {
    try {
      const logs = await dbMgr.query("SELECT * FROM cryptographic_audit_logs ORDER BY log_index DESC LIMIT 100");
      res.json({ success: true, logs });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/mm/feeds/live", (_req, res) => {
    try {
      const mdProvider = resolveMarketDataProvider();
      if (mdProvider) {
        return res.json({
          success: true,
          isRunning: true,
          feedHealth: mdProvider.getFeedHealth(),
          aggregatedPrices: mdProvider.getAllAggregatedPrices()
        });
      }
      const supervisor = WorkerSupervisor.getInstance();
      res.json({ success: true, ...supervisor.getStatus() });
    } catch (err) {
      res.status(503).json({
        success: false,
        isRunning: false,
        error: err.message
      });
    }
  });
  router.get("/mm/workers/status", requireAuth, async (_req, res) => {
    try {
      const mdProvider = resolveMarketDataProvider();
      const [heartbeats, queueStats, outboxStats] = await Promise.all([
        heartbeatService.listHeartbeats(),
        jobQueue.getQueueStats(),
        outboxService.getStats()
      ]);
      if (mdProvider) {
        return res.json({
          success: true,
          isRunning: true,
          isolatedMode: true,
          feedHealth: mdProvider.getFeedHealth(),
          aggregatedPrices: mdProvider.getAllAggregatedPrices(),
          heartbeats,
          queueStats,
          outboxStats
        });
      }
      const supervisor = WorkerSupervisor.getInstance();
      res.json({
        success: true,
        ...supervisor.getStatus(),
        isolatedMode: false,
        heartbeats,
        queueStats,
        outboxStats
      });
    } catch (err) {
      res.status(503).json({
        success: false,
        isRunning: false,
        message: "Workers supervisor unavailable",
        error: err.message
      });
    }
  });
  router.get("/admin/workers/status", requireAuth, requireRole("admin"), async (_req, res) => {
    try {
      const [heartbeats, queueStats, outboxStats] = await Promise.all([
        heartbeatService.listHeartbeats(),
        jobQueue.getQueueStats(),
        outboxService.getStats()
      ]);
      res.json({
        success: true,
        heartbeats,
        queueStats,
        outboxStats
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/admin/workers/dead-letter", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const limit = Number(req.query.limit || 100);
      res.json({ success: true, jobs: await jobQueue.listDeadLetterJobs(limit) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/admin/workers/dead-letter/:id/requeue", requireAuth, requireRole("admin"), async (req, res) => {
    try {
      const job = await jobQueue.requeueDeadLetterJob(req.params.id);
      if (!job) return res.status(404).json({ success: false, error: "Dead-letter job not found" });
      await logAudit(req, "REQUEUE_DEAD_LETTER_JOB", `bjob:${req.params.id}`);
      res.json({ success: true, job });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  let fallbackVolumeService = null;
  const getVolumeService = () => {
    try {
      return WorkerSupervisor.getInstance().volumeExecutionService;
    } catch {
      const mdProvider = resolveMarketDataProvider();
      if (!fallbackVolumeService) {
        fallbackVolumeService = new VolumeExecutionV2Service(
          dbMgr,
          ledgerService,
          engineManager,
          mdProvider || void 0
        );
      } else if (mdProvider) {
        fallbackVolumeService.setPriceAggregator(mdProvider);
      }
      return fallbackVolumeService;
    }
  };
  router.use(
    "/volume-execution-v2",
    createVolumeExecutionV2Router(dbMgr, authService, complianceService, getVolumeService)
  );
  router.use(
    "/mm/volume-bot",
    createMMConsoleVolumeBotAdapter(dbMgr, authService, complianceService, getVolumeService)
  );
  return router;
}

// src/server/isolation/internalRouter.ts
import { Router as Router3 } from "express";

// src/server/isolation/internalAuth.ts
import crypto13 from "node:crypto";
var ephemeralRuntimeSecret = null;
function getInternalServiceSecret() {
  if (process.env.INTERNAL_SERVICE_SECRET && process.env.INTERNAL_SERVICE_SECRET.trim().length >= 16) {
    return process.env.INTERNAL_SERVICE_SECRET.trim();
  }
  if (!ephemeralRuntimeSecret) {
    ephemeralRuntimeSecret = crypto13.randomBytes(32).toString("hex");
  }
  return ephemeralRuntimeSecret;
}
function canonicalInternalBodyString(bodyPayload) {
  if (bodyPayload === void 0 || bodyPayload === null) return "";
  if (typeof bodyPayload === "string") return bodyPayload === "{}" ? "" : bodyPayload;
  if (typeof bodyPayload === "object" && !Array.isArray(bodyPayload) && Object.keys(bodyPayload).length === 0) {
    return "";
  }
  return JSON.stringify(bodyPayload);
}
function buildInternalAuthHeaders(serviceRole, method, urlPath, bodyPayload) {
  const secret = getInternalServiceSecret();
  const timestamp = String(Date.now());
  const bodyStr = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD" ? "" : canonicalInternalBodyString(bodyPayload);
  const bodyHash = crypto13.createHash("sha256").update(bodyStr).digest("hex");
  const signingString = `${serviceRole}:${timestamp}:${method.toUpperCase()}:${urlPath}:${bodyHash}`;
  const signature = crypto13.createHmac("sha256", secret).update(signingString).digest("hex");
  return {
    "x-internal-service-role": serviceRole,
    "x-internal-timestamp": timestamp,
    "x-internal-signature": signature
  };
}
function verifyInternalSignature(params) {
  const maxSkewMs = params.maxSkewMs ?? 6e4;
  const tsNum = Number(params.timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > maxSkewMs) {
    return false;
  }
  const secret = getInternalServiceSecret();
  const bodyHash = crypto13.createHash("sha256").update(params.bodyStr).digest("hex");
  const signingString = `${params.role}:${params.timestamp}:${params.method.toUpperCase()}:${params.urlPath}:${bodyHash}`;
  const expected = crypto13.createHmac("sha256", secret).update(signingString).digest("hex");
  const sigBuf = Buffer.from(params.signature, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length) {
    return false;
  }
  return crypto13.timingSafeEqual(sigBuf, expBuf);
}
function requireInternalAuth(req, res, next) {
  const role = String(req.headers["x-internal-service-role"] || "");
  const timestamp = String(req.headers["x-internal-timestamp"] || "");
  const signature = String(req.headers["x-internal-signature"] || "");
  if (!role || !timestamp || !signature) {
    res.status(401).json({ success: false, error: "Unauthorized: Missing internal service credentials" });
    return;
  }
  const bodyStr = req.method === "GET" || req.method === "HEAD" ? "" : canonicalInternalBodyString(req.body);
  const ok = verifyInternalSignature({
    role,
    timestamp,
    method: req.method,
    urlPath: req.originalUrl || req.url,
    bodyStr,
    signature
  });
  if (!ok) {
    res.status(403).json({ success: false, error: "Forbidden: Invalid internal service HMAC signature" });
    return;
  }
  next();
}

// src/server/isolation/internalRouter.ts
var SnapshotMarketDataProvider = class {
  constructor(prices = [], fxRate) {
    this.map = /* @__PURE__ */ new Map();
    for (const p of prices) {
      if (p && p.symbol) {
        this.map.set(p.symbol.toUpperCase().replace(/[-_/]/g, ""), p);
      }
    }
    this.fx = fxRate || {
      source: "BANK_INDONESIA",
      usdtIdrRate: 16250,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 864e5,
      updatedBy: "system",
      isStale: false
    };
  }
  getAggregatedPrice(symbol) {
    return this.map.get(symbol.toUpperCase().replace(/[-_/]/g, ""));
  }
  getAllAggregatedPrices() {
    return Array.from(this.map.values());
  }
  getFxRate() {
    return this.fx;
  }
  async refreshUsdtFromCoinGecko() {
    return this.fx;
  }
  setFxRate(newRate, source = "MANUAL_ADMIN", updatedBy = "admin") {
    this.fx = {
      source,
      usdtIdrRate: newRate,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 864e5,
      updatedBy,
      isStale: false
    };
  }
  getFeedHealth() {
    return { activeSymbolsCount: this.map.size, fxRate: this.fx };
  }
};
function createInternalRouter(deps) {
  const { dbMgr, ledgerService, engineManager, jobQueue, heartbeatService, outboxService } = deps;
  const router = Router3();
  const listingService = new ListingService(dbMgr, ledgerService, engineManager);
  router.use(requireInternalAuth);
  router.post("/engine/submit-order", async (req, res) => {
    try {
      const { pairId, userId, side, orderType, price, amount, orderId, clientOrderId } = req.body || {};
      if (!pairId || !userId || !side || !orderType) {
        return res.status(400).json({ success: false, error: "Missing required order fields" });
      }
      const result = await engineManager.submitOrder(pairId, {
        userId,
        side,
        orderType,
        price: Number(price),
        amount: Number(amount),
        orderId,
        clientOrderId
      });
      await outboxService.enqueue({
        aggregateType: "ORDER",
        aggregateId: result.orderId,
        eventType: "ORDER_SUBMITTED",
        topic: `depth:${pairId}`,
        payload: { pairId, orderId: result.orderId, status: result.status, fillsCount: result.fills?.length || 0 }
      });
      res.json({ success: true, result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/engine/cancel-order", async (req, res) => {
    try {
      const { pairId, orderId, userId } = req.body || {};
      const cancelled = await engineManager.cancelOrder(pairId, orderId, userId);
      res.json({ success: true, cancelled });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/engine/depth/:pair", (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const limit = Number(req.query.limit || 25);
      const depth = engineManager.getDepth(pairId, limit);
      res.json({ success: true, depth });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/engine/tickers", async (_req, res) => {
    try {
      res.json({ success: true, tickers: await engineManager.getAllTickers() });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/engine/ticker/:pair", async (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      res.json({ success: true, ticker: await engineManager.getTicker(pairId) });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/engine/trades/:pair", async (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const limit = Number(req.query.limit || 50);
      res.json({ success: true, trades: await engineManager.getRecentTrades(pairId, limit) });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/engine/klines/:pair", async (req, res) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const interval = String(req.query.interval || "1m");
      if (!KlineAggregator.isValidInterval(interval)) {
        return res.status(400).json({ success: false, error: `Invalid interval ${interval}` });
      }
      const limit = Number(req.query.limit || 300);
      const result = await engineManager.getFormattedCandles(pairId, interval, { limit });
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(404).json({ success: false, error: err.message });
    }
  });
  router.get("/engine/balances/:userId", async (req, res) => {
    try {
      const balances = await ledgerService.getAllBalances(req.params.userId);
      res.json({ success: true, balances });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/enqueue", async (req, res) => {
    try {
      const { botId, botType, userId, environment, idempotencyKey, payload, priority, maxRetries, runAtMs } = req.body || {};
      if (!botId || !botType || !userId || !idempotencyKey) {
        return res.status(400).json({ success: false, error: "Missing required job fields" });
      }
      const out = await jobQueue.enqueueJob({
        botId,
        botType,
        userId,
        environment,
        idempotencyKey,
        payload,
        priority,
        maxRetries,
        runAtMs
      });
      res.status(out.deduplicated ? 200 : 201).json({ success: true, ...out });
    } catch (err) {
      if (err instanceof QueueBackpressureError) {
        return res.status(429).json({
          success: false,
          code: "QUEUE_BACKPRESSURE",
          error: err.message,
          queueDepth: err.queueDepth,
          maxQueueDepth: err.maxQueueDepth
        });
      }
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/claim", async (req, res) => {
    try {
      const { workerId, limit, leaseMs, botTypes } = req.body || {};
      if (!workerId) return res.status(400).json({ success: false, error: "workerId is required" });
      const jobs = await jobQueue.claimNextJobs(workerId, Number(limit || 1), leaseMs, botTypes);
      res.json({ success: true, jobs });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/:id/running", async (req, res) => {
    try {
      const { workerId, leaseMs } = req.body || {};
      const ok = await jobQueue.markRunning(req.params.id, workerId, leaseMs);
      res.json({ success: true, ok });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/:id/extend", async (req, res) => {
    try {
      const { workerId, extendMs } = req.body || {};
      const ok = await jobQueue.extendLease(req.params.id, workerId, extendMs);
      res.json({ success: true, ok });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/:id/complete", async (req, res) => {
    try {
      const { workerId } = req.body || {};
      const job = await jobQueue.completeJob(req.params.id, workerId);
      res.json({ success: true, job });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/:id/fail", async (req, res) => {
    try {
      const { workerId, reason, retryDelayMs } = req.body || {};
      const job = await jobQueue.failJob(req.params.id, workerId, reason || "Worker execution error", retryDelayMs);
      res.json({ success: true, job });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/release-worker", async (req, res) => {
    try {
      const { workerId } = req.body || {};
      const released = await jobQueue.releaseWorkerJobs(workerId);
      res.json({ success: true, released });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/reclaim-stale", async (_req, res) => {
    try {
      const result = await jobQueue.reclaimStaleJobs();
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/jobs/stats", async (_req, res) => {
    try {
      res.json({ success: true, stats: await jobQueue.getQueueStats() });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/jobs/dead-letter", async (req, res) => {
    try {
      const limit = Number(req.query.limit || 100);
      res.json({ success: true, jobs: await jobQueue.listDeadLetterJobs(limit) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/jobs/:id/requeue", async (req, res) => {
    try {
      const job = await jobQueue.requeueDeadLetterJob(req.params.id);
      if (!job) {
        return res.status(404).json({ success: false, error: "Dead-letter job not found" });
      }
      res.json({ success: true, job });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/workers/heartbeat", async (req, res) => {
    try {
      await heartbeatService.upsertHeartbeat(req.body);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/workers/stopped", async (req, res) => {
    try {
      const { workerId } = req.body || {};
      if (workerId) await heartbeatService.markStopped(workerId);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get("/workers/status", async (_req, res) => {
    try {
      const [heartbeats, queueStats, outboxStats] = await Promise.all([
        heartbeatService.listHeartbeats(),
        jobQueue.getQueueStats(),
        outboxService.getStats()
      ]);
      res.json({
        success: true,
        heartbeats,
        queueStats,
        outboxStats
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/bot-ops/running", async (_req, res) => {
    try {
      const [mmBots, volumeBots] = await Promise.all([
        dbMgr.query("SELECT * FROM mm_bots", [], "worker"),
        dbMgr.query(
          "SELECT * FROM volume_bots WHERE status = 'RUNNING' AND enabled = 1 AND emergency_stopped = 0",
          [],
          "worker"
        )
      ]);
      res.json({ success: true, mmBots, volumeBots });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  router.get("/bot-ops/mm-bots/:id/context", async (req, res) => {
    try {
      const bot = await dbMgr.queryOne("SELECT * FROM mm_bots WHERE id = ?", [req.params.id], "worker");
      if (!bot) return res.status(404).json({ success: false, error: "MM bot not found" });
      const targetSymbol = String(bot.target_market_symbol || bot.target_pair || "");
      const normalized = targetSymbol.replace("_", "/");
      const pairRow = await dbMgr.queryOne(
        "SELECT * FROM market_pairs WHERE id = ? OR id = ? OR REPLACE(id, '/', '_') = ?",
        [targetSymbol, normalized, targetSymbol],
        "worker"
      );
      let baseBalance = null;
      let quoteBalance = null;
      if (pairRow) {
        [baseBalance, quoteBalance] = await Promise.all([
          ledgerService.getBalance(bot.account_id, pairRow.base_asset),
          ledgerService.getBalance(bot.account_id, pairRow.quote_asset)
        ]);
      }
      res.json({ success: true, bot, pairRow, baseBalance, quoteBalance });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/bot-ops/mm-bots/:id/commit", async (req, res) => {
    try {
      const botId = req.params.id;
      const bot = await dbMgr.queryOne("SELECT * FROM mm_bots WHERE id = ?", [botId], "worker");
      if (!bot) return res.status(404).json({ success: false, error: "MM bot not found" });
      const {
        pairId,
        accountId,
        antiStackingActive = true,
        dryRun = false,
        bidOrders = [],
        askOrders = [],
        warning = null,
        remainingBaseBalance = 0,
        remainingQuoteBalance = 0
      } = req.body || {};
      const now = Date.now();
      if (antiStackingActive) {
        const existingOrders = await dbMgr.query(
          "SELECT id FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
          [accountId || bot.account_id, pairId]
        );
        for (const ord of existingOrders) {
          try {
            await engineManager.cancelOrder(pairId, ord.id, accountId || bot.account_id);
          } catch {
          }
        }
      }
      if (dryRun) {
        await dbMgr.execute(
          "UPDATE mm_bots SET last_repriced_at = ?, error_message = ?, updated_at = ? WHERE id = ?",
          [now, warning, now, botId],
          "worker"
        );
        return res.json({ success: true, placedCount: 0, dryRun: true });
      }
      let placedCount = 0;
      let totalBidPlacedValue = 0;
      let totalAskPlacedValue = 0;
      let lastError = warning || null;
      for (const o of bidOrders) {
        try {
          const r = await engineManager.submitOrder(pairId, {
            userId: accountId || bot.account_id,
            side: "BUY",
            orderType: "LIMIT",
            price: Math.round(Number(o.priceAtomic)),
            amount: Math.round(Number(o.amountAtomic))
          });
          if (r?.orderId) {
            placedCount += 1;
            totalBidPlacedValue += Number(o.notionalHuman || 0);
          }
        } catch (err) {
          lastError = err?.message || "Bid order failed";
        }
      }
      for (const o of askOrders) {
        try {
          const r = await engineManager.submitOrder(pairId, {
            userId: accountId || bot.account_id,
            side: "SELL",
            orderType: "LIMIT",
            price: Math.round(Number(o.priceAtomic)),
            amount: Math.round(Number(o.amountAtomic))
          });
          if (r?.orderId) {
            placedCount += 1;
            totalAskPlacedValue += Number(o.notionalHuman || 0);
          }
        } catch (err) {
          lastError = err?.message || "Ask order failed";
        }
      }
      const activeRow = await dbMgr.queryOne(
        "SELECT COUNT(*) as cnt FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
        [accountId || bot.account_id, pairId],
        "worker"
      );
      await dbMgr.execute(
        `UPDATE mm_bots
         SET active_open_orders_count = ?,
             total_bid_exposure = ?,
             total_ask_exposure = ?,
             current_base_inventory = ?,
             current_quote_inventory = ?,
             last_repriced_at = ?,
             error_message = ?,
             updated_at = ?
         WHERE id = ?`,
        [
          activeRow ? Number(activeRow.cnt) : placedCount,
          Math.round(totalBidPlacedValue),
          Math.round(totalAskPlacedValue),
          Number(remainingBaseBalance),
          Number(remainingQuoteBalance),
          now,
          lastError,
          now,
          botId
        ],
        "worker"
      );
      res.json({ success: true, placedCount, lastError });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/bot-ops/mm-bots/:id/error", async (req, res) => {
    try {
      const { errorMessage } = req.body || {};
      await dbMgr.execute(
        "UPDATE mm_bots SET error_message = ?, updated_at = ? WHERE id = ?",
        [errorMessage || null, Date.now(), req.params.id],
        "worker"
      );
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/bot-ops/mm-bots/:id/cancel-orders", async (req, res) => {
    try {
      const { accountId, pairId } = req.body || {};
      const worker = new MMBotWorker(
        dbMgr,
        ledgerService,
        engineManager,
        deps.marketDataProvider || new SnapshotMarketDataProvider()
      );
      const cancelled = await worker.cancelOrdersForBot(req.params.id, accountId, pairId);
      await dbMgr.execute(
        "UPDATE mm_bots SET active_open_orders_count = 0, total_bid_exposure = 0, total_ask_exposure = 0, updated_at = ? WHERE id = ?",
        [Date.now(), req.params.id],
        "worker"
      );
      res.json({ success: true, cancelled });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/bot-ops/mm-bots/:id/execute", async (req, res) => {
    try {
      const { prices, fxRate } = req.body || {};
      const snapshot = new SnapshotMarketDataProvider(prices, fxRate);
      const worker = new MMBotWorker(dbMgr, ledgerService, engineManager, snapshot);
      await worker.executeSingleBot(req.params.id);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/bot-ops/volume-bots/:id/execute", async (req, res) => {
    try {
      const { prices, fxRate } = req.body || {};
      const snapshot = new SnapshotMarketDataProvider(prices, fxRate);
      const svc = new VolumeExecutionV2Service(dbMgr, ledgerService, engineManager, snapshot);
      const bot = await svc.executeBotCycle(req.params.id);
      await outboxService.enqueue({
        aggregateType: "VOLUME_BOT",
        aggregateId: bot.id,
        eventType: "VOLUME_BOT_CYCLE_EXECUTED",
        topic: `vbot:${bot.id}`,
        payload: { botId: bot.id, status: bot.status, executedQtyAtomic: bot.metrics.executedQtyAtomic }
      });
      res.json({ success: true, bot });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.post("/maintenance/run-cycle", async (_req, res) => {
    try {
      const now = Date.now();
      const reclaimed = await jobQueue.reclaimStaleJobs(now);
      const scheduleTransitions = await listingService.reconcileSchedules(now);
      const prunedJobs = await jobQueue.pruneCompletedJobs(24 * 60 * 60 * 1e3, now);
      const prunedOutbox = await outboxService.prunePublished(6 * 60 * 60 * 1e3, now);
      const prunedHeartbeats = await heartbeatService.pruneStoppedHeartbeats(60 * 60 * 1e3, now);
      const expiredSessionCutoff = now - 24 * 60 * 60 * 1e3;
      const expiredSessions = await dbMgr.queryOne(
        "SELECT COUNT(*) as cnt FROM user_sessions WHERE expires_at < ? AND is_revoked = 1",
        [expiredSessionCutoff],
        "worker"
      );
      const cleanedCount = Number(expiredSessions?.cnt || 0);
      if (cleanedCount > 0) {
        await dbMgr.execute("DELETE FROM user_sessions WHERE expires_at < ? AND is_revoked = 1", [expiredSessionCutoff], "worker");
      }
      const imbalanceCheck = await dbMgr.queryOne(
        `SELECT COUNT(*) as mismatch_count FROM (
           SELECT transaction_id
           FROM ledger_entries
           GROUP BY transaction_id
           HAVING SUM(CASE WHEN entry_type = 'DEBIT' THEN amount ELSE 0 END)
               != SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END)
         ) AS imbalanced_txs`,
        [],
        "worker"
      );
      res.json({
        success: true,
        timestamp: now,
        reclaimed,
        scheduleTransitionsCount: scheduleTransitions.length,
        prunedJobs,
        prunedOutbox,
        prunedHeartbeats,
        cleanedSessions: cleanedCount,
        ledgerImbalanceCount: Number(imbalanceCheck?.mismatch_count || 0)
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  return router;
}

// src/server/isolation/serviceClients.ts
import WebSocket2 from "ws";
function parseValidHttpUrl(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed.replace(/\/+$/, "");
    }
  } catch {
  }
  return "";
}
var InternalHttpClient = class {
  constructor(baseUrl, callerRole, timeoutMs = 8e3) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.callerRole = callerRole;
    this.timeoutMs = Math.max(500, timeoutMs);
  }
  getBaseUrl() {
    return this.baseUrl;
  }
  async request(method, path5, body) {
    const cleanPath = path5.startsWith("/") ? path5 : `/${path5}`;
    const url = `${this.baseUrl}${cleanPath}`;
    const headers = {
      ...buildInternalAuthHeaders(this.callerRole, method, cleanPath, body)
    };
    let rawBody;
    if (body !== void 0 && method !== "GET") {
      headers["content-type"] = "application/json";
      rawBody = JSON.stringify(body);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: rawBody,
        signal: controller.signal
      });
      const text = await res.text();
      let parsed = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { raw: text };
        }
      }
      if (!res.ok) {
        throw new Error(parsed?.error || `Internal RPC ${method} ${cleanPath} failed (${res.status})`);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }
};
var MarketDataProxyBridge = class {
  constructor(marketDataWorkerUrl, callerRole) {
    this.cache = /* @__PURE__ */ new Map();
    this.fxRate = {
      source: "BANK_INDONESIA",
      usdtIdrRate: 16250,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 864e5,
      updatedBy: "system",
      isStale: false
    };
    this.feedHealth = {
      binance: { status: "DISCONNECTED", provider: "binance", symbolsTracked: [] },
      bybit: { status: "DISCONNECTED", provider: "bybit", symbolsTracked: [] },
      coinGecko: { status: "IDLE" },
      activeSymbolsCount: 0
    };
    this.ws = null;
    this.syncTimer = null;
    this.reconnectTimer = null;
    this.stopped = false;
    this.listeners = /* @__PURE__ */ new Set();
    this.clearedListeners = /* @__PURE__ */ new Set();
    this.client = new InternalHttpClient(marketDataWorkerUrl, callerRole, 4e3);
    this.wsUrl = marketDataWorkerUrl.replace(/^http/i, "ws").replace(/\/+$/, "") + "/internal/feeds/ws";
  }
  getBaseUrl() {
    return this.client.getBaseUrl();
  }
  onPriceUpdate(cb) {
    this.listeners.add(cb);
  }
  onAggregatesCleared(cb) {
    this.clearedListeners.add(cb);
  }
  start() {
    this.stopped = false;
    void this.syncSnapshot();
    this.connectWs();
    if (!this.syncTimer) {
      this.syncTimer = setInterval(() => {
        void this.syncSnapshot();
      }, 3e3);
    }
  }
  stop() {
    this.stopped = true;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
      }
      this.ws = null;
    }
  }
  async syncSnapshot() {
    try {
      const data = await this.client.request("GET", "/internal/feeds/snapshot");
      if (data.feedHealth) this.feedHealth = data.feedHealth;
      if (data.fxRate) this.fxRate = data.fxRate;
      if (Array.isArray(data.aggregatedPrices)) {
        const present = /* @__PURE__ */ new Set();
        for (const p of data.aggregatedPrices) {
          this.cache.set(p.symbol, p);
          present.add(p.symbol);
        }
        for (const sym of Array.from(this.cache.keys())) {
          if (!present.has(sym)) {
            this.cache.delete(sym);
          }
        }
      }
    } catch {
    }
  }
  connectWs() {
    if (this.stopped) return;
    try {
      const headers = buildInternalAuthHeaders("exchange-api", "GET", "/internal/feeds/ws");
      const ws = new WebSocket2(this.wsUrl, { headers });
      this.ws = ws;
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === "price_update" && msg.price) {
            const agg = msg.price;
            this.cache.set(agg.symbol, agg);
            if (msg.feedHealth) this.feedHealth = msg.feedHealth;
            if (msg.feedHealth?.fxRate) this.fxRate = msg.feedHealth.fxRate;
            for (const cb of this.listeners) {
              try {
                cb(agg);
              } catch {
              }
            }
          } else if (msg.type === "aggregates_cleared") {
            if (Array.isArray(msg.clearedSymbols)) {
              for (const sym of msg.clearedSymbols) {
                this.cache.delete(sym);
              }
            }
            if (msg.feedHealth) this.feedHealth = msg.feedHealth;
            for (const cb of this.clearedListeners) {
              try {
                cb({ symbols: msg.clearedSymbols || [], provider: msg.provider, timestamp: Date.now() });
              } catch {
              }
            }
          }
        } catch {
        }
      });
      ws.on("close", () => {
        this.ws = null;
        if (!this.stopped && !this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connectWs();
          }, 1500);
        }
      });
      ws.on("error", () => {
      });
    } catch {
      if (!this.stopped && !this.reconnectTimer) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connectWs();
        }, 2e3);
      }
    }
  }
  getAggregatedPrice(symbol) {
    const cleanSym = symbol.toUpperCase().replace(/[-_/]/g, "");
    return this.cache.get(cleanSym);
  }
  getAllAggregatedPrices() {
    return Array.from(this.cache.values());
  }
  getFxRate() {
    const isStale = Date.now() > this.fxRate.expiresAt;
    return { ...this.fxRate, isStale };
  }
  async refreshUsdtFromCoinGecko(force = false) {
    const res = await this.client.request(
      "POST",
      "/internal/feeds/fx-rate/refresh",
      { force }
    );
    if (res.fxRate) {
      this.fxRate = res.fxRate;
    }
    return this.getFxRate();
  }
  setFxRate(newRate, source = "MANUAL_ADMIN", updatedBy = "admin") {
    this.fxRate = {
      source,
      usdtIdrRate: newRate,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 864e5,
      updatedBy,
      isStale: false
    };
    void this.client.request("POST", "/internal/feeds/fx-rate", { rate: newRate, source, updatedBy }).catch(() => {
    });
  }
  getFeedHealth() {
    return {
      ...this.feedHealth,
      fxRate: this.getFxRate(),
      activeSymbolsCount: this.cache.size,
      bridgedFromWorker: true
    };
  }
};
var TradingEngineRpcClient = class {
  constructor(tradingEngineUrl, callerRole) {
    this.client = new InternalHttpClient(tradingEngineUrl, callerRole, 1e4);
  }
  async submitOrder(pairId, cmd) {
    const res = await this.client.request(
      "POST",
      "/internal/engine/submit-order",
      { pairId, ...cmd }
    );
    return res.result;
  }
  async cancelOrder(pairId, orderId, userId) {
    const res = await this.client.request(
      "POST",
      "/internal/engine/cancel-order",
      { pairId, orderId, userId }
    );
    return Boolean(res.cancelled);
  }
  async enqueueJob(params) {
    return this.client.request("POST", "/internal/jobs/enqueue", params);
  }
  async claimJobs(workerId, limit, leaseMs, botTypes) {
    const res = await this.client.request(
      "POST",
      "/internal/jobs/claim",
      { workerId, limit, leaseMs, botTypes }
    );
    return res.jobs || [];
  }
  async markJobRunning(jobId, workerId, leaseMs) {
    const res = await this.client.request(
      "POST",
      `/internal/jobs/${encodeURIComponent(jobId)}/running`,
      { workerId, leaseMs }
    );
    return Boolean(res.ok);
  }
  async completeJob(jobId, workerId) {
    await this.client.request("POST", `/internal/jobs/${encodeURIComponent(jobId)}/complete`, { workerId });
  }
  async failJob(jobId, workerId, reason, retryDelayMs) {
    await this.client.request("POST", `/internal/jobs/${encodeURIComponent(jobId)}/fail`, {
      workerId,
      reason,
      retryDelayMs
    });
  }
  async releaseWorkerJobs(workerId) {
    const res = await this.client.request(
      "POST",
      "/internal/jobs/release-worker",
      { workerId }
    );
    return res.released || 0;
  }
  async sendHeartbeat(payload) {
    await this.client.request("POST", "/internal/workers/heartbeat", payload);
  }
  async markWorkerStopped(workerId) {
    await this.client.request("POST", "/internal/workers/stopped", { workerId });
  }
  async getWorkersStatus() {
    return this.client.request("GET", "/internal/workers/status");
  }
  async listRunningBotsSnapshot() {
    return this.client.request("GET", "/internal/bot-ops/running");
  }
  async executeRemoteMmBotTick(botId, prices, fxRate) {
    return this.client.request("POST", `/internal/bot-ops/mm-bots/${encodeURIComponent(botId)}/execute`, {
      prices,
      fxRate
    });
  }
  async cancelMmBotOrders(botId, accountId, pairId) {
    const res = await this.client.request(
      "POST",
      `/internal/bot-ops/mm-bots/${encodeURIComponent(botId)}/cancel-orders`,
      { accountId, pairId }
    );
    return res.cancelled || 0;
  }
  async executeRemoteVolumeBotTick(botId, prices, fxRate) {
    return this.client.request("POST", `/internal/bot-ops/volume-bots/${encodeURIComponent(botId)}/execute`, {
      prices,
      fxRate
    });
  }
  async runMaintenanceCycle() {
    return this.client.request("POST", "/internal/maintenance/run-cycle", {});
  }
};

// src/server/processes/seedDefaults.ts
async function seedDefaultAccounts(dbManager2, authService, ledgerService) {
  const existingAdmin = await dbManager2.queryOne("SELECT id FROM users WHERE email = ?", ["admin@silentsmile.io"]);
  if (!existingAdmin) {
    try {
      const admin = await authService.register("admin@silentsmile.io", "AdminPass123!", "admin");
      await ledgerService.deposit(admin.id, "IDR", 5e10, "seed_admin_idr", "Initial Capital");
      await ledgerService.deposit(admin.id, "BTC", 5e9, "seed_admin_btc", "Initial Capital");
      await ledgerService.deposit(admin.id, "ETH", 5e8, "seed_admin_eth", "Initial Capital");
      await ledgerService.deposit(admin.id, "SOL", 5e7, "seed_admin_sol", "Initial Capital");
      await ledgerService.deposit(admin.id, "DNA", 5e7, "seed_admin_dna", "Initial Capital");
      await ledgerService.deposit(admin.id, "USDT", 5e7, "seed_admin_usdt", "Initial Capital");
    } catch {
    }
  }
  const existingMm = await dbManager2.queryOne("SELECT id FROM users WHERE id = ?", ["usr_mm_01"]);
  if (!existingMm) {
    try {
      const now = Date.now();
      await dbManager2.execute(
        `INSERT INTO users (id, email, password_hash, role, status, kyc_level, created_at, updated_at)
         VALUES ('usr_mm_01', 'mm@silentsmile.io', 'seeded_mm_hash', 'market_maker', 'active', 2, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        [now, now]
      );
      await ledgerService.deposit("usr_mm_01", "IDR", 5e10, "seed_mm_idr_01", "MM Initial Liquidity");
      await ledgerService.deposit("usr_mm_01", "BTC", 25e8, "seed_mm_btc_01", "MM Initial Liquidity");
      await ledgerService.deposit("usr_mm_01", "ETH", 25e7, "seed_mm_eth_01", "MM Initial Liquidity");
      await ledgerService.deposit("usr_mm_01", "SOL", 5e7, "seed_mm_sol_01", "MM Initial Liquidity");
      await ledgerService.deposit("usr_mm_01", "DNA", 5e7, "seed_mm_dna_01", "MM Initial Liquidity");
      await ledgerService.deposit("usr_mm_01", "USDT", 5e7, "seed_mm_usdt_01", "MM Initial Liquidity");
      await ledgerService.deposit("usr_mm_01", "MOCK", 5e7, "seed_mm_mock_01", "MM Initial Liquidity");
    } catch {
    }
  }
  const existingTrader = await dbManager2.queryOne("SELECT id FROM users WHERE email = ?", ["trader@silentsmile.io"]);
  if (!existingTrader) {
    try {
      const trader = await authService.register("trader@silentsmile.io", "TraderPass123!", "trader");
      await ledgerService.deposit(trader.id, "IDR", 25e7, "seed_trader_idr", "Welcome Bonus Demo Deposit");
      await ledgerService.deposit(trader.id, "BTC", 25e6, "seed_trader_btc", "Welcome Bonus Demo Deposit");
      await ledgerService.deposit(trader.id, "ETH", 1e7, "seed_trader_eth", "Welcome Bonus Demo Deposit");
    } catch {
    }
  }
}

// src/server/processes/exchangeApi.ts
function createWsGateway(server, enableViteHmr) {
  const wss = new WebSocketServer({ noServer: true });
  const clientSubscriptions = /* @__PURE__ */ new Map();
  wss.on("error", (err) => {
    console.error("[WebSocketServer] Error:", err.message);
  });
  server.on("upgrade", (request, socket, head) => {
    const reqUrl = request.url || "/";
    if (reqUrl === "/ws" || reqUrl.startsWith("/ws?")) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else if (process.env.NODE_ENV === "production" || !enableViteHmr) {
      socket.destroy();
    }
  });
  wss.on("connection", (ws) => {
    clientSubscriptions.set(ws, /* @__PURE__ */ new Set());
    ws.on("error", (err) => console.error("[WebSocketClient] Error:", err.message));
    ws.on("message", (message) => {
      try {
        const data = JSON.parse(message.toString());
        if (data.action === "subscribe" && data.topic) {
          clientSubscriptions.get(ws)?.add(data.topic);
          if (ws.readyState === WebSocket3.OPEN) {
            ws.send(JSON.stringify({ event: "subscribed", topic: data.topic }));
          }
        } else if (data.action === "unsubscribe" && data.topic) {
          clientSubscriptions.get(ws)?.delete(data.topic);
          if (ws.readyState === WebSocket3.OPEN) {
            ws.send(JSON.stringify({ event: "unsubscribed", topic: data.topic }));
          }
        } else if (data.action === "ping") {
          if (ws.readyState === WebSocket3.OPEN) {
            ws.send(JSON.stringify({ event: "pong", timestamp: Date.now() }));
          }
        }
      } catch {
      }
    });
    ws.on("close", () => clientSubscriptions.delete(ws));
  });
  const broadcastWsTopic = (topic, data) => {
    const payload = JSON.stringify({ topic, data });
    for (const [ws, topics] of clientSubscriptions.entries()) {
      if (ws.readyState === WebSocket3.OPEN && topics.has(topic)) {
        try {
          ws.send(payload);
        } catch {
        }
      }
    }
  };
  return { wss, broadcastWsTopic };
}
function attachEngineStreamRelay(tradingEngineUrl, broadcastWsTopic) {
  let ws = null;
  let timer = null;
  let stopped = false;
  const wsUrl = tradingEngineUrl.replace(/^http/i, "ws").replace(/\/+$/, "") + "/internal/ws";
  const connect = () => {
    if (stopped) return;
    try {
      const headers = buildInternalAuthHeaders("exchange-api", "GET", "/internal/ws");
      ws = new WebSocket3(wsUrl, { headers });
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.topic) {
            broadcastWsTopic(msg.topic, msg.data);
          }
        } catch {
        }
      });
      ws.on("close", () => {
        ws = null;
        if (!stopped && !timer) {
          timer = setTimeout(() => {
            timer = null;
            connect();
          }, 1500);
        }
      });
      ws.on("error", () => {
      });
    } catch {
      if (!stopped && !timer) {
        timer = setTimeout(() => {
          timer = null;
          connect();
        }, 2e3);
      }
    }
  };
  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (ws) {
      try {
        ws.terminate();
      } catch {
      }
    }
  };
}
function spawnIsolatedChildWorker(role, extraEnv) {
  return new Promise((resolve) => {
    const serverEntry = fs3.existsSync(path4.resolve(process.cwd(), "server-dist.mjs")) && process.env.npm_lifecycle_event !== "dev" ? path4.resolve(process.cwd(), "server-dist.mjs") : path4.resolve(process.cwd(), "server.ts");
    const child = fork(serverEntry, [], {
      env: {
        ...process.env,
        ...extraEnv,
        SERVICE_ROLE: role,
        ISOLATED_CHILD: "1"
      },
      stdio: "inherit"
    });
    const timeout = setTimeout(() => resolve({ child, readyMsg: null }), 5e3);
    child.on("message", (msg) => {
      if (msg && msg.type === "ready") {
        clearTimeout(timeout);
        resolve({ child, readyMsg: msg });
      }
    });
    child.on("error", () => {
      clearTimeout(timeout);
      resolve({ child, readyMsg: null });
    });
  });
}
async function mountFrontendMiddleware(app, server, enableViteHmr) {
  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: enableViteHmr ? { server } : false
      },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path4.resolve(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api") || req.path.startsWith("/internal")) {
        next();
        return;
      }
      res.sendFile(path4.join(distPath, "index.html"));
    });
  }
}
async function startExchangeApi() {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `api_${process.pid}_${crypto14.randomBytes(3).toString("hex")}`;
  const PORT = Number(process.env.PORT) || 3e3;
  const externalTradingEngineUrl = parseValidHttpUrl(process.env.TRADING_ENGINE_URL);
  const externalMarketDataUrl = parseValidHttpUrl(process.env.MARKET_DATA_WORKER_URL);
  const enableViteHmr = process.env.ENABLE_HMR === "true" && process.env.DISABLE_HMR !== "true";
  const sharedInternalSecret = getInternalServiceSecret();
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  const server = http.createServer(app);
  const { wss, broadcastWsTopic } = createWsGateway(server, enableViteHmr);
  if (externalTradingEngineUrl) {
    const monitor = new EventLoopMonitor(20);
    const engineRpc = new TradingEngineRpcClient(externalTradingEngineUrl, "exchange-api");
    const marketBridge2 = new MarketDataProxyBridge(
      externalMarketDataUrl || externalTradingEngineUrl,
      "exchange-api"
    );
    marketBridge2.onPriceUpdate((agg) => {
      broadcastWsTopic("mm:feeds", {
        price: agg,
        feedHealth: marketBridge2.getFeedHealth()
      });
      broadcastWsTopic(`price_feed:${agg.symbol}`, agg);
    });
    marketBridge2.onAggregatesCleared((evt) => {
      broadcastWsTopic("mm:feeds", {
        clearedSymbols: evt.symbols,
        provider: evt.provider,
        feedHealth: marketBridge2.getFeedHealth()
      });
    });
    marketBridge2.start();
    const stopEngineRelay = attachEngineStreamRelay(externalTradingEngineUrl, broadcastWsTopic);
    const pushHeartbeat = async (status = "HEALTHY") => {
      try {
        const t = monitor.sample();
        await engineRpc.sendHeartbeat({
          workerId,
          serviceRole: "exchange-api",
          pid: process.pid,
          status,
          cpuPct: t.cpuPct,
          eventLoopLagMs: t.eventLoopLagMeanMs,
          eventLoopLagP99Ms: t.eventLoopLagP99Ms,
          memoryRssMb: t.memoryRssMb,
          heapUsedMb: t.heapUsedMb,
          activeJobs: 0,
          concurrencyLimit: 1,
          startedAt
        });
      } catch {
      }
    };
    void pushHeartbeat("HEALTHY");
    const hbTimer2 = setInterval(() => void pushHeartbeat("HEALTHY"), 5e3);
    app.get("/api/health", async (_req, res) => {
      const t = monitor.sample();
      try {
        const engineRes = await fetch(`${externalTradingEngineUrl.replace(/\/+$/, "")}/health`);
        const engineHealth = await engineRes.json();
        res.json({
          ...engineHealth,
          gateway: {
            serviceRole: "exchange-api",
            workerId,
            pid: process.pid,
            cpuPct: t.cpuPct,
            eventLoopLagMs: t.eventLoopLagMeanMs,
            memoryRssMb: t.memoryRssMb
          }
        });
      } catch (err) {
        res.status(503).json({
          status: "DEGRADED",
          serviceRole: "exchange-api",
          error: `Trading engine unreachable: ${err.message}`,
          eventLoop: { lagMeanMs: t.eventLoopLagMeanMs, lagP99Ms: t.eventLoopLagP99Ms }
        });
      }
    });
    app.get("/api/metrics", async (_req, res) => {
      const t = monitor.sample();
      let upstream = "";
      try {
        const r = await fetch(`${externalTradingEngineUrl.replace(/\/+$/, "")}/metrics`);
        upstream = await r.text();
      } catch {
      }
      res.setHeader("Content-Type", "text/plain; version=0.0.4");
      res.send(
        `${upstream}# HELP api_gateway_eventloop_lag_ms Exchange API event loop mean delay in ms
# TYPE api_gateway_eventloop_lag_ms gauge
api_gateway_eventloop_lag_ms ${t.eventLoopLagMeanMs}
`
      );
    });
    app.get("/api/mm/feeds/live", (_req, res) => {
      res.json({
        success: true,
        isRunning: true,
        feedHealth: marketBridge2.getFeedHealth(),
        aggregatedPrices: marketBridge2.getAllAggregatedPrices()
      });
    });
    app.use("/api", async (req, res) => {
      try {
        const targetUrl = `${externalTradingEngineUrl.replace(/\/+$/, "")}${req.originalUrl}`;
        const forwardHeaders = {};
        if (req.headers.authorization) forwardHeaders.authorization = String(req.headers.authorization);
        if (req.headers.cookie) forwardHeaders.cookie = String(req.headers.cookie);
        if (req.headers["content-type"]) forwardHeaders["content-type"] = String(req.headers["content-type"]);
        if (req.headers["x-forwarded-proto"]) forwardHeaders["x-forwarded-proto"] = String(req.headers["x-forwarded-proto"]);
        if (req.ip) forwardHeaders["x-forwarded-for"] = req.ip;
        const hasBody = !["GET", "HEAD"].includes(req.method.toUpperCase());
        const upstreamRes = await fetch(targetUrl, {
          method: req.method,
          headers: forwardHeaders,
          body: hasBody && req.body !== void 0 ? JSON.stringify(req.body) : void 0
        });
        const setCookieHeader = upstreamRes.headers.get("set-cookie");
        if (setCookieHeader) {
          res.setHeader("set-cookie", setCookieHeader);
        }
        const contentType = upstreamRes.headers.get("content-type") || "application/json";
        res.setHeader("content-type", contentType);
        const bodyText = await upstreamRes.text();
        res.status(upstreamRes.status).send(bodyText);
      } catch (err) {
        res.status(502).json({ success: false, error: `Trading engine proxy error: ${err.message}` });
      }
    });
    await mountFrontendMiddleware(app, server, enableViteHmr);
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`[ExchangeAPI] Isolated API Edge running on http://0.0.0.0:${PORT} -> Engine(${externalTradingEngineUrl})`);
    });
    const shutdown = async () => {
      clearInterval(hbTimer2);
      stopEngineRelay();
      marketBridge2.stop();
      monitor.stop();
      await engineRpc.markWorkerStopped(workerId).catch(() => {
      });
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
        }
      }
      wss.close();
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    };
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGINT", () => void shutdown());
    return;
  }
  await dbManager.initialize();
  await runMigrations(dbManager);
  const authService = new AuthService(dbManager);
  const ledgerService = new LedgerService(dbManager);
  const kycService = new KycService(dbManager);
  const walletService = new WalletService(dbManager, ledgerService, kycService);
  const apiKeyService = new ApiKeyService(dbManager);
  const complianceService = new ComplianceService(dbManager);
  const metricsCollector = new MetricsCollector(dbManager, "exchange-api");
  const engineManager = EngineManager.getInstance(dbManager, ledgerService);
  await engineManager.initialize();
  await seedDefaultAccounts(dbManager, authService, ledgerService);
  const jobQueue = new BotJobQueueService(dbManager);
  const heartbeatService = new WorkerHeartbeatService(dbManager);
  const outboxService = new OutboxService(dbManager);
  engineManager.setBroadcastHandler(broadcastWsTopic);
  const spawnWorkers = process.env.SPAWN_ISOLATED_WORKERS !== "false";
  const childProcesses = [];
  let marketBridge;
  if (spawnWorkers) {
    const mdPort = process.env.MARKET_DATA_PORT ? String(process.env.MARKET_DATA_PORT) : "0";
    const localEngineUrl = `http://127.0.0.1:${PORT}`;
    const mdSpawn = await spawnIsolatedChildWorker("market-data-worker", {
      INTERNAL_SERVICE_SECRET: sharedInternalSecret,
      TRADING_ENGINE_URL: localEngineUrl,
      MARKET_DATA_PORT: mdPort
    });
    childProcesses.push(mdSpawn.child);
    const mdUrl = mdSpawn.readyMsg?.url || `http://127.0.0.1:${process.env.MARKET_DATA_PORT || 3002}`;
    marketBridge = new MarketDataProxyBridge(mdUrl, "exchange-api");
    marketBridge.onPriceUpdate((agg) => {
      broadcastWsTopic("mm:feeds", {
        price: agg,
        feedHealth: marketBridge.getFeedHealth()
      });
      broadcastWsTopic(`price_feed:${agg.symbol}`, agg);
    });
    marketBridge.onAggregatesCleared((evt) => {
      broadcastWsTopic("mm:feeds", {
        clearedSymbols: evt.symbols,
        provider: evt.provider,
        feedHealth: marketBridge.getFeedHealth()
      });
    });
    app.use(
      "/internal",
      createInternalRouter({
        dbMgr: dbManager,
        ledgerService,
        engineManager,
        jobQueue,
        heartbeatService,
        outboxService,
        marketDataProvider: marketBridge
      })
    );
  } else {
    app.use(
      "/internal",
      createInternalRouter({
        dbMgr: dbManager,
        ledgerService,
        engineManager,
        jobQueue,
        heartbeatService,
        outboxService
      })
    );
  }
  app.use(
    "/api",
    createApiRouter(
      dbManager,
      authService,
      ledgerService,
      engineManager,
      kycService,
      walletService,
      apiKeyService,
      complianceService,
      metricsCollector,
      {
        marketDataProvider: marketBridge,
        jobQueue,
        heartbeatService,
        outboxService
      }
    )
  );
  app.use("/api", (_req, res) => {
    res.status(404).json({ success: false, error: "API endpoint not found" });
  });
  await mountFrontendMiddleware(app, server, enableViteHmr);
  const pushApiHeartbeat = async () => {
    try {
      const t = metricsCollector.getTelemetrySnapshot();
      await heartbeatService.upsertHeartbeat({
        workerId,
        serviceRole: "exchange-api",
        status: "HEALTHY",
        cpuPct: t.cpuPct,
        eventLoopLagMs: t.eventLoopLagMeanMs,
        eventLoopLagP99Ms: t.eventLoopLagP99Ms,
        memoryRssMb: t.memoryRssMb,
        heapUsedMb: t.heapUsedMb,
        activeJobs: 0,
        concurrencyLimit: 1,
        startedAt
      });
    } catch {
    }
  };
  await pushApiHeartbeat();
  const hbTimer = setInterval(() => void pushApiHeartbeat(), 5e3);
  await new Promise((resolve) => {
    server.listen(PORT, "0.0.0.0", () => resolve());
  });
  console.log(`[SilentSmile Exchange] Exchange API running on http://0.0.0.0:${PORT} (workers isolated=${spawnWorkers})`);
  if (spawnWorkers && marketBridge) {
    marketBridge.start();
    const localEngineUrl = `http://127.0.0.1:${PORT}`;
    const mdWorkerUrl = marketBridge.getBaseUrl();
    const [botSpawn, maintSpawn] = await Promise.all([
      spawnIsolatedChildWorker("bot-worker", {
        INTERNAL_SERVICE_SECRET: sharedInternalSecret,
        TRADING_ENGINE_URL: localEngineUrl,
        MARKET_DATA_WORKER_URL: mdWorkerUrl,
        BOT_WORKER_PORT: "0"
      }),
      spawnIsolatedChildWorker("maintenance-worker", {
        INTERNAL_SERVICE_SECRET: sharedInternalSecret,
        TRADING_ENGINE_URL: localEngineUrl,
        MAINTENANCE_PORT: "0"
      })
    ]);
    childProcesses.push(botSpawn.child, maintSpawn.child);
  }
  const cleanupChildren = () => {
    clearInterval(hbTimer);
    marketBridge?.stop();
    for (const c of childProcesses) {
      if (!c.killed) {
        try {
          c.kill("SIGTERM");
        } catch {
        }
      }
    }
  };
  let shuttingDown = false;
  const gracefulShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 2500);
    forceTimer.unref();
    cleanupChildren();
    await heartbeatService.markStopped(workerId).catch(() => {
    });
    await dbManager.close().catch(() => {
    });
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
      }
    }
    wss.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    clearTimeout(forceTimer);
    process.exit(0);
  };
  process.on("exit", cleanupChildren);
  process.on("SIGTERM", () => void gracefulShutdown());
  process.on("SIGINT", () => void gracefulShutdown());
}

// src/server/processes/tradingEngine.ts
import "dotenv/config";
import express2 from "express";
import http2 from "node:http";
import crypto15 from "node:crypto";
import cookieParser2 from "cookie-parser";
import { WebSocketServer as WebSocketServer2, WebSocket as WebSocket4 } from "ws";
async function startTradingEngine(options) {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `engine_${process.pid}_${crypto15.randomBytes(3).toString("hex")}`;
  const PORT = options?.port ?? Number(process.env.TRADING_ENGINE_PORT ?? process.env.PORT ?? 3001);
  const marketDataUrl = parseValidHttpUrl(process.env.MARKET_DATA_WORKER_URL);
  const app = express2();
  app.set("trust proxy", 1);
  app.use(express2.json({ limit: "10mb" }));
  app.use(express2.urlencoded({ extended: true }));
  app.use(cookieParser2());
  await dbManager.initialize();
  await runMigrations(dbManager);
  const authService = new AuthService(dbManager);
  const ledgerService = new LedgerService(dbManager);
  const kycService = new KycService(dbManager);
  const walletService = new WalletService(dbManager, ledgerService, kycService);
  const apiKeyService = new ApiKeyService(dbManager);
  const complianceService = new ComplianceService(dbManager);
  const metricsCollector = new MetricsCollector(dbManager, "trading-engine");
  const engineManager = EngineManager.getInstance(dbManager, ledgerService);
  await engineManager.initialize();
  await seedDefaultAccounts(dbManager, authService, ledgerService);
  const jobQueue = new BotJobQueueService(dbManager);
  const heartbeatService = new WorkerHeartbeatService(dbManager);
  const outboxService = new OutboxService(dbManager);
  let marketBridge;
  if (marketDataUrl) {
    marketBridge = new MarketDataProxyBridge(marketDataUrl, "trading-engine");
    marketBridge.start();
  }
  const server = http2.createServer(app);
  const internalWss = new WebSocketServer2({ noServer: true });
  const internalClients = /* @__PURE__ */ new Set();
  server.on("upgrade", (request, socket, head) => {
    const reqUrl = request.url || "/";
    if (!reqUrl.startsWith("/internal/ws")) {
      socket.destroy();
      return;
    }
    const role = String(request.headers["x-internal-service-role"] || "");
    const timestamp = String(request.headers["x-internal-timestamp"] || "");
    const signature = String(request.headers["x-internal-signature"] || "");
    const ok = Boolean(role && timestamp && signature) && verifyInternalSignature({
      role,
      timestamp,
      method: "GET",
      urlPath: reqUrl,
      bodyStr: "",
      signature
    });
    if (!ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    internalWss.handleUpgrade(request, socket, head, (ws) => {
      internalClients.add(ws);
      ws.on("close", () => internalClients.delete(ws));
      ws.on("error", () => internalClients.delete(ws));
    });
  });
  engineManager.setBroadcastHandler((topic, data) => {
    if (internalClients.size === 0) return;
    const raw = JSON.stringify({ topic, data });
    for (const ws of internalClients) {
      if (ws.readyState === WebSocket4.OPEN) {
        try {
          ws.send(raw);
        } catch {
        }
      }
    }
  });
  app.get("/health", async (_req, res) => {
    try {
      res.json(await metricsCollector.getHealth());
    } catch (err) {
      res.status(500).json({ status: "DOWN", error: err.message });
    }
  });
  app.get("/metrics", async (_req, res) => {
    res.setHeader("Content-Type", "text/plain; version=0.0.4");
    res.send(await metricsCollector.getPrometheusMetrics());
  });
  app.use(
    "/internal",
    createInternalRouter({
      dbMgr: dbManager,
      ledgerService,
      engineManager,
      jobQueue,
      heartbeatService,
      outboxService,
      marketDataProvider: marketBridge
    })
  );
  app.use(
    "/api",
    createApiRouter(
      dbManager,
      authService,
      ledgerService,
      engineManager,
      kycService,
      walletService,
      apiKeyService,
      complianceService,
      metricsCollector,
      {
        marketDataProvider: marketBridge,
        jobQueue,
        heartbeatService,
        outboxService
      }
    )
  );
  const pushHeartbeat = async (status = "HEALTHY") => {
    try {
      const t = metricsCollector.getTelemetrySnapshot();
      await heartbeatService.upsertHeartbeat({
        workerId,
        serviceRole: "trading-engine",
        status,
        cpuPct: t.cpuPct,
        eventLoopLagMs: t.eventLoopLagMeanMs,
        eventLoopLagP99Ms: t.eventLoopLagP99Ms,
        memoryRssMb: t.memoryRssMb,
        heapUsedMb: t.heapUsedMb,
        activeJobs: 0,
        concurrencyLimit: 1,
        startedAt
      });
    } catch {
    }
  };
  await pushHeartbeat("HEALTHY");
  const heartbeatTimer = setInterval(() => void pushHeartbeat("HEALTHY"), 5e3);
  await new Promise((resolve) => {
    server.listen(PORT, "0.0.0.0", () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`[TradingEngine] Authoritative engine running on http://0.0.0.0:${actualPort}`);
  const stop = async () => {
    clearInterval(heartbeatTimer);
    await heartbeatService.markStopped(workerId).catch(() => {
    });
    marketBridge?.stop();
    for (const ws of internalClients) {
      try {
        ws.terminate();
      } catch {
      }
    }
    internalClients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    await dbManager.close().catch(() => {
    });
  };
  return { port: actualPort, stop };
}
var isDirectMain = process.argv[1] && process.argv[1].endsWith("tradingEngine.ts");
if (isDirectMain) {
  let handle = null;
  startTradingEngine().then((h) => {
    handle = h;
  }).catch((err) => {
    console.error("[TradingEngine] Fatal startup error:", err);
    process.exit(1);
  });
  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// src/server/processes/botWorker.ts
import "dotenv/config";
import express3 from "express";
import http3 from "node:http";
import crypto16 from "node:crypto";
function parseJsonSafe(val) {
  if (!val) return {};
  if (typeof val === "object") return val;
  try {
    return JSON.parse(val);
  } catch {
    return {};
  }
}
async function startBotWorker(options) {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `botw_${process.pid}_${crypto16.randomBytes(3).toString("hex")}`;
  const requestedPort = options?.port ?? Number(process.env.BOT_WORKER_PORT ?? process.env.PORT ?? 3003);
  const tradingEngineUrl = parseValidHttpUrl(options?.tradingEngineUrl || process.env.TRADING_ENGINE_URL) || "http://127.0.0.1:3000";
  const marketDataUrl = parseValidHttpUrl(options?.marketDataWorkerUrl || process.env.MARKET_DATA_WORKER_URL) || "http://127.0.0.1:3002";
  const concurrencyLimit = Math.max(1, options?.concurrencyLimit ?? Number(process.env.BOT_WORKER_CONCURRENCY || 4));
  const pollIntervalMs = Math.max(250, options?.pollIntervalMs ?? Number(process.env.BOT_POLL_INTERVAL_MS || 500));
  const leaseMs = Math.max(5e3, Number(process.env.BOT_JOB_LEASE_MS || 15e3));
  const monitor = new EventLoopMonitor(20);
  const engineRpc = new TradingEngineRpcClient(tradingEngineUrl, "bot-worker");
  const engineHttp = new InternalHttpClient(tradingEngineUrl, "bot-worker", 1e4);
  const marketBridge = new MarketDataProxyBridge(marketDataUrl, "bot-worker");
  marketBridge.start();
  let isDraining = false;
  const activeJobPromises = /* @__PURE__ */ new Set();
  const mmLastRunTimes = /* @__PURE__ */ new Map();
  const processMmBotJob = async (job) => {
    const ctx = await engineHttp.request("GET", `/internal/bot-ops/mm-bots/${encodeURIComponent(job.bot_id)}/context`);
    const row = ctx.bot;
    if (!row || row.status !== "RUNNING") return;
    const bot = {
      id: row.id,
      name: row.name,
      strategy: row.strategy,
      accountId: row.account_id,
      apiKeyId: row.api_key_id,
      targetMarketSymbol: row.target_market_symbol || row.target_pair,
      mapping: parseJsonSafe(row.mapping_config_json || row.mapping_config),
      depthConfig: parseJsonSafe(row.depth_config_json || row.depth_config),
      riskProfile: parseJsonSafe(row.risk_profile_json || row.risk_profile),
      status: row.status,
      dryRun: Boolean(row.dry_run),
      minRepriceIntervalMs: row.min_reprice_interval_ms ?? 2e3,
      minPriceChangeBps: row.min_price_change_bps ?? 10,
      targetSpreadBps: row.target_spread_bps ?? 20,
      activeOpenOrdersCount: row.active_open_orders_count ?? 0,
      totalBidExposure: row.total_bid_exposure ?? 0,
      totalAskExposure: row.total_ask_exposure ?? 0,
      currentBaseInventory: row.current_base_inventory ?? 0,
      currentQuoteInventory: row.current_quote_inventory ?? 0,
      realizedPnl: row.realized_pnl ?? 0,
      unrealizedPnl: row.unrealized_pnl ?? 0,
      dailyTurnover: row.daily_turnover ?? 0,
      version: row.version || 1,
      createdBy: row.created_by || "admin",
      createdAt: row.created_at || Date.now(),
      updatedAt: row.updated_at || Date.now()
    };
    if (bot.riskProfile?.killSwitchActive) {
      if (ctx.pairRow) {
        await engineRpc.cancelMmBotOrders(bot.id, bot.accountId, ctx.pairRow.id);
      }
      return;
    }
    const now = Date.now();
    const lastRun = mmLastRunTimes.get(bot.id) || 0;
    const minDelay = Math.max(0, bot.depthConfig?.delayMinMs ?? bot.minRepriceIntervalMs ?? 1500);
    const maxDelay = Math.max(minDelay, bot.depthConfig?.delayMaxMs ?? Math.max(minDelay, 4e3));
    const randomizedDelay = maxDelay > minDelay ? minDelay + Math.floor(Math.random() * (maxDelay - minDelay)) : minDelay;
    if (lastRun > 0 && now - lastRun < randomizedDelay) {
      return;
    }
    mmLastRunTimes.set(bot.id, now);
    const refSymbol = bot.mapping?.referenceMarketSymbol || "BTCUSDT";
    const refProvider = bot.mapping?.referenceProvider || "aggregated";
    const refAgg = marketBridge.getAggregatedPrice(refSymbol);
    const refCurrent = resolveReferencePriceFromAggregate(refAgg, refProvider);
    if (!refAgg || refCurrent <= 0) {
      await engineHttp.request("POST", `/internal/bot-ops/mm-bots/${encodeURIComponent(bot.id)}/error`, {
        errorMessage: `Waiting for live ${refProvider} WS feed (${refSymbol})`
      });
      return;
    }
    const pairRow = ctx.pairRow;
    if (!pairRow || !pairRow.is_active) {
      await engineHttp.request("POST", `/internal/bot-ops/mm-bots/${encodeURIComponent(bot.id)}/error`, {
        errorMessage: `Market pair ${bot.targetMarketSymbol} inactive or missing`
      });
      return;
    }
    const fxRate = marketBridge.getFxRate();
    const basePrec = pairRow.base_precision !== void 0 && pairRow.base_precision !== null ? Number(pairRow.base_precision) : 8;
    const quotePrec = pairRow.quote_precision !== void 0 && pairRow.quote_precision !== null ? Number(pairRow.quote_precision) : 0;
    let remainingBaseBalance = (ctx.baseBalance?.available || 0) / Math.pow(10, basePrec);
    let remainingQuoteBalance = (ctx.quoteBalance?.available || 0) / Math.pow(10, quotePrec);
    const maxInventoryBase = bot.riskProfile?.maxInventoryBase ?? 1e3;
    const ladder = buildQuantBotLadder({
      bot,
      refCurrent,
      fxRateIdr: fxRate.usdtIdrRate || 16250,
      pairLastPrice: pairRow.last_price || 1e9,
      amountDecimals: basePrec,
      priceDecimals: quotePrec,
      deterministic: false
    });
    const bidOrders = [];
    const askOrders = [];
    let warning = ladder.warning || null;
    if (!bot.dryRun) {
      for (const bidLevel of ladder.bidLevels) {
        if (remainingBaseBalance >= maxInventoryBase) break;
        const orderValue = bidLevel.price * bidLevel.quantity;
        if (orderValue > remainingQuoteBalance) {
          warning = `Insufficient ${pairRow.quote_asset} balance for Bid L${bidLevel.level}`;
          break;
        }
        const atomicAmount = Math.round(bidLevel.quantity * Math.pow(10, basePrec));
        if (atomicAmount < (pairRow.min_order_size || 1)) continue;
        bidOrders.push({
          priceAtomic: Math.round(bidLevel.price * Math.pow(10, quotePrec)),
          amountAtomic: atomicAmount,
          notionalHuman: orderValue
        });
        remainingQuoteBalance -= orderValue;
      }
      for (const askLevel of ladder.askLevels) {
        if (askLevel.quantity > remainingBaseBalance) {
          warning = `Insufficient ${pairRow.base_asset} balance for Ask L${askLevel.level}`;
          break;
        }
        const atomicAmount = Math.round(askLevel.quantity * Math.pow(10, basePrec));
        if (atomicAmount < (pairRow.min_order_size || 1)) continue;
        askOrders.push({
          priceAtomic: Math.round(askLevel.price * Math.pow(10, quotePrec)),
          amountAtomic: atomicAmount,
          notionalHuman: askLevel.price * askLevel.quantity
        });
        remainingBaseBalance -= askLevel.quantity;
      }
    }
    await engineHttp.request("POST", `/internal/bot-ops/mm-bots/${encodeURIComponent(bot.id)}/commit`, {
      pairId: pairRow.id,
      accountId: bot.accountId,
      antiStackingActive: bot.riskProfile?.antiStackingActive ?? true,
      dryRun: bot.dryRun,
      bidOrders,
      askOrders,
      warning,
      remainingBaseBalance,
      remainingQuoteBalance
    });
  };
  const processJob = async (job) => {
    try {
      const ok = await engineRpc.markJobRunning(job.id, workerId, leaseMs);
      if (!ok) return;
      if (job.bot_type === "MM_BOT_TICK") {
        await processMmBotJob(job);
      } else if (job.bot_type === "VOLUME_BOT_TICK") {
        await engineRpc.executeRemoteVolumeBotTick(
          job.bot_id,
          marketBridge.getAllAggregatedPrices(),
          marketBridge.getFxRate()
        );
      }
      await engineRpc.completeJob(job.id, workerId);
    } catch (err) {
      await engineRpc.failJob(job.id, workerId, err?.message || "Bot job failed", 1e3).catch(() => {
      });
    }
  };
  const enqueueScheduledBotTicks = async () => {
    if (isDraining) return;
    try {
      const snapshot = await engineRpc.listRunningBotsSnapshot();
      const now = Date.now();
      const tickBucket = Math.floor(now / 1e3);
      for (const mmBot of snapshot.mmBots || []) {
        if (mmBot.status === "RUNNING" || (mmBot.active_open_orders_count || 0) > 0) {
          await engineRpc.enqueueJob({
            botId: mmBot.id,
            botType: "MM_BOT_TICK",
            userId: mmBot.account_id || "usr_mm_01",
            idempotencyKey: `mm_tick_${mmBot.id}_${tickBucket}`,
            priority: 50,
            maxRetries: 2
          }).catch(() => {
          });
        }
      }
      for (const vBot of snapshot.volumeBots || []) {
        const checkpoint = parseJsonSafe(vBot.checkpoint_json);
        if ((checkpoint.nextScheduledAt || 0) > now || (checkpoint.cooldownUntil || 0) > now) {
          continue;
        }
        await engineRpc.enqueueJob({
          botId: vBot.id,
          botType: "VOLUME_BOT_TICK",
          userId: vBot.account_id,
          environment: vBot.environment,
          idempotencyKey: `vbot_tick_${vBot.id}_${tickBucket}`,
          priority: 40,
          maxRetries: 3
        }).catch(() => {
        });
      }
    } catch {
    }
  };
  const pollAndExecute = async () => {
    if (isDraining) return;
    const availableSlots = concurrencyLimit - activeJobPromises.size;
    if (availableSlots <= 0) return;
    try {
      const jobs = await engineRpc.claimJobs(workerId, availableSlots, leaseMs, ["MM_BOT_TICK", "VOLUME_BOT_TICK"]);
      for (const job of jobs) {
        if (isDraining) {
          await engineRpc.releaseWorkerJobs(workerId).catch(() => {
          });
          break;
        }
        const p = processJob(job).finally(() => {
          activeJobPromises.delete(p);
        });
        activeJobPromises.add(p);
      }
    } catch {
    }
  };
  const schedulerInterval = setInterval(() => {
    void enqueueScheduledBotTicks();
  }, 1e3);
  const consumerInterval = setInterval(() => {
    void pollAndExecute();
  }, pollIntervalMs);
  const pushHeartbeat = async (status = "HEALTHY") => {
    try {
      const t = monitor.sample();
      await engineRpc.sendHeartbeat({
        workerId,
        serviceRole: "bot-worker",
        pid: process.pid,
        status,
        cpuPct: t.cpuPct,
        eventLoopLagMs: t.eventLoopLagMeanMs,
        eventLoopLagP99Ms: t.eventLoopLagP99Ms,
        memoryRssMb: t.memoryRssMb,
        heapUsedMb: t.heapUsedMb,
        activeJobs: activeJobPromises.size,
        concurrencyLimit,
        startedAt
      });
    } catch {
    }
  };
  void pushHeartbeat("HEALTHY");
  const heartbeatInterval = setInterval(() => {
    void pushHeartbeat(isDraining ? "DRAINING" : "HEALTHY");
  }, 5e3);
  const app = express3();
  app.get("/health", (_req, res) => {
    const t = monitor.sample();
    res.json({
      status: isDraining ? "DRAINING" : "UP",
      serviceRole: "bot-worker",
      workerId,
      pid: process.pid,
      activeJobs: activeJobPromises.size,
      concurrencyLimit,
      cpuPct: t.cpuPct,
      eventLoopLagMs: t.eventLoopLagMeanMs,
      memoryRssMb: t.memoryRssMb
    });
  });
  const server = http3.createServer(app);
  await new Promise((resolve) => {
    server.listen(requestedPort, "0.0.0.0", () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  console.log(
    `[BotWorker] Isolated bot-worker (${workerId}) running with concurrency=${concurrencyLimit}, health on :${actualPort}`
  );
  if (typeof process.send === "function") {
    process.send({ type: "ready", role: "bot-worker", workerId, port: actualPort });
  }
  const stop = async () => {
    isDraining = true;
    clearInterval(schedulerInterval);
    clearInterval(consumerInterval);
    clearInterval(heartbeatInterval);
    await pushHeartbeat("DRAINING");
    if (activeJobPromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(activeJobPromises)),
        new Promise((resolve) => setTimeout(resolve, 1e4))
      ]);
    }
    await engineRpc.releaseWorkerJobs(workerId).catch(() => {
    });
    await engineRpc.markWorkerStopped(workerId).catch(() => {
    });
    marketBridge.stop();
    monitor.stop();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  return { workerId, port: actualPort, stop };
}
var isDirectMain2 = process.argv[1] && process.argv[1].endsWith("botWorker.ts");
if (isDirectMain2) {
  let handle = null;
  startBotWorker().then((h) => {
    handle = h;
  }).catch((err) => {
    console.error("[BotWorker] Fatal startup error:", err);
    process.exit(1);
  });
  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// src/server/processes/marketDataWorker.ts
import "dotenv/config";
import express4 from "express";
import http4 from "node:http";
import crypto17 from "node:crypto";
import { WebSocketServer as WebSocketServer3, WebSocket as WebSocket5 } from "ws";
async function startMarketDataWorker(options) {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `mdw_${process.pid}_${crypto17.randomBytes(3).toString("hex")}`;
  const requestedPort = options?.port ?? Number(process.env.MARKET_DATA_PORT ?? process.env.PORT ?? 3002);
  const tradingEngineUrl = parseValidHttpUrl(options?.tradingEngineUrl || process.env.TRADING_ENGINE_URL);
  const monitor = new EventLoopMonitor(20);
  const binanceHandler = new BinanceWsHandler();
  const bybitHandler = new BybitWsHandler();
  const priceAggregator = new PriceAggregatorWorker(binanceHandler, bybitHandler);
  priceAggregator.start();
  const app = express4();
  app.use(express4.json({ limit: "1mb" }));
  app.get("/health", (_req, res) => {
    const t = monitor.sample();
    res.json({
      status: "UP",
      serviceRole: "market-data-worker",
      workerId,
      pid: process.pid,
      cpuPct: t.cpuPct,
      eventLoopLagMs: t.eventLoopLagMeanMs,
      memoryRssMb: t.memoryRssMb,
      feedHealth: priceAggregator.getFeedHealth()
    });
  });
  const internalRouter = express4.Router();
  internalRouter.use(requireInternalAuth);
  internalRouter.get("/snapshot", (_req, res) => {
    res.json({
      success: true,
      feedHealth: priceAggregator.getFeedHealth(),
      aggregatedPrices: priceAggregator.getAllAggregatedPrices(),
      fxRate: priceAggregator.getFxRate()
    });
  });
  internalRouter.get("/price/:symbol", (req, res) => {
    const sym = decodeURIComponent(req.params.symbol);
    const price = priceAggregator.getAggregatedPrice(sym);
    res.json({ success: true, price: price || null });
  });
  internalRouter.post("/fx-rate/refresh", async (req, res) => {
    try {
      const fxRate = await priceAggregator.refreshUsdtFromCoinGecko(Boolean(req.body?.force));
      res.json({ success: true, fxRate });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
  internalRouter.post("/fx-rate", (req, res) => {
    const { rate, source, updatedBy } = req.body || {};
    priceAggregator.setFxRate(Number(rate), source || "MANUAL_ADMIN", updatedBy || "admin");
    res.json({ success: true, fxRate: priceAggregator.getFxRate() });
  });
  app.use("/internal/feeds", internalRouter);
  const server = http4.createServer(app);
  const wss = new WebSocketServer3({ noServer: true });
  const clients = /* @__PURE__ */ new Set();
  server.on("upgrade", (request, socket, head) => {
    const reqUrl = request.url || "/";
    if (!reqUrl.startsWith("/internal/feeds/ws")) {
      socket.destroy();
      return;
    }
    const role = String(request.headers["x-internal-service-role"] || "");
    const timestamp = String(request.headers["x-internal-timestamp"] || "");
    const signature = String(request.headers["x-internal-signature"] || "");
    const ok = Boolean(role && timestamp && signature) && verifyInternalSignature({
      role,
      timestamp,
      method: "GET",
      urlPath: reqUrl,
      bodyStr: "",
      signature
    });
    if (!ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
      ws.on("error", () => clients.delete(ws));
    });
  });
  const broadcastInternal = (payload) => {
    if (clients.size === 0) return;
    const raw = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === WebSocket5.OPEN) {
        try {
          ws.send(raw);
        } catch {
        }
      }
    }
  };
  priceAggregator.onPriceUpdate((agg) => {
    broadcastInternal({
      type: "price_update",
      price: agg,
      feedHealth: priceAggregator.getFeedHealth()
    });
  });
  priceAggregator.onAggregatesCleared((evt) => {
    broadcastInternal({
      type: "aggregates_cleared",
      clearedSymbols: evt.symbols,
      provider: evt.provider,
      feedHealth: priceAggregator.getFeedHealth()
    });
  });
  const engineHttp = tradingEngineUrl ? new InternalHttpClient(tradingEngineUrl, "market-data-worker", 3e3) : null;
  let heartbeatTimer = null;
  if (engineHttp) {
    const pushHeartbeat = async (status = "HEALTHY") => {
      try {
        const t = monitor.sample();
        await engineHttp.request("POST", "/internal/workers/heartbeat", {
          workerId,
          serviceRole: "market-data-worker",
          pid: process.pid,
          status,
          cpuPct: t.cpuPct,
          eventLoopLagMs: t.eventLoopLagMeanMs,
          eventLoopLagP99Ms: t.eventLoopLagP99Ms,
          memoryRssMb: t.memoryRssMb,
          heapUsedMb: t.heapUsedMb,
          activeJobs: priceAggregator.getAllAggregatedPrices().length,
          concurrencyLimit: 1,
          startedAt,
          meta: { feedHealth: priceAggregator.getFeedHealth() }
        });
      } catch {
      }
    };
    void pushHeartbeat("HEALTHY");
    heartbeatTimer = setInterval(() => void pushHeartbeat("HEALTHY"), 5e3);
  }
  await new Promise((resolve) => {
    server.listen(requestedPort, "0.0.0.0", () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const url = `http://127.0.0.1:${actualPort}`;
  console.log(`[MarketDataWorker] Isolated worker (${workerId}) listening on ${url}`);
  if (typeof process.send === "function") {
    process.send({ type: "ready", role: "market-data-worker", port: actualPort, url });
  }
  const stop = async () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    priceAggregator.stop();
    monitor.stop();
    if (engineHttp) {
      try {
        await engineHttp.request("POST", "/internal/workers/stopped", { workerId });
      } catch {
      }
    }
    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {
      }
    }
    clients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  return { port: actualPort, url, stop };
}
var isDirectMain3 = process.argv[1] && process.argv[1].endsWith("marketDataWorker.ts");
if (isDirectMain3) {
  let handle = null;
  startMarketDataWorker().then((h) => {
    handle = h;
  }).catch((err) => {
    console.error("[MarketDataWorker] Fatal startup error:", err);
    process.exit(1);
  });
  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// src/server/processes/maintenanceWorker.ts
import "dotenv/config";
import express5 from "express";
import http5 from "node:http";
import crypto18 from "node:crypto";
async function startMaintenanceWorker(options) {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `maint_${process.pid}_${crypto18.randomBytes(3).toString("hex")}`;
  const requestedPort = options?.port ?? Number(process.env.MAINTENANCE_PORT ?? process.env.PORT ?? 3004);
  const tradingEngineUrl = parseValidHttpUrl(options?.tradingEngineUrl || process.env.TRADING_ENGINE_URL) || "http://127.0.0.1:3000";
  const intervalMs = Math.max(1e3, options?.intervalMs ?? Number(process.env.MAINTENANCE_INTERVAL_MS || 5e3));
  const monitor = new EventLoopMonitor(20);
  const engineRpc = new TradingEngineRpcClient(tradingEngineUrl, "maintenance-worker");
  let isDraining = false;
  let lastReport = null;
  const runCycle = async () => {
    if (isDraining) return;
    try {
      lastReport = await engineRpc.runMaintenanceCycle();
    } catch {
    }
  };
  const pushHeartbeat = async (status = "HEALTHY") => {
    try {
      const t = monitor.sample();
      await engineRpc.sendHeartbeat({
        workerId,
        serviceRole: "maintenance-worker",
        pid: process.pid,
        status,
        cpuPct: t.cpuPct,
        eventLoopLagMs: t.eventLoopLagMeanMs,
        eventLoopLagP99Ms: t.eventLoopLagP99Ms,
        memoryRssMb: t.memoryRssMb,
        heapUsedMb: t.heapUsedMb,
        activeJobs: 0,
        concurrencyLimit: 1,
        startedAt,
        meta: { lastReport }
      });
    } catch {
    }
  };
  const cycleTimer = setInterval(() => void runCycle(), intervalMs);
  const heartbeatTimer = setInterval(() => void pushHeartbeat(isDraining ? "DRAINING" : "HEALTHY"), 5e3);
  void runCycle();
  void pushHeartbeat("HEALTHY");
  const app = express5();
  app.get("/health", (_req, res) => {
    const t = monitor.sample();
    res.json({
      status: isDraining ? "DRAINING" : "UP",
      serviceRole: "maintenance-worker",
      workerId,
      pid: process.pid,
      cpuPct: t.cpuPct,
      eventLoopLagMs: t.eventLoopLagMeanMs,
      memoryRssMb: t.memoryRssMb,
      lastReport
    });
  });
  const server = http5.createServer(app);
  await new Promise((resolve) => {
    server.listen(requestedPort, "0.0.0.0", () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  console.log(`[MaintenanceWorker] Isolated maintenance-worker (${workerId}) running on :${actualPort}`);
  if (typeof process.send === "function") {
    process.send({ type: "ready", role: "maintenance-worker", workerId, port: actualPort });
  }
  const stop = async () => {
    isDraining = true;
    clearInterval(cycleTimer);
    clearInterval(heartbeatTimer);
    await engineRpc.markWorkerStopped(workerId).catch(() => {
    });
    monitor.stop();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  return { workerId, port: actualPort, stop };
}
var isDirectMain4 = process.argv[1] && process.argv[1].endsWith("maintenanceWorker.ts");
if (isDirectMain4) {
  let handle = null;
  startMaintenanceWorker().then((h) => {
    handle = h;
  }).catch((err) => {
    console.error("[MaintenanceWorker] Fatal startup error:", err);
    process.exit(1);
  });
  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// src/server/app.ts
async function bootstrap() {
  const role = (process.env.SERVICE_ROLE || "exchange-api").trim();
  if (role === "trading-engine") {
    const handle = await startTradingEngine();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGINT", () => void shutdown());
    return;
  }
  if (role === "bot-worker") {
    const handle = await startBotWorker();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGINT", () => void shutdown());
    return;
  }
  if (role === "market-data-worker") {
    const handle = await startMarketDataWorker();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGINT", () => void shutdown());
    return;
  }
  if (role === "maintenance-worker") {
    const handle = await startMaintenanceWorker();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGINT", () => void shutdown());
    return;
  }
  await startExchangeApi();
}
bootstrap().catch((err) => {
  console.error("Fatal bootstrap error:", err);
  process.exit(1);
});
export {
  bootstrap
};
