import { describe, expect, it, vi } from 'vitest';

import { createPrivilegedOperationReconciliationRuntime } from './privilegedOperationReconciliation.js';

describe('privileged-operation runtime reconciliation', () => {
  it('looks up durable run and execution states before scheduling later ticks', async () => {
    const database = {
      query: vi.fn(async <T>(sql: string, parameters: readonly unknown[] = []) => {
        const id = parameters[0];
        if (sql.includes('FROM ops_config_runs')) {
          const states: Record<string, string> = {
            config_done: 'COMPLETED',
            config_rollback: 'ROLLED_BACK',
            config_running: 'ACTION_RUNNING'
          };
          const state = states[String(id)];
          return { rows: (state ? [{ state }] : []) as T[] };
        }
        const statuses: Record<string, string> = {
          execution_done: 'succeeded',
          execution_cancelled: 'cancelled',
          execution_running: 'running'
        };
        const status = statuses[String(id)];
        return { rows: (status ? [{ status }] : []) as T[] };
      })
    };
    const observed: Array<[string, string]> = [];
    const operations = {
      reconcilePrivilegedOperations: vi.fn(async (input: {
        limit: number;
        now: Date;
        lookupRun: (id: string) => Promise<'succeeded' | 'failed' | 'pending' | 'unknown'>;
        lookupExecution: (id: string) => Promise<'succeeded' | 'failed' | 'pending' | 'unknown'>;
      }) => {
        expect(input.limit).toBe(50);
        observed.push(['config_done', await input.lookupRun('config_done')]);
        observed.push(['config_rollback', await input.lookupRun('config_rollback')]);
        observed.push(['config_running', await input.lookupRun('config_running')]);
        observed.push(['config_missing', await input.lookupRun('config_missing')]);
        observed.push(['execution_done', await input.lookupExecution('execution_done')]);
        observed.push(['execution_cancelled', await input.lookupExecution('execution_cancelled')]);
        observed.push(['execution_running', await input.lookupExecution('execution_running')]);
        observed.push(['execution_missing', await input.lookupExecution('execution_missing')]);
        return { resolved: 0, unknown: 0 };
      })
    };
    const runtime = createPrivilegedOperationReconciliationRuntime({
      database,
      operations,
      intervalMs: 60_000
    });

    await runtime.start();
    await runtime.stop();

    expect(operations.reconcilePrivilegedOperations).toHaveBeenCalledTimes(1);
    expect(observed).toEqual([
      ['config_done', 'succeeded'],
      ['config_rollback', 'failed'],
      ['config_running', 'pending'],
      ['config_missing', 'unknown'],
      ['execution_done', 'succeeded'],
      ['execution_cancelled', 'failed'],
      ['execution_running', 'pending'],
      ['execution_missing', 'unknown']
    ]);
    expect(database.query).toHaveBeenCalledTimes(8);
  });
});
