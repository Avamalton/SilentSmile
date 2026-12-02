import { ExternalTicker } from '../../simulation/mmConsoleTypes';
import { ExternalWsHandlerOptions, SeveredCallback } from './binanceWsHandler';
import { WS_READY_STATE, WsClientMiddleware } from './wsClientMiddleware';

export type BybitTickerCallback = (ticker: ExternalTicker) => void;

export class BybitWsHandler {
  private url: string = 'wss://stream.bybit.com/v5/public/spot';
  private symbols: string[] = [
    'BTCUSDT',
    'ETHUSDT',
    'SOLUSDT',
    'BNBUSDT',
    'DOGEUSDT',
    'XRPUSDT',
    'ADAUSDT',
    'AVAXUSDT',
    'LINKUSDT',
  ];
  private middleware: WsClientMiddleware;
  private lastMessageTime: number = 0;
  private lastLatencyMs: number = 42;
  private onTickerCallbacks: Set<BybitTickerCallback> = new Set();
  private onSeveredCallbacks: Set<SeveredCallback> = new Set();
  private symbolSnapshots: Map<
    string,
    {
      lastPrice?: number;
      bidPrice?: number;
      askPrice?: number;
      volume24h?: number;
      high24h?: number;
      low24h?: number;
    }
  > = new Map();

  constructor(symbols?: string[], options?: ExternalWsHandlerOptions) {
    if (symbols && symbols.length > 0) {
      this.symbols = symbols.map((s) => s.toUpperCase().replace(/[-_/]/g, ''));
    }

    this.middleware = new WsClientMiddleware({
      provider: 'bybit',
      urlFactory: () => this.url,
      socketFactory: options?.socketFactory,
      initialRetryDelayMs: options?.initialRetryDelayMs ?? 1000,
      backoffMultiplier: options?.backoffMultiplier ?? 2,
      maxRetryDelayMs: options?.maxRetryDelayMs ?? 30000,
      severedThresholdMs: options?.severedThresholdMs ?? 5000,
      watchdogIntervalMs: options?.watchdogIntervalMs ?? 1000,
      heartbeatIntervalMs: options?.heartbeatIntervalMs ?? 20000,
      connectTimeoutMs: options?.connectTimeoutMs ?? 8000,
      onOpen: () => {
        this.lastMessageTime = Date.now();
        this.symbolSnapshots.clear();
        const subscribeMsg = {
          op: 'subscribe',
          args: this.symbols.map((sym) => `tickers.${sym}`),
        };
        this.middleware.safeSend(JSON.stringify(subscribeMsg));
      },
      onMessage: (data: any) => {
        this.lastMessageTime = Date.now();
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed.topic && parsed.topic.startsWith('tickers.') && parsed.data) {
            this.handleBybitTicker(parsed.data, parsed.ts);
          }
        } catch {}
      },
      onHeartbeat: (ws) => {
        if (ws.readyState === WS_READY_STATE.OPEN) {
          this.middleware.safeSend(JSON.stringify({ op: 'ping' }));
        }
      },
      onSeveredTooLong: (event) => {
        for (const cb of this.onSeveredCallbacks) {
          try {
            cb(event);
          } catch {}
        }
      },
    });
  }

  public onTicker(cb: BybitTickerCallback) {
    this.onTickerCallbacks.add(cb);
  }

  public removeTickerListener(cb: BybitTickerCallback) {
    this.onTickerCallbacks.delete(cb);
  }

  public onSevered(cb: SeveredCallback) {
    this.onSeveredCallbacks.add(cb);
  }

  public removeSeveredListener(cb: SeveredCallback) {
    this.onSeveredCallbacks.delete(cb);
  }

  public getMiddleware(): WsClientMiddleware {
    return this.middleware;
  }

  public evaluateConnectionHealth(now: number = Date.now()) {
    return this.middleware.evaluateHealth(now);
  }

  public getStatus() {
    const metrics = this.middleware.getMetrics();
    return {
      provider: 'bybit' as const,
      status: metrics.status,
      readyState: metrics.readyState,
      endpoint: this.url,
      symbolsTracked: this.symbols,
      lastMessageTime: this.lastMessageTime,
      latencyMs: this.lastLatencyMs,
      lastError: metrics.lastError,
      retryAttempt: metrics.retryAttempt,
      nextRetryDelayMs: metrics.nextRetryDelayMs,
      totalErrors: metrics.totalErrors,
      severedSince: metrics.severedSince,
      severedDurationMs: metrics.severedDurationMs,
      isSeveredTooLong: metrics.isSeveredTooLong,
      fallbackActive: false,
    };
  }

  public start() {
    this.middleware.start();
  }

  public stop() {
    this.middleware.stop();
  }

  private handleBybitTicker(d: any, ts?: number) {
    if (!d || !d.symbol) return;
    const sym = String(d.symbol).toUpperCase();
    const prev = this.symbolSnapshots.get(sym) || {};

    const parsedLast = parseFloat(d.lastPrice);
    const parsedBid = parseFloat(d.bid1Price);
    const parsedAsk = parseFloat(d.ask1Price);
    const parsedTurnover = parseFloat(d.turnover24h);
    const parsedBaseVol = parseFloat(d.volume24h);
    const parsedHigh = parseFloat(d.highPrice24h);
    const parsedLow = parseFloat(d.lowPrice24h);

    const lastPriceCandidate =
      Number.isFinite(parsedLast) && parsedLast > 0 ? parsedLast : prev.lastPrice;
    const bidCandidate = Number.isFinite(parsedBid) && parsedBid > 0 ? parsedBid : prev.bidPrice;
    const askCandidate = Number.isFinite(parsedAsk) && parsedAsk > 0 ? parsedAsk : prev.askPrice;

    const lastPrice =
      lastPriceCandidate && lastPriceCandidate > 0
        ? lastPriceCandidate
        : bidCandidate && askCandidate
        ? (bidCandidate + askCandidate) / 2
        : 0;
    const bidPrice = bidCandidate && bidCandidate > 0 ? bidCandidate : lastPrice;
    const askPrice = askCandidate && askCandidate > 0 ? askCandidate : lastPrice;

    if (!Number.isFinite(lastPrice) || !Number.isFinite(bidPrice) || !Number.isFinite(askPrice)) return;
    if (lastPrice <= 0 || bidPrice <= 0 || askPrice <= 0) return;

    const volume24h =
      Number.isFinite(parsedTurnover) && parsedTurnover >= 0
        ? parsedTurnover
        : Number.isFinite(parsedBaseVol) && parsedBaseVol >= 0
        ? parsedBaseVol * lastPrice
        : prev.volume24h ?? 0;

    const high24h = Number.isFinite(parsedHigh) && parsedHigh > 0 ? parsedHigh : prev.high24h;
    const low24h = Number.isFinite(parsedLow) && parsedLow > 0 ? parsedLow : prev.low24h;

    this.symbolSnapshots.set(sym, {
      lastPrice,
      bidPrice,
      askPrice,
      volume24h,
      high24h,
      low24h,
    });

    const now = Date.now();
    const latency = ts && Number.isFinite(Number(ts)) ? Math.max(1, now - Number(ts)) : 28;
    this.lastLatencyMs = latency;

    const ticker: ExternalTicker = {
      provider: 'bybit',
      symbol: sym,
      bidPrice,
      askPrice,
      lastPrice,
      volume24h,
      high24h,
      low24h,
      timestamp: now,
      latencyMs: latency,
    };

    for (const cb of this.onTickerCallbacks) {
      try {
        cb(ticker);
      } catch {}
    }
  }
}
