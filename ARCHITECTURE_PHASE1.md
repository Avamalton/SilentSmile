# SILENT SMILE — Phase 1: Bot Workload Isolation & Single-ECS Architecture

## 1. Repository Dependency Map (Pre-Refactor Audit -> Phase 1 Isolation)

| Component / Worker | Source Location | Previous Coupling | Phase 1 Isolated Process | State & Auth Boundary |
|---|---|---|---|---|
| Express API, Auth, Wallet, WS `/ws` | `src/server/processes/exchangeApi.ts`, `src/server/routes.ts` | Ran inside same event loop as all bots & Binance/Bybit WS | **`exchange-api`** (`:3000`) | Stateless edge + `/ws` fanout; talks via HMAC `/internal/*` |
| CLOB Matching Engine, Ledger, Kline Aggregator | `src/server/processes/tradingEngine.ts`, `src/server/engine/*`, `src/server/ledger/*` | Shared Node event loop with bot loops | **`trading-engine`** (`:3001`) | Authoritative state owner; zero bot strategy timers |
| Market Maker Ladder Bot (`MMBotWorker`) | `src/server/workers/mmBotWorker.ts`, `src/server/processes/botWorker.ts` | Ran `setInterval(1000)` in `app.ts` | **`bot-worker`** (`:3003`) | Computes ladders & risk in worker heap; submits orders via Engine RPC |
| Volume Execution V2 (TWAP, VWAP, Iceberg, Passive/Aggressive) | `src/server/services/bots/VolumeExecutionV2Service.ts`, `src/server/processes/botWorker.ts` | Ran `setInterval(1000)` in `app.ts` | **`bot-worker`** (`:3003`) | Scheduled via durable `bot_jobs` queue with concurrency cap & leases |
| Binance WS, Bybit WS, CoinGecko USDT Fallback, PriceAggregator | `src/server/workers/{binance,bybit,coinGecko,priceAggregator}*.ts` | Ran inside `app.ts` `WorkerSupervisor` | **`market-data-worker`** (`:3002`) | Zero DB lock; streams aggregated feeds via `/internal/feeds/*` + WS |
| Stale Job Reclamation, Listing Schedule Reconciler, Cleanup | `src/server/processes/maintenanceWorker.ts`, `src/server/engine/listingService.ts` | Listing schedules only reconciled on read; no stale job sweeper | **`maintenance-worker`** (`:3004`) | Runs periodic `/internal/maintenance/run-cycle` + ledger audit |

---

## 2. Single-ECS Separated Runtime Architecture

All 5 Node.js runtime processes + PostgreSQL + Redis + Nginx execute on **one single ECS host**, separated by OS process/container boundaries, dedicated Node V8 heaps (`--max-old-space-size`), and Docker CPU/memory quotas on a private internal bridge network (`silentsmile_internal`).

```
                    +------------------------------------+
                    |     Public Internet (ncue.fun)     |
                    +-----------------+------------------+
                                      | HTTPS (443) / WSS (/ws)
                                      v
                    +------------------------------------+
                    |  Nginx Reverse Proxy (80/443 ONLY) |
                    |  Blocks /internal/* externally     |
                    +-----------------+------------------+
                                      | http://exchange-api:3000
                                      v
+================================================================================+
| SINGLE ECS HOST — Private Internal Network (`silentsmile_internal`)            |
|                                                                                |
|  +---------------------------+        HMAC /internal/ws    +-----------------+ |
|  | 1. exchange-api (:3000)   |<--------------------------->| 2. trading-     | |
|  | - Express REST & SPA      |        HMAC /api/* & RPC    |    engine(:3001)| |
|  | - Auth / Sessions / WS /ws|                             | - MatchingEngine| |
|  | - ZERO bot loops          |                             | - LedgerService | |
|  +-------------+-------------+                             | - BotJobQueue   | |
|                ^                                           | - OutboxService | |
|                | HMAC /internal/feeds/ws                   +--+-----------+--+ |
|                v                                              ^           ^    |
|  +---------------------------+     HMAC /internal/bot-ops     |           |    |
|  | 4. market-data-worker     |<-------------------------------+           |    |
|  |    (:3002)                |                                |           |    |
|  | - Binance & Bybit WS      |     HMAC /internal/jobs/*      |           |    |
|  | - CoinGecko USDT Fallback |     +--------------------------+           |    |
|  | - PriceAggregatorWorker   |     |                                      |    |
|  +---------------------------+     v                                      |    |
|                        +-------------------------+                        |    |
|                        | 3. bot-worker (:3003)   |                        |    |
|                        | - Concurrency Semaphore |                        |    |
|                        | - MM Ladder Strategy    |                        |    |
|                        | - Volume Execution V2   |                        |    |
|                        +-------------------------+                        |    |
|                                                                           |    |
|                        +-------------------------+   /internal/maintenance|    |
|                        | 5. maintenance-worker   |------------------------+    |
|                        |    (:3004)              |                             |
|                        | - Stale Job Recovery    |                             |
|                        | - Listing Reconcile     |                             |
|                        | - Ledger Invariant Check|                             |
|                        +-------------------------+                             |
|                                                                                |
|  Backing Stores (Internal Only — Zero Public Ports):                           |
|  [postgres:16-alpine]   [redis:7-alpine]   [persistent /app/data volume]       |
+================================================================================+
```

---

## 3. Single-ECS Resource Budget (Example: 4 vCPU / 4 GB RAM Host)

| Container / Process | CPU Cap | Memory Cap | V8 Heap Cap (`NODE_OPTIONS`) | Rationale |
|---|---|---|---|---|
| `nginx` | 0.25 vCPU | 128 MB | — | TLS termination, `/ws` upgrade, static buffer |
| `exchange-api` | 0.75 vCPU | 640 MB | 512 MB | Low-latency REST API & browser WebSocket gateway |
| `trading-engine` | 1.00 vCPU | 896 MB | 768 MB | Deterministic CLOB matching, double-entry ledger, DB |
| `bot-worker` | **0.50 vCPU** | **512 MB** | **384 MB** | Strictly bounded so heavy bot workloads never starve API/Engine |
| `market-data-worker` | 0.35 vCPU | 384 MB | 256 MB | External Binance/Bybit WS parsing & CoinGecko poll |
| `maintenance-worker` | 0.25 vCPU | 320 MB | 256 MB | Low-frequency reconciliation & stale lease sweep |
| `postgres` | 0.75 vCPU | 768 MB | — | Relational persistence (Phase 2 ready) |
| `redis` | 0.25 vCPU | 256 MB | — | Pub/sub & ephemeral cache (`192MB allkeys-lru`) |

---

## 4. Reliability, Queueing & Observability Guarantees

1. **Idempotent Job Deduplication (`bot_jobs.idempotency_key` UNIQUE):** Duplicate ticks or process restarts cannot double-enqueue or double-submit orders.
2. **Bounded Queue & Backpressure (`MAX_BOT_QUEUE_DEPTH`):** Enqueue rejects excess work cleanly with `QueueBackpressureError` (`HTTP 429 QUEUE_BACKPRESSURE`) instead of exhausting RAM.
3. **Lease-Based Claiming & Stale Recovery (`locked_until`):** If a `bot-worker` crashes mid-job, `maintenance-worker` reclaims expired leases back to `PENDING` (with exponential backoff retry).
4. **Dead-Letter Handling (`DEAD_LETTER`):** Jobs exceeding `max_retries` stop looping permanently, move to `DEAD_LETTER`, and can be inspected/requeued via `/api/admin/workers/dead-letter`.
5. **Graceful Shutdown (`SIGTERM`/`SIGINT`):** `bot-worker` stops claiming new jobs, drains active tasks up to grace timeout, immediately releases remaining leases, and marks its `worker_heartbeats` row `STOPPED`.
6. **Event-Loop Lag & CPU Telemetry:** Every service tracks `perf_hooks.monitorEventLoopDelay` and CPU %, exposed via `/api/health`, `/api/metrics` (Prometheus), and `/api/admin/workers/status`.
