import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { OpsAdmissionError } from '../../../packages/db/src/opsSchemaAdmission.js';
import { createIngestOnlyApi } from './ingestApp.js';
import { createOpsApi } from './index.js';

const rejected = { status: 401, accepted: false as const, code: 'UNUSED' };
const ingest = {
  browser: { ingest: async () => rejected },
  server: { ingest: async () => rejected, ingestBatch: async () => rejected },
  browserCorsOrigins: []
};
const releases = {
  register: async () => ({ status: 201 as const, accepted: true as const, releaseId: 'rel_1' })
};

describe('createIngestOnlyApi', () => {
  it('ingest app exposes only ingest/releases/healthz', async () => {
    const app = createIngestOnlyApi({ ingest, releases });
    expect((await request(app).get('/healthz')).status).toBe(200);
    expect((await request(app).post('/api/v1/ingest/server').send('{}')).status).toBe(401);
    expect(
      (await request(app).post('/api/v1/releases').set('content-type', 'application/json').send('{}')).status
    ).toBe(201);
    for (const [method, path] of [
      ['get', '/api/v1/issues'],
      ['post', '/api/v1/auth/login'],
      ['get', '/api/v1/sql/anything'],
      ['get', '/api/v1/database/targets'],
      ['get', '/api/v1/users'],
      ['get', '/api/v1/ingest/unknown'],
      ['get', '/broker/v1/issues'],
      ['get', '/']
    ] as const) {
      expect((await request(app)[method](path)).status, `${method} ${path}`).toBe(404);
    }
  });

  it('without releases the release route is absent', async () => {
    const app = createIngestOnlyApi({ ingest });
    expect((await request(app).post('/api/v1/releases').send('{}')).status).toBe(404);
  });

  it('mounts the P2 log batch router only at /internal/v1/logs', async () => {
    const logsBatch = express.Router();
    logsBatch.post('/batch', (_request, response) => {
      response.status(202).json({ ok: true });
    });
    const app = createIngestOnlyApi({ ingest, logsBatch });
    expect((await request(app).post('/internal/v1/logs/batch').send('{}')).status).toBe(202);
    expect((await request(app).post('/internal/v1/other').send('{}')).status).toBe(404);
    const without = createIngestOnlyApi({ ingest });
    expect((await request(without).post('/internal/v1/logs/batch').send('{}')).status).toBe(404);
  });

  it('defaults to trusting no proxy and hides x-powered-by', async () => {
    const app = createIngestOnlyApi({ ingest });
    expect(app.get('trust proxy')).toBe(false);
    expect((await request(app).get('/healthz')).headers['x-powered-by']).toBeUndefined();
  });

  it('legacy app on 3100 unchanged: still serves ingest and healthz, never broker or internal log routes', async () => {
    const legacy = createOpsApi({ ingest });
    expect((await request(legacy).get('/healthz')).status).toBe(200);
    expect((await request(legacy).post('/api/v1/ingest/server').send('{}')).status).toBe(401);
    for (const path of ['/broker/v1/issues', '/internal/v1/logs/batch', '/ops-auth/v1/totp/status']) {
      expect((await request(legacy).get(path)).status, path).toBe(404);
    }
  });

  it('F1: with trustedProxy loopback, X-Forwarded-For from a loopback peer is the clientIp handed to ingest', async () => {
    const seen: unknown[] = [];
    const spy = {
      ...ingest,
      server: {
        ...ingest.server,
        ingest: async (req: unknown) => {
          seen.push(req);
          return rejected;
        }
      }
    };
    const app = createIngestOnlyApi({ ingest: spy as never, trustedProxy: 'loopback' });
    await request(app)
      .post('/api/v1/ingest/server')
      .set('x-forwarded-for', '203.0.113.9')
      .send('{}');
    const serialized = JSON.stringify(seen);
    expect(serialized).toContain('203.0.113.9');
    expect(app.get('trust proxy')).toBe('loopback');
  });

  it('F1: the runtime wires trustedProxy loopback into the ingest app', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('./runtime/createOpsApiRuntime.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/createIngestOnlyApi\(\{[\s\S]*?trustedProxy: 'loopback'\s*\}\)/u);
  });

  it('F2: a throwing ingest service yields JSON 500 INTERNAL_ERROR and is captured in telemetry', async () => {
    const captured: unknown[] = [];
    const throwing = {
      ...ingest,
      server: {
        ...ingest.server,
        ingest: async () => {
          throw new Error('boom');
        }
      }
    };
    const app = createIngestOnlyApi({
      ingest: throwing as never,
      telemetry: {
        captureException: (error, context) => captured.push([error, context]),
        healthy: () => true
      }
    });
    const response = await request(app).post('/api/v1/ingest/server').send('{}');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ accepted: false, code: 'INTERNAL_ERROR' });
    expect(captured).toHaveLength(1);
  });

  it('F2: a throwing ingest service without telemetry still returns JSON 500', async () => {
    const throwing = {
      ...ingest,
      server: {
        ...ingest.server,
        ingest: async () => {
          throw new Error('boom');
        }
      }
    };
    const response = await request(createIngestOnlyApi({ ingest: throwing as never }))
      .post('/api/v1/ingest/server')
      .send('{}');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ accepted: false, code: 'INTERNAL_ERROR' });
  });

  it('returns a retryable 503 when the schema admission gate is closed', async () => {
    const blocked = {
      ...ingest,
      server: {
        ...ingest.server,
        ingest: async () => {
          throw new OpsAdmissionError('OPS_ADMISSION_CLOSED');
        }
      }
    };
    const response = await request(createIngestOnlyApi({ ingest: blocked as never }))
      .post('/api/v1/ingest/server')
      .send('{}');

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.body).toEqual({ accepted: false, code: 'OPS_ADMISSION_CLOSED' });
  });

  it('F2: /healthz is 503 degraded when telemetry is unhealthy, like the legacy app', async () => {
    const app = createIngestOnlyApi({
      ingest,
      telemetry: { captureException: () => undefined, healthy: () => false }
    });
    const response = await request(app).get('/healthz');
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ status: 'degraded', reason: 'telemetry_unavailable' });
  });

  it('F3: legacy createOpsApi registered top-level route list is unchanged', () => {
    const legacy = createOpsApi({ ingest, releases }) as unknown as {
      router?: { stack: Array<{ route?: { path: string }; name: string; matchers?: unknown }> };
      _router?: { stack: Array<{ route?: { path: string }; name: string }> };
    };
    const stack = (legacy.router ?? legacy._router)!.stack;
    const layers = stack.map((layer) => (layer.route ? `route:${layer.route.path}` : `use:${layer.name}`));
    expect(layers).toMatchInlineSnapshot(`
      [
        "route:/healthz",
        "use:router",
        "use:router",
        "use:errorHandler",
      ]
    `);
  });
});
