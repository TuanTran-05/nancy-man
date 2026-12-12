import { describe, expect, it, vi } from 'vitest';

import { createLazyOpsAlertRuntime, createOpsAlertRuntime } from './opsAlertRuntime.js';
import type { OpsAlertRecipientVerifier } from '../outbox/opsAlertRecipientVerifier.js';
import type { SafeAlert } from '../channels/safeAlert.js';

const environment = {
  OPS_ALERT_CHANNEL: 'zalo',
  OPS_ALERT_ZALO_ENDPOINT: 'https://openapi.zalo.me/v3.0/oa/message/cs',
  OPS_ALERT_ZALO_ACCESS_TOKEN_REFERENCE: 'zalo-access-token',
  OPS_ALERT_VERIFIER_SOCKET_PATH: '/run/edutrack-ops/alert-recipient-verifier.sock',
  OPS_SECRET_DIRECTORY: '/run/edutrack-ops/secrets'
};

const alert: SafeAlert = {
  severity: 'critical',
  issueId: 'ISS_01K3ZABCDEF0123456789ABCDE',
  title: 'Database unavailable',
  service: 'edutrack-api',
  release: 'unknown',
  occurrenceCount: 1,
  firstSeenAt: new Date('2026-08-22T08:00:00.000Z'),
  lastSeenAt: new Date('2026-08-22T08:00:00.000Z'),
  issueUrl: 'https://man.thienuy.edu.vn/issues/ISS_01K3ZABCDEF0123456789ABCDE'
};

const readyVerifier: OpsAlertRecipientVerifier = {
  listCurrentAdminRecipients: async () => ({ status: 'available', recipients: [] }),
  authorizeForSend: async () => ({ status: 'revoked' })
};

describe('createLazyOpsAlertRuntime', () => {
  it('does not create the sender runtime until its feature gate is enabled', async () => {
    const runtime = { send: vi.fn() };
    const create = vi.fn(async () => runtime);
    const getRuntime = createLazyOpsAlertRuntime(create);

    await expect(getRuntime(false)).resolves.toBeUndefined();
    expect(create).not.toHaveBeenCalled();

    await expect(getRuntime(true)).resolves.toBe(runtime);
    await expect(getRuntime(true)).resolves.toBe(runtime);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('createOpsAlertRuntime', () => {
  it('fails before runtime starts when the verifier socket is not ready', async () => {
    const verifier: OpsAlertRecipientVerifier = {
      ...readyVerifier,
      listCurrentAdminRecipients: async () => ({
        status: 'unavailable',
        reasonCode: 'VERIFIER_UNAVAILABLE'
      })
    };
    await expect(
      createOpsAlertRuntime(environment, {
        resolveSecret: async () => 'test-token',
        verifier
      })
    ).rejects.toThrow('NOTIFIER_ALERT_VERIFIER_UNAVAILABLE');
  });

  it('fails startup if the Zalo access token reference cannot be resolved', async () => {
    await expect(
      createOpsAlertRuntime(environment, {
        resolveSecret: async () => null,
        verifier: readyVerifier
      })
    ).rejects.toThrow('NOTIFIER_ALERT_CONFIG_INVALID');
  });

  it('uses the Zalo fetch stub once after readiness and never contacts a provider at startup', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ message_id: 'stub-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
    );
    const runtime = await createOpsAlertRuntime(environment, {
      resolveSecret: async (reference) => {
        expect(reference).toBe('zalo-access-token');
        return 'test-token';
      },
      verifier: readyVerifier,
      fetch
    });
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      runtime.send(alert, 'chat-reference-memory-only', new AbortController().signal)
    ).resolves.toEqual({ receiptId: 'stub-1' });
    expect(fetch).toHaveBeenCalledTimes(1);
    const request = fetch.mock.calls[0]?.[1];
    expect(request?.method).toBe('POST');
    expect(String(request?.body)).toContain('chat-reference-memory-only');
  });
});
