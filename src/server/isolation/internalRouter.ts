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
      outboxService.enqueue({
        aggregateType: 'ORDER',
        aggregateId: result.orderId,
        eventType: 'ORDER_SUBMITTED',
        topic: `depth:${pairId}`,
        payload: { pairId, orderId: result.orderId, status: result.status, fillsCount: result.fills?.length || 0 },
      });
      dbMgr.saveToFile();
      res.json({ success: true, result });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/engine/cancel-order', async (req: Request, res: Response) => {
    try {
      const { pairId, orderId, userId } = req.body || {};
      const cancelled = await engineManager.cancelOrder(pairId, orderId, userId);
      dbMgr.saveToFile();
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

  router.get('/engine/tickers', (_req: Request, res: Response) => {
    res.json({ success: true, tickers: engineManager.getAllTickers() });
  });

  router.get('/engine/ticker/:pair', (req: Request, res: Response) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      res.json({ success: true, ticker: engineManager.getTicker(pairId) });
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/trades/:pair', (req: Request, res: Response) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const limit = Number(req.query.limit || 50);
      res.json({ success: true, trades: engineManager.getRecentTrades(pairId, limit) });
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/klines/:pair', (req: Request, res: Response) => {
    try {
      const pairId = decodeURIComponent(req.params.pair);
      const interval = String(req.query.interval || '1m') as KlineInterval;
      if (!KlineAggregator.isValidInterval(interval)) {
        return res.status(400).json({ success: false, error: `Invalid interval ${interval}` });
      }
      const limit = Number(req.query.limit || 300);
      const result = engineManager.getFormattedCandles(pairId, interval, { limit });
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  });

  router.get('/engine/balances/:userId', (req: Request, res: Response) => {
    try {
      const balances = ledgerService.getAllBalances(req.params.userId);
      res.json({ success: true, balances });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // 2. DURABLE BOT JOB QUEUE RPC
  // =========================================================================
  router.post('/jobs/enqueue', (req: Request, res: Response) => {
    try {
      const { botId, botType, userId, environment, idempotencyKey, payload, priority, maxRetries, runAtMs } =
        req.body || {};
      if (!botId || !botType || !userId || !idempotencyKey) {
        return res.status(400).json({ success: false, error: 'Missing required job fields' });
      }
      const out = jobQueue.enqueueJob({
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

  router.post('/jobs/claim', (req: Request, res: Response) => {
    try {
      const { workerId, limit, leaseMs, botTypes } = req.body || {};
      if (!workerId) return res.status(400).json({ success: false, error: 'workerId is required' });
      const jobs = jobQueue.claimNextJobs(workerId, Number(limit || 1), leaseMs, botTypes);
      res.json({ success: true, jobs });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/running', (req: Request, res: Response) => {
    try {
      const { workerId, leaseMs } = req.body || {};
      const ok = jobQueue.markRunning(req.params.id, workerId, leaseMs);
      res.json({ success: true, ok });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/extend', (req: Request, res: Response) => {
    try {
      const { workerId, extendMs } = req.body || {};
      const ok = jobQueue.extendLease(req.params.id, workerId, extendMs);
      res.json({ success: true, ok });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/complete', (req: Request, res: Response) => {
    try {
      const { workerId } = req.body || {};
      const job = jobQueue.completeJob(req.params.id, workerId);
      res.json({ success: true, job });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/:id/fail', (req: Request, res: Response) => {
    try {
      const { workerId, reason, retryDelayMs } = req.body || {};
      const job = jobQueue.failJob(req.params.id, workerId, reason || 'Worker execution error', retryDelayMs);
      res.json({ success: true, job });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/release-worker', (req: Request, res: Response) => {
    try {
      const { workerId } = req.body || {};
      const released = jobQueue.releaseWorkerJobs(workerId);
      res.json({ success: true, released });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/jobs/reclaim-stale', (_req: Request, res: Response) => {
    try {
      const result = jobQueue.reclaimStaleJobs();
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/jobs/stats', (_req: Request, res: Response) => {
    res.json({ success: true, stats: jobQueue.getQueueStats() });
  });

  router.get('/jobs/dead-letter', (req: Request, res: Response) => {
    const limit = Number(req.query.limit || 100);
    res.json({ success: true, jobs: jobQueue.listDeadLetterJobs(limit) });
  });

  router.post('/jobs/:id/requeue', (req: Request, res: Response) => {
    const job = jobQueue.requeueDeadLetterJob(req.params.id);
    if (!job) {
      return res.status(404).json({ success: false, error: 'Dead-letter job not found' });
    }
    res.json({ success: true, job });
  });

  // =========================================================================
  // 3. WORKER HEARTBEATS & OBSERVABILITY
  // =========================================================================
  router.post('/workers/heartbeat', (req: Request, res: Response) => {
    try {
      heartbeatService.upsertHeartbeat(req.body);
      res.json({ success: true });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/workers/stopped', (req: Request, res: Response) => {
    try {
      const { workerId } = req.body || {};
      if (workerId) heartbeatService.markStopped(workerId);
      res.json({ success: true });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.get('/workers/status', (_req: Request, res: Response) => {
    res.json({
      success: true,
      heartbeats: heartbeatService.listHeartbeats(),
      queueStats: jobQueue.getQueueStats(),
      outboxStats: outboxService.getStats(),
    });
  });

  // =========================================================================
  // 4. BOT EXECUTION & CONTEXT BRIDGE (BOT WORKER -> TRADING ENGINE)
  // =========================================================================
  router.get('/bot-ops/running', (_req: Request, res: Response) => {
    const mmBots = dbMgr.query<any>('SELECT * FROM mm_bots');
    const volumeBots = dbMgr.query<any>(
      "SELECT * FROM volume_bots WHERE status = 'RUNNING' AND enabled = 1 AND emergency_stopped = 0"
    );
    res.json({ success: true, mmBots, volumeBots });
  });

  router.get('/bot-ops/mm-bots/:id/context', (req: Request, res: Response) => {
    try {
      const bot = dbMgr.queryOne<any>('SELECT * FROM mm_bots WHERE id = ?', [req.params.id]);
      if (!bot) return res.status(404).json({ success: false, error: 'MM bot not found' });
      const targetSymbol = String(bot.target_market_symbol || bot.target_pair || '');
      const normalized = targetSymbol.replace('_', '/');
      const pairRow = dbMgr.queryOne<any>(
        'SELECT * FROM market_pairs WHERE id = ? OR id = ? OR REPLACE(id, "/", "_") = ?',
        [targetSymbol, normalized, targetSymbol]
      );
      let baseBalance = null;
      let quoteBalance = null;
      if (pairRow) {
        baseBalance = ledgerService.getBalance(bot.account_id, pairRow.base_asset);
        quoteBalance = ledgerService.getBalance(bot.account_id, pairRow.quote_asset);
      }
      res.json({ success: true, bot, pairRow, baseBalance, quoteBalance });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/bot-ops/mm-bots/:id/commit', async (req: Request, res: Response) => {
    try {
      const botId = req.params.id;
      const bot = dbMgr.queryOne<any>('SELECT * FROM mm_bots WHERE id = ?', [botId]);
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
        const existingOrders = dbMgr.query<any>(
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
        dbMgr.execute(
          'UPDATE mm_bots SET last_repriced_at = ?, error_message = ?, updated_at = ? WHERE id = ?',
          [now, warning, now, botId]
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

      const activeRow = dbMgr.queryOne<{ cnt: number }>(
        "SELECT COUNT(*) as cnt FROM orders WHERE user_id = ? AND pair_id = ? AND status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED')",
        [accountId || bot.account_id, pairId]
      );

      dbMgr.execute(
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
          activeRow ? activeRow.cnt : placedCount,
          Math.round(totalBidPlacedValue),
          Math.round(totalAskPlacedValue),
          Number(remainingBaseBalance),
          Number(remainingQuoteBalance),
          now,
          lastError,
          now,
          botId,
        ]
      );
      dbMgr.saveToFile();
      res.json({ success: true, placedCount, lastError });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  router.post('/bot-ops/mm-bots/:id/error', (req: Request, res: Response) => {
    const { errorMessage } = req.body || {};
    dbMgr.execute(
      'UPDATE mm_bots SET error_message = ?, updated_at = ? WHERE id = ?',
      [errorMessage || null, Date.now(), req.params.id]
    );
    res.json({ success: true });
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
      dbMgr.execute(
        'UPDATE mm_bots SET active_open_orders_count = 0, total_bid_exposure = 0, total_ask_exposure = 0, updated_at = ? WHERE id = ?',
        [Date.now(), req.params.id]
      );
      dbMgr.saveToFile();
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
      dbMgr.saveToFile();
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
      outboxService.enqueue({
        aggregateType: 'VOLUME_BOT',
        aggregateId: bot.id,
        eventType: 'VOLUME_BOT_CYCLE_EXECUTED',
        topic: `vbot:${bot.id}`,
        payload: { botId: bot.id, status: bot.status, executedQtyAtomic: bot.metrics.executedQtyAtomic },
      });
      dbMgr.saveToFile();
      res.json({ success: true, bot });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // =========================================================================
  // 5. MAINTENANCE WORKER RPC
  // =========================================================================
  router.post('/maintenance/run-cycle', (_req: Request, res: Response) => {
    try {
      const now = Date.now();
      const reclaimed = jobQueue.reclaimStaleJobs(now);
      const scheduleTransitions = listingService.reconcileSchedules(now);
      const prunedJobs = jobQueue.pruneCompletedJobs(24 * 60 * 60 * 1000, now);
      const prunedOutbox = outboxService.prunePublished(6 * 60 * 60 * 1000, now);
      const prunedHeartbeats = heartbeatService.pruneStoppedHeartbeats(60 * 60 * 1000, now);

      // Revoke expired sessions cleanup
      const expiredSessionCutoff = now - 24 * 60 * 60 * 1000;
      const expiredSessions = dbMgr.queryOne<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM user_sessions WHERE expires_at < ? AND is_revoked = 1',
        [expiredSessionCutoff]
      );
      if ((expiredSessions?.cnt || 0) > 0) {
        dbMgr.execute('DELETE FROM user_sessions WHERE expires_at < ? AND is_revoked = 1', [expiredSessionCutoff]);
      }

      // Ledger double-entry invariant check across all recorded entries
      const imbalanceCheck = dbMgr.queryOne<{ mismatch_count: number }>(
        `SELECT COUNT(*) as mismatch_count FROM (
           SELECT transaction_id,
                  SUM(CASE WHEN entry_type = 'DEBIT' THEN amount ELSE 0 END) as debits,
                  SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END) as credits
           FROM ledger_entries
           GROUP BY transaction_id
           HAVING debits != credits
         )`
      );

      dbMgr.saveToFile();

      res.json({
        success: true,
        timestamp: now,
        reclaimed,
        scheduleTransitionsCount: scheduleTransitions.length,
        prunedJobs,
        prunedOutbox,
        prunedHeartbeats,
        cleanedSessions: expiredSessions?.cnt || 0,
        ledgerImbalanceCount: imbalanceCheck?.mismatch_count || 0,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
