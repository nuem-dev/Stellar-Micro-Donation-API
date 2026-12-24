'use strict';

/**
 * DonationService — verification (#2202)
 *
 * RESPONSIBILITY: Recipient account existence checks, on-chain transaction verification and confirmation tracking
 * OWNER: Backend Team
 * DEPENDENCIES: Database, Cache, StellarService (via service), overpaymentDetector, WebhookService
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const { bestEffort } = require('../../utils/bestEffort');
const { isMockStellarEnabled } = require('../../config/stellarMode');
const Transaction = require('../../models/transaction');
const { TRANSACTION_STATES } = require('../../utils/transactionStateMachine');
const { ValidationError, NotFoundError, BusinessLogicError, ERROR_CODES } = require('../../utils/errors');
const { checkConfirmations } = require('../../utils/confirmationChecker');
const { CONFIRMATION_THRESHOLD } = require('../../config/confirmationThreshold');
const log = require('../../utils/log');
const { buildOverpaymentRecord } = require('../../utils/overpaymentDetector');
const WebhookService = require('../WebhookService');
const Cache = require('../../utils/cache');
const { readEnv } = require('../../config/env');
const { toStroops } = require('../../utils/money');
const { parseStellarAddress } = require('../../utils/validators');

function matchesStellarAddress(expectedAddress, actualAddress, actualMuxedId) {
  const expected = parseStellarAddress(expectedAddress);
  const actual = parseStellarAddress(actualAddress);
  if (!expected || !actual) return expectedAddress === actualAddress;

  const muxedId = actualMuxedId === undefined || actualMuxedId === null
    ? actual.muxedId
    : String(actualMuxedId);
  return expected.publicKey === actual.publicKey && expected.muxedId === muxedId;
}

// Recipient account cache settings
const RECIPIENT_ACCOUNT_CACHE_KEY_PREFIX = 'recipient_account:';
const POSITIVE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes for accounts that exist
const NEGATIVE_CACHE_TTL_MS = 30 * 1000; // 30 seconds for accounts that don't exist (shorter to allow for funding)

const methods = {
  /**
   * Pre-flight check: verify the recipient Stellar account exists.
   * Result is cached for 60 s per public key.
   * Skipped when MOCK_STELLAR=true.
   *
   * @param {string} publicKey - Stellar public key (G…)
   * @throws {BusinessLogicError} When account does not exist on the network.
   */
  async checkRecipientAccountExists(publicKey) {
    if (isMockStellarEnabled()) {
      return;
    }

    // Check cache first
    const accountId = parseStellarAddress(publicKey)?.publicKey || publicKey;
    const cacheKey = `${RECIPIENT_ACCOUNT_CACHE_KEY_PREFIX}${accountId}`;
    const cachedResult = Cache.get(cacheKey);
    
    if (cachedResult !== null) {
      // Cache hit - check if result indicates account exists
      if (cachedResult === false) {
        throw new BusinessLogicError(
          ERROR_CODES.RECIPIENT_ACCOUNT_NOT_FOUND,
          'Recipient account does not exist on the Stellar network. The recipient must fund their account with at least 1 XLM before receiving donations.'
        );
      }
      return; // Account exists
    }

    // Cache miss - check with Stellar network
    const info = await this.stellarService.getAccountInfo(accountId);
    const exists = !info.notFound && !info.error;

    // Cache the result with appropriate TTL
    const ttlMs = exists ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
    Cache.set(cacheKey, exists, ttlMs);

    if (!exists) {
      throw new BusinessLogicError(
        ERROR_CODES.RECIPIENT_ACCOUNT_NOT_FOUND,
        'Recipient account does not exist on the Stellar network. The recipient must fund their account with at least 1 XLM before receiving donations.'
      );
    }
  },

  /**
   * Verify a donation transaction by hash
   * @param {string} transactionHash - Stellar transaction hash
   * @returns {Promise<Object>} Verification result
   */
  async verifyTransaction(transactionHash, donationId) {
    if (!transactionHash) {
      throw new ValidationError('Transaction hash is required', null, ERROR_CODES.INVALID_REQUEST);
    }

    // When a donationId is supplied, cross-check before hitting the network
    if (donationId) {
      const donation = this.getDonationById(donationId);

      // 1. Compare the submitted hash against the stored hash
      const storedHash = donation.stellarTxId || donation.transactionHash || null;
      if (storedHash && storedHash !== transactionHash) {
        throw new ValidationError(
          'Transaction hash does not match the donation record',
          { donationId, storedHash, submittedHash: transactionHash },
          'VERIFICATION_FAILED'
        );
      }

      // 2. Fetch on-chain data and compare amount / parties
      const result = await this.stellarService.verifyTransaction(transactionHash);
      const onChain = result.transaction;

      if (onChain) {
        // Compare XLM amounts exactly in stroops. The overpayment tolerance
        // applies only to excess payments, never as an underpayment allowance.
        let onChainAmount;
        let donationAmount;
        try {
          onChainAmount = toStroops(onChain.amount);
          donationAmount = toStroops(donation.amount);
        } catch {
          onChainAmount = null;
          donationAmount = null;
        }
        if (onChainAmount !== null && donationAmount !== null) {
          if (onChainAmount < donationAmount) {
            throw new ValidationError(
              `Transaction amount mismatch: on-chain ${onChain.amount}, donation record ${donation.amount}`,
              { donationId, onChainAmount: onChain.amount, donationAmount: donation.amount },
              'VERIFICATION_FAILED'
            );
          }
          const tolerance = toStroops(readEnv('OVERPAYMENT_TOLERANCE_XLM'));
          if (onChainAmount - donationAmount > tolerance) {
            const onChainAmountXlm = Number(onChain.amount);
            const donationAmountXlm = Number(donation.amount);
            const overpayment = buildOverpaymentRecord(onChainAmountXlm, donationAmountXlm, 0);
            donation.overpaymentFlagged = true;
            donation.overpaymentDetails = overpayment;
            donation.overpaymentReturnStatus = donation.overpaymentReturnStatus || 'pending';
            Transaction.saveTransactions(Transaction.loadTransactions());
            WebhookService.deliver('donation.overpayment_detected', { donationId, excessAmount: overpayment.excessAmount, receivedAmount: onChainAmountXlm, donationAmount: donationAmountXlm }).catch(bestEffort('src/services/donation/verification.js'));
          }
        }

        // Horizon may return the muxed address separately from its base account.
        const onChainSource = onChain.source_account_muxed || onChain.source || onChain.source_account;
        const onChainSourceMuxedId = onChain.source_account_muxed_id ?? onChain.source_muxed_id;
        if (onChainSource && donation.donor &&
            !matchesStellarAddress(donation.donor, onChainSource, onChainSourceMuxedId)) {
          throw new ValidationError(
            `Transaction sender mismatch: on-chain ${onChainSource}, donation record ${donation.donor}`,
            { donationId, onChainSource, donationDonor: donation.donor },
            'VERIFICATION_FAILED'
          );
        }

        const onChainDestination = onChain.to_muxed || onChain.destination || onChain.to;
        const onChainDestinationMuxedId = onChain.to_muxed_id ?? onChain.destination_muxed_id;
        if (onChainDestination && donation.recipient &&
            !matchesStellarAddress(donation.recipient, onChainDestination, onChainDestinationMuxedId)) {
          throw new ValidationError(
            `Transaction recipient mismatch: on-chain ${onChainDestination}, donation record ${donation.recipient}`,
            { donationId, onChainDestination, donationRecipient: donation.recipient },
            'VERIFICATION_FAILED'
          );
        }
      }

      return result;
    }

    return await this.stellarService.verifyTransaction(transactionHash);
  },

  /**
   * Attempt to confirm a previously submitted transaction.
   * Fetches the latest ledger from the network and checks whether the
   * confirmation threshold has been met. If so, advances the transaction
   * state to CONFIRMED.
   *
   * @param {string} transactionId - Internal transaction ID (JSON store)
   * @param {number} currentLedger - Latest ledger sequence from the network
   * @param {number} [threshold]   - Override threshold (defaults to configured value)
   * @returns {{
   *   confirmed: boolean,
   *   confirmations: number,
   *   required: number,
   *   transaction: Object
   * }}
   */
  confirmTransaction(transactionId, currentLedger, threshold) {
    const transaction = Transaction.getById(transactionId);
    if (!transaction) {
      throw new NotFoundError('Transaction not found', ERROR_CODES.DONATION_NOT_FOUND);
    }

    if (transaction.status === TRANSACTION_STATES.CONFIRMED) {
      return {
        confirmed: true,
        confirmations: transaction.confirmations || 0,
        required: threshold || transaction.confirmationThreshold || CONFIRMATION_THRESHOLD,
        transaction,
      };
    }

    if (!transaction.stellarLedger) {
      throw new ValidationError('Transaction has no ledger information — cannot check confirmations', null, ERROR_CODES.INVALID_REQUEST);
    }

    // Use stored threshold from transaction if available, otherwise fall back to configured or provided threshold
    const effectiveThreshold = threshold || transaction.confirmationThreshold || CONFIRMATION_THRESHOLD;
    const result = checkConfirmations(transaction.stellarLedger, currentLedger, effectiveThreshold);

    if (result.confirmed) {
      Transaction.updateStatus(transactionId, TRANSACTION_STATES.CONFIRMED, {
        confirmedAt: new Date().toISOString(),
        confirmations: result.confirmations,
        confirmationThreshold: result.required,
      });

      log.info('DONATION_SERVICE', 'Transaction confirmed via confirmTransaction', {
        transactionId,
        confirmations: result.confirmations,
        threshold: result.required,
      });
    } else {
      log.info('DONATION_SERVICE', 'Transaction not yet confirmed', {
        transactionId,
        confirmations: result.confirmations,
        required: result.required,
      });
    }

    return {
      confirmed: result.confirmed,
      confirmations: result.confirmations,
      required: result.required,
      transaction: Transaction.getById(transactionId),
    };
  },
};

module.exports = methods;
module.exports.RECIPIENT_ACCOUNT_CACHE_KEY_PREFIX = RECIPIENT_ACCOUNT_CACHE_KEY_PREFIX;
module.exports.POSITIVE_CACHE_TTL_MS = POSITIVE_CACHE_TTL_MS;
module.exports.NEGATIVE_CACHE_TTL_MS = NEGATIVE_CACHE_TTL_MS;
