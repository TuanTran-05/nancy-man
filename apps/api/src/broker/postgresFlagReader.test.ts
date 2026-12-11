import { describe, expect, it, vi } from 'vitest';

import { createPostgresFlagReader } from './postgresFlagReader.js';

describe('createPostgresFlagReader', () => {
  it('maps rows to booleans and treats anything but true as off', async () => {
    const query = vi.fn(async () => ({
      rows: [
        { key: 'console_read', enabled: true },
        { key: 'workflow_write', enabled: false },
        { key: 'alert_sender_pg', enabled: true }
      ]
    }));
    const reader = createPostgresFlagReader({ query: query as never });
    expect(await reader.read()).toEqual({
      console_read: true,
      workflow_write: false,
      alert_sender_pg: true
    });
    expect(query).toHaveBeenCalledWith('SELECT key, enabled FROM ops_feature_flags');
  });

  it('propagates a database failure (the route answers 503, never "enabled")', async () => {
    const reader = createPostgresFlagReader({
      query: (async () => {
        throw new Error('down');
      }) as never
    });
    await expect(reader.read()).rejects.toThrow('down');
  });
});
