import type { Server } from 'node:http';

import type { Express } from 'express';

type ListenerSpec = { app: Express; port: number };

export type OpsListeners = {
  servers: { legacy: Server; ingest: Server; broker?: Server };
  close: () => Promise<void>;
};

function listen(app: Express, host: string, port: number): Promise<Server> {
  return new Promise<Server>((resolveServer, reject) => {
    const server = app.listen(port, host);
    server.once('error', reject);
    server.once('listening', () => {
      server.off('error', reject);
      resolveServer(server);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose()))
  );
}

/** Closes every server, never stops at the first failure, then rethrows the first failure. */
export async function closeAllServers(servers: readonly Server[]): Promise<void> {
  const results = await Promise.allSettled(servers.map(closeServer));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw (failure as PromiseRejectedResult).reason;
}

/**
 * Legacy API (3100), ingest-only (3102) and, only when provided, broker (3103) on the same loopback host.
 * If any listener fails to bind, the ones already open are closed before the error is rethrown.
 */
export async function startOpsListeners(input: {
  host: string;
  legacy: ListenerSpec;
  ingest: ListenerSpec;
  broker?: ListenerSpec;
}): Promise<OpsListeners> {
  const opened: Server[] = [];
  try {
    const legacy = await listen(input.legacy.app, input.host, input.legacy.port);
    opened.push(legacy);
    const ingest = await listen(input.ingest.app, input.host, input.ingest.port);
    opened.push(ingest);
    const broker = input.broker
      ? await listen(input.broker.app, input.host, input.broker.port)
      : undefined;
    if (broker) opened.push(broker);
    let closing: Promise<void> | undefined;
    return {
      servers: { legacy, ingest, ...(broker ? { broker } : {}) },
      close: () => (closing ??= closeAllServers(opened))
    };
  } catch (error) {
    await closeAllServers(opened).catch(() => undefined);
    throw error;
  }
}
