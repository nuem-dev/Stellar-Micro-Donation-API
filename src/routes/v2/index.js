/**
 * /api/v2 - Standardized Response Envelope Router (#1553)
 *
 * Mounts a v2 surface using the new envelope from utils/responseFormatter.js:
 *   List:   { data: [...], meta: { total, page, pageSize, cursor } }
 *   Single: { data: {...} }
 *   Error:  { error: { code, message, requestId, timestamp } }
 *
 * /api/v1/ is completely untouched — this router is mounted alongside it,
 * not in place of it, so existing v1 clients see no behavior change.
 *
 * This is a representative slice of the API (donations, wallets, corporate
 * matching), not a full 1:1 port of every v1 route; it establishes the
 * pattern and reusable helpers so further resources can be added the same
 * way as they're versioned forward.
 */

'use strict';

const express = require('express');
const { v2ResponseFormatterMiddleware } = require('../../utils/responseFormatter');
const { AppError, ERROR_CODES } = require('../../utils/errors');
const log = require('../../utils/log');

const router = express.Router();

const PROBLEM_JSON_CONTENT_TYPE = 'application/problem+json';
const PROBLEM_TYPE_BASE = 'https://api.example.com/problems';

const STATUS_TITLES = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

/**
 * Build an RFC 9457 problem details document.
 *
 * @param {object} params
 * @param {string} params.code - Stable machine-readable error code.
 * @param {string} params.detail - Human-readable explanation.
 * @param {number} params.status - HTTP status code.
 * @param {string} [params.title] - Short human-readable summary.
 * @param {string} [params.type] - URI reference identifying the problem type.
 * @param {string} [params.instance] - URI reference for this occurrence.
 * @param {Array} [params.errors] - Field-level validation errors.
 * @returns {object} Problem details document.
 */
function buildProblemDetails({ code, detail, status, title, type, instance, errors }) {
  const problem = {
    type: type || `${PROBLEM_TYPE_BASE}/${String(code || 'error').toLowerCase().replace(/_/g, '-')}`,
    title: title || STATUS_TITLES[status] || 'Error',
    status,
    detail,
    instance,
    code,
  };

  if (Array.isArray(errors) && errors.length > 0) {
    problem.errors = errors;
  }

  return problem;
}

/**
 * Send an RFC 9457 problem details response.
 */
function sendProblem(res, problem) {
  return res
    .status(problem.status)
    .type(PROBLEM_JSON_CONTENT_TYPE)
    .json(problem);
}

router.use(v2ResponseFormatterMiddleware());

router.use('/donations', require('./donations'));
router.use('/wallets', require('./wallets'));
router.use('/corporate-matching', require('../corporateMatching').v2Router);

// RFC 9457 problem details 404 for anything under /api/v2 that doesn't match a mounted resource.
router.use((req, res) => {
  return sendProblem(
    res,
    buildProblemDetails({
      code: ERROR_CODES.ENDPOINT_NOT_FOUND.code,
      detail: `Not found: ${req.method} ${req.originalUrl}`,
      status: 404,
      instance: req.originalUrl,
    })
  );
});

// RFC 9457 problem details error handler. Scoped to this router so it only affects
// /api/v2 responses; /api/v1 keeps using the global errorHandler in
// middleware/errorHandler.js and its custom envelope.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      log.error('API_V2', 'Request failed', { path: req.originalUrl, error: err.message });
    }
    return sendProblem(
      res,
      buildProblemDetails({
        code: err.errorCode,
        detail: err.message,
        status: err.statusCode,
        instance: req.originalUrl,
        errors: err.details || err.errors,
      })
    );
  }

  log.error('API_V2', 'Unhandled error', { path: req.originalUrl, error: err.message });
  return sendProblem(
    res,
    buildProblemDetails({
      code: ERROR_CODES.INTERNAL_ERROR.code,
      detail: 'An internal error occurred',
      status: 500,
      instance: req.originalUrl,
    })
  );
});

module.exports = router;
