'use strict';

const express = require('express');
const { requireApiKey, requireAdmin } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { validateDonorIdentifier } = require('../../utils/anonymization');
const anonymization = require('../../utils/anonymization');
const logger = require('../../utils/logger');

const router = express.Router();

/**
 * Admin-only privacy routes (GDPR / privacy requests).
 *
 * All routes are guarded by API key authentication, an admin role check and
 * the admin wildcard permission. All business logic lives in
 * `src/utils/anonymization.js`.
 */

// Guard every route in this module.
router.use(requireApiKey);
router.use(requireAdmin);
router.use(requirePermission('admin:*'));

/**
 * Validate the `:identifier` route param and attach it to `req.donorIdentifier`.
 */
function validateIdentifier(req, res, next) {
  const raw = req.params.identifier;
  const result = validateDonorIdentifier(raw);

  if (!result || result.valid === false) {
    const message =
      (result && result.error) ||
      'Invalid donor identifier. Expected a non-empty string of 1-128 characters.';
    return res.status(400).json({
      success: false,
      error: 'INVALID_IDENTIFIER',
      message,
    });
  }

  req.donorIdentifier = result.normalized || result.value || String(raw).trim();
  return next();
}

/**
 * GET /admin/privacy/donors/:identifier/export
 *
 * Export all personal data linked to a donor identifier as JSON.
 */
router.get('/donors/:identifier/export', validateIdentifier, async (req, res, next) => {
  try {
    const identifier = req.donorIdentifier;

    const data = await anonymization.exportDonorData(identifier);

    logger.info('Privacy export completed', {
      identifier,
      requestedBy: req.user && (req.user.id || req.user.userId),
    });

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    return res.status(200).json({
      success: true,
      identifier,
      exportedAt: new Date().toISOString(),
      data,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /admin/privacy/donors/:identifier/pseudonymize
 *
 * Pseudonymise a donor across all tables in a single transaction and return a
 * summary of the affected rows.
 */
router.post('/donors/:identifier/pseudonymize', validateIdentifier, async (req, res, next) => {
  try {
    const identifier = req.donorIdentifier;
    const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason : undefined;

    const summary = await anonymization.pseudonymizeDonor(identifier, {
      reason,
      requestedBy: req.user && (req.user.id || req.user.userId),
    });

    logger.info('Privacy pseudonymisation completed', {
      identifier,
      requestedBy: req.user && (req.user.id || req.user.userId),
      summary,
    });

    res.setHeader('Cache-Control', 'no-store');

    return res.status(200).json({
      success: true,
      identifier,
      pseudonymizedAt: new Date().toISOString(),
      summary,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;