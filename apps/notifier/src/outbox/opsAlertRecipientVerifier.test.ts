import { createServer, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  createPostgresPlatformAdminVerifier,
  createOpsAlertRecipientVerifierService,
  createUnixSocketOpsAlertRecipientVerifier,
  PlatformPrincipalUnmappedError,
  type OpsAlertLinkRecord
} from './opsAlertRecipientVerifier.js';

const identity = {
  principalNs: 'platform_staff' as const,
  principalId: 'auth-1',
  linkGeneration: 7
};

describe('OpsAlertRecipientVerifier', () => {
  it('returns the complete Platform-admin list without exposing recipient data', async () => {
    const links: OpsAlertLinkRecord[] = [
      {
        linkId: 'link-platform',
        principalNs: 'platform_staff',
        principalId: 'auth-1',
        linkGeneration: 7,
        active: true,
        recipientCiphertext: 'ciphertext-only'
      },
      {
        linkId: 'legacy-link',
        principalNs: 'ops_user',
        principalId: '42',
        linkGeneration: 0,
        active: true,
        recipientCiphertext: 'legacy-ciphertext'
      }
    ];
    const service = createOpsAlertRecipientVerifierService({
      linkSource: {
        listActiveZaloLinks: async () => links,
        findActiveZaloLink: async (value) =>
          links.find(
            (link) =>
              link.active &&
              link.principalNs === value.principalNs &&
              link.principalId === value.principalId &&
              link.linkGeneration === value.linkGeneration
          ) ?? null,
      },
      platformAdminVerifier: { verifyAdmin: async () => true },
      decryptRecipient: async () => 'chat-reference'
    });

    const result = await service.listCurrentAdminRecipients();
    expect(result).toEqual({ status: 'unavailable', reasonCode: 'LEGACY_LINK_IDENTITY' });
    expect(JSON.stringify(result)).not.toContain('ciphertext');
    expect(JSON.stringify(result)).not.toContain('auth-1');
  });

  it('returns a recipient reference only after exact identity and current-admin checks', async () => {
    const link: OpsAlertLinkRecord = {
      linkId: 'link-platform',
      principalNs: 'platform_staff',
      principalId: identity.principalId,
      linkGeneration: identity.linkGeneration,
      active: true,
      recipientCiphertext: 'ciphertext-only'
    };
    let isAdmin = true;
    const service = createOpsAlertRecipientVerifierService({
      linkSource: {
        listActiveZaloLinks: async () => [link],
        findActiveZaloLink: async () => link,
      },
      platformAdminVerifier: { verifyAdmin: async () => isAdmin },
      decryptRecipient: async () => 'chat-reference'
    });

    await expect(service.authorizeForSend(identity)).resolves.toEqual({
      status: 'allowed',
      recipientReference: 'chat-reference'
    });
    isAdmin = false;
    await expect(service.authorizeForSend(identity)).resolves.toEqual({ status: 'revoked' });
    await expect(
      service.authorizeForSend({
        ...identity,
        principalNs: 'ops_user'
      } as unknown as typeof identity)
    ).resolves.toEqual({ status: 'unavailable', reasonCode: 'IDENTITY_INVALID' });
  });

  it('rejects a stale link generation before decrypting its recipient', async () => {
    const staleLink: OpsAlertLinkRecord = {
      linkId: 'link-platform',
      principalNs: 'platform_staff',
      principalId: identity.principalId,
      linkGeneration: identity.linkGeneration + 1,
      active: true,
      recipientCiphertext: 'ciphertext-only'
    };
    const decryptRecipient = vi.fn(async () => 'must-not-be-returned');
    const service = createOpsAlertRecipientVerifierService({
      linkSource: {
        listActiveZaloLinks: async () => [staleLink],
        findActiveZaloLink: async () => staleLink,
      },
      platformAdminVerifier: { verifyAdmin: async () => true },
      decryptRecipient
    });

    await expect(service.authorizeForSend(identity)).resolves.toEqual({ status: 'revoked' });
    expect(decryptRecipient).not.toHaveBeenCalled();
  });

  it('lists only linked active Platform admins and omits ciphertext and profile fields', async () => {
    const links: OpsAlertLinkRecord[] = [
      {
        linkId: 'link-admin',
        principalNs: 'platform_staff',
        principalId: 'auth-admin',
        linkGeneration: 3,
        active: true,
        recipientCiphertext: 'cipher-admin'
      },
      {
        linkId: 'link-demoted',
        principalNs: 'platform_staff',
        principalId: 'auth-demoted',
        linkGeneration: 2,
        active: true,
        recipientCiphertext: 'cipher-demoted'
      }
    ];
    const verified: string[] = [];
    const service = createOpsAlertRecipientVerifierService({
      linkSource: {
        listActiveZaloLinks: async () => links,
        findActiveZaloLink: async () => links[0] ?? null,
      },
      platformAdminVerifier: {
        verifyAdmin: async (authUid) => {
          verified.push(authUid);
          return authUid === 'auth-admin';
        }
      },
      decryptRecipient: async () => 'chat-reference'
    });

    const result = await service.listCurrentAdminRecipients();
    expect(result).toEqual({
      status: 'available',
      recipients: [{ principalNs: 'platform_staff', principalId: 'auth-admin', linkGeneration: 3 }]
    });
    expect(verified).toEqual(['auth-admin', 'auth-demoted']);
    expect(JSON.stringify(result)).not.toContain('cipher');
    expect(JSON.stringify(result)).not.toContain('chat-reference');
    expect(JSON.stringify(result)).not.toMatch(/displayName|email|phone/iu);
  });

  it('returns unavailable for a Platform UID that the helper cannot map instead of treating it as revoked', async () => {
    const link: OpsAlertLinkRecord = {
      linkId: 'unmapped-link',
      principalNs: 'platform_staff',
      principalId: 'unknown-auth-uid',
      linkGeneration: 8,
      active: true,
      recipientCiphertext: 'ciphertext'
    };
    const service = createOpsAlertRecipientVerifierService({
      linkSource: {
        listActiveZaloLinks: async () => [link],
        findActiveZaloLink: async () => link,
      },
      platformAdminVerifier: {
        verifyAdmin: async () => {
          throw new PlatformPrincipalUnmappedError();
        }
      },
      decryptRecipient: async () => 'chat-reference'
    });

    await expect(service.listCurrentAdminRecipients()).resolves.toEqual({
      status: 'unavailable',
      reasonCode: 'LEGACY_LINK_IDENTITY'
    });
  });

  it('speaks the bounded newline UDS protocol and fails closed on a dropped socket', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om28-verifier-'));
    const socketPath = join(directory, 'verifier.sock');
    let server: ReturnType<typeof createServer> | undefined;
    try {
      server = createServer((socket: Socket) => {
        socket.once('data', (data) => {
          const request = JSON.parse(data.toString('utf8')) as { id: string; operation: string };
          socket.end(
            `${JSON.stringify({
              version: 1,
              id: request.id,
              ...(request.operation === 'authorizeForSend'
                ? { status: 'allowed', recipientReference: 'one-use-reference' }
                : { status: 'available', recipients: [identity] })
            })}\n`
          );
        });
      });
      await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
      const verifier = createUnixSocketOpsAlertRecipientVerifier({ socketPath, timeoutMs: 200 });
      await expect(verifier.listCurrentAdminRecipients()).resolves.toEqual({
        status: 'available',
        recipients: [identity]
      });
      await expect(verifier.authorizeForSend(identity)).resolves.toEqual({
        status: 'allowed',
        recipientReference: 'one-use-reference'
      });
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
      await expect(verifier.listCurrentAdminRecipients()).resolves.toEqual({
        status: 'unavailable',
        reasonCode: 'VERIFIER_UNAVAILABLE'
      });
    } finally {
      if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses only the PM-C helper and checks EXECUTE readiness without table reads', async () => {
    const calls: Array<{ sql: string; parameters?: readonly unknown[] }> = [];
    const database = {
      query: async <T>(sql: string, parameters?: readonly unknown[]) => {
        calls.push({ sql, parameters });
        if (sql.includes('has_function_privilege')) {
          return { rows: [{ function_exists: true, can_execute: true }] as T[] };
        }
        return { rows: [{ active: true, is_admin: true }] as T[] };
      }
    };
    const verifier = createPostgresPlatformAdminVerifier(database);
    await verifier.assertReady();
    await expect(verifier.verifyAdmin('auth-1')).resolves.toBe(true);
    expect(calls[0]?.sql).toContain('ops_bridge.verify_admin_for_alert(text)');
    expect(calls[1]?.sql).toContain('ops_bridge.verify_admin_for_alert($1::text)');
    expect(calls[1]?.parameters).toEqual(['auth-1']);
    expect(calls.map((call) => call.sql).join('\n')).not.toMatch(
      /FROM\s+(?:ops_users|accounts)\b/iu
    );
  });
});
