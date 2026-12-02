import crypto from 'node:crypto';
import { DatabaseManager } from '../db/database';
import { OutboxEventRow } from '../db/types';

/**
 * Transactional Outbox for reliable inter-process event publication
 */
export class OutboxService {
  private dbMgr: DatabaseManager;
  private maxRetries: number;

  constructor(dbMgr: DatabaseManager, maxRetries: number = 5) {
    this.dbMgr = dbMgr;
    this.maxRetries = maxRetries;
  }

  public async enqueue(params: {
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    topic: string;
    payload: unknown;
    nowMs?: number;
  }): Promise<OutboxEventRow> {
    const id = `obx_${crypto.randomBytes(8).toString('hex')}`;
    const now = params.nowMs ?? Date.now();
    const payloadJson = JSON.stringify(params.payload ?? {});

    await this.dbMgr.execute(
      `INSERT INTO outbox_events (
        id, aggregate_type, aggregate_id, event_type, topic, payload_json,
        status, retry_count, created_at, published_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, NULL)`,
      [id, params.aggregateType, params.aggregateId, params.eventType, params.topic, payloadJson, now]
    );

    const row = await this.dbMgr.queryOne<OutboxEventRow>('SELECT * FROM outbox_events WHERE id = ?', [
      id,
    ]);
    if (!row) throw new Error('Failed to insert outbox event');
    return row;
  }

  public async fetchPending(limit: number = 50): Promise<OutboxEventRow[]> {
    return this.dbMgr.query<OutboxEventRow>(
      "SELECT * FROM outbox_events WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT ?",
      [Math.max(1, Math.min(500, limit))],
      'worker'
    );
  }

  public async markPublished(eventId: string, nowMs: number = Date.now()): Promise<void> {
    await this.dbMgr.execute(
      `UPDATE outbox_events SET status = 'PUBLISHED', published_at = ? WHERE id = ?`,
      [nowMs, eventId],
      'worker'
    );
  }

  public async markRetryOrDeadLetter(eventId: string): Promise<void> {
    const row = await this.dbMgr.queryOne<OutboxEventRow>(
      'SELECT * FROM outbox_events WHERE id = ?',
      [eventId],
      'worker'
    );
    if (!row) return;
    const nextRetry = Number(row.retry_count) + 1;
    if (nextRetry >= this.maxRetries) {
      await this.dbMgr.execute(
        `UPDATE outbox_events SET status = 'DEAD_LETTER', retry_count = ? WHERE id = ?`,
        [nextRetry, eventId],
        'worker'
      );
    } else {
      await this.dbMgr.execute(
        `UPDATE outbox_events SET retry_count = ? WHERE id = ?`,
        [nextRetry, eventId],
        'worker'
      );
    }
  }

  public async prunePublished(
    olderThanMs: number = 6 * 3600_000,
    nowMs: number = Date.now()
  ): Promise<number> {
    const cutoff = nowMs - Math.max(60_000, olderThanMs);
    const cntRow = await this.dbMgr.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM outbox_events WHERE status = 'PUBLISHED' AND published_at IS NOT NULL AND published_at < ?",
      [cutoff],
      'worker'
    );
    const count = Number(cntRow?.cnt || 0);
    if (count > 0) {
      await this.dbMgr.execute(
        "DELETE FROM outbox_events WHERE status = 'PUBLISHED' AND published_at IS NOT NULL AND published_at < ?",
        [cutoff],
        'worker'
      );
    }
    return count;
  }

  public async getStats(): Promise<{ pending: number; published: number; deadLetter: number }> {
    const rows = await this.dbMgr.query<{ status: string; cnt: number }>(
      'SELECT status, COUNT(*) as cnt FROM outbox_events GROUP BY status',
      [],
      'worker'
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
