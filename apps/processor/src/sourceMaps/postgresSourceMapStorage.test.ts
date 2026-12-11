import { describe, expect, it } from 'vitest';

import { PostgresSourceMapStorage } from './postgresSourceMapStorage.js';

describe('PostgresSourceMapStorage', () => {
  it('resolves a map by service, release and generated filename before reading its private object', async () => {
    const queries: Array<{ sql: string; parameters?: readonly unknown[] | undefined }> = [];
    const storage = new PostgresSourceMapStorage(
      {
        queryWithSignal: async <T>(sql: string, parameters: readonly unknown[]) => {
          queries.push({ sql, parameters });
          return {
            rows: [
              {
                objectKey:
                  'source-maps/edutrack-web/0123456789abcdef0123456789abcdef01234567/map.map',
                sha256: 'a'.repeat(64)
              }
            ] as T[]
          };
        }
      },
      {
        get: async (objectKey) => (objectKey.includes('edutrack-web') ? '{"version":3}' : null)
      }
    );

    await expect(
      storage.find(
        {
          serviceName: 'edutrack-web',
          release: '0123456789abcdef0123456789abcdef01234567',
          generatedFile: 'app-abc123.js'
        },
        new AbortController().signal
      )
    ).resolves.toEqual({ content: '{"version":3}', sha256: 'a'.repeat(64) });
    expect(queries[0]).toMatchObject({
      sql: expect.stringContaining('JOIN releases'),
      parameters: ['edutrack-web', '0123456789abcdef0123456789abcdef01234567', 'app-abc123.js']
    });
  });

  it('returns unavailable when the object metadata exists but its private file does not', async () => {
    const storage = new PostgresSourceMapStorage(
      {
        queryWithSignal: async <T>() => ({
          rows: [{ objectKey: 'missing.map', sha256: 'a'.repeat(64) }] as T[]
        })
      },
      { get: async () => null }
    );

    await expect(
      storage.find(
        { serviceName: 'edutrack-web', release: 'release', generatedFile: 'app.js' },
        new AbortController().signal
      )
    ).resolves.toBeNull();
  });

  it('passes one abort signal and byte cap through metadata and private object reads', async () => {
    const controller = new AbortController();
    const queryCalls: Array<{ sql: string; parameters: readonly unknown[]; signal: AbortSignal }> = [];
    const objectCalls: Array<{ key: string; options: { maxBytes: number; signal: AbortSignal } }> = [];
    const storage = new PostgresSourceMapStorage(
      {
        queryWithSignal: async <T>(sql: string, parameters: readonly unknown[], signal: AbortSignal) => {
          queryCalls.push({ sql, parameters, signal });
          return {
            rows: [
              {
                objectKey: 'source-maps/edutrack-web/map.map',
                sha256: 'a'.repeat(64)
              }
            ] as T[]
          };
        }
      },
      {
        get: async (key, options) => {
          objectCalls.push({ key, options });
          return '{"version":3}';
        }
      }
    );

    await storage.find(
      { serviceName: 'edutrack-web', release: 'release', generatedFile: 'app.js' },
      controller.signal
    );

    expect(queryCalls[0]?.signal).toBe(controller.signal);
    expect(objectCalls[0]).toMatchObject({
      key: 'source-maps/edutrack-web/map.map',
      options: { maxBytes: 10 * 1024 * 1024, signal: controller.signal }
    });
  });
});
