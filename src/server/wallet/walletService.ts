import crypto from 'node:crypto';
import { DatabaseManager } from '../db/database';
import { LedgerService } from '../ledger/ledgerService';
import { KycService } from '../kyc/kycService';

export interface CryptoAddressRecord {
  id: string;
  user_id: string;
  asset: string;
  chain: string;
  address: string;
  memo_tag: string | null;
  created_at: number;
}

export interface WithdrawalRecord {
  id: string;
  user_id: string;
  asset: string;
  amount: number;
  fee: number;
  destination_address: string;
  destination_bank_name: string | null;
  destination_account_name: string | null;
  status: 'pending_approval' | 'approved' | 'rejected' | 'completed';
  approved_by: string | null;
  tx_hash: string | null;
  created_at: number;
  updated_at: number;
}

export interface VirtualAccountInfo {
  bankCode: string;
  accountNumber: string;
  accountName: string;
  amountExpected?: number;
  expiresAt: number;
}

export class WalletService {
  private dbMgr: DatabaseManager;
  private ledger: LedgerService;
  private kycService: KycService;

  constructor(dbMgr: DatabaseManager, ledger: LedgerService, kycService: KycService) {
    this.dbMgr = dbMgr;
    this.ledger = ledger;
    this.kycService = kycService;
  }

  /**
   * Generates or retrieves an on-chain deposit address for a user.
   */
  public async getOrCreateDepositAddress(
    userId: string,
    asset: string,
    chain: string
  ): Promise<CryptoAddressRecord> {
    const existing = await this.dbMgr.queryOne<CryptoAddressRecord>(
      'SELECT * FROM crypto_addresses WHERE user_id = ? AND asset = ? AND chain = ?',
      [userId, asset, chain]
    );
    if (existing) return existing;

    const id = `addr_${crypto.randomBytes(8).toString('hex')}`;
    let address = '';
    const memoTag: string | null = null;

    if (chain.toUpperCase() === 'BITCOIN') {
      address = `bc1q${crypto.randomBytes(16).toString('hex').substring(0, 32)}`;
    } else if (chain.toUpperCase() === 'SOLANA') {
      address = `${crypto.randomBytes(22).toString('base64url').substring(0, 44)}`;
    } else if (chain.toUpperCase() === 'TRON') {
      address = `T${crypto.randomBytes(16).toString('hex').substring(0, 33)}`;
    } else {
      address = `0x${crypto.randomBytes(20).toString('hex')}`;
    }

    const now = Date.now();
    await this.dbMgr.execute(
      `INSERT INTO crypto_addresses (id, user_id, asset, chain, address, memo_tag, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, asset, chain, address, memoTag, now]
    );

    return (await this.dbMgr.queryOne<CryptoAddressRecord>(
      'SELECT * FROM crypto_addresses WHERE id = ?',
      [id]
    ))!;
  }

  /**
   * Simulates an incoming blockchain deposit event with N-block confirmation.
   */
  public async simulateChainDeposit(params: {
    address: string;
    amount: number;
    txHash?: string;
    confirmations?: number;
  }): Promise<{ success: boolean; txId?: string; message: string }> {
    const { address, amount, txHash, confirmations = 6 } = params;

    const addrRecord = await this.dbMgr.queryOne<CryptoAddressRecord>(
      'SELECT * FROM crypto_addresses WHERE address = ?',
      [address]
    );

    if (!addrRecord) {
      throw new Error(`Deposit address ${address} does not belong to any registered user`);
    }

    const hash = txHash || `0x${crypto.randomBytes(32).toString('hex')}`;
    const idempotencyKey = `dep_chain_${hash}`;

    const tx = await this.ledger.deposit(
      addrRecord.user_id,
      addrRecord.asset,
      amount,
      idempotencyKey,
      `On-chain deposit via ${addrRecord.chain} (${confirmations} confirmations)`
    );

    return {
      success: true,
      txId: tx.id,
      message: `Successfully credited ${amount} ${addrRecord.asset} after ${confirmations} block confirmations.`,
    };
  }

  /**
   * Request a withdrawal (Crypto or IDR Fiat) inside an atomic transaction.
   */
  public async requestWithdrawal(params: {
    userId: string;
    asset: string;
    amount: number;
    fee: number;
    destinationAddress: string;
    destinationBankName?: string;
    destinationAccountName?: string;
  }): Promise<WithdrawalRecord> {
    const { userId, asset, amount, fee, destinationAddress, destinationBankName, destinationAccountName } = params;

    if (amount <= 0 || !Number.isInteger(amount)) {
      throw new Error('Withdrawal amount must be a positive integer');
    }

    const user = await this.dbMgr.queryOne<any>('SELECT * FROM users WHERE id = ?', [userId]);
    if (!user) throw new Error('User not found');

    if (user.status === 'frozen') {
      throw new Error('Account is currently frozen. Withdrawals disabled.');
    }

    if (user.kyc_level === 0) {
      throw new Error('KYC verification required before requesting withdrawals. Please complete KYC Level 1.');
    }

    if (asset === 'IDR') {
      if (!destinationAccountName || !destinationBankName) {
        throw new Error('Bank name and account holder name required for IDR withdrawal');
      }

      const kycApp = await this.kycService.getApplicationByUserId(userId);
      if (!kycApp || kycApp.status !== 'approved') {
        throw new Error('Approved KYC required for IDR bank disbursement');
      }

      const cleanKycName = kycApp.full_name.trim().toLowerCase();
      const cleanBankName = destinationAccountName.trim().toLowerCase();
      if (!cleanKycName.includes(cleanBankName) && !cleanBankName.includes(cleanKycName)) {
        throw new Error(
          `Bank account name mismatch: Destination name '${destinationAccountName}' does not match KYC verified name '${kycApp.full_name}'. By regulatory compliance, third-party withdrawals are prohibited.`
        );
      }
    }

    const withdrawalId = `wtd_${crypto.randomBytes(8).toString('hex')}`;
    const idempotencyKey = `lock_${withdrawalId}`;
    const now = Date.now();

    return this.dbMgr.runInTransaction(async () => {
      await this.ledger.lockWithdrawalFunds(userId, asset, amount, idempotencyKey, withdrawalId);

      await this.dbMgr.execute(
        `INSERT INTO withdrawals (id, user_id, asset, amount, fee, destination_address, destination_bank_name, destination_account_name, status, approved_by, tx_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', NULL, NULL, ?, ?)`,
        [
          withdrawalId,
          userId,
          asset,
          amount,
          fee,
          destinationAddress,
          destinationBankName || null,
          destinationAccountName || null,
          now,
          now,
        ]
      );

      return (await this.dbMgr.queryOne<WithdrawalRecord>(
        'SELECT * FROM withdrawals WHERE id = ?',
        [withdrawalId]
      ))!;
    });
  }

  /**
   * Admin approve and execute withdrawal with SELECT ... FOR UPDATE row locking.
   */
  public async approveWithdrawal(
    withdrawalId: string,
    reviewerId: string,
    txHash?: string
  ): Promise<WithdrawalRecord> {
    const hash = txHash || `0x${crypto.randomBytes(32).toString('hex')}`;
    const idempotencyKey = `exec_${withdrawalId}`;
    const now = Date.now();

    await this.dbMgr.runInTransaction(async () => {
      const wtd = await this.dbMgr.queryOne<WithdrawalRecord>(
        'SELECT * FROM withdrawals WHERE id = ? FOR UPDATE',
        [withdrawalId]
      );
      if (!wtd) throw new Error('Withdrawal record not found');
      if (wtd.status !== 'pending_approval') {
        throw new Error(`Withdrawal cannot be approved in status ${wtd.status}`);
      }

      await this.ledger.executeWithdrawal(
        wtd.user_id,
        wtd.asset,
        wtd.amount,
        wtd.fee,
        idempotencyKey,
        withdrawalId
      );

      await this.dbMgr.execute(
        `UPDATE withdrawals
         SET status = 'completed', approved_by = ?, tx_hash = ?, updated_at = ?
         WHERE id = ?`,
        [reviewerId, hash, now, withdrawalId]
      );
    });

    return (await this.dbMgr.queryOne<WithdrawalRecord>(
      'SELECT * FROM withdrawals WHERE id = ?',
      [withdrawalId]
    ))!;
  }

  /**
   * Admin reject withdrawal with SELECT ... FOR UPDATE row locking.
   */
  public async rejectWithdrawal(
    withdrawalId: string,
    reviewerId: string,
    _reason: string
  ): Promise<WithdrawalRecord> {
    const idempotencyKey = `reject_${withdrawalId}`;
    const now = Date.now();

    await this.dbMgr.runInTransaction(async () => {
      const wtd = await this.dbMgr.queryOne<WithdrawalRecord>(
        'SELECT * FROM withdrawals WHERE id = ? FOR UPDATE',
        [withdrawalId]
      );
      if (!wtd) throw new Error('Withdrawal record not found');
      if (wtd.status !== 'pending_approval') {
        throw new Error(`Withdrawal cannot be rejected in status ${wtd.status}`);
      }

      await this.ledger.rejectWithdrawalFunds(
        wtd.user_id,
        wtd.asset,
        wtd.amount,
        idempotencyKey,
        withdrawalId
      );

      await this.dbMgr.execute(
        `UPDATE withdrawals
         SET status = 'rejected', approved_by = ?, updated_at = ?
         WHERE id = ?`,
        [reviewerId, now, withdrawalId]
      );
    });

    return (await this.dbMgr.queryOne<WithdrawalRecord>(
      'SELECT * FROM withdrawals WHERE id = ?',
      [withdrawalId]
    ))!;
  }

  /**
   * Virtual Account Sandbox Adapter
   */
  public async createVirtualAccount(userId: string, bankCode: string): Promise<VirtualAccountInfo> {
    const user = await this.dbMgr.queryOne<any>('SELECT email FROM users WHERE id = ?', [userId]);
    const cleanBank = bankCode.toUpperCase();
    const bankPrefixes: Record<string, string> = {
      BCA: '8808',
      MANDIRI: '8910',
      BRI: '0220',
      BNI: '9880',
    };
    const prefix = bankPrefixes[cleanBank] || '8888';
    const accNum = `${prefix}${userId.replace(/[^0-9]/g, '').padEnd(8, '0').slice(0, 8)}`;
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;

    return {
      bankCode: cleanBank,
      accountNumber: accNum,
      accountName: `SILENT SMILE - ${user?.email.split('@')[0].toUpperCase() || 'USER'}`,
      expiresAt,
    };
  }

  /**
   * Virtual Account Webhook Simulator
   */
  public async simulateVaPaymentWebhook(params: {
    virtualAccountNumber: string;
    paidAmount: number;
    userId: string;
  }): Promise<{ success: boolean; txId: string; message: string }> {
    const { virtualAccountNumber, paidAmount, userId } = params;

    if (paidAmount <= 0) {
      throw new Error('Paid amount must be greater than zero');
    }

    const idempotencyKey = `va_pay_${virtualAccountNumber}_${Date.now()}`;
    const tx = await this.ledger.deposit(
      userId,
      'IDR',
      paidAmount,
      idempotencyKey,
      `IDR Virtual Account payment (${virtualAccountNumber})`
    );

    return {
      success: true,
      txId: tx.id,
      message: `Payment of Rp ${paidAmount.toLocaleString()} received and credited to user account.`,
    };
  }
}
