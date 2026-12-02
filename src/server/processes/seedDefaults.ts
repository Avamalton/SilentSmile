import { DatabaseManager } from '../db/database';
import { AuthService } from '../auth/authService';
import { LedgerService } from '../ledger/ledgerService';

export async function seedDefaultAccounts(
  dbManager: DatabaseManager,
  authService: AuthService,
  ledgerService: LedgerService
): Promise<void> {
  const existingAdmin = await dbManager.queryOne<{ id: string }>('SELECT id FROM users WHERE email = ?', ['admin@silentsmile.io']);
  if (!existingAdmin) {
    try {
      const admin = await authService.register('admin@silentsmile.io', 'AdminPass123!', 'admin');
      await ledgerService.deposit(admin.id, 'IDR', 50000000000, 'seed_admin_idr', 'Initial Capital');
      await ledgerService.deposit(admin.id, 'BTC', 5000000000, 'seed_admin_btc', 'Initial Capital');
      await ledgerService.deposit(admin.id, 'ETH', 500000000, 'seed_admin_eth', 'Initial Capital');
      await ledgerService.deposit(admin.id, 'SOL', 50000000, 'seed_admin_sol', 'Initial Capital');
      await ledgerService.deposit(admin.id, 'DNA', 50000000, 'seed_admin_dna', 'Initial Capital');
      await ledgerService.deposit(admin.id, 'USDT', 50000000, 'seed_admin_usdt', 'Initial Capital');
    } catch {}
  }

  const existingMm = await dbManager.queryOne<{ id: string }>('SELECT id FROM users WHERE id = ?', ['usr_mm_01']);
  if (!existingMm) {
    try {
      const now = Date.now();
      await dbManager.execute(
        `INSERT INTO users (id, email, password_hash, role, status, kyc_level, created_at, updated_at)
         VALUES ('usr_mm_01', 'mm@silentsmile.io', 'seeded_mm_hash', 'market_maker', 'active', 2, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        [now, now]
      );
      await ledgerService.deposit('usr_mm_01', 'IDR', 50000000000, 'seed_mm_idr_01', 'MM Initial Liquidity');
      await ledgerService.deposit('usr_mm_01', 'BTC', 2500000000, 'seed_mm_btc_01', 'MM Initial Liquidity');
      await ledgerService.deposit('usr_mm_01', 'ETH', 250000000, 'seed_mm_eth_01', 'MM Initial Liquidity');
      await ledgerService.deposit('usr_mm_01', 'SOL', 50000000, 'seed_mm_sol_01', 'MM Initial Liquidity');
      await ledgerService.deposit('usr_mm_01', 'DNA', 50000000, 'seed_mm_dna_01', 'MM Initial Liquidity');
      await ledgerService.deposit('usr_mm_01', 'USDT', 50000000, 'seed_mm_usdt_01', 'MM Initial Liquidity');
      await ledgerService.deposit('usr_mm_01', 'MOCK', 50000000, 'seed_mm_mock_01', 'MM Initial Liquidity');
    } catch {}
  }

  const existingTrader = await dbManager.queryOne('SELECT id FROM users WHERE email = ?', ['trader@silentsmile.io']);
  if (!existingTrader) {
    try {
      const trader = await authService.register('trader@silentsmile.io', 'TraderPass123!', 'trader');
      await ledgerService.deposit(trader.id, 'IDR', 250000000, 'seed_trader_idr', 'Welcome Bonus Demo Deposit');
      await ledgerService.deposit(trader.id, 'BTC', 25000000, 'seed_trader_btc', 'Welcome Bonus Demo Deposit');
      await ledgerService.deposit(trader.id, 'ETH', 10000000, 'seed_trader_eth', 'Welcome Bonus Demo Deposit');
    } catch {}
  }
}
