import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { BinanceWsHandler } from '../workers/binanceWsHandler';
import { BybitWsHandler } from '../workers/bybitWsHandler';
import { PriceAggregatorWorker } from '../workers/priceAggregatorWorker';
import { EventLoopMonitor } from '../isolation/eventLoopMonitor';
import { requireInternalAuth, verifyInternalSignature } from '../isolation/internalAuth';
import { InternalHttpClient, parseValidHttpUrl } from '../isolation/serviceClients';

export interface MarketDataWorkerHandle {
  port: number;
  url: string;
  stop: () => Promise<void>;
}

export async function startMarketDataWorker(options?: { port?: number; tradingEngineUrl?: string }): Promise<MarketDataWorkerHandle> {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `mdw_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  const requestedPort = options?.port ?? Number(process.env.MARKET_DATA_PORT ?? process.env.PORT ?? 3002);
  const tradingEngineUrl = parseValidHttpUrl(options?.tradingEngineUrl || process.env.TRADING_ENGINE_URL);

  const monitor = new EventLoopMonitor(20);
  const binanceHandler = new BinanceWsHandler();
  const bybitHandler = new BybitWsHandler();
  const priceAggregator = new PriceAggregatorWorker(binanceHandler, bybitHandler);
  priceAggregator.start();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    const t = monitor.sample();
    res.json({
      status: 'UP',
      serviceRole: 'market-data-worker',
      workerId,
      pid: process.pid,
      cpuPct: t.cpuPct,
      eventLoopLagMs: t.eventLoopLagMeanMs,
      memoryRssMb: t.memoryRssMb,
      feedHealth: priceAggregator.getFeedHealth(),
    });
  });

  const internalRouter = express.Router();
  internalRouter.use(requireInternalAuth);

  internalRouter.get('/snapshot', (_req, res) => {
    res.json({
      success: true,
      feedHealth: priceAggregator.getFeedHealth(),
      aggregatedPrices: priceAggregator.getAllAggregatedPrices(),
      fxRate: priceAggregator.getFxRate(),
    });
  });

  internalRouter.get('/price/:symbol', (req, res) => {
    const sym = decodeURIComponent(req.params.symbol);
    const price = priceAggregator.getAggregatedPrice(sym);
    res.json({ success: true, price: price || null });
  });

  internalRouter.post('/fx-rate/refresh', async (req, res) => {
    try {
      const fxRate = await priceAggregator.refreshUsdtFromCoinGecko(Boolean(req.body?.force));
      res.json({ success: true, fxRate });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  internalRouter.post('/fx-rate', (req, res) => {
    const { rate, source, updatedBy } = req.body || {};
    priceAggregator.setFxRate(Number(rate), source || 'MANUAL_ADMIN', updatedBy || 'admin');
    res.json({ success: true, fxRate: priceAggregator.getFxRate() });
  });

  app.use('/internal/feeds', internalRouter);

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();

  server.on('upgrade', (request, socket, head) => {
    const reqUrl = request.url || '/';
    if (!reqUrl.startsWith('/internal/feeds/ws')) {
      socket.destroy();
      return;
    }

    const role = String(request.headers['x-internal-service-role'] || '');
    const timestamp = String(request.headers['x-internal-timestamp'] || '');
    const signature = String(request.headers['x-internal-signature'] || '');
    const ok =
      Boolean(role && timestamp && signature) &&
      verifyInternalSignature({
        role,
        timestamp,
        method: 'GET',
        urlPath: reqUrl,
        bodyStr: '',
        signature,
      });

    if (!ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      clients.add(ws);
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
    });
  });

  const broadcastInternal = (payload: any) => {
    if (clients.size === 0) return;
    const raw = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(raw);
        } catch {}
      }
    }
  };

  priceAggregator.onPriceUpdate((agg) => {
    broadcastInternal({
      type: 'price_update',
      price: agg,
      feedHealth: priceAggregator.getFeedHealth(),
    });
  });

  priceAggregator.onAggregatesCleared((evt) => {
    broadcastInternal({
      type: 'aggregates_cleared',
      clearedSymbols: evt.symbols,
      provider: evt.provider,
      feedHealth: priceAggregator.getFeedHealth(),
    });
  });

  const engineHttp = tradingEngineUrl ? new InternalHttpClient(tradingEngineUrl, 'market-data-worker', 3000) : null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  if (engineHttp) {
    const pushHeartbeat = async (status: 'HEALTHY' | 'STOPPED' = 'HEALTHY') => {
      try {
        const t = monitor.sample();
        await engineHttp.request('POST', '/internal/workers/heartbeat', {
          workerId,
          serviceRole: 'market-data-worker',
          pid: process.pid,
          status,
          cpuPct: t.cpuPct,
          eventLoopLagMs: t.eventLoopLagMeanMs,
          eventLoopLagP99Ms: t.eventLoopLagP99Ms,
          memoryRssMb: t.memoryRssMb,
          heapUsedMb: t.heapUsedMb,
          activeJobs: priceAggregator.getAllAggregatedPrices().length,
          concurrencyLimit: 1,
          startedAt,
          meta: { feedHealth: priceAggregator.getFeedHealth() },
        });
      } catch {}
    };
    void pushHeartbeat('HEALTHY');
    heartbeatTimer = setInterval(() => void pushHeartbeat('HEALTHY'), 5000);
  }

  await new Promise<void>((resolve) => {
    server.listen(requestedPort, '0.0.0.0', () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const url = `http://127.0.0.1:${actualPort}`;
  console.log(`[MarketDataWorker] Isolated worker (${workerId}) listening on ${url}`);

  if (typeof process.send === 'function') {
    process.send({ type: 'ready', role: 'market-data-worker', port: actualPort, url });
  }

  const stop = async () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    priceAggregator.stop();
    monitor.stop();
    if (engineHttp) {
      try {
        await engineHttp.request('POST', '/internal/workers/stopped', { workerId });
      } catch {}
    }
    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {}
    }
    clients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { port: actualPort, url, stop };
}

const isDirectMain = process.argv[1] && process.argv[1].endsWith('marketDataWorker.ts');
if (isDirectMain) {
  let handle: MarketDataWorkerHandle | null = null;
  startMarketDataWorker()
    .then((h) => {
      handle = h;
    })
    .catch((err) => {
      console.error('[MarketDataWorker] Fatal startup error:', err);
      process.exit(1);
    });

  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
