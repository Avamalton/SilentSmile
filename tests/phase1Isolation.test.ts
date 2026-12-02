import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import { DatabaseManager } from '../src/server/db/database';
import { runMigrations } from '../src/server/db/migrations';
import { LedgerService } from '../src/server/ledger/ledgerService';
import { EngineManager } from '../src/server/engine/engineManager';
import { MetricsCollector } from '../src/server/observability/metrics';
import {
  BotJobQueueService,
  QueueBackpressureError,
} from '../src/server/isolation/botJobQueueService';
import { WorkerHeartbeatService } from '../src/server/isolation/workerHeartbeatService';
import { OutboxService } from '../src/server/isolation/outboxService';
import { EventLoopMonitor } from '../src/server/isolation/eventLoopMonitor';
import { createInternalRouter } from '../src/server/isolation/internalRouter';
import { InternalHttpClient, parseValidHttpUrl } from '../src/server/isolation/serviceClients';
import { safeJsonFetch } from '../src/utils/safeFetch';
import { VolumeExecutionV2Service, BotActor } from '../src/server/services/bots/VolumeExecutionV2Service';

describe('Phase 1 — Bot Workload Isolation, Queueing, Recovery & Telemetry', () => {
  let dbMgr: DatabaseManager;
  let ledger: LedgerService;
  let engineManager: EngineManager;
  let jobQueue: BotJobQueueService;
  let heartbeatService: WorkerHeartbeatService;
  let outboxService: OutboxService;

  beforeEach(async () => {
    await DatabaseManager.resetInstance();
    dbMgr = DatabaseManager.createIsolated(':memory:');
    await dbMgr.initialize();
    await runMigrations(dbMgr);

    ledger = new LedgerService(dbMgr);
    engineManager = new EngineManager(dbMgr, ledger);
    await engineManager.initialize();

    jobQueue = new BotJobQueueService(dbMgr, {
      maxQueueDepth: 5,
      defaultLeaseMs: 2000,
      baseRetryDelayMs: 100,
    });
    heartbeatService = new WorkerHeartbeatService(dbMgr, 5000);
    outboxService = new OutboxService(dbMgr, 3);
  });

  it('1. Enforces strict idempotency & deduplication across worker restarts', async () => {
    const t0 = 1_700_000_000_000;
    const first = await jobQueue.enqueueJob(
      {
        botId: 'bot_alpha',
        botType: 'MM_BOT_TICK',
        userId: 'usr_mm_01',
        idempotencyKey: 'mm_tick_bot_alpha_1700000000',
        payload: { cycle: 1 },
      },
      t0
    );
    expect(first.deduplicated).toBe(false);

    // Duplicate enqueue after restart with same idempotencyKey
    const second = await jobQueue.enqueueJob(
      {
        botId: 'bot_alpha',
        botType: 'MM_BOT_TICK',
        userId: 'usr_mm_01',
        idempotencyKey: 'mm_tick_bot_alpha_1700000000',
        payload: { cycle: 1 },
      },
      t0 + 250
    );
    expect(second.deduplicated).toBe(true);
    expect(second.job.id).toBe(first.job.id);

    const stats = await jobQueue.getQueueStats(t0 + 250);
    expect(stats.activeDepth).toBe(1);
    expect(stats.pending).toBe(1);
  });

  it('2. Reclaims stale leased jobs after worker crash so fresh worker resumes cleanly', async () => {
    const t0 = 1_700_000_000_000;
    const { job } = await jobQueue.enqueueJob(
      {
        botId: 'vbot_01',
        botType: 'VOLUME_BOT_TICK',
        userId: 'usr_mm_01',
        idempotencyKey: 'vbot_slice_1',
        maxRetries: 3,
      },
      t0
    );

    // Worker A claims & marks running with 2000ms lease, then crashes
    const claimedA = await jobQueue.claimNextJobs('worker-A', 1, 2000, undefined, t0);
    expect(claimedA).toHaveLength(1);
    expect(await jobQueue.markRunning(job.id, 'worker-A', 2000, t0 + 10)).toBe(true);

    // Before lease expiration, Worker B cannot claim it and reclaim finds nothing
    expect(await jobQueue.claimNextJobs('worker-B', 1, 2000, undefined, t0 + 1000)).toHaveLength(0);
    expect(await jobQueue.reclaimStaleJobs(t0 + 1000)).toEqual({ requeued: 0, deadLettered: 0 });

    // After lease expires (>2000ms), maintenance reclaims it back to PENDING
    const reclaimed = await jobQueue.reclaimStaleJobs(t0 + 2500);
    expect(reclaimed).toEqual({ requeued: 1, deadLettered: 0 });

    const claimedB = await jobQueue.claimNextJobs('worker-B', 1, 2000, undefined, t0 + 2501);
    expect(claimedB).toHaveLength(1);
    expect(claimedB[0].worker_id).toBe('worker-B');
    expect(claimedB[0].retry_count).toBe(1);

    const completed = await jobQueue.completeJob(job.id, 'worker-B', t0 + 2600);
    expect(completed?.status).toBe('COMPLETED');
  });

  it('3. Transitions repeatedly failing jobs to DEAD_LETTER and allows admin requeue', async () => {
    const t0 = 1_700_000_000_000;
    const { job } = await jobQueue.enqueueJob(
      {
        botId: 'bot_fail',
        botType: 'MM_BOT_TICK',
        userId: 'usr_mm_01',
        idempotencyKey: 'fail_key_1',
        maxRetries: 2,
      },
      t0
    );

    // Attempt 1 -> retry_count=1 -> PENDING with backoff
    let c = (await jobQueue.claimNextJobs('w1', 1, 2000, undefined, t0))[0];
    let afterFail = await jobQueue.failJob(c.id, 'w1', 'ERR_1', 100, t0 + 10);
    expect(afterFail?.status).toBe('PENDING');
    expect(afterFail?.retry_count).toBe(1);

    // Attempt 2 -> retry_count=2 -> PENDING with backoff
    c = (await jobQueue.claimNextJobs('w1', 1, 2000, undefined, t0 + 200))[0];
    afterFail = await jobQueue.failJob(c.id, 'w1', 'ERR_2', 100, t0 + 210);
    expect(afterFail?.status).toBe('PENDING');
    expect(afterFail?.retry_count).toBe(2);

    // Attempt 3 -> retry_count=3 > maxRetries(2) -> DEAD_LETTER
    c = (await jobQueue.claimNextJobs('w1', 1, 2000, undefined, t0 + 500))[0];
    afterFail = await jobQueue.failJob(c.id, 'w1', 'ERR_3_FATAL', 100, t0 + 510);
    expect(afterFail?.status).toBe('DEAD_LETTER');
    expect(afterFail?.failure_reason).toBe('ERR_3_FATAL');

    const deadList = await jobQueue.listDeadLetterJobs(10);
    expect(deadList).toHaveLength(1);
    expect(deadList[0].id).toBe(job.id);

    // Admin requeue resets retries cleanly
    const requeued = await jobQueue.requeueDeadLetterJob(job.id, t0 + 600);
    expect(requeued?.status).toBe('PENDING');
    expect(requeued?.retry_count).toBe(0);
  });

  it('4. Enforces bounded queue backpressure under heavy bot burst', async () => {
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 5; i++) {
      await jobQueue.enqueueJob(
        {
          botId: `bot_${i}`,
          botType: 'VOLUME_BOT_TICK',
          userId: 'usr_mm_01',
          idempotencyKey: `burst_${i}`,
        },
        t0 + i
      );
    }

    // 6th distinct job triggers QueueBackpressureError cleanly
    await expect(
      jobQueue.enqueueJob(
        {
          botId: 'bot_overflow',
          botType: 'VOLUME_BOT_TICK',
          userId: 'usr_mm_01',
          idempotencyKey: 'burst_overflow',
        },
        t0 + 10
      )
    ).rejects.toThrow(QueueBackpressureError);

    // Deduplicated idempotent key still succeeds cleanly even at queue cap
    const dup = await jobQueue.enqueueJob(
      {
        botId: 'bot_0',
        botType: 'VOLUME_BOT_TICK',
        userId: 'usr_mm_01',
        idempotencyKey: 'burst_0',
      },
      t0 + 11
    );
    expect(dup.deduplicated).toBe(true);
  });

  it('5. Releases unfinished claimed jobs cleanly on graceful worker shutdown', async () => {
    const t0 = 1_700_000_000_000;
    const { job } = await jobQueue.enqueueJob(
      {
        botId: 'bot_grace',
        botType: 'MM_BOT_TICK',
        userId: 'usr_mm_01',
        idempotencyKey: 'grace_1',
      },
      t0
    );

    const claimed = await jobQueue.claimNextJobs('botw_shutdown', 1, 15_000, undefined, t0);
    expect(claimed).toHaveLength(1);

    await heartbeatService.upsertHeartbeat({
      workerId: 'botw_shutdown',
      serviceRole: 'bot-worker',
      status: 'HEALTHY',
      cpuPct: 12.5,
      eventLoopLagMs: 1.4,
      eventLoopLagP99Ms: 3.2,
      memoryRssMb: 90,
      heapUsedMb: 48,
      activeJobs: 1,
      concurrencyLimit: 4,
      startedAt: t0 - 10_000,
      nowMs: t0,
    });

    const releasedCount = await jobQueue.releaseWorkerJobs('botw_shutdown', t0 + 100);
    expect(releasedCount).toBe(1);
    await heartbeatService.markStopped('botw_shutdown', t0 + 100);

    const refreshedJob = await jobQueue.getJobById(job.id);
    expect(refreshedJob?.status).toBe('PENDING');
    expect(refreshedJob?.worker_id).toBeNull();

    const workers = await heartbeatService.listHeartbeats(t0 + 100);
    expect(workers[0].status).toBe('STOPPED');
  });

  it('6. Secures /internal/* RPC endpoints with HMAC authentication and runs maintenance cycle', async () => {
    process.env.INTERNAL_SERVICE_SECRET = 'test_phase1_internal_hmac_secret_32bytes';

    const app = express();
    app.use(express.json());
    app.use(
      '/internal',
      createInternalRouter({
        dbMgr,
        ledgerService: ledger,
        engineManager,
        jobQueue,
        heartbeatService,
        outboxService,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated public request must be rejected cleanly with 401
      const unauthRes = await fetch(`${baseUrl}/internal/workers/status`);
      expect(unauthRes.status).toBe(401);

      // Signed InternalHttpClient request succeeds cleanly
      const maintClient = new InternalHttpClient(baseUrl, 'maintenance-worker');
      const report = await maintClient.request('POST', '/internal/maintenance/run-cycle', {});
      expect(report.success).toBe(true);
      expect(report.ledgerImbalanceCount).toBe(0);

      // Enqueue via internal RPC & verify 429 on backpressure
      const botClient = new InternalHttpClient(baseUrl, 'bot-worker');
      for (let i = 0; i < 5; i++) {
        const res = await botClient.request('POST', '/internal/jobs/enqueue', {
          botId: `b_${i}`,
          botType: 'MM_BOT_TICK',
          userId: 'usr_mm_01',
          idempotencyKey: `rpc_burst_${i}`,
        });
        expect(res.success).toBe(true);
      }

      await expect(
        botClient.request('POST', '/internal/jobs/enqueue', {
          botId: 'b_over',
          botType: 'MM_BOT_TICK',
          userId: 'usr_mm_01',
          idempotencyKey: 'rpc_burst_over',
        })
      ).rejects.toThrow(/backpressure/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('7. Preserves matching engine concurrency, ledger consistency, and event-loop telemetry under load', async () => {
    const now = Date.now();
    await dbMgr.execute(
      `INSERT INTO users (id, email, password_hash, role, status, kyc_level, created_at, updated_at)
       VALUES ('u_maker', 'maker@test.io', 'h', 'market_maker', 'active', 2, ?, ?),
              ('u_taker', 'taker@test.io', 'h', 'trader', 'active', 2, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [now, now, now, now]
    );
    await ledger.deposit('u_maker', 'BTC', 100_000_000, 'dep_m_btc');
    await ledger.deposit('u_maker', 'IDR', 5_000_000_000, 'dep_m_idr');
    await ledger.deposit('u_taker', 'IDR', 5_000_000_000, 'dep_t_idr');

    const engine = engineManager.getEngine('BTC/IDR');
    await engine.submitOrder({
      userId: 'u_maker',
      side: 'SELL',
      orderType: 'LIMIT',
      price: 1_500_000_000,
      amount: 10_000_000,
    });

    // Simulate concurrent taker order + volume bot initialization + metrics telemetry
    const volSvc = new VolumeExecutionV2Service(dbMgr, ledger, engineManager);
    const adminActor: BotActor = { userId: 'u_maker', role: 'market_maker' };
    const createdBot = await volSvc.createBot(
      {
        botName: 'Concurrency Check Bot',
        pairId: 'BTC/IDR',
        accountId: 'u_maker',
        environment: 'DEMO',
        executionMode: 'SIMULATION',
        executionSide: 'BUY',
        targetVolume: '0.05000000',
        minSliceSize: '0.01000000',
        maxSliceSize: '0.01000000',
        strategy: 'TWAP',
        referencePriceSource: 'INTERNAL_BOOK',
        tickSize: '1000',
        lotSize: '0.00010000',
      },
      adminActor,
      { deploy: true }
    );
    await volSvc.startBot(createdBot.id, adminActor);

    const [takerRes] = await Promise.all([
      engine.submitOrder({
        userId: 'u_taker',
        side: 'BUY',
        orderType: 'LIMIT',
        price: 1_500_000_000,
        amount: 5_000_000,
      }),
      volSvc.executeBotCycle(createdBot.id, now + 5000),
    ]);

    expect(takerRes.status).toBe('FILLED');
    // 5,000,000 satoshis minus 15 bps taker fee (7,500) = 4,992,500
    expect((await ledger.getBalance('u_taker', 'BTC')).available).toBe(4_992_500);

    // EventLoopMonitor & MetricsCollector expose Phase 1 telemetry cleanly
    const monitor = new EventLoopMonitor(10);
    const snap = monitor.sample();
    expect(snap.memoryRssMb).toBeGreaterThan(0);
    expect(snap.eventLoopLagMeanMs).toBeGreaterThanOrEqual(0);
    monitor.stop();

    const metrics = new MetricsCollector(dbMgr, 'exchange-api');
    const health = await metrics.getHealth();
    expect(health.status).toBe('UP');
    expect(health.eventLoop).toBeDefined();
    expect(health.botQueue).toBeDefined();

    const prom = await metrics.getPrometheusMetrics();
    expect(prom).toContain('nodejs_eventloop_lag_mean_ms');
    expect(prom).toContain('bot_queue_active_depth');
    expect(prom).toContain('worker_heartbeats_active');
  });

  it('8. Rejects non-URL hex service placeholders and safely handles HTML responses on API fetches', async () => {
    expect(parseValidHttpUrl('6945f53e35d6baebb576f6800c6207a8c84460f1e224075747e83122b5d163cf')).toBe('');
    expect(parseValidHttpUrl('')).toBe('');
    expect(parseValidHttpUrl('ftp://invalid-scheme:3001')).toBe('');
    expect(parseValidHttpUrl('http://127.0.0.1:3001/')).toBe('http://127.0.0.1:3001');
    expect(parseValidHttpUrl('https://engine.ncue.fun/')).toBe('https://engine.ncue.fun');

    const app = express();
    app.get('/html-fallback', (_req, res) => {
      res.status(200).setHeader('Content-Type', 'text/html').send('<!doctype html><html><body>SPA</body></html>');
    });
    app.get('/json-ok', (_req, res) => {
      res.json({ success: true, items: ['k1'] });
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const htmlRes = await safeJsonFetch(`${baseUrl}/html-fallback`);
      expect(htmlRes.ok).toBe(false);
      expect(htmlRes.data).toBeNull();
      expect(htmlRes.error).toContain('Unexpected non-JSON response');

      const jsonRes = await safeJsonFetch(`${baseUrl}/json-ok`);
      expect(jsonRes.ok).toBe(true);
      expect(jsonRes.data?.success).toBe(true);
      expect(jsonRes.data?.items).toEqual(['k1']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
