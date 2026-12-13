import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createBrokerApi, type BrokerDependencies } from '../brokerApp.js';
import type { BrokerAuthorizer, SystemGate } from '../platformAuthorizer.js';
import { FreezeError, type WriteAdmission } from '../../runtime/freezeGate.js';
import { IssueInboxInputError } from '../../modules/issues/postgresIssueInbox.js';

const ISSUE = '3f2b8c1e-5a7d-4e90-8c11-0a1b2c3d4e5f';
const OPEN_GATE: SystemGate = {
  freeze: false,
  maintenance_on: false,
  maintenance_generation: 0n,
  session_pass_valid: false
};
const ref = { kind: 'platform_staff' as const, authUid: 'uid_1', sessionRef: 'sref' };
const principal = { ref, sid: 'sess_1', deadline: new Date(Date.now() + 60_000) };
const allow: BrokerAuthorizer = async () => ({ ok: true, principal, gate: OPEN_GATE });
const ALL_ON = {
  console_read: true,
  workflow_write: true,
  log_export: true
};

type Spies = ReturnType<typeof makeDeps>;
function makeDeps(overrides: Partial<BrokerDependencies> = {}, flags: Record<string, boolean> = ALL_ON) {
  const spies = {
    list: vi.fn(async () => ({ issues: [{ id: ISSUE }], nextCursor: null })),
    detail: vi.fn(async (id: string) => (id === ISSUE ? { issue: { id }, events: [], activities: [] } : null)),
    transition: vi.fn(async () => true),
    assign: vi.fn(async () => true),
    comment: vi.fn(async () => true),
    getOverview: vi.fn(async () => ({ overview: 1 })),
    getInfrastructureHistory: vi.fn(async () => ({ history: 1 })),
    acknowledgeIncident: vi.fn(async () => ({ acknowledged: true })),
    realtimeRead: vi.fn(async () => ({ realtime: 1 })),
    getZaloLink: vi.fn(async () => ({ linked: false })),
    createZaloLinkCode: vi.fn(async () => ({ code: 'ABC' })),
    disableZaloLink: vi.fn(async () => undefined),
    upsert: vi.fn(async () => undefined),
    admission: vi.fn(async (input: Parameters<WriteAdmission>[0]) =>
      input.work('r1', { setSubjectRef: async () => undefined })
    )
  };
  const deps: BrokerDependencies = {
    authorize: allow,
    flags: { read: async () => flags },
    issues: { list: spies.list, detail: spies.detail },
    workflow: { transition: spies.transition, assign: spies.assign, comment: spies.comment },
    monitoring: {
      getOverview: spies.getOverview,
      getInfrastructureHistory: spies.getInfrastructureHistory,
      acknowledgeIncident: spies.acknowledgeIncident
    },
    realtime: { read: spies.realtimeRead },
    zalo: {
      getZaloLink: spies.getZaloLink,
      createZaloLinkCode: spies.createZaloLinkCode,
      disableZaloLink: spies.disableZaloLink
    },
    identities: { upsert: spies.upsert },
    admission: spies.admission as unknown as WriteAdmission,
    ...overrides
  };
  return { ...spies, deps };
}

type Route = { name: string; method: 'get' | 'post' | 'patch' | 'delete'; path: string; body?: unknown; write: boolean };
const ROUTES: Route[] = [
  { name: 'flags', method: 'get', path: '/broker/v1/flags', write: false },
  { name: 'overview', method: 'get', path: '/broker/v1/overview', write: false },
  { name: 'infrastructure/history', method: 'get', path: '/broker/v1/infrastructure/history?range=24h', write: false },
  { name: 'realtime-browser', method: 'get', path: '/broker/v1/realtime-browser', write: false },
  { name: 'issues', method: 'get', path: '/broker/v1/issues', write: false },
  { name: 'issues/:id', method: 'get', path: `/broker/v1/issues/${ISSUE}`, write: false },
  { name: 'status', method: 'patch', path: `/broker/v1/issues/${ISSUE}/status`, body: { status: 'resolved' }, write: true },
  { name: 'comments', method: 'post', path: `/broker/v1/issues/${ISSUE}/comments`, body: { comment: 'ok' }, write: true },
  { name: 'assign', method: 'post', path: `/broker/v1/issues/${ISSUE}/assign`, body: { assignee: 'self' }, write: true },
  { name: 'incident ack', method: 'post', path: '/broker/v1/incidents/inc_1/ack', body: { note: 'seen' }, write: true },
  { name: 'zalo link', method: 'get', path: '/broker/v1/zalo/link', write: false },
  { name: 'zalo link-code', method: 'post', path: '/broker/v1/zalo/link-code', body: {}, write: true },
  { name: 'zalo unlink', method: 'delete', path: '/broker/v1/zalo/link', write: true }
];

function send(app: ReturnType<typeof createBrokerApi>, route: Route) {
  const call = request(app)[route.method](route.path).set('content-type', 'application/json');
  return route.body === undefined ? call : call.send(JSON.stringify(route.body));
}

describe('broker P1 routes', () => {
  for (const route of ROUTES) {
    describe(route.name, () => {
      it('401 without assertion and 403 NOT_ADMIN, before any service call', async () => {
        for (const [status, code] of [[401, 'ASSERTION_INVALID'], [403, 'NOT_ADMIN']] as const) {
          const value = makeDeps({ authorize: async () => ({ ok: false, status, code }) });
          const response = await send(createBrokerApi(value.deps), route);
          expect(response.status).toBe(status);
          expect(response.body).toMatchObject({ code, requestId: expect.any(String) });
          expect(value.getOverview).not.toHaveBeenCalled();
          expect(value.admission).not.toHaveBeenCalled();
        }
      });

      if (route.name !== 'flags') {
        it('404 FEATURE_DISABLED when console_read is off', async () => {
          const value = makeDeps({}, { console_read: false, workflow_write: true });
          const response = await send(createBrokerApi(value.deps), route);
          expect(response.status).toBe(404);
          expect(response.body).toMatchObject({ code: 'FEATURE_DISABLED' });
          expect(value.admission).not.toHaveBeenCalled();
        });
      }

      if (route.write) {
        it('404 FEATURE_DISABLED when workflow_write is off, nothing written', async () => {
          const value = makeDeps({}, { console_read: true, workflow_write: false });
          const response = await send(createBrokerApi(value.deps), route);
          expect(response.status).toBe(404);
          expect(response.body).toMatchObject({ code: 'FEATURE_DISABLED' });
          expect(value.admission).not.toHaveBeenCalled();
          expect(value.upsert).not.toHaveBeenCalled();
        });

        it('503 GLOBAL_WRITE_FREEZE when the gate says frozen, no admission, no write', async () => {
          const value = makeDeps({
            authorize: async () => ({ ok: true, principal, gate: { ...OPEN_GATE, freeze: true } })
          });
          const response = await send(createBrokerApi(value.deps), route);
          expect(response.status).toBe(503);
          expect(response.body).toMatchObject({ code: 'GLOBAL_WRITE_FREEZE' });
          expect(value.admission).not.toHaveBeenCalled();
          expect(value.transition).not.toHaveBeenCalled();
        });

        it('503 GLOBAL_WRITE_FREEZE when the admission refuses (authoritative flag flipped)', async () => {
          const value = makeDeps();
          const refusing = vi.fn(async () => {
            throw new FreezeError();
          });
          const response = await send(
            createBrokerApi({ ...value.deps, admission: refusing as unknown as WriteAdmission }),
            route
          );
          expect(response.status).toBe(503);
          expect(response.body).toMatchObject({ code: 'GLOBAL_WRITE_FREEZE' });
          expect(value.upsert).not.toHaveBeenCalled();
        });

        it('runs inside withWriteAdmission(workflow, broker:<requestId>) and upserts the staff identity first', async () => {
          const value = makeDeps();
          const response = await send(createBrokerApi(value.deps), route);
          expect(response.status).toBe(200);
          expect(value.admission).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'workflow', owner: expect.stringMatching(/^broker:/u) })
          );
          expect(value.upsert).toHaveBeenCalledWith('uid_1', null);
          expect(value.upsert.mock.invocationCallOrder[0]).toBeLessThan(
            [
              value.transition,
              value.comment,
              value.assign,
              value.acknowledgeIncident,
              value.createZaloLinkCode,
              value.disableZaloLink
            ]
              .flatMap((spy) => spy.mock.invocationCallOrder)
              .reduce((min, order) => Math.min(min, order), Infinity)
          );
        });
      } else {
        it('reads still work while frozen and never touch the admission', async () => {
          const value = makeDeps({
            authorize: async () => ({ ok: true, principal, gate: { ...OPEN_GATE, freeze: true } })
          });
          const response = await send(createBrokerApi(value.deps), route);
          expect(response.status).toBe(200);
          expect(response.headers['cache-control']).toBe('no-store');
          expect(value.admission).not.toHaveBeenCalled();
        });
      }
    });
  }

  it('GET /flags returns every catalogue key as a boolean, even when console_read is off', async () => {
    const value = makeDeps({}, { console_read: false, totp: true });
    const response = await request(createBrokerApi(value.deps)).get('/broker/v1/flags');
    expect(response.status).toBe(200);
    expect(Object.keys(response.body.flags)).toHaveLength(15);
    expect(response.body.flags).toMatchObject({ console_read: false, totp: true, workflow_write: false });
  });

  it('flag store failure => 503 FLAGS_UNAVAILABLE, never an enabled route', async () => {
    const value = makeDeps({
      flags: {
        read: async () => {
          throw new Error('down');
        }
      }
    });
    const response = await request(createBrokerApi(value.deps)).get('/broker/v1/overview');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: 'FLAGS_UNAVAILABLE' });
    expect(value.getOverview).not.toHaveBeenCalled();
  });

  it('read happy paths call the service with the platform_staff principal', async () => {
    const value = makeDeps();
    const app = createBrokerApi(value.deps);
    expect((await request(app).get('/broker/v1/overview')).body).toEqual({ overview: 1 });
    expect(value.getOverview).toHaveBeenCalledWith(ref);
    await request(app).get('/broker/v1/infrastructure/history?range=7d');
    expect(value.getInfrastructureHistory).toHaveBeenCalledWith(ref, '7d');
    await request(app).get('/broker/v1/realtime-browser?range=1h');
    expect(value.realtimeRead).toHaveBeenCalledWith(expect.objectContaining({ range: '1h', granularity: '5m' }));
    await request(app).get('/broker/v1/zalo/link');
    expect(value.getZaloLink).toHaveBeenCalledWith(ref);
  });

  it('write happy paths pass the principal as actor', async () => {
    const value = makeDeps();
    const app = createBrokerApi(value.deps);
    await request(app).patch(`/broker/v1/issues/${ISSUE}/status`).send({ status: 'acknowledged' }).set('content-type', 'application/json');
    expect(value.transition).toHaveBeenCalledWith({ issueId: ISSUE, status: 'acknowledged', actor: ref });
    await request(app).post(`/broker/v1/issues/${ISSUE}/comments`).send({ comment: '  hi  ' }).set('content-type', 'application/json');
    expect(value.comment).toHaveBeenCalledWith({ issueId: ISSUE, comment: 'hi', actor: ref });
    const ack = await request(app).post('/broker/v1/incidents/inc_1/ack').send({ note: 'seen' }).set('content-type', 'application/json');
    expect(value.acknowledgeIncident).toHaveBeenCalledWith(ref, { incidentId: 'inc_1', note: 'seen' });
    expect(ack.body).toEqual({ acknowledged: true });
    const code = await request(app).post('/broker/v1/zalo/link-code').send({}).set('content-type', 'application/json');
    expect(code.body).toEqual({ code: 'ABC' });
    await request(app).delete('/broker/v1/zalo/link');
    expect(value.disableZaloLink).toHaveBeenCalledWith(ref);
  });

  it('assign accepts only "self" or null', async () => {
    const value = makeDeps();
    const app = createBrokerApi(value.deps);
    const post = (body: unknown) =>
      request(app).post(`/broker/v1/issues/${ISSUE}/assign`).set('content-type', 'application/json').send(JSON.stringify(body));
    expect((await post({ assignee: 'self' })).status).toBe(200);
    expect(value.assign).toHaveBeenLastCalledWith({ issueId: ISSUE, actor: ref, assignee: ref });
    expect((await post({ assignee: null })).status).toBe(200);
    expect(value.assign).toHaveBeenLastCalledWith({ issueId: ISSUE, actor: ref, assignee: null });
    const calls = value.assign.mock.calls.length;
    for (const bad of [{ assignee: 'uid_2' }, { assignee: ISSUE }, { assignee: 1 }, {}, { assignee: 'self', extra: 1 }]) {
      expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(value.assign.mock.calls.length).toBe(calls);
  });

  it('validates bodies: status enum, comment 1..2000 after trim, note 1..500, malformed JSON', async () => {
    const value = makeDeps();
    const app = createBrokerApi(value.deps);
    const call = (method: 'patch' | 'post', path: string, body: string) =>
      request(app)[method](path).set('content-type', 'application/json').send(body);
    expect((await call('patch', `/broker/v1/issues/${ISSUE}/status`, '{"status":"open"}')).status).toBe(400);
    expect((await call('patch', `/broker/v1/issues/${ISSUE}/status`, '{not json')).status).toBe(400);
    expect((await call('post', `/broker/v1/issues/${ISSUE}/comments`, '{"comment":"   "}')).status).toBe(400);
    expect((await call('post', `/broker/v1/issues/${ISSUE}/comments`, JSON.stringify({ comment: 'x'.repeat(2001) }))).status).toBe(400);
    expect((await call('post', `/broker/v1/issues/${ISSUE}/comments`, JSON.stringify({ comment: 'x'.repeat(2000) }))).status).toBe(200);
    expect((await call('post', '/broker/v1/incidents/inc_1/ack', '{"note":""}')).status).toBe(400);
    expect((await call('post', '/broker/v1/incidents/inc_1/ack', JSON.stringify({ note: 'n'.repeat(501) }))).status).toBe(400);
    expect(value.transition).not.toHaveBeenCalled();
  });

  it('unknown issue => 404 ISSUE_NOT_FOUND (detail, non-uuid id, no row changed)', async () => {
    const value = makeDeps();
    value.transition.mockResolvedValueOnce(false);
    const app = createBrokerApi(value.deps);
    expect((await request(app).get('/broker/v1/issues/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await request(app).get('/broker/v1/issues/not-a-uuid')).body).toMatchObject({ code: 'ISSUE_NOT_FOUND' });
    const response = await request(app)
      .patch(`/broker/v1/issues/${ISSUE}/status`)
      .set('content-type', 'application/json')
      .send('{"status":"resolved"}');
    expect(response.status).toBe(404);
  });

  it('issue list maps the OM-16 query (filters, cursor, limit) and rejects unknown/invalid input', async () => {
    const value = makeDeps();
    const app = createBrokerApi(value.deps);
    const ok = await request(app).get(
      '/broker/v1/issues?limit=20&cursor=abc&status=open,resolved&severity=error&source=api&source=web&q=timeout&route=/x&release=abc123&requestId=r1&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z'
    );
    expect(ok.status).toBe(200);
    expect(value.list).toHaveBeenCalledWith({
      limit: 20,
      cursor: 'abc',
      filter: {
        status: ['open', 'resolved'],
        severity: ['error'],
        source: ['api', 'web'],
        q: 'timeout',
        route: '/x',
        release: 'abc123',
        requestId: 'r1',
        from: new Date('2026-12-01T00:00:00Z'),
        to: new Date('2026-12-02T00:00:00Z')
      }
    });
    for (const bad of ['limit=0', 'limit=abc', 'from=nope', 'unknown=1', 'q=a&q=b', 'limit=1000']) {
      expect((await request(app).get(`/broker/v1/issues?${bad}`)).status, bad).toBe(400);
    }
    value.list.mockRejectedValueOnce(new IssueInboxInputError('INVALID_ISSUE_CURSOR', 'bad'));
    const cursor = await request(app).get('/broker/v1/issues?cursor=zzz');
    expect(cursor.status).toBe(400);
    expect(cursor.body).toMatchObject({ code: 'INVALID_ISSUE_CURSOR' });
  });

  it('infrastructure history and realtime reject bad ranges', async () => {
    const value = makeDeps();
    const app = createBrokerApi(value.deps);
    for (const range of ['', 'range=6h', 'range=30d', 'range=x']) {
      expect((await request(app).get(`/broker/v1/infrastructure/history?${range}`)).status, range).toBe(400);
    }
    expect((await request(app).get('/broker/v1/realtime-browser?range=bogus')).status).toBe(400);
    expect((await request(app).get('/broker/v1/realtime-browser?extra=1')).status).toBe(400);
  });

  it('wrong method on a known path => 405 with Allow after authorization; unknown path => 404', async () => {
    const value = makeDeps();
    const app = createBrokerApi(value.deps);
    const wrong = await request(app).post('/broker/v1/zalo/link');
    expect(wrong.status).toBe(405);
    expect(wrong.headers.allow).toBe('GET, DELETE');
    const wrongConfigChanges = await request(app).get('/broker/v1/config-changes');
    expect(wrongConfigChanges.status).toBe(405);
    expect(wrongConfigChanges.headers.allow).toBe('POST');
    expect((await request(app).get('/broker/v1/issues/a/b')).status).toBe(404);
    expect((await request(app).get('/broker/v1/does-not-exist')).status).toBe(404);
  });

  it('a service defect => 500 INTERNAL_ERROR without leaking the message', async () => {
    const value = makeDeps();
    value.getOverview.mockRejectedValueOnce(new Error('secret db password'));
    const response = await request(createBrokerApi(value.deps)).get('/broker/v1/overview');
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(response.body)).not.toContain('secret');
  });

  it('error body is {code, safeMessage, requestId} and requestId differs per request', async () => {
    const value = makeDeps({}, { console_read: false });
    const app = createBrokerApi(value.deps);
    const first = await request(app).get('/broker/v1/overview');
    const second = await request(app).get('/broker/v1/overview');
    expect(Object.keys(first.body).sort()).toEqual(['code', 'requestId', 'safeMessage']);
    expect(first.body.requestId).not.toBe(second.body.requestId);
  });

  it('a request body above 64 KiB is refused at the broker (413) before authorization', async () => {
    const authorize = vi.fn(allow);
    const value = makeDeps({ authorize });
    const response = await request(createBrokerApi(value.deps))
      .post(`/broker/v1/issues/${ISSUE}/comments`)
      .set('content-type', 'application/json')
      .send(Buffer.alloc(65_537, 0x20));
    expect(response.status).toBe(413);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('passes the entry mutation flag, fresh flag and body cap to the authorizer', async () => {
    const authorize = vi.fn(allow);
    const value = makeDeps({ authorize });
    const app = createBrokerApi(value.deps);
    await request(app).get('/broker/v1/overview');
    await request(app).delete('/broker/v1/zalo/link');
    expect(authorize.mock.calls.map((call) => call[1])).toEqual([
      { mutation: false, fresh: false, maxBodyBytes: 65_536 },
      { mutation: true, fresh: false, maxBodyBytes: 65_536 }
    ]);
  });
});

describe('broker CSV export routes', () => {
  const filter = {
    kind: 'logs',
    query: {
      sourceIds: ['api'],
      from: '2026-12-10T00:00:00.000Z',
      to: '2026-12-11T00:00:00.000Z',
      layer: 'indexed'
    }
  };

  function exportDeps(overrides: Partial<BrokerDependencies> = {}, flags = ALL_ON) {
    const queryIndexed = vi.fn(async () => ({
      records: [{
        id: 'a'.repeat(64), occurredAt: '2026-12-10T01:00:00.000Z', sourceId: 'api', unit: 'ops-api',
        severity: 'error', message: 'redacted', requestId: 'REQ_1', self: false
      }], gaps: [], nextCursor: null,
      scanned: { from: filter.query.from, to: filter.query.to }, partial: false, reason: null
    }));
    const append = vi.fn(async () => ({ id: 'audit-id', entryHash: 'h'.repeat(64) }));
    const authorize = vi.fn(async () => ({ ok: true as const, principal, gate: OPEN_GATE }));
    const deps = makeDeps({
      authorize,
      recheckSession: vi.fn(async (value) => ({ ok: true as const, principal: value })),
      logQueries: { queryIndexed, queryTail: vi.fn(), querySource: vi.fn(), resolveIssue: vi.fn() } as never,
      exportAudit: { append },
      ...overrides
    }, flags);
    return { ...deps, queryIndexed, append, authorize };
  }

  it('authorizes fresh, exports indexed data, audits before bytes and streams a no-store CSV download', async () => {
    const value = exportDeps();
    const response = await request(createBrokerApi(value.deps))
      .post('/broker/v1/logs/export')
      .set('content-type', 'application/json')
      .send(JSON.stringify(filter));
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-type']).toContain('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="ops-logs.csv"');
    expect(response.text).toContain('redacted');
    expect(value.authorize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ mutation: false, fresh: true, maxBodyBytes: 65_536 }));
    expect(value.queryIndexed).toHaveBeenCalledTimes(1);
    expect(value.append).toHaveBeenCalledTimes(2);
  });

  it('denies office and a disabled log_export flag without querying or starting audit', async () => {
    const denied = exportDeps({ authorize: async () => ({ ok: false as const, status: 403 as const, code: 'NOT_ADMIN' }) });
    const response = await request(createBrokerApi(denied.deps))
      .post('/broker/v1/logs/export').set('content-type', 'application/json').send(JSON.stringify(filter));
    expect(response.status).toBe(403);
    expect(denied.queryIndexed).not.toHaveBeenCalled();
    expect(denied.append).not.toHaveBeenCalled();

    const disabled = exportDeps({}, { ...ALL_ON, log_export: false });
    const off = await request(createBrokerApi(disabled.deps))
      .post('/broker/v1/logs/export').set('content-type', 'application/json').send(JSON.stringify(filter));
    expect(off.status).toBe(404);
    expect(disabled.queryIndexed).not.toHaveBeenCalled();
    expect(disabled.append).not.toHaveBeenCalled();
  });
});

export type { Spies };
