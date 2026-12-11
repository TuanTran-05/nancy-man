import { describe, expect, it, vi } from 'vitest';

import { createAbortablePoolQuery } from './abortablePoolQuery.js';

describe('createAbortablePoolQuery', () => {
  it('releases a checked-out connection with an error when its query is aborted', async () => {
    let rejectQuery: ((error: Error) => void) | undefined;
    const client = {
      query: vi.fn(async () => new Promise<never>((_resolve, reject) => (rejectQuery = reject))),
      release: vi.fn((error?: Error) => {
        if (error) rejectQuery?.(error);
      })
    };
    const query = createAbortablePoolQuery({ connect: async () => client });
    const controller = new AbortController();
    const pending = query('SELECT pg_sleep(60)', [], controller.signal);
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.release).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
  });

  it('releases a client that arrives after the caller aborts while waiting for the pool', async () => {
    let resolveClient: ((client: { query: typeof vi.fn; release: typeof vi.fn }) => void) | undefined;
    const client = { query: vi.fn(), release: vi.fn() };
    const query = createAbortablePoolQuery({
      connect: () => new Promise((resolve) => (resolveClient = resolve))
    });
    const controller = new AbortController();
    const pending = query('SELECT 1', [], controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    resolveClient?.(client);
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.release).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
  });
});
