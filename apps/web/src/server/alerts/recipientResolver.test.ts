import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOpsStore } from '../storage/store.js';
import { decryptSecret } from '../security/crypto.js';
import { hashZaloChatId } from '../security/zaloLink.js';
import { resolveZaloRecipients } from './recipientResolver.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('resolveZaloRecipients (OM-17)', () => {
  it('legacy recipients still resolved', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-recipients-'));
    dirs.push(dir);
    const key = Buffer.alloc(32, 5);
    const T0 = '2026-08-23T00:00:00.000Z';
    const store = createOpsStore(join(dir, 'ops.sqlite'), () => new Date(T0), key);
    store.createZaloLinkCode({
      codeHash: 'c1',
      principalId: 'legacy-1',
      expiresAt: '2026-08-23T01:00:00.000Z',
      createdAt: T0
    });
    store.consumeZaloLink({
      codeHash: 'c1',
      chatIdHash: hashZaloChatId('chat-linked', 'secret'),
      chatIdCiphertext: 'enc-linked',
      eventId: 'e1',
      now: T0
    });
    // After a staff transfer the same chat is still delivered to exactly once.
    store.upsertPrincipalMapping({
      legacyPrincipalId: 'legacy-1',
      platformAuthUid: 'uid-1',
      approvedBy: 'cli',
      approvedAt: T0
    });
    store.createZaloLinkCode({
      codeHash: 'c2',
      principalId: 'platform_staff:uid-1',
      expiresAt: '2026-08-23T01:00:00.000Z',
      createdAt: T0
    });
    expect(
      store.consumeZaloLink({
        codeHash: 'c2',
        chatIdHash: hashZaloChatId('chat-linked', 'secret'),
        chatIdCiphertext: 'ignored',
        eventId: 'e2',
        now: T0
      }).outcome
    ).toBe('linked');

    const recipients = resolveZaloRecipients(store, key, 'secret', [
      'chat-configured',
      'chat-linked'
    ]);
    expect(recipients.map((recipient) => recipient.recipientHash).sort()).toEqual(
      [hashZaloChatId('chat-configured', 'secret'), hashZaloChatId('chat-linked', 'secret')].sort()
    );
    const configured = recipients.find(
      (recipient) => recipient.recipientHash === hashZaloChatId('chat-configured', 'secret')
    )!;
    expect(decryptSecret(configured.recipientCiphertext, key)).toBe('chat-configured');
    store.getDatabaseForBackup().close();
  });
});
