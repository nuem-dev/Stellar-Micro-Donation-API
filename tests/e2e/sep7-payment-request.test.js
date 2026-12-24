'use strict';

/**
 * E2E test for SEP-7 payment request flow (#2289).
 *
 * Flow:
 *  1. Create a campaign (with a memo-friendly identifier).
 *  2. Request a SEP-7 payment URI + QR code via POST /api/v1/campaigns/:id/payment-request.
 *  3. Parse the returned `web+stellar:pay?...` URI.
 *  4. Submit a payment on testnet using the URI's destination, amount, asset and memo.
 *  5. Run the transaction sync service.
 *  6. Assert the payment is attributed to the campaign.
 */

const request = require('supertest');
const { Keypair, TransactionBuilder, Networks, Asset, Operation, Memo, Horizon } = require('@stellar/stellar-sdk');

const app = require('../../src/app');
const db = require('../../src/utils/database');
const TransactionSyncService = require('../../src/services/TransactionSyncService');
const testnet = require('./helpers/testnet');

const HORIZON_URL = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org';

jest.setTimeout(120000);

/**
 * Parse a SEP-7 `web+stellar:pay?...` URI into a plain object.
 */
function parseSep7Uri(uri) {
  const prefix = 'web+stellar:pay?';
  if (!uri || !uri.startsWith(prefix)) {
    throw new Error(`Not a SEP-7 pay URI: ${uri}`);
  }

  const params = new URLSearchParams(uri.slice(prefix.length));
  const parsed = {};
  for (const [key, value] of params.entries()) {
    parsed[key] = value;
  }
  return parsed;
}

describe('SEP-7 payment request E2E (testnet)', () => {
  let campaignId;
  let campaign;
  let donorKeypair;
  let destinationKeypair;
  let server;

  beforeAll(async () => {
    await db.connect();
    server = new Horizon.Server(HORIZON_URL);

    // Create and fund a donor account on testnet.
    donorKeypair = await testnet.createFundedAccount();

    // Create and fund the campaign's receiving account on testnet.
    destinationKeypair = await testnet.createFundedAccount();
  });

  afterAll(async () => {
    await db.close();
  });

  test('creates a campaign and returns a SEP-7 URI with QR code', async () => {
    const res = await request(app)
      .post('/api/v1/campaigns')
      .send({
        name: 'SEP-7 E2E Campaign',
        description: 'Campaign used to verify SEP-7 payment requests',
        goal_amount: '100',
        asset_code: 'XLM',
        destination_address: destinationKeypair.publicKey(),
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toBeDefined();

    campaign = res.body.campaign || res.body.data || res.body;
    campaignId = campaign.id || campaign.campaign_id;
    expect(campaignId).toBeDefined();

    const paymentRequestRes = await request(app)
      .post(`/api/v1/campaigns/${campaignId}/payment-request`)
      .send({
        amount: '10',
        asset_code: 'XLM',
        memo: `campaign-${campaignId}`,
      });

    expect([200, 201]).toContain(paymentRequestRes.status);

    const body = paymentRequestRes.body;
    const uri = body.uri || body.sep7_uri || body.payment_uri;
    expect(typeof uri).toBe('string');
    expect(uri.startsWith('web+stellar:pay?')).toBe(true);

    // QR code should be returned as PNG or SVG (base64 or raw).
    const qr = body.qr || body.qr_code || body.qrCode;
    expect(qr).toBeDefined();
    const qrString = typeof qr === 'string' ? qr : JSON.stringify(qr);
    expect(qrString.length).toBeGreaterThan(0);

    const parsed = parseSep7Uri(uri);
    expect(parsed.destination).toBe(destinationKeypair.publicKey());
    expect(parsed.amount).toBe('10');
    expect(parsed.asset_code).toBe('XLM');
    expect(parsed.memo).toBe(`campaign-${campaignId}`);
  });

  test('submits a payment using the SEP-7 URI and sync attributes it to the campaign', async () => {
    // Re-request the payment URI to ensure we have the latest values.
    const paymentRequestRes = await request(app)
      .post(`/api/v1/campaigns/${campaignId}/payment-request`)
      .send({
        amount: '10',
        asset_code: 'XLM',
        memo: `campaign-${campaignId}`,
      });

    expect([200, 201]).toContain(paymentRequestRes.status);
    const body = paymentRequestRes.body;
    const uri = body.uri || body.sep7_uri || body.payment_uri;
    const parsed = parseSep7Uri(uri);

    const destination = parsed.destination;
    const amount = parsed.amount;
    const assetCode = parsed.asset_code || 'XLM';
    const memo = parsed.memo;

    expect(destination).toBe(destinationKeypair.publicKey());
    expect(memo).toBe(`campaign-${campaignId}`);

    // Build and submit the payment transaction on testnet.
    const donorAccount = await server.loadAccount(donorKeypair.publicKey());
    const asset = assetCode === 'XLM' ? Asset.native() : new Asset(assetCode, parsed.asset_issuer);

    const transaction = new TransactionBuilder(donorAccount, {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination,
          asset,
          amount,
        })
      )
      .addMemo(Memo.text(memo))
      .setTimeout(60)
      .build();

    transaction.sign(donorKeypair);

    const submitResult = await server.submitTransaction(transaction);
    expect(submitResult).toBeDefined();
    expect(submitResult.hash).toBeDefined();

    // Wait briefly for Horizon to index the transaction.
    await new Promise((resolve) => setTimeout(resolve, 5000));

    // Run the transaction sync service.
    const syncService = new TransactionSyncService();
    if (typeof syncService.syncCampaign === 'function') {
      await syncService.syncCampaign(campaignId);
    } else if (typeof syncService.syncAll === 'function') {
      await syncService.syncAll();
    } else if (typeof syncService.sync === 'function') {
      await syncService.sync();
    } else {
      throw new Error('TransactionSyncService does not expose a known sync method');
    }

    // Verify the payment was attributed to the campaign.
    const donationsRes = await request(app).get(`/api/v1/campaigns/${campaignId}/donations`);
    expect([200, 201]).toContain(donationsRes.status);

    const donationsBody = donationsRes.body;
    const donations = Array.isArray(donationsBody)
      ? donationsBody
      : donationsBody.donations || donationsBody.data || [];

    const matched = donations.find(
      (d) =>
        d.transaction_hash === submitResult.hash ||
        d.tx_hash === submitResult.hash ||
        d.memo === memo
    );

    expect(matched).toBeDefined();
    expect(String(matched.amount)).toBe(String(amount));
  });
});