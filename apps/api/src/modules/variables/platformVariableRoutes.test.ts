import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createBrokerApi, type BrokerDependencies } from '../../broker/brokerApp.js';
import type { BrokerAuthorizer } from '../../broker/platformAuthorizer.js';
import type { BrokerPlatformVariables } from '../../broker/brokerDependencies.js';

const OPEN_GATE = {
  freeze: false,
  maintenance_on: false,
  maintenance_generation: 0n,
  session_pass_valid: false
};
const principal = {
  ref: { kind: 'platform_staff' as const, authUid: 'staff_42', sessionRef: 'session-ref' },
  sid: 'session-42',
  deadline: new Date(Date.now() + 60_000)
};
const grantId = 'f2b1f9c1-508f-4bce-9cf1-fd3d1cf14b23';

function makeApp(overrides: Partial<BrokerDependencies> = {}) {
  const spies = {
    getCatalog: vi.fn(async () => ({
      catalogVersion: '2026-12-12',
      items: [{ sourceId: 'api', name: 'PORT', description: 'Listener port' }]
    })),
    getVariableInventory: vi.fn(async () => ({
      catalogVersion: '2026-12-12',
      items: [{ sourceId: 'api', name: 'DATABASE_URL', value: 'fixture-secret' }]
    })),
    applyPlatformConfigChange: vi.fn(async () => ({
      operationId: '3d1e6af3-47cf-476b-8dfc-4d4e8a8cbfd0',
      runId: '5ef25b41-63d4-4720-80be-7693697138e4',
      state: 'requested' as const
    }))
  };
  const platformVariables: BrokerPlatformVariables = {
    ...spies,
    createConfigChange: vi.fn(),
    updateConfigChangeItems: vi.fn(),
    validateConfigChange: vi.fn(),
    saveConfigChange: vi.fn(),
    getConfigChange: vi.fn(),
    streamConfigChangeEvents: vi.fn(),
    deleteConfigChange: vi.fn()
  };
  const authorize: BrokerAuthorizer = vi.fn(async () => ({
    ok: true as const,
    principal,
    gate: OPEN_GATE
  }));
  const recheckSession = vi.fn(async () => ({ ok: true as const, principal }));
  const admission = vi.fn();
  const dependencies: BrokerDependencies = {
    authorize,
    recheckSession,
    flags: { read: async () => ({ console_read: true, workflow_write: true, reveal_variables: true, config_apply: true }) },
    issues: { list: async () => ({ issues: [], nextCursor: null }), detail: async () => null },
    workflow: { transition: async () => true, assign: async () => true, comment: async () => true },
    monitoring: { getOverview: async () => ({}), getInfrastructureHistory: async () => ({}), acknowledgeIncident: async () => ({}) },
    realtime: { read: async () => ({}) },
    zalo: { getZaloLink: async () => ({}), createZaloLinkCode: async () => ({}), disableZaloLink: async () => undefined },
    identities: { upsert: async () => undefined },
    admission: async (input) => {
      admission();
      return input.work('reservation-1', { setSubjectRef: async () => undefined });
    },
    platformVariables,
    ...overrides
  };
  return {
    app: createBrokerApi(dependencies), spies, authorize,
    recheckSession: dependencies.recheckSession ?? recheckSession,
    platformVariables, admission
  };
}

describe('OM-33 platform variable broker routes', () => {
  it('catalog returns metadata only and uses a read-only route', async () => {
    const value = makeApp();
    const response = await request(value.app).get('/broker/v1/variables/catalog');

    expect(response.status).toBe(200);
    expect(response.body.items[0]).toEqual({ sourceId: 'api', name: 'PORT', description: 'Listener port' });
    expect(JSON.stringify(response.body)).not.toContain('fixture-secret');
    expect(value.authorize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ mutation: false }));
    expect(value.spies.getCatalog).toHaveBeenCalledWith(expect.objectContaining({
      principal: { kind: 'platform_staff', authUid: 'staff_42', sessionRef: 'session-ref' },
      sid: 'session-42'
    }));
  });

  it('requires a server-issued reveal grant before reading any variable values', async () => {
    const value = makeApp();
    const denied = await request(value.app).get('/broker/v1/variables');
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'GRANT_REQUIRED' });
    expect(value.spies.getVariableInventory).not.toHaveBeenCalled();

    const revealed = await request(value.app).get('/broker/v1/variables').set('X-Ops-Grant-Id', grantId);
    expect(revealed.status).toBe(200);
    expect(revealed.body.items[0].value).toBe('fixture-secret');
    expect(value.authorize).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ mutation: true }));
    expect(value.spies.getVariableInventory).toHaveBeenCalledWith(expect.objectContaining({
      grantId,
      ctx: expect.objectContaining({ sid: 'session-42' })
    }));
    expect(revealed.headers['cache-control']).toContain('no-store');
  });

  it('fails closed when the privileged operation adapter is unavailable', async () => {
    const value = makeApp();
    value.platformVariables.operationsReady = false;
    const response = await request(value.app).get('/broker/v1/variables').set('X-Ops-Grant-Id', grantId);
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: 'PLATFORM_VARIABLE_SERVICE_UNAVAILABLE' });
    expect(value.spies.getVariableInventory).not.toHaveBeenCalled();
    const apply = await request(value.app)
      .post('/broker/v1/config-changes/8b2ca923-c2be-4b89-813d-b6fd168b9349/apply')
      .set('X-Ops-Grant-Id', grantId)
      .send({});
    expect(apply.status).toBe(503);
    expect(value.admission).not.toHaveBeenCalled();
    expect(value.spies.applyPlatformConfigChange).not.toHaveBeenCalled();
  });

  it('issues apply IDs on the server and rejects client-supplied run or digest fields', async () => {
    const value = makeApp();
    const rejected = await request(value.app)
      .post('/broker/v1/config-changes/8b2ca923-c2be-4b89-813d-b6fd168b9349/apply')
      .set('X-Ops-Grant-Id', grantId)
      .send({ runId: 'client-run', changeDigest: 'client-digest' });
    expect(rejected.status).toBe(400);
    expect(value.spies.applyPlatformConfigChange).not.toHaveBeenCalled();

    const applied = await request(value.app)
      .post('/broker/v1/config-changes/8b2ca923-c2be-4b89-813d-b6fd168b9349/apply')
      .set('X-Ops-Grant-Id', grantId)
      .send({});
    expect(applied.status).toBe(202);
    expect(applied.body).toEqual({
      operationId: '3d1e6af3-47cf-476b-8dfc-4d4e8a8cbfd0',
      runId: '5ef25b41-63d4-4720-80be-7693697138e4',
      state: 'requested'
    });
    expect(value.spies.applyPlatformConfigChange).toHaveBeenCalledWith(expect.objectContaining({
      changeId: '8b2ca923-c2be-4b89-813d-b6fd168b9349',
      grantId,
      recheckSession: expect.any(Function),
      ctx: expect.objectContaining({ sid: 'session-42' })
    }));
  });

  it('returns the persisted apply identity on retry before requiring a second grant', async () => {
    const value = makeApp();
    const prior = {
      operationId: '3d1e6af3-47cf-476b-8dfc-4d4e8a8cbfd0',
      runId: '5ef25b41-63d4-4720-80be-7693697138e4',
      state: 'running' as const
    };
    value.platformVariables.findPlatformConfigApply = vi.fn(async () => prior);
    const response = await request(value.app)
      .post('/broker/v1/config-changes/8b2ca923-c2be-4b89-813d-b6fd168b9349/apply')
      .send({});

    expect(response.status).toBe(202);
    expect(response.body).toEqual(prior);
    expect(value.platformVariables.findPlatformConfigApply).toHaveBeenCalledWith(expect.objectContaining({
      changeId: '8b2ca923-c2be-4b89-813d-b6fd168b9349'
    }));
    expect(value.admission).not.toHaveBeenCalled();
    expect(value.spies.applyPlatformConfigChange).not.toHaveBeenCalled();
  });

  it('passes a fresh session recheck to the apply adapter and returns a revoke before dispatch', async () => {
    const value = makeApp({
      recheckSession: vi.fn(async () => ({ ok: false as const, status: 401 as const, code: 'SESSION_INACTIVE' }))
    });
    value.spies.applyPlatformConfigChange.mockImplementation(async ({ recheckSession }) => {
      const checked = await recheckSession();
      if (!checked.ok) throw Object.assign(new Error(checked.code), { code: checked.code, status: checked.status });
      return {
        operationId: '3d1e6af3-47cf-476b-8dfc-4d4e8a8cbfd0',
        runId: '5ef25b41-63d4-4720-80be-7693697138e4',
        state: 'requested' as const
      };
    });
    const response = await request(value.app)
      .post('/broker/v1/config-changes/8b2ca923-c2be-4b89-813d-b6fd168b9349/apply')
      .set('X-Ops-Grant-Id', grantId)
      .send({});

    expect(response.status).toBe(401);
    expect(response.body.code).toBe('SESSION_INACTIVE');
    expect(value.recheckSession).toHaveBeenCalledWith(principal);
  });
});
