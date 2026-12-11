import { readFileSync, realpathSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { createFingerprintKey } from './inventory/fingerprint.js';
import { createInventoryService } from './inventory/inventoryService.js';
import { loadCatalogAndManifest } from './manifestLoader.js';
import { loadEnvelopeKeys, type EnvelopeKey } from './crypto/encryptedEnvelope.js';
import { createRuntimeMutationHandlers } from './changes/runtimeHandlers.js';
import { createConfigApplyReservationVerifier } from './changes/reservationVerifierClient.js';
import {
  readConfigAgentRuntimeConfig,
  type ConfigAgentRuntimeConfig,
  type Environment
} from './runtimeConfig.js';
import {
  createAuthenticatedServer,
  type AgentMutationHandlers,
  type AuthenticatedServer
} from './protocol/authenticatedServer.js';
import {
  createRuntimeTelemetry,
  startRuntimeTelemetryMaintenance
} from '../../../packages/telemetry-sdk/src/runtimeTelemetry.js';
import { installNodeTelemetryLifecycle } from '../../../packages/telemetry-sdk/src/nodeLifecycle.js';
import {
  captureOpsException,
  createConfigAgentRuntimeTelemetry,
  flushRuntimeTelemetryFailOpen,
  installOpsRuntimeTelemetry
} from './telemetry/runtimeTelemetry.js';

export type StartedConfigAgent = Readonly<{
  config: ConfigAgentRuntimeConfig;
  server: AuthenticatedServer;
}>;

export type ConfigAgentStartupErrorCode =
  | 'CONFIG_AGENT_KEY_READ_FAILED'
  | 'CONFIG_AGENT_KEY_EMPTY'
  | 'CONFIG_AGENT_KEY_TOO_LARGE'
  | 'CONFIG_AGENT_KEY_REUSED'
  | 'CONFIG_AGENT_START_FAILED';

export type ConfigAgentStartDependencies = Readonly<{
  changeHandlers?: AgentMutationHandlers;
}>;

function enabledChangeHandlers(
  config: ConfigAgentRuntimeConfig,
  handlers: AgentMutationHandlers | undefined
): AgentMutationHandlers | undefined {
  if (!handlers) return undefined;
  const draft = config.draftEnabled === true;
  const apply = config.runtimeApplyEnabled === true || config.buildApplyEnabled === true;
  const gated: AgentMutationHandlers = {
    ...(handlers.ready ? { ready: handlers.ready } : {}),
    ...(draft && handlers.validate ? { validate: handlers.validate } : {}),
    ...(draft && handlers.save ? { save: handlers.save } : {}),
    ...(apply && handlers.apply ? { apply: handlers.apply } : {}),
    ...(draft && handlers.cancel ? { cancel: handlers.cancel } : {}),
    ...((draft || apply) && handlers.status ? { status: handlers.status } : {}),
    ...(apply && handlers.clearApplyBlock ? { clearApplyBlock: handlers.clearApplyBlock } : {}),
    ...(handlers.supportedStrategies ? { supportedStrategies: handlers.supportedStrategies } : {})
  };
  return Object.keys(gated).length > 0 ? gated : undefined;
}

export class ConfigAgentStartupError extends Error {
  readonly code: ConfigAgentStartupErrorCode;

  constructor(code: ConfigAgentStartupErrorCode) {
    super(code);
    this.name = 'ConfigAgentStartupError';
    this.code = code;
  }
}

function loadCredential(path: string): Buffer {
  let key: Buffer;
  try {
    key = readFileSync(path);
  } catch (error) {
    captureOpsException(error, {
      code: 'UNHANDLED_OPS_EXCEPTION',
      source: 'process',
      status: 500
    });
    throw new ConfigAgentStartupError('CONFIG_AGENT_KEY_READ_FAILED');
  }
  if (key.length === 0) throw new ConfigAgentStartupError('CONFIG_AGENT_KEY_EMPTY');
  if (key.length > 4_096) throw new ConfigAgentStartupError('CONFIG_AGENT_KEY_TOO_LARGE');
  return key;
}

export function loadHmacCredential(path: string): Buffer {
  const key = loadCredential(path);
  const normalized = Buffer.from(key.toString('utf8').trim(), 'utf8');
  key.fill(0);
  if (normalized.length === 0) throw new ConfigAgentStartupError('CONFIG_AGENT_KEY_EMPTY');
  return normalized;
}

function keysMatch(left: Uint8Array, right: Uint8Array): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function assertKeySeparation(
  protocolKey: Uint8Array,
  fingerprintKey: Uint8Array,
  envelopeKeys: readonly EnvelopeKey[]
): void {
  const all = [
    Buffer.from(protocolKey),
    Buffer.from(fingerprintKey),
    ...envelopeKeys.map((key) => key.bytes)
  ];
  for (let first = 0; first < all.length; first += 1) {
    for (let second = first + 1; second < all.length; second += 1) {
      if (keysMatch(all[first]!, all[second]!)) {
        throw new ConfigAgentStartupError('CONFIG_AGENT_KEY_REUSED');
      }
    }
  }
}

export async function startConfigAgent(
  environment: Environment = process.env,
  dependencies: ConfigAgentStartDependencies = {}
): Promise<StartedConfigAgent> {
  const config = readConfigAgentRuntimeConfig(environment);
  const telemetrySecret = config.telemetry.enabled
    ? (() => {
        const key = loadHmacCredential(config.telemetryHmacPath ?? '');
        const secret = key.toString('utf8');
        key.fill(0);
        return secret;
      })()
    : undefined;
  if (config.telemetry.enabled && !telemetrySecret) {
    throw new ConfigAgentStartupError('CONFIG_AGENT_KEY_READ_FAILED');
  }
  const telemetry = config.telemetry.enabled
    ? createConfigAgentRuntimeTelemetry({
        config: config.telemetry,
        hmacSecret: telemetrySecret!
      })
    : createRuntimeTelemetry({
        enabled: false,
        release: '0000000000000000000000000000000000000000',
        service: 'edutrack-ops-config-agent',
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
  try {
    const loaded = loadCatalogAndManifest({
      catalogPath: config.catalogPath,
      manifestPath: config.manifestPath
    });
    const protocolKey = loadHmacCredential(config.protocolKeyPath);
    const fingerprintKey = createFingerprintKey(
      loadHmacCredential(config.fingerprintKeyPath),
      config.fingerprintKeyVersion
    );
    let stagingKeys: EnvelopeKey[];
    let snapshotKeys: EnvelopeKey[];
    try {
      [stagingKeys, snapshotKeys] = await Promise.all([
        loadEnvelopeKeys([
          {
            path: config.stagingKeyPath,
            purpose: 'staging',
            keyId: config.stagingKeyId,
            keyVersion: config.stagingKeyVersion
          },
          ...config.stagingAcceptedOldKeyIds.map((keyId, index) => ({
            path: config.stagingAcceptedOldKeyPaths[index]!,
            purpose: 'staging' as const,
            keyId,
            keyVersion: config.stagingKeyVersion
          }))
        ]),
        loadEnvelopeKeys([
          {
            path: config.snapshotKeyPath,
            purpose: 'snapshot',
            keyId: config.snapshotKeyId,
            keyVersion: config.snapshotKeyVersion
          },
          ...config.snapshotAcceptedOldKeyIds.map((keyId, index) => ({
            path: config.snapshotAcceptedOldKeyPaths[index]!,
            purpose: 'snapshot' as const,
            keyId,
            keyVersion: config.snapshotKeyVersion
          }))
        ])
      ]);
    } catch (error) {
      captureOpsException(error, {
        code: 'CONFIG_AGENT_ENVELOPE_KEY_LOAD_FAILED',
        source: 'process',
        level: 'fatal'
      });
      throw new ConfigAgentStartupError('CONFIG_AGENT_KEY_READ_FAILED');
    }
    assertKeySeparation(protocolKey, fingerprintKey.secret, [...stagingKeys, ...snapshotKeys]);
    const inventoryService = createInventoryService({
      catalog: loaded.catalog,
      manifest: loaded.manifest,
      fingerprintKey
    });
    const configuredHandlers =
      dependencies.changeHandlers ??
      (config.draftEnabled || config.runtimeApplyEnabled || config.buildApplyEnabled
        ? createRuntimeMutationHandlers({
            config,
            loaded,
            fingerprintKey,
            stagingKey: stagingKeys[0]!,
            snapshotKey: snapshotKeys[0]!,
            stagingKeys,
            snapshotKeys,
            verifyReservation: createConfigApplyReservationVerifier({
              socketPath: config.freezeVerifierSocketPath,
              secret: protocolKey
            })
          })
        : undefined);
    const changeHandlers = enabledChangeHandlers(config, configuredHandlers);
    await changeHandlers?.ready?.();
    const server = createAuthenticatedServer({
      socketPath: config.socketPath,
      socketGroup: config.socketGroup,
      protocolKey,
      protocolKeyId: config.protocolKeyId,
      fingerprintKey,
      loaded,
      inventoryService,
      ...(changeHandlers ? { changeHandlers } : {}),
      clockSkewMs: config.clockSkewMs,
      requestTtlMs: config.requestTtlMs,
      ...(config.allowedPeerUid === undefined ? {} : { allowedPeerUid: config.allowedPeerUid }),
      ...(config.allowedPeerGid === undefined ? {} : { allowedPeerGid: config.allowedPeerGid })
    });
    await server.start();
    let closing: Promise<void> | undefined;
    const installedServer: AuthenticatedServer = {
      ...server,
      close: () => {
        closing ??= (async () => {
          let closeError: unknown;
          let hasCloseError = false;
          try {
            await server.close();
          } catch (error) {
            captureOpsException(error, {
              code: 'CONFIG_AGENT_SERVER_CLOSE_FAILED',
              source: 'process'
            });
            closeError = error;
            hasCloseError = true;
          } finally {
            await stopRuntimeTelemetry();
          }
          if (hasCloseError) throw closeError;
        })();
        return closing;
      }
    };
    return { config, server: installedServer };
  } catch (error) {
    captureOpsException(error, {
      code: 'CONFIG_AGENT_STARTUP_FAILED',
      source: 'process',
      level: 'fatal'
    });
    await stopRuntimeTelemetry();
    throw error;
  }
}

async function main(): Promise<void> {
  try {
    await startConfigAgent();
  } catch (error) {
    captureOpsException(error, {
      code: 'UNHANDLED_OPS_EXCEPTION',
      source: 'process',
      status: 500
    });
    const code =
      error instanceof ConfigAgentStartupError ||
      (error instanceof Error && 'code' in error && typeof error.code === 'string')
        ? error.code
        : 'CONFIG_AGENT_START_FAILED';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}

export function isConfigAgentEntrypoint(
  entrypoint: string | undefined,
  moduleUrl: string
): boolean {
  if (!entrypoint) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(entrypoint)).href;
  } catch (error) {
    captureOpsException(error, {
      code: 'UNHANDLED_OPS_EXCEPTION',
      source: 'process',
      status: 500
    });
    return false;
  }
}

if (isConfigAgentEntrypoint(process.argv[1], import.meta.url)) {
  void main();
}
