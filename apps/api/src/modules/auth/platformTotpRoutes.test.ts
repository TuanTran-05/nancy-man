import { createHash } from 'node:crypto';

import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createBrokerApi } from '../../broker/brokerApp.js';
import type { WriteAdmission } from '../../runtime/freezeGate.js';
import type { PlatformTotpRouteDependencies } from './platformTotpRoutes.js';

const now = new Date('2026-12-12T02:00:15.000Z');
const cookieToken = 'opaque token/with+symbols';
const goodCookie = `edutrack_session=${encodeURIComponent(cookieToken)}`;

function routeDependencies(overrides: Partial<PlatformTotpRouteDependencies> = {}) {
  const verifyStaffCookie = vi.fn(async () => ({
    authUid: 'auth-admin-1',
    sid: 'platform-session-1',
    active: true,
    isAdmin: true,
    deadline: new Date(now.getTime() + 10 * 60_000),
    mustChangePassword: false
  }));
  const readSystemGate = vi.fn(async () => ({
    freeze: false,
    maintenance_on: false,
    maintenance_generation: 12n,
    session_pass_valid: false
  }));
  const admission: WriteAdmission = async ({ work }) =>
    work('reserved', { setSubjectRef: async () => undefined });
  const grants = {
    status: vi.fn(async () => ({ enrolled: true, generation: 2, rotatePending: false })),
    issuePlatformGrant: vi.fn(async () => ({
      challengeId: 'e4d48488-7d0f-47f0-8f1b-e9e112ff8cc1',
      expiresAt: new Date(now.getTime() + 120_000).toISOString(),
      subject: {
        capability: 'variables_reveal' as const,
        targetKey: 'inventory',
        subjectDigest: 'a'.repeat(64)
      },
      targetLabel: 'Variables inventory'
    })),
    requestRotate: vi.fn(async () => ({ requested: true, expiresAt: new Date(now.getTime() + 120_000).toISOString() }))
  };
  return {
    verifyStaffCookie,
    readSystemGate,
    admission,
    flags: { read: async () => ({ totp: true }) },
    grants,
    now: () => now,
    ...overrides
  } as PlatformTotpRouteDependencies & { grants: typeof grants; verifyStaffCookie: typeof verifyStaffCookie; readSystemGate: typeof readSystemGate };
}

function buildApp(dependencies: PlatformTotpRouteDependencies, authorize = vi.fn(async () => ({
  ok: false as const,
  status: 401 as const,
  code: 'ASSERTION_INVALID'
}))) {
  const app = createBrokerApi({
    authorize,
    flags: dependencies.flags,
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
    identities: { upsert: async () => undefined },
    platformTotp: dependencies
  });
  // Broker API mounts the direct router on the same 3103 listener; this assertion authorizer must not gate it.
  return { app, authorize };
}

function postHeaders(cookie = goodCookie) {
  return {
    Cookie: cookie,
    Origin: 'https://vps.thienuy.edu.vn',
    'Sec-Fetch-Site': 'same-origin',
    'Content-Type': 'application/json'
  };
}

describe('direct broker TOTP routes', () => {
  it('GET status accepts the staff cookie without Origin and returns no factor material', async () => {
    const deps = routeDependencies();
    const { app } = buildApp(deps);
    const response = await request(app)
      .get('/ops-auth/v1/totp/status')
      .set('Cookie', goodCookie)
      .set('Sec-Fetch-Site', 'same-origin');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ enrolled: true, generation: 2, rotatePending: false });
    expect(JSON.stringify(response.body)).not.toMatch(/secret|otpauth|seed|grant/i);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(deps.verifyStaffCookie).toHaveBeenCalledWith(
      createHash('sha256').update(cookieToken, 'utf8').digest('hex')
    );
    expect(deps.readSystemGate).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown paths closed and known paths method-exact', async () => {
    const deps = routeDependencies();
    const { app } = buildApp(deps);
    const unknown = await request(app).get('/ops-auth/v1/totp/extra').set('Cookie', goodCookie);
    const wrongStatusMethod = await request(app).post('/ops-auth/v1/totp/status').set(postHeaders()).send({});
    const wrongMutationMethod = await request(app).get('/ops-auth/v1/step-up').set('Cookie', goodCookie);

    expect(unknown.status).toBe(404);
    expect(wrongStatusMethod.status).toBe(405);
    expect(wrongStatusMethod.headers.allow).toBe('GET');
    expect(wrongMutationMethod.status).toBe(405);
    expect(wrongMutationMethod.headers.allow).toBe('POST');
  });

  it('uses cookie verification directly and never falls through the Platform assertion authorizer', async () => {
    const deps = routeDependencies();
    const { app, authorize } = buildApp(deps);
    const response = await request(app)
      .post('/ops-auth/v1/step-up')
      .set(postHeaders())
      .send({
        phase: 'begin',
        subject: {
          capability: 'variables_reveal',
          targetKey: 'inventory',
          subjectDigest: 'b'.repeat(64)
        }
      });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      challengeId: expect.any(String),
      subject: { subjectDigest: 'a'.repeat(64) },
      targetLabel: 'Variables inventory'
    });
    expect(deps.admission).toBeDefined();
    expect(deps.grants.issuePlatformGrant).toHaveBeenCalledWith(
      expect.objectContaining({ sid: 'platform-session-1', maintenanceGeneration: 12n }),
      expect.objectContaining({ phase: 'begin' }),
      { clientIp: expect.any(String) }
    );
    expect(authorize).not.toHaveBeenCalled();
  });

  it('rejects cross-site, missing-Origin, and non-JSON mutations before admission', async () => {
    const deps = routeDependencies();
    const { app } = buildApp(deps);
    const crossSite = await request(app)
      .post('/ops-auth/v1/step-up')
      .set({ ...postHeaders(), 'Sec-Fetch-Site': 'cross-site' })
      .send({ phase: 'begin', subject: {} });
    const wrongOrigin = await request(app)
      .post('/ops-auth/v1/totp/rotate')
      .set({ ...postHeaders(), Origin: 'https://esp.thienuy.edu.vn' })
      .send({ code: '123456' });
    const missingOrigin = await request(app)
      .post('/ops-auth/v1/totp/rotate')
      .set({ Cookie: goodCookie, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' })
      .send({ code: '123456' });
    const wrongMediaType = await request(app)
      .post('/ops-auth/v1/totp/rotate')
      .set({ Cookie: goodCookie, Origin: 'https://vps.thienuy.edu.vn', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'text/plain' })
      .send('{"code":"123456"}');

    expect([crossSite.status, wrongOrigin.status, missingOrigin.status, wrongMediaType.status]).toEqual([403, 403, 403, 415]);
    expect(deps.grants.issuePlatformGrant).not.toHaveBeenCalled();
    expect(deps.grants.requestRotate).not.toHaveBeenCalled();
  });

  it('rejects malformed, duplicate, ESP, and Bearer credentials without calling the verifier', async () => {
    const deps = routeDependencies();
    const { app } = buildApp(deps);
    const responses = await Promise.all([
      request(app).get('/ops-auth/v1/totp/status').set('Cookie', 'edutrack_session=%E0%A4%A'),
      request(app).get('/ops-auth/v1/totp/status').set('Cookie', `${goodCookie}; ${goodCookie}`),
      request(app).get('/ops-auth/v1/totp/status').set('Cookie', `esp_session=${encodeURIComponent(cookieToken)}`),
      request(app).get('/ops-auth/v1/totp/status').set('Cookie', goodCookie).set('Authorization', 'Bearer token')
    ]);

    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401]);
    expect(deps.verifyStaffCookie).not.toHaveBeenCalled();
  });

  it('rejects role, password, expiry, and maintenance failures before grant issuance', async () => {
    const cases = [
      { verification: { isAdmin: false }, expected: 403 },
      { verification: { mustChangePassword: true }, expected: 403 },
      { verification: { deadline: new Date(now.getTime() - 1) }, expected: 401 }
    ] as const;
    for (const testCase of cases) {
      const deps = routeDependencies();
      deps.verifyStaffCookie.mockResolvedValueOnce({
        authUid: 'auth-admin-1',
        sid: 'platform-session-1',
        active: true,
        isAdmin: true,
        deadline: new Date(now.getTime() + 10 * 60_000),
        mustChangePassword: false,
        ...testCase.verification
      });
      const { app } = buildApp(deps);
      const response = await request(app).get('/ops-auth/v1/totp/status').set('Cookie', goodCookie);
      expect(response.status).toBe(testCase.expected);
      expect(deps.grants.status).not.toHaveBeenCalled();
    }

    const maintenance = routeDependencies();
    maintenance.readSystemGate.mockResolvedValueOnce({
      freeze: false,
      maintenance_on: true,
      maintenance_generation: 12n,
      session_pass_valid: false
    });
    const response = await request(buildApp(maintenance).app)
      .get('/ops-auth/v1/totp/status')
      .set('Cookie', goodCookie);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('MAINTENANCE_PASS_REQUIRED');
    expect(maintenance.grants.status).not.toHaveBeenCalled();
  });

  it('fails closed when flags, cookie verification, gate reads, or write admission fail', async () => {
    const disabled = routeDependencies({ flags: { read: async () => ({ totp: false }) } });
    expect((await request(buildApp(disabled).app).get('/ops-auth/v1/totp/status').set('Cookie', goodCookie)).status).toBe(503);

    const verifierFailure = routeDependencies({ verifyStaffCookie: vi.fn(async () => { throw new Error('db'); }) });
    expect((await request(buildApp(verifierFailure).app).get('/ops-auth/v1/totp/status').set('Cookie', goodCookie)).status).toBe(503);

    const gateFailure = routeDependencies({ readSystemGate: vi.fn(async () => { throw new Error('db'); }) });
    expect((await request(buildApp(gateFailure).app).get('/ops-auth/v1/totp/status').set('Cookie', goodCookie)).status).toBe(503);

    const frozen = routeDependencies({
      admission: (async () => { throw Object.assign(new Error('frozen'), { code: 'GLOBAL_WRITE_FREEZE' }); }) as WriteAdmission
    });
    const frozenResponse = await request(buildApp(frozen).app)
      .post('/ops-auth/v1/totp/rotate')
      .set(postHeaders())
      .send({ code: '123456' });
    expect(frozenResponse.status).toBe(503);
    expect(frozenResponse.body.code).toBe('GLOBAL_WRITE_FREEZE');
    expect(frozen.grants.requestRotate).not.toHaveBeenCalled();
  });
});
