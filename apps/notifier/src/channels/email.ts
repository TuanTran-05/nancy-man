import { formatSafeAlert, type SafeAlert } from './safeAlert.js';

export function createEmailChannel(input: {
  sendMail: (message: {
    to: string;
    subject: string;
    text: string;
    signal?: AbortSignal;
  }) => Promise<{ messageId?: string }>;
}): {
  send: (input: {
    recipientReference: string;
    alert: SafeAlert;
    signal?: AbortSignal;
  }) => Promise<{ providerMessageId?: string }>;
} {
  return {
    send: async ({ recipientReference, alert, signal }) => {
      const message = formatSafeAlert(alert);
      const result = await input.sendMail({
        to: recipientReference,
        subject: message.subject,
        text: message.text,
        ...(signal ? { signal } : {})
      });
      return result.messageId ? { providerMessageId: result.messageId } : {};
    }
  };
}
