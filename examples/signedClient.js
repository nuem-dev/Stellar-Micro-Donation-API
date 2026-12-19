'use strict';

/**
 * SignedApiClient (example)
 * -------------------------
 * Thin wrapper around the generated JavaScript/TypeScript SDK client
 * (`sdk/js/src/client.js`, published as `@stellar-micro-donation/sdk`).
 *
 * This file used to duplicate the HMAC-SHA256 request-signing logic. As of
 * issue #2273 the signing, nonce generation and URL handling live in the SDK
 * so integrators get a single, tested implementation. This example simply
 * re-exports the SDK client so existing examples/tests keep working.
 *
 * Usage:
 *
 *   const SignedApiClient = require('./examples/signedClient');
 *   const client = new SignedApiClient({
 *     baseUrl:   'http://localhost:3000/api/v1',
 *     apiKey:    process.env.API_KEY,
 *     apiSecret: process.env.API_KEY_SECRET,
 *   });
 *   const res       = await client.get('/api/v1/donations/recent?limit=10');
 *   const created   = await client.post('/api/v1/wallets', { address: 'G…', name: 'My wallet' });
 *
 * In a real application you would instead install the published package:
 *
 *   npm install @stellar-micro-donation/sdk
 *
 *   const { SignedApiClient } = require('@stellar-micro-donation/sdk');
 *
 * Note:
 *   All example paths are versioned (`/api/v1/...`). Unversioned legacy
 *   paths are deprecated and only return 308 redirects to `/api/v1/*`;
 *   they will be removed on the sunset date announced in
 *   docs/versioning-strategy.md.
 */

const { SignedApiClient } = require('../sdk/js/src/client');

module.exports = SignedApiClient;
