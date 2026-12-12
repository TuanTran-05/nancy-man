import { describe, expect, it } from 'vitest';

import {
  resolveFailsafeTelemetryHmacFile,
  runFailsafeEntrypoint
} from './failsafe-main.js';

describe('collector failsafe entrypoint telemetry', () => {
  it('uses the failed unit credential directory over the collector env-file path', () => {
    const collectorCredentialPath =
      '/run/credentials/edutrack-ops-collector.service/ops-telemetry-hmac';
    const failsafeCredentialDirectory =
      '/run/credentials/edutrack-ops-collector-failed@sample.service';

    expect(
      resolveFailsafeTelemetryHmacFile({
        OPS_TELEMETRY_HMAC_FILE: collectorCredentialPath,
        CREDENTIALS_DIRECTORY: failsafeCredentialDirectory
      })
    ).toBe(`${failsafeCredentialDirectory}/ops-telemetry-hmac`);
  });

  it('uses the configured file path when no unit credential directory is present', () => {
    const configuredPath =
      '/run/credentials/edutrack-ops-collector.service/ops-telemetry-hmac';

    expect(resolveFailsafeTelemetryHmacFile({ OPS_TELEMETRY_HMAC_FILE: configuredPath })).toBe(
      configuredPath
    );
  });

  it('fails closed for an invalid unit credential directory instead of using the env-file path', () => {
    expect(() =>
      resolveFailsafeTelemetryHmacFile({
        OPS_TELEMETRY_HMAC_FILE:
          '/run/credentials/edutrack-ops-collector.service/ops-telemetry-hmac',
        CREDENTIALS_DIRECTORY: 'relative/credentials'
      })
    ).toThrow('CREDENTIALS_DIRECTORY must be an absolute normalized directory');
  });

  it('binds, captures, and flushes the standalone failsafe process', async () => {
    const failure = new Error('failsafe notification failed');
    const order: string[] = [];
    const contexts: Array<Record<string, unknown>> = [];

    await expect(
      runFailsafeEntrypoint({
        telemetry: {
          captureException: (error, context) => {
            expect(error).toBe(failure);
            contexts.push(context);
            order.push('capture');
            return 'EVT_00000000000000000000000025';
          },
          flush: async () => {
            order.push('flush');
          },
          healthy: () => true
        },
        run: async () => {
          throw failure;
        }
      })
    ).rejects.toBe(failure);

    expect(order).toEqual(['capture', 'flush']);
    expect(contexts).toEqual([
      expect.objectContaining({
        code: 'OPS_FAILSAFE_FAILED',
        source: 'provider',
        level: 'fatal'
      })
    ]);
  });
});
