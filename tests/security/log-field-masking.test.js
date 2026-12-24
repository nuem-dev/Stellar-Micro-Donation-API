'use strict';

/**
 * dataMasker redacts sensitive fields in LOG_BODY / LOG_HEADERS paths (#1122).
 */

describe('Issue #1122 – dataMasker covers sensitive log fields', () => {
  let maskSensitiveData;

  beforeAll(() => {
    ({ maskSensitiveData } = require('../../src/utils/dataMasker'));
  });

  const FIELDS = [
    'authorization',
    'x-api-key',
    'x_api_key',
    'password',
    'secret',
    'token',
    'apikey',
    'api_key',
    'seed',
    'memo',
    'refreshToken',
    'accessToken',
  ];

  for (const field of FIELDS) {
    it(`masks field "${field}"`, () => {
      const input = { [field]: 'super-secret-value' };
      const result = maskSensitiveData(input);
      expect(result[field]).not.toBe('super-secret-value');
      expect(typeof result[field]).toBe('string');
    });
  }

  it('does not mask non-sensitive fields', () => {
    const input = { username: 'alice', amount: 100 };
    const result = maskSensitiveData(input);
    expect(result.username).toBe('alice');
    expect(result.amount).toBe(100);
  });

  it('masks nested sensitive fields', () => {
    const input = { user: { password: 'letmein', name: 'bob' } };
    const result = maskSensitiveData(input);
    expect(result.user.password).not.toBe('letmein');
    expect(result.user.name).toBe('bob');
  });
});
