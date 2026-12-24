'use strict';

const {
  newFindings,
  parseAllowlist,
  unacceptedFindings,
} = require('../../scripts/check-production-audit');

describe('production dependency audit gate', () => {
  const today = '2026-12-19';
  const highAdvisory = {
    vulnerabilities: {
      example: {
        severity: 'high',
        via: [{
          source: 12345,
          name: 'example',
          url: 'https://github.com/advisories/GHSA-abcd-efgh-ijkl',
          cves: ['CVE-2026-1234'],
        }],
      },
    },
  };

  test('accepts a high advisory only when both its ID and package are allowlisted', () => {
    const allowlist = parseAllowlist(
      'GHSA-abcd-efgh-ijkl | example | Reviewed risk. expires: 2026-12-31',
      today
    );

    expect(unacceptedFindings(highAdvisory, allowlist)).toEqual([]);
    expect(unacceptedFindings(highAdvisory, [])).toHaveLength(1);
    expect(unacceptedFindings(highAdvisory, [
      { ...allowlist[0], packageName: 'another-package' },
    ])).toHaveLength(1);
  });

  test('does not block moderate advisories', () => {
    const report = {
      vulnerabilities: {
        example: { severity: 'moderate', via: [] },
      },
    };

    expect(unacceptedFindings(report, [])).toEqual([]);
  });

  test('blocks only high/critical findings that are new relative to the base report', () => {
    const additionalAdvisory = {
      vulnerabilities: {
        example: {
          severity: 'critical',
          via: [{
            source: 54321,
            name: 'example',
            url: 'https://github.com/advisories/GHSA-new1-new2-new3',
          }],
        },
      },
    };

    expect(newFindings(highAdvisory, highAdvisory, [])).toEqual([]);
    const reportWithAdditionalAdvisory = {
      vulnerabilities: {
        example: {
          severity: 'critical',
          via: [
            ...highAdvisory.vulnerabilities.example.via,
            ...additionalAdvisory.vulnerabilities.example.via,
          ],
        },
      },
    };

    expect(newFindings(reportWithAdditionalAdvisory, highAdvisory, [])).toHaveLength(1);
  });

  test('rejects expired, malformed, or missing allowlist expiries', () => {
    expect(() => parseAllowlist(
      'GHSA-abcd-efgh-ijkl | example | Reviewed risk. expires: 2026-12-18',
      today
    )).toThrow(/expired/);
    expect(() => parseAllowlist(
      'GHSA-abcd-efgh-ijkl | example | Reviewed risk. expires: 2026-02-30',
      today
    )).toThrow(/valid expires/);
    expect(() => parseAllowlist(
      'GHSA-abcd-efgh-ijkl | example | Reviewed risk.',
      today
    )).toThrow(/valid expires/);
  });
});
