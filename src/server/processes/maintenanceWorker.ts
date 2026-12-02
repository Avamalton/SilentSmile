import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventLoopMonitor } from '../isolation/eventLoopMonitor';
import { TradingEngineRpcClient, parseValidHttpUrl } from '../isolation/serviceClients';

export interface MaintenanceWorkerHandle {
  workerId: string;
  port: number;
  stop: () => Promise<void>;
}

export async function startMaintenanceWorker(options?: {
  port?: number;
  tradingEngineUrl?: string;
  intervalMs?: number;
}): Promise<MaintenanceWorkerHandle> {
  const startedAt = Date.now();
  const workerId = process.env.WORKER_ID || `maint_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  const requestedPort = options?.port ?? Number(process.env.MAINTENANCE_PORT ?? process.env.PORT ?? 3004);
  const tradingEngineUrl = parseValidHttpUrl(options?.tradingEngineUrl || process.env.TRADING_ENGINE_URL) || 'http://127.0.0.1:3000';
  const intervalMs = Math.max(1000, options?.intervalMs ?? Number(process.env.MAINTENANCE_INTERVAL_MS || 5000));

  const monitor = new EventLoopMonitor(20);
  const engineRpc = new TradingEngineRpcClient(tradingEngineUrl, 'maintenance-worker');
  let isDraining = false;
  let lastReport: Record<string, any> | null = null;

  const runCycle = async () => {
    if (isDraining) return;
    try {
      lastReport = await engineRpc.runMaintenanceCycle();
    } catch {}
  };

  const pushHeartbeat = async (status: 'HEALTHY' | 'DRAINING' | 'STOPPED' = 'HEALTHY') => {
    try {
      const t = monitor.sample();
      await engineRpc.sendHeartbeat({
        workerId,
        serviceRole: 'maintenance-worker',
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
        meta: { lastReport },
      });
    } catch {}
  };

  const cycleTimer = setInterval(() => void runCycle(), intervalMs);
  const heartbeatTimer = setInterval(() => void pushHeartbeat(isDraining ? 'DRAINING' : 'HEALTHY'), 5000);
  void runCycle();
  void pushHeartbeat('HEALTHY');

  const app = express();
  app.get('/health', (_req, res) => {
    const t = monitor.sample();
    res.json({
      status: isDraining ? 'DRAINING' : 'UP',
      serviceRole: 'maintenance-worker',
      workerId,
      pid: process.pid,
      cpuPct: t.cpuPct,
      eventLoopLagMs: t.eventLoopLagMeanMs,
      memoryRssMb: t.memoryRssMb,
      lastReport,
    });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(requestedPort, '0.0.0.0', () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  console.log(`[MaintenanceWorker] Isolated maintenance-worker (${workerId}) running on :${actualPort}`);
  if (typeof process.send === 'function') {
    process.send({ type: 'ready', role: 'maintenance-worker', workerId, port: actualPort });
  }

  const stop = async () => {
    isDraining = true;
    clearInterval(cycleTimer);
    clearInterval(heartbeatTimer);
    await engineRpc.markWorkerStopped(workerId).catch(() => {});
    monitor.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { workerId, port: actualPort, stop };
}

const isDirectMain = process.argv[1] && process.argv[1].endsWith('maintenanceWorker.ts');
if (isDirectMain) {
  let handle: MaintenanceWorkerHandle | null = null;
  startMaintenanceWorker()
    .then((h) => {
      handle = h;
    })
    .catch((err) => {
      console.error('[MaintenanceWorker] Fatal startup error:', err);
      process.exit(1);
    });

  const shutdown = async () => {
    if (handle) await handle.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
