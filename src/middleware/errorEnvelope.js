/**
 * Error Envelope Middleware (Issue #1957, #2270)
 *
 * Guarantees that every JSON error response (status >= 400 with
 * `success: false`) leaves the server in the canonical envelope:
 *
 *   { success: false, error: { code, message, requestId, ... } }
 *
 * Handlers that still send legacy shapes such as `{ success: false, error: 'text' }`
 * are normalised here, so clients only ever need one error parser. Handlers that
 * already build a coded envelope are passed through unchanged.
 *
 * v2 responses (RFC 9457 `application/problem+json`) are never rewritten into the
 * legacy envelope: normalization is skipped when the response content type is
 * already `application/problem+json` or when the request targets `/api/v2`.
 *
 * Mounted directly after the request-id middleware so `req.id` is available.
 */

'use strict';

const { normalizeErrorBody } = require('../utils/errors');

const PROBLEM_JSON = 'application/problem+json';

/**
 * Determine whether the request targets the v2 API surface.
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isV2Request(req) {
  const path = req.originalUrl || req.url || '';
  return path === '/api/v2' || path.startsWith('/api/v2/') || path.startsWith('/api/v2?');
}

/**
 * Determine whether the response is already a problem+json response.
 *
 * @param {import('express').Response} res
 * @returns {boolean}
 */
function isProblemJsonResponse(res) {
  const contentType = res.getHeader('Content-Type');
  if (typeof contentType !== 'string') {
    return false;
  }
  return contentType.toLowerCase().includes(PROBLEM_JSON);
}

/**
 * @returns {import('express').RequestHandler}
 */
function errorEnvelopeMiddleware() {
  return (req, res, next) => {
    const originalJson = res.json.bind(res);

    res.json = (body) => {
      if (
        res.statusCode >= 400 &&
        !isV2Request(req) &&
        !isProblemJsonResponse(res)
      ) {
        body = normalizeErrorBody(res.statusCode, body, req.id ?? null);
      }
      return originalJson(body);
    };

    next();
  };
}

module.exports = errorEnvelopeMiddleware;