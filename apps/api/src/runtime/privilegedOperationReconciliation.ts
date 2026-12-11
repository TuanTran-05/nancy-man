import type { PrivilegedOperationService } from '../modules/audit/privilegedOperationService.js';

type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

const CONFIG_SUCCEEDED = new Set(['COMPLETED']);
const CONFIG_FAILED = new Set(['INVALID', 'ROLLED_BACK', 'ROLLBACK_FAILED', 'CANCELLED', 'EXPIRED']);
const CONFIG_PENDING = new Set([
  'DRAFT',
  'VALIDATING',
  'READY',
  'SAVED',
  'APPLYING',
  'SNAPSHOTTED',
  'WRITTEN',
  'ACTION_RUNNING',
  'HEALTH_CHECKING',
  'ROLLING_BACK'
]);
const SQL_SUCCEEDED = new Set(['succeeded']);
const SQL_FAILED = new Set(['failed', 'cancelled', 'drifted', 'rolled_back']);
const SQL_PENDING = new Set(['previewed', 'running']);

function outcomeFor(
  value: string | undefined,
  mapping: { succeeded: ReadonlySet<string>; failed: ReadonlySet<string>; pending: ReadonlySet<string> }
): 'succeeded' | 'failed' | 'pending' | 'unknown' {
  if (value === undefined) return 'unknown';
  if (mapping.succeeded.has(value)) return 'succeeded';
  if (mapping.failed.has(value)) return 'failed';
  if (mapping.pending.has(value)) return 'pending';
  return 'unknown';
}

export function createPrivilegedOperationReconciliationRuntime(input: {
  database: QueryDatabase;
  operations: Pick<PrivilegedOperationService, 'reconcilePrivilegedOperations'>;
  now?: () => Date;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}) {
  const intervalMs = input.intervalMs ?? 5_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 60_000) {
    throw new Error('PRIVILEGED_RECONCILIATION_INTERVAL_INVALID');
  }
  const now = input.now ?? (() => new Date());
  let timer: ReturnType<typeof setInterval> | undefined;
  let activeTick: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let stopped = false;

  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (activeTick) return activeTick;
    activeTick = (async () => {
      try {
        await input.operations.reconcilePrivilegedOperations({
          limit: 50,
          now: now(),
          lookupRun: async (id) => {
            const { rows } = await input.database.query<{ state: string }>(
              `SELECT state FROM ops_config_runs WHERE run_id = $1
               ORDER BY occurred_at DESC, sequence_number DESC LIMIT 1`,
              [id]
            );
            return outcomeFor(rows[0]?.state, {
              succeeded: CONFIG_SUCCEEDED,
              failed: CONFIG_FAILED,
              pending: CONFIG_PENDING
            });
          },
          lookupExecution: async (id) => {
            const { rows } = await input.database.query<{ status: string }>(
              'SELECT status FROM sql_executions WHERE id = $1',
              [id]
            );
            return outcomeFor(rows[0]?.status, {
              succeeded: SQL_SUCCEEDED,
              failed: SQL_FAILED,
              pending: SQL_PENDING
            });
          }
        });
      } catch (error) {
        input.onError?.(error);
      }
    })().finally(() => {
      activeTick = undefined;
    });
    return activeTick;
  };

  return {
    async start(): Promise<void> {
      if (timer) return;
      if (starting) return starting;
      stopped = false;
      starting = (async () => {
        await tick();
        if (stopped) return;
        timer = setInterval(() => void tick(), intervalMs);
        timer.unref?.();
      })().finally(() => {
        starting = undefined;
      });
      return starting;
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await starting;
      await activeTick;
    },
    tick
  };
}
