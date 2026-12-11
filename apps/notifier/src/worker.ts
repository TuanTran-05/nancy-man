import { captureOpsException } from './telemetry/runtimeTelemetry.js';

import type { SafeAlert } from './channels/safeAlert.js';

type Channel = {
  send: (input: {
    recipientReference: string;
    alert: SafeAlert;
    signal: AbortSignal;
  }) => Promise<{ providerMessageId?: string }>;
};

export class NotificationWorker {
  constructor(
    private readonly input: {
      channels: Record<'zalo' | 'email', Channel>;
      recipientCheck: (
        id: string,
        generation: number
      ) => Promise<'allowed' | 'revoked' | 'unavailable'>;
      repository: {
        beginAttempt: (input: { deliveryId: string }) => Promise<boolean>;
        markDelivered: (input: { deliveryId: string; providerMessageId?: string }) => Promise<void>;
        markAmbiguous: (input: { deliveryId: string; failureCode: 'DELIVERY_AMBIGUOUS' }) => Promise<void>;
        quarantine: (input: {
          deliveryId: string;
          reason: 'RECIPIENT_REVOKED' | 'RECIPIENT_UNAVAILABLE';
        }) => Promise<void>;
        reportProviderFailure: (input: {
          channel: 'zalo' | 'email';
          internal: true;
        }) => Promise<void>;
      };
    }
  ) {}

  async deliver(input: {
    id: string;
    channel: 'zalo' | 'email';
    recipientId: string;
    recipientGeneration: number;
    recipientReference: string;
    alert: SafeAlert;
    signal: AbortSignal;
  }): Promise<{ delivered: boolean }> {
    if (input.signal.aborted) return { delivered: false };
    let status: 'allowed' | 'revoked' | 'unavailable';
    try {
      status = await this.input.recipientCheck(input.recipientId, input.recipientGeneration);
    } catch {
      status = 'unavailable';
    }
    if (status !== 'allowed') {
      await this.input.repository.quarantine({
        deliveryId: input.id,
        reason: status === 'revoked' ? 'RECIPIENT_REVOKED' : 'RECIPIENT_UNAVAILABLE'
      });
      return { delivered: false };
    }
    if (input.signal.aborted || !(await this.input.repository.beginAttempt({ deliveryId: input.id })))
      return { delivered: false };
    try {
      const result = await this.input.channels[input.channel].send({
        recipientReference: input.recipientReference,
        alert: input.alert,
        signal: input.signal
      });
      await this.input.repository.markDelivered({
        deliveryId: input.id,
        ...(result.providerMessageId ? { providerMessageId: result.providerMessageId } : {})
      });
      return { delivered: true };
    } catch (error) {
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'job',
        status: 500
      });
      await this.input.repository.markAmbiguous({
        deliveryId: input.id,
        failureCode: 'DELIVERY_AMBIGUOUS'
      });
      await this.input.repository.reportProviderFailure({ channel: input.channel, internal: true });
      return { delivered: false };
    }
  }
}
