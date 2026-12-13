import { describe, expect, it } from 'vitest';

import { readOpsRuntimeConfig } from './runtimeConfig.js';

const validEnvironment = {
  OPS_API_HOST: '127.0.0.1',
  OPS_API_PORT: '3100',
  OPS_PUBLIC_URL: 'https://man.thienuy.edu.vn',
  OPS_SECRET_DIRECTORY: '/run/credentials/edutrack-ops-api.service',
  OPS_DATABASE_URL_REFERENCE: 'ops-database-url',
  OPS_SESSION_PEPPER_REFERENCE: 'ops-session-pepper',
  OPS_RATE_LIMIT_PEPPER_REFERENCE: 'ops-rate-limit-pepper',
  OPS_AUTH_SESSION_PEPPER_REFERENCE: 'ops-auth-session-pepper',
  OPS_MFA_ENCRYPTION_KEY_REFERENCE: 'ops-mfa-encryption-key',
  OPS_PASSWORD_FINGERPRINT_PEPPER_REFERENCE: 'ops-password-fingerprint-pepper',
  OPS_LEGACY_MONITORING_HMAC_REFERENCE: 'ops-legacy-monitoring-hmac',
  OPS_BROWSER_CONTEXT_KEY_ID: 'edutrack-browser-v1',
  OPS_BROWSER_CONTEXT_KEY_REFERENCE: 'browser-context-edutrack-v1',
  OPS_OBJECT_STORE_DIRECTORY: '/var/lib/edutrack-ops/object-store',
  OPS_BROWSER_CORS_ORIGINS: 'https://thienuy.edu.vn',
  OPS_TELEMETRY_ENABLED: 'true',
  OPS_TELEMETRY_INGEST_URL: 'https://man.thienuy.edu.vn/api/v1/ingest/server',
  OPS_TELEMETRY_KEY_ID: 'edutrack-ops-api',
  OPS_TELEMETRY_HMAC_SECRET_REFERENCE: 'ops-telemetry-hmac',
  OPS_TELEMETRY_RELEASE: '0123456789abcdef0123456789abcdef01234567',
  OPS_TELEMETRY_SPOOL_ROOT: '/var/lib/edutrack-ops/telemetry',
  OPS_TELEMETRY_SPOOL_DIRECTORY: '/var/lib/edutrack-ops/telemetry/api',
  OPS_SQL_WORKER_ENABLED: 'false',
  OPS_VARIABLES_READ_ONLY_ENABLED: 'false'
};

describe('readOpsRuntimeConfig', () => {
  it('accepts a loopback-only collector configuration with credential references', () => {
    expect(readOpsRuntimeConfig(validEnvironment)).toEqual({
      apiHost: '127.0.0.1',
      apiPort: 3100,
      ingestPort: 3102,
      brokerPort: 3103,
      broker: { enabled: false },
      publicUrl: 'https://man.thienuy.edu.vn',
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
      telemetry: {
        enabled: true,
        endpoint: 'https://man.thienuy.edu.vn/api/v1/ingest/server',
        keyId: 'edutrack-ops-api',
        hmacSecretReference: 'ops-telemetry-hmac',
        release: '0123456789abcdef0123456789abcdef01234567',
        spoolRoot: '/var/lib/edutrack-ops/telemetry',
        spoolDirectory: '/var/lib/edutrack-ops/telemetry/api'
      },
      sqlWorker: { enabled: false },
      configAgent: { enabled: false },
      logQuota: {
        softBytes: 1_000_000_000,
        hardBytes: 1_500_000_000,
        spillBytes: 100_000_000,
        spoolBytes: 100_000_000,
        reserveBytes: 2_147_483_648,
        lowWarningDays: 30,
        lowWarningMinFreeBytes: 4_000_000_000,
        errorOnlyBelowFreeBytes: 2_500_000_000
      }
    });
  });

  it('accepts either canonical public host while rejecting lookalike hosts', () => {
    expect(
      readOpsRuntimeConfig({
        ...validEnvironment,
        OPS_PUBLIC_URL: 'https://vps.thienuy.edu.vn',
        OPS_TELEMETRY_INGEST_URL: 'https://vps.thienuy.edu.vn/api/v1/ingest/server'
      })
    ).toMatchObject({
      publicUrl: 'https://vps.thienuy.edu.vn',
      telemetry: { endpoint: 'https://vps.thienuy.edu.vn/api/v1/ingest/server' }
    });

    expect(() =>
      readOpsRuntimeConfig({ ...validEnvironment, OPS_PUBLIC_URL: 'https://man.thienuy.edu.vn.evil' })
    ).toThrow('OPS_PUBLIC_URL must be a canonical Ops host');
  });

  it('reads the OM-21 log quota from OPS_LOG_* and fails closed on an invalid quota', () => {
    expect(
      readOpsRuntimeConfig({ ...validEnvironment, OPS_LOG_SPOOL_BYTES: '52428800' }).logQuota
    ).toMatchObject({ spoolBytes: 52_428_800, spillBytes: 100_000_000 });
    expect(() =>
      readOpsRuntimeConfig({ ...validEnvironment, OPS_LOG_RESERVE_BYTES: '1073741824' })
    ).toThrow('INVALID_LOG_QUOTA');
  });

  it('requires signed telemetry configuration in production', () => {
    const environment = { ...validEnvironment, NODE_ENV: 'production' } as Record<
      string,
      string | undefined
    >;
    delete environment.OPS_TELEMETRY_HMAC_SECRET_REFERENCE;

    expect(() => readOpsRuntimeConfig(environment)).toThrow(/OPS_TELEMETRY_HMAC_SECRET_REFERENCE/);
  });

  it('refuses a non-loopback listener that would expose the Node API directly', () => {
    expect(() => readOpsRuntimeConfig({ ...validEnvironment, OPS_API_HOST: '0.0.0.0' })).toThrow(
      /loopback/i
    );
  });

  it('refuses a raw database URL in the environment instead of a secure credential reference', () => {
    expect(() =>
      readOpsRuntimeConfig({
        ...validEnvironment,
        OPS_DATABASE_URL: 'postgres://ops:secret@127.0.0.1/edutrack_ops'
      })
    ).toThrow(/credential reference/i);
  });

  it('refuses wildcard, non-HTTPS, and path-based browser origins', () => {
    for (const origin of ['*', 'http://thienuy.edu.vn', 'https://thienuy.edu.vn/telemetry']) {
      expect(() =>
        readOpsRuntimeConfig({ ...validEnvironment, OPS_BROWSER_CORS_ORIGINS: origin })
      ).toThrow(/origin/i);
    }
  });

  it('refuses automatic migrations at API startup', () => {
    expect(() => readOpsRuntimeConfig({ ...validEnvironment, OPS_AUTO_MIGRATE: 'true' })).toThrow(
      /migration/i
    );
  });

  it('requires a private socket and credential reference before enabling the SQL worker client', () => {
    expect(
      readOpsRuntimeConfig({
        ...validEnvironment,
        OPS_SQL_WORKER_ENABLED: 'true',
        OPS_SQL_SOCKET_PATH: '/run/edutrack-ops/sql-worker.sock',
        OPS_SQL_WORKER_HMAC_REFERENCE: 'ops-sql-worker-hmac',
        OPS_SQL_AUDIT_ENCRYPTION_KEY_REFERENCE: 'ops-sql-audit-encryption-key'
      })
    ).toMatchObject({
      sqlWorker: {
        enabled: true,
        socketPath: '/run/edutrack-ops/sql-worker.sock',
        hmacSecretReference: 'ops-sql-worker-hmac',
        auditEncryptionKeyReference: 'ops-sql-audit-encryption-key'
      }
    });
  });

  it('requires a dedicated password fingerprint pepper reference', () => {
    const environment = { ...validEnvironment };
    delete (environment as Record<string, string | undefined>)[
      'OPS_PASSWORD_FINGERPRINT_PEPPER_REFERENCE'
    ];
    expect(() => readOpsRuntimeConfig(environment)).toThrow(/PASSWORD_FINGERPRINT/);
  });

  it('requires a bounded authenticated Config Agent contract before enabling read-only Variables', () => {
    expect(
      readOpsRuntimeConfig({
        ...validEnvironment,
        OPS_VARIABLES_READ_ONLY_ENABLED: 'true',
        OPS_CONFIG_AGENT_SOCKET_PATH: '/run/edutrack-config-agent/agent.sock',
        OPS_CONFIG_AGENT_HMAC_REFERENCE: 'ops-config-agent-hmac',
        OPS_CONFIG_AGENT_HMAC_KEY_ID: 'config-agent-2026-08-31',
        OPS_CONFIG_AGENT_MANIFEST_VERSION: '2026-08-31',
        OPS_CONFIG_AGENT_CATALOG_VERSION: '2026-08-31',
        OPS_CONFIG_AGENT_CATALOG_DIGEST: `sha256:${'b'.repeat(64)}`,
        OPS_CONFIG_AGENT_CONNECT_TIMEOUT_MS: '1000',
        OPS_CONFIG_AGENT_READ_TIMEOUT_MS: '2000',
        OPS_CONFIG_AGENT_TOTAL_TIMEOUT_MS: '5000',
        OPS_CONFIG_AGENT_MAX_RESPONSE_BYTES: '1048576'
      })
    ).toMatchObject({
      configAgent: {
        enabled: true,
        socketPath: '/run/edutrack-config-agent/agent.sock',
        protocolHmacKeyReference: 'ops-config-agent-hmac',
        protocolHmacKeyId: 'config-agent-2026-08-31',
        maximumResponseBytes: 1_048_576
      }
    });
  });

  it('fails closed when Variables is enabled with an invalid response limit or raw protocol key', () => {
    expect(() =>
      readOpsRuntimeConfig({
        ...validEnvironment,
        OPS_VARIABLES_READ_ONLY_ENABLED: 'true',
        OPS_CONFIG_AGENT_SOCKET_PATH: '/run/edutrack-config-agent/agent.sock',
        OPS_CONFIG_AGENT_HMAC_REFERENCE: 'ops-config-agent-hmac',
        OPS_CONFIG_AGENT_HMAC: 'raw-secret',
        OPS_CONFIG_AGENT_HMAC_KEY_ID: 'config-agent-2026-08-31',
        OPS_CONFIG_AGENT_MANIFEST_VERSION: '2026-08-31',
        OPS_CONFIG_AGENT_CATALOG_VERSION: '2026-08-31',
        OPS_CONFIG_AGENT_CATALOG_DIGEST: `sha256:${'b'.repeat(64)}`,
        OPS_CONFIG_AGENT_CONNECT_TIMEOUT_MS: '1000',
        OPS_CONFIG_AGENT_READ_TIMEOUT_MS: '2000',
        OPS_CONFIG_AGENT_TOTAL_TIMEOUT_MS: '5000',
        OPS_CONFIG_AGENT_MAX_RESPONSE_BYTES: '1048577'
      })
    ).toThrow(/response bytes|forbidden/i);
  });

  it('keeps draft, runtime, and build rollout gates independent', () => {
    const enabled = {
      ...validEnvironment,
      OPS_VARIABLES_READ_ONLY_ENABLED: 'true',
      OPS_CONFIG_AGENT_SOCKET_PATH: '/run/edutrack-config-agent/agent.sock',
      OPS_CONFIG_AGENT_HMAC_REFERENCE: 'ops-config-agent-hmac',
      OPS_CONFIG_AGENT_HMAC_KEY_ID: 'config-agent-2026-08-31',
      OPS_CONFIG_AGENT_MANIFEST_VERSION: '2026-08-31',
      OPS_CONFIG_AGENT_CATALOG_VERSION: '2026-08-31',
      OPS_CONFIG_AGENT_CATALOG_DIGEST: `sha256:${'b'.repeat(64)}`,
      OPS_CONFIG_AGENT_CONNECT_TIMEOUT_MS: '1000',
      OPS_CONFIG_AGENT_READ_TIMEOUT_MS: '2000',
      OPS_CONFIG_AGENT_TOTAL_TIMEOUT_MS: '5000',
      OPS_CONFIG_AGENT_MAX_RESPONSE_BYTES: '1048576',
      OPS_VARIABLES_DRAFT_ENABLED: 'true',
      OPS_VARIABLES_RUNTIME_APPLY_ENABLED: 'false',
      OPS_VARIABLES_BUILD_APPLY_ENABLED: 'true'
    };
    expect(readOpsRuntimeConfig(enabled).configAgent).toMatchObject({
      enabled: true,
      draftEnabled: true,
      runtimeApplyEnabled: false,
      buildApplyEnabled: true
    });
  });

  describe('ingest-only and broker listeners (OM-12b)', () => {
    it('honours OPS_INGEST_PORT and OPS_BROKER_PORT; broker stays disabled by default', () => {
      const config = readOpsRuntimeConfig({
        ...validEnvironment,
        OPS_INGEST_PORT: '4102',
        OPS_BROKER_PORT: '4103'
      });
      expect(config.ingestPort).toBe(4102);
      expect(config.brokerPort).toBe(4103);
      expect(config.broker).toEqual({ enabled: false });
    });

    it('runtimeConfig rejects equal ports', () => {
      for (const override of [
        { OPS_INGEST_PORT: '3100' },
        { OPS_BROKER_PORT: '3100' },
        { OPS_INGEST_PORT: '3105', OPS_BROKER_PORT: '3105' }
      ]) {
        expect(() => readOpsRuntimeConfig({ ...validEnvironment, ...override })).toThrow(
          /must differ|different/iu
        );
      }
    });

    it('rejects invalid or privileged ingest/broker ports', () => {
      for (const name of ['OPS_INGEST_PORT', 'OPS_BROKER_PORT']) {
        for (const value of ['abc', '80', '1023', '65536', '3102.5', '-1', '']) {
          const environment: Record<string, string> = { ...validEnvironment, [name]: value };
          if (value === '') {
            // blank means "use the default"
            expect(() => readOpsRuntimeConfig(environment)).not.toThrow();
            continue;
          }
          expect(() => readOpsRuntimeConfig(environment), `${name}=${value}`).toThrow(
            new RegExp(name, 'u')
          );
        }
      }
    });

    it('runtimeConfig rejects non-loopback: the listeners always bind OPS_API_HOST (loopback)', () => {
      expect(() =>
        readOpsRuntimeConfig({
          ...validEnvironment,
          OPS_API_HOST: '0.0.0.0',
          OPS_INGEST_PORT: '3102'
        })
      ).toThrow(/loopback/iu);
      expect(readOpsRuntimeConfig(validEnvironment).apiHost).toBe('127.0.0.1');
    });

    it('OPS_BROKER_ENABLED=true requires both credential references', () => {
      const enabled = { ...validEnvironment, OPS_BROKER_ENABLED: 'true' };
      expect(() => readOpsRuntimeConfig(enabled)).toThrow(
        /OPS_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE/u
      );
      expect(() =>
        readOpsRuntimeConfig({
          ...enabled,
          OPS_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE: 'platform-verifier-database-url'
        })
      ).toThrow(/OPS_PLATFORM_CONSOLE_SECRET_REFERENCE/u);
      expect(
        readOpsRuntimeConfig({
          ...enabled,
          OPS_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE: 'platform-verifier-database-url',
          OPS_PLATFORM_CONSOLE_SECRET_REFERENCE: 'platform-console-v1'
        }).broker
      ).toEqual({
        enabled: true,
        verifierDatabaseUrlReference: 'platform-verifier-database-url',
        consoleSecretReference: 'platform-console-v1'
      });
    });

    it('rejects raw DSN/secret values and non-boolean flags instead of credential references', () => {
      const enabled = {
        ...validEnvironment,
        OPS_BROKER_ENABLED: 'true',
        OPS_PLATFORM_CONSOLE_SECRET_REFERENCE: 'platform-console-v1'
      };
      expect(() =>
        readOpsRuntimeConfig({
          ...enabled,
          OPS_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE: 'postgres://v:p@h/db'
        })
      ).toThrow(/credential reference/iu);
      expect(() =>
        readOpsRuntimeConfig({ ...validEnvironment, OPS_BROKER_ENABLED: 'yes' })
      ).toThrow(/OPS_BROKER_ENABLED/u);
    });

    it('platform references are ignored while the broker is disabled', () => {
      expect(
        readOpsRuntimeConfig({
          ...validEnvironment,
          OPS_BROKER_ENABLED: 'false',
          OPS_PLATFORM_CONSOLE_SECRET_REFERENCE: 'x'
        }).broker
      ).toEqual({ enabled: false });
    });
  });
});
