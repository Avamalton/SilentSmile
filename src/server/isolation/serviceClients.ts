import WebSocket from 'ws';
import { AggregatedReferencePrice, FxRateConfig } from '../../simulation/mmConsoleTypes';
import { buildInternalAuthHeaders } from './internalAuth';
import { BotJobRow, BotJobType, ServiceRole } from '../db/types';
import { QueueStats } from './botJobQueueService';
import { WorkerHeartbeatView } from './workerHeartbeatService';

export interface IMarketDataProvider {
  getAggregatedPrice(symbol: string): AggregatedReferencePrice | undefined;
  getAllAggregatedPrices(): AggregatedReferencePrice[];
  getFxRate(): FxRateConfig;
  refreshUsdtFromCoinGecko(force?: boolean): Promise<FxRateConfig>;
  setFxRate(newRate: number, source?: FxRateConfig['source'], updatedBy?: string): void;
  getFeedHealth(): Record<string, any>;
}

/**
 * Validates that an environment-provided service URL is a well-formed http/https URL.
 * Rejects empty strings or non-URL tokens (e.g., container-injected secret hashes).
 */
export function parseValidHttpUrl(raw?: string | null): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed.replace(/\/+$/, '');
    }
  } catch {
    // Ignore invalid URL strings
  }
  return '';
}

/**
 * Signed internal HTTP RPC helper used across Exchange API, Trading Engine,
 * Bot Worker, Market Data Worker, and Maintenance Worker.
 */
export class InternalHttpClient {
  private readonly baseUrl: string;
  private readonly callerRole: ServiceRole;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, callerRole: ServiceRole, timeoutMs: number = 8000) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.callerRole = callerRole;
    this.timeoutMs = Math.max(500, timeoutMs);
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public async request<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown
  ): Promise<T> {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = `${this.baseUrl}${cleanPath}`;
    const headers: Record<string, string> = {
      ...buildInternalAuthHeaders(this.callerRole, method, cleanPath, body),
    };
    let rawBody: string | undefined;
    if (body !== undefined && method !== 'GET') {
      headers['content-type'] = 'application/json';
      rawBody = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: rawBody,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: any = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { raw: text };
        }
      }
      if (!res.ok) {
        throw new Error(parsed?.error || `Internal RPC ${method} ${cleanPath} failed (${res.status})`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * In-memory read-through cache fed by the standalone `market-data-worker` process
 * via authenticated internal WS stream + periodic HTTP sync.
 * Implements `IMarketDataProvider` so `exchange-api` and `bot-worker` never run
 * Binance/Bybit WebSockets or CoinGecko polling in their own event loops.
 */
export class MarketDataProxyBridge implements IMarketDataProvider {
  private client: InternalHttpClient;
  private wsUrl: string;
  private cache: Map<string, AggregatedReferencePrice> = new Map();
  private fxRate: FxRateConfig = {
    source: 'BANK_INDONESIA',
    usdtIdrRate: 16250,
    lastUpdated: Date.now(),
    expiresAt: Date.now() + 86400000,
    updatedBy: 'system',
    isStale: false,
  };
  private feedHealth: Record<string, any> = {
    binance: { status: 'DISCONNECTED', provider: 'binance', symbolsTracked: [] },
    bybit: { status: 'DISCONNECTED', provider: 'bybit', symbolsTracked: [] },
    coinGecko: { status: 'IDLE' },
    activeSymbolsCount: 0,
  };

  private ws: WebSocket | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped: boolean = false;
  private listeners: Set<(agg: AggregatedReferencePrice) => void> = new Set();
  private clearedListeners: Set<(evt: { symbols: string[]; provider?: string; timestamp: number }) => void> = new Set();

  constructor(marketDataWorkerUrl: string, callerRole: ServiceRole) {
    this.client = new InternalHttpClient(marketDataWorkerUrl, callerRole, 4000);
    this.wsUrl = marketDataWorkerUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/internal/feeds/ws';
  }

  public getBaseUrl(): string {
    return this.client.getBaseUrl();
  }

  public onPriceUpdate(cb: (agg: AggregatedReferencePrice) => void): void {
    this.listeners.add(cb);
  }

  public onAggregatesCleared(cb: (evt: { symbols: string[]; provider?: string; timestamp: number }) => void): void {
    this.clearedListeners.add(cb);
  }

  public start(): void {
    this.stopped = false;
    void this.syncSnapshot();
    this.connectWs();
    if (!this.syncTimer) {
      this.syncTimer = setInterval(() => {
        void this.syncSnapshot();
      }, 3000);
    }
  }

  public stop(): void {
    this.stopped = true;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {}
      this.ws = null;
    }
  }

  public async syncSnapshot(): Promise<void> {
    try {
      const data = await this.client.request<{
        success: boolean;
        feedHealth?: Record<string, any>;
        aggregatedPrices?: AggregatedReferencePrice[];
        fxRate?: FxRateConfig;
      }>('GET', '/internal/feeds/snapshot');

      if (data.feedHealth) this.feedHealth = data.feedHealth;
      if (data.fxRate) this.fxRate = data.fxRate;
      if (Array.isArray(data.aggregatedPrices)) {
        const present = new Set<string>();
        for (const p of data.aggregatedPrices) {
          this.cache.set(p.symbol, p);
          present.add(p.symbol);
        }
        for (const sym of Array.from(this.cache.keys())) {
          if (!present.has(sym)) {
            this.cache.delete(sym);
          }
        }
      }
    } catch {
      // Keep last known snapshot until reconnect succeeds
    }
  }

  private connectWs(): void {
    if (this.stopped) return;
    try {
      const headers = buildInternalAuthHeaders('exchange-api', 'GET', '/internal/feeds/ws');
      const ws = new WebSocket(this.wsUrl, { headers });
      this.ws = ws;

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'price_update' && msg.price) {
            const agg = msg.price as AggregatedReferencePrice;
            this.cache.set(agg.symbol, agg);
            if (msg.feedHealth) this.feedHealth = msg.feedHealth;
            if (msg.feedHealth?.fxRate) this.fxRate = msg.feedHealth.fxRate;
            for (const cb of this.listeners) {
              try {
                cb(agg);
              } catch {}
            }
          } else if (msg.type === 'aggregates_cleared') {
            if (Array.isArray(msg.clearedSymbols)) {
              for (const sym of msg.clearedSymbols) {
                this.cache.delete(sym);
              }
            }
            if (msg.feedHealth) this.feedHealth = msg.feedHealth;
            for (const cb of this.clearedListeners) {
              try {
                cb({ symbols: msg.clearedSymbols || [], provider: msg.provider, timestamp: Date.now() });
              } catch {}
            }
          }
        } catch {}
      });

      ws.on('close', () => {
        this.ws = null;
        if (!this.stopped && !this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connectWs();
          }, 1500);
        }
      });

      ws.on('error', () => {
        // Error followed by close triggers reconnect cleanly
      });
    } catch {
      if (!this.stopped && !this.reconnectTimer) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connectWs();
        }, 2000);
      }
    }
  }

  public getAggregatedPrice(symbol: string): AggregatedReferencePrice | undefined {
    const cleanSym = symbol.toUpperCase().replace(/[-_/]/g, '');
    return this.cache.get(cleanSym);
  }

  public getAllAggregatedPrices(): AggregatedReferencePrice[] {
    return Array.from(this.cache.values());
  }

  public getFxRate(): FxRateConfig {
    const isStale = Date.now() > this.fxRate.expiresAt;
    return { ...this.fxRate, isStale };
  }

  public async refreshUsdtFromCoinGecko(force: boolean = false): Promise<FxRateConfig> {
    const res = await this.client.request<{ success: boolean; fxRate: FxRateConfig }>(
      'POST',
      '/internal/feeds/fx-rate/refresh',
      { force }
    );
    if (res.fxRate) {
      this.fxRate = res.fxRate;
    }
    return this.getFxRate();
  }

  public setFxRate(newRate: number, source: FxRateConfig['source'] = 'MANUAL_ADMIN', updatedBy: string = 'admin'): void {
    this.fxRate = {
      source,
      usdtIdrRate: newRate,
      lastUpdated: Date.now(),
      expiresAt: Date.now() + 86400000,
      updatedBy,
      isStale: false,
    };
    void this.client
      .request('POST', '/internal/feeds/fx-rate', { rate: newRate, source, updatedBy })
      .catch(() => {});
  }

  public getFeedHealth(): Record<string, any> {
    return {
      ...this.feedHealth,
      fxRate: this.getFxRate(),
      activeSymbolsCount: this.cache.size,
      bridgedFromWorker: true,
    };
  }
}

/**
 * Remote RPC client to the authoritative Trading Engine process.
 * Used by `bot-worker`, `maintenance-worker`, and `exchange-api` (in multi-container ECS mode).
 */
export class TradingEngineRpcClient {
  private client: InternalHttpClient;

  constructor(tradingEngineUrl: string, callerRole: ServiceRole) {
    this.client = new InternalHttpClient(tradingEngineUrl, callerRole, 10_000);
  }

  public async submitOrder(pairId: string, cmd: {
    userId: string;
    side: 'BUY' | 'SELL';
    orderType: 'LIMIT' | 'MARKET';
    price: number;
    amount: number;
    orderId?: string;
    clientOrderId?: string;
  }) {
    const res = await this.client.request<{ success: boolean; result: any }>(
      'POST',
      '/internal/engine/submit-order',
      { pairId, ...cmd }
    );
    return res.result;
  }

  public async cancelOrder(pairId: string, orderId: string, userId: string): Promise<boolean> {
    const res = await this.client.request<{ success: boolean; cancelled: boolean }>(
      'POST',
      '/internal/engine/cancel-order',
      { pairId, orderId, userId }
    );
    return Boolean(res.cancelled);
  }

  public async enqueueJob(params: {
    botId: string;
    botType: BotJobType;
    userId: string;
    environment?: string;
    idempotencyKey: string;
    payload?: Record<string, any>;
    priority?: number;
    maxRetries?: number;
    runAtMs?: number;
  }): Promise<{ job: BotJobRow; deduplicated: boolean }> {
    return this.client.request('POST', '/internal/jobs/enqueue', params);
  }

  public async claimJobs(workerId: string, limit: number, leaseMs: number, botTypes?: BotJobType[]): Promise<BotJobRow[]> {
    const res = await this.client.request<{ success: boolean; jobs: BotJobRow[] }>(
      'POST',
      '/internal/jobs/claim',
      { workerId, limit, leaseMs, botTypes }
    );
    return res.jobs || [];
  }

  public async markJobRunning(jobId: string, workerId: string, leaseMs?: number): Promise<boolean> {
    const res = await this.client.request<{ success: boolean; ok: boolean }>(
      'POST',
      `/internal/jobs/${encodeURIComponent(jobId)}/running`,
      { workerId, leaseMs }
    );
    return Boolean(res.ok);
  }

  public async completeJob(jobId: string, workerId: string): Promise<void> {
    await this.client.request('POST', `/internal/jobs/${encodeURIComponent(jobId)}/complete`, { workerId });
  }

  public async failJob(jobId: string, workerId: string, reason: string, retryDelayMs?: number): Promise<void> {
    await this.client.request('POST', `/internal/jobs/${encodeURIComponent(jobId)}/fail`, {
      workerId,
      reason,
      retryDelayMs,
    });
  }

  public async releaseWorkerJobs(workerId: string): Promise<number> {
    const res = await this.client.request<{ success: boolean; released: number }>(
      'POST',
      '/internal/jobs/release-worker',
      { workerId }
    );
    return res.released || 0;
  }

  public async sendHeartbeat(payload: Record<string, any>): Promise<void> {
    await this.client.request('POST', '/internal/workers/heartbeat', payload);
  }

  public async markWorkerStopped(workerId: string): Promise<void> {
    await this.client.request('POST', '/internal/workers/stopped', { workerId });
  }

  public async getWorkersStatus(): Promise<{
    heartbeats: WorkerHeartbeatView[];
    queueStats: QueueStats;
    outboxStats: Record<string, number>;
  }> {
    return this.client.request('GET', '/internal/workers/status');
  }

  public async listRunningBotsSnapshot(): Promise<{
    mmBots: any[];
    volumeBots: any[];
  }> {
    return this.client.request('GET', '/internal/bot-ops/running');
  }

  public async executeRemoteMmBotTick(botId: string, prices: AggregatedReferencePrice[], fxRate: FxRateConfig): Promise<any> {
    return this.client.request('POST', `/internal/bot-ops/mm-bots/${encodeURIComponent(botId)}/execute`, {
      prices,
      fxRate,
    });
  }

  public async cancelMmBotOrders(botId: string, accountId: string, pairId: string): Promise<number> {
    const res = await this.client.request<{ success: boolean; cancelled: number }>(
      'POST',
      `/internal/bot-ops/mm-bots/${encodeURIComponent(botId)}/cancel-orders`,
      { accountId, pairId }
    );
    return res.cancelled || 0;
  }

  public async executeRemoteVolumeBotTick(botId: string, prices: AggregatedReferencePrice[], fxRate: FxRateConfig): Promise<any> {
    return this.client.request('POST', `/internal/bot-ops/volume-bots/${encodeURIComponent(botId)}/execute`, {
      prices,
      fxRate,
    });
  }

  public async runMaintenanceCycle(): Promise<any> {
    return this.client.request('POST', '/internal/maintenance/run-cycle', {});
  }
}
