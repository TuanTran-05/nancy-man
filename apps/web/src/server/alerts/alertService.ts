import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

import type { AlertDelivery, Incident } from '../../shared/models.js';
import type { AlertSenderLease, OpsStore, ZaloRecipientRecord } from '../storage/store.js';
import { sendZaloText, type ZaloSendConfig, ZaloDeliveryError } from './zaloBotClient.js';
import type { CollectorTransition } from '../collector/collector.js';
import { decryptSecret } from '../security/crypto.js';

export interface AlertServiceDeps {
  store: OpsStore;
  botToken: string;
  recipients: ZaloRecipientRecord[];
  recipientProvider?: () => ZaloRecipientRecord[];
  recipientKey: Buffer;
  timeoutMs: number;
  senderMode?: 'legacy' | 'v2';
  now?: () => Date;
  sender?: (config: ZaloSendConfig, text: string) => Promise<{ messageId: string }>;
  /** Raw `OPS_CONSOLE_URL`; defaults to the process environment. Only a valid vps URL is ever sent. */
  consoleUrl?: string;
}

const COOLDOWN_MS = 30 * 60 * 1000;
const retryDelayMs = (attempt: number) => 60_000 * 2 ** Math.max(0, Math.min(4, attempt - 1));

const CONSOLE_HOST = 'vps.thienuy.edu.vn';
const SSH_GUIDANCE =
  'Nếu man không truy cập được: SSH vào VPS và chạy: sudo -u edutrack-ops-api edutrack-ops status';

/** Only an https URL on exactly `vps.thienuy.edu.vn` (no credentials, port, query or fragment) is accepted. */
function safeConsoleUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== CONSOLE_HOST ||
    url.username ||
    url.password ||
    url.port
  )
    return null;
  return `${url.origin}${url.pathname}`;
}

/** SSH fallback (always) plus the vps console link when `OPS_CONSOLE_URL` is a valid one (OM-2B). */
export function opsAccessGuidance(consoleUrl: string | undefined): string {
  const link = safeConsoleUrl(consoleUrl);
  return [...(link ? [`Console vps: ${link}`] : []), SSH_GUIDANCE].join('\n');
}

export interface FormatAlertInput {
  level: 'warning' | 'critical';
  monitor: string;
  occurrenceCount: number;
  observedAt: string;
  recovered: boolean;
  openedAt?: string;
  recoveredAt?: string | null;
  dedupeKey?: string;
  safeSummary?: string;
  /** Raw `OPS_CONSOLE_URL` (validated by `opsAccessGuidance`). */
  consoleUrl?: string;
}

export interface ParsedAlertDetails {
  errorName: string;
  errorCode: string;
  errorDetail?: string;
  target?: string;
}

export function parseAlertDetails(input: {
  monitor: string;
  dedupeKey?: string;
  safeSummary?: string;
}): ParsedAlertDetails {
  const monitor = input.monitor;
  const dedupeKey = input.dedupeKey ?? '';
  let rawSummary = (input.safeSummary ?? '').trim();

  // Strip Bearer to prevent any auth token leak
  rawSummary = rawSummary.replace(/\bBearer\b/gi, '[auth]');

  // Strip timestamp prefixes like "2026-09-18T22:21:56: "
  rawSummary = rawSummary.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?:\s*/, '').trim();

  // If summary is just generic `${monitor} healthy` or `${monitor} ${level}`, ignore it
  if (
    !rawSummary ||
    rawSummary === `${monitor} healthy` ||
    rawSummary === `${monitor} warning` ||
    rawSummary === `${monitor} critical` ||
    rawSummary === `${monitor} unknown`
  ) {
    rawSummary = '';
  }

  let errorName: string;
  let errorCode = '';
  let target: string;
  let errorDetail = rawSummary || undefined;

  // 1. Extract errorCode
  const errorCodeMatch =
    rawSummary.match(/\berrorCode:\s*['"]?([A-Za-z0-9_-]+)['"]?/) ||
    rawSummary.match(/\b([1-5]\d{2})\s+([a-z0-9_]+):/i) ||
    rawSummary.match(/\b(HTTP\s+[1-5]\d{2})\b/i);
  if (errorCodeMatch) {
    errorCode = errorCodeMatch[2] ? `${errorCodeMatch[1]} ${errorCodeMatch[2]}` : errorCodeMatch[1];
  } else if (dedupeKey) {
    const parts = dedupeKey.split(':');
    if (parts.length > 1 && parts[1] && parts[1] !== 'errors_state') {
      errorCode = parts.slice(1).join(':');
    }
  }

  // 2. Extract target / actor
  const apiRouteMatch = rawSummary.match(/\[API_ERROR\]\s+([A-Z]+\s+\/[^\s]+)/);
  const moduleTagMatch = rawSummary.match(/\[([A-Za-z0-9_/.-]+)\]/);
  const userMatch = rawSummary.match(/\b(?:user|account|actor)(?:Id)?[:=]\s*([A-Za-z0-9_.-]+)/i);

  if (userMatch) {
    target = `User: ${userMatch[1]}`;
  } else if (apiRouteMatch) {
    target = `Route: ${apiRouteMatch[1]}`;
  } else if (moduleTagMatch && moduleTagMatch[1] !== 'API_ERROR') {
    target = `Module: ${moduleTagMatch[1]}`;
  } else if (monitor === 'postgres') {
    target = 'Cơ sở dữ liệu PostgreSQL (127.0.0.1:5432)';
  } else if (monitor === 'backup') {
    target = 'Hệ thống lưu trữ sao lưu (Backups)';
  } else if (monitor === 'cron') {
    target = 'Hệ thống tác vụ nền (Cron)';
  } else if (monitor === 'app_liveness' || monitor === 'app_health' || monitor === 'app_process') {
    target = 'Ứng dụng EduTrack (http://127.0.0.1:3000)';
  } else if (monitor === 'beszel') {
    target = 'Agent giám sát hạ tầng Beszel';
  } else {
    target = 'Hệ thống (Background / System)';
  }

  // 3. Extract errorName
  if (rawSummary.includes('DeprecationWarning') || rawSummary.includes('trace-deprecation')) {
    errorName = 'Cảnh báo Deprecation trong Node.js / pg driver';
  } else if (rawSummary.includes('[API_ERROR]')) {
    const msgMatch = rawSummary.match(
      /\[API_ERROR\]\s+[A-Z]+\s+\/[^\s]+\s+\d{3}\s+[^:]+:\s*(.+?)(?:\s*\(eventId:|\s*$)/
    );
    errorName = msgMatch ? msgMatch[1].trim() : 'Lỗi yêu cầu API';
  } else if (rawSummary.includes('Error:')) {
    const errorMatch = rawSummary.match(/Error:\s*(.+?)(?:\s*at\s|\s*\{|\s*statusCode:|$)/);
    errorName = errorMatch ? errorMatch[1].trim() : 'Lỗi ngoại lệ ứng dụng';
  } else if (monitor === 'postgres') {
    if (errorCode === 'postgres_unreachable')
      errorName = 'Không thể kết nối cơ sở dữ liệu PostgreSQL';
    else if (errorCode === 'postgres_locked')
      errorName = 'Tắc nghẽn khóa truy vấn PostgreSQL (Lock contention)';
    else if (errorCode === 'connections_warning')
      errorName = 'Số lượng kết nối PostgreSQL vượt ngưỡng an toàn';
    else errorName = 'Sự cố cơ sở dữ liệu PostgreSQL';
  } else if (monitor === 'backup') {
    if (errorCode === 'backup_disk_warning')
      errorName = 'Dung lượng ổ đĩa sao lưu chạm ngưỡng cảnh báo';
    else if (errorCode === 'backup_stale')
      errorName = 'Không phát hiện bản sao lưu mới trong 24 giờ qua';
    else errorName = 'Sự cố hệ thống sao lưu';
  } else if (monitor === 'cron') {
    if (errorCode === 'cron_failed') errorName = 'Tác vụ định kỳ (Cron) thực thi thất bại';
    else if (errorCode === 'cron_late') errorName = 'Tác vụ định kỳ (Cron) bị trễ lịch trình';
    else errorName = 'Sự cố tác vụ định kỳ Cron';
  } else if (errorCode === 'app_identity_missing') {
    errorName = 'Không xác thực được health nội bộ của EduTrack (token thiếu hoặc lệch)';
  } else if (monitor === 'app_liveness') {
    errorName = 'Ứng dụng EduTrack không phản hồi (App down / Liveness failed)';
  } else if (monitor === 'app_health') {
    errorName = 'Ứng dụng EduTrack báo trạng thái không khỏe mạnh (Healthcheck failed)';
  } else if (monitor === 'app_process') {
    errorName = 'Tiến trình PM2 của EduTrack bị mất hoặc dừng';
  } else {
    errorName = rawSummary ? rawSummary.slice(0, 100) : `Sự cố giám sát ${monitor}`;
  }

  // Format errorDetail: truncate if too long, scrub extra spaces
  if (errorDetail) {
    errorDetail = errorDetail.replace(/\s+/g, ' ').trim();
    if (errorDetail.length > 250) {
      errorDetail = errorDetail.slice(0, 247) + '...';
    }
  }

  return {
    errorName,
    errorCode: errorCode || 'unknown',
    errorDetail,
    target
  };
}

export function formatAlertText(input: FormatAlertInput): string {
  const formatTime = (isoString?: string | null) => {
    if (!isoString) return '';
    const date = new Date(isoString);
    if (!Number.isFinite(date.getTime())) return isoString;
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      dateStyle: 'short',
      timeStyle: 'medium'
    }).format(date);
  };

  const details = parseAlertDetails({
    monitor: input.monitor,
    dedupeKey: input.dedupeKey,
    safeSummary: input.safeSummary
  });

  const lines: string[] = [];

  if (input.recovered) {
    lines.push('RECOVERED: Ops Console');
    lines.push(`Monitor: ${input.monitor}`);
    lines.push(`Trạng thái: recovered`);
    lines.push(`Sự cố đã khắc phục: ${details.errorName}`);
    if (details.errorCode && details.errorCode !== 'unknown') {
      lines.push(`Mã lỗi: ${details.errorCode}`);
    }
    if (details.target) {
      lines.push(`Đối tượng / Vị trí: ${details.target}`);
    }
    if (input.openedAt) {
      lines.push(`Thời gian bắt đầu: ${formatTime(input.openedAt)}`);
      lines.push(`Thời điểm phục hồi: ${formatTime(input.recoveredAt ?? input.observedAt)}`);
      const startMs = new Date(input.openedAt).getTime();
      const endMs = new Date(input.recoveredAt ?? input.observedAt).getTime();
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        const seconds = Math.round((endMs - startMs) / 1000);
        const durationText =
          seconds >= 60 ? `${Math.floor(seconds / 60)} phút ${seconds % 60}s` : `${seconds}s`;
        lines.push(`Thời gian gián đoạn: ${durationText}`);
      }
    } else {
      lines.push(`Thời điểm: ${formatTime(input.observedAt)}`);
    }
    lines.push(`Số lần lặp lại: ${input.occurrenceCount}`);
  } else {
    lines.push(`${input.level.toUpperCase()}: Ops Console`);
    lines.push(`Monitor: ${input.monitor}`);
    lines.push(`Trạng thái: ${input.level}`);
    lines.push(`Lỗi: ${details.errorName}`);
    if (details.errorCode && details.errorCode !== 'unknown') {
      lines.push(`Mã lỗi: ${details.errorCode}`);
    }
    if (details.errorDetail && details.errorDetail !== details.errorName) {
      lines.push(`Chi tiết: ${details.errorDetail}`);
    }
    if (details.target) {
      lines.push(`Đối tượng / Vị trí: ${details.target}`);
    }
    lines.push(`Thời điểm: ${formatTime(input.observedAt)}`);
    lines.push(`Số lần: ${input.occurrenceCount}`);
  }

  lines.push('https://vps.thienuy.edu.vn');
  lines.push(opsAccessGuidance(input.consoleUrl));
  return lines.join('\n');
}

function collectorStoppedText(consoleUrl: string | undefined): string {
  return [
    'CRITICAL: ops-collector stopped; open https://vps.thienuy.edu.vn',
    opsAccessGuidance(consoleUrl)
  ].join('\n');
}

export function createAlertService(deps: AlertServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const sender = deps.sender ?? sendZaloText;
  const senderMode = deps.senderMode ?? 'legacy';
  const hasDelivery = (input: { incidentId: string; kind: AlertDelivery['kind']; since?: string }) =>
    senderMode === 'v2' ? deps.store.hasDeliveryV2(input) : deps.store.hasDelivery(input);
  const enqueueDelivery = (
    input: Parameters<OpsStore['enqueueDelivery']>[0]
  ): AlertDelivery =>
    senderMode === 'v2'
      ? deps.store.enqueueDeliveryV2(input)
      : deps.store.enqueueDelivery(input);
  const quarantineDelivery = (id: string, lease: AlertSenderLease, code: string): void =>
    senderMode === 'v2'
      ? deps.store.quarantineDeliveryV2(id, lease, code)
      : deps.store.quarantineDelivery(id, lease, code);
  const failDelivery = (
    id: string,
    lease: AlertSenderLease,
    input: { state: 'failed' | 'delivery_ambiguous'; errorCode: string; nextAttemptAt: string }
  ): void =>
    senderMode === 'v2'
      ? deps.store.failDeliveryV2(id, lease, input)
      : deps.store.failDelivery(id, lease, input);
  const completeDelivery = (
    id: string,
    lease: AlertSenderLease,
    receiptId: string
  ): void =>
    senderMode === 'v2'
      ? deps.store.completeDeliveryV2(id, lease, receiptId)
      : deps.store.completeDelivery(id, lease, receiptId);
  const consoleUrl = deps.consoleUrl ?? process.env.OPS_CONSOLE_URL;

  function openOrUpdateIncident(input: CollectorTransition): Incident {
    if (input.incidentId) {
      const existing = deps.store.getIncident(input.incidentId);
      if (existing) return existing;
    }
    return deps.store.upsertIncident({
      dedupeKey: input.dedupeKey,
      monitor: input.monitor,
      level: input.level,
      state: input.transition === 'recovered' ? 'recovered' : 'open',
      recoveredAt: input.transition === 'recovered' ? input.sample.observedAt : null,
      acknowledgedAt: null,
      acknowledgedBy: null,
      note: null,
      safeSummary: input.safeSummary,
      now: input.sample.observedAt
    });
  }

  async function queueTransitionDelivery(input: CollectorTransition): Promise<AlertDelivery[]> {
    const incident = openOrUpdateIncident(input);
    const kind: AlertDelivery['kind'] = input.transition === 'recovered' ? 'recovered' : 'opened';
    if (kind === 'recovered' && hasDelivery({ incidentId: incident.id, kind }))
      return [];
    const cooldownMs =
      input.sample.errorCode === 'backup_local_only' ? 24 * 60 * 60_000 : COOLDOWN_MS;
    const since = new Date(now().getTime() - cooldownMs).toISOString();
    if (
      kind !== 'recovered' &&
      hasDelivery({ incidentId: incident.id, kind: 'opened', since })
    )
      return [];
    const deliveryKind: AlertDelivery['kind'] =
      kind !== 'recovered' && hasDelivery({ incidentId: incident.id, kind: 'opened' })
        ? 'reminder'
        : kind;
    const recipients = deps.recipientProvider ? deps.recipientProvider() : deps.recipients;
    return recipients.map((recipient) =>
      enqueueDelivery({
        incidentId: incident.id,
        recipientCiphertext: recipient.recipientCiphertext,
        recipientHash: recipient.recipientHash,
        ...(recipient.principalId ? { recipientPrincipalId: recipient.principalId } : {}),
        ...(recipient.principalNs ? { recipientPrincipalNs: recipient.principalNs } : {}),
        ...(recipient.linkGeneration !== undefined
          ? { recipientGeneration: recipient.linkGeneration }
          : {}),
        kind: deliveryKind,
        nextAttemptAt: now().toISOString(),
        lastErrorCode: null
      })
    );
  }

  async function deliverDueAlerts(at: Date = now(), limit = 50): Promise<void> {
    const lease = deps.store.acquireAlertSenderLease({
      owner: 'ops_api',
      mode: senderMode,
      now: at.toISOString(),
      leaseMs: Math.min(120_000, deps.timeoutMs + 10_000)
    });
    if (!lease) return;
    try {
      const deliveries =
        senderMode === 'v2'
          ? deps.store.claimDueDeliveriesV2(at.toISOString(), limit, lease)
          : deps.store.claimDueDeliveries(at.toISOString(), limit, lease);
      for (const delivery of deliveries) {
      const incident = delivery.incidentId
        ? deps.store.getIncident(delivery.incidentId)
        : undefined;
      const text =
        delivery.kind === 'collector_failed'
          ? collectorStoppedText(consoleUrl)
          : formatAlertText({
              consoleUrl,
              level: incident?.level ?? 'critical',
              monitor: incident?.monitor ?? 'collector',
              occurrenceCount: incident?.occurrenceCount ?? delivery.attemptCount,
              observedAt: incident?.lastSeenAt ?? at.toISOString(),
              recovered: delivery.kind === 'recovered',
              openedAt: incident?.openedAt,
              recoveredAt:
                incident?.recoveredAt ??
                (delivery.kind === 'recovered' ? at.toISOString() : undefined),
              dedupeKey: incident?.dedupeKey,
              safeSummary: incident?.safeSummary
            });
      try {
        if (
          !delivery.recipientPrincipalId ||
          !delivery.recipientPrincipalNs ||
          delivery.recipientGeneration === null ||
          delivery.recipientHash === null
        ) {
          quarantineDelivery(delivery.id, lease, 'RECIPIENT_UNVERIFIED');
          continue;
        }
        const recipientStatus = deps.store.checkCurrentRecipient({
          principalId: delivery.recipientPrincipalId,
          principalNs: delivery.recipientPrincipalNs,
          generation: delivery.recipientGeneration,
          recipientHash: delivery.recipientHash
        });
        if (recipientStatus !== 'allowed') {
          quarantineDelivery(
            delivery.id,
            lease,
            recipientStatus === 'revoked' ? 'RECIPIENT_REVOKED' : 'RECIPIENT_UNAVAILABLE'
          );
          continue;
        }
        const recipientId = decryptSecret(delivery.recipientCiphertext, deps.recipientKey);
        if (!/^[A-Za-z0-9_.:-]{1,128}$/u.test(recipientId))
          throw new ZaloDeliveryError('invalid_recipient', false, false);
        const finalRecipientStatus = deps.store.checkCurrentRecipient({
          principalId: delivery.recipientPrincipalId,
          principalNs: delivery.recipientPrincipalNs,
          generation: delivery.recipientGeneration,
          recipientHash: delivery.recipientHash
        });
        if (finalRecipientStatus !== 'allowed') {
          quarantineDelivery(
            delivery.id,
            lease,
            finalRecipientStatus === 'revoked' ? 'RECIPIENT_REVOKED' : 'RECIPIENT_UNAVAILABLE'
          );
          continue;
        }
        if (!deps.store.isAlertSenderLeaseCurrent(lease, at.toISOString())) continue;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), deps.timeoutMs);
        try {
          const result = await sender(
            {
              botToken: deps.botToken,
              recipientId,
              timeoutMs: deps.timeoutMs,
              signal: controller.signal
            },
            text
          );
          completeDelivery(delivery.id, lease, result.messageId);
        } finally {
          clearTimeout(timeout);
        }
      } catch (error) {
        captureOpsException(error, {
          code: 'UNHANDLED_OPS_EXCEPTION',
          source: 'api',
          status: 500
        });
        const failure =
          error instanceof ZaloDeliveryError
            ? error
            : new ZaloDeliveryError('delivery_failed', true, true);
        const nextAttemptAt = new Date(
          at.getTime() +
            (failure.retryable && !failure.ambiguous
              ? retryDelayMs(delivery.attemptCount)
              : 365 * 24 * 60 * 60_000)
        ).toISOString();
        failDelivery(delivery.id, lease, {
          state: failure.ambiguous ? 'delivery_ambiguous' : 'failed',
          errorCode: failure.code,
          nextAttemptAt
        });
      }
      }
    } finally {
      deps.store.releaseAlertSenderLease(lease, at.toISOString());
    }
  }

  return { openOrUpdateIncident, queueTransitionDelivery, deliverDueAlerts };
}

export async function sendCollectorFailureNotice(
  config: Omit<ZaloSendConfig, 'recipientId'> & {
    recipients: ZaloRecipientRecord[];
    recipientKey: Buffer;
    consoleUrl?: string;
    /** Hashes of the root-managed `OPS_ALERT_ZALO_RECIPIENT_UIDS`: sent without any database check. */
    configuredHashes: ReadonlySet<string>;
    /** Absent when the shared database is unavailable; linked recipients are then skipped. */
    store?: Pick<OpsStore, 'checkCurrentRecipient' | 'isAlertSenderLeaseCurrent'>;
    lease?: AlertSenderLease | null;
  },
  fetchImpl?: typeof fetch
): Promise<void> {
  const text = collectorStoppedText(config.consoleUrl ?? process.env.OPS_CONSOLE_URL);
  let delivered = 0;
  const linkedAllowed = (recipient: ZaloRecipientRecord): boolean => {
    const { store, lease } = config;
    if (
      !store ||
      !lease ||
      !recipient.principalId ||
      !recipient.principalNs ||
      recipient.linkGeneration === undefined ||
      !store.isAlertSenderLeaseCurrent(lease, new Date().toISOString())
    )
      return false;
    return (
      store.checkCurrentRecipient({
        principalId: recipient.principalId,
        principalNs: recipient.principalNs,
        generation: recipient.linkGeneration,
        recipientHash: recipient.recipientHash
      }) === 'allowed'
    );
  };
  for (const recipient of config.recipients) {
    try {
      const configured = config.configuredHashes.has(recipient.recipientHash);
      if (!configured && !linkedAllowed(recipient)) continue;
      const recipientId = decryptSecret(recipient.recipientCiphertext, config.recipientKey);
      if (!/^[A-Za-z0-9_.:-]{1,128}$/u.test(recipientId)) continue;
      if (!configured && !linkedAllowed(recipient)) continue;
      await sendZaloText({ ...config, recipientId, fetchImpl }, text);
      delivered += 1;
    } catch (error) {
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'provider',
        status: 500
      });
      // The direct failsafe isolates malformed local state and provider failures per recipient.
    }
  }
  if (delivered === 0) throw new Error('OPS_FAILSAFE_NOTIFICATION_UNDELIVERED');
}
