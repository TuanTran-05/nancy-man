import { readFileSync } from 'node:fs';

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { ConfigAgentError } from '../infrastructure/configAgentClient.js';
import { createWriteAdmission, markDispatchNotSent } from '../runtime/freezeGate.js';
import { createInMemoryReservationStore } from '../runtime/freezeGate.testing.js';
import { createIncidentRouter } from './incidents/incidentRoutes.js';
import { createIssueRouter } from './issues/issueRoutes.js';
import { createMonitoringRouter } from './monitoring/monitoringRoutes.js';
import { createConfigChangeRouter } from './variables/configChangeRoutes.js';

function admissionFor(readGate: () => Promise<{ freeze: boolean }>) {
  const store = createInMemoryReservationStore();
  return { store, admission: createWriteAdmission({ readGate, store, heartbeatMs: 0 }).withWriteAdmission };
}
const frozenGate = async () => ({ freeze: true });
const openGate = async () => ({ freeze: false });
const maintainer = { role: 'ops_maintainer' as const, userId: 'maintainer-id' };
const FROZEN = { code: 'GLOBAL_WRITE_FREEZE' };

describe('issue routes under freeze', () => {
  function issueApp(
    gate: () => Promise<{ freeze: boolean }>,
    workflow: { transition: ReturnType<typeof vi.fn>; comment: ReturnType<typeof vi.fn>; assign: ReturnType<typeof vi.fn> }
  ) {
    const { admission, store } = admissionFor(gate);
    const app = express();
    app.use(
      '/issues',
      createIssueRouter({
        authorize: async () => maintainer,
        inbox: { list: async () => ({ issues: [{ id: 'i' }] }) },
        workflow: workflow as never,
        admission
      })
    );
    return { app, store };
  }
  const workflowMocks = () => ({
    transition: vi.fn(async () => true),
    comment: vi.fn(async () => true),
    assign: vi.fn(async () => true)
  });
  const writes = [
    ['patch', '/issues/abc/status', { status: 'resolved' }],
    ['post', '/issues/abc/comments', { comment: 'looking' }],
    ['post', '/issues/abc/assign', { assignedUserId: null }]
  ] as const;

  it.each(writes)('%s %s returns 503 GLOBAL_WRITE_FREEZE when frozen, GET still 200', async (method, path, body) => {
    const workflow = workflowMocks();
    const { app, store } = issueApp(frozenGate, workflow);
    const response = await request(app)[method](path).set('X-Ops-CSRF', 'c').send(body);
    expect(response.status).toBe(503);
    expect(response.body).toEqual(FROZEN);
    expect(workflow.transition).not.toHaveBeenCalled();
    expect(workflow.comment).not.toHaveBeenCalled();
    expect(workflow.assign).not.toHaveBeenCalled();
    expect(store.rows()).toHaveLength(0);
    await request(app).get('/issues').expect(200, { issues: [{ id: 'i' }] });
  });

  it('PATCH issue status when freeze flips between check and write => 503 and no row written', async () => {
    const workflow = workflowMocks();
    let reads = 0;
    const { app, store } = issueApp(async () => ({ freeze: ++reads >= 2 }), workflow);
    await request(app).patch('/issues/abc/status').set('X-Ops-CSRF', 'c').send({ status: 'resolved' }).expect(503, FROZEN);
    expect(workflow.transition).not.toHaveBeenCalled();
    expect(store.rows()).toHaveLength(0);
  });

  it('open gate: the write runs inside a reservation that is released afterwards', async () => {
    const workflow = workflowMocks();
    const { app, store } = issueApp(openGate, workflow);
    workflow.transition.mockImplementation(async () => {
      expect(await store.countActive()).toBe(1);
      return true;
    });
    await request(app).patch('/issues/abc/status').set('X-Ops-CSRF', 'c').send({ status: 'resolved' }).expect(204);
    expect(await store.countActive()).toBe(0);
  });
});

describe('incident routes under freeze', () => {
  it('create and link return 503 when frozen; list still 200', async () => {
    const { admission } = admissionFor(frozenGate);
    const incidents = {
      list: vi.fn(async () => [{ id: 'x' }]),
      create: vi.fn(),
      linkIssue: vi.fn()
    };
    const app = express();
    app.use('/incidents', createIncidentRouter({ authorize: async () => maintainer, incidents: incidents as never, admission }));
    await request(app)
      .post('/incidents')
      .set('X-Ops-CSRF', 'c')
      .send({ title: 'Outage', severity: 'high', issueIds: [] })
      .expect(503, FROZEN);
    await request(app)
      .post('/incidents/22222222-2222-4222-8222-222222222222/issues')
      .set('X-Ops-CSRF', 'c')
      .send({ issueId: '33333333-3333-4333-8333-333333333333' })
      .expect(503, FROZEN);
    expect(incidents.create).not.toHaveBeenCalled();
    expect(incidents.linkIssue).not.toHaveBeenCalled();
    await request(app).get('/incidents').expect(200);
  });
});

describe('monitoring routes under freeze', () => {
  it('ack, link-code and unlink return 503 when frozen; GET link still 200', async () => {
    const { admission } = admissionFor(frozenGate);
    const client = {
      getOverview: vi.fn(),
      getInfrastructureHistory: vi.fn(),
      acknowledgeIncident: vi.fn(),
      getZaloLink: vi.fn(async () => ({ linked: false })),
      createZaloLinkCode: vi.fn(),
      disableZaloLink: vi.fn()
    };
    const app = express();
    app.use(
      '/api/v1',
      createMonitoringRouter({
        client: client as never,
        realtimeMetrics: { read: vi.fn() } as never,
        session: { authorize: async () => ({ sessionId: 's', userId: 'u', role: 'ops_maintainer' as const }) },
        admission
      })
    );
    const mutate = (m: 'post' | 'delete', path: string, body: object = {}) =>
      request(app)[m](path).set('Origin', 'https://man.thienuy.edu.vn').set('X-Ops-CSRF', 'c').send(body);
    await mutate('post', '/api/v1/monitoring/incidents/inc-1/ack', { note: 'ack' }).expect(503, FROZEN);
    await mutate('post', '/api/v1/zalo/link-code').expect(503, FROZEN);
    await mutate('delete', '/api/v1/zalo/link').expect(503, FROZEN);
    expect(client.acknowledgeIncident).not.toHaveBeenCalled();
    expect(client.createZaloLinkCode).not.toHaveBeenCalled();
    expect(client.disableZaloLink).not.toHaveBeenCalled();
    await request(app).get('/api/v1/zalo/link').expect(200, { linked: false });
  });
});

describe('legacy config apply under freeze', () => {
  const changeId = '11111111-1111-4111-8111-111111111111';
  const digest = `hmac-sha256:v1:${'a'.repeat(64)}`;
  const principal = {
    userId: '8e57ab35-bf02-4f83-b29c-864fb6044b7d',
    sessionId: 'db51f369-03f5-4db1-bfc7-b6fcb70d59f7',
    role: 'ops_owner' as const
  };

  function applyApp(gate: () => Promise<{ freeze: boolean }>, apply: () => Promise<unknown>) {
    const { admission, store } = admissionFor(gate);
    const service = {
      createDraft: vi.fn(),
      replaceItems: vi.fn(),
      validate: vi.fn(),
      save: vi.fn(),
      apply: vi.fn(apply),
      status: vi.fn(),
      cancel: vi.fn(),
      clearApplyBlock: vi.fn()
    };
    const app = express();
    app.use(
      '/api/v1',
      createConfigChangeRouter({
        service: service as never,
        session: { authorize: async () => principal },
        stepUp: {
          grant: async () => ({ id: 'g', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
          consume: async () => true
        },
        hashClientIp: () => `sha256:${'b'.repeat(64)}`,
        allowedOrigin: 'https://man.thienuy.edu.vn',
        admission
      })
    );
    return { app, store, service };
  }
  async function authorizeAndApply(app: express.Express) {
    await request(app)
      .post('/api/v1/auth/variables/apply-authorization')
      .set('Origin', 'https://man.thienuy.edu.vn')
      .set('X-Ops-CSRF', 'csrf')
      .set('User-Agent', 'test-agent')
      .send({ password: 'password', totpCode: '123456', changeDigest: digest })
      .expect(200);
    return request(app)
      .post(`/api/v1/config-changes/${changeId}/apply`)
      .set('Origin', 'https://man.thienuy.edu.vn')
      .set('X-Ops-CSRF', 'csrf')
      .send({ runId: 'RUN_1', changeDigest: digest, idempotencyKey: 'EVT_1' });
  }

  it('frozen => 503 and the service is never called', async () => {
    const { app, service, store } = applyApp(frozenGate, async () => ({}));
    const response = await authorizeAndApply(app);
    expect(response.status).toBe(503);
    expect(response.body).toEqual(FROZEN);
    expect(service.apply).not.toHaveBeenCalled();
    expect(store.rows()).toHaveLength(0);
  });

  it('keeps the reservation after 202 (subject_ref written BEFORE the command) until the run is terminal', async () => {
    let subjectAtCall: string | null = null;
    const ref: { store?: ReturnType<typeof createInMemoryReservationStore> } = {};
    const built = applyApp(openGate, async () => {
      subjectAtCall = ref.store!.rows()[0]!.subjectRef;
      return { changeId, runId: 'RUN_1', state: 'APPLYING' };
    });
    ref.store = built.store;
    const response = await authorizeAndApply(built.app);
    expect(response.status).toBe(202);
    expect(subjectAtCall).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await built.store.countActive()).toBe(1);
    expect(built.store.rows()[0]).toMatchObject({ kind: 'config_apply', finishedAt: null, ambiguousAt: null });
  });

  it('connect refused before write => dispatch_failed and reservation closed', async () => {
    const built = applyApp(openGate, async () => {
      throw markDispatchNotSent(new ConfigAgentError('AGENT_CONNECT_FAILED'));
    });
    const response = await authorizeAndApply(built.app);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await built.store.countActive()).toBe(0);
    expect(built.store.rows()[0]).toMatchObject({ finishedReason: 'dispatch_failed' });
  });

  it('timeout after the request was written => reservation stays ambiguous', async () => {
    const built = applyApp(openGate, async () => {
      throw new ConfigAgentError('AGENT_READ_TIMEOUT');
    });
    await authorizeAndApply(built.app);
    expect(await built.store.countActive()).toBe(1);
    expect(built.store.rows()[0]?.ambiguousAt).not.toBeNull();
  });
});

describe('ingest is unaffected by freeze', () => {
  it('the ingest router takes no write admission', () => {
    const source = readFileSync(new URL('./ingest/ingestRoutes.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/freezeGate|admission|FreezeError/u);
  });
});
