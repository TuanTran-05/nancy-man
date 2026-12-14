import express from 'express';
import { describe, expect, it, vi } from 'vitest';

import { createIngestRouter } from './ingestRoutes.js';

async function withServer(
  handler: (baseUrl: string) => Promise<void>,
  options: Parameters<typeof createIngestRouter>[0]
): Promise<void> {
  const app = express();
  app.use('/api/v1/ingest', createIngestRouter(options));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP test server');
  }

  try {
    await handler(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

describe('ingest routes', () => {
  it('forwards an allowed browser request and only reflects configured CORS origins', async () => {
    const seen: unknown[] = [];
    await withServer(
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/v1/ingest/browser`, {
          method: 'POST',
          headers: {
            Origin: 'https://thienuy.edu.vn',
            'Content-Type': 'application/json',
            'X-Ops-Project-Key': 'public-browser-key',
            'X-Ops-Telemetry-Context': 'signed-context-token'
          },
          body: JSON.stringify({ schemaVersion: 1 })
        });

        expect(response.status).toBe(202);
        expect(response.headers.get('access-control-allow-origin')).toBe('https://thienuy.edu.vn');
        expect(response.headers.get('access-control-allow-headers')).toContain(
          'X-Ops-Telemetry-Context'
        );
        await expect(response.json()).resolves.toEqual({
          accepted: true,
          duplicate: false,
          eventId: 'EVT_01K3ZABCDEF0123456789ABCDE'
        });
      },
      {
        browser: {
          ingest: async (request) => {
            seen.push(request);
            return {
              status: 202 as const,
              accepted: true as const,
              duplicate: false,
              eventId: 'EVT_01K3ZABCDEF0123456789ABCDE'
            };
          }
        },
        server: {
          ingest: async () => ({ status: 401 as const, accepted: false as const, code: 'UNUSED' }),
          ingestBatch: async () => ({
            status: 401 as const,
            accepted: false as const,
            code: 'UNUSED'
          })
        },
        browserCorsOrigins: ['https://thienuy.edu.vn']
      }
    );

    expect(seen).toMatchObject([
      {
        origin: 'https://thienuy.edu.vn',
        projectKey: 'public-browser-key',
        telemetryContextToken: 'signed-context-token',
        rawBody: '{"schemaVersion":1}'
      }
    ]);
  });

  it('does not grant CORS preflight access to an unconfigured origin', async () => {
    await withServer(
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/v1/ingest/browser`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://attacker.example',
            'Access-Control-Request-Method': 'POST'
          }
        });

        expect(response.status).toBe(403);
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
      },
      {
        browser: { ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }) },
        server: {
          ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }),
          ingestBatch: async () => ({ status: 401, accepted: false, code: 'UNUSED' })
        },
        browserCorsOrigins: ['https://thienuy.edu.vn']
      }
    );
  });

  it('allows the telemetry context header on configured browser preflight', async () => {
    await withServer(
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/v1/ingest/browser`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://thienuy.edu.vn',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'content-type,x-ops-project-key,x-ops-telemetry-context'
          }
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('access-control-allow-headers')).toContain(
          'X-Ops-Telemetry-Context'
        );
      },
      {
        browser: { ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }) },
        server: {
          ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }),
          ingestBatch: async () => ({ status: 401, accepted: false, code: 'UNUSED' })
        },
        browserCorsOrigins: ['https://thienuy.edu.vn']
      }
    );
  });

  it('counts mixed batch rejections by item and records the HTTP request once', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const database = {
      query: async (sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        return { rows: [] };
      }
    };
    const seen: unknown[] = [];
    await withServer(
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/v1/ingest/server/batch`, {
          method: 'POST',
          headers: { 'X-Ops-Ingress': 'vps', 'Content-Type': 'application/json' },
          body: '[]'
        });
        expect(response.status).toBe(207);
        await expect(response.json()).resolves.toEqual({
          accepted: 1,
          rejected: 2,
          results: [
            { accepted: true, eventId: 'EVT_1', duplicate: false },
            { accepted: false, code: 'INVALID_ENVELOPE' },
            { accepted: false, code: 'INVALID_SOURCE' }
          ]
        });
        await vi.waitFor(() => expect(calls).toHaveLength(2));
      },
      {
        browser: { ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }) },
        server: {
          ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }),
          ingestBatch: async (request) => {
            seen.push(request);
            return {
              status: 207,
              accepted: 1,
              rejected: 2,
              results: [
                { accepted: true, eventId: 'EVT_1', duplicate: false },
                {
                  accepted: false,
                  code: 'INVALID_ENVELOPE',
                  provenance: { producer: 'client:ingest-client/edutrack-api', outcome: 'rejected_4xx' }
                },
                {
                  accepted: false,
                  code: 'INVALID_SOURCE',
                  provenance: { producer: 'client:ingest-client/edutrack-api', outcome: 'rejected_4xx' }
                }
              ]
            };
          }
        },
        browserCorsOrigins: [],
        provenance: { database: database as never, now: () => new Date('2026-12-12T03:04:59Z') }
      }
    );

    expect(seen).toMatchObject([{ ingress: 'vps' }]);
    expect(calls[0]?.sql).toContain('INSERT INTO ingest_provenance_minute');
    expect(calls[0]?.parameters).toEqual([
      new Date('2026-12-12T03:04:00Z'),
      'ingest_server_batch',
      'vps',
      'client:ingest-client/edutrack-api',
      'rejected_4xx',
      2
    ]);
    expect(calls[1]?.sql).toContain('INSERT INTO ingest_request_minute');
    expect(calls[1]?.parameters).toEqual([
      new Date('2026-12-12T03:04:00Z'),
      'ingest_server_batch',
      'vps',
        '2xx'
    ]);
  });

  it('preserves an unauthenticated response when item and request provenance writes fail', async () => {
    const failures: Array<{ error: unknown; code: string }> = [];
    const database = {
      query: async () => {
        throw new Error('provenance unavailable');
      }
    };
    await withServer(
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/v1/ingest/server`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({
          accepted: false,
          code: 'MISSING_AUTHENTICATION'
        });
        await vi.waitFor(() => expect(failures).toHaveLength(2));
      },
      {
        browser: { ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }) },
        server: {
          ingest: async () => ({ status: 401, accepted: false, code: 'MISSING_AUTHENTICATION' }),
          ingestBatch: async () => ({ status: 401, accepted: false, code: 'UNUSED' })
        },
        browserCorsOrigins: [],
        provenance: {
          database: database as never,
          onWriteFailure: (error, code) => failures.push({ error, code })
        }
      }
    );
    expect(failures.map(({ code }) => code)).toEqual([
      'INGEST_PROVENANCE_WRITE_FAILED',
      'INGEST_PROVENANCE_WRITE_FAILED'
    ]);
  });

  it('sets Retry-After on an accepted provenance failure without exposing internal metadata', async () => {
    const database = {
      query: async () => ({ rows: [] })
    };
    await withServer(
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/v1/ingest/server`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('1');
        await expect(response.json()).resolves.toEqual({
          accepted: false,
          code: 'INGEST_PROVENANCE_WRITE_FAILED'
        });
      },
      {
        browser: { ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }) },
        server: {
          ingest: async () => ({
            status: 503,
            accepted: false,
            code: 'INGEST_PROVENANCE_WRITE_FAILED',
            provenance: {
              producer: 'client:ingest-client/edutrack-api',
              outcome: 'failed_5xx'
            }
          }),
          ingestBatch: async () => ({ status: 401, accepted: false, code: 'UNUSED' })
        },
        browserCorsOrigins: [],
        provenance: { database: database as never }
      }
    );
  });

  it('rejects retired origin https://tracuu.thienuy.edu.vn from ACAO even if present in browserCorsOrigins, while keeping vps and esp', async () => {
    await withServer(
      async (baseUrl) => {
        const retiredPreflight = await fetch(`${baseUrl}/api/v1/ingest/browser`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://tracuu.thienuy.edu.vn',
            'Access-Control-Request-Method': 'POST'
          }
        });
        expect(retiredPreflight.status).toBe(403);
        expect(retiredPreflight.headers.get('access-control-allow-origin')).toBeNull();

        const retiredPost = await fetch(`${baseUrl}/api/v1/ingest/browser`, {
          method: 'POST',
          headers: {
            Origin: 'https://tracuu.thienuy.edu.vn',
            'Content-Type': 'application/json'
          },
          body: '{}'
        });
        expect(retiredPost.status).toBe(403);
        expect(retiredPost.headers.get('access-control-allow-origin')).toBeNull();

        for (const activeOrigin of ['https://vps.thienuy.edu.vn', 'https://esp.thienuy.edu.vn']) {
          const allowedPreflight = await fetch(`${baseUrl}/api/v1/ingest/browser`, {
            method: 'OPTIONS',
            headers: {
              Origin: activeOrigin,
              'Access-Control-Request-Method': 'POST'
            }
          });
          expect(allowedPreflight.status).toBe(204);
          expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe(activeOrigin);
        }
      },
      {
        browser: {
          ingest: async () => ({ status: 403, accepted: false, code: 'ORIGIN_NOT_ALLOWED' })
        },
        server: {
          ingest: async () => ({ status: 401, accepted: false, code: 'UNUSED' }),
          ingestBatch: async () => ({ status: 401, accepted: false, code: 'UNUSED' })
        },
        browserCorsOrigins: [
          'https://vps.thienuy.edu.vn',
          'https://esp.thienuy.edu.vn',
          'https://tracuu.thienuy.edu.vn'
        ]
      }
    );
  });
});
