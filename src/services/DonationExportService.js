/**
 * Donation Export Service (Issue #123)
 * 
 * RESPONSIBILITY: Async export of donation data with job tracking
 * OWNER: Platform Team
 * 
 * Provides async export functionality for large donation datasets.
 * Jobs are tracked in database, files stored on disk with 24-hour retention.
 */

'use strict';

const Database = require('../utils/database');
const ExportService = require('./ExportService');
const { ValidationError, ERROR_CODES } = require('../utils/errors');

const EXPORT_STATUS = ExportService.EXPORT_STATUS;
const EXPORT_FORMAT = ExportService.EXPORT_FORMAT;

const DONATION_COLUMNS = [
  'id',
  'amount',
  'senderPublicKey',
  'recipientPublicKey',
  'memo',
  'status',
  'timestamp',
  'transactionHash',
];

/**
 * Donation Export Service (Issue #123, #2265)
 *
 * Thin adapter over the shared ExportService pipeline. Only the donation
 * specific query/filter builder and column mapping live here; job creation,
 * row streaming, serialisation, storage and signed URLs are delegated to
 * ExportService.
 */
class DonationExportService {
  /**
   * Initialize export tables and storage directory.
   */
  static async initialize() {
    await ExportService.initialize();
  }

  /**
   * Generate a unique export ID.
   * @returns {string} Export ID in format 'export-{timestamp}-{random}'
   */
  static generateExportId() {
    return ExportService.generateExportId();
  }

  /**
   * Queue an async export job.
   * @param {string} apiKeyId - API key / user ID
   * @param {Object} options - Export options
   * @returns {Promise<{jobId: string, status: string}>}
   */
  static async queueExportJob(apiKeyId, options = {}) {
    const {
      startDate,
      endDate,
      status,
      senderPublicKey,
      recipientPublicKey,
      format = EXPORT_FORMAT.CSV,
    } = options;

    if (!Object.values(EXPORT_FORMAT).includes(format)) {
      throw new ValidationError(
        `Invalid format: ${format}`,
        { allowed: Object.values(EXPORT_FORMAT) },
        ERROR_CODES.INVALID_REQUEST
      );
    }

    if (startDate && Number.isNaN(new Date(startDate).getTime())) {
      throw new ValidationError('Invalid startDate', null, ERROR_CODES.INVALID_DATE_FORMAT);
    }
    if (endDate && Number.isNaN(new Date(endDate).getTime())) {
      throw new ValidationError('Invalid endDate', null, ERROR_CODES.INVALID_DATE_FORMAT);
    }
    if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
      throw new ValidationError(
        'startDate must not be after endDate',
        null,
        ERROR_CODES.INVALID_REQUEST
      );
    }

    return ExportService.queueExportJob(apiKeyId, {
      type: 'donation',
      format,
      filters: {
        startDate: startDate || null,
        endDate: endDate || null,
        status: status || null,
        senderPublicKey: senderPublicKey || null,
        recipientPublicKey: recipientPublicKey || null,
      },
    });
  }

  /**
   * Process an export job in the background.
   * @param {string} jobId - Export job ID
   */
  static async processExportJob(jobId) {
    return ExportService.processExportJob(jobId);
  }

  /**
   * Update the status of an export job.
   */
  static async updateExportStatus(jobId, status, errorMessage = null) {
    return ExportService.updateExportStatus(jobId, status, errorMessage);
  }

  /**
   * Get the status of an export job.
   */
  static async getExportStatus(jobId, apiKeyId) {
    return ExportService.getExportStatus(jobId, apiKeyId);
  }

  /**
   * Build SQL query with filters for donation export.
   * @param {Object} filters - Filter options
   * @returns {{sql: string, params: Array}}
   */
  static buildQuerySQL(filters = {}) {
    const conditions = [];
    const params = [];

    if (filters.startDate) {
      conditions.push('timestamp >= ?');
      params.push(filters.startDate);
    }
    if (filters.endDate) {
      conditions.push('timestamp <= ?');
      params.push(filters.endDate);
    }
    if (filters.status) {
      conditions.push('status = ?');
      params.push(filters.status);
    }
    if (filters.senderPublicKey) {
      conditions.push('senderPublicKey = ?');
      params.push(filters.senderPublicKey);
    }
    if (filters.recipientPublicKey) {
      conditions.push('recipientPublicKey = ?');
      params.push(filters.recipientPublicKey);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT ${DONATION_COLUMNS.join(', ')} FROM transactions ${where} ORDER BY timestamp ASC`;

    return { sql, params };
  }

  /**
   * Map a raw database row to the exported donation shape.
   * @param {Object} row - Raw row
   * @returns {Object} Formatted row
   */
  static mapRow(row) {
    return {
      id: row.id,
      amount: row.amount,
      senderPublicKey: row.senderPublicKey,
      recipientPublicKey: row.recipientPublicKey,
      memo: row.memo,
      status: row.status,
      timestamp: row.timestamp,
      transactionHash: row.transactionHash,
    };
  }

  /**
   * Sign a download link for a completed export, bound to the job owner (#1950).
   */
  static generateSignedUrl(jobId, principalId) {
    return ExportService.generateSignedUrl('donation', jobId, principalId);
  }

  /**
   * Verify a download request and return the file to serve.
   */
  static async verifyAndGetDownload(params) {
    return ExportService.verifyAndGetDownload('donation', params);
  }

  /**
   * Clean up expired export files and records.
   */
  static async cleanupExpiredExports() {
    return ExportService.cleanupExpiredExports('donation');
  }
}

module.exports = DonationExportService;
module.exports.EXPORT_STATUS = EXPORT_STATUS;
module.exports.EXPORT_FORMAT = EXPORT_FORMAT;
