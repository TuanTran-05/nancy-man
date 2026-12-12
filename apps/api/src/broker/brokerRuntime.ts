// Wires the broker listener (OM-12b): Platform authorizer (OM-12c) + broker app. Only built when OPS_BROKER_ENABLED=true.
import type { Express } from 'express';

import { upsertPlatformStaffIdentity } from '../modules/identity/platformStaffIdentity.js';
import { PostgresIssueInbox } from '../modules/issues/postgresIssueInbox.js';
import { PostgresIssueWorkflow } from '../modules/issues/postgresIssueWorkflow.js';
import { PostgresOpsAuditLedger } from '../modules/audit/postgresAuditLedger.js';
import { querySourceLogs } from '../logagent/reader.js';
import { PostgresLogQueryRepository } from '../modules/logs/logQueryRepository.js';
import { MonitoringClientV2 } from '../modules/monitoring/legacyMonitoringClient.js';
import { PostgresRealtimeBrowserMetricsRepository } from '../modules/monitoring/postgresRealtimeBrowserMetricsRepository.js';
import { createRealtimeBrowserMetricsService } from '../modules/monitoring/realtimeBrowserMetrics.js';
import type { PlatformGrantService } from '../modules/auth/platformGrantService.js';
import type { PlatformDatabaseRouteDependencies } from '../modules/database/platformDatabaseRoutes.js';
import type { BrokerPlatformVariables } from './brokerDependencies.js';
import type { BrokerPrivilegedAuditReader } from '../modules/audit/privilegedAuditRoutes.js';
import type { WriteAdmission } from '../runtime/freezeGate.js';
import type { TransactionalQueryDatabase } from '../runtime/poolDatabase.js';
import { createBrokerApi } from './brokerApp.js';
import { createPostgresFlagReader } from './postgresFlagReader.js';
import { createBrokerSessionRecheck, createPlatformAuthorizer } from './platformAuthorizer.js';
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

type ServiceDatabase = TransactionalQueryDatabase;
type VerifierPool = VerifierQueryable & { end(): Promise<void> };

export function createBrokerRuntime(input: {
  consoleSecret: string;
  /** Ops database (holds ops_assertion_nonces). */
  nonceDatabase: NonceQueryable;
  /** Ops database the issue/flag/realtime services read and write. */
  database: ServiceDatabase;
  /** Source IDs from the configured root-owned log manifest. */
  logSourceIds: readonly string[];
  /** HMAC secret + optional base URL of the legacy ops-web monitoring receiver (protocol v2). */
  legacyMonitoring: { secret: string; baseUrl?: string };
  /** OM-19b write admission (present when the freeze verifier credential is configured). */
  admission?: WriteAdmission;
  /** Server-side factor/grant service shared by direct TOTP and later broker operations. */
  platformGrants?: PlatformGrantService;
  platformDatabase?: Omit<PlatformDatabaseRouteDependencies, 'flags' | 'admission' | 'identities'>;
  /** OM-33 Platform variables/config service; it fails closed until audited adapters are available. */
  platformVariables?: BrokerPlatformVariables;
  /** OM-35 reads the durable OM-37 operation and notification projection. */
  privilegedAudit?: BrokerPrivilegedAuditReader;
  /** Platform database DSN for role ops_broker_verifier; omitted only by tests that inject a pool. */
  verifierDatabaseUrl?: string;
  createVerifierPool?: (connectionString: string) => VerifierPool;
}): { app: Express; close: () => Promise<void> } {
  const verifierPool: VerifierPool = (input.createVerifierPool ?? createStaffSessionPool)(
    input.verifierDatabaseUrl ?? ''
  );
  const verifier = createStaffSessionVerifier({ pool: verifierPool });
  const logQueries = new PostgresLogQueryRepository(input.database, undefined, input.logSourceIds);
  const legacyClient = new MonitoringClientV2({
    secret: input.legacyMonitoring.secret,
    ...(input.legacyMonitoring.baseUrl ? { baseUrl: input.legacyMonitoring.baseUrl } : {})
  });
  const nonces = createPostgresAssertionNonceStore({ pool: input.nonceDatabase });
  nonces.start();
  const flags = createPostgresFlagReader(input.database);
  const app = createBrokerApi({
    authorize: createPlatformAuthorizer({
      secrets: { [PLATFORM_CONSOLE_KID]: input.consoleSecret },
      nonces,
      verifier,
      readSystemGate: verifier.readSystemGate
    }),
    recheckSession: createBrokerSessionRecheck({
      verifier,
      readSystemGate: verifier.readSystemGate
    }),
    logQueries: {
      queryIndexed: (query, signal) => logQueries.queryIndexed(query, signal),
      queryCoverage: (signal) => logQueries.queryCoverage(signal),
      queryTail: (query, signal) => logQueries.queryTail(query, signal),
      querySource: querySourceLogs,
      resolveIssue: (issueId, signal) => logQueries.resolveIssue(issueId, signal)
    },
    exportAudit: new PostgresOpsAuditLedger({ database: input.database }),
    flags,
    issues: new PostgresIssueInbox(input.database),
    workflow: new PostgresIssueWorkflow(input.database),
    monitoring: legacyClient,
    zalo: legacyClient,
    realtime: createRealtimeBrowserMetricsService({
      repository: new PostgresRealtimeBrowserMetricsRepository(input.database)
    }),
    identities: {
      upsert: (authUid, displayName) =>
        upsertPlatformStaffIdentity(input.database, authUid, displayName)
    },
    ...(input.admission ? { admission: input.admission } : {}),
    ...(input.platformDatabase ? { platformDatabase: input.platformDatabase } : {}),
    ...(input.platformGrants
      ? {
          platformTotp: {
            verifyStaffCookie: (tokenHash) => verifier.verifyCookie(tokenHash),
            readSystemGate: verifier.readSystemGate,
            flags,
            grants: input.platformGrants,
            ...(input.admission ? { admission: input.admission } : {})
          }
        }
      : {}),
    ...(input.platformVariables ? { platformVariables: input.platformVariables } : {}),
    ...(input.privilegedAudit ? { privilegedAudit: input.privilegedAudit } : {})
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
