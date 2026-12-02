-- 0001_initial_schema.up.sql
-- PostgreSQL Schema for SILENT SMILE Exchange
-- Enforces BIGINT for atomic integer amounts & ms epochs, NUMERIC(36, 18) for decimal financial values,
-- BIGSERIAL for event sequence IDs, TIMESTAMPTZ columns for audit/time-series queries,
-- Foreign Keys, UNIQUE constraints, and strict financial CHECK constraints.

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'trader' CHECK (role IN ('trader', 'admin', 'compliance', 'market_maker')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'suspended')),
    kyc_level INTEGER NOT NULL DEFAULT 0 CHECK (kyc_level >= 0),
    totp_secret TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1)),
    daily_withdraw_limit_idr BIGINT NOT NULL DEFAULT 10000000 CHECK (daily_withdraw_limit_idr >= 0),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash TEXT NOT NULL,
    ip_address TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    device_name TEXT,
    is_revoked INTEGER NOT NULL DEFAULT 0 CHECK (is_revoked IN (0, 1)),
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kyc_applications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    full_name TEXT NOT NULL,
    id_number TEXT NOT NULL,
    id_card_url TEXT NOT NULL,
    selfie_url TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    reject_reason TEXT,
    reviewer_id TEXT,
    reviewed_at BIGINT,
    vendor_reference TEXT,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    account_type TEXT NOT NULL CHECK (account_type IN ('AVAILABLE', 'LOCKED_ORDER', 'LOCKED_WITHDRAW')),
    balance BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(user_id, asset, account_type),
    CHECK (user_id LIKE 'sys_%' OR balance >= 0)
);

CREATE TABLE IF NOT EXISTS ledger_transactions (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT UNIQUE NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_entries (
    id TEXT PRIMARY KEY,
    transaction_id TEXT NOT NULL REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
    account_id TEXT NOT NULL REFERENCES ledger_accounts(id) ON DELETE RESTRICT,
    asset TEXT NOT NULL,
    entry_type TEXT NOT NULL CHECK (entry_type IN ('DEBIT', 'CREDIT')),
    amount BIGINT NOT NULL CHECK (amount > 0),
    balance_before BIGINT NOT NULL,
    balance_after BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS market_pairs (
    id TEXT PRIMARY KEY,
    base_asset TEXT NOT NULL,
    quote_asset TEXT NOT NULL,
    base_precision INTEGER NOT NULL DEFAULT 8 CHECK (base_precision >= 0),
    quote_precision INTEGER NOT NULL DEFAULT 0 CHECK (quote_precision >= 0),
    min_order_size BIGINT NOT NULL CHECK (min_order_size > 0),
    maker_fee_bps INTEGER NOT NULL DEFAULT 10 CHECK (maker_fee_bps >= 0),
    taker_fee_bps INTEGER NOT NULL DEFAULT 15 CHECK (taker_fee_bps >= 0),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    trading_status TEXT NOT NULL DEFAULT 'OPEN'
);

CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    client_order_id TEXT,
    user_id TEXT NOT NULL,
    pair_id TEXT NOT NULL REFERENCES market_pairs(id),
    side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
    order_type TEXT NOT NULL CHECK (order_type IN ('LIMIT', 'MARKET')),
    price BIGINT NOT NULL CHECK (price >= 0),
    amount BIGINT NOT NULL CHECK (amount > 0),
    filled_amount BIGINT NOT NULL DEFAULT 0 CHECK (filled_amount >= 0),
    remaining_amount BIGINT NOT NULL CHECK (remaining_amount >= 0),
    status TEXT NOT NULL CHECK (status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'REJECTED')),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS trades (
    id TEXT PRIMARY KEY,
    pair_id TEXT NOT NULL REFERENCES market_pairs(id),
    price BIGINT NOT NULL CHECK (price > 0),
    amount BIGINT NOT NULL CHECK (amount > 0),
    total BIGINT NOT NULL CHECK (total >= 0),
    side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
    maker_order_id TEXT NOT NULL,
    taker_order_id TEXT NOT NULL,
    maker_user_id TEXT NOT NULL,
    taker_user_id TEXT NOT NULL,
    maker_fee BIGINT NOT NULL DEFAULT 0 CHECK (maker_fee >= 0),
    taker_fee BIGINT NOT NULL DEFAULT 0 CHECK (taker_fee >= 0),
    timestamp BIGINT NOT NULL,
    executed_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS engine_events (
    seq_id BIGSERIAL PRIMARY KEY,
    pair_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    timestamp BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crypto_addresses (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    chain TEXT NOT NULL,
    address TEXT UNIQUE NOT NULL,
    memo_tag TEXT,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS withdrawals (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    amount BIGINT NOT NULL CHECK (amount > 0),
    fee BIGINT NOT NULL DEFAULT 0 CHECK (fee >= 0),
    destination_address TEXT NOT NULL,
    destination_bank_name TEXT,
    destination_account_name TEXT,
    status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'approved', 'rejected', 'completed')),
    approved_by TEXT,
    tx_hash TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    key_id TEXT UNIQUE NOT NULL,
    secret_hash TEXT NOT NULL,
    permissions TEXT NOT NULL,
    ip_whitelist TEXT,
    rate_limit_rpm INTEGER NOT NULL DEFAULT 120 CHECK (rate_limit_rpm > 0),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    resource TEXT NOT NULL,
    ip_address TEXT,
    payload_json TEXT,
    timestamp BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS listings (
    id TEXT PRIMARY KEY,
    market_id TEXT NOT NULL REFERENCES market_pairs(id),
    status TEXT NOT NULL DEFAULT 'DRAFT',
    mm_phase TEXT NOT NULL DEFAULT 'NOT_STARTED',
    trading_status TEXT NOT NULL DEFAULT 'CLOSED',
    deposit_status TEXT NOT NULL DEFAULT 'CLOSED',
    withdrawal_status TEXT NOT NULL DEFAULT 'CLOSED',
    public_visibility TEXT NOT NULL DEFAULT 'HIDDEN',
    assigned_mm_account TEXT NOT NULL DEFAULT 'usr_mm_01',
    initial_price BIGINT NOT NULL DEFAULT 10000 CHECK (initial_price > 0),
    price_precision INTEGER NOT NULL DEFAULT 0 CHECK (price_precision >= 0),
    amount_precision INTEGER NOT NULL DEFAULT 2 CHECK (amount_precision >= 0),
    min_order_amount BIGINT NOT NULL DEFAULT 1 CHECK (min_order_amount > 0),
    maker_fee_bps INTEGER NOT NULL DEFAULT 10 CHECK (maker_fee_bps >= 0),
    taker_fee_bps INTEGER NOT NULL DEFAULT 15 CHECK (taker_fee_bps >= 0),
    approved_by TEXT,
    approved_at BIGINT,
    scheduled_at BIGINT,
    actual_launch_at BIGINT,
    new_badge_expires_at BIGINT,
    review_notes TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS listing_schedules (
    id TEXT PRIMARY KEY,
    listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    market_id TEXT NOT NULL REFERENCES market_pairs(id),
    timezone TEXT NOT NULL DEFAULT 'Asia/Jakarta',
    scheduled_listing_at BIGINT NOT NULL,
    mm_funding_opens_at BIGINT NOT NULL,
    mm_setup_opens_at BIGINT NOT NULL,
    trading_opens_at BIGINT NOT NULL,
    new_badge_expires_at BIGINT NOT NULL,
    deposit_opens_at BIGINT NOT NULL,
    withdrawal_opens_at BIGINT NOT NULL,
    minimum_mm_base_inventory BIGINT NOT NULL CHECK (minimum_mm_base_inventory >= 0),
    minimum_mm_quote_inventory BIGINT NOT NULL CHECK (minimum_mm_quote_inventory >= 0),
    minimum_bid_depth INTEGER NOT NULL CHECK (minimum_bid_depth >= 0),
    minimum_ask_depth INTEGER NOT NULL CHECK (minimum_ask_depth >= 0),
    maximum_initial_spread_pct NUMERIC(18, 6) NOT NULL CHECK (maximum_initial_spread_pct >= 0),
    schedule_version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    reschedule_reason TEXT
);

CREATE TABLE IF NOT EXISTS market_access (
    market_id TEXT PRIMARY KEY REFERENCES market_pairs(id),
    trading_status TEXT NOT NULL DEFAULT 'CLOSED',
    deposit_status TEXT NOT NULL DEFAULT 'CLOSED',
    withdrawal_status TEXT NOT NULL DEFAULT 'CLOSED',
    public_visibility TEXT NOT NULL DEFAULT 'HIDDEN',
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS listing_events (
    id TEXT PRIMARY KEY,
    listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    previous_state TEXT NOT NULL,
    new_state TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    timestamp BIGINT NOT NULL,
    schedule_version INTEGER NOT NULL,
    metadata_json TEXT,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inventory_allocations (
    id TEXT PRIMARY KEY,
    listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    source_account TEXT NOT NULL,
    target_account TEXT NOT NULL,
    asset TEXT NOT NULL,
    amount BIGINT NOT NULL CHECK (amount > 0),
    actor_id TEXT NOT NULL,
    idempotency_key TEXT UNIQUE NOT NULL,
    tx_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    symbol TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    decimals INTEGER NOT NULL CHECK (decimals >= 0),
    category TEXT NOT NULL,
    color TEXT NOT NULL,
    deposit_enabled INTEGER NOT NULL DEFAULT 1 CHECK (deposit_enabled IN (0, 1)),
    withdrawal_enabled INTEGER NOT NULL DEFAULT 1 CHECK (withdrawal_enabled IN (0, 1)),
    listing_id TEXT REFERENCES listings(id),
    primary_chain TEXT,
    token_standard TEXT,
    contract_address TEXT,
    total_supply NUMERIC(36, 18),
    max_supply NUMERIC(36, 18),
    circulating_supply NUMERIC(36, 18),
    description TEXT,
    website_url TEXT,
    whitepaper_url TEXT,
    explorer_url TEXT,
    genesis_date TEXT,
    initial_price NUMERIC(36, 18),
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_networks (
    id TEXT PRIMARY KEY,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    network_id TEXT NOT NULL,
    network_name TEXT NOT NULL,
    chain_type TEXT NOT NULL,
    native_currency TEXT NOT NULL,
    contract_address TEXT,
    decimals INTEGER NOT NULL CHECK (decimals >= 0),
    min_deposit NUMERIC(36, 18) NOT NULL DEFAULT 0 CHECK (min_deposit >= 0),
    deposit_confirmations INTEGER NOT NULL DEFAULT 12 CHECK (deposit_confirmations >= 0),
    deposit_status TEXT NOT NULL DEFAULT 'OPEN',
    withdrawal_status TEXT NOT NULL DEFAULT 'OPEN',
    withdrawal_fee NUMERIC(36, 18) NOT NULL DEFAULT 0 CHECK (withdrawal_fee >= 0),
    min_withdrawal NUMERIC(36, 18) NOT NULL DEFAULT 0 CHECK (min_withdrawal >= 0),
    max_daily_withdrawal NUMERIC(36, 18),
    is_memo_required INTEGER NOT NULL DEFAULT 0 CHECK (is_memo_required IN (0, 1)),
    explorer_tx_url TEXT,
    explorer_address_url TEXT,
    rpc_endpoint TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    UNIQUE(asset_id, network_id)
);

CREATE TABLE IF NOT EXISTS mm_bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    strategy TEXT NOT NULL,
    account_id TEXT NOT NULL,
    api_key_id TEXT,
    target_market_symbol TEXT NOT NULL,
    mapping_config_json TEXT NOT NULL,
    depth_config_json TEXT,
    risk_profile_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'STOPPED',
    dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
    min_reprice_interval_ms INTEGER NOT NULL DEFAULT 2500,
    min_price_change_bps INTEGER NOT NULL DEFAULT 15,
    target_spread_bps INTEGER NOT NULL DEFAULT 25,
    active_open_orders_count INTEGER NOT NULL DEFAULT 0,
    total_bid_exposure NUMERIC(36, 18) NOT NULL DEFAULT 0,
    total_ask_exposure NUMERIC(36, 18) NOT NULL DEFAULT 0,
    current_base_inventory NUMERIC(36, 18) NOT NULL DEFAULT 0,
    current_quote_inventory NUMERIC(36, 18) NOT NULL DEFAULT 0,
    realized_pnl NUMERIC(36, 18) NOT NULL DEFAULT 0,
    unrealized_pnl NUMERIC(36, 18) NOT NULL DEFAULT 0,
    daily_turnover NUMERIC(36, 18) NOT NULL DEFAULT 0,
    last_repriced_at BIGINT,
    error_message TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS fx_rates (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    pair TEXT NOT NULL,
    rate NUMERIC(24, 8) NOT NULL CHECK (rate > 0),
    expires_at BIGINT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cryptographic_audit_logs (
    id TEXT PRIMARY KEY,
    log_index BIGINT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    bot_id TEXT,
    event_type TEXT NOT NULL,
    previous_hash TEXT NOT NULL,
    current_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    timestamp BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS volume_bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    pair_id TEXT NOT NULL REFERENCES market_pairs(id),
    environment TEXT NOT NULL DEFAULT 'DEMO',
    execution_mode TEXT NOT NULL DEFAULT 'SIMULATION',
    execution_side TEXT NOT NULL DEFAULT 'BUY',
    strategy TEXT NOT NULL DEFAULT 'TWAP',
    status TEXT NOT NULL DEFAULT 'DRAFT',
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    config_version INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL,
    target_qty_atomic TEXT NOT NULL DEFAULT '0' CHECK (target_qty_atomic ~ '^[0-9]+$'),
    remaining_qty_atomic TEXT NOT NULL DEFAULT '0' CHECK (remaining_qty_atomic ~ '^[0-9]+$'),
    executed_qty_atomic TEXT NOT NULL DEFAULT '0' CHECK (executed_qty_atomic ~ '^[0-9]+$'),
    executed_quote_atomic TEXT NOT NULL DEFAULT '0' CHECK (executed_quote_atomic ~ '^[0-9]+$'),
    total_fees_atomic TEXT NOT NULL DEFAULT '0' CHECK (total_fees_atomic ~ '^[0-9]+$'),
    weighted_price_num_atomic TEXT NOT NULL DEFAULT '0' CHECK (weighted_price_num_atomic ~ '^[0-9]+$'),
    daily_executed_quote_atomic TEXT NOT NULL DEFAULT '0' CHECK (daily_executed_quote_atomic ~ '^[0-9]+$'),
    daily_reset_day TEXT NOT NULL DEFAULT '',
    submitted_orders_count INTEGER NOT NULL DEFAULT 0,
    accepted_orders_count INTEGER NOT NULL DEFAULT 0,
    partial_fills_count INTEGER NOT NULL DEFAULT 0,
    filled_orders_count INTEGER NOT NULL DEFAULT 0,
    cancelled_orders_count INTEGER NOT NULL DEFAULT 0,
    rejected_orders_count INTEGER NOT NULL DEFAULT 0,
    expired_orders_count INTEGER NOT NULL DEFAULT 0,
    total_trades_count INTEGER NOT NULL DEFAULT 0,
    total_slippage_bps_sum TEXT NOT NULL DEFAULT '0' CHECK (total_slippage_bps_sum ~ '^[0-9]+$'),
    checkpoint_json TEXT NOT NULL DEFAULT '{}',
    risk_state_json TEXT NOT NULL DEFAULT '{}',
    emergency_stopped INTEGER NOT NULL DEFAULT 0 CHECK (emergency_stopped IN (0, 1)),
    last_execution_at BIGINT,
    last_error TEXT,
    migrated_from_legacy_id TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS volume_bot_orders (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES volume_bots(id) ON DELETE CASCADE,
    idempotency_key TEXT UNIQUE NOT NULL,
    pair_id TEXT NOT NULL,
    execution_mode TEXT NOT NULL DEFAULT 'SIMULATION',
    side TEXT NOT NULL,
    order_type TEXT NOT NULL,
    price_atomic TEXT NOT NULL CHECK (price_atomic ~ '^[0-9]+$'),
    amount_atomic TEXT NOT NULL CHECK (amount_atomic ~ '^[0-9]+$'),
    filled_amount_atomic TEXT NOT NULL DEFAULT '0' CHECK (filled_amount_atomic ~ '^[0-9]+$'),
    remaining_amount_atomic TEXT NOT NULL DEFAULT '0' CHECK (remaining_amount_atomic ~ '^[0-9]+$'),
    status TEXT NOT NULL DEFAULT 'SUBMITTED',
    retry_count INTEGER NOT NULL DEFAULT 0,
    expires_at BIGINT,
    last_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS volume_bot_trades (
    id TEXT PRIMARY KEY,
    trade_id TEXT NOT NULL,
    bot_id TEXT NOT NULL REFERENCES volume_bots(id) ON DELETE CASCADE,
    order_id TEXT NOT NULL,
    pair_id TEXT NOT NULL,
    execution_mode TEXT NOT NULL DEFAULT 'SIMULATION',
    side TEXT NOT NULL,
    price_atomic TEXT NOT NULL CHECK (price_atomic ~ '^[0-9]+$'),
    amount_atomic TEXT NOT NULL CHECK (amount_atomic ~ '^[0-9]+$'),
    quote_total_atomic TEXT NOT NULL CHECK (quote_total_atomic ~ '^[0-9]+$'),
    fee_atomic TEXT NOT NULL DEFAULT '0' CHECK (fee_atomic ~ '^[0-9]+$'),
    fee_asset TEXT NOT NULL,
    slippage_bps INTEGER NOT NULL DEFAULT 0,
    timestamp BIGINT NOT NULL,
    UNIQUE(bot_id, trade_id, execution_mode)
);

CREATE TABLE IF NOT EXISTS volume_bot_logs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES volume_bots(id) ON DELETE CASCADE,
    execution_mode TEXT NOT NULL DEFAULT 'SIMULATION',
    level TEXT NOT NULL DEFAULT 'INFO',
    event_type TEXT NOT NULL,
    message TEXT NOT NULL,
    details_json TEXT,
    timestamp BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS volume_bot_sim_events (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES volume_bots(id) ON DELETE CASCADE,
    pair_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    side TEXT NOT NULL,
    price_atomic TEXT NOT NULL CHECK (price_atomic ~ '^[0-9]+$'),
    amount_atomic TEXT NOT NULL CHECK (amount_atomic ~ '^[0-9]+$'),
    quote_total_atomic TEXT NOT NULL CHECK (quote_total_atomic ~ '^[0-9]+$'),
    fee_atomic TEXT NOT NULL DEFAULT '0' CHECK (fee_atomic ~ '^[0-9]+$'),
    order_id TEXT,
    trade_id TEXT,
    details_json TEXT,
    timestamp BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS volume_bot_config_versions (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES volume_bots(id) ON DELETE CASCADE,
    config_version INTEGER NOT NULL,
    config_json TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    reason TEXT,
    created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_jobs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    bot_type TEXT NOT NULL,
    user_id TEXT NOT NULL,
    environment TEXT NOT NULL DEFAULT 'DEMO',
    idempotency_key TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CLAIMED', 'RUNNING', 'COMPLETED', 'FAILED', 'DEAD_LETTER')),
    priority INTEGER NOT NULL DEFAULT 100,
    payload_json TEXT NOT NULL DEFAULT '{}',
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    next_run_at BIGINT NOT NULL,
    worker_id TEXT,
    locked_until BIGINT,
    started_at BIGINT,
    finished_at BIGINT,
    failure_reason TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS worker_heartbeats (
    worker_id TEXT PRIMARY KEY,
    service_role TEXT NOT NULL,
    pid INTEGER NOT NULL,
    hostname TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'HEALTHY',
    cpu_pct NUMERIC(10, 4) NOT NULL DEFAULT 0,
    event_loop_lag_ms NUMERIC(12, 4) NOT NULL DEFAULT 0,
    event_loop_lag_p99_ms NUMERIC(12, 4) NOT NULL DEFAULT 0,
    memory_rss_mb NUMERIC(12, 4) NOT NULL DEFAULT 0,
    heap_used_mb NUMERIC(12, 4) NOT NULL DEFAULT 0,
    active_jobs INTEGER NOT NULL DEFAULT 0,
    concurrency_limit INTEGER NOT NULL DEFAULT 1,
    last_heartbeat_at BIGINT NOT NULL,
    started_at BIGINT NOT NULL,
    meta_json TEXT,
    updated_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox_events (
    id TEXT PRIMARY KEY,
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    topic TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    published_at BIGINT,
    created_at_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
