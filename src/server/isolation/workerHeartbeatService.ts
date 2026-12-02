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
 * event-loop lag, and active job saturation across all 5 runtime roles.
 */
export class WorkerHeartbeatService {
  private dbMgr: DatabaseManager;
  private staleThresholdMs: number;

  constructor(dbMgr: DatabaseManager, staleThresholdMs: number = 15_000) {
    this.dbMgr = dbMgr;
    this.staleThresholdMs = staleThresholdMs;
  }

  public upsertHeartbeat(input: HeartbeatInput): void {
    const now = input.nowMs ?? Date.now();
    this.dbMgr.execute(
      `INSERT OR REPLACE INTO worker_heartbeats (
        worker_id, service_role, pid, hostname, status,
        cpu_pct, event_loop_lag_ms, event_loop_lag_p99_ms,
        memory_rss_mb, heap_used_mb, active_jobs, concurrency_limit,
        last_heartbeat_at, started_at, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      ]
    );
  }

  public markStopped(workerId: string, nowMs: number = Date.now()): void {
    this.dbMgr.execute(
      `UPDATE worker_heartbeats SET status = 'STOPPED', active_jobs = 0, last_heartbeat_at = ? WHERE worker_id = ?`,
      [nowMs, workerId]
    );
  }

  public listHeartbeats(nowMs: number = Date.now()): WorkerHeartbeatView[] {
    const rows = this.dbMgr.query<WorkerHeartbeatRow>(
      'SELECT * FROM worker_heartbeats ORDER BY service_role ASC, last_heartbeat_at DESC'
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

  public pruneStoppedHeartbeats(olderThanMs: number = 3600_000, nowMs: number = Date.now()): number {
    const cutoff = nowMs - Math.max(60_000, olderThanMs);
    const cntRow = this.dbMgr.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM worker_heartbeats WHERE status = 'STOPPED' AND last_heartbeat_at < ?",
      [cutoff]
    );
    const count = cntRow?.cnt || 0;
    if (count > 0) {
      this.dbMgr.execute(
        "DELETE FROM worker_heartbeats WHERE status = 'STOPPED' AND last_heartbeat_at < ?",
        [cutoff]
      );
    }
    return count;
  }
}
