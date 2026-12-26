import { createHash, randomUUID } from 'node:crypto';

import { sanitizeTelemetry } from '../../../../../packages/security/src/telemetry/sanitizer.js';
import { verifyTelemetryContextToken } from '../../../../../packages/security/src/telemetry/contextToken.js';
import {
  parseRealtimeMetricsIdempotencyKey,
  realtimeMetricsBucketStartEpochMs,
  realtimeMetricsSummarySchema,
  type RealtimeMetricsRoleBucket,
  type RealtimeMetricsSummaryEnvelopeV1
} from './realtimeMetricsSummary.js';
import { IngestIdempotencyConflictError } from './postgresIngestStore.js';
import {
  IngestProvenanceWriteError,
  browserIngestProducer,
  type IngestIngress,
  type IngestProvenanceIdentity,
  type IngestProvenanceOutcome
} from './ingestProvenance.js';

const maximumBrowserPayloadBytes = 64 * 1024;
const maximumRealtimeMetricsPayloadBytes = 8 * 1024;

/**
 * Retired browser origins (lookup portal removed 2026-12-14 11:37, D1/D1b) must never be
 * accepted or granted CORS ACAO even if stale config/database rows still list them.
 */
export const RETIRED_BROWSER_ORIGINS: ReadonlySet<string> = new Set([
  'https://tracuu.thienuy.edu.vn'
]);

type BrowserIngestClient = {
  id: string;
  clientKind: 'browser';
  status: 'active' | 'disabled' | 'rotated';
  allowedOrigins: string[];
};

type SignedBrowserIdentity = {
  userRef: string;
  role: string;
  displayLabel: string;
  sessionHash: string;
  expiresAt: string;
};

export type RawIngestRecord = {
  id: string;
  receivedAt: Date;
  ingestClientId: string;
  idempotencyKey: string;
  eventId: string;
  source: 'browser';
  requestId?: string;
  traceId?: string;
  payload: {
    envelope: ReturnType<typeof sanitizeTelemetry>['envelope'];
    identity?: SignedBrowserIdentity;
  };
  payloadHash: string;
  redacted: boolean;
  provenance?: IngestProvenanceIdentity;
};

export type MetricsSummaryIngestRecord = {
  receivedAt: Date;
  ingestClientId: string;
  idempotencyKey: string;
  payloadHash: string;
  summary: RealtimeMetricsSummaryEnvelopeV1;
  roleBucket: RealtimeMetricsRoleBucket;
  authenticatedContext: boolean;
  provenance?: IngestProvenanceIdentity;
};

export type IngestStore = {
  findBrowserClient: (projectKey: string) => Promise<BrowserIngestClient | null>;
  insertRaw: (record: RawIngestRecord) => Promise<{ duplicate: boolean }>;
  insertMetricsSummary: (record: MetricsSummaryIngestRecord) => Promise<{ duplicate: boolean }>;
};

export type IngestRateLimiter = {
  allow: (input: {
    clientId: string;
    clientIp: string;
    sessionHash?: string;
    fingerprint: string;
    eventType?: 'realtime_metrics_summary';
  }) => Promise<boolean>;
};

type BrowserIngestResult =
  | { status: 202; accepted: true; duplicate: boolean; eventId: string }
  | {
      status: 400 | 401 | 403 | 409 | 413 | 429 | 503;
      accepted: false;
      code: string;
      provenance?: {
        producer: string;
        outcome: Extract<IngestProvenanceOutcome, 'rejected_4xx' | 'failed_5xx'>;
      };
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEnvelope(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function getContextToken(input: Record<string, unknown>): string | undefined {
  const context = input.context;
  return isRecord(context) && typeof context.telemetryContextToken === 'string'
    ? context.telemetryContextToken
    : undefined;
}

function isValidEnvelopeId(input: Record<string, unknown>): boolean {
  return (
    input.schemaVersion === 1 &&
    typeof input.eventId === 'string' &&
    /^EVT_[0-9A-HJKMNP-TV-Z]{26}$/.test(input.eventId) &&
    typeof input.idempotencyKey === 'string' &&
    input.idempotencyKey.length >= 16
  );
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function serviceFromEnvelope(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'unknown';
  const context = (value as Record<string, unknown>).context;
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return 'unknown';
  const service = (context as Record<string, unknown>).service;
  return typeof service === 'string' ? service : 'unknown';
}

function browserRejectionProvenance(
  request: { ingress?: IngestIngress; projectKey?: string; origin?: string },
  service: string,
  outcome: Extract<IngestProvenanceOutcome, 'rejected_4xx' | 'failed_5xx'>
): { provenance?: { producer: string; outcome: typeof outcome } } {
  if (!request.ingress || !request.projectKey || !request.origin) return {};
  return {
    provenance: {
      producer: browserIngestProducer(request.projectKey, request.origin, service),
      outcome
    }
  };
}

export function createBrowserIngestService(input: {
  store: IngestStore;
  sessionPepper: string;
  browserContextKeyring: Record<string, string>;
  rateLimiter: IngestRateLimiter;
  now?: () => Date;
}): {
  ingest: (input: {
    origin?: string;
    projectKey?: string;
    clientIp: string;
    rawBody: string;
    telemetryContextToken?: string;
    ingress?: IngestIngress;
  }) => Promise<BrowserIngestResult>;
} {
  const now = input.now ?? (() => new Date());

  function deriveMetricsRoleBucket(role: string | undefined): RealtimeMetricsRoleBucket {
    if (!role) return 'anonymous';
    switch (role) {
      case 'admin':
      case 'ops_owner':
      case 'ops_maintainer':
      case 'ops_viewer':
        return 'admin';
      case 'teacher':
      case 'accounting':
      case 'office':
      case 'parent':
      case 'student':
        return role;
      default:
        return 'other';
    }
  }

  async function ingestMetricsSummary(
    request: {
      origin: string;
      projectKey: string;
      clientIp: string;
      rawBody: string;
      telemetryContextToken?: string;
      ingress?: IngestIngress;
    },
    client: BrowserIngestClient,
    untrustedEnvelope: Record<string, unknown>
  ): Promise<BrowserIngestResult> {
    const producer = browserIngestProducer(
      request.projectKey,
      request.origin,
      serviceFromEnvelope(untrustedEnvelope)
    );
    const rejected = (status: 400 | 413 | 429 | 409, code: string): BrowserIngestResult => ({
      status,
      accepted: false,
      code,
      ...(request.ingress ? { provenance: { producer, outcome: 'rejected_4xx' } } : {})
    });
    if (Buffer.byteLength(request.rawBody, 'utf8') > maximumRealtimeMetricsPayloadBytes) {
      return rejected(413, 'PAYLOAD_TOO_LARGE');
    }

    const key = parseRealtimeMetricsIdempotencyKey(untrustedEnvelope.idempotencyKey);
    if (!key) {
      return rejected(400, 'INVALID_IDEMPOTENCY_KEY');
    }

    const parsed = realtimeMetricsSummarySchema.safeParse(untrustedEnvelope);
    if (!parsed.success) {
      return rejected(400, 'INVALID_METRICS_SUMMARY');
    }

    const bucketStartEpochMs = realtimeMetricsBucketStartEpochMs(parsed.data.summary.bucketStart);
    if (bucketStartEpochMs === null) {
      return rejected(400, 'INVALID_METRICS_SUMMARY');
    }
    if (key.bucketStartEpochSeconds * 1_000 !== bucketStartEpochMs) {
      return rejected(400, 'INVALID_IDEMPOTENCY_KEY');
    }

    const currentTime = now();
    const bucketAgeMs = currentTime.getTime() - bucketStartEpochMs;
    if (bucketAgeMs > 48 * 60 * 60 * 1_000 || bucketAgeMs < -15 * 60 * 1_000) {
      return rejected(400, 'INVALID_BUCKET_WINDOW');
    }

    const verifiedIdentity = request.telemetryContextToken
      ? verifyTelemetryContextToken(request.telemetryContextToken, input.browserContextKeyring, currentTime)
      : null;
    const roleBucket = deriveMetricsRoleBucket(verifiedIdentity?.role);
    const fingerprint = hash(`metrics:${parsed.data.context.portal}:${roleBucket}`);
    const allowed = await input.rateLimiter.allow({
      clientId: client.id,
      clientIp: request.clientIp,
      ...(verifiedIdentity ? { sessionHash: verifiedIdentity.sessionHash } : {}),
      fingerprint,
      eventType: 'realtime_metrics_summary'
    });
    if (!allowed) {
      return rejected(429, 'RATE_LIMITED');
    }

    try {
      const stored = await input.store.insertMetricsSummary({
        receivedAt: currentTime,
        ingestClientId: client.id,
        idempotencyKey: parsed.data.idempotencyKey,
        payloadHash: hash(JSON.stringify(parsed.data)),
        summary: parsed.data,
        roleBucket,
        authenticatedContext: verifiedIdentity !== null,
        ...(request.ingress
          ? {
              provenance: {
                route: 'ingest_browser',
                ingress: request.ingress,
                producer: browserIngestProducer(
                  request.projectKey,
                  request.origin,
                  parsed.data.context.service
                )
              }
            }
          : {})
      });
      return {
        status: 202,
        accepted: true,
        duplicate: stored.duplicate,
        eventId: parsed.data.eventId
      };
    } catch (error) {
      if (error instanceof IngestIdempotencyConflictError) {
        return rejected(409, 'IDEMPOTENCY_CONFLICT');
      }
      if (error instanceof IngestProvenanceWriteError) {
        return {
          status: 503,
          accepted: false,
          code: 'INGEST_PROVENANCE_WRITE_FAILED',
          ...(request.ingress ? { provenance: { producer, outcome: 'failed_5xx' } } : {})
        };
      }
      throw error;
    }
  }

  return {
    ingest: async (request) => {
      if (Buffer.byteLength(request.rawBody, 'utf8') > maximumBrowserPayloadBytes) {
        return { status: 413, accepted: false, code: 'PAYLOAD_TOO_LARGE' };
      }
      if (!request.projectKey) {
        return { status: 401, accepted: false, code: 'MISSING_PROJECT_KEY' };
      }

      const client = await input.store.findBrowserClient(request.projectKey);
      if (!client || client.status !== 'active') {
        return { status: 401, accepted: false, code: 'INVALID_PROJECT_KEY' };
      }
      if (
        !request.origin ||
        RETIRED_BROWSER_ORIGINS.has(request.origin) ||
        !client.allowedOrigins.includes(request.origin)
      ) {
        return { status: 403, accepted: false, code: 'ORIGIN_NOT_ALLOWED' };
      }

      const untrustedEnvelope = parseEnvelope(request.rawBody);
      if (!untrustedEnvelope) {
        return {
          status: 400,
          accepted: false,
          code: 'INVALID_ENVELOPE',
          ...browserRejectionProvenance(request, 'unknown', 'rejected_4xx')
        };
      }

      if (untrustedEnvelope.eventType === 'realtime_metrics_summary') {
        if (untrustedEnvelope.source !== 'browser') {
          return {
            status: 400,
            accepted: false,
            code: 'INVALID_SOURCE',
            ...browserRejectionProvenance(
              request,
              serviceFromEnvelope(untrustedEnvelope),
              'rejected_4xx'
            )
          };
        }
        return ingestMetricsSummary(
          {
            ...request,
            origin: request.origin,
            projectKey: request.projectKey
          },
          client,
          untrustedEnvelope
        );
      }

      if (!isValidEnvelopeId(untrustedEnvelope)) {
        return {
          status: 400,
          accepted: false,
          code: 'INVALID_ENVELOPE',
          ...browserRejectionProvenance(
            request,
            serviceFromEnvelope(untrustedEnvelope),
            'rejected_4xx'
          )
        };
      }
      if (untrustedEnvelope.source !== 'browser') {
        return {
          status: 400,
          accepted: false,
          code: 'INVALID_SOURCE',
          ...browserRejectionProvenance(
            request,
            serviceFromEnvelope(untrustedEnvelope),
            'rejected_4xx'
          )
        };
      }

      const token = getContextToken(untrustedEnvelope);
      const verifiedIdentity = token
        ? verifyTelemetryContextToken(token, input.browserContextKeyring, now())
        : null;
      const sanitized = sanitizeTelemetry(untrustedEnvelope, {
        sessionPepper: input.sessionPepper
      });
      const fingerprint = hash(
        `${sanitized.envelope.source}:${sanitized.envelope.context.service}:${sanitized.envelope.error.code}`
      );
      const allowed = await input.rateLimiter.allow({
        clientId: client.id,
        clientIp: request.clientIp,
        ...(verifiedIdentity ? { sessionHash: verifiedIdentity.sessionHash } : {}),
        fingerprint
      });
      if (!allowed) {
        return {
          status: 429,
          accepted: false,
          code: 'RATE_LIMITED',
          ...browserRejectionProvenance(request, sanitized.envelope.context.service, 'rejected_4xx')
        };
      }

      const identity = verifiedIdentity
        ? {
            userRef: verifiedIdentity.userRef,
            role: verifiedIdentity.role,
            displayLabel: verifiedIdentity.displayLabel,
            sessionHash: verifiedIdentity.sessionHash,
            expiresAt: verifiedIdentity.expiresAt
          }
        : undefined;
      const receivedAt = now();
      const producer = browserIngestProducer(
        request.projectKey,
        request.origin,
        sanitized.envelope.context.service
      );
      let stored: { duplicate: boolean };
      try {
        stored = await input.store.insertRaw({
          id: randomUUID(),
          receivedAt,
          ingestClientId: client.id,
          idempotencyKey: sanitized.envelope.idempotencyKey,
          eventId: sanitized.envelope.eventId,
          source: 'browser',
          ...(sanitized.envelope.context.requestId
            ? { requestId: sanitized.envelope.context.requestId }
            : {}),
          ...(sanitized.envelope.context.traceId
            ? { traceId: sanitized.envelope.context.traceId }
            : {}),
          payload: { envelope: sanitized.envelope, ...(identity ? { identity } : {}) },
          payloadHash: hash(JSON.stringify(sanitized.envelope)),
          redacted: sanitized.redacted,
          ...(request.ingress
            ? {
                provenance: {
                  route: 'ingest_browser',
                  ingress: request.ingress,
                  producer
                }
              }
            : {})
        });
      } catch (error) {
        if (error instanceof IngestIdempotencyConflictError) {
          return {
            status: 409,
            accepted: false,
            code: 'IDEMPOTENCY_CONFLICT',
            ...(request.ingress ? { provenance: { producer, outcome: 'rejected_4xx' } } : {})
          };
        }
        if (!(error instanceof IngestProvenanceWriteError)) throw error;
        return {
          status: 503,
          accepted: false,
          code: 'INGEST_PROVENANCE_WRITE_FAILED',
          ...(request.ingress ? { provenance: { producer, outcome: 'failed_5xx' } } : {})
        };
      }

      return {
        status: 202,
        accepted: true,
        duplicate: stored.duplicate,
        eventId: sanitized.envelope.eventId
      };
    }
  };
}
