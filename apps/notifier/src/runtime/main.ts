import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { getOpsPool } from '../../../../packages/db/src/client.js';
import {
  withCurrentOpsAdmission,
  withOpsAdmission
} from '../../../../packages/db/src/opsSchemaAdmission.js';

import { FileSecretResolver } from '../../../api/src/runtime/fileSecretResolver.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import { readOpsRuntimeConfig } from '../../../api/src/runtime/runtimeConfig.js';
import { createPostgresFlagReader } from '../../../api/src/broker/postgresFlagReader.js';
import {
  createRuntimeTelemetry,
  startRuntimeTelemetryMaintenance
} from '../../../../packages/telemetry-sdk/src/runtimeTelemetry.js';
import { installNodeTelemetryLifecycle } from '../../../../packages/telemetry-sdk/src/nodeLifecycle.js';
import { PostgresAlertOutbox } from '../outbox/postgresAlertOutbox.js';
import { PostgresAlertScheduler } from '../outbox/postgresAlertScheduler.js';
import { createPostgresAlertDeliveryStore, dispatchPending } from '../outbox/dispatchPending.js';
import { PostgresMetricDedupPartitionScheduler } from '../outbox/postgresMetricDedupPartitionScheduler.js';
import type { OpsAlertRecipientVerifier } from '../outbox/opsAlertRecipientVerifier.js';
import { createLazyOpsAlertRuntime, createOpsAlertRuntime } from './opsAlertRuntime.js';
import {
  captureOpsException,
  createNotifierRuntimeTelemetry,
  flushRuntimeTelemetryFailOpen,
  installOpsRuntimeTelemetry
} from '../telemetry/runtimeTelemetry.js';

import { readNotifierPollInterval } from './notifierConfig.js';

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
}

export async function startOpsNotifier(
  environment: NodeJS.ProcessEnv = process.env,
  dispatchDependencies: {
    verifier?: OpsAlertRecipientVerifier;
    send?: (
      message: import('../channels/safeAlert.js').SafeAlert,
      recipient: string,
      signal: AbortSignal
    ) => Promise<{ receiptId?: string }>;
  } = {}
): Promise<{ close: () => Promise<void>; finished: Promise<void> }> {
  const config = readOpsRuntimeConfig(environment);
  const pollIntervalMs = readNotifierPollInterval(environment);
  const resolver = new FileSecretResolver(config.secretDirectory);
  const getAlertRuntime = createLazyOpsAlertRuntime(() =>
    createOpsAlertRuntime(environment, {
      resolveSecret: (reference) => resolver.resolve(reference),
      ...(dispatchDependencies.verifier ? { verifier: dispatchDependencies.verifier } : {})
    })
  );
  const telemetryHmacSecret = config.telemetry.enabled
    ? await resolver.resolve(config.telemetry.hmacSecretReference)
    : undefined;
  if (config.telemetry.enabled && !telemetryHmacSecret) {
    throw new Error('Ops notifier telemetry credential is unavailable');
  }
  const telemetry = config.telemetry.enabled
    ? createNotifierRuntimeTelemetry({
        config: config.telemetry,
        hmacSecret: telemetryHmacSecret!
      })
    : createRuntimeTelemetry({
        enabled: false,
        release: '0000000000000000000000000000000000000000',
        service: 'edutrack-ops-notifier',
        transport: async () => undefined
      });
  const stopTelemetryMaintenance = startRuntimeTelemetryMaintenance({ flush: telemetry.flush });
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
  let pool: ReturnType<typeof getOpsPool> | undefined;
  let startupCode = 'NOTIFIER_CREDENTIALS_UNAVAILABLE';
  let startupSource: 'process' | 'database' = 'process';
  try {
    const databaseUrl = await resolver.resolve(config.databaseUrlReference);
    if (!databaseUrl) throw new Error('Ops notifier credential is unavailable');
    startupCode = 'NOTIFIER_DATABASE_UNAVAILABLE';
    startupSource = 'database';
    pool = getOpsPool(databaseUrl);
    const runtimePool = pool;
    const database = createPoolDatabase(runtimePool);
    await database.query('SELECT 1');
    const deliveryStore = createPostgresAlertDeliveryStore(database);
    const featureFlags = createPostgresFlagReader(database);
    const generation = await withCurrentOpsAdmission({
      database,
      work: async (_transaction, current) => current
    });
    const partitionScheduler = new PostgresMetricDedupPartitionScheduler({
      database,
      onError: (error) =>
        captureOpsException(error, {
          code: 'REALTIME_METRIC_DEDUP_PARTITION_ENSURE_FAILED',
          source: 'database',
          level: 'warning'
        })
    });
    let stopping = false;
    const senderAbort = new AbortController();
    const finished = (async () => {
      while (!stopping) {
        const now = new Date();
        const senderEnabled = (await featureFlags.read()).alert_sender_pg === true;
        const alertRuntime = await getAlertRuntime(senderEnabled);
        const currentRecipients = alertRuntime
          ? await alertRuntime.verifier.listCurrentAdminRecipients().catch(() => ({
              status: 'unavailable' as const,
              reasonCode: 'VERIFIER_UNAVAILABLE' as const
            }))
          : undefined;
        await partitionScheduler.schedule(now);
        await withOpsAdmission({
          database,
          schemaVersion: generation.schemaVersion,
          epoch: generation.epoch,
          work: async (transaction) => {
            const outbox = new PostgresAlertOutbox({
              query: transaction.query,
              transaction: (operation) => operation(transaction)
            });
            await new PostgresAlertScheduler({ database: transaction, outbox }).schedule(now);
            if (senderEnabled && currentRecipients?.status === 'available') {
              await outbox.enqueuePrivilegedEvents({
                recipients: currentRecipients.recipients,
                occurredAt: now
              });
            }
          }
        });
        if (senderEnabled && alertRuntime && !senderAbort.signal.aborted) {
          await dispatchPending({
            store: deliveryStore,
            verifier: alertRuntime.verifier,
            send: dispatchDependencies.send ?? alertRuntime.send,
            now: new Date(),
            signal: senderAbort.signal,
            owner: 'ops_notifier'
          });
        }
        if (!stopping) await wait(pollIntervalMs);
      }
    })();
    let closing: Promise<void> | undefined;
    return {
      finished,
      close: () => {
        closing ??= (async () => {
          stopping = true;
          senderAbort.abort();
          let closeError: unknown;
          try {
            await finished;
          } catch (error) {
            captureOpsException(error, {
              code: 'NOTIFIER_DAEMON_FAILED',
              source: 'job',
              level: 'fatal'
            });
            closeError = error;
          }
          try {
            await runtimePool.end();
          } catch (error) {
            captureOpsException(error, {
              code: 'NOTIFIER_DATABASE_CLOSE_FAILED',
              source: 'database'
            });
            closeError ??= error;
          } finally {
            await stopRuntimeTelemetry();
          }
          if (closeError) throw closeError;
        })();
        return closing;
      }
    };
  } catch (error) {
    captureOpsException(error, {
      code: startupCode,
      source: startupSource,
      level: 'fatal'
    });
    try {
      await pool?.end();
    } catch (cleanupError) {
      captureOpsException(cleanupError, {
        code: 'NOTIFIER_DATABASE_CLOSE_FAILED',
        source: 'database'
      });
    } finally {
      await stopRuntimeTelemetry();
    }
    throw error;
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  void startOpsNotifier()
    .then(async (notifier) => {
      try {
        await notifier.finished;
      } finally {
        await notifier.close();
      }
    })
    .catch((error) => {
      // The startup/daemon owner captures before its runtime binding is disposed.
      captureOpsException(error, {
        code: 'UNHANDLED_PROMISE_REJECTION',
        source: 'process',
        status: 500
      });
      process.exitCode = 1;
    });
}
