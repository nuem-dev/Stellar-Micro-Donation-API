'use strict';

/**
 * Brute-force lockout for auth token endpoints (#1123).
 */

describe('Issue #1123 – Brute-force protection', () => {
  let bf;

  beforeEach(() => {
    jest.resetModules();
    bf = require('../../src/utils/bruteForceProtection');
    bf._store.clear();
  });

  it('allows requests before lockout threshold', () => {
    expect(bf.isLockedOut('1.2.3.4')).toBe(false);
  });

  it('locks out after MAX_ATTEMPTS failures', () => {
    const ip = '10.0.0.1';
    const max = parseInt(process.env.AUTH_MAX_ATTEMPTS || '5', 10);
    for (let i = 0; i < max; i++) {
      bf.recordFailure(ip);
    }
    expect(bf.isLockedOut(ip)).toBe(true);
  });

  it('lockoutRemainingMs returns > 0 when locked', () => {
    const ip = '10.0.0.2';
    const max = parseInt(process.env.AUTH_MAX_ATTEMPTS || '5', 10);
    for (let i = 0; i < max; i++) bf.recordFailure(ip);
    expect(bf.lockoutRemainingMs(ip)).toBeGreaterThan(0);
  });

  it('recordSuccess clears lockout state', () => {
    const ip = '10.0.0.3';
    const max = parseInt(process.env.AUTH_MAX_ATTEMPTS || '5', 10);
    for (let i = 0; i < max; i++) bf.recordFailure(ip);
    expect(bf.isLockedOut(ip)).toBe(true);
    bf.recordSuccess(ip);
    expect(bf.isLockedOut(ip)).toBe(false);
  });

  it('middleware returns 429 with Retry-After for locked IPs', () => {
    const ip = '10.0.0.4';
    const max = parseInt(process.env.AUTH_MAX_ATTEMPTS || '5', 10);
    for (let i = 0; i < max; i++) bf.recordFailure(ip);

    const mw = bf.middleware();
    const req = { ip };
    const res = {
      _headers: {},
      _status: null,
      _body: null,
      setHeader(k, v) { this._headers[k] = v; },
      status(code) { this._status = code; return this; },
      json(body) { this._body = body; return this; },
    };
    const next = jest.fn();

    mw(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res._status).toBe(429);
    expect(res._headers['Retry-After']).toBeTruthy();
    expect(res._body.error.code).toBe('ACCOUNT_LOCKED');
  });

  it('middleware calls next() for non-locked IPs', () => {
    const mw = bf.middleware();
    const req = { ip: '192.168.1.1' };
    const res = {};
    const next = jest.fn();
    mw(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('does not lock out before reaching threshold', () => {
    const ip = '10.0.0.5';
    const max = parseInt(process.env.AUTH_MAX_ATTEMPTS || '5', 10);
    for (let i = 0; i < max - 1; i++) bf.recordFailure(ip);
    expect(bf.isLockedOut(ip)).toBe(false);
  });
});
