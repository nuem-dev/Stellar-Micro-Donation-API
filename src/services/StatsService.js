/**
 * Stats Service - Analytics and Reporting Layer
 *
 * RESPONSIBILITY: Donation statistics aggregation and analytics calculations
 * OWNER: Analytics Team
 * DEPENDENCIES: Transaction model, Database
 *
 * Provides statistical analysis of donation data including daily/weekly aggregations,
 * donor/recipient analytics, and summary reports for business intelligence.
 */

const Transaction = require('../models/transaction');
const { generatePseudonymousId, isPseudonymousId } = require('../utils/anonymization');
const { toStroops, fromStroops, addStroops } = require('../utils/money');
const AggregationService = require('./AggregationService');

class StatsService {
  /**
   * Determine if a public key should be anonymized for the current caller.
   * Admin callers always see full public keys. Non-admin callers see pseudonymous IDs
   * for donors who opted for anonymous donations.
   * 
   * @param {string} publicKey - The public key to potentially anonymize
   * @param {boolean} isAnonymous - Whether the donation was marked as anonymous
   * @param {boolean} isAdmin - Whether the caller has admin role
   * @returns {string} The public key (if admin or not anonymous) or pseudonymous ID
   */
  static getDisplayKey(publicKey, isAnonymous, isAdmin) {
    // Admin always sees full keys
    if (isAdmin) return publicKey;
    
    // Non-admin sees pseudonymous ID for anonymous donations
    if (isAnonymous && publicKey && !isPseudonymousId(publicKey)) {
      return generatePseudonymousId(publicKey);
    }
    
    // Non-anonymous donations show full key to everyone
    return publicKey;
  }

  /**
   * Get daily aggregated stats
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @param {string} [timezone='UTC'] - IANA timezone string
   * @param {boolean} [isAdmin=false] - Whether caller is admin (for anonymization)
   * @returns {Array} Array of daily stats with date and total volume
   */
  static getDailyStats(startDate, endDate, timezone = 'UTC', isAdmin = false) {
    return AggregationService.getDailyStats(startDate, endDate, {
      timezone,
      isAdmin,
      getDisplayKey: (key, isAnonymous) => this.getDisplayKey(key, isAnonymous, isAdmin),
    });
  }

  /**
   * Get weekly aggregated stats
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @param {boolean} [isAdmin=false] - Whether caller is admin (for anonymization)
   * @returns {Array} Array of weekly stats with week number and total volume
   */
  static getWeeklyStats(startDate, endDate, isAdmin = false) {
    return AggregationService.getWeeklyStats(startDate, endDate, {
      isAdmin,
      getDisplayKey: (key, isAnonymous) => this.getDisplayKey(key, isAnonymous, isAdmin),
    });
  }

  /**
   * Get overall stats summary
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @returns {Object} Summary stats
   */
  static getSummaryStats(startDate, endDate) {
    return AggregationService.getSummaryStats(startDate, endDate);
  }

  /**
   * Get stats by donor using SQL GROUP BY for efficiency.
   * Anonymous donations are excluded so that pseudonymous IDs do not pollute
   * public donor rankings or leaderboards.
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @param {boolean} [isAdmin=false] - Whether caller is admin (for anonymization)
   * @param {number} [limit=null] - Optional limit for pagination
   * @param {number} [offset=0] - Optional offset for pagination
   * @returns {Promise<Array>} Array of donor stats sorted by total volume
   */
  static async getDonorStats(startDate, endDate, isAdmin = false, limit = null, offset = 0) {
    return AggregationService.getDonorStats(startDate, endDate, { limit, offset });
  }

  /**
   * Get stats by recipient using SQL GROUP BY for efficiency.
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @param {boolean} [isAdmin=false] - Whether caller is admin (for anonymization)
   * @param {number} [limit=null] - Optional limit for pagination
   * @param {number} [offset=0] - Optional offset for pagination
   * @returns {Promise<Array>} Array of recipient stats sorted by total received
   */
  static async getRecipientStats(startDate, endDate, isAdmin = false, limit = null, offset = 0) {
    return AggregationService.getRecipientStats(startDate, endDate, { limit, offset });
  }

  /**
   * Get stats by tag
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @returns {Array} Array of tag stats sorted by total donated
   */
  static getTagStats(startDate, endDate) {
    return AggregationService.getTagStats(startDate, endDate);
  }

  // Helper methods
  static getDateKey(date) {
    return AggregationService.getDateKey(date);
  }

  /**
   * Return the calendar date key (YYYY-MM-DD) for a date as observed in a
   * specific IANA timezone. Falls back to UTC when the timezone is invalid.
   * @param {Date} date
   * @param {string} [timezone='UTC']
   * @returns {string} YYYY-MM-DD
   */
  static getDateKeyInTimezone(date, timezone = 'UTC') {
    return AggregationService.getDateKeyInTimezone(date, timezone);
  }

  static getWeekKey(date) {
    return AggregationService.getWeekKey(date);
  }

  /**
   * Get analytics fee summary broken down by asset type.
   * Fees are grouped per asset so mixed-currency totals are not meaninglessly summed.
   * A `totalInXLM` field provides a unified view using stored exchange rates.
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @returns {Object} Analytics fee summary with per-asset breakdown
   */
  static getAnalyticsFeeStats(startDate, endDate) {
    return AggregationService.getAnalyticsFeeStats(startDate, endDate);
  }
  /**
   * Get wallet donation analytics
   * @param {string} walletAddress - Wallet address (donor or recipient name)
   * @param {Date} startDate - Optional start date for filtering
   * @param {Date} endDate - Optional end date for filtering
   * @param {boolean} [isAdmin=false] - Whether caller is admin (for anonymization)
   * @returns {Object} Wallet analytics with totals sent, received, and donation count
   */
  static getWalletAnalytics(walletAddress, startDate = null, endDate = null, isAdmin = false) {
    return AggregationService.getWalletAnalytics(walletAddress, startDate, endDate, {
      isAdmin,
      getDisplayKey: (key, isAnonymous) => this.getDisplayKey(key, isAnonymous, isAdmin),
    });
  }

  /**
   * Get orphaned transaction stats from the database
   * @returns {Promise<{count: number, totalAmount: number}>}
   */
  static async getOrphanStats() {
    return AggregationService.getOrphanStats();
  }

  /**
   * Get memo collision statistics — flagged and suspicious transactions.
   *
   * @param {Date|null} [startDate]
   * @param {Date|null} [endDate]
   * @returns {{
   *   totalCollisions: number,
   *   totalSuspicious: number,
   *   transactions: Array
   * }}
   */
  static getMemoCollisionStats(startDate = null, endDate = null) {
    return AggregationService.getMemoCollisionStats(startDate, endDate);
  }

  /**
   * Reads from the JSON transaction store and aggregates flagged overpayments.
   *
   * @param {Date|null} [startDate] - Optional start of date range
   * @param {Date|null} [endDate]   - Optional end of date range
   * @returns {{
   *   totalOverpayments: number,
   *   totalExcessAmount: number,
   *   averageExcessAmount: number,
   *   transactions: Array
   * }}
   */
  static getOverpaymentStats(startDate = null, endDate = null) {
    return AggregationService.getOverpaymentStats(startDate, endDate);
  }

  /**
   * Parse a period string (e.g. '7d', '30d', '90d', '1y') into a date range.
   * @param {string} period
   * @returns {{ start: Date, end: Date, granularity: string }}
   */
  static parsePeriod(period = '30d') {
    return AggregationService.parsePeriod(period);
  }

  /**
   * Bucket transactions by granularity.
   * @param {Array} transactions
   * @param {'hourly'|'daily'|'weekly'|'monthly'} granularity
   * @returns {Array<{bucket: string, count: number, totalAmount: number, avgAmount: number}>}
   */
  static bucketByGranularity(transactions, granularity) {
    return AggregationService.bucketByGranularity(transactions, granularity);
  }

  /**
   * Compute a simple moving average over bucketed trend data.
   * @param {Array<{bucket: string, totalAmount: number}>} buckets
   * @param {number} [window=3]
   * @returns {Array<{bucket: string, movingAvg: number}>}
   */
  static movingAverage(buckets, window = 3) {
    return AggregationService.movingAverage(buckets, window);
  }

  /**
   * Build the full dashboard analytics payload with 5-minute caching.
   *
   * @param {object} [options]
   * @param {string} [options.period='30d']       - Period string (e.g. '7d', '24h', '3m').
   * @param {string} [options.granularity]        - Override: hourly|daily|weekly|monthly.
   * @param {number} [options.topN=10]            - Top donors/recipients count.
   * @param {number} [options.movingAvgWindow=3]  - Moving average window size.
   * @param {boolean} [options.isAdmin=false]     - Whether caller is admin (for anonymization).
   * @returns {object} Dashboard data payload.
   */
  static getDashboardData({ period = '30d', granularity: granularityOverride, topN = 10, movingAvgWindow = 3, isAdmin = false } = {}) {
    return AggregationService.getDashboardData({
      period,
      granularity: granularityOverride,
      topN,
      movingAvgWindow,
      isAdmin,
    });
  }

  /**
   * Get anonymous vs identified donation breakdown
   * @param {Date} startDate - Start date for aggregation
   * @param {Date} endDate - End date for aggregation
   * @returns {object} Breakdown with anonymous and identified totals
   */
  static getAnonymousBreakdown(startDate, endDate) {
    return AggregationService.getAnonymousBreakdown(startDate, endDate);
  }
}

// ─── Dashboard analytics (appended) ──────────────────────────────────────────

// Invalidate dashboard AND stats cache whenever a new donation is created
const donationEvents = require('../events/donationEvents');
donationEvents.on('donation.created', () => {
  const Cache = require('../utils/cache');
  Cache.clearPrefix('dashboard:');
  Cache.clearPrefix('stats:');
  AggregationService.invalidateCache();
});

module.exports = StatsService;
