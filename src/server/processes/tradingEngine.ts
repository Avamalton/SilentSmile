import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import cookieParser from 'cookie-parser';
import { WebSocketServer, WebSocket } from 'ws';
import { dbManager } from '../db/database';
import { runMigrations } from '../db/migrations';
import { AuthService } from '../auth/authService';
import { LedgerService } from '../ledger/ledgerService';
import { EngineManager } from '../engine/engineManager';
import { KycService } from '../kyc/kycService';
import { WalletService } from '../wallet/walletService';
import { ApiKeyService } from '../api/apiKeyService';
import { ComplianceService } from '../compliance/complianceService';
import { MetricsCollector } from '../observability/metrics';
import { createApiRouter } from '../routes';
import { createInternalRouter } from '../isolation/internalRouter';
import { BotJobQueueService } from '../isolation/botJobQueueService';
import { WorkerHeartbeatService } from '../isolation/workerHeartbeatService';
import { OutboxService } from '../isolation/outboxService';
import { MarketDataProxyBridge, parseValidHttpUrl } from '../isolation/serviceClients';
import { verifyInternalSignature } from '../isolation/internalAuth';
import { seedDefaultAccounts } from './seedDefaults';

export interface TradingEngineHandle {
  port: number;
  stop: () => Promise<void>;
}

/**
 * Authoritative Trading Engine Process (`SERVICE_ROLE=trading-engine`):
 * - Owns MatchingEngine, CLOB OrderBook state, KlineAggregator, double-entry LedgerService
 * - Exposes HMAC-authenticated /internal/* RPC + /internal/ws event stream
 * - Zero bot strategy loops, zero Binance/Bybit WS feeds, zero CoinGecko polling
 */
export async function startTradingEngine(options?: { port?: number }): Promise<TradingEngineHandle> {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `engine_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  const PORT = options?.port ?? Number(process.env.TRADING_ENGINE_PORT ?? process.env.PORT ?? 3001);
  const marketDataUrl = parseValidHttpUrl(process.env.MARKET_DATA_WORKER_URL);

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  await dbManager.initialize();
  await runMigrations(dbManager);

  const authService = new AuthService(dbManager);
  const ledgerService = new LedgerService(dbManager);
  const kycService = new KycService(dbManager);
  const walletService = new WalletService(dbManager, ledgerService, kycService);
  const apiKeyService = new ApiKeyService(dbManager);
  const complianceService = new ComplianceService(dbManager);
  const metricsCollector = new MetricsCollector(dbManager, 'trading-engine');
  const engineManager = EngineManager.getInstance(dbManager, ledgerService);
  await engineManager.initialize();

  await seedDefaultAccounts(dbManager, authService, ledgerService);

  const jobQueue = new BotJobQueueService(dbManager);
  const heartbeatService = new WorkerHeartbeatService(dbManager);
  const outboxService = new OutboxService(dbManager);

  let marketBridge: MarketDataProxyBridge | undefined;
  if (marketDataUrl) {
    marketBridge = new MarketDataProxyBridge(marketDataUrl, 'trading-engine');
    marketBridge.start();
  }

  const server = http.createServer(app);
  const internalWss = new WebSocketServer({ noServer: true });
  const internalClients = new Set<WebSocket>();

  server.on('upgrade', (request, socket, head) => {
    const reqUrl = request.url || '/';
    if (!reqUrl.startsWith('/internal/ws')) {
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

    internalWss.handleUpgrade(request, socket, head, (ws) => {
      internalClients.add(ws);
      ws.on('close', () => internalClients.delete(ws));
      ws.on('error', () => internalClients.delete(ws));
    });
  });

  engineManager.setBroadcastHandler((topic, data) => {
    if (internalClients.size === 0) return;
    const raw = JSON.stringify({ topic, data });
    for (const ws of internalClients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(raw);
        } catch {}
      }
    }
  });

  app.get('/health', async (_req, res) => {
    try {
      res.json(await metricsCollector.getHealth());
    } catch (err: any) {
      res.status(500).json({ status: 'DOWN', error: err.message });
    }
  });
  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    res.send(await metricsCollector.getPrometheusMetrics());
  });

  app.use(
    '/internal',
    createInternalRouter({
      dbMgr: dbManager,
      ledgerService,
      engineManager,
      jobQueue,
      heartbeatService,
      outboxService,
      marketDataProvider: marketBridge,
    })
  );

  app.use(
    '/api',
    createApiRouter(
      dbManager,
      authService,
      ledgerService,
      engineManager,
      kycService,
      walletService,
      apiKeyService,
      complianceService,
      metricsCollector,
      {
        marketDataProvider: marketBridge,
        jobQueue,
        heartbeatService,
        outboxService,
      }
    )
  );

  const pushHeartbeat = async (status: 'HEALTHY' | 'STOPPED' = 'HEALTHY') => {
    try {
      const t = metricsCollector.getTelemetrySnapshot();
      await heartbeatService.upsertHeartbeat({
        workerId,
        serviceRole: 'trading-engine',
        status,
        cpuPct: t.cpuPct,
        eventLoopLagMs: t.eventLoopLagMeanMs,
        eventLoopLagP99Ms: t.eventLoopLagP99Ms,
        memoryRssMb: t.memoryRssMb,
        heapUsedMb: t.heapUsedMb,
        activeJobs: 0,
        concurrencyLimit: 1,
        startedAt,
      });
    } catch {}
  };
  await pushHeartbeat('HEALTHY');
  const heartbeatTimer = setInterval(() => void pushHeartbeat('HEALTHY'), 5000);

  await new Promise<void>((resolve) => {
    server.listen(PORT, '0.0.0.0', () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  console.log(`[TradingEngine] Authoritative engine running on http://0.0.0.0:${actualPort}`);

  const stop = async () => {
    clearInterval(heartbeatTimer);
    await heartbeatService.markStopped(workerId).catch(() => {});
    marketBridge?.stop();
    for (const ws of internalClients) {
      try {
        ws.terminate();
      } catch {}
    }
    internalClients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await dbManager.close().catch(() => {});
  };

  return { port: actualPort, stop };
}

const isDirectMain = process.argv[1] && process.argv[1].endsWith('tradingEngine.ts');
if (isDirectMain) {
  let handle: TradingEngineHandle | null = null;
  startTradingEngine()
    .then((h) => {
      handle = h;
    })
    .catch((err) => {
      console.error('[TradingEngine] Fatal startup error:', err);
      process.exit(1);
    });

  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
