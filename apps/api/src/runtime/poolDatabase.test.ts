import { describe, expect, it } from 'vitest';

import { createPoolDatabase } from './poolDatabase.js';

function createPool() {
  const calls: string[] = [];
  const client = {
    query: async <T>(sql: string) => {
      calls.push(sql);
      return { rows: [{ value: 'transaction-result' }] as T[] };
    },
    release: () => calls.push('release')
  };
  return {
    calls,
    pool: {
      query: async <T>(sql: string) => {
        calls.push(`pool:${sql}`);
        return { rows: [] as T[] };
      },
      connect: async () => client
    }
  };
}

describe('createPoolDatabase', () => {
  it('runs every ingest write on one checked-out client and releases it after commit', async () => {
    const { pool, calls } = createPool();
    const database = createPoolDatabase(pool);

    await expect(
      database.transaction(async (transaction) => {
        const result = await transaction.query<{ value: string }>('INSERT INTO ingest_envelopes');
        return result.rows[0]?.value;
      })
    ).resolves.toBe('transaction-result');
    expect(calls).toEqual(['BEGIN', 'INSERT INTO ingest_envelopes', 'COMMIT', 'release']);
  });

  it('rolls back and releases the checked-out client when an ingest write fails', async () => {
    const { pool, calls } = createPool();
    const database = createPoolDatabase(pool);

    await expect(
      database.transaction(async () => {
        throw new Error('write failed');
      })
    ).rejects.toThrow('write failed');
    expect(calls).toEqual(['BEGIN', 'ROLLBACK', 'release']);
  });

  it('sets a server statement timeout and destroys the checked-out client when an export is aborted', async () => {
    const calls: string[] = [];
    const valuesByStatement: Array<unknown[] | undefined> = [];
    const controller = new AbortController();
    const client = {
      query(statement: unknown) {
        const query = statement as {
          text: string;
          values?: unknown[];
          callback?: (error: Error | undefined, result: { rows: unknown[] }) => void;
        };
        calls.push(query.text);
        valuesByStatement.push(query.values);
        if (query.text === 'SELECT 1') controller.abort(new Error('deadline reached'));
        else query.callback?.(undefined, { rows: [] });
        return query;
      },
      release(destroy?: boolean) { calls.push(`release:${Boolean(destroy)}`); }
    };
    const pool = { query: async () => ({ rows: [] }), connect: async () => client };
    const database = createPoolDatabase(pool as never);

    await expect(database.queryWithSignal?.('SELECT 1', [], { signal: controller.signal, timeoutMs: 900 })).rejects.toThrow('deadline reached');

    expect(calls).toEqual([
      'BEGIN',
      "SELECT set_config('statement_timeout', $1, true)",
      'SELECT 1',
      'release:true'
    ]);
    expect(valuesByStatement[1]).toEqual(['900ms']);
  });
});
