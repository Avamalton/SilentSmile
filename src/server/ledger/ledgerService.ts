import crypto from 'node:crypto';
import { DatabaseManager } from '../db/database';
import { calculateBpsFee } from './integerMath';

export type AccountType = 'AVAILABLE' | 'LOCKED_ORDER' | 'LOCKED_WITHDRAW';

export interface LedgerAccountRecord {
  id: string;
  user_id: string;
  asset: string;
  account_type: AccountType;
  balance: number;
  created_at: number;
}

export interface LedgerTransactionRecord {
  id: string;
  idempotency_key: string;
  category: string;
  description: string;
  actor_id: string;
  created_at: number;
}

export interface LedgerEntryRecord {
  id: string;
  transaction_id: string;
  account_id: string;
  asset: string;
  entry_type: 'DEBIT' | 'CREDIT';
  amount: number;
  balance_before: number;
  balance_after: number;
  created_at: number;
}

export interface UserBalanceSummary {
  asset: string;
  available: number;
  lockedOrder: number;
  lockedWithdraw: number;
  total: number;
}

export interface SettleTradeParams {
  pairId: string;
  baseAsset: string;
  quoteAsset: string;
  price: number;
  amount: number;       // In base asset integer units
  quoteTotal: number;   // In quote asset integer units
  buyerId: string;
  sellerId: string;
  buyerIsTaker: boolean;
  buyerFeeBps: number;
  sellerFeeBps: number;
  makerOrderId: string;
  takerOrderId: string;
  idempotencyKey: string;
}

export class LedgerService {
  private dbMgr: DatabaseManager;

  constructor(dbMgr: DatabaseManager) {
    this.dbMgr = dbMgr;
  }

  /**
   * Helper to format account ID deterministically
   */
  public getAccountId(userId: string, asset: string, accountType: AccountType): string {
    return `acc_${userId}_${asset}_${accountType}`;
  }

  /**
   * Retrieves or creates a ledger account record with 0 initial balance
   */
  public async getOrCreateAccount(
    userId: string,
    asset: string,
    accountType: AccountType
  ): Promise<LedgerAccountRecord> {
    const accountId = this.getAccountId(userId, asset, accountType);
    let account = await this.dbMgr.queryOne<LedgerAccountRecord>(
      'SELECT * FROM ledger_accounts WHERE user_id = ? AND asset = ? AND account_type = ?',
      [userId, asset, accountType]
    );

    if (!account) {
      const now = Date.now();
      await this.dbMgr.execute(
        `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
         VALUES (?, ?, ?, ?, 0, ?)
         ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
        [accountId, userId, asset, accountType, now]
      );
      account = await this.dbMgr.queryOne<LedgerAccountRecord>(
        'SELECT * FROM ledger_accounts WHERE user_id = ? AND asset = ? AND account_type = ?',
        [userId, asset, accountType]
      );
      if (!account) {
        throw new Error(`Failed to initialize account: ${accountId}`);
      }
    }

    return account;
  }

  /**
   * Get balance overview for a single user and asset
   */
  public async getBalance(userId: string, asset: string): Promise<UserBalanceSummary> {
    const avail = (await this.getOrCreateAccount(userId, asset, 'AVAILABLE')).balance;
    const lockedOrd = (await this.getOrCreateAccount(userId, asset, 'LOCKED_ORDER')).balance;
    const lockedWtd = (await this.getOrCreateAccount(userId, asset, 'LOCKED_WITHDRAW')).balance;

    return {
      asset,
      available: avail,
      lockedOrder: lockedOrd,
      lockedWithdraw: lockedWtd,
      total: avail + lockedOrd + lockedWtd,
    };
  }

  /**
   * Get all asset balances for a user
   */
  public async getAllBalances(userId: string): Promise<Record<string, UserBalanceSummary>> {
    const assets = ['IDR', 'BTC', 'ETH', 'SOL', 'DNA', 'USDT', 'MOCK'];
    const result: Record<string, UserBalanceSummary> = {};
    for (const a of assets) {
      result[a] = await this.getBalance(userId, a);
    }
    return result;
  }

  /**
   * Post a double-entry transaction.
   * Uses PostgreSQL ACID transaction with deterministic sorted `SELECT ... FOR UPDATE`
   * row locking and automatic deadlock retry to guarantee linearizable financial invariants.
   */
  public async postTransaction(
    idempotencyKey: string,
    category: string,
    description: string,
    actorId: string,
    mutations: Array<{
      userId: string;
      asset: string;
      accountType: AccountType;
      entryType: 'DEBIT' | 'CREDIT';
      amount: number; // strictly positive integer
    }>
  ): Promise<LedgerTransactionRecord> {
    if (mutations.length < 2) {
      throw new Error('Double-entry transaction requires at least 2 entries');
    }

    // Fast path idempotency check
    const existing = await this.dbMgr.queryOne<LedgerTransactionRecord>(
      'SELECT * FROM ledger_transactions WHERE idempotency_key = ?',
      [idempotencyKey]
    );
    if (existing) {
      return existing;
    }

    // Validate entries
    for (const m of mutations) {
      if (m.amount <= 0 || !Number.isInteger(m.amount)) {
        throw new Error(`Invalid mutation amount: ${m.amount}. Must be positive integer.`);
      }
    }

    // Group by asset and verify balanced movements
    const assetNet = new Map<string, number>();
    for (const m of mutations) {
      const net = (m.entryType === 'CREDIT' ? 1 : -1) * m.amount;
      assetNet.set(m.asset, (assetNet.get(m.asset) || 0) + net);
    }

    for (const [asset, net] of assetNet.entries()) {
      if (net !== 0) {
        throw new Error(
          `Unbalanced double-entry ledger transaction for asset ${asset}: net sum is ${net}, expected 0`
        );
      }
    }

    return this.dbMgr.runInTransaction(
      async () => {
        // Re-check idempotency inside transaction boundary
        const txExisting = await this.dbMgr.queryOne<LedgerTransactionRecord>(
          'SELECT * FROM ledger_transactions WHERE idempotency_key = ?',
          [idempotencyKey]
        );
        if (txExisting) {
          return txExisting;
        }

        const now = Date.now();
        const txId = `ltx_${crypto.randomBytes(8).toString('hex')}`;

        await this.dbMgr.execute(
          `INSERT INTO ledger_transactions (id, idempotency_key, category, description, actor_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [txId, idempotencyKey, category, description, actorId, now]
        );

        // Deduplicate & deterministically sort target account IDs before acquiring FOR UPDATE locks
        // to eliminate AB-BA deadlocks under high concurrency.
        const uniqueTargets = new Map<
          string,
          { accountId: string; userId: string; asset: string; accountType: AccountType }
        >();
        for (const m of mutations) {
          const accountId = this.getAccountId(m.userId, m.asset, m.accountType);
          if (!uniqueTargets.has(accountId)) {
            uniqueTargets.set(accountId, {
              accountId,
              userId: m.userId,
              asset: m.asset,
              accountType: m.accountType,
            });
          }
        }
        const sortedTargets = Array.from(uniqueTargets.values()).sort((a, b) =>
          a.accountId.localeCompare(b.accountId)
        );

        const accountBalances = new Map<string, number>();
        for (const target of sortedTargets) {
          await this.dbMgr.execute(
            `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
             VALUES (?, ?, ?, ?, 0, ?)
             ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
            [target.accountId, target.userId, target.asset, target.accountType, now]
          );
          const lockedRow = await this.dbMgr.queryOne<LedgerAccountRecord>(
            'SELECT * FROM ledger_accounts WHERE id = ? FOR UPDATE',
            [target.accountId]
          );
          if (!lockedRow) {
            throw new Error(`Failed to lock ledger account: ${target.accountId}`);
          }
          accountBalances.set(target.accountId, Number(lockedRow.balance));
        }

        for (const m of mutations) {
          const accountId = this.getAccountId(m.userId, m.asset, m.accountType);
          const before = accountBalances.get(accountId) ?? 0;
          const delta = m.entryType === 'CREDIT' ? m.amount : -m.amount;
          const after = before + delta;

          // Disallow negative balances on user accounts (allow system treasury to track net issued)
          if (after < 0 && !m.userId.startsWith('sys_')) {
            throw new Error(
              `Insufficient balance for account ${accountId}. Available: ${before}, required: ${m.amount}`
            );
          }

          accountBalances.set(accountId, after);

          const entryId = `len_${crypto.randomBytes(8).toString('hex')}`;
          await this.dbMgr.execute(
            `INSERT INTO ledger_entries (id, transaction_id, account_id, asset, entry_type, amount, balance_before, balance_after, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [entryId, txId, accountId, m.asset, m.entryType, m.amount, before, after, now]
          );

          await this.dbMgr.execute('UPDATE ledger_accounts SET balance = ? WHERE id = ?', [
            after,
            accountId,
          ]);
        }

        const createdTx = await this.dbMgr.queryOne<LedgerTransactionRecord>(
          'SELECT * FROM ledger_transactions WHERE id = ?',
          [txId]
        );
        if (!createdTx) throw new Error('Transaction creation failed');
        return createdTx;
      },
      { maxRetries: 3 }
    );
  }

  /**
   * Deposit: external funding into user available balance.
   */
  public async deposit(
    userId: string,
    asset: string,
    amount: number,
    idempotencyKey: string,
    description: string = 'Deposit'
  ): Promise<LedgerTransactionRecord> {
    return this.postTransaction(idempotencyKey, 'DEPOSIT', description, userId, [
      { userId: 'sys_treasury', asset, accountType: 'AVAILABLE', entryType: 'DEBIT', amount },
      { userId, asset, accountType: 'AVAILABLE', entryType: 'CREDIT', amount },
    ]);
  }

  /**
   * Transfer: balanced double-entry movement between two accounts.
   */
  public async transfer(
    fromUserId: string,
    toUserId: string,
    asset: string,
    amount: number,
    idempotencyKey: string,
    category: string = 'TRANSFER',
    description: string = 'Transfer'
  ): Promise<LedgerTransactionRecord> {
    return this.postTransaction(idempotencyKey, category, description, fromUserId, [
      { userId: fromUserId, asset, accountType: 'AVAILABLE', entryType: 'DEBIT', amount },
      { userId: toUserId, asset, accountType: 'AVAILABLE', entryType: 'CREDIT', amount },
    ]);
  }

  /**
   * Lock funds when an order is placed: AVAILABLE -> LOCKED_ORDER
   */
  public async lockOrderFunds(
    userId: string,
    asset: string,
    amount: number,
    idempotencyKey: string,
    orderId: string
  ): Promise<LedgerTransactionRecord> {
    return this.postTransaction(
      idempotencyKey,
      'ORDER_LOCK',
      `Locked funds for order ${orderId}`,
      userId,
      [
        { userId, asset, accountType: 'AVAILABLE', entryType: 'DEBIT', amount },
        { userId, asset, accountType: 'LOCKED_ORDER', entryType: 'CREDIT', amount },
      ]
    );
  }

  /**
   * Unlock funds when an order is cancelled or partially unfulfilled: LOCKED_ORDER -> AVAILABLE
   */
  public async unlockOrderFunds(
    userId: string,
    asset: string,
    amount: number,
    idempotencyKey: string,
    reason: string = 'Order Cancellation'
  ): Promise<LedgerTransactionRecord> {
    return this.postTransaction(idempotencyKey, 'ORDER_UNLOCK', reason, userId, [
      { userId, asset, accountType: 'LOCKED_ORDER', entryType: 'DEBIT', amount },
      { userId, asset, accountType: 'AVAILABLE', entryType: 'CREDIT', amount },
    ]);
  }

  /**
   * Request withdrawal: AVAILABLE -> LOCKED_WITHDRAW
   */
  public async lockWithdrawalFunds(
    userId: string,
    asset: string,
    amount: number,
    idempotencyKey: string,
    withdrawalId: string
  ): Promise<LedgerTransactionRecord> {
    return this.postTransaction(
      idempotencyKey,
      'WITHDRAW_LOCK',
      `Reserved funds for withdrawal ${withdrawalId}`,
      userId,
      [
        { userId, asset, accountType: 'AVAILABLE', entryType: 'DEBIT', amount },
        { userId, asset, accountType: 'LOCKED_WITHDRAW', entryType: 'CREDIT', amount },
      ]
    );
  }

  /**
   * Finalize approved withdrawal: LOCKED_WITHDRAW -> sys_treasury & sys_fee_vault
   */
  public async executeWithdrawal(
    userId: string,
    asset: string,
    totalAmount: number,
    feeAmount: number,
    idempotencyKey: string,
    withdrawalId: string
  ): Promise<LedgerTransactionRecord> {
    const netPayout = totalAmount - feeAmount;
    if (netPayout < 0) {
      throw new Error('Fee cannot exceed withdrawal amount');
    }

    const mutations: Array<{
      userId: string;
      asset: string;
      accountType: AccountType;
      entryType: 'DEBIT' | 'CREDIT';
      amount: number;
    }> = [
      { userId, asset, accountType: 'LOCKED_WITHDRAW', entryType: 'DEBIT', amount: totalAmount },
      { userId: 'sys_treasury', asset, accountType: 'AVAILABLE', entryType: 'CREDIT', amount: netPayout },
    ];

    if (feeAmount > 0) {
      mutations.push({
        userId: 'sys_fee_vault',
        asset,
        accountType: 'AVAILABLE',
        entryType: 'CREDIT',
        amount: feeAmount,
      });
    }

    return this.postTransaction(
      idempotencyKey,
      'WITHDRAW_EXECUTE',
      `Executed withdrawal ${withdrawalId}`,
      userId,
      mutations
    );
  }

  /**
   * Reject / Cancel withdrawal: LOCKED_WITHDRAW -> AVAILABLE
   */
  public async rejectWithdrawalFunds(
    userId: string,
    asset: string,
    amount: number,
    idempotencyKey: string,
    withdrawalId: string
  ): Promise<LedgerTransactionRecord> {
    return this.postTransaction(
      idempotencyKey,
      'WITHDRAW_REJECT',
      `Returned rejected withdrawal ${withdrawalId}`,
      userId,
      [
        { userId, asset, accountType: 'LOCKED_WITHDRAW', entryType: 'DEBIT', amount },
        { userId, asset, accountType: 'AVAILABLE', entryType: 'CREDIT', amount },
      ]
    );
  }

  /**
   * Settle trade execution between Buyer and Seller with Maker/Taker fees.
   */
  public async settleTrade(params: SettleTradeParams): Promise<LedgerTransactionRecord> {
    const {
      pairId,
      baseAsset,
      quoteAsset,
      price,
      amount,
      quoteTotal,
      buyerId,
      sellerId,
      buyerFeeBps,
      sellerFeeBps,
      makerOrderId,
      takerOrderId,
      idempotencyKey,
    } = params;

    const { netAmount: buyerBaseReceived, feeAmount: buyerBaseFee } = calculateBpsFee(
      amount,
      buyerFeeBps
    );
    const { netAmount: sellerQuoteReceived, feeAmount: sellerQuoteFee } = calculateBpsFee(
      quoteTotal,
      sellerFeeBps
    );

    const baseMutations: Array<{
      userId: string;
      asset: string;
      accountType: AccountType;
      entryType: 'DEBIT' | 'CREDIT';
      amount: number;
    }> = [
      { userId: sellerId, asset: baseAsset, accountType: 'LOCKED_ORDER', entryType: 'DEBIT', amount },
      { userId: buyerId, asset: baseAsset, accountType: 'AVAILABLE', entryType: 'CREDIT', amount: buyerBaseReceived },
    ];
    if (buyerBaseFee > 0) {
      baseMutations.push({
        userId: 'sys_fee_vault',
        asset: baseAsset,
        accountType: 'AVAILABLE',
        entryType: 'CREDIT',
        amount: buyerBaseFee,
      });
    }

    const quoteMutations: Array<{
      userId: string;
      asset: string;
      accountType: AccountType;
      entryType: 'DEBIT' | 'CREDIT';
      amount: number;
    }> = [
      { userId: buyerId, asset: quoteAsset, accountType: 'LOCKED_ORDER', entryType: 'DEBIT', amount: quoteTotal },
      { userId: sellerId, asset: quoteAsset, accountType: 'AVAILABLE', entryType: 'CREDIT', amount: sellerQuoteReceived },
    ];
    if (sellerQuoteFee > 0) {
      quoteMutations.push({
        userId: 'sys_fee_vault',
        asset: quoteAsset,
        accountType: 'AVAILABLE',
        entryType: 'CREDIT',
        amount: sellerQuoteFee,
      });
    }

    const allMutations = [...baseMutations, ...quoteMutations];

    return this.postTransaction(
      idempotencyKey,
      'TRADE_SETTLEMENT',
      `Settled trade on ${pairId}: ${amount} @ ${price} (Maker: ${makerOrderId}, Taker: ${takerOrderId})`,
      'sys_matching_engine',
      allMutations
    );
  }

  /**
   * Complete Ledger Audit & Invariance Check
   */
  public async verifyLedgerIntegrity(): Promise<{
    isValid: boolean;
    errors: string[];
    transactionCount: number;
    accountCount: number;
  }> {
    const errors: string[] = [];

    const txCountRow = await this.dbMgr.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM ledger_transactions'
    );
    const accCountRow = await this.dbMgr.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM ledger_accounts'
    );

    // Check 1: Every transaction has balanced debits and credits per asset
    const unbalanced = await this.dbMgr.query<{
      transaction_id: string;
      asset: string;
      net: number;
    }>(
      `SELECT transaction_id, asset,
              SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE -amount END) AS net
       FROM ledger_entries
       GROUP BY transaction_id, asset
       HAVING SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE -amount END) != 0`
    );
    for (const row of unbalanced) {
      errors.push(
        `Transaction ${row.transaction_id} is unbalanced for ${row.asset}: net delta ${row.net}`
      );
    }

    // Check 2: Account balance equals sum of its entries
    const mismatchedAccounts = await this.dbMgr.query<{
      id: string;
      balance: number;
      computed: number;
    }>(
      `SELECT a.id, a.balance,
              COALESCE(SUM(CASE WHEN e.entry_type = 'CREDIT' THEN e.amount ELSE -e.amount END), 0) AS computed
       FROM ledger_accounts a
       LEFT JOIN ledger_entries e ON e.account_id = a.id
       GROUP BY a.id, a.balance
       HAVING a.balance != COALESCE(SUM(CASE WHEN e.entry_type = 'CREDIT' THEN e.amount ELSE -e.amount END), 0)`
    );
    for (const acc of mismatchedAccounts) {
      errors.push(
        `Account ${acc.id} balance mismatch: recorded ${acc.balance}, computed from entries ${acc.computed}`
      );
    }

    return {
      isValid: errors.length === 0,
      errors,
      transactionCount: Number(txCountRow?.cnt || 0),
      accountCount: Number(accCountRow?.cnt || 0),
    };
  }
}
