import { captureOpsException } from '../telemetry/runtimeTelemetry.js';
import { KnownNotDeliveredError } from '../outbox/dispatchPending.js';

import { formatSafeAlert, type SafeAlert } from './safeAlert.js';

export function createZaloChannel(input: {
  endpoint: string;
  resolveAccessToken: () => Promise<string>;
  fetch?: typeof globalThis.fetch;
  timeoutMilliseconds?: number;
}): {
  send: (input: {
    recipientReference: string;
    alert: SafeAlert;
    signal?: AbortSignal;
  }) => Promise<{ providerMessageId?: string }>;
} {
  const fetcher = input.fetch ?? globalThis.fetch;
  const timeoutMilliseconds = input.timeoutMilliseconds ?? 10_000;

  return {
    send: async ({ recipientReference, alert, signal }) => {
      const controller = new AbortController();
      const abortFromCaller = () => controller.abort();
      signal?.addEventListener('abort', abortFromCaller, { once: true });
      if (signal?.aborted) controller.abort();
      const timeout = setTimeout(() => controller.abort(), timeoutMilliseconds);
      try {
        const token = await input.resolveAccessToken();
        const response = await fetcher(input.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            recipient_id: recipientReference,
            message: formatSafeAlert(alert).text
          }),
          signal: controller.signal
        });
        if (!response.ok) {
          if (response.status === 429) {
            const retryAfter = response.headers.get('retry-after');
            const seconds = retryAfter !== null ? Number(retryAfter) : NaN;
            const dateDelay = retryAfter && !Number.isFinite(seconds)
              ? Date.parse(retryAfter) - Date.now()
              : NaN;
            const retryAfterMilliseconds = Number.isFinite(seconds)
              ? seconds * 1_000
              : Number.isFinite(dateDelay)
                ? dateDelay
                : 60_000;
            throw new KnownNotDeliveredError('Zalo provider rate limited delivery', retryAfterMilliseconds);
          }
          throw new Error(`Zalo notification failed with HTTP ${response.status}`);
        }
        const responseBody: unknown = await response.json().catch((error) => {
          captureOpsException(error, {
            code: 'UNHANDLED_PROMISE_REJECTION',
            source: 'job',
            status: 500
          });
          return {};
        });
        const providerMessageId =
          typeof responseBody === 'object' && responseBody !== null && 'message_id' in responseBody
            ? String(responseBody.message_id).slice(0, 256)
            : undefined;
        return providerMessageId ? { providerMessageId } : {};
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abortFromCaller);
      }
    }
  };
}
