import crypto from 'node:crypto';
import { DatabaseManager } from '../db/database';
import { BotJobRow, BotJobStatus, BotJobType } from '../db/types';

export class QueueBackpressureError extends Error {
  public readonly queueDepth: number;
  public readonly maxQueueDepth: number;

  constructor(queueDepth: number, maxQueueDepth: number) {
    super(`Bot job queue saturated (${queueDepth}/${maxQueueDepth}); backpressure active`);
    this.name = 'QueueBackpressureError';
    this.queueDepth = queueDepth;
    this.maxQueueDepth = maxQueueDepth;
  }
}

export interface EnqueueBotJobInput {
  botId: string;
  botType: BotJobType;
  userId: string;
  environment?: string;
  idempotencyKey: string;
  payload?: Record<string, any>;
  priority?: number;
  maxRetries?: number;
  runAtMs?: number;
}

export interface QueueStats {
  pending: number;
  claimed: number;
  running: number;
  completed: number;
  failed: number;
  deadLetter: number;
  activeDepth: number;
  maxQueueDepth: number;
  utilizationPct: number;
  oldestPendingAgeMs: number;
}

export interface BotJobQueueOptions {
  maxQueueDepth?: number;
  defaultLeaseMs?: number;
  baseRetryDelayMs?: number;
}

/**
 * Durable SQL-backed Bot Job Queue supporting:
 * - Idempotency keys (prevents duplicate execution across restarts & retries)
 * - Bounded queue depth with explicit backpressure
 * - Lease-based claiming (`locked_until`) so crashed workers never stall jobs forever
 * - Exponential backoff retries & permanent `DEAD_LETTER` state
 * - Clean job release on graceful shutdown
 */
export class BotJobQueueService {
  private dbMgr: DatabaseManager;
  public readonly maxQueueDepth: number;
  public readonly defaultLeaseMs: number;
  public readonly baseRetryDelayMs: number;

  constructor(dbMgr: DatabaseManager, options: BotJobQueueOptions = {}) {
    this.dbMgr = dbMgr;
    this.maxQueueDepth = Math.max(
      1,
      options.maxQueueDepth ?? Number(process.env.MAX_BOT_QUEUE_DEPTH || 500)
    );
    this.defaultLeaseMs = Math.max(
      100,
      options.defaultLeaseMs ?? Number(process.env.BOT_JOB_LEASE_MS || 15_000)
    );
    this.baseRetryDelayMs = Math.max(
      50,
      options.baseRetryDelayMs ?? Number(process.env.BOT_JOB_RETRY_DELAY_MS || 1000)
    );
  }

  public enqueueJob(
    input: EnqueueBotJobInput,
    nowMs: number = Date.now()
  ): { job: BotJobRow; deduplicated: boolean } {
    // 1. Strict idempotency deduplication BEFORE backpressure check
    const existing = this.dbMgr.queryOne<BotJobRow>(
      'SELECT * FROM bot_jobs WHERE idempotency_key = ?',
      [input.idempotencyKey]
    );
    if (existing) {
      return { job: existing, deduplicated: true };
    }

    // 2. Enforce bounded queue backpressure
    const activeRow = this.dbMgr.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM bot_jobs WHERE status IN ('PENDING', 'CLAIMED', 'RUNNING')"
    );
    const activeDepth = activeRow?.cnt || 0;
    if (activeDepth >= this.maxQueueDepth) {
      throw new QueueBackpressureError(activeDepth, this.maxQueueDepth);
    }

    const id = `bjob_${crypto.randomBytes(8).toString('hex')}`;
    const maxRetries = Math.max(0, input.maxRetries ?? 3);
    const nextRunAt = input.runAtMs ?? nowMs;

    this.dbMgr.execute(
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
        (input.environment || 'DEMO').toUpperCase(),
        input.idempotencyKey,
        input.priority ?? 100,
        JSON.stringify(input.payload || {}),
        maxRetries,
        nextRunAt,
        nowMs,
        nowMs,
      ]
    );

    const created = this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [id]);
    if (!created) {
      throw new Error('Failed to persist bot job');
    }
    return { job: created, deduplicated: false };
  }

  public claimNextJobs(
    workerId: string,
    limit: number = 1,
    leaseMs: number = this.defaultLeaseMs,
    botTypes?: BotJobType[],
    nowMs: number = Date.now()
  ): BotJobRow[] {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const lockUntil = nowMs + Math.max(100, leaseMs);

    return this.dbMgr.runInTransaction(() => {
      let sql = `
        SELECT * FROM bot_jobs
        WHERE status = 'PENDING'
          AND next_run_at <= ?
      `;
      const params: any[] = [nowMs];

      if (botTypes && botTypes.length > 0) {
        const placeholders = botTypes.map(() => '?').join(',');
        sql += ` AND bot_type IN (${placeholders})`;
        params.push(...botTypes);
      }

      sql += ` ORDER BY priority ASC, next_run_at ASC, created_at ASC LIMIT ?`;
      params.push(safeLimit);

      const candidates = this.dbMgr.query<BotJobRow>(sql, params);
      const claimed: BotJobRow[] = [];

      for (const job of candidates) {
        this.dbMgr.execute(
          `UPDATE bot_jobs
           SET status = 'CLAIMED',
               worker_id = ?,
               locked_until = ?,
               updated_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [workerId, lockUntil, nowMs, job.id]
        );

        const refreshed = this.dbMgr.queryOne<BotJobRow>(
          "SELECT * FROM bot_jobs WHERE id = ? AND worker_id = ? AND status = 'CLAIMED'",
          [job.id, workerId]
        );
        if (refreshed) {
          claimed.push(refreshed);
        }
      }

      return claimed;
    });
  }

  public markRunning(jobId: string, workerId: string, leaseMs: number = this.defaultLeaseMs, nowMs: number = Date.now()): boolean {
    const lockUntil = nowMs + Math.max(100, leaseMs);
    const current = this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
    if (!current || current.worker_id !== workerId || !['CLAIMED', 'RUNNING'].includes(current.status)) {
      return false;
    }

    this.dbMgr.execute(
      `UPDATE bot_jobs
       SET status = 'RUNNING',
           locked_until = ?,
           started_at = COALESCE(started_at, ?),
           updated_at = ?
       WHERE id = ? AND worker_id = ?`,
      [lockUntil, nowMs, nowMs, jobId, workerId]
    );
    return true;
  }

  public extendLease(jobId: string, workerId: string, extendMs: number = this.defaultLeaseMs, nowMs: number = Date.now()): boolean {
    const current = this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
    if (!current || current.worker_id !== workerId || !['CLAIMED', 'RUNNING'].includes(current.status)) {
      return false;
    }
    const newLock = nowMs + Math.max(100, extendMs);
    this.dbMgr.execute(
      'UPDATE bot_jobs SET locked_until = ?, updated_at = ? WHERE id = ? AND worker_id = ?',
      [newLock, nowMs, jobId, workerId]
    );
    return true;
  }

  public completeJob(jobId: string, workerId: string, nowMs: number = Date.now()): BotJobRow | null {
    const current = this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
    if (!current || current.worker_id !== workerId) {
      return current;
    }

    this.dbMgr.execute(
      `UPDATE bot_jobs
       SET status = 'COMPLETED',
           locked_until = NULL,
           finished_at = ?,
           failure_reason = NULL,
           updated_at = ?
       WHERE id = ? AND worker_id = ?`,
      [nowMs, nowMs, jobId, workerId]
    );
    return this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
  }

  public failJob(
    jobId: string,
    workerId: string,
    reason: string,
    retryDelayMs: number = this.baseRetryDelayMs,
    nowMs: number = Date.now()
  ): BotJobRow | null {
    const current = this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
    if (!current || current.worker_id !== workerId) {
      return current;
    }

    const nextRetry = current.retry_count + 1;
    const exhausted = nextRetry > current.max_retries;

    if (exhausted) {
      this.dbMgr.execute(
        `UPDATE bot_jobs
         SET status = 'DEAD_LETTER',
             retry_count = ?,
             locked_until = NULL,
             finished_at = ?,
             failure_reason = ?,
             updated_at = ?
         WHERE id = ?`,
        [nextRetry, nowMs, reason, nowMs, jobId]
      );
    } else {
      const backoffMs = Math.min(60_000, Math.max(50, retryDelayMs) * Math.pow(2, nextRetry - 1));
      this.dbMgr.execute(
        `UPDATE bot_jobs
         SET status = 'PENDING',
             retry_count = ?,
             next_run_at = ?,
             worker_id = NULL,
             locked_until = NULL,
             failure_reason = ?,
             updated_at = ?
         WHERE id = ?`,
        [nextRetry, nowMs + backoffMs, reason, nowMs, jobId]
      );
    }

    return this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
  }

  /**
   * Called during graceful SIGTERM/SIGINT shutdown if any claimed jobs remain unfinished
   * so they return to PENDING immediately rather than waiting for lease expiration.
   */
  public releaseWorkerJobs(workerId: string, nowMs: number = Date.now()): number {
    const held = this.dbMgr.query<{ id: string }>(
      "SELECT id FROM bot_jobs WHERE worker_id = ? AND status IN ('CLAIMED', 'RUNNING')",
      [workerId]
    );
    if (held.length === 0) return 0;

    this.dbMgr.execute(
      `UPDATE bot_jobs
       SET status = 'PENDING',
           worker_id = NULL,
           locked_until = NULL,
           next_run_at = ?,
           updated_at = ?
       WHERE worker_id = ? AND status IN ('CLAIMED', 'RUNNING')`,
      [nowMs, nowMs, workerId]
    );
    return held.length;
  }

  /**
   * Reclaims jobs whose holding worker crashed or stalled past `locked_until`.
   * Re-queues up to `max_retries`, then transitions to `DEAD_LETTER`.
   */
  public reclaimStaleJobs(nowMs: number = Date.now()): { requeued: number; deadLettered: number } {
    return this.dbMgr.runInTransaction(() => {
      const stale = this.dbMgr.query<BotJobRow>(
        `SELECT * FROM bot_jobs
         WHERE status IN ('CLAIMED', 'RUNNING')
           AND locked_until IS NOT NULL
           AND locked_until <= ?`,
        [nowMs]
      );

      let requeued = 0;
      let deadLettered = 0;

      for (const job of stale) {
        const nextRetry = job.retry_count + 1;
        if (nextRetry > job.max_retries) {
          this.dbMgr.execute(
            `UPDATE bot_jobs
             SET status = 'DEAD_LETTER',
                 retry_count = ?,
                 worker_id = NULL,
                 locked_until = NULL,
                 finished_at = ?,
                 failure_reason = ?,
                 updated_at = ?
             WHERE id = ?`,
            [nextRetry, nowMs, 'LEASE_EXPIRED_MAX_RETRIES_EXCEEDED', nowMs, job.id]
          );
          deadLettered += 1;
        } else {
          this.dbMgr.execute(
            `UPDATE bot_jobs
             SET status = 'PENDING',
                 retry_count = ?,
                 worker_id = NULL,
                 locked_until = NULL,
                 next_run_at = ?,
                 failure_reason = ?,
                 updated_at = ?
             WHERE id = ?`,
            [nextRetry, nowMs, 'LEASE_EXPIRED_STALE_WORKER', nowMs, job.id]
          );
          requeued += 1;
        }
      }

      return { requeued, deadLettered };
    });
  }

  public getJobById(jobId: string): BotJobRow | null {
    return this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
  }

  public getJobByIdempotencyKey(key: string): BotJobRow | null {
    return this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE idempotency_key = ?', [key]);
  }

  public listDeadLetterJobs(limit: number = 100): BotJobRow[] {
    return this.dbMgr.query<BotJobRow>(
      "SELECT * FROM bot_jobs WHERE status = 'DEAD_LETTER' ORDER BY updated_at DESC LIMIT ?",
      [Math.max(1, Math.min(500, limit))]
    );
  }

  public requeueDeadLetterJob(jobId: string, nowMs: number = Date.now()): BotJobRow | null {
    const existing = this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
    if (!existing || existing.status !== 'DEAD_LETTER') {
      return null;
    }
    this.dbMgr.execute(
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
      [nowMs, nowMs, jobId]
    );
    return this.dbMgr.queryOne<BotJobRow>('SELECT * FROM bot_jobs WHERE id = ?', [jobId]);
  }

  public pruneCompletedJobs(olderThanMs: number = 24 * 60 * 60 * 1000, nowMs: number = Date.now()): number {
    const cutoff = nowMs - Math.max(60_000, olderThanMs);
    const toDelete = this.dbMgr.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM bot_jobs WHERE status = 'COMPLETED' AND finished_at IS NOT NULL AND finished_at < ?",
      [cutoff]
    );
    const count = toDelete?.cnt || 0;
    if (count > 0) {
      this.dbMgr.execute(
        "DELETE FROM bot_jobs WHERE status = 'COMPLETED' AND finished_at IS NOT NULL AND finished_at < ?",
        [cutoff]
      );
    }
    return count;
  }

  public getQueueStats(nowMs: number = Date.now()): QueueStats {
    const rows = this.dbMgr.query<{ status: BotJobStatus; cnt: number }>(
      'SELECT status, COUNT(*) as cnt FROM bot_jobs GROUP BY status'
    );
    const map: Record<string, number> = {};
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

    const oldest = this.dbMgr.queryOne<{ min_ts: number | null }>(
      "SELECT MIN(created_at) as min_ts FROM bot_jobs WHERE status = 'PENDING'"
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
      utilizationPct: Number(((activeDepth / this.maxQueueDepth) * 100).toFixed(2)),
      oldestPendingAgeMs,
    };
  }
}
