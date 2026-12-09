import { createHash } from 'node:crypto';

import type { LogRecord, Sha256Hex } from '../../../../packages/contracts/src/opsLogs.js';
import type { TelemetryEnvelopeV1 } from '../../../../packages/contracts/src/telemetry.js';

export const LOG_PROMOTION_POLICY_VERSION = 'v1';

export type MatchedStructuredEvent = { eventId: string; requestId: string; fingerprint: string };

export type LogPromotion =
  | { kind: 'none' }
  | { kind: 'link'; eventId: string; logId: Sha256Hex }
  | { kind: 'envelope'; envelope: TelemetryEnvelopeV1; logId: Sha256Hex };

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

export function promoteLogIssue(input: {
  record: LogRecord;
  matchedStructured: MatchedStructuredEvent | null;
  admittedSelfCount: number;
}): LogPromotion {
  const { record, matchedStructured } = input;
  if (record.severity !== 'error' && record.severity !== 'critical') return { kind: 'none' };

  // Merge only on an exact request ID; a missing ID never falls back to text matching.
  if (
    matchedStructured &&
    record.requestId !== undefined &&
    matchedStructured.requestId === record.requestId
  ) {
    return { kind: 'link', eventId: matchedStructured.eventId, logId: record.id };
  }

  // Self logs emit at most one event per fingerprint-hour (caller supplies the admitted count).
  if (record.self && input.admittedSelfCount >= 1) return { kind: 'none' };

  const safeMessage = record.message.replace(/[\p{Cc}]/gu, ' ').slice(0, MAX_MESSAGE);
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
  return { kind: 'envelope', envelope, logId: record.id };
}
