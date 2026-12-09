import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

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

  it('is a separate Express app that trusts no proxy and hides x-powered-by', async () => {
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
});
