import type {
  TelemetryEnvelopeV1,
  TelemetrySource
} from '../../../../packages/contracts/src/telemetry.js';

export type SymbolicationStatus = 'symbolicated' | 'unavailable' | 'checksum_mismatch';

/** Sources permitted by `error_issues_source_check` in migration `0002_error_operations.sql`. */
export type ErrorIssueSource =
  | 'browser'
  | 'api'
  | 'database'
  | 'job'
  | 'provider'
  | 'process'
  | 'synthetic';

const allowedTelemetrySources = new Set<TelemetrySource>([
  'browser',
  'api',
  'database',
  'document_store',
  'job',
  'provider',
  'process',
  'deployment',
  'synthetic'
]);

/**
 * Migration `0004_error_source_extensions.sql` added `document_store` and `deployment` to
 * `ingest_envelopes` and `error_events`, leaving `error_issues_source_check` on the original
 * 7-source allowlist. Map extended sources to their closest issue-table counterpart without DDL.
 */
const issueSourceByTelemetrySource: Record<TelemetrySource, ErrorIssueSource> = {
  browser: 'browser',
  api: 'api',
  database: 'database',
  document_store: 'database',
  job: 'job',
  provider: 'provider',
  process: 'process',
  deployment: 'process',
  synthetic: 'synthetic'
};

/** Normalizes any untrusted source value into the 9-source `TelemetrySource` allowlist. */
export function normalizeTelemetrySource(source: unknown): TelemetrySource {
  if (typeof source !== 'string') return 'api';
  const normalized = source.trim().toLowerCase();
  return allowedTelemetrySources.has(normalized as TelemetrySource)
    ? (normalized as TelemetrySource)
    : 'api';
}

/** Maps a telemetry source onto the 7-source `error_issues_source_check` allowlist. */
export function normalizeIssueSource(source: unknown): ErrorIssueSource {
  return issueSourceByTelemetrySource[normalizeTelemetrySource(source)];
}

export type NormalizedEvent = {
  eventId: `EVT_${string}`;
  occurredAt: Date;
  receivedAt: Date;
  source: TelemetrySource;
  severity: 'critical' | 'high' | 'medium' | 'low';
  errorCode: string;
  exceptionType: string;
  safeMessage: string;
  service: string;
  release: string;
  ingestClientId?: string;
  requestId?: `REQ_${string}`;
  traceId?: string;
  route?: string;
  userRef?: string;
  userRole?: string;
  userDisplayLabel?: string;
  sessionHash?: string;
  tags: Record<string, string>;
  breadcrumbs: Array<{ at: string; category: string; message: string }>;
  stackFrames: string[];
  symbolication: SymbolicationStatus;
  stackTrace?: string;
  componentStack?: string;
};

type SignedIdentity = {
  userRef: string;
  role: string;
  displayLabel: string;
  sessionHash: string;
};

function occurredAt(value: string, fallback: Date): Date {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed) : fallback;
}

function stackFrames(stack: string | undefined): string[] {
  if (!stack) return [];
  return stack
    .split('\n')
    .map((line) => line.trim().replace(/^at\s+/, ''))
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith('Error:') &&
        !line.startsWith('TypeError:') &&
        !/^(chrome|moz|safari)-extension:/i.test(line) &&
        !/node_modules|<anonymous>/i.test(line)
    )
    .slice(0, 8);
}

function severity(
  source: TelemetrySource,
  envelope: TelemetryEnvelopeV1
): NormalizedEvent['severity'] {
  if (envelope.level === 'fatal') return 'critical';
  if (/(DB_UNAVAILABLE|AUTH_UNAVAILABLE|DATA_LOSS|WAL_|BACKUP_)/.test(envelope.error.code)) {
    return 'critical';
  }
  if (source === 'database' || source === 'process' || source === 'deployment') {
    return 'high';
  }
  return envelope.level === 'warning' ? 'low' : 'medium';
}

export function normalizeEvent(input: {
  receivedAt: Date;
  envelope: TelemetryEnvelopeV1;
  identity?: SignedIdentity;
  ingestClientId?: string;
}): NormalizedEvent {
  const { envelope, identity } = input;
  const source = normalizeTelemetrySource(envelope.source);
  return {
    eventId: envelope.eventId,
    occurredAt: occurredAt(envelope.capturedAt, input.receivedAt),
    receivedAt: input.receivedAt,
    source,
    severity: severity(source, envelope),
    errorCode: envelope.error.code,
    exceptionType: envelope.error.name,
    safeMessage: envelope.error.safeMessage,
    service: envelope.context.service,
    release: envelope.context.release,
    ...(input.ingestClientId ? { ingestClientId: input.ingestClientId } : {}),
    ...(envelope.context.requestId ? { requestId: envelope.context.requestId } : {}),
    ...(envelope.context.traceId ? { traceId: envelope.context.traceId } : {}),
    ...(envelope.context.route ? { route: envelope.context.route } : {}),
    ...(identity
      ? {
          userRef: identity.userRef,
          userRole: identity.role,
          userDisplayLabel: identity.displayLabel,
          sessionHash: identity.sessionHash
        }
      : {}),
    tags: envelope.context.tags ?? {},
    breadcrumbs: envelope.context.breadcrumbs ?? [],
    stackFrames: stackFrames(envelope.error.stack),
    symbolication: 'unavailable',
    ...(envelope.error.stack ? { stackTrace: envelope.error.stack } : {}),
    ...(envelope.error.componentStack ? { componentStack: envelope.error.componentStack } : {})
  };
}
