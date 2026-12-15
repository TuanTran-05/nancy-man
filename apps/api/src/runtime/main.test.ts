import { describe, expect, it } from 'vitest';

import {
  closeOpsApiResources,
  resolveRuntimeCredentials,
  startTelemetryMaintenanceAfterListeners
} from './main.js';
import { installOpsRuntimeTelemetry } from '../telemetry/runtimeTelemetry.js';

const config = {
  apiHost: '127.0.0.1' as const,
  apiPort: 3100,
  ingestPort: 3102,
  brokerPort: 3103,
  broker: { enabled: false as const },
  publicUrl: 'https://man.thienuy.edu.vn' as const,
  secretDirectory: '/run/credentials/edutrack-ops-api.service',
  databaseUrlReference: 'ops-database-url',
  sessionPepperReference: 'ops-session-pepper',
  rateLimitPepperReference: 'ops-rate-limit-pepper',
  authSessionPepperReference: 'ops-auth-session-pepper',
  mfaEncryptionKeyReference: 'ops-mfa-encryption-key',
  passwordFingerprintPepperReference: 'ops-password-fingerprint-pepper',
  legacyMonitoringHmacReference: 'ops-legacy-monitoring-hmac',
  browserContextKey: {
    id: 'edutrack-browser-v1',
    secretReference: 'browser-context-edutrack-v1'
  },
  objectStoreDirectory: '/var/lib/edutrack-ops/object-store',
  browserCorsOrigins: ['https://thienuy.edu.vn'],
  telemetry: { enabled: false as const },
  sqlWorker: { enabled: false as const },
  configAgent: { enabled: false as const }
};

describe('resolveRuntimeCredentials', () => {
  it('loads all required credentials before starting the Ops API', async () => {
    const requested: string[] = [];

    await expect(
      resolveRuntimeCredentials({
        config,
        resolveSecret: async (reference) => {
          requested.push(reference);
          if (reference === 'ops-mfa-encryption-key')
            return Buffer.alloc(32, 7).toString('base64url');
          return `value-for-${reference}`;
        }
      })
    ).resolves.toEqual({
      databaseUrl: 'value-for-ops-database-url',
      sessionPepper: 'value-for-ops-session-pepper',
      rateLimitPepper: 'value-for-ops-rate-limit-pepper',
      browserContextKey: 'value-for-browser-context-edutrack-v1',
      authSessionPepper: 'value-for-ops-auth-session-pepper',
      passwordFingerprintPepper: 'value-for-ops-password-fingerprint-pepper',
      legacyMonitoringHmacSecret: 'value-for-ops-legacy-monitoring-hmac',
      mfaEncryptionKey: expect.any(Buffer)
    });
    expect(requested.sort()).toEqual([
      'browser-context-edutrack-v1',
      'ops-auth-session-pepper',
      'ops-database-url',
      'ops-legacy-monitoring-hmac',
      'ops-mfa-encryption-key',
      'ops-password-fingerprint-pepper',
      'ops-rate-limit-pepper',
      'ops-session-pepper'
    ]);
  });

  it('fails closed without putting a missing credential reference in the startup error', async () => {
    await expect(
      resolveRuntimeCredentials({
        config,
        resolveSecret: async (reference) =>
          reference === 'ops-database-url' ? 'postgres://ops:password@localhost/ops' : null
      })
    ).rejects.toThrow('Ops API runtime credentials are unavailable');
  });

  it('resolves the SQL worker HMAC only when the private worker client is enabled', async () => {
    await expect(
      resolveRuntimeCredentials({
        config: {
          ...config,
          sqlWorker: {
            enabled: true,
            socketPath: '/run/edutrack-ops/sql-worker.sock',
            hmacSecretReference: 'ops-sql-worker-hmac',
            auditEncryptionKeyReference: 'ops-sql-audit-encryption-key'
          }
        },
        resolveSecret: async (reference) => {
          if (
            reference === 'ops-mfa-encryption-key' ||
            reference === 'ops-sql-audit-encryption-key'
          )
            return Buffer.alloc(32, 7).toString('base64url');
          return `value-for-${reference}`;
        }
      })
    ).resolves.toMatchObject({
      sqlWorker: {
        socketPath: '/run/edutrack-ops/sql-worker.sock',
        hmacSecret: 'value-for-ops-sql-worker-hmac',
        auditEncryptionKey: expect.any(Buffer)
      }
    });
  });

  it('loads the Config Agent protocol HMAC only when read-only Variables is enabled', async () => {
    await expect(
      resolveRuntimeCredentials({
        config: {
          ...config,
          configAgent: {
            enabled: true,
            socketPath: '/run/edutrack-config-agent/agent.sock',
            protocolHmacKeyReference: 'ops-config-agent-hmac',
            protocolHmacKeyId: 'config-agent-2026-08-31',
            expectedManifestVersion: '2026-08-31',
            expectedCatalogVersion: '2026-08-31',
            expectedCatalogDigest: `sha256:${'b'.repeat(64)}`,
            connectTimeoutMs: 1000,
            readTimeoutMs: 2000,
            totalTimeoutMs: 5000,
            maximumResponseBytes: 1_048_576
          }
        },
        resolveSecret: async (reference) => {
          if (reference === 'ops-mfa-encryption-key')
            return Buffer.alloc(32, 7).toString('base64url');
          return `value-for-${reference}`;
        }
      })
    ).resolves.toMatchObject({
      configAgent: {
        socketPath: '/run/edutrack-config-agent/agent.sock',
        protocolHmacKey: 'value-for-ops-config-agent-hmac'
      }
    });
  });
});

describe('startTelemetryMaintenanceAfterListeners', () => {
  it('waits for listeners to become ready before starting immediate telemetry flushes', async () => {
    const order: string[] = [];
    let releaseListeners!: () => void;
    const listenersReady = new Promise<void>((resolve) => {
      releaseListeners = resolve;
    });

    const started = startTelemetryMaintenanceAfterListeners(
      async () => {
        order.push('listeners-starting');
        await listenersReady;
        order.push('listeners-ready');
        return 'listeners';
      },
      () => {
        order.push('telemetry-maintenance-started');
        return () => order.push('telemetry-maintenance-stopped');
      }
    );

    await Promise.resolve();
    expect(order).toEqual(['listeners-starting']);

    releaseListeners();
    await expect(started).resolves.toEqual({
      listeners: 'listeners',
      stopTelemetryMaintenance: expect.any(Function)
    });
    expect(order).toEqual(['listeners-starting', 'listeners-ready', 'telemetry-maintenance-started']);
  });
});

describe('resolveRuntimeCredentials broker credentials (OM-12b)', () => {
  const brokerConfig = {
    ...config,
    broker: {
      enabled: true as const,
      verifierDatabaseUrlReference: 'platform-verifier-database-url',
      consoleSecretReference: 'platform-console-v1'
    }
  };
  const resolveSecret = async (reference: string) =>
    reference === 'ops-mfa-encryption-key' ? Buffer.alloc(32, 7).toString('base64url') : `value-for-${reference}`;

  it('does not request platform secrets while the broker is disabled', async () => {
    const requested: string[] = [];
    const credentials = await resolveRuntimeCredentials({
      config,
      resolveSecret: async (reference) => {
        requested.push(reference);
        return resolveSecret(reference);
      }
    });
    expect(credentials.broker).toBeUndefined();
    expect(requested.some((reference) => reference.startsWith('platform-'))).toBe(false);
  });

  it('loads the verifier DSN and console secret only when the broker is enabled', async () => {
    await expect(resolveRuntimeCredentials({ config: brokerConfig, resolveSecret })).resolves.toMatchObject({
      broker: {
        verifierDatabaseUrl: 'value-for-platform-verifier-database-url',
        consoleSecret: 'value-for-platform-console-v1'
      }
    });
  });

  it('fails closed when either broker credential is missing', async () => {
    for (const missing of ['platform-verifier-database-url', 'platform-console-v1']) {
      await expect(
        resolveRuntimeCredentials({
          config: brokerConfig,
          resolveSecret: async (reference) => (reference === missing ? null : resolveSecret(reference))
        })
      ).rejects.toThrow('Ops API runtime credentials are unavailable');
    }
  });
});

describe('closeOpsApiResources', () => {
  it('captures a hostile pool cleanup while telemetry is bound and preserves the primary error', async () => {
    const primaryFailure = new Error('API startup failed');
    const cleanupFailure = new Error('pool close failed');
    const captured: unknown[] = [];
    const order: string[] = [];
    const disposeTelemetry = installOpsRuntimeTelemetry({
      captureException: (error, context) => {
        order.push('capture');
        captured.push({ error, context });
        return 'EVT_00000000000000000000000000';
      },
      flush: async () => undefined,
      healthy: () => true
    });

    try {
      await expect(
        closeOpsApiResources({
          hasPrimaryFailure: true,
          primaryFailure,
          closePool: async () => {
            order.push('pool:end');
            throw cleanupFailure;
          },
          stopTelemetry: async () => {
            order.push('telemetry:stop');
          }
        })
      ).rejects.toBe(primaryFailure);
    } finally {
      disposeTelemetry();
    }

    expect(captured).toEqual([
      {
        error: cleanupFailure,
        context: { code: 'API_DATABASE_CLOSE_FAILED', source: 'database' }
      }
    ]);
    expect(order).toEqual(['pool:end', 'capture', 'telemetry:stop']);
  });
});
