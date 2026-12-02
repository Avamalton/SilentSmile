import os from 'node:os';
import { DatabaseManager } from '../db/database';
import { ServiceRole, WorkerHeartbeatRow } from '../db/types';

export interface HeartbeatInput {
  workerId: string;
  serviceRole: ServiceRole;
  pid?: number;
  hostname?: string;
  status: WorkerHeartbeatRow['status'];
  cpuPct: number;
  eventLoopLagMs: number;
  eventLoopLagP99Ms: number;
  memoryRssMb: number;
  heapUsedMb: number;
  activeJobs: number;
  concurrencyLimit: number;
  startedAt: number;
  meta?: Record<string, any>;
  nowMs?: number;
}

export interface WorkerHeartbeatView extends WorkerHeartbeatRow {
  isStale: boolean;
  ageMs: number;
  meta: Record<string, any>;
}

/**
 * Tracks isolated process liveness, CPU usage, memory consumption,
 * event-loop lag, and active job saturation using the isolated worker pool lane.
 */
export class WorkerHeartbeatService {
  private dbMgr: DatabaseManager;
  private staleThresholdMs: number;

  constructor(dbMgr: DatabaseManager, staleThresholdMs: number = 15_000) {
    this.dbMgr = dbMgr;
    this.staleThresholdMs = staleThresholdMs;
  }

  public async upsertHeartbeat(input: HeartbeatInput): Promise<void> {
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
        input.meta ? JSON.stringify(input.meta) : null,
      ],
      'worker'
    );
  }

  public async markStopped(workerId: string, nowMs: number = Date.now()): Promise<void> {
    await this.dbMgr.execute(
      `UPDATE worker_heartbeats SET status = 'STOPPED', active_jobs = 0, last_heartbeat_at = ? WHERE worker_id = ?`,
      [nowMs, workerId],
      'worker'
    );
  }

  public async listHeartbeats(nowMs: number = Date.now()): Promise<WorkerHeartbeatView[]> {
    const rows = await this.dbMgr.query<WorkerHeartbeatRow>(
      'SELECT * FROM worker_heartbeats ORDER BY service_role ASC, last_heartbeat_at DESC',
      [],
      'worker'
    );
    return rows.map((row) => {
      const ageMs = Math.max(0, nowMs - Number(row.last_heartbeat_at || 0));
      let parsedMeta: Record<string, any> = {};
      if (row.meta_json) {
        try {
          parsedMeta = JSON.parse(row.meta_json);
        } catch {}
      }
      return {
        ...row,
        ageMs,
        isStale: row.status !== 'STOPPED' && ageMs > this.staleThresholdMs,
        meta: parsedMeta,
      };
    });
  }

  public async pruneStoppedHeartbeats(
    olderThanMs: number = 3600_000,
    nowMs: number = Date.now()
  ): Promise<number> {
    const cutoff = nowMs - Math.max(60_000, olderThanMs);
    const cntRow = await this.dbMgr.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM worker_heartbeats WHERE status = 'STOPPED' AND last_heartbeat_at < ?",
      [cutoff],
      'worker'
    );
    const count = Number(cntRow?.cnt || 0);
    if (count > 0) {
      await this.dbMgr.execute(
        "DELETE FROM worker_heartbeats WHERE status = 'STOPPED' AND last_heartbeat_at < ?",
        [cutoff],
        'worker'
      );
    }
    return count;
  }
}
