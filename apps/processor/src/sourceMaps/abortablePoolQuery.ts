type AbortablePoolClient = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
  release: (error?: Error | boolean) => void;
};

type AbortablePool = { connect: () => Promise<AbortablePoolClient> };

function abortError(): Error {
  const error = new Error('Source map database operation was aborted');
  error.name = 'AbortError';
  return error;
}

/** A cancelled source-map query destroys its checked-out client so PostgreSQL stops the statement. */
export function createAbortablePoolQuery(pool: AbortablePool) {
  return async <T>(
    sql: string,
    parameters: readonly unknown[],
    signal: AbortSignal
  ): Promise<{ rows: T[] }> => {
    if (signal.aborted) throw abortError();

    let client: AbortablePoolClient | undefined;
    let released = false;
    const release = (error?: Error) => {
      if (!client || released) return;
      released = true;
      client.release(error);
    };

    let rejectAbort!: (error: Error) => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onAbort = () => {
      const error = abortError();
      release(error);
      rejectAbort(error);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const connected = pool.connect().then((acquired) => {
      client = acquired;
      if (signal.aborted) {
        release(abortError());
        throw abortError();
      }
      return acquired;
    });

    try {
      const acquired = await Promise.race([connected, aborted]);
      const result = await Promise.race([acquired.query<T>(sql, [...parameters]), aborted]);
      return { rows: result.rows };
    } finally {
      signal.removeEventListener('abort', onAbort);
      release();
    }
  };
}
