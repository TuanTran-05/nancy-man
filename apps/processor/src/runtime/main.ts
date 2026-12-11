import { hostname } from 'node:os';
import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { getOpsPool } from '../../../../packages/db/src/client.js';
import { withCurrentOpsAdmission } from '../../../../packages/db/src/opsSchemaAdmission.js';

import { FileSecretResolver } from '../../../api/src/runtime/fileSecretResolver.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import { readOpsRuntimeConfig } from '../../../api/src/runtime/runtimeConfig.js';
import {
  createRuntimeTelemetry,
  startRuntimeTelemetryMaintenance
} from '../../../../packages/telemetry-sdk/src/runtimeTelemetry.js';
import { installNodeTelemetryLifecycle } from '../../../../packages/telemetry-sdk/src/nodeLifecycle.js';
import { FileObjectStore } from '../../../api/src/modules/releases/fileObjectStore.js';
import { runProcessorOnce } from '../index.js';
import { PostgresIssueRepository } from '../issues/postgresIssueRepository.js';
import { PostgresProcessorQueue } from '../queue/postgresProcessorQueue.js';
import { PostgresSourceMapStorage } from '../sourceMaps/postgresSourceMapStorage.js';
import { createProcessorSymbolicator } from '../sourceMaps/releaseSymbolication.js';
import { createAbortablePoolQuery } from '../sourceMaps/abortablePoolQuery.js';
import { createReleaseMetadataFlagReader } from '../sourceMaps/releaseMetadataFlag.js';
import {
  captureOpsException,
  createProcessorRuntimeTelemetry,
  flushRuntimeTelemetryFailOpen,
  installOpsRuntimeTelemetry
} from '../telemetry/runtimeTelemetry.js';

import { processLogRecord } from '../issues/processLogRecord.js';

import {
  readLogPromotionEnabled,
  readProcessorMaxAttempts,
  readProcessorPollInterval
} from './processorConfig.js';
import { runProcessorDaemon } from './runProcessorDaemon.js';

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
}

export async function startOpsProcessor(
  environment: NodeJS.ProcessEnv = process.env
): Promise<{
  close: () => Promise<void>;
  finished: Promise<void>;
  /** OM-25: log->issue promotion entry point for the log pipeline (OM-21/22); a no-op unless OPS_LOG_PROMOTE_ISSUES=true. */
  processLog: (input: Omit<Parameters<typeof processLogRecord>[0], 'enabled'>) => ReturnType<typeof processLogRecord>;
}> {
  const config = readOpsRuntimeConfig(environment);
  const pollIntervalMs = readProcessorPollInterval(environment);
  const maxAttempts = readProcessorMaxAttempts(environment);
  const logPromotionEnabled = readLogPromotionEnabled(environment);
  const resolver = new FileSecretResolver(config.secretDirectory);
  const telemetryHmacSecret = config.telemetry.enabled
    ? await resolver.resolve(config.telemetry.hmacSecretReference)
    : undefined;
  if (config.telemetry.enabled && !telemetryHmacSecret) {
    throw new Error('Ops processor telemetry credential is unavailable');
  }

  const telemetry = config.telemetry.enabled
    ? createProcessorRuntimeTelemetry({
        config: config.telemetry,
        hmacSecret: telemetryHmacSecret!
      })
    : createRuntimeTelemetry({
        enabled: false,
        release: '0000000000000000000000000000000000000000',
        service: 'edutrack-ops-processor',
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
  let startupCode = 'PROCESSOR_CREDENTIALS_UNAVAILABLE';
  let startupSource: 'process' | 'database' = 'process';
  try {
    const databaseUrl = await resolver.resolve(config.databaseUrlReference);
    if (!databaseUrl) throw new Error('Ops processor credential is unavailable');
    startupCode = 'PROCESSOR_DATABASE_UNAVAILABLE';
    startupSource = 'database';
    pool = getOpsPool(databaseUrl);
    const runtimePool = pool;
    const database = createPoolDatabase(runtimePool);
    await database.query('SELECT 1');
    const generation = await withCurrentOpsAdmission({
      database,
      work: async (_transaction, current) => current
    });
    const queue = new PostgresProcessorQueue(database, generation);
    const repository = new PostgresIssueRepository(database, generation);
    const queryWithSignal = createAbortablePoolQuery(runtimePool);
    const sourceMapStorage = new PostgresSourceMapStorage(
      { queryWithSignal },
      new FileObjectStore(config.objectStoreDirectory)
    );
    const sourceMaps = createProcessorSymbolicator({
      readMap: (query, signal) => sourceMapStorage.find(query, signal),
      isEnabled: createReleaseMetadataFlagReader({ queryWithSignal })
    });
    const workerId = `ops-processor:${hostname()}:${process.pid}`;
    let stopping = false;
    const finished = runProcessorDaemon({
      pollIntervalMs,
      releaseExpiredClaims: (now) => queue.releaseExpiredClaims(now),
      runOnce: () => runProcessorOnce({
          workerId,
          queue,
          repository,
          telemetry,
          maxAttempts,
          sourceMaps
        }),
      wait,
      shouldStop: () => stopping
    });
    let closing: Promise<void> | undefined;
    return {
      finished,
      processLog: (value) => processLogRecord({ ...value, enabled: logPromotionEnabled }, repository),
      close: () => {
        closing ??= (async () => {
          stopping = true;
          let closeError: unknown;
          try {
            await finished;
          } catch (error) {
            captureOpsException(error, {
              code: 'PROCESSOR_DAEMON_FAILED',
              source: 'job',
              level: 'fatal'
            });
            closeError = error;
          }
          try {
            await runtimePool.end();
          } catch (error) {
            captureOpsException(error, {
              code: 'PROCESSOR_DATABASE_CLOSE_FAILED',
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
        code: 'PROCESSOR_DATABASE_CLOSE_FAILED',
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
  void startOpsProcessor()
    .then(async (processor) => {
      try {
        await processor.finished;
      } finally {
        await processor.close();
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
