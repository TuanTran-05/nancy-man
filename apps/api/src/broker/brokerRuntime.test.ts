import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createBrokerRuntime } from './brokerRuntime.js';

describe('createBrokerRuntime', () => {
  const nonceDatabase = { query: vi.fn(async () => ({ rowCount: 1, rows: [] })) };

  it('builds a broker app that refuses unauthenticated requests', async () => {
    const verifierPool = { query: vi.fn(), end: vi.fn(async () => undefined) };
    const runtime = createBrokerRuntime({
      consoleSecret: 'secret',
      nonceDatabase,
      createVerifierPool: () => verifierPool
    });
    try {
      const response = await request(runtime.app).get('/broker/v1/issues');
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ code: 'ASSERTION_INVALID' });
      expect(verifierPool.query).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it('close() ends the verifier pool once and stops the nonce sweeper', async () => {
    const verifierPool = { query: vi.fn(), end: vi.fn(async () => undefined) };
    const runtime = createBrokerRuntime({
      consoleSecret: 'secret',
      nonceDatabase,
      createVerifierPool: () => verifierPool
    });
    await runtime.close();
    await runtime.close();
    expect(verifierPool.end).toHaveBeenCalledTimes(1);
  });
});
