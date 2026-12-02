import crypto from 'node:crypto';
import { DatabaseManager } from '../db/database';
import { OutboxEventRow } from '../db/types';

/**
 * Transactional Outbox for reliable inter-process event publication
 * (order updates, trade fills, bot risk locks, worker telemetry).
 */
export class OutboxService {
  private dbMgr: DatabaseManager;
  private maxRetries: number;

  constructor(dbMgr: DatabaseManager, maxRetries: number = 5) {
    this.dbMgr = dbMgr;
    this.maxRetries = maxRetries;
  }

  public enqueue(params: {
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    topic: string;
    payload: unknown;
    nowMs?: number;
  }): OutboxEventRow {
    const id = `obx_${crypto.randomBytes(8).toString('hex')}`;
    const now = params.nowMs ?? Date.now();
    const payloadJson = JSON.stringify(params.payload ?? {});

    this.dbMgr.execute(
      `INSERT INTO outbox_events (
        id, aggregate_type, aggregate_id, event_type, topic, payload_json,
        status, retry_count, created_at, published_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, NULL)`,
      [id, params.aggregateType, params.aggregateId, params.eventType, params.topic, payloadJson, now]
    );

    const row = this.dbMgr.queryOne<OutboxEventRow>('SELECT * FROM outbox_events WHERE id = ?', [id]);
    if (!row) throw new Error('Failed to insert outbox event');
    return row;
  }

  public fetchPending(limit: number = 50): OutboxEventRow[] {
    return this.dbMgr.query<OutboxEventRow>(
      "SELECT * FROM outbox_events WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT ?",
      [Math.max(1, Math.min(500, limit))]
    );
  }

  public markPublished(eventId: string, nowMs: number = Date.now()): void {
    this.dbMgr.execute(
      `UPDATE outbox_events SET status = 'PUBLISHED', published_at = ? WHERE id = ?`,
      [nowMs, eventId]
    );
  }

  public markRetryOrDeadLetter(eventId: string): void {
    const row = this.dbMgr.queryOne<OutboxEventRow>('SELECT * FROM outbox_events WHERE id = ?', [eventId]);
    if (!row) return;
    const nextRetry = row.retry_count + 1;
    if (nextRetry >= this.maxRetries) {
      this.dbMgr.execute(
        `UPDATE outbox_events SET status = 'DEAD_LETTER', retry_count = ? WHERE id = ?`,
        [nextRetry, eventId]
      );
    } else {
      this.dbMgr.execute(
        `UPDATE outbox_events SET retry_count = ? WHERE id = ?`,
        [nextRetry, eventId]
      );
    }
  }

  public prunePublished(olderThanMs: number = 6 * 3600_000, nowMs: number = Date.now()): number {
    const cutoff = nowMs - Math.max(60_000, olderThanMs);
    const cntRow = this.dbMgr.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM outbox_events WHERE status = 'PUBLISHED' AND published_at IS NOT NULL AND published_at < ?",
      [cutoff]
    );
    const count = cntRow?.cnt || 0;
    if (count > 0) {
      this.dbMgr.execute(
        "DELETE FROM outbox_events WHERE status = 'PUBLISHED' AND published_at IS NOT NULL AND published_at < ?",
        [cutoff]
      );
    }
    return count;
  }

  public getStats(): { pending: number; published: number; deadLetter: number } {
    const rows = this.dbMgr.query<{ status: string; cnt: number }>(
      'SELECT status, COUNT(*) as cnt FROM outbox_events GROUP BY status'
    );
    const m: Record<string, number> = {};
    for (const r of rows) m[r.status] = Number(r.cnt || 0);
    return {
      pending: m.PENDING || 0,
      published: m.PUBLISHED || 0,
      deadLetter: m.DEAD_LETTER || 0,
    };
  }
}
