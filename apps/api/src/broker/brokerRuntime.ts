// Wires the broker listener (OM-12b): Platform authorizer (OM-12c) + broker app. Only built when OPS_BROKER_ENABLED=true.
import type { Express } from 'express';

import { createBrokerApi } from './brokerApp.js';
import { createPlatformAuthorizer } from './platformAuthorizer.js';
import {
  createPostgresAssertionNonceStore,
  type NonceQueryable
} from './postgresAssertionNonceStore.js';
import {
  createStaffSessionPool,
  createStaffSessionVerifier,
  type VerifierQueryable
} from './staffSessionVerifier.js';

/** `kid` Platform uses for assertions to the broker (00-CONVENTIONS §E). */
export const PLATFORM_CONSOLE_KID = 'platform-console-v1';

type VerifierPool = VerifierQueryable & { end(): Promise<void> };

export function createBrokerRuntime(input: {
  consoleSecret: string;
  /** Ops database (holds ops_assertion_nonces). */
  nonceDatabase: NonceQueryable;
  /** Platform database DSN for role ops_broker_verifier; omitted only by tests that inject a pool. */
  verifierDatabaseUrl?: string;
  createVerifierPool?: (connectionString: string) => VerifierPool;
}): { app: Express; close: () => Promise<void> } {
  const verifierPool: VerifierPool = (input.createVerifierPool ?? createStaffSessionPool)(
    input.verifierDatabaseUrl ?? ''
  );
  const verifier = createStaffSessionVerifier({ pool: verifierPool });
  const nonces = createPostgresAssertionNonceStore({ pool: input.nonceDatabase });
  nonces.start();
  const app = createBrokerApi({
    authorize: createPlatformAuthorizer({
      secrets: { [PLATFORM_CONSOLE_KID]: input.consoleSecret },
      nonces,
      verifier,
      readSystemGate: verifier.readSystemGate
    }),
    // Placeholders until OM-13/16/17/18/19b land their services; routes arrive with OM-12d.
    flags: {},
    issues: {},
    workflow: {},
    monitoring: {},
    zalo: {},
    freeze: {}
  });
  let closing: Promise<void> | undefined;
  return {
    app,
    close: () =>
      (closing ??= (async () => {
        nonces.stop();
        await verifierPool.end();
      })())
  };
}
