import { describe, expect, it } from 'vitest';

import { PostgresAlertOutbox } from './postgresAlertOutbox.js';

describe('PostgresAlertOutbox', () => {
  it('persists recipient-free transitions for matching Zalo rules without sending a provider request', async () => {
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
              channel: 'zalo'
            },
            {
              id: 'rule-zalo-secondary',
              minimumSeverity: 'high',
              source: 'database',
              errorCode: null,
              channel: 'zalo'
            },
            {
              id: 'rule-email',
              minimumSeverity: 'high',
              source: 'database',
              errorCode: null,
              channel: 'email'
            }
          ] as T[]
        };
      }
      if (sql.includes('INSERT INTO alert_dispatch_transitions')) {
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

    const rules = await outbox.listRules();
    await outbox.enqueue({
      rules,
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
    expect(inserts).toHaveLength(1);
    expect(transactionalQueries).toHaveLength(2);
    expect(transactionalQueries[0]).not.toContain('destination_reference');
    expect(inserts[0]?.at(-1)).toMatch(/^[a-f0-9]{64}$/u);
    const metadata = JSON.parse(String(inserts[0]?.at(-2))) as Record<string, unknown>;
    expect(metadata).toHaveProperty('alert');
    expect(metadata).toEqual(
      expect.objectContaining({
        matchedRuleIds: ['rule-zalo', 'rule-zalo-secondary']
      })
    );
    expect(metadata).not.toHaveProperty('recipientReference');
    expect(JSON.stringify(inserts)).not.toContain('fixture-zalo-recipient');
    expect(JSON.stringify(inserts)).not.toContain('oncall@example.invalid');
  });
});
