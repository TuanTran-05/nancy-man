import { Query } from 'pg';

import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

type PoolClient = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
  release: (destroy?: boolean) => void;
};

type Pool = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
  connect: () => Promise<PoolClient>;
};

export type TransactionalQueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
  /** Available on the production pool adapter for exports that must stop DB work at a request deadline. */
  queryWithSignal?: <T>(
    sql: string,
    parameters: readonly unknown[],
    options: { signal: AbortSignal; timeoutMs: number }
  ) => Promise<{ rows: T[] }>;
  transaction: <T>(
    operation: (database: { query: TransactionalQueryDatabase['query'] }) => Promise<T>
  ) => Promise<T>;
};

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Database query aborted');
}

async function connectWithSignal(pool: Pool, signal: AbortSignal): Promise<PoolClient> {
  if (signal.aborted) throw abortReason(signal);
  let removeAbortListener: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener('abort', onAbort);
  });
  const connecting = pool.connect().then((client) => {
    if (signal.aborted) {
      client.release(true);
      throw abortReason(signal);
    }
    return client;
  });
  try {
    return await Promise.race([connecting, aborted]);
  } finally {
    removeAbortListener();
  }
}

function queryWithSignal<T>(
  client: PoolClient,
  sql: string,
  parameters: readonly unknown[],
  signal: AbortSignal,
  onAbort: () => void
): Promise<{ rows: T[] }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (operation: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      operation();
    };
    const abort = () => {
      onAbort();
      finish(() => reject(abortReason(signal)));
    };
    const query = new Query<Record<string, unknown>>(
      { text: sql, values: [...parameters] },
      (error, result) => {
        if (error) finish(() => reject(error));
        else finish(() => resolve({ rows: result.rows as T[] }));
      }
    );
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    try {
      (client as unknown as { query(submittable: Query<Record<string, unknown>>): unknown }).query(query);
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

export function createPoolDatabase(pool: Pool): TransactionalQueryDatabase {
  return {
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
      const result = await pool.query<T>(sql, parameters);
      return { rows: result.rows };
    },
    queryWithSignal: async <T>(sql: string, parameters: readonly unknown[], options: { signal: AbortSignal; timeoutMs: number }) => {
      const { signal } = options;
      if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1) {
        throw new Error('Invalid database query deadline');
      }
      const timeoutMs = Math.min(60_000, Math.floor(options.timeoutMs));
      const client = await connectWithSignal(pool, signal);
      let destroyClient = false;
      let transactionStarted = false;
      try {
        await queryWithSignal<unknown>(client, 'BEGIN', [], signal, () => { destroyClient = true; });
        transactionStarted = true;
        await queryWithSignal<unknown>(
          client,
          "SELECT set_config('statement_timeout', $1, true)",
          [`${timeoutMs}ms`],
          signal,
          () => { destroyClient = true; }
        );
        const result = await queryWithSignal<T>(client, sql, parameters, signal, () => { destroyClient = true; });
        await queryWithSignal<unknown>(client, 'COMMIT', [], signal, () => { destroyClient = true; });
        transactionStarted = false;
        return result;
      } catch (error) {
        if (signal.aborted) destroyClient = true;
        if (transactionStarted && !destroyClient) {
          await client.query('ROLLBACK').catch((rollbackError) => {
            destroyClient = true;
            captureOpsException(rollbackError, {
              code: 'UNHANDLED_PROMISE_REJECTION',
              source: 'process',
              status: 500
            });
          });
        }
        throw error;
      } finally {
        client.release(destroyClient);
      }
    },
    transaction: async <T>(
      operation: (database: { query: TransactionalQueryDatabase['query'] }) => Promise<T>
    ) => {
      const client = await pool.connect();
      const database = {
        query: async <R>(sql: string, parameters: readonly unknown[] = []) => {
          const result = await client.query<R>(sql, parameters);
          return { rows: result.rows };
        }
      };
      try {
        await client.query('BEGIN');
        const result = await operation(database);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        captureOpsException(error, {
          code: 'UNHANDLED_OPS_EXCEPTION',
          source: 'process',
          status: 500
        });
        await client.query('ROLLBACK').catch((error) => {
          captureOpsException(error, {
            code: 'UNHANDLED_PROMISE_REJECTION',
            source: 'process',
            status: 500
          });
          return undefined;
        });
        throw error;
      } finally {
        client.release();
      }
    }
  };
}
