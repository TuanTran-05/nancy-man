type Environment = Readonly<Record<string, string | undefined>>;

const defaultPollIntervalMs = 250;
const defaultMaxAttempts = 10;

export function readProcessorPollInterval(environment: Environment): number {
  const configured = environment.OPS_PROCESSOR_POLL_MS;
  if (configured === undefined) return defaultPollIntervalMs;
  if (!/^[0-9]{1,4}$/.test(configured)) {
    throw new Error('OPS_PROCESSOR_POLL_MS must be a whole-number poll interval');
  }
  const pollIntervalMs = Number(configured);
  if (pollIntervalMs < 50 || pollIntervalMs > 5_000) {
    throw new Error('OPS_PROCESSOR_POLL_MS must be between 50 and 5000 milliseconds');
  }
  return pollIntervalMs;
}

export function readProcessorMaxAttempts(environment: Environment): number {
  const configured = environment.OPS_PROCESSOR_MAX_ATTEMPTS;
  if (configured === undefined) return defaultMaxAttempts;
  if (!/^[0-9]{1,3}$/.test(configured)) {
    throw new Error('OPS_PROCESSOR_MAX_ATTEMPTS must be a whole-number retry limit');
  }
  const maxAttempts = Number(configured);
  if (maxAttempts < 1 || maxAttempts > 100) {
    throw new Error('OPS_PROCESSOR_MAX_ATTEMPTS must be between 1 and 100 attempts');
  }
  return maxAttempts;
}

/** OPS_LOG_PROMOTE_ISSUES: default false = log->issue promotion off (legacy behaviour; index/receipts unaffected). */
export function readLogPromotionEnabled(environment: Environment): boolean {
  const configured = environment.OPS_LOG_PROMOTE_ISSUES;
  if (configured === undefined || configured === 'false') return false;
  if (configured === 'true') return true;
  throw new Error('OPS_LOG_PROMOTE_ISSUES must be true or false');
}

/** OPS_RELEASE_SYMBOLICATION: default false = processor keeps filtered generated stacks (flag release_metadata gates the private-store reader). */
export function readReleaseSymbolicationEnabled(environment: Environment): boolean {
  const configured = environment.OPS_RELEASE_SYMBOLICATION;
  if (configured === undefined || configured === 'false') return false;
  if (configured === 'true') return true;
  throw new Error('OPS_RELEASE_SYMBOLICATION must be true or false');
}
