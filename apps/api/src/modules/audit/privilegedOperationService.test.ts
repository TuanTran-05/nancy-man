import { describe, expect, it, vi } from 'vitest';

import {
  createPrivilegedOperationService,
  sixMonthsUtcBefore
} from './privilegedOperationService.js';

const operationInput = {
  operationId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
  actor: { kind: 'platform_staff' as const, authUid: 'staff_42', sessionRef: 'a'.repeat(64) },
  actorDisplay: 'Admin Forty Two',
  action: 'variables_apply' as const,
  safeTarget: 'application:billing',
  subjectDigest: 'b'.repeat(64),
  requestId: 'REQ_01K3'
};

describe('privileged operation ledger', () => {
  it('writes the operation, chained admission audit, and notification outbox in one transaction', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const database = {
      query: async <T>() => ({ rows: [] as T[] }),
      transaction: async <T>(
        operation: (tx: {
          query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) =>
        operation({
          query: async <R>(sql: string, parameters: readonly unknown[] = []) => {
            calls.push({ sql, parameters });
            return { rows: [] as R[] };
          }
        })
    };
    const service = createPrivilegedOperationService({
      database,
      now: () => new Date('2026-12-12T03:00:00.000Z')
    });

    await expect(service.admitPrivilegedOperation(operationInput)).resolves.toEqual({
      operationId: operationInput.operationId,
      admittedAt: '2026-12-12T03:00:00.000Z'
    });

    expect(calls.map(({ sql }) => sql)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('INSERT INTO ops_privileged_operations'),
        expect.stringContaining('INSERT INTO ops_privileged_audit_entries'),
        expect.stringContaining('INSERT INTO ops_privileged_outbox')
      ])
    );
    expect(calls.map(({ sql }) => sql).join('\n')).toContain('pg_advisory_xact_lock');
    expect(JSON.stringify(calls)).not.toContain('grantId');
    expect(JSON.stringify(calls)).not.toContain('sql bytes');
  });

  it('fails closed when notification outbox insertion fails', async () => {
    let rolledBack = false;
    const database = {
      query: async <T>() => ({ rows: [] as T[] }),
      transaction: async <T>(
        operation: (tx: {
          query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) => {
        try {
          return await operation({
            query: async <R>(sql: string) => {
              if (sql.includes('INSERT INTO ops_privileged_outbox'))
                throw new Error('OUTBOX_UNAVAILABLE');
              return { rows: [] as R[] };
            }
          });
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      }
    };
    const sideEffect = vi.fn();
    const service = createPrivilegedOperationService({ database });

    await expect(
      service.admitPrivilegedOperation(operationInput).then(() => sideEffect())
    ).rejects.toThrow('OUTBOX_UNAVAILABLE');
    expect(rolledBack).toBe(true);
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('uses six calendar months in UTC and clamps month-end dates', () => {
    expect(sixMonthsUtcBefore(new Date('2026-12-31T23:59:00.000Z')).toISOString()).toBe(
      '2026-06-30T23:59:00.000Z'
    );
  });
});
