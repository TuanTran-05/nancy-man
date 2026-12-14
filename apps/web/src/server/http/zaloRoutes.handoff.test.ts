import { mkdtempSync, rmSync } from 'node:fs';
import express from 'express';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuthService } from '../security/auth.js';
import { hashZaloChatId, hashZaloLinkCode } from '../security/zaloLink.js';
import { createOpsStore } from '../storage/store.js';
import { createOpsApp } from './app.js';

// OM-17: webhook side of the in-place link ownership transfer (zaloRoutes.test.ts is created by OM-19b).
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const NOW = new Date('2026-08-23T00:10:00.000Z');
const config = {
  botToken: 'bot-secret',
  webhookSecret: 'w'.repeat(32),
  linkCodePepper: 'p'.repeat(32),
  chatHashSecret: 'h'.repeat(32),
  recipientKey: Buffer.alloc(32, 8),
  timeoutMs: 5000,
  linkTtlSeconds: 600
};

function fixture(extra: { linkCutoverAt?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-zalo-handoff-'));
  dirs.push(dir);
  const store = createOpsStore(join(dir, 'ops.sqlite'), () => NOW, Buffer.alloc(32, 8));
  const auth = createAuthService({ store, dataKey: Buffer.alloc(32, 7), now: () => NOW });
  const sent: string[] = [];
  const app = createOpsApp({
    store,
    auth,
    zalo: {
      store,
      auth,
      config: { ...config, ...extra },
      now: () => NOW,
      confirmationSender: async (_config, text) => {
        sent.push(text);
        return { messageId: 'm' };
      }
    }
  });
  const hash = (code: string) => hashZaloLinkCode(code, config.linkCodePepper);
  const link = (code: string, principalId: string, createdAt = '2026-08-23T00:05:00.000Z') =>
    store.createZaloLinkCode({
      codeHash: hash(code),
      principalId,
      expiresAt: '2026-08-23T01:00:00.000Z',
      createdAt
    });
  const webhook = (text: string, messageId: string) =>
    request(app)
      .post('/api/zalo-bot/webhook')
      .set('x-bot-api-secret-token', config.webhookSecret)
      .send({
        event_name: 'message.text.received',
        message: {
          from: { id: 'u' },
          chat: { id: 'chat-1', chat_type: 'PRIVATE' },
          text,
          message_id: messageId
        }
      });
  return { store, sent, link, webhook, hash, app };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

function seedLegacy(f: ReturnType<typeof fixture>) {
  f.link('LEGACY0001', 'legacy-1');
  f.store.consumeZaloLink({
    codeHash: f.hash('LEGACY0001'),
    chatIdHash: hashZaloChatId('chat-1', config.chatHashSecret),
    chatIdCiphertext: 'orig',
    eventId: 'seed',
    now: '2026-08-23T00:06:00.000Z'
  });
}

describe('zalo webhook ownership handoff (OM-17)', () => {
  it('deduplicates the same link update through the man URL and the VPS ingress alias', async () => {
    const f = fixture();
    f.link('QUEUEOM52', 'ops-user-1');

    // Isolated nginx fixture: the Platform snippet forwards the VPS location URI to this
    // unchanged Ops handler URI. The two requests share the provider update/message id.
    const nginxFixture = express();
    nginxFixture.post('/ops-hooks/zalo-bot', (request, response, next) => {
      request.url = '/api/zalo-bot/webhook';
      f.app(request, response, next);
    });
    nginxFixture.use(f.app);
    const payload = {
      event_name: 'message.text.received',
      message: {
        from: { id: 'u' },
        chat: { id: 'chat-1', chat_type: 'PRIVATE' },
        text: '/link QUEUEOM52',
        message_id: 'om52-same-provider-update'
      }
    };

    await request(f.app)
      .post('/api/zalo-bot/webhook')
      .set('x-bot-api-secret-token', config.webhookSecret)
      .send(payload)
      .expect(200, { success: true });
    await request(nginxFixture)
      .post('/ops-hooks/zalo-bot')
      .set('x-bot-api-secret-token', config.webhookSecret)
      .send(payload)
      .expect(200, { success: true });
    await flush();

    const database = f.store.getDatabaseForBackup();
    expect(database.prepare('SELECT COUNT(*) AS count FROM zalo_links').get()).toEqual({ count: 1 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM zalo_webhook_events').get()).toEqual({ count: 1 });
    expect(f.sent).toHaveLength(1);
  });

  it('transfers a legacy link to the mapped platform staff and confirms', async () => {
    const f = fixture();
    seedLegacy(f);
    f.store.upsertPrincipalMapping({
      legacyPrincipalId: 'legacy-1',
      platformAuthUid: 'uid-1',
      approvedBy: 'ops_user:cli',
      approvedAt: '2026-08-23T00:00:00.000Z'
    });
    f.link('STAFFCODE1', 'platform_staff:uid-1');
    await f.webhook('/link STAFFCODE1', 'm1').expect(200, { success: true });
    await flush();
    expect(f.store.getZaloLinkStatus('platform_staff:uid-1')).toBeDefined();
    expect(f.store.getZaloLinkStatus('legacy-1')).toBeUndefined();
    expect(f.store.listAuditEvents()).toContainEqual(
      expect.objectContaining({ action: 'zalo_link_transferred', actorId: 'platform_staff:uid-1' })
    );
    expect(f.sent).toHaveLength(1);
  });

  it('tells the user to unlink first when the platform principal already has a link', async () => {
    const f = fixture();
    seedLegacy(f);
    f.store.upsertPrincipalMapping({
      legacyPrincipalId: 'legacy-1',
      platformAuthUid: 'uid-1',
      approvedBy: 'ops_user:cli',
      approvedAt: '2026-08-23T00:00:00.000Z'
    });
    f.store
      .getDatabaseForBackup()
      .prepare(
        "INSERT INTO zalo_links (principal_id, chat_id_hash, chat_id_ciphertext, linked_at, last_seen_at, principal_ns) VALUES ('platform_staff:uid-1', 'other', 'x', 'a', 'a', 'platform_staff')"
      )
      .run();
    f.link('STAFFCODE1', 'platform_staff:uid-1');
    await f.webhook('/link STAFFCODE1', 'm1').expect(200);
    await flush();
    expect(f.sent).toEqual(['Tài khoản đã có liên kết khác — gỡ liên kết hiện tại trước']);
    expect(f.store.getZaloLinkStatus('legacy-1')).toBeDefined();
  });

  it('treats codes created before OPS_ZALO_LINK_CUTOVER_AT as expired', async () => {
    const f = fixture({ linkCutoverAt: '2026-08-23T00:08:00.000Z' });
    f.link('OLDCODE001', 'platform_staff:uid-1', '2026-08-23T00:05:00.000Z');
    await f.webhook('/link OLDCODE001', 'm1').expect(200, { ignored: true });
    expect(f.store.getZaloLinkStatus('platform_staff:uid-1')).toBeUndefined();
  });
});
