/**
 * Regression tests for #2219: proxy-addr must not let an IPv4-mapped IPv6
 * address in X-Forwarded-For impersonate a trusted proxy when the actual
 * peer is not trusted.
 */

'use strict';

const express = require('express');
const request = require('supertest');
const { resolveTrustProxy } = require('../../src/utils/trustProxy');

function buildApp(trustValue) {
  const app = express();
  app.set('trust proxy', resolveTrustProxy(trustValue));
  app.get('/ip', (req, res) => {
    res.json({ ip: req.ip });
  });
  return app;
}

describe('trust proxy IPv4-mapped IPv6 spoofing (#2219)', () => {
  test('X-Forwarded-For: ::ffff:<trusted-ip> from an untrusted peer does not set req.ip', async () => {
    // The supertest peer is 127.0.0.1, which is not in the trust list, so
    // the X-Forwarded-For header must be ignored and req.ip must stay the
    // socket address instead of the spoofed mapped address.
    const app = buildApp('10.0.0.1');
    const res = await request(app)
      .get('/ip')
      .set('X-Forwarded-For', '::ffff:10.0.0.1');
    expect(res.status).toBe(200);
    expect(res.body.ip).not.toBe('10.0.0.1');
  });

  test('a normal X-Forwarded-For from a trusted peer is still honoured', async () => {
    // With the socket address (127.0.0.1) in the trust list, the header is
    // honoured and req.ip comes from X-Forwarded-For.
    const app = buildApp('127.0.0.1');
    const res = await request(app)
      .get('/ip')
      .set('X-Forwarded-For', '203.0.113.9');
    expect(res.status).toBe(200);
    expect(res.body.ip).toBe('203.0.113.9');
  });
});
