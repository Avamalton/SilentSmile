import { Router, Request, Response } from 'express';
import { DatabaseManager } from '../db/database';
import { LedgerService } from '../ledger/ledgerService';
import { EngineManager } from '../engine/engineManager';
import { KlineInterval, KlineAggregator } from '../engine/klineAggregator';
import { ListingService } from '../engine/listingService';
import { BotJobQueueService, QueueBackpressureError } from './botJobQueueService';
import { WorkerHeartbeatService } from './workerHeartbeatService';
import { OutboxService } from './outboxService';
import { requireInternalAuth } from './internalAuth';
import { IMarketDataProvider } from './serviceClients';
import { VolumeExecutionV2Service } from '../services/bots/VolumeExecutionV2Service';
import { MMBotWorker } from '../workers/mmBotWorker';
import { AggregatedReferencePrice, FxRateConfig } from '../../simulation/mmConsoleTypes';

/**
 * Ephemeral per-request price snapshot provider for isolated remote bot execution ticks
 * when prices are supplied by the separate `market-data-worker` process.
 */
class SnapshotMarketDataProvider implements IMarketDataProvider {
  private map: Map<string, AggregatedReferencePrice> = new Map();
  private fx: FxRateConfig;

  constructor(prices: AggregatedReferencePrice[] = [], fxRate?: FxRateConfig) {
    for (const p of prices) {
      if (p && p.symbol) {
        this.map.set(p.symbol.toUpperCase().replace(/[-_/]/g, ''), p);
      }
    }
    this.fx = fxRate || {
      source: 'BANK_INDONESIA',
      usdtIdrRate: 16250,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 86400000,
      updatedBy: 'system',
      isStale: false,
    };
  }

  getAggregatedPrice(symbol: string) {
    return this.map.get(symbol.toUpperCase().replace(/[-_/]/g, ''));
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
  setFxRate(newRate: number, source: FxRateConfig['source'] = 'MANUAL_ADMIN', updatedBy: string = 'admin') {
    this.fx = {
      source,
      usdtIdrRate: newRate,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 86400000,
      updatedBy,
      isStale: false,
    };
  }
  getFeedHealth() {
    return { activeSymbolsCount: this.map.size, fxRate: this.fx };
  }
}

export interface InternalRouterDeps {
  dbMgr: DatabaseManager;
  ledgerService: LedgerService;
  engineManager: EngineManager;
  jobQueue: BotJobQueueService;
  heartbeatService: WorkerHeartbeatService;
  outboxService: OutboxService;
  marketDataProvider?: IMarketDataProvider;
}

export function createInternalRouter(deps: InternalRouterDeps): Router {
  const { dbMgr, ledgerService, engineManager, jobQueue, heartbeatService, outboxService } = deps;
  const router = Router();
  const listingService = new ListingService(dbMgr, ledgerService, engineManager);

  // Strict HMAC authentication on every /internal/* endpoint
  router.use(requireInternalAuth);

  // =========================================================================
  // 1. AUTHORITATIVE MATCHING ENGINE & LEDGER RPC
  // =========================================================================
  router.post('/engine/submit-order', async (req: Request, res: Response) => {
    try {
      const { pairId, userId, side, orderType, price, amount, orderId, clientOrderId } = req.body || {};
      if (!pairId || !userId || !side || !orderType) {
        return res.status(400).json({ success: false, error: 'Missing required order fields' });
      }
      const result = await engineManager.submitOrder(pairId, {
        userId,
        side,
        orderType,
        price: Number(price),
        amount: Number(amount),
        orderId,
        clientOrderId,
      });
      await outboxService.enqueue({
        aggregateType: 'ORDER',
        aggregateId: result.orderId,
        eventType: 'ORDER_SUBMITTED',
        topic: `depth:${pairId}`,
        payload: { pairId, orderId: result.orderId, status: result.status, fillsCount: result.fills?.length || 0 },
      });
      res.json({ success: true, result });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/engine/cancel-order', async (req: Request, res: Response) => {
    try {
      const { pairId, orderId, userId } = req.body || {};
      const cancelled = await engineManager.cancelOrder(pairId, orderId, userId);
      res.json({ success: true, cancelled });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/depth/:pair', (req: Request, res: Response) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const limit = Number(req.query.limit || 25);
      const depth = engineManager.getDepth(pairId, limit);
      res.json({ success: true, depth });
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/tickers', async (_req: Request, res: Response) => {
    try {
      res.json({ success: true, tickers: await engineManager.getAllTickers() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/ticker/:pair', async (req: Request, res: Response) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      res.json({ success: true, ticker: await engineManager.getTicker(pairId) });
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/trades/:pair', async (req: Request, res: Response) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const limit = Number(req.query.limit || 50);
      res.json({ success: true, trades: await engineManager.getRecentTrades(pairId, limit) });
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/klines/:pair', async (req: Request, res: Response) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const interval = String(req.query.interval || '1m') as KlineInterval;
      if (!KlineAggregator.isValidInterval(interval)) {
        return res.status(400).json({ success: false, error: `Invalid interval ${interval}` });
      }
      const limit = Number(req.query.limit || 300);
      const result = await engineManager.getFormattedCandles(pairId, interval, { limit });
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/balances/:userId', async (req: Request, res: Response) => {
    try {
      const balances = await ledgerService.getAllBalances(req.params.userId);
      res.json({ success: true, balances });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // 2. DURABLE BOT JOB QUEUE RPC
  // =========================================================================
  router.post('/jobs/enqueue', async (req: Request, res: Response) => {
    try {
      const { botId, botType, userId, environment, idempotencyKey, payload, priority, maxRetries, runAtMs } =
        req.body || {};
      if (!botId || !botType || !userId || !idempotencyKey) {
        return res.status(400).json({ success: false, error: 'Missing required job fields' });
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
        runAtMs,
      });
      res.status(out.deduplicated ? 200 : 201).json({ success: true, ...out });
    } catch (err: any) {
      if (err instanceof QueueBackpressureError) {
        return res.status(429).json({
          success: false,
          code: 'QUEUE_BACKPRESSURE',
          error: err.message,
          queueDepth: err.queueDepth,
          maxQueueDepth: err.maxQueueDepth,
        });
      }
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/claim', async (req: Request, res: Response) => {
    try {
      const { workerId, limit, leaseMs, botTypes } = req.body || {};
      if (!workerId) return res.status(400).json({ success: false, error: 'workerId is required' });
      const jobs = await jobQueue.claimNextJobs(workerId, Number(limit || 1), leaseMs, botTypes);
      res.json({ success: true, jobs });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/running', async (req: Request, res: Response) => {
    try {
      const { workerId, leaseMs } = req.body || {};
      const ok = await jobQueue.markRunning(req.params.id, workerId, leaseMs);
      res.json({ success: true, ok });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/extend', async (req: Request, res: Response) => {
    try {
      const { workerId, extendMs } = req.body || {};
      const ok = await jobQueue.extendLease(req.params.id, workerId, extendMs);
      res.json({ success: true, ok });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/complete', async (req: Request, res: Response) => {
    try {
      const { workerId } = req.body || {};
      const job = await jobQueue.completeJob(req.params.id, workerId);
      res.json({ success: true, job });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/fail', async (req: Request, res: Response) => {
    try {
      const { workerId, reason, retryDelayMs } = req.body || {};
      const job = await jobQueue.failJob(req.params.id, workerId, reason || 'Worker execution error', retryDelayMs);
      res.json({ success: true, job });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/release-worker', async (req: Request, res: Response) => {
    try {
      const { workerId } = req.body || {};
      const released = await jobQueue.releaseWorkerJobs(workerId);
      res.json({ success: true, released });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/reclaim-stale', async (_req: Request, res: Response) => {
    try {
      const result = await jobQueue.reclaimStaleJobs();
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/jobs/stats', async (_req: Request, res: Response) => {
    try {
      res.json({ success: true, stats: await jobQueue.getQueueStats() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/jobs/dead-letter', async (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit || 100);
      res.json({ success: true, jobs: await jobQueue.listDeadLetterJobs(limit) });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/requeue', async (req: Request, res: Response) => {
    try {
      const job = await jobQueue.requeueDeadLetterJob(req.params.id);
      if (!job) {
        return res.status(404).json({ success: false, error: 'Dead-letter job not found' });
      }
      res.json({ success: true, job });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // 3. WORKER HEARTBEATS & OBSERVABILITY
  // =========================================================================
  router.post('/workers/heartbeat', async (req: Request, res: Response) => {
    try {
      await heartbeatService.upsertHeartbeat(req.body);
      res.json({ success: true });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/workers/stopped', async (req: Request, res: Response) => {
    try {
      const { workerId } = req.body || {};
      if (workerId) await heartbeatService.markStopped(workerId);
      res.json({ success: true });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.get('/workers/status', async (_req: Request, res: Response) => {
    try {
      const [heartbeats, queueStats, outboxStats] = await Promise.all([
        heartbeatService.listHeartbeats(),
        jobQueue.getQueueStats(),
        outboxService.getStats(),
      ]);
      res.json({
        success: true,
        heartbeats,
        queueStats,
        outboxStats,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // 4. BOT EXECUTION & CONTEXT BRIDGE (BOT WORKER -> TRADING ENGINE)
  // =========================================================================
  router.get('/bot-ops/running', async (_req: Request, res: Response) => {
    try {
      const [mmBots, volumeBots] = await Promise.all([
        dbMgr.query<any>('SELECT * FROM mm_bots', [], 'worker'),
        dbMgr.query<any>(
          "SELECT * FROM volume_bots WHERE status = 'RUNNING' AND enabled = 1 AND emergency_stopped = 0",
          [],
          'worker'
        ),
      ]);
      res.json({ success: true, mmBots, volumeBots });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/bot-ops/mm-bots/:id/context', async (req: Request, res: Response) => {
    try {
      const bot = await dbMgr.queryOne<any>('SELECT * FROM mm_bots WHERE id = ?', [req.params.id], 'worker');
      if (!bot) return res.status(404).json({ success: false, error: 'MM bot not found' });
      const targetSymbol = String(bot.target_market_symbol || bot.target_pair || '');
      const normalized = targetSymbol.replace('_', '/');
      const pairRow = await dbMgr.queryOne<any>(
        "SELECT * FROM market_pairs WHERE id = ? OR id = ? OR REPLACE(id, '/', '_') = ?",
        [targetSymbol, normalized, targetSymbol],
        'worker'
      );
      let baseBalance = null;
      let quoteBalance = null;
      if (pairRow) {
        [baseBalance, quoteBalance] = await Promise.all([
          ledgerService.getBalance(bot.account_id, pairRow.base_asset),
          ledgerService.getBalance(bot.account_id, pairRow.quote_asset),
        ]);
      }
      res.json({ success: true, bot, pairRow, baseBalance, quoteBalance });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/bot-ops/mm-bots/:id/commit', async (req: Request, res: Response) => {
    try {
      const botId = req.params.id;
      const bot = await dbMgr.queryOne<any>('SELECT * FROM mm_bots WHERE id = ?', [botId], 'worker');
      if (!bot) return res.status(404).json({ success: false, error: 'MM bot not found' });

      const {
        pairId,
        accountId,
        antiStackingActive = true,
        dryRun = false,
        bidOrders = [],
        askOrders = [],
        warning = null,
        remainingBaseBalance = 0,
        remainingQuoteBalance = 0,
      } = req.body || {};

      const now = Date.now();
      if (antiStackingActive) {
        const existingOrders = await dbMgr.query<any>(
          "SELECT id FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
          [accountId || bot.account_id, pairId]
        );
        for (const ord of existingOrders) {
          try {
            await engineManager.cancelOrder(pairId, ord.id, accountId || bot.account_id);
          } catch {}
        }
      }

      if (dryRun) {
        await dbMgr.execute(
          'UPDATE mm_bots SET last_repriced_at = ?, error_message = ?, updated_at = ? WHERE id = ?',
          [now, warning, now, botId],
          'worker'
        );
        return res.json({ success: true, placedCount: 0, dryRun: true });
      }

      let placedCount = 0;
      let totalBidPlacedValue = 0;
      let totalAskPlacedValue = 0;
      let lastError: string | null = warning || null;

      for (const o of bidOrders) {
        try {
          const r = await engineManager.submitOrder(pairId, {
            userId: accountId || bot.account_id,
            side: 'BUY',
            orderType: 'LIMIT',
            price: Math.round(Number(o.priceAtomic)),
            amount: Math.round(Number(o.amountAtomic)),
          });
          if (r?.orderId) {
            placedCount += 1;
            totalBidPlacedValue += Number(o.notionalHuman || 0);
          }
        } catch (err: any) {
          lastError = err?.message || 'Bid order failed';
        }
      }

      for (const o of askOrders) {
        try {
          const r = await engineManager.submitOrder(pairId, {
            userId: accountId || bot.account_id,
            side: 'SELL',
            orderType: 'LIMIT',
            price: Math.round(Number(o.priceAtomic)),
            amount: Math.round(Number(o.amountAtomic)),
          });
          if (r?.orderId) {
            placedCount += 1;
            totalAskPlacedValue += Number(o.notionalHuman || 0);
          }
        } catch (err: any) {
          lastError = err?.message || 'Ask order failed';
        }
      }

      const activeRow = await dbMgr.queryOne<{ cnt: number }>(
        "SELECT COUNT(*) as cnt FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
        [accountId || bot.account_id, pairId],
        'worker'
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
          botId,
        ],
        'worker'
      );
      res.json({ success: true, placedCount, lastError });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/bot-ops/mm-bots/:id/error', async (req: Request, res: Response) => {
    try {
      const { errorMessage } = req.body || {};
      await dbMgr.execute(
        'UPDATE mm_bots SET error_message = ?, updated_at = ? WHERE id = ?',
        [errorMessage || null, Date.now(), req.params.id],
        'worker'
      );
      res.json({ success: true });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/bot-ops/mm-bots/:id/cancel-orders', async (req: Request, res: Response) => {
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
        'UPDATE mm_bots SET active_open_orders_count = 0, total_bid_exposure = 0, total_ask_exposure = 0, updated_at = ? WHERE id = ?',
        [Date.now(), req.params.id],
        'worker'
      );
      res.json({ success: true, cancelled });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/bot-ops/mm-bots/:id/execute', async (req: Request, res: Response) => {
    try {
      const { prices, fxRate } = req.body || {};
      const snapshot = new SnapshotMarketDataProvider(prices, fxRate);
      const worker = new MMBotWorker(dbMgr, ledgerService, engineManager, snapshot);
      await worker.executeSingleBot(req.params.id);
      res.json({ success: true });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/bot-ops/volume-bots/:id/execute', async (req: Request, res: Response) => {
    try {
      const { prices, fxRate } = req.body || {};
      const snapshot = new SnapshotMarketDataProvider(prices, fxRate);
      const svc = new VolumeExecutionV2Service(dbMgr, ledgerService, engineManager, snapshot);
      const bot = await svc.executeBotCycle(req.params.id);
      await outboxService.enqueue({
        aggregateType: 'VOLUME_BOT',
        aggregateId: bot.id,
        eventType: 'VOLUME_BOT_CYCLE_EXECUTED',
        topic: `vbot:${bot.id}`,
        payload: { botId: bot.id, status: bot.status, executedQtyAtomic: bot.metrics.executedQtyAtomic },
      });
      res.json({ success: true, bot });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // 5. MAINTENANCE WORKER RPC
  // =========================================================================
  router.post('/maintenance/run-cycle', async (_req: Request, res: Response) => {
    try {
      const now = Date.now();
      const reclaimed = await jobQueue.reclaimStaleJobs(now);
      const scheduleTransitions = await listingService.reconcileSchedules(now);
      const prunedJobs = await jobQueue.pruneCompletedJobs(24 * 60 * 60 * 1000, now);
      const prunedOutbox = await outboxService.prunePublished(6 * 60 * 60 * 1000, now);
      const prunedHeartbeats = await heartbeatService.pruneStoppedHeartbeats(60 * 60 * 1000, now);

      // Revoke expired sessions cleanup
      const expiredSessionCutoff = now - 24 * 60 * 60 * 1000;
      const expiredSessions = await dbMgr.queryOne<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM user_sessions WHERE expires_at < ? AND is_revoked = 1',
        [expiredSessionCutoff],
        'worker'
      );
      const cleanedCount = Number(expiredSessions?.cnt || 0);
      if (cleanedCount > 0) {
        await dbMgr.execute('DELETE FROM user_sessions WHERE expires_at < ? AND is_revoked = 1', [expiredSessionCutoff], 'worker');
      }

      // Ledger double-entry invariant check across all recorded entries
      const imbalanceCheck = await dbMgr.queryOne<{ mismatch_count: number }>(
        `SELECT COUNT(*) as mismatch_count FROM (
           SELECT transaction_id
           FROM ledger_entries
           GROUP BY transaction_id
           HAVING SUM(CASE WHEN entry_type = 'DEBIT' THEN amount ELSE 0 END)
               != SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END)
         ) AS imbalanced_txs`,
        [],
        'worker'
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
        ledgerImbalanceCount: Number(imbalanceCheck?.mismatch_count || 0),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
