import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseCatalog } from '../../../../packages/config-contracts/src/catalog.js';
import { getOpsPool } from '../../../../packages/db/src/client.js';

import { ConfigAgentClient } from '../infrastructure/configAgentClient.js';
import { createOpsApiRuntime } from './createOpsApiRuntime.js';
import { readLogBatchRuntime, readLogSourceIds } from './logBatchWiring.js';
import { FileSecretResolver } from './fileSecretResolver.js';
import { createBrokerRuntime } from '../broker/brokerRuntime.js';
import { createPoolDatabase } from './poolDatabase.js';
import { startOpsListeners } from './listeners.js';
import { createPrivilegedOperationReconciliationRuntime } from './privilegedOperationReconciliation.js';
import {
  createFreezeRuntime,
  createVerifierPool,
  freezeRunDirectory,
  readFreezeVerifierReference,
  type FreezeRuntime
} from './freezeRuntime.js';
import { readOpsRuntimeConfig, type OpsRuntimeConfig } from './runtimeConfig.js';
import {
  startReservationVerifierServer,
  type ReservationVerifierServer
} from './reservationVerifierServer.js';
import {
  captureOpsException,
  createConfiguredRuntimeTelemetry,
  createRuntimeTelemetry,
  flushRuntimeTelemetryFailOpen,
  installOpsRuntimeTelemetry,
  startRuntimeTelemetryMaintenance
} from '../telemetry/runtimeTelemetry.js';
import { installNodeTelemetryLifecycle } from '../../../../packages/telemetry-sdk/src/nodeLifecycle.js';

type RuntimeCredentials = {
  databaseUrl: string;
  sessionPepper: string;
  rateLimitPepper: string;
  browserContextKey: string;
  authSessionPepper: string;
  passwordFingerprintPepper: string;
  legacyMonitoringHmacSecret: string;
  telemetryHmacSecret?: string;
  mfaEncryptionKey: Buffer;
  sqlWorker?: { socketPath: string; hmacSecret: string; auditEncryptionKey: Buffer };
  broker?: { verifierDatabaseUrl: string; consoleSecret: string };
  configAgent?: {
    socketPath: string;
    protocolHmacKey: string;
    protocolHmacKeyId: string;
    expectedManifestVersion: string;
    expectedCatalogVersion: string;
    expectedCatalogDigest: string;
    connectTimeoutMs: number;
    readTimeoutMs: number;
    totalTimeoutMs: number;
    maximumResponseBytes: number;
  };
};

export async function resolveRuntimeCredentials(input: {
  config: OpsRuntimeConfig;
  resolveSecret: (reference: string) => Promise<string | null>;
}): Promise<RuntimeCredentials> {
  const [
    databaseUrl,
    sessionPepper,
    rateLimitPepper,
    browserContextKey,
    authSessionPepper,
    mfaKey,
    passwordFingerprintPepper,
    legacyMonitoringHmacSecret
  ] = await Promise.all([
    input.resolveSecret(input.config.databaseUrlReference),
    input.resolveSecret(input.config.sessionPepperReference),
    input.resolveSecret(input.config.rateLimitPepperReference),
    input.resolveSecret(input.config.browserContextKey.secretReference),
    input.resolveSecret(input.config.authSessionPepperReference),
    input.resolveSecret(input.config.mfaEncryptionKeyReference),
    input.resolveSecret(input.config.passwordFingerprintPepperReference),
    input.resolveSecret(input.config.legacyMonitoringHmacReference)
  ]);
  if (
    !databaseUrl ||
    !sessionPepper ||
    !rateLimitPepper ||
    !browserContextKey ||
    !authSessionPepper ||
    !mfaKey ||
    !passwordFingerprintPepper ||
    !legacyMonitoringHmacSecret
  ) {
    throw new Error('Ops API runtime credentials are unavailable');
  }
  const telemetryHmacSecret = input.config.telemetry.enabled
    ? await input.resolveSecret(input.config.telemetry.hmacSecretReference)
    : undefined;
  if (input.config.telemetry.enabled && !telemetryHmacSecret) {
    throw new Error('Ops API runtime credentials are unavailable');
  }
  const mfaEncryptionKey = Buffer.from(mfaKey, 'base64url');
  if (mfaEncryptionKey.length !== 32)
    throw new Error('Ops API runtime credentials are unavailable');
  const configuredAgent = input.config.configAgent;
  const configAgent = configuredAgent.enabled
    ? await (async () => {
        const protocolHmacKey = await input.resolveSecret(configuredAgent.protocolHmacKeyReference);
        if (!protocolHmacKey) throw new Error('Ops API runtime credentials are unavailable');
        return {
          socketPath: configuredAgent.socketPath,
          protocolHmacKey,
          protocolHmacKeyId: configuredAgent.protocolHmacKeyId,
          expectedManifestVersion: configuredAgent.expectedManifestVersion,
          expectedCatalogVersion: configuredAgent.expectedCatalogVersion,
          expectedCatalogDigest: configuredAgent.expectedCatalogDigest,
          connectTimeoutMs: configuredAgent.connectTimeoutMs,
          readTimeoutMs: configuredAgent.readTimeoutMs,
          totalTimeoutMs: configuredAgent.totalTimeoutMs,
          maximumResponseBytes: configuredAgent.maximumResponseBytes
        };
      })()
    : undefined;
  const configuredBroker = input.config.broker;
  const broker = configuredBroker.enabled
    ? await (async () => {
        const [verifierDatabaseUrl, consoleSecret] = await Promise.all([
          input.resolveSecret(configuredBroker.verifierDatabaseUrlReference),
          input.resolveSecret(configuredBroker.consoleSecretReference)
        ]);
        if (!verifierDatabaseUrl || !consoleSecret) {
          throw new Error('Ops API runtime credentials are unavailable');
        }
        return { verifierDatabaseUrl, consoleSecret };
      })()
    : undefined;
  if (!input.config.sqlWorker.enabled) {
    return {
      databaseUrl,
      sessionPepper,
      rateLimitPepper,
      browserContextKey,
      authSessionPepper,
      passwordFingerprintPepper,
      legacyMonitoringHmacSecret,
      mfaEncryptionKey,
      ...(telemetryHmacSecret ? { telemetryHmacSecret } : {}),
      ...(broker ? { broker } : {}),
      ...(configAgent ? { configAgent } : {})
    };
  }
  const [sqlWorkerHmac, sqlAuditKey] = await Promise.all([
    input.resolveSecret(input.config.sqlWorker.hmacSecretReference),
    input.resolveSecret(input.config.sqlWorker.auditEncryptionKeyReference)
  ]);
  const auditEncryptionKey = sqlAuditKey ? Buffer.from(sqlAuditKey, 'base64url') : null;
  if (!sqlWorkerHmac || !auditEncryptionKey || auditEncryptionKey.length !== 32) {
    throw new Error('Ops API runtime credentials are unavailable');
  }
  return {
    databaseUrl,
    sessionPepper,
    rateLimitPepper,
    browserContextKey,
    authSessionPepper,
    passwordFingerprintPepper,
    legacyMonitoringHmacSecret,
    mfaEncryptionKey,
    ...(telemetryHmacSecret ? { telemetryHmacSecret } : {}),
    sqlWorker: {
      socketPath: input.config.sqlWorker.socketPath,
      hmacSecret: sqlWorkerHmac,
      auditEncryptionKey
    },
    ...(broker ? { broker } : {}),
    ...(configAgent ? { configAgent } : {})
  };
}

export async function closeOpsApiResources(input: {
  hasPrimaryFailure?: boolean;
  primaryFailure?: unknown;
  closeServer?: () => Promise<void>;
  closePool?: () => Promise<void>;
  stopTelemetry: () => Promise<void>;
}): Promise<void> {
  let hasFailure = input.hasPrimaryFailure === true;
  let firstFailure = input.primaryFailure;
  if (input.closeServer) {
    try {
      await input.closeServer();
    } catch (error) {
      captureOpsException(error, { code: 'API_SERVER_CLOSE_FAILED', source: 'process' });
      if (!hasFailure) {
        firstFailure = error;
        hasFailure = true;
      }
    }
  }
  if (input.closePool) {
    try {
      await input.closePool();
    } catch (error) {
      captureOpsException(error, { code: 'API_DATABASE_CLOSE_FAILED', source: 'database' });
      if (!hasFailure) {
        firstFailure = error;
        hasFailure = true;
      }
    }
  }
  await input.stopTelemetry();
  if (hasFailure) throw firstFailure;
}

export async function startTelemetryMaintenanceAfterListeners<T>(
  startListeners: () => Promise<T>,
  startMaintenance: () => () => void
): Promise<{ listeners: T; stopTelemetryMaintenance: () => void }> {
  const listeners = await startListeners();
  return {
    listeners,
    stopTelemetryMaintenance: startMaintenance()
  };
}

export async function startOpsApi(
  environment: NodeJS.ProcessEnv = process.env,
  overrides: { legacyMonitoringBaseUrl?: string; monitoringAllowedOrigin?: string } = {}
): Promise<{
  app: ReturnType<typeof createOpsApiRuntime>['app'];
  close: () => Promise<void>;
}> {
  const config = readOpsRuntimeConfig(environment);
  const resolver = new FileSecretResolver(config.secretDirectory);
  const telemetryHmacSecret = config.telemetry.enabled
    ? await resolver.resolve(config.telemetry.hmacSecretReference)
    : undefined;
  if (config.telemetry.enabled && !telemetryHmacSecret) {
    throw new Error('Ops API telemetry credential is unavailable');
  }
  const telemetry = config.telemetry.enabled
    ? createConfiguredRuntimeTelemetry({
        config: config.telemetry,
        hmacSecret: telemetryHmacSecret!,
        service: 'edutrack-ops-api',
        spoolDirectory: join(config.telemetry.spoolDirectory, 'api')
      })
    : createRuntimeTelemetry({
        enabled: false,
        release: '0000000000000000000000000000000000000000',
        service: 'edutrack-ops-api',
        transport: async () => undefined
      });
  let stopTelemetryMaintenance: () => void = () => undefined;
  const disposeRuntimeTelemetry = installOpsRuntimeTelemetry(telemetry);
  const disposeNodeTelemetryLifecycle = installNodeTelemetryLifecycle({
    captureException: captureOpsException,
    flush: telemetry.flush,
    exit: (code) => process.exit(code)
  });
  let telemetryStopped = false;
  const stopRuntimeTelemetry = async (): Promise<void> => {
    if (telemetryStopped) return;
    telemetryStopped = true;
    stopTelemetryMaintenance();
    try {
      await flushRuntimeTelemetryFailOpen(telemetry);
    } finally {
      disposeNodeTelemetryLifecycle();
      disposeRuntimeTelemetry();
    }
  };
  let credentials: RuntimeCredentials;
  try {
    credentials = await resolveRuntimeCredentials({
      config,
      resolveSecret: (ref) => resolver.resolve(ref)
    });
  } catch (error) {
    captureOpsException(error, {
      code: 'API_CREDENTIALS_UNAVAILABLE',
      source: 'process',
      level: 'fatal'
    });
    await stopRuntimeTelemetry();
    throw error;
  }
  let configAgent: ConfigAgentClient | undefined;
  let catalog: ReturnType<typeof parseCatalog> | undefined;
  try {
    configAgent = credentials.configAgent
      ? new ConfigAgentClient({
          socketPath: credentials.configAgent.socketPath,
          hmacKey: credentials.configAgent.protocolHmacKey,
          hmacKeyId: credentials.configAgent.protocolHmacKeyId,
          connectTimeoutMs: credentials.configAgent.connectTimeoutMs,
          readTimeoutMs: credentials.configAgent.readTimeoutMs,
          totalTimeoutMs: credentials.configAgent.totalTimeoutMs,
          maximumResponseBytes: credentials.configAgent.maximumResponseBytes
        })
      : undefined;
    catalog = configAgent
      ? parseCatalog(
          await readFile(
            environment.OPS_VARIABLES_CATALOG_PATH ??
              resolve(process.cwd(), 'config/variables/catalog.yaml'),
            'utf8'
          )
        )
      : undefined;
    if (configAgent && catalog) {
      const enabledAgentConfig = config.configAgent.enabled ? config.configAgent : null;
      const requiredOperations = [
        ...(enabledAgentConfig?.draftEnabled
          ? (['change.validate', 'change.save', 'change.cancel', 'change.status'] as const)
          : []),
        ...(enabledAgentConfig &&
        (enabledAgentConfig.runtimeApplyEnabled || enabledAgentConfig.buildApplyEnabled)
          ? (['change.apply'] as const)
          : []),
        ...(enabledAgentConfig &&
        (enabledAgentConfig.draftEnabled ||
          enabledAgentConfig.runtimeApplyEnabled ||
          enabledAgentConfig.buildApplyEnabled)
          ? (['application.clearApplyBlock'] as const)
          : [])
      ];
      const requiredStrategies = [
        ...(enabledAgentConfig?.runtimeApplyEnabled
          ? (['no_runtime_action', 'next_job', 'runtime_restart', 'credential_restart'] as const)
          : []),
        ...(enabledAgentConfig?.buildApplyEnabled ? (['build_redeploy'] as const) : [])
      ];
      await configAgent.negotiate({
        manifestVersion: credentials.configAgent!.expectedManifestVersion,
        catalogVersion: credentials.configAgent!.expectedCatalogVersion,
        catalogDigest: credentials.configAgent!.expectedCatalogDigest,
        requiredOperations,
        requiredStrategies
      });
    }
  } catch (error) {
    captureOpsException(error, {
      code: 'CONFIG_AGENT_NEGOTIATION_FAILED',
      source: 'api',
      level: 'fatal'
    });
    await Promise.resolve();
    await stopRuntimeTelemetry();
    throw error;
  }
  let pool: ReturnType<typeof getOpsPool> | undefined;
  let broker: ReturnType<typeof createBrokerRuntime> | undefined;
  let freeze: FreezeRuntime | undefined;
  const reservationVerifierServers: ReservationVerifierServer[] = [];
  let privilegedReconciliation: ReturnType<typeof createPrivilegedOperationReconciliationRuntime> | undefined;
  try {
    pool = getOpsPool(credentials.databaseUrl);
    const runtimePool = pool;
    const database = createPoolDatabase(runtimePool);
    await database.query('SELECT 1');
    if (
      credentials.configAgent &&
      config.configAgent.enabled &&
      (config.configAgent.runtimeApplyEnabled || config.configAgent.buildApplyEnabled)
    ) {
      reservationVerifierServers.push(
        await startReservationVerifierServer({
          socketPath:
            environment.OPS_CONFIG_AGENT_FREEZE_VERIFIER_SOCKET_PATH ??
            '/run/edutrack-ops-api/config-agent-freeze.sock',
          secret: credentials.configAgent.protocolHmacKey,
          database
        })
      );
    }
    if (credentials.sqlWorker) {
      reservationVerifierServers.push(
        await startReservationVerifierServer({
          socketPath:
            environment.OPS_SQL_FREEZE_VERIFIER_SOCKET_PATH ??
            '/run/edutrack-ops-api/sql-worker-freeze.sock',
          secret: credentials.sqlWorker.hmacSecret,
          database
        })
      );
    }
    // OM-19b: DB write-freeze admission for the legacy writers (requires the verifier credential).
    const freezeReference = readFreezeVerifierReference(environment);
    if (freezeReference) {
      const verifierUrl = await resolver.resolve(freezeReference);
      if (!verifierUrl) throw new Error('Ops API freeze verifier credential is unavailable');
      freeze = createFreezeRuntime({
        database,
        verifierPool: createVerifierPool(verifierUrl),
        stateFilePath: join(freezeRunDirectory(environment), 'freeze-state')
      });
      await freeze.start();
    }
    const logBatch = readLogBatchRuntime(environment, (ref) => resolver.resolve(ref));
    const logSourceIds = credentials.broker
      ? logBatch
        ? [...logBatch.sources.keys()]
        : readLogSourceIds(environment)
      : [];
    const runtime = createOpsApiRuntime({
      config,
      database,
      sessionPepper: credentials.sessionPepper,
      rateLimitPepper: credentials.rateLimitPepper,
      browserContextKey: credentials.browserContextKey,
      authSessionPepper: credentials.authSessionPepper,
      passwordFingerprintPepper: credentials.passwordFingerprintPepper,
      legacyMonitoringHmacSecret: credentials.legacyMonitoringHmacSecret,
      ...(overrides.legacyMonitoringBaseUrl
        ? { legacyMonitoringBaseUrl: overrides.legacyMonitoringBaseUrl }
        : {}),
      ...(overrides.monitoringAllowedOrigin
        ? { monitoringAllowedOrigin: overrides.monitoringAllowedOrigin }
        : {}),
      mfaEncryptionKey: credentials.mfaEncryptionKey,
      ...(credentials.sqlWorker ? { sqlWorker: credentials.sqlWorker } : {}),
      ...(configAgent && catalog ? { configAgent: { client: configAgent, catalog } } : {}),
      telemetry,
      ...(freeze ? { writeAdmission: freeze.admission } : {}),
      ...(logBatch ? { logBatch } : {}),
      resolveSecret: (ref) => resolver.resolve(ref)
    });
    privilegedReconciliation = createPrivilegedOperationReconciliationRuntime({
      database,
      operations: runtime.privilegedOperations,
      onError: (error) => captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'job'
      })
    });
    await privilegedReconciliation.start();
    broker = credentials.broker
      ? createBrokerRuntime({
          consoleSecret: credentials.broker.consoleSecret,
          verifierDatabaseUrl: credentials.broker.verifierDatabaseUrl,
          nonceDatabase: runtimePool,
          database,
          logSourceIds,
          legacyMonitoring: {
            secret: credentials.legacyMonitoringHmacSecret,
            ...(overrides.legacyMonitoringBaseUrl ? { baseUrl: overrides.legacyMonitoringBaseUrl } : {})
          },
          platformGrants: runtime.platformGrants,
          ...(runtime.platformDatabase ? { platformDatabase: runtime.platformDatabase } : {}),
          platformVariables: runtime.platformVariables,
          privilegedAudit: { listOpsAudit: runtime.privilegedOperations.listOpsAudit },
          ...(freeze ? { admission: freeze.admission } : {})
        })
      : undefined;
    const startup = await startTelemetryMaintenanceAfterListeners(
      () =>
        startOpsListeners({
          host: config.apiHost,
          legacy: { app: runtime.app, port: config.apiPort },
          ingest: { app: runtime.ingestApp, port: config.ingestPort },
          ...(broker ? { broker: { app: broker.app, port: config.brokerPort } } : {})
        }),
      () => startRuntimeTelemetryMaintenance({ flush: telemetry.flush })
    );
    const listeners = startup.listeners;
    stopTelemetryMaintenance = startup.stopTelemetryMaintenance;
    const runningBroker = broker;
    let closing: Promise<void> | undefined;
    return {
      app: runtime.app,
      close: () => {
        closing ??= closeOpsApiResources({
          closeServer: async () => {
            const results = await Promise.allSettled([
              ...(privilegedReconciliation ? [privilegedReconciliation.stop()] : []),
              listeners.close(),
              ...(runningBroker ? [runningBroker.close()] : []),
              ...reservationVerifierServers.map((server) => server.close())
            ]);
            const failure = results.find((result) => result.status === 'rejected');
            if (failure?.status === 'rejected') throw failure.reason;
          },
          closePool: async () => {
            await freeze?.stop();
            await runtimePool.end();
          },
          stopTelemetry: stopRuntimeTelemetry
        });
        return closing;
      }
    };
  } catch (error) {
    captureOpsException(error, {
      code: 'API_STARTUP_FAILED',
      source: 'api',
      level: 'fatal'
    });
    const startupPool = pool;
    const startupBroker = broker;
    const startupReconciliation = privilegedReconciliation;
    await closeOpsApiResources({
      hasPrimaryFailure: true,
      primaryFailure: error,
      ...(startupBroker || startupReconciliation || reservationVerifierServers.length > 0
        ? {
            closeServer: async () => {
              const results = await Promise.allSettled([
                ...(startupBroker ? [startupBroker.close()] : []),
                ...(startupReconciliation ? [startupReconciliation.stop()] : []),
                ...reservationVerifierServers.map((server) => server.close())
              ]);
              const failure = results.find((result) => result.status === 'rejected');
              if (failure?.status === 'rejected') throw failure.reason;
            }
          }
        : {}),
      ...(startupPool
        ? {
            closePool: async () => {
              await freeze?.stop();
              await startupPool.end();
            }
          }
        : {}),
      stopTelemetry: stopRuntimeTelemetry
    });
    throw error;
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  void startOpsApi().catch((error) => {
    captureOpsException(error, {
      code: 'UNHANDLED_PROMISE_REJECTION',
      source: 'process',
      status: 500
    });
    process.stderr.write('Ops API failed to start\n');
    process.exitCode = 1;
  });
}
