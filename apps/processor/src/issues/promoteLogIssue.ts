import { createHash } from 'node:crypto';

import type { LogRecord, Sha256Hex } from '../../../../packages/contracts/src/opsLogs.js';
import type { TelemetryEnvelopeV1 } from '../../../../packages/contracts/src/telemetry.js';

import { normalizeEvent } from '../normalize/normalizeEvent.js';
import { fingerprintEvent } from './fingerprint.js';

export const LOG_PROMOTION_POLICY_VERSION = 'v1';

/** A structured event already ingested; `fingerprint` already encodes its service/route scope. */
export type MatchedStructuredEvent = { eventId: string; requestId: string; fingerprint: string; release: string };

export type LogPromotion =
  | { kind: 'none' }
  | { kind: 'link'; eventId: string; logId: Sha256Hex }
  // `fingerprint` = issue fingerprint of the envelope after the existing normalization (normalizeEvent).
  | { kind: 'envelope'; envelope: TelemetryEnvelopeV1; logId: Sha256Hex; fingerprint: string };

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const REQUEST_ID = /^REQ_[0-9A-Za-z_-]{8,64}$/u;
const MAX_MESSAGE = 2_000;

// Deterministic 26-char Crockford id from log ID + policy version, so a replay yields the same event.
function deterministicEventId(logId: string): `EVT_${string}` {
  const digest = createHash('sha256')
    .update(`${logId}\n${LOG_PROMOTION_POLICY_VERSION}`, 'utf8')
    .digest();
  let encoded = '';
  for (let index = 0; index < 26; index += 1) encoded += CROCKFORD[digest[index]! & 31];
  return `EVT_${encoded}`;
}

// Cuts at MAX UTF-16 units but never leaves a lone high surrogate at the end.
function truncateWellFormed(value: string, max: number): string {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

export function promoteLogIssue(input: {
  record: LogRecord;
  matchedStructured: MatchedStructuredEvent | null;
  /** Fingerprint of the log computed by the caller (same scheme as the structured event); absent => never link. */
  logFingerprint?: string;
  admittedSelfCount: number;
}): LogPromotion {
  const { record, matchedStructured } = input;
  if (record.severity !== 'error' && record.severity !== 'critical') return { kind: 'none' };

  // Merge only when request ID, fingerprint AND release all match exactly; a missing value on the log side
  // never falls back to text matching (the log then becomes its own issue occurrence).
  if (
    matchedStructured &&
    record.requestId !== undefined &&
    matchedStructured.requestId === record.requestId &&
    input.logFingerprint !== undefined &&
    matchedStructured.fingerprint === input.logFingerprint &&
    record.release !== undefined &&
    matchedStructured.release === record.release
  ) {
    return { kind: 'link', eventId: matchedStructured.eventId, logId: record.id };
  }

  // Self logs emit at most one event per fingerprint-hour (caller supplies the admitted count).
  if (record.self && input.admittedSelfCount >= 1) return { kind: 'none' };

  const safeMessage = truncateWellFormed(record.message.replace(/[\p{Cc}]/gu, ' '), MAX_MESSAGE);
  const envelope: TelemetryEnvelopeV1 = {
    schemaVersion: 1,
    eventId: deterministicEventId(record.id),
    idempotencyKey: `log:${record.id}:${LOG_PROMOTION_POLICY_VERSION}`,
    capturedAt: record.occurredAt,
    source: 'process',
    level: record.severity === 'critical' ? 'fatal' : 'error',
    error: { name: 'InfrastructureLogError', code: 'INFRA_LOG_ERROR', safeMessage },
    context: {
      ...(record.requestId !== undefined && REQUEST_ID.test(record.requestId)
        ? { requestId: record.requestId as `REQ_${string}` }
        : {}),
      release: record.release ?? 'unknown',
      service: record.unit,
      environment: 'production',
      tags: { logSource: record.sourceId, logId: record.id, ...(record.self ? { self: 'true' } : {}) }
    }
  };
  // Run the existing normalization/fingerprint so the issue key is the one processEnvelope will compute.
  const fingerprint = fingerprintEvent(
    normalizeEvent({ receivedAt: new Date(record.occurredAt), envelope })
  );
  return { kind: 'envelope', envelope, logId: record.id, fingerprint };
}
