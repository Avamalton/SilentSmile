import { DatabaseManager } from '../db/database';
import { EventLoopMonitor } from '../isolation/eventLoopMonitor';
import { BotJobQueueService } from '../isolation/botJobQueueService';
import { WorkerHeartbeatService } from '../isolation/workerHeartbeatService';
import { OutboxService } from '../isolation/outboxService';
import { ServiceRole } from '../db/types';

export class MetricsCollector {
  private static startTime: number = Date.now();
  private dbMgr: DatabaseManager;
  private eventLoopMonitor: EventLoopMonitor;
  private jobQueue: BotJobQueueService;
  private heartbeatService: WorkerHeartbeatService;
  private outboxService: OutboxService;
  private serviceRole: ServiceRole;

  constructor(dbMgr: DatabaseManager, serviceRole: ServiceRole = (process.env.SERVICE_ROLE as ServiceRole) || 'exchange-api') {
    this.dbMgr = dbMgr;
    this.serviceRole = serviceRole;
    this.eventLoopMonitor = new EventLoopMonitor(20);
    this.jobQueue = new BotJobQueueService(dbMgr);
    this.heartbeatService = new WorkerHeartbeatService(dbMgr);
    this.outboxService = new OutboxService(dbMgr);
  }

  public getTelemetrySnapshot() {
    return this.eventLoopMonitor.sample();
  }

  public async getHealth(): Promise<Record<string, any>> {
    const telemetry = this.eventLoopMonitor.sample();
    let dbStatus = 'healthy';
    let pgSnapshot: Awaited<ReturnType<DatabaseManager['getPgMonitoringSnapshot']>> | null = null;
    try {
      await this.dbMgr.queryOne('SELECT 1');
      pgSnapshot = await this.dbMgr.getPgMonitoringSnapshot();
    } catch {
      dbStatus = 'unhealthy';
    }

    let workersSummary: Record<string, any> = {};
    let queueStats: Record<string, any> = {};
    let outboxStats: Record<string, any> = {};
    try {
      const [heartbeats, qStats, oStats] = await Promise.all([
        this.heartbeatService.listHeartbeats(),
        this.jobQueue.getQueueStats(),
        this.outboxService.getStats(),
      ]);
      const activeWorkers = heartbeats.filter((w) => w.status !== 'STOPPED' && !w.isStale).length;
      const staleWorkers = heartbeats.filter((w) => w.isStale).length;
      workersSummary = {
        totalRegistered: heartbeats.length,
        activeWorkers,
        staleWorkers,
        roles: heartbeats.map((w) => ({
          workerId: w.worker_id,
          role: w.service_role,
          status: w.isStale ? 'STALE' : w.status,
          pid: w.pid,
          cpuPct: w.cpu_pct,
          eventLoopLagMs: w.event_loop_lag_ms,
          memoryRssMb: w.memory_rss_mb,
          activeJobs: w.active_jobs,
          concurrencyLimit: w.concurrency_limit,
          ageMs: w.ageMs,
        })),
      };
      queueStats = qStats;
      outboxStats = oStats;
    } catch {
      // Tables may not be migrated yet in early boot
    }

    const poolStats = pgSnapshot?.poolStats || this.dbMgr.getPoolStats();
    const slowQueries = pgSnapshot?.slowQueries || this.dbMgr.getRecentSlowQueries();

    return {
      status: dbStatus === 'healthy' ? 'UP' : 'DOWN',
      serviceRole: this.serviceRole,
      pid: process.pid,
      uptimeSeconds: Math.floor((Date.now() - MetricsCollector.startTime) / 1000),
      timestamp: new Date().toISOString(),
      database: dbStatus,
      postgresql: {
        driver: poolStats.driver,
        environment: poolStats.environment,
        databaseName: poolStats.databaseName,
        version: pgSnapshot?.pgVersion || 'PostgreSQL 16',
        activeConnections: pgSnapshot?.activeConnections ?? 1,
        waitingLocks: pgSnapshot?.waitingLocks ?? 0,
        criticalPool: poolStats.criticalPool,
        workerPool: poolStats.workerPool,
        metrics: poolStats.metrics,
        recentSlowQueriesCount: slowQueries.length,
        recentSlowQueries: slowQueries.slice(-5),
        tableHealth: (pgSnapshot?.tableHealth || []).slice(0, 10),
      },
      cpuPct: telemetry.cpuPct,
      eventLoop: {
        lagMeanMs: telemetry.eventLoopLagMeanMs,
        lagP99Ms: telemetry.eventLoopLagP99Ms,
        lagMaxMs: telemetry.eventLoopLagMaxMs,
      },
      memory: {
        rssMb: telemetry.memoryRssMb,
        heapUsedMb: telemetry.heapUsedMb,
        heapTotalMb: telemetry.heapTotalMb,
      },
      botQueue: queueStats,
      outbox: outboxStats,
      workers: workersSummary,
    };
  }

  /**
   * Generates Prometheus exposition format (text/plain) metrics
   */
  public async getPrometheusMetrics(): Promise<string> {
    const lines: string[] = [];
    const uptime = Math.floor((Date.now() - MetricsCollector.startTime) / 1000);
    const telemetry = this.eventLoopMonitor.sample();

    lines.push('# HELP process_uptime_seconds The process uptime in seconds.');
    lines.push('# TYPE process_uptime_seconds gauge');
    lines.push(`process_uptime_seconds ${uptime}`);

    lines.push('# HELP nodejs_eventloop_lag_mean_ms Mean Node.js event loop delay in milliseconds.');
    lines.push('# TYPE nodejs_eventloop_lag_mean_ms gauge');
    lines.push(`nodejs_eventloop_lag_mean_ms ${telemetry.eventLoopLagMeanMs}`);

    lines.push('# HELP nodejs_eventloop_lag_p99_ms 99th percentile Node.js event loop delay in milliseconds.');
    lines.push('# TYPE nodejs_eventloop_lag_p99_ms gauge');
    lines.push(`nodejs_eventloop_lag_p99_ms ${telemetry.eventLoopLagP99Ms}`);

    lines.push('# HELP process_cpu_usage_pct Approximate CPU usage percentage for this process.');
    lines.push('# TYPE process_cpu_usage_pct gauge');
    lines.push(`process_cpu_usage_pct ${telemetry.cpuPct}`);

    lines.push('# HELP process_memory_rss_mb Resident set size memory in MB.');
    lines.push('# TYPE process_memory_rss_mb gauge');
    lines.push(`process_memory_rss_mb ${telemetry.memoryRssMb}`);

    const now = Date.now();
    const [ordersCount, tradesCount, openOrdersCount, ledgerCount, sessionsCount] = await Promise.all([
      this.dbMgr.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM orders').catch(() => null),
      this.dbMgr.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM trades').catch(() => null),
      this.dbMgr
        .queryOne<{ count: number }>(`SELECT COUNT(*) as count FROM orders WHERE status IN ('NEW', 'PARTIALLY_FILLED')`)
        .catch(() => null),
      this.dbMgr.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM ledger_transactions').catch(() => null),
      this.dbMgr
        .queryOne<{ count: number }>(`SELECT COUNT(*) as count FROM user_sessions WHERE is_revoked = 0 AND expires_at > ?`, [now])
        .catch(() => null),
    ]);

    lines.push('# HELP exchange_orders_total Total number of orders placed.');
    lines.push('# TYPE exchange_orders_total counter');
    lines.push(`exchange_orders_total ${Number(ordersCount?.count || 0)}`);

    lines.push('# HELP exchange_trades_total Total number of executed trades.');
    lines.push('# TYPE exchange_trades_total counter');
    lines.push(`exchange_trades_total ${Number(tradesCount?.count || 0)}`);

    lines.push('# HELP exchange_open_orders Total currently active open orders in matching book.');
    lines.push('# TYPE exchange_open_orders gauge');
    lines.push(`exchange_open_orders ${Number(openOrdersCount?.count || 0)}`);

    lines.push('# HELP exchange_ledger_transactions_total Total immutable ledger double-entry transactions.');
    lines.push('# TYPE exchange_ledger_transactions_total counter');
    lines.push(`exchange_ledger_transactions_total ${Number(ledgerCount?.count || 0)}`);

    lines.push('# HELP exchange_active_sessions Currently active user sessions.');
    lines.push('# TYPE exchange_active_sessions gauge');
    lines.push(`exchange_active_sessions ${Number(sessionsCount?.count || 0)}`);

    // Phase 2 PostgreSQL Pool, Lock & Transaction Metrics
    try {
      const pgSnap = await this.dbMgr.getPgMonitoringSnapshot();
      const ps = pgSnap.poolStats;
      lines.push('# HELP pg_pool_active Active checked-out PostgreSQL connections by lane.');
      lines.push('# TYPE pg_pool_active gauge');
      lines.push(`pg_pool_active{lane="critical"} ${ps.criticalPool.active}`);
      lines.push(`pg_pool_active{lane="worker"} ${ps.workerPool.active}`);

      lines.push('# HELP pg_pool_waiting Waiting callers in PostgreSQL pool queue by lane.');
      lines.push('# TYPE pg_pool_waiting gauge');
      lines.push(`pg_pool_waiting{lane="critical"} ${ps.criticalPool.waiting}`);
      lines.push(`pg_pool_waiting{lane="worker"} ${ps.workerPool.waiting}`);

      lines.push('# HELP pg_slow_queries_total Queries exceeding slow threshold.');
      lines.push('# TYPE pg_slow_queries_total counter');
      lines.push(`pg_slow_queries_total ${ps.metrics.slowQueriesCount}`);

      lines.push('# HELP pg_deadlock_retries_total Total PostgreSQL deadlock retries (SQLSTATE 40P01).');
      lines.push('# TYPE pg_deadlock_retries_total counter');
      lines.push(`pg_deadlock_retries_total ${ps.metrics.deadlockRetriesCount}`);

      lines.push('# HELP pg_serialization_retries_total Total PostgreSQL serialization retries (SQLSTATE 40001).');
      lines.push('# TYPE pg_serialization_retries_total counter');
      lines.push(`pg_serialization_retries_total ${ps.metrics.serializationRetriesCount}`);

      lines.push('# HELP pg_tx_committed_total Committed PostgreSQL transactions.');
      lines.push('# TYPE pg_tx_committed_total counter');
      lines.push(`pg_tx_committed_total ${ps.metrics.txCommittedCount}`);

      lines.push('# HELP pg_tx_rolled_back_total Rolled-back PostgreSQL transactions.');
      lines.push('# TYPE pg_tx_rolled_back_total counter');
      lines.push(`pg_tx_rolled_back_total ${ps.metrics.txRolledBackCount}`);

      lines.push('# HELP pg_stat_activity_active Active connections in pg_stat_activity.');
      lines.push('# TYPE pg_stat_activity_active gauge');
      lines.push(`pg_stat_activity_active ${pgSnap.activeConnections}`);

      lines.push('# HELP pg_stat_activity_waiting_locks Connections waiting on locks in pg_stat_activity.');
      lines.push('# TYPE pg_stat_activity_waiting_locks gauge');
      lines.push(`pg_stat_activity_waiting_locks ${pgSnap.waitingLocks}`);
    } catch {}

    // Phase 1 Bot Queue & Worker Telemetry
    try {
      const q = await this.jobQueue.getQueueStats(now);
      lines.push('# HELP bot_queue_active_depth Number of PENDING + CLAIMED + RUNNING bot jobs.');
      lines.push('# TYPE bot_queue_active_depth gauge');
      lines.push(`bot_queue_active_depth ${q.activeDepth}`);

      lines.push('# HELP bot_queue_dead_letter_total Total bot jobs moved to DEAD_LETTER.');
      lines.push('# TYPE bot_queue_dead_letter_total gauge');
      lines.push(`bot_queue_dead_letter_total ${q.deadLetter}`);

      lines.push('# HELP bot_queue_utilization_pct Percentage of max bot queue capacity currently in use.');
      lines.push('# TYPE bot_queue_utilization_pct gauge');
      lines.push(`bot_queue_utilization_pct ${q.utilizationPct}`);

      const workers = await this.heartbeatService.listHeartbeats(now);
      const activeWorkers = workers.filter((w) => w.status !== 'STOPPED' && !w.isStale).length;
      const staleWorkers = workers.filter((w) => w.isStale).length;

      lines.push('# HELP worker_heartbeats_active Number of healthy active worker processes.');
      lines.push('# TYPE worker_heartbeats_active gauge');
      lines.push(`worker_heartbeats_active ${activeWorkers}`);

      lines.push('# HELP worker_heartbeats_stale Number of worker processes with stale heartbeats.');
      lines.push('# TYPE worker_heartbeats_stale gauge');
      lines.push(`worker_heartbeats_stale ${staleWorkers}`);

      for (const w of workers) {
        const safeRole = w.service_role.replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeId = w.worker_id.replace(/[^a-zA-Z0-9_-]/g, '_');
        lines.push(`worker_event_loop_lag_ms{role="${safeRole}",worker="${safeId}"} ${w.event_loop_lag_ms}`);
        lines.push(`worker_cpu_usage_pct{role="${safeRole}",worker="${safeId}"} ${w.cpu_pct}`);
      }
    } catch {}

    return lines.join('\n') + '\n';
  }
}
