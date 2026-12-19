/**
 * Thin fetch-based client for the API.
 *
 * Wraps the generated OpenAPI types (see `sdk/js/src/types.d.ts`, produced by
 * `openapi-typescript` from `docs/openapi.json`) and adds:
 *   - HMAC-SHA256 request signing (X-API-Key, X-Timestamp, X-Signature, X-Nonce)
 *   - cursor/limit pagination helpers for list endpoints
 *   - webhook verification re-exported from `sdk/js/webhookVerifier.js`
 *
 * Works in Node 18+ (global fetch / node:crypto) and in browsers/modern
 * runtimes that expose WebCrypto.
 */

import { verifyWebhook, verifyWebhookSignature } from '../webhookVerifier.js';

export { verifyWebhook, verifyWebhookSignature };

const DEFAULT_BASE_URL = 'https://api.example.com';
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Error thrown for non-2xx responses.
 */
export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status: number, statusText?: string, body?: unknown, headers?: Record<string, string>, requestId?: string }} info
   */
  constructor(message, info) {
    super(message);
    this.name = 'ApiError';
    this.status = info.status;
    this.statusText = info.statusText ?? '';
    this.body = info.body;
    this.headers = info.headers ?? {};
    this.requestId = info.requestId;
  }
}

/**
 * Resolve the crypto implementation for the current runtime.
 * @returns {{ subtle: SubtleCrypto, getRandomValues: (a: Uint8Array) => Uint8Array }}
 */
function getCrypto() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
    return globalThis.crypto;
  }
  throw new Error(
    'No WebCrypto implementation available. Use Node 18+ or provide a `sign` function in the client options.'
  );
}

/**
 * @param {string} value
 * @returns {Uint8Array}
 */
function textEncoderEncode(value) {
  return new TextEncoder().encode(value);
}

/**
 * @param {ArrayBuffer | Uint8Array} buffer
 * @returns {string}
 */
function toHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Generate a random nonce (hex string).
 * @param {number} [bytes=16]
 * @returns {string}
 */
export function generateNonce(bytes = 16) {
  const cryptoImpl = getCrypto();
  const buf = new Uint8Array(bytes);
  cryptoImpl.getRandomValues(buf);
  return toHex(buf);
}

/**
 * Default HMAC-SHA256 signer using WebCrypto.
 *
 * Signature payload matches `examples/signedClient.js`:
 *   `${timestamp}.${nonce}.${method.toUpperCase()}.${path}.${body}`
 *
 * @param {string} secret
 * @param {string} payload
 * @returns {Promise<string>} hex-encoded HMAC-SHA256 signature
 */
export async function signPayload(secret, payload) {
  const cryptoImpl = getCrypto();
  const key = await cryptoImpl.subtle.importKey(
    'raw',
    textEncoderEncode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await cryptoImpl.subtle.sign('HMAC', key, textEncoderEncode(payload));
  return toHex(signature);
}

/**
 * Build the canonical signing payload.
 *
 * @param {{ timestamp: string, nonce: string, method: string, path: string, body: string }} parts
 * @returns {string}
 */
export function buildSigningPayload({ timestamp, nonce, method, path, body }) {
  return `${timestamp}.${nonce}.${method.toUpperCase()}.${path}.${body}`;
}

/**
 * @param {Record<string, string | undefined>} headers
 * @returns {Record<string, string>}
 */
function normalizeHeaders(headers) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value !== undefined && value !== null) {
      out[key] = String(value);
    }
  }
  return out;
}

/**
 * @param {string} baseUrl
 * @param {string} path
 * @returns {string}
 */
function joinUrl(baseUrl, path) {
  if (/^https?:\/\//i.test(path)) return path;
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

/**
 * @param {Record<string, unknown> | undefined} query
 * @returns {string}
 */
function serializeQuery(query) {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) params.append(key, String(item));
      }
    } else {
      params.append(key, String(value));
    }
  }
  const str = params.toString();
  return str ? `?${str}` : '';
}

/**
 * @param {Response} response
 * @returns {Promise<unknown>}
 */
async function parseResponseBody(response) {
  if (response.status === 204 || response.status === 205) return undefined;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const text = await response.text();
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  const text = await response.text();
  return text || undefined;
}

/**
 * Create an API client.
 *
 * @param {{
 *   apiKey?: string,
 *   apiSecret?: string,
 *   baseUrl?: string,
 *   fetch?: typeof fetch,
 *   headers?: Record<string, string>,
 *   timeoutMs?: number,
 *   sign?: (payload: string, secret: string) => Promise<string> | string,
 * }} [options]
 */
export function createClient(options = {}) {
  const {
    apiKey,
    apiSecret,
    baseUrl = DEFAULT_BASE_URL,
    headers: defaultHeaders = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    sign = signPayload,
  } = options;

  const fetchImpl = options.fetch ?? (typeof fetch !== 'undefined' ? fetch : undefined);
  if (!fetchImpl) {
    throw new Error('No fetch implementation available. Pass `fetch` in the client options.');
  }

  /**
   * Perform a signed (or unsigned) request.
   *
   * @param {string} method
   * @param {string} path
   * @param {{ query?: Record<string, unknown>, body?: unknown, headers?: Record<string, string>, signed?: boolean, signal?: AbortSignal }} [requestOptions]
   * @returns {Promise<any>}
   */
  async function request(method, path, requestOptions = {}) {
    const { query, body, headers: perRequestHeaders = {}, signed = true, signal } = requestOptions;

    const url = `${joinUrl(baseUrl, path)}${serializeQuery(query)}`;
    const parsedUrl = new URL(url);
    const requestPath = `${parsedUrl.pathname}${parsedUrl.search}`;

    const bodyString = body === undefined ? '' : JSON.stringify(body);

    /** @type {Record<string, string>} */
    const headers = {
      Accept: 'application/json',
      ...normalizeHeaders(defaultHeaders),
      ...normalizeHeaders(perRequestHeaders),
    };

    if (body !== undefined && !headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json';
    }

    if (signed) {
      if (!apiKey || !apiSecret) {
        throw new Error('`apiKey` and `apiSecret` are required for signed requests.');
      }
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = generateNonce();
      const payload = buildSigningPayload({
        timestamp,
        nonce,
        method,
        path: requestPath,
        body: bodyString,
      });
      const signature = await sign(payload, apiSecret);

      headers['X-API-Key'] = apiKey;
      headers['X-Timestamp'] = timestamp;
      headers['X-Nonce'] = nonce;
      headers['X-Signature'] = signature;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    let response;
    try {
      response = await fetchImpl(url, {
        method: method.toUpperCase(),
        headers,
        body: body === undefined ? undefined : bodyString,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    const responseBody = await parseResponseBody(response);

    if (!response.ok) {
      const requestId =
        response.headers.get('x-request-id') ?? response.headers.get('x-amzn-requestid') ?? undefined;
      const message =
        (responseBody && typeof responseBody === 'object' && 'message' in responseBody
          ? String(/** @type {any} */ (responseBody).message)
          : undefined) ?? `Request failed with status ${response.status}`;

      throw new ApiError(message, {
        status: response.status,
        statusText: response.statusText,
        body: responseBody,
        headers: Object.fromEntries(response.headers.entries()),
        requestId,
      });
    }

    return responseBody;
  }

  /**
   * Iterate over a cursor-paginated list endpoint.
   *
   * The endpoint is expected to accept `limit` and `cursor` query parameters and
   * to return `{ data: T[], nextCursor?: string | null }` (or `{ items, nextCursor }`).
   *
   * @template T
   * @param {string} path
   * @param {{ limit?: number, query?: Record<string, unknown>, cursorParam?: string, limitParam?: string, itemsKey?: string, cursorKey?: string, maxPages?: number, signal?: AbortSignal }} [pageOptions]
   * @returns {AsyncGenerator<T, void, void>}
   */
  async function* paginate(path, pageOptions = {}) {
    const {
      limit = 100,
      query = {},
      cursorParam = 'cursor',
      limitParam = 'limit',
      itemsKey = 'data',
      cursorKey = 'nextCursor',
      maxPages = Infinity,
      signal,
    } = pageOptions;

    let cursor;
    let pages = 0;

    while (pages < maxPages) {
      const pageQuery = { ...query, [limitParam]: limit };
      if (cursor !== undefined && cursor !== null) pageQuery[cursorParam] = cursor;

      const page = await request('GET', path, { query: pageQuery, signal });
      pages += 1;

      const items = page?.[itemsKey] ?? page?.items ?? page?.data ?? [];
      for (const item of items) {
        yield /** @type {T} */ (item);
      }

      const next = page?.[cursorKey] ?? page?.next_cursor ?? page?.nextCursor ?? null;
      if (!next || next === cursor) break;
      cursor = next;
    }
  }

  /**
   * Collect all pages of a cursor-paginated list endpoint into an array.
   *
   * @template T
   * @param {string} path
   * @param {Parameters<typeof paginate>[1]} [pageOptions]
   * @returns {Promise<T[]>}
   */
  async function paginateAll(path, pageOptions) {
    /** @type {T[]} */
    const results = [];
    for await (const item of paginate(path, pageOptions)) {
      results.push(item);
    }
    return results;
  }

  return {
    request,
    paginate,
    paginateAll,

    get: (path, requestOptions) => request('GET', path, requestOptions),
    post: (path, body, requestOptions) => request('POST', path, { ...requestOptions, body }),
    put: (path, body, requestOptions) => request('PUT', path, { ...requestOptions, body }),
    patch: (path, body, requestOptions) => request('PATCH', path, { ...requestOptions, body }),
    delete: (path, requestOptions) => request('DELETE', path, requestOptions),

    /**
     * Verify an incoming webhook request.
     *
     * @param {{ payload: string | Uint8Array, signature: string, secret: string, timestamp?: string | number, toleranceSeconds?: number }} args
     * @returns {Promise<boolean>}
     */
    verifyWebhook: (args) => verifyWebhook(args),
  };
}

export default createClient;