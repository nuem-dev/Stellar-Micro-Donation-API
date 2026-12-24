'use strict';

const donationQueries = require('../../src/services/donation/query');
const donationVerification = require('../../src/services/donation/verification');

const BASE_ADDRESS = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const MUXED_ADDRESS = 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ';

describe('Muxed donation address filtering', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('filters by exact muxed ID or by the underlying base account', () => {
    const donation = {
      id: 'muxed-filter-test',
      donor: BASE_ADDRESS,
      recipient: MUXED_ADDRESS,
      amount: 1,
      status: 'pending',
      timestamp: new Date().toISOString(),
    };
    expect(donationQueries.applyFilters([donation], { recipient: MUXED_ADDRESS })).toEqual([donation]);
    expect(donationQueries.applyFilters([donation], { recipient: BASE_ADDRESS })).toEqual([donation]);
  });

  it('verifies a muxed destination returned as a base account and muxed ID', async () => {
    const donation = {
      donor: BASE_ADDRESS,
      recipient: MUXED_ADDRESS,
      amount: '1',
    };
    const result = { transaction: { amount: '1', to: BASE_ADDRESS, to_muxed_id: '0' } };
    const service = {
      getDonationById: jest.fn().mockReturnValue(donation),
      stellarService: { verifyTransaction: jest.fn().mockResolvedValue(result) },
    };

    await expect(
      donationVerification.verifyTransaction.call(service, 'transaction-hash', 'donation-id')
    ).resolves.toBe(result);
  });

  it('rejects verification when the on-chain muxed ID differs', async () => {
    const donation = {
      donor: BASE_ADDRESS,
      recipient: MUXED_ADDRESS,
      amount: '1',
    };
    const service = {
      getDonationById: jest.fn().mockReturnValue(donation),
      stellarService: {
        verifyTransaction: jest.fn().mockResolvedValue({
          transaction: { amount: '1', to: BASE_ADDRESS, to_muxed_id: '1' },
        }),
      },
    };

    await expect(
      donationVerification.verifyTransaction.call(service, 'transaction-hash', 'donation-id')
    ).rejects.toMatchObject({ message: /recipient mismatch/ });
  });
});
