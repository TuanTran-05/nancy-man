import { describe, expect, it, vi } from 'vitest';

import { createPostgresAssertionNonceStore } from './postgresAssertionNonceStore.js';

describe('createPostgresAssertionNonceStore (unit)', () => {
  it('consume uses INSERT ... ON CONFLICT DO NOTHING RETURNING and maps rowCount', async () => {
    const query = vi.fn(async () => ({ rowCount: 1, rows: [{ nonce: 'n' }] }));
    const store = createPostgresAssertionNonceStore({ pool: { query } });
    const expiresAt = new Date('2026-12-09T10:01:00Z');
    expect(await store.consume('nonce_aaaaaaaaaaaaaaaa', expiresAt)).toBe(true);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/INSERT INTO ops_assertion_nonces/u);
    expect(sql).toMatch(/ON CONFLICT \(nonce\) DO NOTHING/u);
    expect(sql).toMatch(/RETURNING nonce/u);
    expect(params).toEqual(['nonce_aaaaaaaaaaaaaaaa', expiresAt]);
  });

  it('consume returns false when the nonce already exists', async () => {
    const store = createPostgresAssertionNonceStore({ pool: { query: async () => ({ rowCount: 0, rows: [] }) } });
    expect(await store.consume('nonce_aaaaaaaaaaaaaaaa', new Date())).toBe(false);
  });

  it('consume propagates database errors (caller maps to 503)', async () => {
    const store = createPostgresAssertionNonceStore({ pool: { query: async () => { throw new Error('down'); } } });
    await expect(store.consume('nonce_aaaaaaaaaaaaaaaa', new Date())).rejects.toThrow('down');
  });

  it('cleanup deletes expired rows and returns the count', async () => {
    const query = vi.fn(async () => ({ rowCount: 3, rows: [] }));
    const now = new Date('2026-12-09T10:00:00Z');
    const store = createPostgresAssertionNonceStore({ pool: { query }, now: () => now });
    expect(await store.cleanup()).toBe(3);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/DELETE FROM ops_assertion_nonces WHERE expires_at <= \$1/u);
    expect(params).toEqual([now]);
  });

  it('start() sweeps every 5 minutes, swallows errors, and stop() ends it', async () => {
    vi.useFakeTimers();
    try {
      const query = vi.fn(async () => { throw new Error('transient'); });
      const store = createPostgresAssertionNonceStore({ pool: { query } });
      store.start();
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(query).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(2);
      expect(query).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(query).toHaveBeenCalledTimes(2);
      store.stop();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
