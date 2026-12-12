import { describe, expect, it } from 'vitest';

import { createPostgresReservationStore } from './postgresReservationStore.js';

describe('Postgres config apply reservations', () => {
  it('does not share an unclaimed reservation and reuses one after its run reference is durable', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const active = new Map<string, { id: string; subjectRef: string | null }>();
    const tx = {
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        if (sql.includes('SELECT id FROM ops_privileged_reservations')) {
          return { rows: [...active.values()].filter((row) => row.subjectRef !== null).map(({ id }) => ({ id })) as T[] };
        }
        if (sql.includes('INSERT INTO ops_privileged_reservations')) {
          const id = String(parameters[0]);
          active.set(id, { id, subjectRef: null });
          return { rows: [{ id }] as T[] };
        }
        return { rows: [] as T[] };
      }
    };
    const store = createPostgresReservationStore({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        if (sql.includes('SET subject_ref = $2')) {
          const row = active.get(String(parameters[0]));
          if (row) row.subjectRef = String(parameters[1]);
        }
        if (sql.includes('SET finished_at = now()')) {
          const id = String(parameters[0]);
          active.delete(id);
          return { rows: [{ id }] as T[] };
        }
        return { rows: [] as T[] };
      },
      transaction: async <T>(operation: (database: typeof tx) => Promise<T>) => operation(tx)
    });
    const owner = 'platform:config-apply:33333333-3333-4333-8333-333333333333';

    const first = await store.insert('config_apply', owner);
    const concurrent = await store.insert('config_apply', owner);
    await store.setSubjectRef(first.id, 'run-stable');
    expect(await store.finish(concurrent.id, 'dispatch_failed')).toBe(true);
    const retry = await store.insert('config_apply', owner);

    expect(first).toMatchObject({ created: true });
    expect(concurrent).toMatchObject({ created: true });
    expect(concurrent.id).not.toBe(first.id);
    expect(retry).toEqual({ id: first.id, created: false });
    expect(calls.filter((call) => call.sql.includes('pg_advisory_xact_lock'))).toHaveLength(3);
    expect(calls.filter((call) => call.sql.includes('INSERT INTO ops_privileged_reservations'))).toHaveLength(2);
    expect(calls.filter((call) => call.sql.includes('UPDATE ops_privileged_reservations SET heartbeat_at'))).toHaveLength(1);
    expect(calls.every((call) => call.parameters.includes(owner) || !call.sql.includes('pg_advisory_xact_lock'))).toBe(true);
  });

  it('fails closed if config apply reservation cannot be transactionally serialized', async () => {
    const store = createPostgresReservationStore({ query: async () => ({ rows: [] }) });
    await expect(store.insert('config_apply', 'platform:config-apply:change'))
      .rejects.toThrow('CONFIG_APPLY_RESERVATION_TRANSACTION_REQUIRED');
  });
});
