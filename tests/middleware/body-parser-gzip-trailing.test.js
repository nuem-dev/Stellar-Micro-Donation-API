/**
 * Regression tests for #2220: a gzip body with trailing garbage must be
 * rejected with a fast 4xx instead of stalling the request.
 */

'use strict';

const express = require('express');
const request = require('supertest');
const zlib = require('zlib');

const app = express();
app.use(express.json());
app.post('/echo', (req, res) => {
  res.json({ ok: true });
});

test('gzip body with trailing garbage is rejected with a fast 4xx', async () => {
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify({ hello: 'world' })));
  const body = Buffer.concat([compressed, Buffer.from('TRAILING-GARBAGE')]);
  const res = await request(app)
    .post('/echo')
    .set('Content-Type', 'application/json')
    .set('Content-Encoding', 'gzip')
    .send(body);
  expect([400, 413, 415]).toContain(res.status);
}, 5000);
