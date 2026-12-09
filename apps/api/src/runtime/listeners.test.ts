import type { AddressInfo } from 'node:net';

import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import { startOpsListeners, type OpsListeners } from './listeners.js';

const appReplying = (name: string) => {
  const app = express();
  app.get('/who', (_request, response) => {
    response.json({ name });
  });
  return app;
};

async function who(listeners: OpsListeners, key: 'legacy' | 'ingest' | 'broker'): Promise<string> {
  const server = listeners.servers[key]!;
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/who`);
  return ((await response.json()) as { name: string }).name;
}

let open: OpsListeners | undefined;
afterEach(async () => {
  await open?.close().catch(() => undefined);
  open = undefined;
});

describe('startOpsListeners', () => {
  it('opens legacy and ingest only, on loopback, when the broker is disabled', async () => {
    open = await startOpsListeners({
      host: '127.0.0.1',
      legacy: { app: appReplying('legacy'), port: 0 },
      ingest: { app: appReplying('ingest'), port: 0 }
    });
    expect(open.servers.broker).toBeUndefined();
    expect(await who(open, 'legacy')).toBe('legacy');
    expect(await who(open, 'ingest')).toBe('ingest');
    for (const key of ['legacy', 'ingest'] as const) {
      expect((open.servers[key]!.address() as AddressInfo).address).toBe('127.0.0.1');
    }
    const ports = [open.servers.legacy, open.servers.ingest].map((server) => (server.address() as AddressInfo).port);
    expect(new Set(ports).size).toBe(2);
  });

  it('opens the broker listener only when an app is provided', async () => {
    open = await startOpsListeners({
      host: '127.0.0.1',
      legacy: { app: appReplying('legacy'), port: 0 },
      ingest: { app: appReplying('ingest'), port: 0 },
      broker: { app: appReplying('broker'), port: 0 }
    });
    expect(await who(open, 'broker')).toBe('broker');
  });

  it('close() stops all listeners', async () => {
    const listeners = await startOpsListeners({
      host: '127.0.0.1',
      legacy: { app: appReplying('legacy'), port: 0 },
      ingest: { app: appReplying('ingest'), port: 0 },
      broker: { app: appReplying('broker'), port: 0 }
    });
    const servers = Object.values(listeners.servers);
    await listeners.close();
    expect(servers.every((server) => !server.listening)).toBe(true);
    await expect(listeners.close()).resolves.toBeUndefined(); // idempotent
  });

  it('closes already-opened listeners when a later one fails to bind', async () => {
    const blocker = await startOpsListeners({
      host: '127.0.0.1',
      legacy: { app: appReplying('x'), port: 0 },
      ingest: { app: appReplying('y'), port: 0 }
    });
    try {
      const taken = (blocker.servers.ingest.address() as AddressInfo).port;
      await expect(
        startOpsListeners({
          host: '127.0.0.1',
          legacy: { app: appReplying('legacy'), port: 0 },
          ingest: { app: appReplying('ingest'), port: taken }
        })
      ).rejects.toThrow(/EADDRINUSE/u);
    } finally {
      await blocker.close();
    }
  });
});
