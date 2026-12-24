import type { FailsafeConfig } from '../config.js';
import { sendCollectorFailureNotice } from './alertService.js';
import { createOpsStore } from '../storage/store.js';
import type { AlertSenderLease } from '../storage/store.js';
import { captureOpsException } from '../telemetry/runtimeTelemetry.js';
import { resolveConfiguredZaloRecipients, resolveZaloRecipients } from './recipientResolver.js';

export async function runFailsafe(config: FailsafeConfig, fetchImpl?: typeof fetch): Promise<void> {
  // This is the last-resort notice: the configured recipients must be reachable even when the shared
  // database (often the reason the collector died) is locked, broken or has no verifiable link.
  const configured = resolveConfiguredZaloRecipients(
    config.zaloRecipientKey,
    config.zaloChatHashSecret,
    config.recipientIds
  );
  const configuredHashes = new Set(configured.map((recipient) => recipient.recipientHash));
  let recipients = configured;
  let store: ReturnType<typeof createOpsStore> | undefined;
  let lease: AlertSenderLease | null = null;
  try {
    store = createOpsStore(config.dbPath, undefined, config.zaloRecipientKey, {
      busyTimeoutMs: 1_000
    });
    recipients = [
      ...configured,
      ...resolveZaloRecipients(store, config.zaloRecipientKey, config.zaloChatHashSecret).filter(
        (recipient) => !configuredHashes.has(recipient.recipientHash)
      )
    ];
    lease = store.acquireAlertSenderLease({
      owner: 'ops_web',
      mode: process.env.OPS_ALERT_SENDER_SQLITE_V2 === '1' ? 'v2' : 'legacy',
      now: new Date().toISOString(),
      leaseMs: Math.min(120_000, config.zaloTimeoutMs + 10_000)
    });
  } catch (error) {
    captureOpsException(error, {
      code: 'OPS_FAILSAFE_STORE_UNAVAILABLE',
      source: 'job',
      status: 503
    });
  }

  try {
    await sendCollectorFailureNotice(
      {
        botToken: config.zaloBotToken,
        recipients,
        configuredHashes,
        recipientKey: config.zaloRecipientKey,
        timeoutMs: config.zaloTimeoutMs,
        ...(store ? { store } : {}),
        lease
      },
      fetchImpl
    );
  } finally {
    try {
      if (lease) store?.releaseAlertSenderLease(lease, new Date().toISOString());
      store?.getDatabaseForBackup().close();
    } catch (error) {
      captureOpsException(error, {
        code: 'OPS_FAILSAFE_STORE_CLOSE_FAILED',
        source: 'job',
        status: 500
      });
    }
  }
}
