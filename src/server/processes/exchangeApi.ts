import 'dotenv/config';
import express, { Request, Response } from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fork, ChildProcess } from 'node:child_process';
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
import { MarketDataProxyBridge, TradingEngineRpcClient, parseValidHttpUrl } from '../isolation/serviceClients';
import { EventLoopMonitor } from '../isolation/eventLoopMonitor';
import { buildInternalAuthHeaders, getInternalServiceSecret } from '../isolation/internalAuth';
import { seedDefaultAccounts } from './seedDefaults';
import { ServiceRole } from '../db/types';

function createWsGateway(server: http.Server, enableViteHmr: boolean) {
  const wss = new WebSocketServer({ noServer: true });
  const clientSubscriptions = new Map<WebSocket, Set<string>>();

  wss.on('error', (err) => {
    console.error('[WebSocketServer] Error:', err.message);
  });

  server.on('upgrade', (request, socket, head) => {
    const reqUrl = request.url || '/';
    if (reqUrl === '/ws' || reqUrl.startsWith('/ws?')) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else if (process.env.NODE_ENV === 'production' || !enableViteHmr) {
      socket.destroy();
    }
  });

  wss.on('connection', (ws: WebSocket) => {
    clientSubscriptions.set(ws, new Set());
    ws.on('error', (err) => console.error('[WebSocketClient] Error:', err.message));
    ws.on('message', (message: any) => {
      try {
        const data = JSON.parse(message.toString());
        if (data.action === 'subscribe' && data.topic) {
          clientSubscriptions.get(ws)?.add(data.topic);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ event: 'subscribed', topic: data.topic }));
          }
        } else if (data.action === 'unsubscribe' && data.topic) {
          clientSubscriptions.get(ws)?.delete(data.topic);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ event: 'unsubscribed', topic: data.topic }));
          }
        } else if (data.action === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ event: 'pong', timestamp: Date.now() }));
          }
        }
      } catch {}
    });
    ws.on('close', () => clientSubscriptions.delete(ws));
  });

  const broadcastWsTopic = (topic: string, data: any) => {
    const payload = JSON.stringify({ topic, data });
    for (const [ws, topics] of clientSubscriptions.entries()) {
      if (ws.readyState === WebSocket.OPEN && topics.has(topic)) {
        try {
          ws.send(payload);
        } catch {}
      }
    }
  };

  return { wss, broadcastWsTopic };
}

function attachEngineStreamRelay(tradingEngineUrl: string, broadcastWsTopic: (topic: string, data: any) => void) {
  let ws: WebSocket | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const wsUrl = tradingEngineUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/internal/ws';

  const connect = () => {
    if (stopped) return;
    try {
      const headers = buildInternalAuthHeaders('exchange-api', 'GET', '/internal/ws');
      ws = new WebSocket(wsUrl, { headers });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.topic) {
            broadcastWsTopic(msg.topic, msg.data);
          }
        } catch {}
      });
      ws.on('close', () => {
        ws = null;
        if (!stopped && !timer) {
          timer = setTimeout(() => {
            timer = null;
            connect();
          }, 1500);
        }
      });
      ws.on('error', () => {});
    } catch {
      if (!stopped && !timer) {
        timer = setTimeout(() => {
          timer = null;
          connect();
        }, 2000);
      }
    }
  };

  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (ws) {
      try {
        ws.terminate();
      } catch {}
    }
  };
}

function spawnIsolatedChildWorker(
  role: Exclude<ServiceRole, 'exchange-api' | 'trading-engine' | 'all'>,
  extraEnv: Record<string, string>
): Promise<{ child: ChildProcess; readyMsg: any }> {
  return new Promise((resolve) => {
    const serverEntry = fs.existsSync(path.resolve(process.cwd(), 'server-dist.mjs')) && process.env.npm_lifecycle_event !== 'dev'
      ? path.resolve(process.cwd(), 'server-dist.mjs')
      : path.resolve(process.cwd(), 'server.ts');

    const child = fork(serverEntry, [], {
      env: {
        ...process.env,
        ...extraEnv,
        SERVICE_ROLE: role,
        ISOLATED_CHILD: '1',
      },
      stdio: 'inherit',
    });

    const timeout = setTimeout(() => resolve({ child, readyMsg: null }), 5000);
    child.on('message', (msg: any) => {
      if (msg && msg.type === 'ready') {
        clearTimeout(timeout);
        resolve({ child, readyMsg: msg });
      }
    });
    child.on('error', () => {
      clearTimeout(timeout);
      resolve({ child, readyMsg: null });
    });
  });
}

async function mountFrontendMiddleware(app: express.Express, server: http.Server, enableViteHmr: boolean) {
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: enableViteHmr ? { server } : false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/internal')) {
        next();
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }
}

/**
 * Exchange API Process (`SERVICE_ROLE=exchange-api`):
 * - Express HTTP edge + User Auth + WebSocket /ws gateway + SPA serving
 * - ZERO bot strategy loops, ZERO Binance/Bybit WS feeds, ZERO CoinGecko polling
 */
export async function startExchangeApi() {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `api_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  const PORT = Number(process.env.PORT) || 3000;
  const externalTradingEngineUrl = parseValidHttpUrl(process.env.TRADING_ENGINE_URL);
  const externalMarketDataUrl = parseValidHttpUrl(process.env.MARKET_DATA_WORKER_URL);
  const enableViteHmr = process.env.ENABLE_HMR === 'true' && process.env.DISABLE_HMR !== 'true';
  const sharedInternalSecret = getInternalServiceSecret();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  const server = http.createServer(app);
  const { wss, broadcastWsTopic } = createWsGateway(server, enableViteHmr);

  // =========================================================================
  // MODE A: DISTRIBUTED MULTI-CONTAINER ECS (TRADING_ENGINE_URL configured)
  // =========================================================================
  if (externalTradingEngineUrl) {
    const monitor = new EventLoopMonitor(20);
    const engineRpc = new TradingEngineRpcClient(externalTradingEngineUrl, 'exchange-api');
    const marketBridge = new MarketDataProxyBridge(
      externalMarketDataUrl || externalTradingEngineUrl,
      'exchange-api'
    );
    marketBridge.onPriceUpdate((agg) => {
      broadcastWsTopic('mm:feeds', {
        price: agg,
        feedHealth: marketBridge.getFeedHealth(),
      });
      broadcastWsTopic(`price_feed:${agg.symbol}`, agg);
    });
    marketBridge.onAggregatesCleared((evt) => {
      broadcastWsTopic('mm:feeds', {
        clearedSymbols: evt.symbols,
        provider: evt.provider,
        feedHealth: marketBridge.getFeedHealth(),
      });
    });
    marketBridge.start();

    const stopEngineRelay = attachEngineStreamRelay(externalTradingEngineUrl, broadcastWsTopic);

    const pushHeartbeat = async (status: 'HEALTHY' | 'STOPPED' = 'HEALTHY') => {
      try {
        const t = monitor.sample();
        await engineRpc.sendHeartbeat({
          workerId,
          serviceRole: 'exchange-api',
          pid: process.pid,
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
    void pushHeartbeat('HEALTHY');
    const hbTimer = setInterval(() => void pushHeartbeat('HEALTHY'), 5000);

    app.get('/api/health', async (_req: Request, res: Response) => {
      const t = monitor.sample();
      try {
        const engineRes = await fetch(`${externalTradingEngineUrl.replace(/\/+$/, '')}/health`);
        const engineHealth = await engineRes.json();
        res.json({
          ...engineHealth,
          gateway: {
            serviceRole: 'exchange-api',
            workerId,
            pid: process.pid,
            cpuPct: t.cpuPct,
            eventLoopLagMs: t.eventLoopLagMeanMs,
            memoryRssMb: t.memoryRssMb,
          },
        });
      } catch (err: any) {
        res.status(503).json({
          status: 'DEGRADED',
          serviceRole: 'exchange-api',
          error: `Trading engine unreachable: ${err.message}`,
          eventLoop: { lagMeanMs: t.eventLoopLagMeanMs, lagP99Ms: t.eventLoopLagP99Ms },
        });
      }
    });

    app.get('/api/metrics', async (_req: Request, res: Response) => {
      const t = monitor.sample();
      let upstream = '';
      try {
        const r = await fetch(`${externalTradingEngineUrl.replace(/\/+$/, '')}/metrics`);
        upstream = await r.text();
      } catch {}
      res.setHeader('Content-Type', 'text/plain; version=0.0.4');
      res.send(
        `${upstream}# HELP api_gateway_eventloop_lag_ms Exchange API event loop mean delay in ms\n# TYPE api_gateway_eventloop_lag_ms gauge\napi_gateway_eventloop_lag_ms ${t.eventLoopLagMeanMs}\n`
      );
    });

    app.get('/api/mm/feeds/live', (_req: Request, res: Response) => {
      res.json({
        success: true,
        isRunning: true,
        feedHealth: marketBridge.getFeedHealth(),
        aggregatedPrices: marketBridge.getAllAggregatedPrices(),
      });
    });

    // Forward all other /api/* requests cleanly to authoritative Trading Engine over private network
    app.use('/api', async (req: Request, res: Response) => {
      try {
        const targetUrl = `${externalTradingEngineUrl.replace(/\/+$/, '')}${req.originalUrl}`;
        const forwardHeaders: Record<string, string> = {};
        if (req.headers.authorization) forwardHeaders.authorization = String(req.headers.authorization);
        if (req.headers.cookie) forwardHeaders.cookie = String(req.headers.cookie);
        if (req.headers['content-type']) forwardHeaders['content-type'] = String(req.headers['content-type']);
        if (req.headers['x-forwarded-proto']) forwardHeaders['x-forwarded-proto'] = String(req.headers['x-forwarded-proto']);
        if (req.ip) forwardHeaders['x-forwarded-for'] = req.ip;

        const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
        const upstreamRes = await fetch(targetUrl, {
          method: req.method,
          headers: forwardHeaders,
          body: hasBody && req.body !== undefined ? JSON.stringify(req.body) : undefined,
        });

        const setCookieHeader = upstreamRes.headers.get('set-cookie');
        if (setCookieHeader) {
          res.setHeader('set-cookie', setCookieHeader);
        }
        const contentType = upstreamRes.headers.get('content-type') || 'application/json';
        res.setHeader('content-type', contentType);
        const bodyText = await upstreamRes.text();
        res.status(upstreamRes.status).send(bodyText);
      } catch (err: any) {
        res.status(502).json({ success: false, error: `Trading engine proxy error: ${err.message}` });
      }
    });

    await mountFrontendMiddleware(app, server, enableViteHmr);

    server.listen(PORT, '0.0.0.0', () => {
      console.log(`[ExchangeAPI] Isolated API Edge running on http://0.0.0.0:${PORT} -> Engine(${externalTradingEngineUrl})`);
    });

    const shutdown = async () => {
      clearInterval(hbTimer);
      stopEngineRelay();
      marketBridge.stop();
      monitor.stop();
      await engineRpc.markWorkerStopped(workerId).catch(() => {});
      for (const client of wss.clients) {
        try { client.terminate(); } catch {}
      }
      wss.close();
      (server as any).closeAllConnections?.();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    return;
  }

  // =========================================================================
  // MODE B: SINGLE-NODE SUPERVISED ISOLATED MODE (local dev / port 3000)
  // Exchange API stays responsive on :3000 while Market Data, Bot Worker, and
  // Maintenance Worker execute inside separate isolated OS child processes!
  // =========================================================================
  await dbManager.initialize();
  await runMigrations(dbManager);

  const authService = new AuthService(dbManager);
  const ledgerService = new LedgerService(dbManager);
  const kycService = new KycService(dbManager);
  const walletService = new WalletService(dbManager, ledgerService, kycService);
  const apiKeyService = new ApiKeyService(dbManager);
  const complianceService = new ComplianceService(dbManager);
  const metricsCollector = new MetricsCollector(dbManager, 'exchange-api');
  const engineManager = EngineManager.getInstance(dbManager, ledgerService);
  await engineManager.initialize();

  await seedDefaultAccounts(dbManager, authService, ledgerService);

  const jobQueue = new BotJobQueueService(dbManager);
  const heartbeatService = new WorkerHeartbeatService(dbManager);
  const outboxService = new OutboxService(dbManager);

  // Wire EngineManager WS broadcasts
  engineManager.setBroadcastHandler(broadcastWsTopic);

  // Use remote MarketDataProxyBridge connected to isolated market-data-worker child process
  const spawnWorkers = process.env.SPAWN_ISOLATED_WORKERS !== 'false';
  const childProcesses: ChildProcess[] = [];
  let marketBridge: MarketDataProxyBridge | undefined;

  if (spawnWorkers) {
    // Ephemeral port 0 avoids port collisions during rapid dev restarts
    const mdPort = process.env.MARKET_DATA_PORT ? String(process.env.MARKET_DATA_PORT) : '0';
    const localEngineUrl = `http://127.0.0.1:${PORT}`;
    const mdSpawn = await spawnIsolatedChildWorker('market-data-worker', {
      INTERNAL_SERVICE_SECRET: sharedInternalSecret,
      TRADING_ENGINE_URL: localEngineUrl,
      MARKET_DATA_PORT: mdPort,
    });
    childProcesses.push(mdSpawn.child);

    const mdUrl = mdSpawn.readyMsg?.url || `http://127.0.0.1:${process.env.MARKET_DATA_PORT || 3002}`;
    marketBridge = new MarketDataProxyBridge(mdUrl, 'exchange-api');
    marketBridge.onPriceUpdate((agg) => {
      broadcastWsTopic('mm:feeds', {
        price: agg,
        feedHealth: marketBridge!.getFeedHealth(),
      });
      broadcastWsTopic(`price_feed:${agg.symbol}`, agg);
    });
    marketBridge.onAggregatesCleared((evt) => {
      broadcastWsTopic('mm:feeds', {
        clearedSymbols: evt.symbols,
        provider: evt.provider,
        feedHealth: marketBridge!.getFeedHealth(),
      });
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
  } else {
    app.use(
      '/internal',
      createInternalRouter({
        dbMgr: dbManager,
        ledgerService,
        engineManager,
        jobQueue,
        heartbeatService,
        outboxService,
      })
    );
  }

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

  // Never let unmatched /api/* routes fall through to Vite SPA HTML fallback
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ success: false, error: 'API endpoint not found' });
  });

  await mountFrontendMiddleware(app, server, enableViteHmr);

  const pushApiHeartbeat = async () => {
    try {
      const t = metricsCollector.getTelemetrySnapshot();
      await heartbeatService.upsertHeartbeat({
        workerId,
        serviceRole: 'exchange-api',
        status: 'HEALTHY',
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
  await pushApiHeartbeat();
  const hbTimer = setInterval(() => void pushApiHeartbeat(), 5000);

  await new Promise<void>((resolve) => {
    server.listen(PORT, '0.0.0.0', () => resolve());
  });
  console.log(`[SilentSmile Exchange] Exchange API running on http://0.0.0.0:${PORT} (workers isolated=${spawnWorkers})`);

  if (spawnWorkers && marketBridge) {
    marketBridge.start();
    const localEngineUrl = `http://127.0.0.1:${PORT}`;
    const mdWorkerUrl = marketBridge.getBaseUrl();

    // Start isolated bot-worker and maintenance-worker child processes AFTER :3000 is listening
    const [botSpawn, maintSpawn] = await Promise.all([
      spawnIsolatedChildWorker('bot-worker', {
        INTERNAL_SERVICE_SECRET: sharedInternalSecret,
        TRADING_ENGINE_URL: localEngineUrl,
        MARKET_DATA_WORKER_URL: mdWorkerUrl,
        BOT_WORKER_PORT: '0',
      }),
      spawnIsolatedChildWorker('maintenance-worker', {
        INTERNAL_SERVICE_SECRET: sharedInternalSecret,
        TRADING_ENGINE_URL: localEngineUrl,
        MAINTENANCE_PORT: '0',
      }),
    ]);
    childProcesses.push(botSpawn.child, maintSpawn.child);
  }

  const cleanupChildren = () => {
    clearInterval(hbTimer);
    marketBridge?.stop();
    for (const c of childProcesses) {
      if (!c.killed) {
        try {
          c.kill('SIGTERM');
        } catch {}
      }
    }
  };

  let shuttingDown = false;
  const gracefulShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 2500);
    forceTimer.unref();

    cleanupChildren();
    await heartbeatService.markStopped(workerId).catch(() => {});
    await dbManager.close().catch(() => {});
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    wss.close();
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on('exit', cleanupChildren);
  process.on('SIGTERM', () => void gracefulShutdown());
  process.on('SIGINT', () => void gracefulShutdown());
}
