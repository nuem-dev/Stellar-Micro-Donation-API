/**
 * Transaction Sync Service - Blockchain Data Synchronization
 * 
 * RESPONSIBILITY: Synchronizes transactions from Stellar Horizon API to local database
 * OWNER: Backend Team
 * DEPENDENCIES: StellarService, Horizon API, Transaction model
 * 
 * Fetches transaction history from Stellar network and creates local records for new
 * transactions, ensuring local database reflects blockchain state.
 */

const StellarSdk = require('./stellar/sdk.js');
const { readEnv } = require('../config/env');

// Internal modules
const Transaction = require('../models/transaction');
const Wallet = require('../models/wallet');
const Campaign = require('../models/campaign');
const Donation = require('../models/donation');
const { HORIZON_URLS } = require('../constants');
const log = require('../utils/log');

class TransactionSyncService {
  /**
   * Create a new TransactionSyncService instance
   * @param {Object} stellarService - Stellar service instance
   * @param {string} [horizonUrl] - Horizon server URL (optional)
   */
  constructor(stellarService, horizonUrl = HORIZON_URLS.TESTNET) {
    if (typeof stellarService === 'string') {
      horizonUrl = stellarService;
      stellarService = null;
    }
    this.stellarService = stellarService || null;
    this.server = new StellarSdk.Horizon.Server(horizonUrl);
  }

  /**
   * Sync wallet transactions from Stellar network to local database.
   * Fetches only transactions AFTER the wallet's last_cursor (incremental sync).
   * On success, updates wallet's last_cursor and last_synced_at.
   * @param {string} publicKey - Stellar public key to sync
   * @param {Object|number} [options] - Options object or legacy maxTransactions number
   * @param {number} [options.maxTransactions=500] - Max total transactions to fetch
   * @param {number} [options.maxPages=50] - Max Horizon pages to follow
   * @param {string} [options.cursor] - Override cursor (resume from specific point)
   * @returns {Promise<{synced: number, transactions: Array, lastCursor: string|null}>}
   */
  async syncWalletTransactions(publicKey, options = {}) {
    // Support legacy numeric argument
    if (typeof options === 'number') options = { maxTransactions: options };
    const { maxTransactions = 500, maxPages, cursor: cursorOverride } = options;

    const startTime = Date.now();
    const wallet = Wallet.getByAddress(publicKey);
    const lastCursor = cursorOverride !== undefined
      ? cursorOverride
      : (wallet ? (wallet.last_cursor || wallet.last_synced_cursor) : undefined);

    const horizonTxs = await this._fetchHorizonTransactions(publicKey, maxTransactions, lastCursor, maxPages);
    const syncedTxs = [];

    // Horizon returns asc when fetching forward from cursor
    for (const tx of horizonTxs) {
      const existing = Transaction.getByStellarTxId(tx.id);
      if (!existing) {
        const memo = this._extractMemo(tx);
        const newTx = Transaction.create({
          stellarTxId: tx.id,
          status: 'confirmed',
          amount: this._extractAmount(tx),
          memo,
          timestamp: tx.created_at,
        });
        syncedTxs.push(newTx);
      }

      // Attribute incoming SEP-7 payments to the campaign referenced by memo
      this._matchCampaignByMemo(tx);
    }

    const newLastCursor = horizonTxs.length > 0
      ? horizonTxs[horizonTxs.length - 1].paging_token
      : null;

    if (wallet && horizonTxs.length > 0) {
      Wallet.update(wallet.id, {
        last_cursor: newLastCursor,
        last_synced_at: new Date().toISOString(),
      });
    } else if (wallet) {
      Wallet.update(wallet.id, { last_synced_at: new Date().toISOString() });
    }

    const duration = Date.now() - startTime;
    log.info('TX_SYNC', `Synced transactions for wallet`, {
      walletAddress: publicKey,
      syncedCount: syncedTxs.length,
      fetchedCount: horizonTxs.length,
      durationMs: duration,
      lastCursor: newLastCursor,
    });

    return { synced: syncedTxs.length, transactions: syncedTxs, lastCursor: newLastCursor };
  }

  /**
   * Fetch paginated transactions from Horizon, following next-page cursors.
   * @param {string} publicKey
   * @param {number} maxTransactions
   * @param {string|undefined} cursor - Starting cursor for incremental sync
   * @param {number} [maxPages] - Maximum pages to follow (default: SYNC_MAX_PAGES env, capped at 1000)
   */
  async _fetchHorizonTransactions(publicKey, maxTransactions = 500, cursor = undefined, maxPages) {
    // Read SYNC_MAX_PAGES from env (default 100, max 1000)
    const envMaxPages = parseInt(readEnv('SYNC_MAX_PAGES'), 10);
    const resolvedMaxPages = Math.min(
      Number.isFinite(envMaxPages) && envMaxPages > 0 ? envMaxPages : 100,
      1000
    );
    const effectiveMaxPages = maxPages !== undefined ? maxPages : resolvedMaxPages;

    try {
      let transactions = [];
      const pageSize = Math.min(200, maxTransactions);
      let pagesFetched = 0;
      let truncated = false;

      let callBuilder = this.server.transactions()
        .forAccount(publicKey)
        .limit(pageSize);

      if (cursor) {
        callBuilder = callBuilder.cursor(cursor).order('asc');
      } else {
        callBuilder = callBuilder.order('desc');
      }

      let response = await callBuilder.call();

      while (response.records && response.records.length > 0 && transactions.length < maxTransactions && pagesFetched < effectiveMaxPages) {
        for (const record of response.records) {
          if (transactions.length < maxTransactions) {
            transactions.push(record);
          } else {
            break;
          }
        }

        pagesFetched++;
        log.debug('TX_SYNC', `Synced page ${pagesFetched}, fetched ${response.records.length} transactions, total so far: ${transactions.length}`, {
          publicKey,
        });

        if (transactions.length >= maxTransactions) {
          break;
        }

        if (pagesFetched >= effectiveMaxPages) {
          truncated = true;
          break;
        }

        response = await response.next();
      }

      if (truncated) {
        log.warn('TX_SYNC', `Sync truncated at page limit for wallet ${publicKey}. Some historical transactions may be missing.`, {
          publicKey,
          pageLimit: effectiveMaxPages,
          totalFetched: transactions.length,
        });
      }

      if (!cursor) {
        transactions.reverse();
      }

      return transactions;
    } catch (error) {
      if (error.response && error.response.status === 404) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Fetch exactly one page of an account's transactions using Horizon's native
   * cursor pagination. Used by the public wallet listing (source=live).
   *
   * @param {string} publicKey - Account to query
   * @param {Object} [options]
   * @param {number} [options.limit=20] - Records per page (Horizon max is 200)
   * @param {string} [options.cursor] - Horizon paging_token to continue from
   * @param {'asc'|'desc'} [options.order='desc'] - Direction from the cursor
   * @returns {Promise<Array<Object>>} Records in the requested order
   */
  async fetchTransactionPage(publicKey, { limit = 20, cursor, order = 'desc' } = {}) {
    const pageSize = Math.min(200, Math.max(1, limit));
    let builder = this.server.transactions()
      .forAccount(publicKey)
      .limit(pageSize)
      .order(order);
    if (cursor) {
      builder = builder.cursor(cursor);
    }
    try {
      const response = await builder.call();
      return response.records || [];
    } catch (error) {
      if (error.response && error.response.status === 404) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Extract the memo text from a Horizon transaction record.
   * Horizon returns memo as a string for text/id/hash memos.
   * @param {Object} tx
   * @returns {string|null}
   */
  _extractMemo(tx) {
    if (!tx) return null;
    if (typeof tx.memo === 'string' && tx.memo.length > 0) return tx.memo;
    if (tx.memo_type === 'text' && tx.memo) return String(tx.memo);
    return null;
  }

  /**
   * Match a synced Horizon transaction to a campaign using its memo.
   * SEP-7 payment requests embed the campaign id in the memo (e.g. "campaign-<id>"
   * or the raw campaign id). When a campaign is found, a donation record is
   * created (or updated if it already exists) so wallet-originated payments
   * count toward campaign progress.
   * @param {Object} tx - Horizon transaction record
   * @returns {Object|null} The matched donation, or null when no campaign matches
   */
  _matchCampaignByMemo(tx) {
    const memo = this._extractMemo(tx);
    if (!memo) return null;

    const campaignId = this._parseCampaignIdFromMemo(memo);
    if (campaignId === null) return null;

    let campaign = null;
    try {
      campaign = Campaign.getById(campaignId);
    } catch (err) {
      campaign = null;
    }
    if (!campaign) return null;

    const amount = this._extractAmount(tx);
    const donorAddress = this._extractSource(tx);
    const stellarTxId = tx.id;

    try {
      const existingDonation = Donation.getByStellarTxId
        ? Donation.getByStellarTxId(stellarTxId)
        : null;

      if (existingDonation) {
        return existingDonation;
      }

      const donation = Donation.create({
        campaignId: campaign.id,
        amount,
        donorAddress,
        stellarTxId,
        memo,
        status: 'confirmed',
        timestamp: tx.created_at,
      });

      log.info('TX_SYNC', 'Matched incoming payment to campaign by memo', {
        campaignId: campaign.id,
        stellarTxId,
        amount,
        donorAddress,
      });

      return donation;
    } catch (err) {
      log.warn('TX_SYNC', 'Failed to attribute transaction to campaign', {
        campaignId: campaign.id,
        stellarTxId,
        error: err.message,
      });
      return null;
    }
  }

  /**
   * Parse a campaign id out of a memo string.
   * Accepts "campaign-<id>", "campaign:<id>", or a bare numeric id.
   * @param {string} memo
   * @returns {number|null}
   */
  _parseCampaignIdFromMemo(memo) {
    if (!memo) return null;
    const trimmed = String(memo).trim();
    const prefixed = trimmed.match(/^campaign[-:_]?(\d+)$/i);
    if (prefixed) return parseInt(prefixed[1], 10);
    if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
    return null;
  }

  _extractAmount(tx) {
    return (tx.operations && tx.operations[0] && tx.operations[0].amount) || '0';
  }

  _extractSource(tx) {
    return tx.source_account || null;
  }

  _extractDestination(tx) {
    return (tx.operations && tx.operations[0] && tx.operations[0].destination) || tx.source_account || null;
  }
}

module.exports = TransactionSyncService;
