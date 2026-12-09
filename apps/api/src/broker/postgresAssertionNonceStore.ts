// Replay protection for Platform assertions (OM-12c). Table: ops_assertion_nonces (migration 0026).
export type NonceQueryable = {
  query(sql: string, parameters?: unknown[]): Promise<{ rowCount: number | null; rows: unknown[] }>;
};

export const NONCE_CLEANUP_INTERVAL_MS = 5 * 60_000;

export type PostgresAssertionNonceStore = {
  /** true when the nonce was recorded now; false when it was already used (replay). Rejects on DB error. */
  consume(nonce: string, expiresAt: Date): Promise<boolean>;
  cleanup(): Promise<number>;
  start(): void;
  stop(): void;
};

export function createPostgresAssertionNonceStore(input: {
  pool: NonceQueryable;
  now?: () => Date;
  cleanupIntervalMs?: number;
}): PostgresAssertionNonceStore {
  const now = input.now ?? (() => new Date());
  const intervalMs = input.cleanupIntervalMs ?? NONCE_CLEANUP_INTERVAL_MS;
  let timer: NodeJS.Timeout | undefined;

  async function cleanup(): Promise<number> {
    const result = await input.pool.query(
      'DELETE FROM ops_assertion_nonces WHERE expires_at <= $1',
      [now()]
    );
    return result.rowCount ?? 0;
  }

  return {
    async consume(nonce, expiresAt) {
      const result = await input.pool.query(
        `INSERT INTO ops_assertion_nonces (nonce, expires_at) VALUES ($1, $2)
         ON CONFLICT (nonce) DO NOTHING RETURNING nonce`,
        [nonce, expiresAt]
      );
      return (result.rowCount ?? 0) === 1;
    },
    cleanup,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        // A failed sweep only delays cleanup; replay protection does not depend on it.
        void cleanup().catch(() => undefined);
      }, intervalMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    }
  };
}
