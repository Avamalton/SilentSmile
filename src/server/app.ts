import 'dotenv/config';
import { ServiceRole } from './db/types';
import { startExchangeApi } from './processes/exchangeApi';
import { startTradingEngine } from './processes/tradingEngine';
import { startBotWorker } from './processes/botWorker';
import { startMarketDataWorker } from './processes/marketDataWorker';
import { startMaintenanceWorker } from './processes/maintenanceWorker';

export async function bootstrap(): Promise<void> {
  const role = (process.env.SERVICE_ROLE || 'exchange-api').trim() as ServiceRole;

  if (role === 'trading-engine') {
    const handle = await startTradingEngine();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    return;
  }

  if (role === 'bot-worker') {
    const handle = await startBotWorker();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    return;
  }

  if (role === 'market-data-worker') {
    const handle = await startMarketDataWorker();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    return;
  }

  if (role === 'maintenance-worker') {
    const handle = await startMaintenanceWorker();
    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    return;
  }

  // Default: isolated Exchange API edge (zero bot loops or external WS feeds in this event loop)
  await startExchangeApi();
}

bootstrap().catch((err) => {
  console.error('Fatal bootstrap error:', err);
  process.exit(1);
});
