import { describe, expect, it } from 'vitest';

import { readLogQuota } from './logQuota.js';

const DEFAULTS = {
  softBytes: 1_000_000_000,
  hardBytes: 1_500_000_000,
  spillBytes: 100_000_000,
  spoolBytes: 100_000_000,
  reserveBytes: 2_147_483_648,
  lowWarningDays: 30,
  lowWarningMinFreeBytes: 4_000_000_000,
  errorOnlyBelowFreeBytes: 2_500_000_000
};

describe('readLogQuota', () => {
  it('quotaDefaultsAndOperatorDownshift', () => {
    expect(readLogQuota({})).toEqual(DEFAULTS);
    expect(
      readLogQuota({
        OPS_LOG_SOFT_BYTES: '536870912',
        OPS_LOG_HARD_BYTES: '1073741824',
        OPS_LOG_SPILL_BYTES: '52428800',
        OPS_LOG_SPOOL_BYTES: '52428800'
      })
    ).toEqual({
      ...DEFAULTS,
      softBytes: 536_870_912,
      hardBytes: 1_073_741_824,
      spillBytes: 52_428_800,
      spoolBytes: 52_428_800
    });
  });

  it('keeps the writer spool cap independent from the receiver spill cap', () => {
    const quota = readLogQuota({ OPS_LOG_SPOOL_BYTES: '52428800' });
    expect(quota.spoolBytes).toBe(52_428_800);
    expect(quota.spillBytes).toBe(100_000_000);
    expect(readLogQuota({ OPS_LOG_SPILL_BYTES: '52428800' }).spoolBytes).toBe(100_000_000);
  });

  it('treats blank values as unset', () => {
    expect(readLogQuota({ OPS_LOG_SOFT_BYTES: '  ', OPS_LOG_SPOOL_BYTES: '' })).toEqual(DEFAULTS);
  });

  it('allows shortening only the low-severity retention, between 1 and 30 days', () => {
    expect(readLogQuota({ OPS_LOG_LOW_WARNING_DAYS: '7' }).lowWarningDays).toBe(7);
    for (const days of ['0', '31', '-1', '7.5', 'seven', '1e1'])
      expect(() => readLogQuota({ OPS_LOG_LOW_WARNING_DAYS: days }), days).toThrow(
        'INVALID_LOG_QUOTA'
      );
  });

  it.each(['0', '-5', '1.5', '1e6', 'abc', '0x10', '9007199254740993', '10 '.concat('0')])(
    'rejects a spool cap that is not a positive integer: %s',
    (value) => {
      expect(() => readLogQuota({ OPS_LOG_SPOOL_BYTES: value })).toThrow('INVALID_LOG_QUOTA');
    }
  );

  it('rejects every other byte setting that is not a positive integer', () => {
    for (const name of [
      'OPS_LOG_SOFT_BYTES',
      'OPS_LOG_HARD_BYTES',
      'OPS_LOG_SPILL_BYTES',
      'OPS_LOG_RESERVE_BYTES',
      'OPS_LOG_LOW_WARNING_MIN_FREE_BYTES',
      'OPS_LOG_ERROR_ONLY_BELOW_FREE_BYTES'
    ])
      expect(() => readLogQuota({ [name]: '0' }), name).toThrow('INVALID_LOG_QUOTA');
  });

  it('rejects a reserve below 2 GiB', () => {
    expect(() => readLogQuota({ OPS_LOG_RESERVE_BYTES: '2147483647' })).toThrow(
      'INVALID_LOG_QUOTA'
    );
    expect(readLogQuota({ OPS_LOG_RESERVE_BYTES: '2147483648' }).reserveBytes).toBe(2_147_483_648);
  });

  it('rejects soft >= hard', () => {
    expect(() =>
      readLogQuota({ OPS_LOG_SOFT_BYTES: '1500000000', OPS_LOG_HARD_BYTES: '1500000000' })
    ).toThrow('INVALID_LOG_QUOTA');
    expect(() => readLogQuota({ OPS_LOG_SOFT_BYTES: '2000000000' })).toThrow('INVALID_LOG_QUOTA');
  });

  it('requires reserveBytes < errorOnlyBelowFreeBytes < lowWarningMinFreeBytes', () => {
    expect(() => readLogQuota({ OPS_LOG_ERROR_ONLY_BELOW_FREE_BYTES: '2147483648' })).toThrow(
      'INVALID_LOG_QUOTA'
    );
    expect(() => readLogQuota({ OPS_LOG_ERROR_ONLY_BELOW_FREE_BYTES: '4000000000' })).toThrow(
      'INVALID_LOG_QUOTA'
    );
    expect(() => readLogQuota({ OPS_LOG_LOW_WARNING_MIN_FREE_BYTES: '2500000000' })).toThrow(
      'INVALID_LOG_QUOTA'
    );
    expect(
      readLogQuota({
        OPS_LOG_RESERVE_BYTES: '3000000000',
        OPS_LOG_ERROR_ONLY_BELOW_FREE_BYTES: '3500000000',
        OPS_LOG_LOW_WARNING_MIN_FREE_BYTES: '5000000000'
      })
    ).toMatchObject({ reserveBytes: 3_000_000_000 });
  });

  it('is a pure function of the supplied environment', () => {
    const frozen = Object.freeze({ OPS_LOG_SPOOL_BYTES: '52428800' });
    expect(readLogQuota(frozen)).toEqual(readLogQuota(frozen));
  });
});
