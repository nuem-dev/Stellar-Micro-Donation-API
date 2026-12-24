'use strict';

const crypto = require('crypto');
const QRCode = require('qrcode');

const SEP7_SCHEME = 'web+stellar:';
const SEP7_PAY_PREFIX = `${SEP7_SCHEME}pay`;

/**
 * Normalize a Stellar asset descriptor into { code, issuer }.
 * Accepts "XLM", "native", "CODE:ISSUER" or an object { code, issuer }.
 */
function normalizeAsset(asset) {
  if (!asset) {
    return { code: 'XLM', issuer: null };
  }

  if (typeof asset === 'string') {
    const trimmed = asset.trim();
    if (!trimmed || trimmed.toLowerCase() === 'native' || trimmed.toUpperCase() === 'XLM') {
      return { code: 'XLM', issuer: null };
    }
    const [code, issuer] = trimmed.split(':');
    return { code: code || 'XLM', issuer: issuer || null };
  }

  if (typeof asset === 'object') {
    const code = asset.code || asset.asset_code || 'XLM';
    const issuer = asset.issuer || asset.asset_issuer || null;
    if (String(code).toUpperCase() === 'XLM' && !issuer) {
      return { code: 'XLM', issuer: null };
    }
    return { code, issuer };
  }

  return { code: 'XLM', issuer: null };
}

/**
 * Build the unsigned SEP-7 `pay` URI.
 *
 * @param {object} params
 * @param {string} params.destination - Stellar account ID (G...)
 * @param {string|number} [params.amount] - Amount to pay
 * @param {string|object} [params.asset] - Asset code/issuer or "CODE:ISSUER"
 * @param {string} [params.memo] - Memo value
 * @param {string} [params.memoType] - Memo type (MEMO_TEXT, MEMO_ID, MEMO_HASH, MEMO_RETURN)
 * @param {string} [params.callback] - Callback URL for payment confirmation
 * @param {string} [params.msg] - Human readable message
 * @param {string} [params.networkPassphrase] - Stellar network passphrase
 * @param {string} [params.originDomain] - Origin domain (required for signing)
 * @returns {string} SEP-7 URI
 */
function buildSep7PayUri(params = {}) {
  const {
    destination,
    amount,
    asset,
    memo,
    memoType,
    callback,
    msg,
    networkPassphrase,
    originDomain,
  } = params;

  if (!destination || typeof destination !== 'string') {
    throw new Error('SEP-7 pay URI requires a destination account');
  }

  const query = new URLSearchParams();
  query.set('destination', destination);

  if (amount !== undefined && amount !== null && amount !== '') {
    query.set('amount', String(amount));
  }

  const { code, issuer } = normalizeAsset(asset);
  if (code) {
    query.set('asset_code', code);
  }
  if (issuer) {
    query.set('asset_issuer', issuer);
  }

  if (memo !== undefined && memo !== null && memo !== '') {
    query.set('memo', String(memo));
    query.set('memo_type', memoType || 'MEMO_TEXT');
  } else if (memoType) {
    query.set('memo_type', memoType);
  }

  if (callback) {
    query.set('callback', callback);
  }

  if (msg) {
    query.set('msg', msg);
  }

  if (networkPassphrase) {
    query.set('network_passphrase', networkPassphrase);
  }

  if (originDomain) {
    query.set('origin_domain', originDomain);
  }

  return `${SEP7_PAY_PREFIX}?${query.toString()}`;
}

/**
 * Compute the SEP-7 signature for a URI.
 *
 * Per SEP-7, the signature is computed over the URI payload (the part after
 * `web+stellar:`) using the signing key, and appended as a base64-encoded
 * `signature` query parameter.
 */
function signSep7Uri(uri, signingKey, originDomain) {
  if (!signingKey) {
    return uri;
  }

  const payload = uri.startsWith(SEP7_SCHEME) ? uri.slice(SEP7_SCHEME.length) : uri;

  let signature;
  try {
    const signer = crypto.createSign('SHA256');
    signer.update(payload);
    signer.end();
    signature = signer.sign(signingKey, 'base64');
  } catch (err) {
    // Fall back to HMAC if the provided key is a shared secret rather than a private key.
    signature = crypto.createHmac('sha256', signingKey).update(payload).digest('base64');
  }

  const separator = uri.includes('?') ? '&' : '?';
  const parts = [`signature=${encodeURIComponent(signature)}`];
  if (originDomain) {
    parts.push(`origin_domain=${encodeURIComponent(originDomain)}`);
  }
  return `${uri}${separator}${parts.join('&')}`;
}

/**
 * Build a SEP-7 payment request, optionally signed.
 *
 * @param {object} params - Same as buildSep7PayUri plus:
 * @param {string} [params.signingKey] - Private key or shared secret used to sign the URI
 * @param {string} [params.originDomain] - Origin domain used for signing
 * @returns {{ uri: string, signed: boolean }}
 */
function buildSep7PaymentRequest(params = {}) {
  const { signingKey, originDomain } = params;
  let uri = buildSep7PayUri(params);
  let signed = false;

  if (signingKey) {
    uri = signSep7Uri(uri, signingKey, originDomain);
    signed = true;
  }

  return { uri, signed };
}

/**
 * Render a SEP-7 URI (or any string) as a PNG buffer.
 *
 * @param {string} uri
 * @param {object} [options] - QR code options
 * @returns {Promise<Buffer>}
 */
async function renderQrPng(uri, options = {}) {
  if (!uri) {
    throw new Error('Cannot render QR code without a URI');
  }
  return QRCode.toBuffer(uri, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 320,
    ...options,
  });
}

/**
 * Render a SEP-7 URI (or any string) as an SVG string.
 *
 * @param {string} uri
 * @param {object} [options] - QR code options
 * @returns {Promise<string>}
 */
async function renderQrSvg(uri, options = {}) {
  if (!uri) {
    throw new Error('Cannot render QR code without a URI');
  }
  return QRCode.toString(uri, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 320,
    ...options,
  });
}

module.exports = {
  SEP7_SCHEME,
  SEP7_PAY_PREFIX,
  normalizeAsset,
  buildSep7PayUri,
  signSep7Uri,
  buildSep7PaymentRequest,
  renderQrPng,
  renderQrSvg,
};