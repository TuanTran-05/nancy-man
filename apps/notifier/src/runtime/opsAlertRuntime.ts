import type { SafeAlert } from '../channels/safeAlert.js';
import { createZaloChannel } from '../channels/zalo.js';
import {
  createUnixSocketOpsAlertRecipientVerifier,
  type OpsAlertRecipientVerifier
} from '../outbox/opsAlertRecipientVerifier.js';
import { readOpsAlertRuntimeConfig, type OpsAlertRuntimeConfig } from './notifierConfig.js';

export function createLazyOpsAlertRuntime<T>(
  factory: () => Promise<T>
): (enabled: boolean) => Promise<T | undefined> {
  let runtime: Promise<T> | undefined;
  return async (enabled) => {
    if (!enabled) return undefined;
    runtime ??= factory();
    return runtime;
  };
}

export function createOpsAlertRuntime(
  environment: Readonly<Record<string, string | undefined>>,
  dependencies: {
    resolveSecret: (reference: string) => Promise<string | null>;
    verifier?: OpsAlertRecipientVerifier;
    fetch?: typeof globalThis.fetch;
  }
): Promise<{
  verifier: OpsAlertRecipientVerifier;
  send: (
    message: SafeAlert,
    recipient: string,
    signal: AbortSignal
  ) => Promise<{ receiptId?: string }>;
}> {
  return (async () => {
    let config: OpsAlertRuntimeConfig;
    try {
      config = readOpsAlertRuntimeConfig(environment);
    } catch (error) {
      throw new Error('NOTIFIER_ALERT_CONFIG_INVALID', { cause: error });
    }
    let accessToken: string | null;
    try {
      accessToken = await dependencies.resolveSecret(config.accessTokenReference);
    } catch {
      throw new Error('NOTIFIER_ALERT_CONFIG_INVALID');
    }
    if (!accessToken) throw new Error('NOTIFIER_ALERT_CONFIG_INVALID');
    const verifier =
      dependencies.verifier ??
      createUnixSocketOpsAlertRecipientVerifier({ socketPath: config.verifierSocketPath });
    const readiness = await verifier.listCurrentAdminRecipients().catch(() => ({
      status: 'unavailable' as const,
      reasonCode: 'VERIFIER_UNAVAILABLE' as const
    }));
    if (readiness.status !== 'available') {
      throw new Error('NOTIFIER_ALERT_VERIFIER_UNAVAILABLE');
    }
    const channel = createZaloChannel({
      endpoint: config.endpoint,
      resolveAccessToken: async () => accessToken,
      ...(dependencies.fetch ? { fetch: dependencies.fetch } : {})
    });
    return {
      verifier,
      async send(message, recipient, signal) {
        const result = await channel.send({
          recipientReference: recipient,
          alert: message,
          signal
        });
        return result.providerMessageId ? { receiptId: result.providerMessageId } : {};
      }
    };
  })();
}
