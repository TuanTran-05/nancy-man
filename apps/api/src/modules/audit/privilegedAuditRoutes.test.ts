import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createBrokerApi, type BrokerDependencies } from '../../broker/brokerApp.js';
import { createPrivilegedAuditRoutes, type OpsAuditListItem } from './privilegedAuditRoutes.js';

const principal = {
  ref: { kind: 'platform_staff' as const, authUid: 'auth-user-1', sessionRef: 'a'.repeat(64) },
  sid: 'staff-session-1',
  deadline: new Date('2027-01-01T00:00:00.000Z'),
  displayName: 'Ops Admin'
};
const gate = {
  freeze: false,
  maintenance_on: false,
  maintenance_generation: 0n,
  session_pass_valid: false
};

const safeRow: OpsAuditListItem = {
  operationId: '3f2b8c1e-5a7d-4e90-8c11-0a1b2c3d4e5f',
  occurredAt: '2026-12-11T12:00:00.000Z',
  actorDisplay: 'Ops Admin',
  action: 'variables_apply',
  safeTarget: 'inventory',
  status: 'succeeded',
  notification: 'sent'
};

function makeDeps(overrides: Partial<BrokerDependencies> = {}) {
  const listOpsAudit = vi.fn(async () => ({ items: [safeRow], nextCursor: 'opaque-next' }));
  const deps: BrokerDependencies = {
    authorize: async () => ({ ok: true, principal, gate }),
    flags: { read: async () => ({ console_read: true }) },
    issues: { list: async () => ({ issues: [], nextCursor: null }), detail: async () => null },
    workflow: {
      transition: async () => true,
      assign: async () => true,
      comment: async () => true
    },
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
    identities: { upsert: async () => undefined },
    privilegedAudit: { listOpsAudit },
    ...overrides
  };
  return { deps, listOpsAudit };
}

async function invokeAuditRoute(query: Record<string, string>, currentTime: Date) {
  const { deps, listOpsAudit } = makeDeps();
  const route = createPrivilegedAuditRoutes({
    flags: deps.flags,
    privilegedAudit: deps.privilegedAudit
  }, () => new Date(currentTime))['GET audit'];
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };

  await route(
    { principal, gate, requestId: 'audit-test', entry: {}, params: [] } as never,
    { query } as never,
    response as never
  );

  return { listOpsAudit, response };
}

describe('GET /broker/v1/audit', () => {
  it.each([
    { label: 'defaults from to the six-calendar-month cutoff', query: {}, expectedFrom: '2026-02-28T15:45:12.345Z' },
    {
      label: 'clamps an older requested from to the six-calendar-month cutoff',
      query: { from: '2025-01-01T00:00:00.000Z' },
      expectedFrom: '2026-02-28T15:45:12.345Z'
    }
  ])('$label at a month end', async ({ query, expectedFrom }) => {
    const currentTime = new Date('2026-08-31T15:45:12.345Z');
    const { listOpsAudit, response } = await invokeAuditRoute(query, currentTime);

    expect(response.status).toHaveBeenCalledWith(200);
    expect(listOpsAudit).toHaveBeenCalledWith(expect.objectContaining({
      from: expectedFrom,
      to: '2026-08-31T15:45:12.345Z'
    }));
  });

  it('returns only the safe, bounded projection from the privileged read model', async () => {
    const unsafeRow = {
      ...safeRow,
      actorDisplay: `Ops\nAdmin ${'x'.repeat(100)}`
    };
    const listOpsAudit = vi.fn(async () => ({
      items: [unsafeRow] as unknown as readonly OpsAuditListItem[],
      nextCursor: 'opaque-next',
      secret: 'otpauth://totp/secret-fixture',
      sql: 'SELECT pii_fixture'
    } as unknown as { items: readonly OpsAuditListItem[]; nextCursor: string | null }));
    const { deps } = makeDeps({ privilegedAudit: { listOpsAudit: listOpsAudit as never } });

    const response = await request(createBrokerApi(deps)).get('/broker/v1/audit?limit=20');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toEqual({
      ...safeRow,
      actorDisplay: `Ops Admin ${'x'.repeat(70)}`
    });
    expect(JSON.stringify(response.body)).not.toContain('otpauth');
    expect(JSON.stringify(response.body)).not.toContain('secret-fixture');
    expect(JSON.stringify(response.body)).not.toContain('pii_fixture');
    expect(response.body.nextCursor).toBe('opaque-next');
    expect(listOpsAudit).toHaveBeenCalledTimes(1);
    expect(listOpsAudit).toHaveBeenCalledWith(expect.objectContaining({
      from: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
      to: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
      limit: 20,
      ctx: expect.objectContaining({
        principal: expect.objectContaining({ kind: 'platform_staff', authUid: 'auth-user-1' })
      })
    }));
  });

  it('rejects malformed filters and oversized pages before calling the read model', async () => {
    const { deps, listOpsAudit } = makeDeps();

    const response = await request(createBrokerApi(deps)).get('/broker/v1/audit?limit=101');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_REQUEST');
    expect(listOpsAudit).not.toHaveBeenCalled();
  });

  it('turns a malformed opaque cursor into a client error', async () => {
    const listOpsAudit = vi.fn(async () => {
      throw Object.assign(new Error('PRIVILEGED_AUDIT_CURSOR_INVALID'), {
        code: 'PRIVILEGED_AUDIT_CURSOR_INVALID'
      });
    });
    const { deps } = makeDeps({ privilegedAudit: { listOpsAudit } });

    const response = await request(createBrokerApi(deps)).get('/broker/v1/audit?after=opaque');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_REQUEST');
  });

  it('fails closed when the OM-37 read model is not wired or console_read is off', async () => {
    const unwired = makeDeps({ privilegedAudit: undefined });
    const unavailable = await request(createBrokerApi(unwired.deps)).get('/broker/v1/audit');
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.code).toBe('AUDIT_UNAVAILABLE');

    const disabled = makeDeps({ flags: { read: async () => ({ console_read: false }) } });
    const hidden = await request(createBrokerApi(disabled.deps)).get('/broker/v1/audit');
    expect(hidden.status).toBe(404);
    expect(hidden.body.code).toBe('FEATURE_DISABLED');
    expect(disabled.listOpsAudit).not.toHaveBeenCalled();
  });
});
