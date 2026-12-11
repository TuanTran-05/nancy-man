import { describe, expect, it } from 'vitest';

import { readOpsAlertRuntimeConfig, readOpsAlertVerifierServiceConfig } from './notifierConfig.js';

const valid = {
  OPS_ALERT_CHANNEL: 'zalo',
  OPS_ALERT_ZALO_ENDPOINT: 'https://openapi.zalo.me/v3.0/oa/message/cs',
  OPS_ALERT_ZALO_ACCESS_TOKEN_REFERENCE: 'zalo-access-token',
  OPS_ALERT_VERIFIER_SOCKET_PATH: '/run/edutrack-ops/alert-recipient-verifier.sock',
  OPS_ALERT_LINK_DATABASE_PATH: '/srv/edutrack-ops/shared/ops.sqlite',
  OPS_ALERT_RECIPIENT_DECRYPTION_KEY_REFERENCE: 'recipient-key',
  OPS_ALERT_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE: 'platform-verifier-database',
  OPS_SECRET_DIRECTORY: '/run/edutrack-ops/secrets'
};

describe('Ops alert runtime configuration', () => {
  it('requires Zalo and a bounded trusted endpoint even when the sender flag is disabled', () => {
    expect(() => readOpsAlertRuntimeConfig({ ...valid, OPS_ALERT_CHANNEL: undefined })).toThrow(
      'OPS_ALERT_CHANNEL'
    );
    expect(() => readOpsAlertRuntimeConfig({ ...valid, OPS_ALERT_CHANNEL: 'email' })).toThrow(
      'OPS_ALERT_CHANNEL'
    );
    expect(() =>
      readOpsAlertRuntimeConfig({ ...valid, OPS_ALERT_ZALO_ENDPOINT: 'http://openapi.zalo.me' })
    ).toThrow('OPS_ALERT_ZALO_ENDPOINT');
    expect(() =>
      readOpsAlertRuntimeConfig({
        ...valid,
        OPS_ALERT_ZALO_ENDPOINT: 'https://untrusted.example/send'
      })
    ).toThrow('OPS_ALERT_ZALO_ENDPOINT');
    expect(() =>
      readOpsAlertRuntimeConfig({
        ...valid,
        OPS_ALERT_ZALO_ENDPOINT: 'https://openapi.zalo.me:8443/send'
      })
    ).toThrow('OPS_ALERT_ZALO_ENDPOINT');
    expect(() =>
      readOpsAlertRuntimeConfig({
        ...valid,
        OPS_ALERT_VERIFIER_SOCKET_PATH: '/srv/www/edutrack/alert.sock'
      })
    ).toThrow('OPS_ALERT_VERIFIER_SOCKET_PATH');
    expect(() =>
      readOpsAlertRuntimeConfig({ ...valid, OPS_ALERT_ZALO_ACCESS_TOKEN: 'raw-provider-secret' })
    ).toThrow('OPS_ALERT_ZALO_ACCESS_TOKEN');
  });

  it('keeps verifier-only database and recipient-key references out of notifier config', () => {
    const notifier = readOpsAlertRuntimeConfig(valid);
    expect(notifier).toEqual({
      channel: 'zalo',
      endpoint: valid.OPS_ALERT_ZALO_ENDPOINT,
      accessTokenReference: valid.OPS_ALERT_ZALO_ACCESS_TOKEN_REFERENCE,
      verifierSocketPath: valid.OPS_ALERT_VERIFIER_SOCKET_PATH,
      secretDirectory: valid.OPS_SECRET_DIRECTORY
    });
    expect(JSON.stringify(notifier)).not.toContain('recipient-key');
    expect(JSON.stringify(notifier)).not.toContain('platform-verifier-database');
  });

  it('validates the separate verifier service references and socket path', () => {
    expect(readOpsAlertVerifierServiceConfig(valid)).toEqual({
      socketPath: valid.OPS_ALERT_VERIFIER_SOCKET_PATH,
      linkDatabasePath: valid.OPS_ALERT_LINK_DATABASE_PATH,
      platformDatabaseUrlReference: valid.OPS_ALERT_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE,
      recipientDecryptionKeyReference: valid.OPS_ALERT_RECIPIENT_DECRYPTION_KEY_REFERENCE,
      secretDirectory: valid.OPS_SECRET_DIRECTORY
    });
    expect(() =>
      readOpsAlertVerifierServiceConfig({
        ...valid,
        OPS_ALERT_RECIPIENT_DECRYPTION_KEY_REFERENCE: ''
      })
    ).toThrow('OPS_ALERT_RECIPIENT_DECRYPTION_KEY_REFERENCE');
    expect(() =>
      readOpsAlertVerifierServiceConfig({
        ...valid,
        OPS_ALERT_PLATFORM_VERIFIER_DATABASE_URL: 'postgres://raw'
      })
    ).toThrow('Raw verifier secrets are forbidden');
  });
});
