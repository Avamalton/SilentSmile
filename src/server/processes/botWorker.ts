import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventLoopMonitor } from '../isolation/eventLoopMonitor';
import {
  InternalHttpClient,
  MarketDataProxyBridge,
  TradingEngineRpcClient,
  parseValidHttpUrl,
} from '../isolation/serviceClients';
import { BotJobRow } from '../db/types';
import { buildQuantBotLadder, resolveReferencePriceFromAggregate } from '../../simulation/quantLadder';
import { MMConsoleBot } from '../../simulation/mmConsoleTypes';

export interface BotWorkerHandle {
  workerId: string;
  port: number;
  stop: () => Promise<void>;
}

function parseJsonSafe(val: any): any {
  if (!val) return {};
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return {};
  }
}

export async function startBotWorker(options?: {
  port?: number;
  tradingEngineUrl?: string;
  marketDataWorkerUrl?: string;
  concurrencyLimit?: number;
  pollIntervalMs?: number;
}): Promise<BotWorkerHandle> {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `botw_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  const requestedPort = options?.port ?? Number(process.env.BOT_WORKER_PORT ?? process.env.PORT ?? 3003);
  const tradingEngineUrl = parseValidHttpUrl(options?.tradingEngineUrl || process.env.TRADING_ENGINE_URL) || 'http://127.0.0.1:3000';
  const marketDataUrl = parseValidHttpUrl(options?.marketDataWorkerUrl || process.env.MARKET_DATA_WORKER_URL) || 'http://127.0.0.1:3002';
  const concurrencyLimit = Math.max(1, options?.concurrencyLimit ?? Number(process.env.BOT_WORKER_CONCURRENCY || 4));
  const pollIntervalMs = Math.max(250, options?.pollIntervalMs ?? Number(process.env.BOT_POLL_INTERVAL_MS || 500));
  const leaseMs = Math.max(5000, Number(process.env.BOT_JOB_LEASE_MS || 15_000));

  const monitor = new EventLoopMonitor(20);
  const engineRpc = new TradingEngineRpcClient(tradingEngineUrl, 'bot-worker');
  const engineHttp = new InternalHttpClient(tradingEngineUrl, 'bot-worker', 10_000);
  const marketBridge = new MarketDataProxyBridge(marketDataUrl, 'bot-worker');
  marketBridge.start();

  let isDraining = false;
  const activeJobPromises = new Set<Promise<void>>();
  const mmLastRunTimes = new Map<string, number>();

  const processMmBotJob = async (job: BotJobRow): Promise<void> => {
    const ctx = await engineHttp.request<{
      success: boolean;
      bot: any;
      pairRow: any;
      baseBalance: { available: number; total: number } | null;
      quoteBalance: { available: number; total: number } | null;
    }>('GET', `/internal/bot-ops/mm-bots/${encodeURIComponent(job.bot_id)}/context`);

    const row = ctx.bot;
    if (!row || row.status !== 'RUNNING') return;

    const bot: MMConsoleBot = {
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
      minRepriceIntervalMs: row.min_reprice_interval_ms ?? 2000,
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
      createdBy: row.created_by || 'admin',
      createdAt: row.created_at || Date.now(),
      updatedAt: row.updated_at || Date.now(),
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
    const maxDelay = Math.max(minDelay, bot.depthConfig?.delayMaxMs ?? Math.max(minDelay, 4000));
    const randomizedDelay =
      maxDelay > minDelay ? minDelay + Math.floor(Math.random() * (maxDelay - minDelay)) : minDelay;
    if (lastRun > 0 && now - lastRun < randomizedDelay) {
      return;
    }
    mmLastRunTimes.set(bot.id, now);

    const refSymbol = bot.mapping?.referenceMarketSymbol || 'BTCUSDT';
    const refProvider = bot.mapping?.referenceProvider || 'aggregated';
    const refAgg = marketBridge.getAggregatedPrice(refSymbol);
    const refCurrent = resolveReferencePriceFromAggregate(refAgg, refProvider);
    if (!refAgg || refCurrent <= 0) {
      await engineHttp.request('POST', `/internal/bot-ops/mm-bots/${encodeURIComponent(bot.id)}/error`, {
        errorMessage: `Waiting for live ${refProvider} WS feed (${refSymbol})`,
      });
      return;
    }

    const pairRow = ctx.pairRow;
    if (!pairRow || !pairRow.is_active) {
      await engineHttp.request('POST', `/internal/bot-ops/mm-bots/${encodeURIComponent(bot.id)}/error`, {
        errorMessage: `Market pair ${bot.targetMarketSymbol} inactive or missing`,
      });
      return;
    }

    const fxRate = marketBridge.getFxRate();
    const basePrec = pairRow.base_precision !== undefined && pairRow.base_precision !== null ? Number(pairRow.base_precision) : 8;
    const quotePrec = pairRow.quote_precision !== undefined && pairRow.quote_precision !== null ? Number(pairRow.quote_precision) : 0;
    let remainingBaseBalance = (ctx.baseBalance?.available || 0) / Math.pow(10, basePrec);
    let remainingQuoteBalance = (ctx.quoteBalance?.available || 0) / Math.pow(10, quotePrec);
    const maxInventoryBase = bot.riskProfile?.maxInventoryBase ?? 1000;

    // CPU-bound quantitative ladder computation runs strictly inside bot-worker
    const ladder = buildQuantBotLadder({
      bot,
      refCurrent,
      fxRateIdr: fxRate.usdtIdrRate || 16250,
      pairLastPrice: pairRow.last_price || 1000000000,
      amountDecimals: basePrec,
      priceDecimals: quotePrec,
      deterministic: false,
    });

    const bidOrders: Array<{ priceAtomic: number; amountAtomic: number; notionalHuman: number }> = [];
    const askOrders: Array<{ priceAtomic: number; amountAtomic: number; notionalHuman: number }> = [];
    let warning: string | null = ladder.warning || null;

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
          notionalHuman: orderValue,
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
          notionalHuman: askLevel.price * askLevel.quantity,
        });
        remainingBaseBalance -= askLevel.quantity;
      }
    }

    await engineHttp.request('POST', `/internal/bot-ops/mm-bots/${encodeURIComponent(bot.id)}/commit`, {
      pairId: pairRow.id,
      accountId: bot.accountId,
      antiStackingActive: bot.riskProfile?.antiStackingActive ?? true,
      dryRun: bot.dryRun,
      bidOrders,
      askOrders,
      warning,
      remainingBaseBalance,
      remainingQuoteBalance,
    });
  };

  const processJob = async (job: BotJobRow): Promise<void> => {
    try {
      const ok = await engineRpc.markJobRunning(job.id, workerId, leaseMs);
      if (!ok) return;

      if (job.bot_type === 'MM_BOT_TICK') {
        await processMmBotJob(job);
      } else if (job.bot_type === 'VOLUME_BOT_TICK') {
        await engineRpc.executeRemoteVolumeBotTick(
          job.bot_id,
          marketBridge.getAllAggregatedPrices(),
          marketBridge.getFxRate()
        );
      }

      await engineRpc.completeJob(job.id, workerId);
    } catch (err: any) {
      await engineRpc.failJob(job.id, workerId, err?.message || 'Bot job failed', 1000).catch(() => {});
    }
  };

  // Enqueues idempotent tick jobs for RUNNING MM bots & Volume bots up to queue depth limits
  const enqueueScheduledBotTicks = async (): Promise<void> => {
    if (isDraining) return;
    try {
      const snapshot = await engineRpc.listRunningBotsSnapshot();
      const now = Date.now();
      const tickBucket = Math.floor(now / 1000);

      for (const mmBot of snapshot.mmBots || []) {
        if (mmBot.status === 'RUNNING' || (mmBot.active_open_orders_count || 0) > 0) {
          await engineRpc
            .enqueueJob({
              botId: mmBot.id,
              botType: 'MM_BOT_TICK',
              userId: mmBot.account_id || 'usr_mm_01',
              idempotencyKey: `mm_tick_${mmBot.id}_${tickBucket}`,
              priority: 50,
              maxRetries: 2,
            })
            .catch(() => {});
        }
      }

      for (const vBot of snapshot.volumeBots || []) {
        const checkpoint = parseJsonSafe(vBot.checkpoint_json);
        if ((checkpoint.nextScheduledAt || 0) > now || (checkpoint.cooldownUntil || 0) > now) {
          continue;
        }
        await engineRpc
          .enqueueJob({
            botId: vBot.id,
            botType: 'VOLUME_BOT_TICK',
            userId: vBot.account_id,
            environment: vBot.environment,
            idempotencyKey: `vbot_tick_${vBot.id}_${tickBucket}`,
            priority: 40,
            maxRetries: 3,
          })
          .catch(() => {});
      }
    } catch {}
  };

  const pollAndExecute = async (): Promise<void> => {
    if (isDraining) return;
    const availableSlots = concurrencyLimit - activeJobPromises.size;
    if (availableSlots <= 0) return;

    try {
      const jobs = await engineRpc.claimJobs(workerId, availableSlots, leaseMs, ['MM_BOT_TICK', 'VOLUME_BOT_TICK']);
      for (const job of jobs) {
        if (isDraining) {
          await engineRpc.releaseWorkerJobs(workerId).catch(() => {});
          break;
        }
        const p = processJob(job).finally(() => {
          activeJobPromises.delete(p);
        });
        activeJobPromises.add(p);
      }
    } catch {}
  };

  const schedulerInterval = setInterval(() => {
    void enqueueScheduledBotTicks();
  }, 1000);

  const consumerInterval = setInterval(() => {
    void pollAndExecute();
  }, pollIntervalMs);

  const pushHeartbeat = async (status: 'HEALTHY' | 'DRAINING' | 'STOPPED' = 'HEALTHY') => {
    try {
      const t = monitor.sample();
      await engineRpc.sendHeartbeat({
        workerId,
        serviceRole: 'bot-worker',
        pid: process.pid,
        status,
        cpuPct: t.cpuPct,
        eventLoopLagMs: t.eventLoopLagMeanMs,
        eventLoopLagP99Ms: t.eventLoopLagP99Ms,
        memoryRssMb: t.memoryRssMb,
        heapUsedMb: t.heapUsedMb,
        activeJobs: activeJobPromises.size,
        concurrencyLimit,
        startedAt,
      });
    } catch {}
  };

  void pushHeartbeat('HEALTHY');
  const heartbeatInterval = setInterval(() => {
    void pushHeartbeat(isDraining ? 'DRAINING' : 'HEALTHY');
  }, 5000);

  // Health/liveness server for Docker ECS healthcheck
  const app = express();
  app.get('/health', (_req, res) => {
    const t = monitor.sample();
    res.json({
      status: isDraining ? 'DRAINING' : 'UP',
      serviceRole: 'bot-worker',
      workerId,
      pid: process.pid,
      activeJobs: activeJobPromises.size,
      concurrencyLimit,
      cpuPct: t.cpuPct,
      eventLoopLagMs: t.eventLoopLagMeanMs,
      memoryRssMb: t.memoryRssMb,
    });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(requestedPort, '0.0.0.0', () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  console.log(
    `[BotWorker] Isolated bot-worker (${workerId}) running with concurrency=${concurrencyLimit}, health on :${actualPort}`
  );
  if (typeof process.send === 'function') {
    process.send({ type: 'ready', role: 'bot-worker', workerId, port: actualPort });
  }

  const stop = async () => {
    isDraining = true;
    clearInterval(schedulerInterval);
    clearInterval(consumerInterval);
    clearInterval(heartbeatInterval);

    await pushHeartbeat('DRAINING');
    if (activeJobPromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(activeJobPromises)),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
      ]);
    }
    await engineRpc.releaseWorkerJobs(workerId).catch(() => {});
    await engineRpc.markWorkerStopped(workerId).catch(() => {});
    marketBridge.stop();
    monitor.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { workerId, port: actualPort, stop };
}

const isDirectMain = process.argv[1] && process.argv[1].endsWith('botWorker.ts');
if (isDirectMain) {
  let handle: BotWorkerHandle | null = null;
  startBotWorker()
    .then((h) => {
      handle = h;
    })
    .catch((err) => {
      console.error('[BotWorker] Fatal startup error:', err);
      process.exit(1);
    });

  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
