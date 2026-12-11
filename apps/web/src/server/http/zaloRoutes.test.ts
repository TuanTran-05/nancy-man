import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createLinkWriteBarrier, type FreezeStateSnapshot } from './freezeBarrier.js';
import { attachZaloRoutes } from './zaloRoutes.js';

const config = {
  botToken: 'bot-token',
  webhookSecret: 'w'.repeat(40),
  linkCodePepper: 'p'.repeat(32),
  chatHashSecret: 'c'.repeat(32),
  recipientKey: Buffer.alloc(32, 1),
  timeoutMs: 1_000,
  linkTtlSeconds: 600
};

function app(
  state: () => Promise<FreezeStateSnapshot>,
  withBarrier = true,
  legacyBrowserApi = false
) {
  const store = {
    consumeZaloLink: vi.fn(() => ({ outcome: 'linked' as const, accountId: 'acc-1' })),
    recordAuditEvent: vi.fn(),
    createZaloLinkCode: vi.fn(),
    disableZaloLink: vi.fn()
  };
  const confirmationSender = vi.fn<(config: unknown, text: string) => Promise<{ messageId: string }>>(
    async () => ({ messageId: 'm' })
  );
  const router = express.Router();
  attachZaloRoutes(
    router,
    {
      store: store as never,
      auth: {
        requireSession: () => ({ accountId: 'acc-1', csrfToken: 'csrf-1' }),
        verifySessionCsrf: () => true
      } as never,
      config,
      confirmationSender,
      ...(withBarrier ? { freeze: createLinkWriteBarrier({ readState: state }) } : {})
    },
    { legacyBrowserApi }
  );
  const server = express();
  server.use(express.json());
  server.use(router);
  return { server, store, confirmationSender };
}

const webhook = (server: express.Express) =>
  request(server)
    .post('/api/zalo-bot/webhook')
    .set('x-bot-api-secret-token', config.webhookSecret)
    .send({
      event_name: 'message.text.received',
      message: { from: { id: 'u1' }, chat: { id: 'chat-1', chat_type: 'PRIVATE' }, text: '/link ABCD-1234', message_id: 'm1' }
    });

describe('zalo webhook link completion and the write freeze', () => {
  it('without a barrier (freeze not configured) links as before', async () => {
    const value = app(async () => ({ state: 'unknown', since: null }), false);
    await webhook(value.server).expect(200, { success: true });
    expect(value.store.consumeZaloLink).toHaveBeenCalledTimes(1);
  });

  it('state off: links', async () => {
    const value = app(async () => ({ state: 'off', since: null }));
    await webhook(value.server).expect(200, { success: true });
    expect(value.store.consumeZaloLink).toHaveBeenCalledTimes(1);
    expect(value.store.recordAuditEvent).toHaveBeenCalledTimes(1);
  });

  it('zalo webhook link completion during freeze replies 200 and does not bind', async () => {
    const value = app(async () => ({ state: 'on', since: '2026-12-09T10:00:00.000Z' }));
    const response = await webhook(value.server);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ignored: true, reason: 'write_freeze' });
    expect(value.store.consumeZaloLink).not.toHaveBeenCalled();
    expect(value.store.recordAuditEvent).not.toHaveBeenCalled();
    expect(value.confirmationSender).toHaveBeenCalledTimes(1);
    expect(String(value.confirmationSender.mock.calls[0]?.[1])).toContain('Hệ thống đang khóa ghi');
  });

  it('zalo webhook with freeze-state older than 5s (unknown) does not bind', async () => {
    const value = app(async () => ({ state: 'unknown', since: null }));
    await webhook(value.server).expect(200);
    expect(value.store.consumeZaloLink).not.toHaveBeenCalled();
  });

  it('frozenWebhookNeverMutatesLink', async () => {
    const value = app(async () => ({ state: 'on', since: '2026-12-09T10:00:00.000Z' }), true, true);
    const cookie = ['Cookie', '__Host-ops_session=test-session'] as const;

    const create = await request(value.server)
      .post('/api/zalo/link-code')
      .set(...cookie)
      .set('X-CSRF-Token', 'csrf-1');
    expect(create.status).toBe(503);
    expect(create.body).toMatchObject({ code: 'GLOBAL_WRITE_FREEZE' });
    expect(value.store.createZaloLinkCode).not.toHaveBeenCalled();

    const disable = await request(value.server)
      .delete('/api/zalo/link')
      .set(...cookie)
      .set('X-CSRF-Token', 'csrf-1');
    expect(disable.status).toBe(503);
    expect(disable.body).toMatchObject({ code: 'GLOBAL_WRITE_FREEZE' });
    expect(value.store.disableZaloLink).not.toHaveBeenCalled();
    expect(value.store.recordAuditEvent).not.toHaveBeenCalled();
  });

  it('non-link messages are unaffected by freeze', async () => {
    const value = app(async () => ({ state: 'on', since: '2026-12-09T10:00:00.000Z' }));
    const response = await request(value.server)
      .post('/api/zalo-bot/webhook')
      .set('x-bot-api-secret-token', config.webhookSecret)
      .send({
        event_name: 'message.text.received',
        message: { from: { id: 'u1' }, chat: { id: 'c', chat_type: 'PRIVATE' }, text: 'hello', message_id: 'm2' }
      });
    expect(response.body).toEqual({ ignored: true, reason: 'not_a_link_command' });
    expect(value.confirmationSender).not.toHaveBeenCalled();
  });
});
