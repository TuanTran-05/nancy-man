import { describe, expect, it } from 'vitest';

import { PostgresAlertOutbox } from './postgresAlertOutbox.js';

describe('PostgresAlertOutbox', () => {
  it('persists one deduplicated delivery per matching rule without sending a provider request', async () => {
    const inserts: readonly unknown[][] = [];
    const transactionalQueries: string[] = [];
    let transactions = 0;
    const query = async <T>(sql: string, parameters: readonly unknown[] = []) => {
      transactionalQueries.push(sql);
      if (sql.includes('FROM alert_rules')) {
        return {
          rows: [
            {
              id: 'rule-zalo',
              minimumSeverity: 'critical',
              source: null,
              errorCode: null,
              channel: 'zalo',
              recipientReference: 'fixture-zalo-recipient'
            },
            {
              id: 'rule-email',
              minimumSeverity: 'high',
              source: 'database',
              errorCode: null,
              channel: 'email',
              recipientReference: 'oncall@example.invalid'
            }
          ] as T[]
        };
      }
      if (sql.includes('INSERT INTO alert_deliveries')) {
        (inserts as unknown[][]).push([...parameters]);
        return { rows: [] as T[] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    };
    const database = {
      query,
      transaction: async <T>(operation: (tx: { query: typeof query }) => Promise<T>) => {
        transactions += 1;
        const startingInsertCount = inserts.length;
        try {
          return await operation({ query });
        } catch (error) {
          (inserts as unknown[][]).splice(startingInsertCount);
          throw error;
        }
      }
    };
    const outbox = new PostgresAlertOutbox(database);

    await outbox.enqueue({
      issue: {
        id: 'ISS_01K3ZABCDEF0123456789ABCDE',
        severity: 'critical',
        status: 'new',
        source: 'database',
        errorCode: 'DB_UNAVAILABLE',
        firstSeenAt: new Date('2026-08-22T08:00:00.000Z'),
        lastSeenAt: new Date('2026-08-22T08:00:00.000Z'),
        occurrenceCount: 1
      },
      event: 'created',
      transitionId: 'activity-1',
      occurredAt: new Date('2026-08-22T08:00:00.000Z')
    });

    expect(transactions).toBe(1);
    expect(inserts).toHaveLength(2);
    expect(transactionalQueries).toHaveLength(3);
    expect(inserts.map((parameters) => parameters.at(-1))).toEqual([
      'activity-1:ISS_01K3ZABCDEF0123456789ABCDE:new:rule-zalo:fixture-zalo-recipient',
      'activity-1:ISS_01K3ZABCDEF0123456789ABCDE:new:rule-email:oncall@example.invalid'
    ]);
  });
});
