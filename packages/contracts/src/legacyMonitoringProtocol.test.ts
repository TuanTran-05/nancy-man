import { describe, expect, it } from 'vitest';
import {
  BoundedNonceReplayCache,
  INTERNAL_MONITORING_PATHS,
  INTERNAL_MONITORING_V2_ONLY_PATHS,
  legacyMonitoringSignatureVersion,
  parseMonitoringPrincipal,
  MAX_INTERNAL_MONITORING_BODY_BYTES,
  signLegacyMonitoringRequest,
  verifyLegacyMonitoringRequest
} from './legacyMonitoringProtocol.js';

const request = {
  method: 'GET',
  path: '/internal/v1/monitoring/overview?scope=latest',
  timestamp: '2026-08-31T12:00:00.000Z',
  nonce: 'nonce-0123456789abcdef',
  rawBody: '',
  userId: 'owner-id',
  role: 'ops_owner' as const
};

describe('legacy monitoring protocol', () => {
  it('signs and verifies the exact method, path, body, and canonical principal', async () => {
    const signature = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...request });
    const nonces = new BoundedNonceReplayCache(10);
    await expect(
      verifyLegacyMonitoringRequest({
        secret: 'adapter-secret',
        signature,
        nonceStore: nonces,
        now: new Date('2026-08-31T12:00:29.999Z'),
        ...request
      })
    ).resolves.toEqual({ ok: true });
    await expect(
      verifyLegacyMonitoringRequest({
        secret: 'adapter-secret',
        signature,
        nonceStore: nonces,
        now: new Date('2026-08-31T12:00:29.999Z'),
        ...request
      })
    ).resolves.toEqual({ ok: false, code: 'REPLAYED_NONCE' });

    const alteredPrincipal = signLegacyMonitoringRequest({
      secret: 'adapter-secret',
      ...request,
      userId: 'other-user'
    });
    await expect(
      verifyLegacyMonitoringRequest({
        secret: 'adapter-secret',
        signature: alteredPrincipal,
        nonceStore: new BoundedNonceReplayCache(10),
        now: new Date('2026-08-31T12:00:29.999Z'),
        ...request
      })
    ).resolves.toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
  });

  it('enforces a 30-second timestamp window, exact path allowlist, and body limit', async () => {
    const signature = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...request });
    await expect(
      verifyLegacyMonitoringRequest({
        secret: 'adapter-secret',
        signature,
        nonceStore: new BoundedNonceReplayCache(10),
        now: new Date('2026-08-31T12:00:30.001Z'),
        ...request
      })
    ).resolves.toEqual({ ok: false, code: 'EXPIRED_TIMESTAMP' });
    await expect(
      verifyLegacyMonitoringRequest({
        secret: 'adapter-secret',
        signature,
        nonceStore: new BoundedNonceReplayCache(10),
        now: new Date('2026-08-31T12:00:01.000Z'),
        ...request,
        path: '/internal/v1/monitoring/not-allowed'
      })
    ).resolves.toEqual({ ok: false, code: 'PATH_NOT_ALLOWED' });
    await expect(
      verifyLegacyMonitoringRequest({
        secret: 'adapter-secret',
        signature,
        nonceStore: new BoundedNonceReplayCache(10),
        now: new Date('2026-08-31T12:00:01.000Z'),
        ...request,
        rawBody: 'x'.repeat(MAX_INTERNAL_MONITORING_BODY_BYTES + 1)
      })
    ).resolves.toEqual({ ok: false, code: 'BODY_TOO_LARGE' });
    expect(INTERNAL_MONITORING_PATHS.has('/internal/v1/monitoring/overview')).toBe(true);
  });

  it('fails closed when the bounded replay cache is full until entries expire', async () => {
    const cache = new BoundedNonceReplayCache(1);
    const now = new Date('2026-08-31T12:00:00.000Z');
    await expect(
      cache.consume('nonce-0123456789abcdef', new Date(now.getTime() + 30_000), now)
    ).resolves.toBe(true);
    await expect(
      cache.consume('nonce-fedcba9876543210', new Date(now.getTime() + 30_000), now)
    ).resolves.toBe(false);
    await expect(
      cache.consume(
        'nonce-fedcba9876543210',
        new Date(now.getTime() + 30_000),
        new Date(now.getTime() + 30_001)
      )
    ).resolves.toBe(true);
  });

  describe('protocol v2 (namespaced principal)', () => {
    const v2 = {
      ...request,
      principal: 'platform_staff:auth_uid-1' as const,
      userId: 'auth_uid-1'
    };
    const verifyOptions = () => ({
      secret: 'adapter-secret',
      nonceStore: new BoundedNonceReplayCache(10),
      now: new Date('2026-08-31T12:00:01.000Z')
    });

    it('signs v2 with a v2= signature and verifies it; v1 signatures stay v1', async () => {
      const signature = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...v2 });
      expect(signature).toMatch(/^v2=[a-f0-9]{64}$/u);
      expect(legacyMonitoringSignatureVersion(signature)).toBe(2);
      const v1 = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...request });
      expect(v1).toMatch(/^v1=/u);
      expect(legacyMonitoringSignatureVersion(v1)).toBe(1);
      expect(legacyMonitoringSignatureVersion('v3=abc')).toBeNull();
      await expect(
        verifyLegacyMonitoringRequest({ ...verifyOptions(), signature, ...v2 })
      ).resolves.toEqual({ ok: true });
      await expect(
        verifyLegacyMonitoringRequest({ ...verifyOptions(), signature: v1, ...request })
      ).resolves.toEqual({ ok: true });
    });

    it('covers the principal in the signature and refuses v1/v2 cross-use', async () => {
      const signature = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...v2 });
      // another principal under the same signature
      await expect(
        verifyLegacyMonitoringRequest({
          ...verifyOptions(),
          signature,
          ...v2,
          principal: 'platform_staff:auth_uid-2',
          userId: 'auth_uid-2'
        })
      ).resolves.toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
      // namespace swap
      await expect(
        verifyLegacyMonitoringRequest({
          ...verifyOptions(),
          signature,
          ...v2,
          principal: 'ops_user:auth_uid-1'
        })
      ).resolves.toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
      // v2 signature without a principal cannot be checked as v1 (no downgrade)
      await expect(
        verifyLegacyMonitoringRequest({ ...verifyOptions(), signature, ...request })
      ).resolves.toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
      // v1 signature re-labelled v2 fails
      const v1 = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...request });
      await expect(
        verifyLegacyMonitoringRequest({
          ...verifyOptions(),
          signature: v1.replace('v1=', 'v2='),
          ...v2
        })
      ).resolves.toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
    });

    it('requires userId to equal the principal id', async () => {
      const mismatched = { ...v2, userId: 'someone-else' };
      const signature = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...mismatched });
      await expect(
        verifyLegacyMonitoringRequest({ ...verifyOptions(), signature, ...mismatched })
      ).resolves.toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
    });

    it('parses namespaced principals: underscore and dash accepted, length <= 128', () => {
      expect(parseMonitoringPrincipal('platform_staff:abc_DEF-123')).toEqual({
        ns: 'platform_staff',
        id: 'abc_DEF-123'
      });
      expect(parseMonitoringPrincipal(`platform_staff:${'a'.repeat(128)}`)?.id).toHaveLength(128);
      expect(parseMonitoringPrincipal(`platform_staff:${'a'.repeat(129)}`)).toBeNull();
      expect(parseMonitoringPrincipal('ops_user:7b0b9d8e-1111-4222-8333-444455556666')?.ns).toBe(
        'ops_user'
      );
      for (const bad of [
        '',
        'platform_staff:',
        'other:abc',
        'platform_staff:a b',
        'platform_staff:a:b',
        'abc'
      ]) {
        expect(parseMonitoringPrincipal(bad), bad).toBeNull();
      }
    });

    it('v2-only paths are accepted only for v2', async () => {
      expect([...INTERNAL_MONITORING_V2_ONLY_PATHS].sort()).toEqual([
        '/internal/v1/monitoring/freeze-drain',
        '/internal/v1/monitoring/protocol-stats',
        '/internal/v1/monitoring/zalo/principal-mapping'
      ]);
      for (const path of INTERNAL_MONITORING_V2_ONLY_PATHS) {
        expect(INTERNAL_MONITORING_PATHS.has(path)).toBe(false);
        const signature = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...v2, path });
        await expect(
          verifyLegacyMonitoringRequest({ ...verifyOptions(), signature, ...v2, path })
        ).resolves.toEqual({ ok: true });
        const v1 = signLegacyMonitoringRequest({ secret: 'adapter-secret', ...request, path });
        await expect(
          verifyLegacyMonitoringRequest({ ...verifyOptions(), signature: v1, ...request, path })
        ).resolves.toEqual({ ok: false, code: 'PATH_NOT_ALLOWED' });
      }
    });
  });
});
