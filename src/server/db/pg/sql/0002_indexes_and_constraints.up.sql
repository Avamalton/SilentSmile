-- 0002_indexes_and_constraints.up.sql
-- Production PostgreSQL indexes (including partial indexes for hot paths)

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON user_sessions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_revoked_expiry ON user_sessions(expires_at) WHERE is_revoked = 1;

CREATE INDEX IF NOT EXISTS idx_ledger_acc_user_asset ON ledger_accounts(user_id, asset);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx ON ledger_entries(transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_account_ts ON ledger_entries(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_pair_status ON orders(pair_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_active_book ON orders(pair_id, side, price) WHERE status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED');

CREATE INDEX IF NOT EXISTS idx_trades_pair_ts ON trades(pair_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_trades_maker_order ON trades(maker_order_id);
CREATE INDEX IF NOT EXISTS idx_trades_taker_order ON trades(taker_order_id);

CREATE INDEX IF NOT EXISTS idx_engine_events_pair ON engine_events(pair_id, seq_id);

CREATE INDEX IF NOT EXISTS idx_crypto_addresses_user ON crypto_addresses(user_id, asset, chain);
CREATE INDEX IF NOT EXISTS idx_withdrawals_user_created ON withdrawals(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawals_pending ON withdrawals(created_at ASC) WHERE status = 'pending_approval';

CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_crypto_audit_idx ON cryptographic_audit_logs(log_index DESC);

CREATE INDEX IF NOT EXISTS idx_listings_market ON listings(market_id);
CREATE INDEX IF NOT EXISTS idx_listings_status ON listings(status);
CREATE INDEX IF NOT EXISTS idx_listing_events_listing ON listing_events(listing_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_asset_networks_asset ON asset_networks(asset_id);
CREATE INDEX IF NOT EXISTS idx_mm_bots_account ON mm_bots(account_id);

CREATE INDEX IF NOT EXISTS idx_vol_bots_owner ON volume_bots(owner_id);
CREATE INDEX IF NOT EXISTS idx_vol_bots_status ON volume_bots(status, enabled);
CREATE INDEX IF NOT EXISTS idx_vol_bots_pair_env ON volume_bots(pair_id, environment);
CREATE INDEX IF NOT EXISTS idx_vol_bot_orders_bot ON volume_bot_orders(bot_id, status);
CREATE INDEX IF NOT EXISTS idx_vol_bot_trades_bot ON volume_bot_trades(bot_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_vol_bot_logs_bot ON volume_bot_logs(bot_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_vol_bot_sim_bot ON volume_bot_sim_events(bot_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_vol_bot_cfg_hist ON volume_bot_config_versions(bot_id, config_version DESC);

CREATE INDEX IF NOT EXISTS idx_bot_jobs_claim ON bot_jobs(status, next_run_at, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_bot_jobs_bot ON bot_jobs(bot_id, status);
CREATE INDEX IF NOT EXISTS idx_worker_heartbeats_role ON worker_heartbeats(service_role, last_heartbeat_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events(status, created_at);
