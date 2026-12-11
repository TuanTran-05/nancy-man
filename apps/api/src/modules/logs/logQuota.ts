/**
 * Byte budget of the log pipeline (OM-21). Retention of error/critical (30 days, U3) is not tuned
 * here: when the budget cannot hold it the pipeline reports degraded/dropped instead of shrinking it.
 */
export type LogQuota = {
  /** Soft cap of the indexed log store: above it low-severity records are shed first. */
  softBytes: number;
  /** Hard cap of the indexed log store: above it new records are recorded as gaps, not stored. */
  hardBytes: number;
  /** Receiver-only (OM-21b) overflow area for segments that could not be stored yet. */
  spillBytes: number;
  /** Writer-only (OM-22) on-disk spool cap; independent from `spillBytes`. */
  spoolBytes: number;
  /** Free bytes that must remain on the data volume (U8: the disk is not grown). */
  reserveBytes: number;
  /** Retention of notice/warning-level records, 1..30 days. error/critical always 30. */
  lowWarningDays: number;
  /** Below this much free space the low-level retention warning is raised. */
  lowWarningMinFreeBytes: number;
  /** Below this much free space only error/critical are admitted. */
  errorOnlyBelowFreeBytes: number;
};

type Environment = Readonly<Record<string, string | undefined>>;

const MIN_RESERVE_BYTES = 2_147_483_648; // 2 GiB

const DEFAULTS: LogQuota = {
  softBytes: 1_000_000_000,
  hardBytes: 1_500_000_000,
  spillBytes: 100_000_000,
  spoolBytes: 100_000_000,
  reserveBytes: MIN_RESERVE_BYTES,
  lowWarningDays: 30,
  lowWarningMinFreeBytes: 4_000_000_000,
  errorOnlyBelowFreeBytes: 2_500_000_000
};

function invalid(name: string, reason: string): never {
  throw new Error(`INVALID_LOG_QUOTA:${name} ${reason}`);
}

function positiveInteger(environment: Environment, name: string, fallback: number): number {
  const raw = environment[name]?.trim();
  if (!raw) return fallback;
  if (!/^[0-9]{1,16}$/u.test(raw)) return invalid(name, 'must be a positive integer');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0)
    return invalid(name, 'must be a positive integer');
  return value;
}

export function readLogQuota(environment: Environment): LogQuota {
  const quota: LogQuota = {
    softBytes: positiveInteger(environment, 'OPS_LOG_SOFT_BYTES', DEFAULTS.softBytes),
    hardBytes: positiveInteger(environment, 'OPS_LOG_HARD_BYTES', DEFAULTS.hardBytes),
    spillBytes: positiveInteger(environment, 'OPS_LOG_SPILL_BYTES', DEFAULTS.spillBytes),
    spoolBytes: positiveInteger(environment, 'OPS_LOG_SPOOL_BYTES', DEFAULTS.spoolBytes),
    reserveBytes: positiveInteger(environment, 'OPS_LOG_RESERVE_BYTES', DEFAULTS.reserveBytes),
    lowWarningDays: positiveInteger(
      environment,
      'OPS_LOG_LOW_WARNING_DAYS',
      DEFAULTS.lowWarningDays
    ),
    lowWarningMinFreeBytes: positiveInteger(
      environment,
      'OPS_LOG_LOW_WARNING_MIN_FREE_BYTES',
      DEFAULTS.lowWarningMinFreeBytes
    ),
    errorOnlyBelowFreeBytes: positiveInteger(
      environment,
      'OPS_LOG_ERROR_ONLY_BELOW_FREE_BYTES',
      DEFAULTS.errorOnlyBelowFreeBytes
    )
  };
  if (quota.lowWarningDays > 30) invalid('OPS_LOG_LOW_WARNING_DAYS', 'must be between 1 and 30');
  if (quota.reserveBytes < MIN_RESERVE_BYTES)
    invalid('OPS_LOG_RESERVE_BYTES', 'must be at least 2 GiB');
  if (quota.softBytes >= quota.hardBytes)
    invalid('OPS_LOG_SOFT_BYTES', 'must be smaller than OPS_LOG_HARD_BYTES');
  if (
    !(
      quota.reserveBytes < quota.errorOnlyBelowFreeBytes &&
      quota.errorOnlyBelowFreeBytes < quota.lowWarningMinFreeBytes
    )
  )
    invalid(
      'OPS_LOG_ERROR_ONLY_BELOW_FREE_BYTES',
      'must satisfy reserve < errorOnlyBelowFree < lowWarningMinFree'
    );
  return quota;
}
