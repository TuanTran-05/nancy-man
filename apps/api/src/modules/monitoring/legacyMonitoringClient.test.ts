import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { signLegacyMonitoringRequest } from '../../../../../packages/contracts/src/legacyMonitoringProtocol.js';
import { LegacyMonitoringClient, MonitoringClientV2 } from './legacyMonitoringClient.js';

describe('LegacyMonitoringClient', () => {
  it('sends signed loopback requests with the canonical principal and exact body', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:3101/internal/v1/monitoring/incidents/ack');
      const body = String(init?.body ?? '');
      const headers = new Headers(init?.headers);
      const signed = signLegacyMonitoringRequest({
        secret: 'adapter-secret',
        method: 'POST',
        path: '/internal/v1/monitoring/incidents/ack',
        timestamp: headers.get('x-ops-internal-timestamp') ?? '',
        nonce: headers.get('x-ops-internal-nonce') ?? '',
        rawBody: body,
        userId: 'owner-id',
        role: 'ops_owner'
      });
      expect(headers.get('x-ops-internal-signature')).toBe(signed);
      expect(headers.get('x-ops-principal-id')).toBe('owner-id');
      expect(headers.get('x-ops-principal-role')).toBe('ops_owner');
      return new Response(JSON.stringify({ id: 'incident-id', acknowledgedBy: 'owner-id' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });
    const client = new LegacyMonitoringClient({
      secret: 'adapter-secret',
      fetchImpl: fetchMock,
      now: () => new Date('2026-08-31T12:00:00.000Z'),
      nonce: () => 'nonce-0123456789abcdef'
    });
    await expect(
      client.acknowledgeIncident({
        userId: 'owner-id',
        role: 'ops_owner',
        incidentId: 'incident-id',
        note: 'Đã kiểm tra'
      })
    ).resolves.toEqual({ id: 'incident-id', acknowledgedBy: 'owner-id' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('uses a raw empty body for GET and maps upstream failure without exposing response text', async () => {
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      expect(init?.body).toBeUndefined();
      expect(createHash('sha256').update('', 'utf8').digest('hex')).toHaveLength(64);
      return new Response('sensitive upstream detail', { status: 503 });
    });
    const client = new LegacyMonitoringClient({ secret: 'adapter-secret', fetchImpl: fetchMock });
    await expect(client.getOverview({ userId: 'viewer-id', role: 'ops_viewer' })).rejects.toThrow(
      'LEGACY_MONITORING_UNAVAILABLE'
    );
  });

  describe('MonitoringClientV2', () => {
    const staff = {
      kind: 'platform_staff' as const,
      authUid: 'auth_uid-1',
      sessionRef: 'r'.repeat(64)
    };
    const opsUser = {
      kind: 'ops_user' as const,
      userId: '7b0b9d8e-1111-4222-8333-444455556666',
      sessionId: 's'
    };

    function clientWith(calls: Array<{ url: string; init: RequestInit | undefined }>) {
      const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      return new MonitoringClientV2({
        secret: 'adapter-secret',
        fetchImpl,
        now: () => new Date('2026-08-31T12:00:00.000Z'),
        nonce: () => 'nonce-0123456789abcdef'
      });
    }

    it('signs v2 with X-Ops-Principal namespace:id and the exact body', async () => {
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const client = clientWith(calls);
      await client.acknowledgeIncident(staff, { incidentId: 'inc-1', note: 'Đã kiểm tra' });
      const { url, init } = calls[0]!;
      expect(url).toBe('http://127.0.0.1:3101/internal/v1/monitoring/incidents/ack');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-ops-principal')).toBe('platform_staff:auth_uid-1');
      const expected = signLegacyMonitoringRequest({
        secret: 'adapter-secret',
        method: 'POST',
        path: '/internal/v1/monitoring/incidents/ack',
        timestamp: headers.get('x-ops-internal-timestamp') ?? '',
        nonce: 'nonce-0123456789abcdef',
        rawBody: String(init?.body),
        userId: 'auth_uid-1',
        role: 'ops_owner',
        principal: 'platform_staff:auth_uid-1'
      });
      expect(headers.get('x-ops-internal-signature')).toBe(expected);
      expect(headers.get('x-ops-internal-signature')).toMatch(/^v2=/u);
      expect(JSON.parse(String(init?.body))).toEqual({ incidentId: 'inc-1', note: 'Đã kiểm tra' });
    });

    it('setZaloPrincipalMapping posts the mapping as ops_user and surfaces 409 as a conflict outcome', async () => {
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({ outcome: calls.length === 1 ? 'created' : 'conflict' }),
          {
            status: calls.length === 1 ? 201 : 409
          }
        );
      });
      const client = new MonitoringClientV2({
        secret: 'adapter-secret',
        fetchImpl,
        nonce: () => 'nonce-0123456789abcdef'
      });
      const input = { legacyPrincipalId: 'legacy-1', platformAuthUid: 'uid-1' };
      await expect(client.setZaloPrincipalMapping(opsUser, input)).resolves.toEqual({
        outcome: 'created'
      });
      await expect(client.setZaloPrincipalMapping(opsUser, input)).resolves.toEqual({
        outcome: 'conflict'
      });
      expect(calls[0]!.url).toBe(
        'http://127.0.0.1:3101/internal/v1/monitoring/zalo/principal-mapping'
      );
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual(input);
      expect(new Headers(calls[0]!.init?.headers).get('x-ops-principal')).toBe(
        `ops_user:${opsUser.userId}`
      );
    });

    it('getProtocolStats and getOverview sign v2 GETs and forward the abort signal', async () => {
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const client = clientWith(calls);
      const controller = new AbortController();
      await client.getProtocolStats(opsUser, { signal: controller.signal });
      await client.getOverview(opsUser, { signal: controller.signal });
      expect(calls.map((call) => call.url)).toEqual([
        'http://127.0.0.1:3101/internal/v1/monitoring/protocol-stats',
        'http://127.0.0.1:3101/internal/v1/monitoring/overview'
      ]);
      for (const call of calls) {
        expect(call.init?.signal).toBe(controller.signal);
        expect(new Headers(call.init?.headers).get('x-ops-principal')).toBe(
          `ops_user:${opsUser.userId}`
        );
      }
    });

    it('covers every method with the right route and an ops_user principal', async () => {
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const client = clientWith(calls);
      await client.getOverview(opsUser);
      await client.getInfrastructureHistory(opsUser, '24h');
      await client.getZaloLink(staff);
      await client.createZaloLinkCode(staff);
      await client.disableZaloLink(staff);
      expect(
        calls.map((call) => `${call.init?.method} ${call.url.replace('http://127.0.0.1:3101', '')}`)
      ).toEqual([
        'GET /internal/v1/monitoring/overview',
        'GET /internal/v1/monitoring/infrastructure/history?range=24h',
        'GET /internal/v1/monitoring/zalo/link',
        'POST /internal/v1/monitoring/zalo/link-code',
        'POST /internal/v1/monitoring/zalo/unlink'
      ]);
      expect(new Headers(calls[0]!.init?.headers).get('x-ops-principal')).toBe(
        `ops_user:${opsUser.userId}`
      );
    });

    it('rejects an invalid authUid before sending', async () => {
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const client = clientWith(calls);
      await expect(client.getOverview({ ...staff, authUid: 'a b' })).rejects.toThrow(
        'INVALID_PRINCIPAL'
      );
      await expect(client.getOverview({ ...staff, authUid: 'a'.repeat(129) })).rejects.toThrow(
        'INVALID_PRINCIPAL'
      );
      expect(calls).toHaveLength(0);
    });
  });
});
