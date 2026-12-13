import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createBrokerApi, type BrokerDependencies } from './brokerApp.js';
import type { BrokerAuthorizer } from './platformAuthorizer.js';

const OPEN_GATE = { freeze: false, maintenance_on: false, maintenance_generation: 0n, session_pass_valid: false };
const principal = {
  ref: { kind: 'platform_staff' as const, authUid: 'uid_1', sessionRef: 'ref' },
  sid: 'sess_1',
  deadline: new Date(Date.now() + 60_000)
};

function build(
  authorize: BrokerAuthorizer,
  flags: BrokerDependencies['flags'] = { read: async () => ({}) }
) {
  const dependencies: BrokerDependencies = {
    authorize,
    flags,
    issues: { list: async () => ({ issues: [], nextCursor: null }), detail: async () => null },
    workflow: { transition: async () => true, assign: async () => true, comment: async () => true },
    monitoring: {
      getOverview: async () => ({}),
      getInfrastructureHistory: async () => ({}),
      acknowledgeIncident: async () => ({})
    },
    realtime: { read: async () => ({}) },
    zalo: {
      getZaloLink: async () => ({}),
      createZaloLinkCode: async () => ({}),
      disableZaloLink: async () => undefined
    },
    identities: { upsert: async () => undefined }
  };
  return createBrokerApi(dependencies);
}
const denied: BrokerAuthorizer = async () => ({ ok: false, status: 401, code: 'ASSERTION_INVALID' });

describe('createBrokerApi', () => {
  it('broker app has no /api/v1 routes', async () => {
    const authorize = vi.fn(denied);
    const app = build(authorize);
    for (const path of ['/api/v1/issues', '/api/v1/ingest/server', '/api/v1/auth/login', '/healthz']) {
      expect((await request(app).get(path)).status, path).toBe(404);
    }
    expect(authorize).not.toHaveBeenCalled();
  });

  it('every /broker/v1/* without a valid assertion => 401 and the failure code', async () => {
    const app = build(denied);
    for (const [method, path] of [
      ['get', '/broker/v1/issues'],
      ['post', '/broker/v1/issues/1/ack'],
      ['put', '/broker/v1/config-changes/1/items'],
      ['delete', '/broker/v1/anything'],
      ['get', '/broker/v1/']
    ] as const) {
      const response = await request(app)[method](path);
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(response.body).toMatchObject({ code: 'ASSERTION_INVALID', requestId: expect.any(String) });
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('maps authorizer 403 and 503 failures through unchanged', async () => {
    for (const [status, code] of [[403, 'NOT_ADMIN'], [503, 'SESSION_CHECK_UNAVAILABLE']] as const) {
      const app = build(async () => ({ ok: false, status, code }));
      const response = await request(app).get('/broker/v1/issues');
      expect(response.status).toBe(status);
      expect(response.body).toMatchObject({ code, requestId: expect.any(String) });
    }
  });

  it('passes mutation=true for non-GET/HEAD methods and the default 64 KiB body cap', async () => {
    const authorize = vi.fn(denied);
    const app = build(authorize);
    await request(app).get('/broker/v1/issues');
    await request(app).post('/broker/v1/issues/1/ack').send('{}');
    const options = authorize.mock.calls.map((call) => call[1]);
    expect(options[0]).toMatchObject({ mutation: false, maxBodyBytes: 65536 });
    expect(options[1]).toMatchObject({ mutation: true, maxBodyBytes: 65536 });
  });

  it('forces fresh staff session and gate checks for database data and privileged reads', async () => {
    const authorize = vi.fn(denied);
    const app = build(authorize);
    await request(app).post('/broker/v1/database/ops/rows/query').send('{}');
    await request(app).post('/broker/v1/database/pii-reveal').send('{}');
    await request(app).post('/broker/v1/sql/read-preview').send('{}');
    const options = authorize.mock.calls.map((call) => call[1]);
    expect(options).toHaveLength(3);
    expect(options.map((value) => value.fresh)).toEqual([true, true, true]);
    expect(options[0]).toMatchObject({ mutation: false, maxBodyBytes: 65_536 });
    expect(options[1]).toMatchObject({ mutation: true, maxBodyBytes: 65_536 });
    expect(options[2]).toMatchObject({ mutation: true, maxBodyBytes: 65_536 });
  });

  it('hands the raw body bytes to the authorizer (signature covers exact bytes)', async () => {
    let seen: Buffer | undefined;
    const app = build(async (req) => {
      seen = req.body as Buffer;
      return { ok: false, status: 401, code: 'ASSERTION_INVALID' };
    });
    await request(app).post('/broker/v1/x').set('content-type', 'application/json').send('{"a": "Việt"}');
    expect(Buffer.isBuffer(seen)).toBe(true);
    expect(seen!.toString('utf8')).toBe('{"a": "Việt"}');
  });

  it('a body above the cap is refused before the authorizer runs', async () => {
    const authorize = vi.fn(denied);
    const app = build(authorize);
    const response = await request(app)
      .post('/broker/v1/x')
      .set('content-type', 'application/octet-stream')
      .send(Buffer.alloc(65537));
    expect(response.status).toBe(413);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('an authenticated request to an unregistered broker route => 404 ', async () => {
    const app = build(async () => ({ ok: true, principal, gate: OPEN_GATE }));
    const response = await request(app).get('/broker/v1/does-not-exist');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns the database explorer disabled code when the SQL worker is not configured', async () => {
    const app = build(
      async () => ({ ok: true, principal, gate: OPEN_GATE }),
      { read: async () => ({ console_read: true }) }
    );
    const response = await request(app).get('/broker/v1/database/edutrack_production/schema');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: 'DATABASE_EXPLORER_DISABLED',
      requestId: expect.any(String)
    });

    const hidden = build(
      async () => ({ ok: true, principal, gate: OPEN_GATE }),
      { read: async () => ({ console_read: false }) }
    );
    const hiddenResponse = await request(hidden).get('/broker/v1/database/edutrack_production/schema');
    expect(hiddenResponse.status).toBe(404);
    expect(hiddenResponse.body).toMatchObject({ code: 'FEATURE_DISABLED' });
  });

  it('an authorizer that throws => 503 SESSION_CHECK_UNAVAILABLE, never 200', async () => {
    const app = build(async () => {
      throw new Error('boom');
    });
    const response = await request(app).get('/broker/v1/issues');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: 'SESSION_CHECK_UNAVAILABLE' });
  });
});
