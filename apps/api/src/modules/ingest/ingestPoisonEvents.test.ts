import express from 'express';
import { describe, expect, it, vi } from 'vitest';

import { sanitizeTelemetry } from '../../../../../packages/security/src/telemetry/sanitizer.js';
import { createBrowserIngestService, type IngestStore } from './browserIngest.js';
import { createIngestRouter } from './ingestRoutes.js';
import { IngestIdempotencyConflictError } from './postgresIngestStore.js';

const envelope = {
  schemaVersion: 1,
  eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
  idempotencyKey: 'EVT_01K3ZABCDEF0123456789ABCDE',
  capturedAt: '2026-12-26T00:55:00.000Z',
  source: 'browser',
  level: 'error',
  error: { name: 'Error', code: 'BROWSER_UNHANDLED_REJECTION', safeMessage: 'boom' },
  context: { release: 'a'.repeat(40), service: 'edutrack-web', environment: 'production' }
};

describe('events that used to make browser ingest answer 500', () => {
  it('answers 409 when the same event id comes back with a changed payload', async () => {
    const store: IngestStore = {
      findBrowserClient: async () => ({
        id: 'c', clientKind: 'browser', status: 'active', allowedOrigins: ['https://x.test']
      }),
      insertRaw: async () => { throw new IngestIdempotencyConflictError(); },
      insertMetricsSummary: async () => ({ duplicate: false })
    };
    const service = createBrowserIngestService({
      store, sessionPepper: 'p', browserContextKeyring: {}, rateLimiter: { allow: async () => true }
    });
    await expect(
      service.ingest({ origin: 'https://x.test', projectKey: 'k', clientIp: 'ip', ingress: 'vps', rawBody: JSON.stringify(envelope) })
    ).resolves.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT', provenance: { outcome: 'rejected_4xx' } });
  });

  it('stores no string PostgreSQL would refuse (NUL, unpaired surrogate)', () => {
    const bad = 'x\u0000y\ud800z';
    const { envelope: clean, redacted } = sanitizeTelemetry(
      {
        ...envelope,
        idempotencyKey: `key-0123456789abcdef${bad}`,
        capturedAt: bad,
        error: { name: bad, code: bad, safeMessage: 'a'.repeat(1999) + '😀', stack: bad, componentStack: bad },
        context: {
          release: bad, service: bad, route: bad, requestId: bad, traceId: bad,
          tags: { method: bad }, breadcrumbs: [{ at: bad, category: bad, message: bad }]
        }
      },
      { sessionPepper: 'p' }
    );
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === 'string') strings.push(value);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    walk(clean);
    expect(strings.filter((s) => s.includes('\u0000') || !s.isWellFormed())).toEqual([]);
    expect(clean.error.safeMessage.startsWith('aaaa')).toBe(true);
    expect(redacted).toBe(true);
  });

  it('writes one log line without event content when a request fails with 500', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = express();
    const failure = Object.assign(new Error('parent 0912345678 said secret'), { code: '22P05' });
    app.use('/api/v1/ingest', createIngestRouter({
      browser: { ingest: async () => { throw failure; } },
      server: {
        ingest: async () => ({ status: 401 as const, accepted: false as const, code: 'UNUSED' }),
        ingestBatch: async () => ({ status: 401 as const, accepted: false as const, code: 'UNUSED' })
      },
      browserCorsOrigins: []
    }));
    // Express recognises an error handler by its four parameters.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    app.use((_e: unknown, _q: express.Request, res: express.Response, _n: express.NextFunction) => {
      res.status(500).json({});
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/ingest/browser`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"secret":"0912345678"}'
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(response.status).toBe(500);
    expect(log.mock.calls).toEqual([
      ['{"event":"INGEST_REQUEST_FAILED","route":"ingest_browser","status":500,"error":"Error","code":"22P05"}']
    ]);
    log.mockRestore();
  });
});
