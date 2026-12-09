import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { signLegacyMonitoringRequest } from '../../../../../packages/contracts/src/legacyMonitoringProtocol.js';
import { createOpsStore } from '../storage/store.js';
import { createAuthService } from '../security/auth.js';
import { createOpsApp } from './app.js';
import { createLinkWriteBarrier } from './freezeBarrier.js';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ops-internal-http-'));
  const now = new Date('2026-08-31T12:00:00.000Z');
  const key = Buffer.alloc(32, 7);
  const store = createOpsStore(join(directory, 'ops.sqlite'), () => now);
  const auth = createAuthService({ store, dataKey: key, now: () => now });
  return { directory, store, auth, now };
}

function signedRequest(input: {
  method: 'GET' | 'POST';
  path: string;
  body?: string;
  userId?: string;
  role?: 'ops_owner' | 'ops_maintainer' | 'ops_viewer';
}) {
  const body = input.body ?? '';
  const userId = input.userId ?? 'canonical-owner-id';
  const role = input.role ?? 'ops_owner';
  const timestamp = '2026-08-31T12:00:00.000Z';
  const nonce = `nonce-${Math.random().toString(36).slice(2, 18)}`;
  const signature = signLegacyMonitoringRequest({
    secret: 'adapter-secret',
    method: input.method,
    path: input.path,
    timestamp,
    nonce,
    rawBody: body,
    userId,
    role
  });
  return {
    headers: {
      'X-Ops-Internal-Timestamp': timestamp,
      'X-Ops-Internal-Nonce': nonce,
      'X-Ops-Internal-Signature': signature,
      'X-Ops-Principal-Id': userId,
      'X-Ops-Principal-Role': role,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body
  };
}

function signedV2(input: {
  method: 'GET' | 'POST';
  path: string;
  body?: string;
  principal: string;
  role?: 'ops_owner' | 'ops_maintainer' | 'ops_viewer';
}) {
  const body = input.body ?? '';
  const role = input.role ?? 'ops_owner';
  const id = input.principal.slice(input.principal.indexOf(':') + 1);
  const timestamp = '2026-08-31T12:00:00.000Z';
  const nonce = `nonce-${Math.random().toString(36).slice(2, 18)}`;
  const signature = signLegacyMonitoringRequest({
    secret: 'adapter-secret',
    method: input.method,
    path: input.path,
    timestamp,
    nonce,
    rawBody: body,
    userId: id,
    role,
    principal: input.principal
  });
  return {
    headers: {
      'X-Ops-Internal-Timestamp': timestamp,
      'X-Ops-Internal-Nonce': nonce,
      'X-Ops-Internal-Signature': signature,
      'X-Ops-Principal': input.principal,
      'X-Ops-Principal-Id': id,
      'X-Ops-Principal-Role': role,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body
  };
}

describe('internal canonical monitoring adapter', () => {
  it('accepts only a valid signed loopback request and propagates principal to incident audit', async () => {
    const value = fixture();
    const incident = value.store.upsertIncident({
      dedupeKey: 'postgres:down',
      monitor: 'postgres',
      level: 'critical',
      state: 'open',
      recoveredAt: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
      note: null,
      safeSummary: 'Database unavailable',
      now: value.now.toISOString()
    });
    const app = createOpsApp({
      store: value.store,
      auth: value.auth,
      internalMonitoring: { secret: 'adapter-secret', now: () => value.now }
    });
    try {
      await request(app)
        .get('/internal/v1/monitoring/overview')
        .set(signedRequest({ method: 'GET', path: '/internal/v1/monitoring/overview' }).headers)
        .expect(200);
      const body = JSON.stringify({ incidentId: incident.id, note: 'Đã kiểm tra' });
      const signed = signedRequest({
        method: 'POST',
        path: '/internal/v1/monitoring/incidents/ack',
        body,
        userId: 'canonical-owner-id'
      });
      await request(app)
        .post('/internal/v1/monitoring/incidents/ack')
        .set(signed.headers)
        .send(body)
        .expect(200)
        .expect(({ body: result }) => expect(result.acknowledgedBy).toBe('canonical-owner-id'));
      expect(value.store.listAuditEvents()).toContainEqual(
        expect.objectContaining({ actorId: 'canonical-owner-id', action: 'incident_acknowledged' })
      );

      await request(app)
        .get('/internal/v1/monitoring/overview')
        .set('X-Ops-Principal-Id', 'canonical-owner-id')
        .set('X-Ops-Principal-Role', 'ops_owner')
        .expect(401);
    } finally {
      value.store.getDatabaseForBackup().close();
      rmSync(value.directory, { recursive: true, force: true });
    }
  });

  it('does not expose a cookie-only internal request and rejects altered paths', async () => {
    const value = fixture();
    const app = createOpsApp({
      store: value.store,
      auth: value.auth,
      internalMonitoring: { secret: 'adapter-secret', now: () => value.now }
    });
    try {
      await request(app)
        .get('/internal/v1/monitoring/overview')
        .set('Cookie', '__Host-ops_session=legacy-cookie')
        .expect(401);
      const signed = signedRequest({ method: 'GET', path: '/internal/v1/monitoring/overview' });
      await request(app).get('/internal/v1/monitoring/not-allowed').set(signed.headers).expect(404);
    } finally {
      value.store.getDatabaseForBackup().close();
      rmSync(value.directory, { recursive: true, force: true });
    }
  });

  describe('protocol v2', () => {
    function appFor(value: ReturnType<typeof fixture>) {
      return createOpsApp({
        store: value.store,
        auth: value.auth,
        internalMonitoring: { secret: 'adapter-secret', now: () => value.now }
      });
    }
    const cleanup = (value: ReturnType<typeof fixture>) => {
      value.store.getDatabaseForBackup().close();
      rmSync(value.directory, { recursive: true, force: true });
    };
    const openIncident = (value: ReturnType<typeof fixture>) =>
      value.store.upsertIncident({
        dedupeKey: 'postgres:down',
        monitor: 'postgres',
        level: 'critical',
        state: 'open',
        recoveredAt: null,
        acknowledgedAt: null,
        acknowledgedBy: null,
        note: null,
        safeSummary: 'Database unavailable',
        now: value.now.toISOString()
      });

    it('receiver accepts v1 and v2 signatures', async () => {
      const value = fixture();
      const app = appFor(value);
      try {
        const path = '/internal/v1/monitoring/overview';
        await request(app)
          .get(path)
          .set(signedRequest({ method: 'GET', path }).headers)
          .expect(200);
        await request(app)
          .get(path)
          .set(signedV2({ method: 'GET', path, principal: 'platform_staff:auth_uid-1' }).headers)
          .expect(200);
      } finally {
        cleanup(value);
      }
    });

    it('counts calls per day/route/version only after the signature is verified', async () => {
      const value = fixture();
      const app = appFor(value);
      try {
        const path = '/internal/v1/monitoring/overview';
        const bad = signedV2({ method: 'GET', path, principal: 'platform_staff:auth_uid-1' });
        await request(app)
          .get(path)
          .set({ ...bad.headers, 'X-Ops-Internal-Signature': `v2=${'0'.repeat(64)}` })
          .expect(401);
        await request(app).get(path).expect(401);
        expect(value.store.readInternalProtocolCalls()).toEqual([]);

        await request(app)
          .get(path)
          .set(signedRequest({ method: 'GET', path }).headers)
          .expect(200);
        const withQuery = '/internal/v1/monitoring/infrastructure/history?range=1h';
        await request(app)
          .get(withQuery)
          .set(signedRequest({ method: 'GET', path: withQuery }).headers)
          .expect(200);
        await request(app)
          .get(path)
          .set(signedV2({ method: 'GET', path, principal: 'platform_staff:auth_uid-1' }).headers)
          .expect(200);
        // a replayed (nonce-consumed) request is not counted twice
        const replay = signedV2({ method: 'GET', path, principal: 'platform_staff:auth_uid-1' });
        await request(app).get(path).set(replay.headers).expect(200);
        await request(app).get(path).set(replay.headers).expect(401);
        expect(value.store.readInternalProtocolCalls()).toEqual([
          {
            day: '2026-08-31',
            route: '/internal/v1/monitoring/infrastructure/history',
            version: 1,
            count: 1
          },
          { day: '2026-08-31', route: '/internal/v1/monitoring/overview', version: 1, count: 1 },
          { day: '2026-08-31', route: '/internal/v1/monitoring/overview', version: 2, count: 2 }
        ]);
      } finally {
        cleanup(value);
      }
    });

    it('v2 principal stored with namespace; authUid with underscore/dash accepted, length <= 128', async () => {
      const value = fixture();
      const app = appFor(value);
      try {
        const incident = openIncident(value);
        const path = '/internal/v1/monitoring/incidents/ack';
        const body = JSON.stringify({ incidentId: incident.id, note: 'Đã kiểm tra' });
        const principal = `platform_staff:${'a_B-9'.repeat(25)}`; // 125 chars of id
        const signed = signedV2({ method: 'POST', path, body, principal });
        await request(app)
          .post(path)
          .set(signed.headers)
          .send(body)
          .expect(200)
          .expect(({ body: result }) => expect(result.acknowledgedBy).toBe(principal));
        expect(value.store.listAuditEvents()).toContainEqual(
          expect.objectContaining({ actorId: principal, action: 'incident_acknowledged' })
        );
        const tooLong = signedV2({
          method: 'GET',
          path: '/internal/v1/monitoring/overview',
          principal: `platform_staff:${'a'.repeat(129)}`
        });
        await request(app).get('/internal/v1/monitoring/overview').set(tooLong.headers).expect(401);
      } finally {
        cleanup(value);
      }
    });

    it('incident ack by platform_staff records a namespaced accountId while ops_user v2 and v1 keep the plain id', async () => {
      const value = fixture();
      const app = appFor(value);
      try {
        const path = '/internal/v1/monitoring/incidents/ack';
        const ack = async (headers: Record<string, string>, body: string) => {
          const incident = openIncident(value);
          void incident;
          return request(app).post(path).set(headers).send(body);
        };
        const incident = openIncident(value);
        const bodyOf = (id: string) => JSON.stringify({ incidentId: id, note: 'ok' });
        const staffBody = bodyOf(incident.id);
        const staff = await ack(
          signedV2({ method: 'POST', path, body: staffBody, principal: 'platform_staff:uid_1' })
            .headers,
          staffBody
        );
        expect(staff.status).toBe(200);
        expect(staff.body.acknowledgedBy).toBe('platform_staff:uid_1');
        expect(value.store.getIncident(incident.id)?.acknowledgedBy).toBe('platform_staff:uid_1');
      } finally {
        cleanup(value);
      }
    });

    it('ops_user v2 principal uses the plain user id (same accountId as v1 callers)', async () => {
      const value = fixture();
      const app = appFor(value);
      try {
        const incident = openIncident(value);
        const path = '/internal/v1/monitoring/incidents/ack';
        const body = JSON.stringify({ incidentId: incident.id, note: 'ok' });
        const userId = '7b0b9d8e-1111-4222-8333-444455556666';
        await request(app)
          .post(path)
          .set(signedV2({ method: 'POST', path, body, principal: `ops_user:${userId}` }).headers)
          .send(body)
          .expect(200)
          .expect(({ body: result }) => expect(result.acknowledgedBy).toBe(userId));
      } finally {
        cleanup(value);
      }
    });

    it('rejects v2 with a missing, unsigned-swapped or inconsistent principal header', async () => {
      const value = fixture();
      const app = appFor(value);
      try {
        const path = '/internal/v1/monitoring/overview';
        const good = signedV2({ method: 'GET', path, principal: 'platform_staff:uid_1' });
        const withoutHeader: Record<string, string> = { ...good.headers };
        delete withoutHeader['X-Ops-Principal'];
        await request(app).get(path).set(withoutHeader).expect(401);
        await request(app)
          .get(path)
          .set({ ...good.headers, 'X-Ops-Principal': 'platform_staff:uid_2' })
          .expect(401);
        await request(app)
          .get(path)
          .set({ ...good.headers, 'X-Ops-Principal': 'ops_user:uid_1' })
          .expect(401);
        await request(app)
          .get(path)
          .set({ ...good.headers, 'X-Ops-Principal-Id': 'uid_2' })
          .expect(401);
        await request(app)
          .get(path)
          .set({ ...good.headers, 'X-Ops-Principal': 'garbage' })
          .expect(401);
        expect(value.store.readInternalProtocolCalls()).toEqual([]);
      } finally {
        cleanup(value);
      }
    });

    it('serves protocol-stats to v2 only', async () => {
      const value = fixture();
      const app = appFor(value);
      try {
        const overview = '/internal/v1/monitoring/overview';
        await request(app)
          .get(overview)
          .set(signedRequest({ method: 'GET', path: overview }).headers)
          .expect(200);
        const path = '/internal/v1/monitoring/protocol-stats';
        await request(app)
          .get(path)
          .set(signedRequest({ method: 'GET', path }).headers)
          .expect(404);
        const response = await request(app)
          .get(path)
          .set(signedV2({ method: 'GET', path, principal: 'platform_staff:uid_1' }).headers)
          .expect(200);
        expect(response.body.rows).toContainEqual({
          day: '2026-08-31',
          route: overview,
          version: 1,
          count: 1
        });
        expect(response.body.rows).toContainEqual({
          day: '2026-08-31',
          route: path,
          version: 2,
          count: 1
        });
      } finally {
        cleanup(value);
      }
    });
  });

  describe('POST /internal/v1/monitoring/zalo/principal-mapping (OM-17)', () => {
    const path = '/internal/v1/monitoring/zalo/principal-mapping';
    const zaloConfig = {
      botToken: 'b',
      webhookSecret: 'w'.repeat(32),
      linkCodePepper: 'p'.repeat(32),
      chatHashSecret: 'h'.repeat(32),
      recipientKey: Buffer.alloc(32, 8),
      timeoutMs: 5000,
      linkTtlSeconds: 600
    };
    function mappingApp() {
      const value = fixture();
      const app = createOpsApp({
        store: value.store,
        auth: value.auth,
        zalo: { store: value.store, auth: value.auth, config: zaloConfig, now: () => value.now },
        internalMonitoring: { secret: 'adapter-secret', now: () => value.now }
      });
      return { ...value, app };
    }
    const body = JSON.stringify({ legacyPrincipalId: 'legacy-1', platformAuthUid: 'uid-1' });

    it('writes the mapping for a v2 ops_user principal and audits it with the server-derived approver', async () => {
      const value = mappingApp();
      try {
        await request(value.app)
          .post(path)
          .set(signedV2({ method: 'POST', path, body, principal: 'ops_user:cli-1' }).headers)
          .send(body)
          .expect(201, { outcome: 'created' });
        expect(value.store.getPrincipalMapping('legacy-1')).toMatchObject({
          platformAuthUid: 'uid-1',
          approvedBy: 'ops_user:cli-1'
        });
        expect(value.store.listAuditEvents()).toContainEqual(
          expect.objectContaining({ action: 'zalo_principal_mapping_created', actorId: 'cli-1' })
        );
        await request(value.app)
          .post(path)
          .set(signedV2({ method: 'POST', path, body, principal: 'ops_user:cli-1' }).headers)
          .send(body)
          .expect(200, { outcome: 'unchanged' });
        const other = JSON.stringify({ legacyPrincipalId: 'legacy-1', platformAuthUid: 'uid-2' });
        await request(value.app)
          .post(path)
          .set(signedV2({ method: 'POST', path, body: other, principal: 'ops_user:cli-1' }).headers)
          .send(other)
          .expect(409);
      } finally {
        value.store.getDatabaseForBackup().close();
        rmSync(value.directory, { recursive: true, force: true });
      }
    });

    it('rejects v1, platform_staff principals, non-owner roles and malformed bodies', async () => {
      const value = mappingApp();
      try {
        await request(value.app)
          .post(path)
          .set(signedRequest({ method: 'POST', path, body }).headers)
          .send(body)
          .expect(404);
        await request(value.app)
          .post(path)
          .set(signedV2({ method: 'POST', path, body, principal: 'platform_staff:uid-9' }).headers)
          .send(body)
          .expect(403);
        await request(value.app)
          .post(path)
          .set(
            signedV2({
              method: 'POST',
              path,
              body,
              principal: 'ops_user:cli-1',
              role: 'ops_viewer'
            }).headers
          )
          .send(body)
          .expect(403);
        const bad = JSON.stringify({ legacyPrincipalId: '', platformAuthUid: 'uid 1', extra: 1 });
        await request(value.app)
          .post(path)
          .set(signedV2({ method: 'POST', path, body: bad, principal: 'ops_user:cli-1' }).headers)
          .send(bad)
          .expect(400);
        expect(value.store.getPrincipalMapping('legacy-1')).toBeUndefined();
      } finally {
        value.store.getDatabaseForBackup().close();
        rmSync(value.directory, { recursive: true, force: true });
      }
    });
  });

  it('freeze-drain returns the barrier snapshot (fresh state, inflight) to a v2-signed request, unknown without a barrier', async () => {
    const value = fixture();
    const barrier = createLinkWriteBarrier({
      readState: async () => ({ state: 'on', since: '2026-12-09T10:00:00.000Z' })
    });
    const zalo = { store: value.store, auth: value.auth, config: {} as never, freeze: barrier };
    const withBarrier = createOpsApp({
      store: value.store,
      auth: value.auth,
      zalo,
      internalMonitoring: { secret: 'adapter-secret', now: () => value.now }
    });
    const without = createOpsApp({
      store: value.store,
      auth: value.auth,
      internalMonitoring: { secret: 'adapter-secret', now: () => value.now }
    });
    try {
      const path = '/internal/v1/monitoring/freeze-drain';
      const cli = () => signedV2({ method: 'GET', path, principal: 'ops_user:edutrack-ops-cli' }).headers;
      await request(withBarrier)
        .get(path)
        .set(cli())
        .expect(200, { state: 'on', since: '2026-12-09T10:00:00.000Z', inflight: 0 });
      await request(without)
        .get(path)
        .set(cli())
        .expect(200, { state: 'unknown', since: null, inflight: 0 });
      // v2 only: a v1 (man) signature never reaches it
      await request(withBarrier)
        .get(path)
        .set(signedRequest({ method: 'GET', path }).headers)
        .expect(404);
      await request(withBarrier).get(path).expect(401);
    } finally {
      value.store.getDatabaseForBackup().close();
      rmSync(value.directory, { recursive: true, force: true });
    }
  });
});
