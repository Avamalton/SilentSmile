import { DatabaseManager } from './database';
import { runPgMigrations } from './pg/pgMigrations';

export async function runMigrations(dbMgr: DatabaseManager): Promise<void> {
  // 1. Run versioned PostgreSQL DDL & index migrations with SHA-256 checksum validation
  await runPgMigrations(dbMgr);

  // 2. Seed idempotent foundational exchange records (ON CONFLICT DO NOTHING)
  const now = Date.now();
  const systemAccounts = [
    { userId: 'sys_treasury', asset: 'IDR' },
    { userId: 'sys_treasury', asset: 'BTC' },
    { userId: 'sys_treasury', asset: 'ETH' },
    { userId: 'sys_treasury', asset: 'SOL' },
    { userId: 'sys_treasury', asset: 'DNA' },
    { userId: 'sys_treasury', asset: 'USDT' },
    { userId: 'sys_fee_vault', asset: 'IDR' },
    { userId: 'sys_fee_vault', asset: 'BTC' },
    { userId: 'sys_fee_vault', asset: 'ETH' },
    { userId: 'sys_fee_vault', asset: 'SOL' },
    { userId: 'sys_fee_vault', asset: 'DNA' },
    { userId: 'sys_fee_vault', asset: 'USDT' },
  ];

  await dbMgr.runInTransaction(async () => {
    for (const acc of systemAccounts) {
      const id = `acc_${acc.userId}_${acc.asset}_AVAILABLE`;
      await dbMgr.execute(
        `INSERT INTO ledger_accounts (id, user_id, asset, account_type, balance, created_at)
         VALUES (?, ?, ?, 'AVAILABLE', 0, ?)
         ON CONFLICT (user_id, asset, account_type) DO NOTHING`,
        [id, acc.userId, acc.asset, now]
      );
    }

    // Initialize Market Pairs if empty
    const pairCount = await dbMgr.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM market_pairs');
    if (!pairCount || Number(pairCount.count) === 0) {
      const defaultPairs = [
        { id: 'BTC/IDR', base: 'BTC', quote: 'IDR', basePrec: 8, quotePrec: 0, minSize: 10000, maker: 10, taker: 15 },
        { id: 'ETH/IDR', base: 'ETH', quote: 'IDR', basePrec: 6, quotePrec: 0, minSize: 100000, maker: 10, taker: 15 },
        { id: 'SOL/IDR', base: 'SOL', quote: 'IDR', basePrec: 4, quotePrec: 0, minSize: 1000000, maker: 10, taker: 15 },
        { id: 'DNA/IDR', base: 'DNA', quote: 'IDR', basePrec: 2, quotePrec: 0, minSize: 1000000, maker: 10, taker: 15 },
        { id: 'USDT/IDR', base: 'USDT', quote: 'IDR', basePrec: 2, quotePrec: 0, minSize: 100, maker: 5, taker: 10 },
      ];

      for (const p of defaultPairs) {
        await dbMgr.execute(
          `INSERT INTO market_pairs (id, base_asset, quote_asset, base_precision, quote_precision, min_order_size, maker_fee_bps, taker_fee_bps, is_active, trading_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'OPEN')
           ON CONFLICT (id) DO NOTHING`,
          [p.id, p.base, p.quote, p.basePrec, p.quotePrec, p.minSize, p.maker, p.taker]
        );
      }
    }

    // Initialize Initial Listings if empty
    const listingCount = await dbMgr.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM listings');
    if (!listingCount || Number(listingCount.count) === 0) {
      const initialListingsSeed = [
        {
          id: 'list_mock_01',
          market_id: 'MOCK/IDR',
          base: 'MOCK',
          quote: 'IDR',
          status: 'PREPARING',
          mm_phase: 'ORDER_SETUP_OPEN',
          trading_status: 'PREPARATION_ONLY',
          deposit_status: 'OPEN',
          withdrawal_status: 'CLOSED',
          public_visibility: 'UPCOMING',
          assigned_mm: 'usr_mm_01',
          price: 25000,
          sch_at: now - 3600000 * 2,
          mm_fund_at: now - 3600000,
          mm_setup_at: now - 1800000,
          trade_at: now + 1800000,
          badge_at: now + 86400000 * 3,
          dep_at: now - 3600000,
          wth_at: now + 86400000,
          min_base: 5000,
          min_quote: 100000000,
          spread: 0.35,
        },
        {
          id: 'list_aurora_01',
          market_id: 'AURORA/IDR',
          base: 'AURORA',
          quote: 'IDR',
          status: 'SCHEDULED',
          mm_phase: 'NOT_STARTED',
          trading_status: 'CLOSED',
          deposit_status: 'CLOSED',
          withdrawal_status: 'CLOSED',
          public_visibility: 'UPCOMING',
          assigned_mm: 'usr_mm_01',
          price: 15000,
          sch_at: now - 3600000,
          mm_fund_at: now + 3600000,
          mm_setup_at: now + 7200000,
          trade_at: now + 10800000,
          badge_at: now + 10800000 + 86400000 * 3,
          dep_at: now + 3600000,
          wth_at: now + 86400000 * 2,
          min_base: 2000,
          min_quote: 50000000,
          spread: 0.4,
        },
      ];

      for (const l of initialListingsSeed) {
        await dbMgr.execute(
          `INSERT INTO market_pairs (id, base_asset, quote_asset, base_precision, quote_precision, min_order_size, maker_fee_bps, taker_fee_bps, is_active, trading_status)
           VALUES (?, ?, ?, 2, 0, 100, 10, 15, 0, ?)
           ON CONFLICT (id) DO NOTHING`,
          [l.market_id, l.base, l.quote, l.trading_status]
        );

        await dbMgr.execute(
          `INSERT INTO listings (
            id, market_id, status, mm_phase, trading_status, deposit_status, withdrawal_status,
            public_visibility, assigned_mm_account, initial_price, price_precision, amount_precision,
            min_order_amount, maker_fee_bps, taker_fee_bps, approved_by, approved_at, scheduled_at,
            new_badge_expires_at, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2, 1, 10, 15, 'usr_admin_01', ?, ?, ?, 1, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          [
            l.id, l.market_id, l.status, l.mm_phase, l.trading_status, l.deposit_status, l.withdrawal_status,
            l.public_visibility, l.assigned_mm, l.price, l.sch_at, l.sch_at, l.badge_at, l.sch_at, now,
          ]
        );

        await dbMgr.execute(
          `INSERT INTO listing_schedules (
            id, listing_id, market_id, timezone, scheduled_listing_at, mm_funding_opens_at,
            mm_setup_opens_at, trading_opens_at, new_badge_expires_at, deposit_opens_at,
            withdrawal_opens_at, minimum_mm_base_inventory, minimum_mm_quote_inventory,
            minimum_bid_depth, minimum_ask_depth, maximum_initial_spread_pct, schedule_version,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, 'Asia/Jakarta', ?, ?, ?, ?, ?, ?, ?, ?, ?, 5, 5, ?, 1, 'usr_admin_01', ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          [
            `sch_${l.id}`, l.id, l.market_id, l.sch_at, l.mm_fund_at, l.mm_setup_at, l.trade_at,
            l.badge_at, l.dep_at, l.wth_at, l.min_base, l.min_quote, l.spread, l.sch_at, now,
          ]
        );

        await dbMgr.execute(
          `INSERT INTO listing_events (
            id, listing_id, event_type, previous_state, new_state, actor_id, timestamp, schedule_version
          ) VALUES (?, ?, 'LISTING_INITIALIZED', 'DRAFT', ?, 'usr_admin_01', ?, 1)
          ON CONFLICT (id) DO NOTHING`,
          [`evt_init_${l.id}`, l.id, l.status, now]
        );
      }
    }

    // Initialize Assets & Networks if empty
    const assetCount = await dbMgr.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM assets');
    if (!assetCount || Number(assetCount.count) === 0) {
      const assetsSeed = [
        {
          id: 'ast_idr',
          symbol: 'IDR',
          name: 'Rupiah Indonesia (Virtual)',
          decimals: 0,
          category: 'FIAT',
          color: '#22D3EE',
          listingId: null,
          primaryChain: 'Bank Indonesia / National Settlement',
          tokenStandard: 'Fiat / Virtual Account & QRIS',
          contractAddress: 'Bank Indonesia BI-FAST & QRIS Gateway',
          totalSupply: 1000000000000,
          maxSupply: null,
          circulatingSupply: 1000000000000,
          description: 'Mata uang fiat resmi Republik Indonesia untuk deposit instan via Virtual Account Bank (BCA, Mandiri) dan QRIS.',
          websiteUrl: 'https://www.bi.go.id',
          whitepaperUrl: null,
          explorerUrl: null,
          genesisDate: '1945-10-30',
          initialPrice: 1,
          status: 'ACTIVE',
        },
        {
          id: 'ast_btc',
          symbol: 'BTC',
          name: 'Bitcoin (Spot)',
          decimals: 8,
          category: 'CRYPTO',
          color: '#F7931A',
          listingId: null,
          primaryChain: 'Bitcoin Native (UTXO)',
          tokenStandard: 'Native (SegWit & Lightning)',
          contractAddress: 'Layer 1 Genesis Blockchain',
          totalSupply: 19780000,
          maxSupply: 21000000,
          circulatingSupply: 19780000,
          description: 'Aset kripto terdesentralisasi pertama di dunia dan penyimpan nilai digital dengan pasokan terbatas 21 Juta BTC.',
          websiteUrl: 'https://bitcoin.org',
          whitepaperUrl: 'https://bitcoin.org/bitcoin.pdf',
          explorerUrl: 'https://mempool.space',
          genesisDate: '2009-01-03',
          initialPrice: 1550000000,
          status: 'ACTIVE',
        },
        {
          id: 'ast_eth',
          symbol: 'ETH',
          name: 'Ethereum (Spot)',
          decimals: 18,
          category: 'CRYPTO',
          color: '#627EEA',
          listingId: null,
          primaryChain: 'Ethereum Mainnet (EVM)',
          tokenStandard: 'Native / ERC-20 Standard Parent',
          contractAddress: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
          totalSupply: 120250000,
          maxSupply: null,
          circulatingSupply: 120250000,
          description: 'Platform komputasi terdesentralisasi dunia untuk smart contract, DeFi, dan ekosistem aplikasi Web3 global.',
          websiteUrl: 'https://ethereum.org',
          whitepaperUrl: 'https://ethereum.org/en/whitepaper/',
          explorerUrl: 'https://etherscan.io',
          genesisDate: '2015-07-30',
          initialPrice: 42500000,
          status: 'ACTIVE',
        },
        {
          id: 'ast_usdt',
          symbol: 'USDT',
          name: 'Tether USD',
          decimals: 6,
          category: 'CRYPTO',
          color: '#26A17B',
          listingId: null,
          primaryChain: 'TRON / Ethereum Multichain',
          tokenStandard: 'TRC-20 / ERC-20 / SPL',
          contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
          totalSupply: 118000000000,
          maxSupply: null,
          circulatingSupply: 118000000000,
          description: 'Stablecoin terbesar di dunia terpatok 1:1 terhadap Dolar AS yang didukung oleh cadangan kas dan surat berharga.',
          websiteUrl: 'https://tether.to',
          whitepaperUrl: 'https://tether.to/en/transparency/',
          explorerUrl: 'https://tronscan.org',
          genesisDate: '2014-10-06',
          initialPrice: 16200,
          status: 'ACTIVE',
        },
        {
          id: 'ast_sol',
          symbol: 'SOL',
          name: 'Solana (Spot)',
          decimals: 9,
          category: 'CRYPTO',
          color: '#14F195',
          listingId: null,
          primaryChain: 'Solana (Sealevel Engine)',
          tokenStandard: 'Native (SPL Token)',
          contractAddress: 'So11111111111111111111111111111111111111112',
          totalSupply: 585000000,
          maxSupply: null,
          circulatingSupply: 468000000,
          description: 'Blockchain Layer 1 berkecepatan tinggi dengan mekanisme Proof of History untuk throughput transaksi hingga ribuan TPS.',
          websiteUrl: 'https://solana.com',
          whitepaperUrl: 'https://solana.com/solana-whitepaper.pdf',
          explorerUrl: 'https://solscan.io',
          genesisDate: '2020-03-16',
          initialPrice: 2850000,
          status: 'ACTIVE',
        },
        {
          id: 'ast_dna',
          symbol: 'DNA',
          name: 'Denata Network Asset',
          decimals: 2,
          category: 'TOKEN',
          color: '#8B5CF6',
          listingId: null,
          primaryChain: 'Ethereum (ERC-20)',
          tokenStandard: 'ERC-20',
          contractAddress: '0x8894dB58F6961c0Fe908fF878D32dF88d752B3C0',
          totalSupply: 500000000,
          maxSupply: 1000000000,
          circulatingSupply: 150000000,
          description: 'Denata Network Asset: Native utility dan governance token ekosistem likuiditas SilentSmile Exchange.',
          websiteUrl: 'https://denata.network',
          whitepaperUrl: 'https://denata.network/whitepaper',
          explorerUrl: 'https://etherscan.io/token/0x8894dB58F6961c0Fe908fF878D32dF88d752B3C0',
          genesisDate: '2024-01-15',
          initialPrice: 14500,
          status: 'ACTIVE',
        },
        {
          id: 'ast_aurora',
          symbol: 'AURORA',
          name: 'Aurora Protocol',
          decimals: 3,
          category: 'TOKEN',
          color: '#A855F7',
          listingId: 'list_aurora_01',
          primaryChain: 'Ethereum (ERC-20)',
          tokenStandard: 'ERC-20',
          contractAddress: '0xaaaa111122223333444455556666777788889999',
          totalSupply: 1000000000,
          maxSupply: 1000000000,
          circulatingSupply: 250000000,
          description: 'Aurora Protocol token untuk smart contract layer dan integrasi komputasi terdesentralisasi.',
          websiteUrl: 'https://aurora.internal',
          whitepaperUrl: null,
          explorerUrl: 'https://etherscan.io',
          genesisDate: '2025-06-01',
          initialPrice: 12500,
          status: 'ACTIVE',
        },
        {
          id: 'ast_mock',
          symbol: 'MOCK',
          name: 'Mock Genesis Asset',
          decimals: 2,
          category: 'TOKEN',
          color: '#EC4899',
          listingId: 'list_mock_01',
          primaryChain: 'Ethereum Sepolia (ERC-20)',
          tokenStandard: 'ERC-20 Testnet',
          contractAddress: '0xmock99887766554433221100aabbccddeeff0011',
          totalSupply: 50000000,
          maxSupply: 50000000,
          circulatingSupply: 10000000,
          description: 'Mock Genesis Asset untuk simulasi stress-testing matching engine dan initial listing.',
          websiteUrl: null,
          whitepaperUrl: null,
          explorerUrl: 'https://sepolia.etherscan.io',
          genesisDate: '2026-01-01',
          initialPrice: 2000,
          status: 'ACTIVE',
        },
      ];

      for (const a of assetsSeed) {
        await dbMgr.execute(
          `INSERT INTO assets (
            id, symbol, name, decimals, category, color, deposit_enabled, withdrawal_enabled, listing_id,
            primary_chain, token_standard, contract_address, total_supply, max_supply, circulating_supply,
            description, website_url, whitepaper_url, explorer_url, genesis_date, initial_price, status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          [
            a.id, a.symbol, a.name, a.decimals, a.category, a.color, a.listingId,
            a.primaryChain, a.tokenStandard, a.contractAddress, a.totalSupply, a.maxSupply, a.circulatingSupply,
            a.description, a.websiteUrl, a.whitepaperUrl, a.explorerUrl, a.genesisDate, a.initialPrice, a.status,
            now, now,
          ]
        );
      }

      const networksSeed = [
        { assetId: 'ast_idr', netId: 'idr-va-bca', name: 'BCA Virtual Account', chain: 'EVM', curr: 'IDR', contract: null, dec: 0, minDep: 10000, conf: 1, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 4500, minWtd: 50000, memo: 0, txUrl: 'https://bankbca.co.id/ref/{txHash}', addrUrl: 'https://bankbca.co.id', rpc: null },
        { assetId: 'ast_idr', netId: 'idr-qris', name: 'QRIS Real-Time National QR', chain: 'EVM', curr: 'IDR', contract: null, dec: 0, minDep: 5000, conf: 1, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 2500, minWtd: 25000, memo: 0, txUrl: 'https://aspi.or.id/{txHash}', addrUrl: 'https://aspi.or.id', rpc: null },
        { assetId: 'ast_btc', netId: 'btc-mainnet', name: 'Bitcoin Native (SegWit)', chain: 'BITCOIN', curr: 'BTC', contract: null, dec: 8, minDep: 0.0001, conf: 2, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 0.0002, minWtd: 0.0005, memo: 0, txUrl: 'https://mempool.space/tx/{txHash}', addrUrl: 'https://mempool.space/address/{address}', rpc: 'https://bitcoin-mainnet.silent-node.internal:8332' },
        { assetId: 'ast_btc', netId: 'btc-lightning', name: 'Lightning Network (Instant)', chain: 'BITCOIN', curr: 'BTC', contract: null, dec: 8, minDep: 0.00005, conf: 1, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 0.00001, minWtd: 0.0001, memo: 1, txUrl: 'https://1ml.com/tx/{txHash}', addrUrl: 'https://1ml.com', rpc: null },
        { assetId: 'ast_eth', netId: 'eth-mainnet', name: 'Ethereum Mainnet (ERC-20)', chain: 'EVM', curr: 'ETH', contract: null, dec: 18, minDep: 0.005, conf: 12, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 0.0015, minWtd: 0.01, memo: 0, txUrl: 'https://etherscan.io/tx/{txHash}', addrUrl: 'https://etherscan.io/address/{address}', rpc: 'https://eth-mainnet.alchemyapi.io/v2/demo' },
        { assetId: 'ast_eth', netId: 'eth-arbitrum', name: 'Arbitrum One (L2 Low Cost)', chain: 'EVM', curr: 'ETH', contract: null, dec: 18, minDep: 0.001, conf: 20, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 0.0003, minWtd: 0.005, memo: 0, txUrl: 'https://arbiscan.io/tx/{txHash}', addrUrl: 'https://arbiscan.io/address/{address}', rpc: 'https://arb1.arbitrum.io/rpc' },
        { assetId: 'ast_usdt', netId: 'usdt-trc20', name: 'TRON (TRC-20)', chain: 'TRON', curr: 'TRX', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', dec: 6, minDep: 1, conf: 19, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 1.5, minWtd: 10, memo: 0, txUrl: 'https://tronscan.org/#/transaction/{txHash}', addrUrl: 'https://tronscan.org/#/address/{address}', rpc: 'https://api.trongrid.io' },
        { assetId: 'ast_usdt', netId: 'usdt-erc20', name: 'Ethereum (ERC-20)', chain: 'EVM', curr: 'ETH', contract: '0xdac17f958d2ee523a2206206994597c13d831ec7', dec: 6, minDep: 10, conf: 12, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 4.5, minWtd: 25, memo: 0, txUrl: 'https://etherscan.io/tx/{txHash}', addrUrl: 'https://etherscan.io/address/{address}', rpc: 'https://eth-mainnet.alchemyapi.io/v2/demo' },
        { assetId: 'ast_usdt', netId: 'usdt-arbitrum', name: 'Arbitrum One (ERC-20 L2)', chain: 'EVM', curr: 'ETH', contract: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', dec: 6, minDep: 1, conf: 20, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 0.8, minWtd: 5, memo: 0, txUrl: 'https://arbiscan.io/tx/{txHash}', addrUrl: 'https://arbiscan.io/address/{address}', rpc: 'https://arb1.arbitrum.io/rpc' },
        { assetId: 'ast_usdt', netId: 'usdt-solana', name: 'Solana (SPL)', chain: 'SOLANA', curr: 'SOL', contract: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', dec: 6, minDep: 1, conf: 32, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 1.0, minWtd: 5, memo: 0, txUrl: 'https://solscan.io/tx/{txHash}', addrUrl: 'https://solscan.io/account/{address}', rpc: 'https://api.mainnet-beta.solana.com' },
        { assetId: 'ast_sol', netId: 'solana-mainnet', name: 'Solana Mainnet', chain: 'SOLANA', curr: 'SOL', contract: null, dec: 9, minDep: 0.05, conf: 32, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 0.005, minWtd: 0.1, memo: 0, txUrl: 'https://solscan.io/tx/{txHash}', addrUrl: 'https://solscan.io/account/{address}', rpc: 'https://api.mainnet-beta.solana.com' },
        { assetId: 'ast_dna', netId: 'dna-erc20', name: 'Ethereum (ERC-20)', chain: 'EVM', curr: 'ETH', contract: '0x8894dB58F6961c0Fe908fF878D32dF88d752B3C0', dec: 2, minDep: 10, conf: 12, depStatus: 'OPEN', wtdStatus: 'OPEN', fee: 25, minWtd: 50, memo: 0, txUrl: 'https://etherscan.io/tx/{txHash}', addrUrl: 'https://etherscan.io/address/{address}', rpc: 'https://eth-mainnet.alchemyapi.io/v2/demo' },
        { assetId: 'ast_aurora', netId: 'aurora-erc20', name: 'Ethereum (ERC-20)', chain: 'EVM', curr: 'ETH', contract: '0xaaaa111122223333444455556666777788889999', dec: 3, minDep: 1, conf: 12, depStatus: 'OPEN', wtdStatus: 'CLOSED', fee: 0.5, minWtd: 5, memo: 0, txUrl: 'https://etherscan.io/tx/{txHash}', addrUrl: 'https://etherscan.io/address/{address}', rpc: null },
        { assetId: 'ast_mock', netId: 'mock-erc20', name: 'Ethereum Sepolia (ERC-20)', chain: 'EVM', curr: 'ETH', contract: '0xmock99887766554433221100aabbccddeeff0011', dec: 2, minDep: 5, conf: 6, depStatus: 'OPEN', wtdStatus: 'CLOSED', fee: 2, minWtd: 10, memo: 0, txUrl: 'https://sepolia.etherscan.io/tx/{txHash}', addrUrl: 'https://sepolia.etherscan.io/address/{address}', rpc: null },
      ];

      for (const n of networksSeed) {
        await dbMgr.execute(
          `INSERT INTO asset_networks (
            id, asset_id, network_id, network_name, chain_type, native_currency, contract_address,
            decimals, min_deposit, deposit_confirmations, deposit_status, withdrawal_status,
            withdrawal_fee, min_withdrawal, is_memo_required, explorer_tx_url, explorer_address_url,
            rpc_endpoint, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (asset_id, network_id) DO NOTHING`,
          [
            `net_${n.assetId}_${n.netId}`, n.assetId, n.netId, n.name, n.chain, n.curr, n.contract,
            n.dec, n.minDep, n.conf, n.depStatus, n.wtdStatus, n.fee, n.minWtd, n.memo, n.txUrl,
            n.addrUrl, n.rpc, now, now,
          ]
        );
      }
    }
  });
}
