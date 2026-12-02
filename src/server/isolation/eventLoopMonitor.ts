import { monitorEventLoopDelay, IntervalHistogram } from 'node:perf_hooks';

export interface ProcessTelemetrySnapshot {
  cpuPct: number;
  eventLoopLagMeanMs: number;
  eventLoopLagP99Ms: number;
  eventLoopLagMaxMs: number;
  memoryRssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  uptimeSeconds: number;
}

/**
 * Lightweight, non-blocking CPU and Node.js event-loop lag monitor.
 * Uses perf_hooks.monitorEventLoopDelay so API and worker processes can expose
 * exact event-loop health without distorting the loop itself.
 */
export class EventLoopMonitor {
  private histogram: IntervalHistogram;
  private startedAt: number = Date.now();
  private lastCpuUsage: NodeJS.CpuUsage = process.cpuUsage();
  private lastSampleAt: number = Date.now();
  private lastCpuPct: number = 0;

  constructor(resolutionMs: number = 20) {
    this.histogram = monitorEventLoopDelay({ resolution: resolutionMs });
    this.histogram.enable();
  }

  public sample(): ProcessTelemetrySnapshot {
    const now = Date.now();
    const elapsedMs = Math.max(1, now - this.lastSampleAt);
    if (elapsedMs >= 250) {
      const diff = process.cpuUsage(this.lastCpuUsage);
      const totalCpuMicros = diff.user + diff.system;
      const pct = (totalCpuMicros / (elapsedMs * 1000)) * 100;
      this.lastCpuPct = Number(Math.max(0, Math.min(100, pct)).toFixed(2));
      this.lastCpuUsage = process.cpuUsage();
      this.lastSampleAt = now;
    }

    const nsToMs = (ns: number) => {
      if (!Number.isFinite(ns) || ns <= 0) return 0;
      return Number((ns / 1_000_000).toFixed(2));
    };

    const mem = process.memoryUsage();
    const meanMs = nsToMs(this.histogram.mean);
    const p99Ms = nsToMs(this.histogram.percentile(99));
    const maxMs = nsToMs(this.histogram.max);

    return {
      cpuPct: this.lastCpuPct,
      eventLoopLagMeanMs: meanMs,
      eventLoopLagP99Ms: p99Ms,
      eventLoopLagMaxMs: maxMs,
      memoryRssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      uptimeSeconds: Math.floor((now - this.startedAt) / 1000),
    };
  }

  public reset(): void {
    this.histogram.reset();
  }

  public stop(): void {
    this.histogram.disable();
  }
}
