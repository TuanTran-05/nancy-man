import { describe, expect, it } from 'vitest';

import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';

import { normalizeEvent } from '../normalize/normalizeEvent.js';
import { fingerprintEvent } from './fingerprint.js';
import { promoteLogIssue } from './promoteLogIssue.js';

const logId = 'a'.repeat(64);
const requestId = 'REQ_01K3ZABCDEF0123456789ABCDE';

function record(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    id: logId,
    occurredAt: '2026-12-09T08:00:00.000Z',
    sourceId: 'ops-api-stderr',
    unit: 'edutrack-ops-api',
    severity: 'error',
    message: 'TypeError: cannot read properties of undefined',
    requestId,
    release: '0123456789abcdef0123456789abcdef01234567',
    self: false,
    ...overrides
  };
}

const release = '0123456789abcdef0123456789abcdef01234567';
const match = { eventId: 'EVT_01K3ZABCDEF0123456789ABCDE', requestId, fingerprint: 'sha256:abc', release };
const logFingerprint = 'sha256:abc';

describe('promoteLogIssue', () => {
  it('structuredAndStderrLinkOneOccurrence: same request ID, fingerprint and release links, no new envelope', () => {
    const result = promoteLogIssue({ record: record(), matchedStructured: match, logFingerprint, admittedSelfCount: 0 });
    expect(result).toEqual({ kind: 'link', eventId: match.eventId, logId });
  });

  it('does not infer a match by text when the log has no request ID', () => {
    const result = promoteLogIssue({
      record: record({ requestId: undefined }),
      matchedStructured: match,
      logFingerprint,
      admittedSelfCount: 0
    });
    expect(result.kind).toBe('envelope');
  });

  it('does not link when the structured event belongs to another request', () => {
    const result = promoteLogIssue({
      record: record(),
      matchedStructured: { ...match, requestId: 'REQ_01K3ZABCDEF0123456789ABCDF' },
      logFingerprint,
      admittedSelfCount: 0
    });
    expect(result.kind).toBe('envelope');
  });

  it('returns none below error severity', () => {
    for (const severity of ['debug', 'info', 'notice', 'warning'] as const) {
      expect(
        promoteLogIssue({ record: record({ severity }), matchedStructured: null, admittedSelfCount: 0 })
          .kind
      ).toBe('none');
    }
  });

  it('builds a deterministic envelope keyed by log ID and policy version', () => {
    const first = promoteLogIssue({ record: record({ severity: 'critical' }), matchedStructured: null, admittedSelfCount: 0 });
    const second = promoteLogIssue({ record: record({ severity: 'critical' }), matchedStructured: null, admittedSelfCount: 0 });
    expect(first).toEqual(second);
    if (first.kind !== 'envelope') throw new Error('expected envelope');
    expect(first.logId).toBe(logId);
    expect(first.envelope).toMatchObject({
      schemaVersion: 1,
      source: 'process',
      level: 'fatal',
      capturedAt: '2026-12-09T08:00:00.000Z',
      context: { requestId, service: 'edutrack-ops-api', release: record().release, environment: 'production' }
    });
    expect(first.envelope.eventId).toMatch(/^EVT_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(first.envelope.idempotencyKey).toBe(`log:${logId}:v1`);
    const other = promoteLogIssue({ record: record({ id: 'b'.repeat(64) }), matchedStructured: null, admittedSelfCount: 0 });
    if (other.kind !== 'envelope') throw new Error('expected envelope');
    expect(other.envelope.eventId).not.toBe(first.envelope.eventId);
  });

  it('omits a non-conforming request ID instead of copying it', () => {
    const result = promoteLogIssue({ record: record({ requestId: 'nginx-123' }), matchedStructured: null, admittedSelfCount: 0 });
    if (result.kind !== 'envelope') throw new Error('expected envelope');
    expect(result.envelope.context.requestId).toBeUndefined();
  });

  it('self log emits at most once per fingerprint-hour and never recurses', () => {
    const self = record({ self: true });
    expect(promoteLogIssue({ record: self, matchedStructured: null, admittedSelfCount: 0 }).kind).toBe('envelope');
    expect(promoteLogIssue({ record: self, matchedStructured: null, admittedSelfCount: 1 }).kind).toBe('none');
  });
  it('same request ID but different fingerprint does not link (new envelope)', () => {
    const result = promoteLogIssue({ record: record(), matchedStructured: match, logFingerprint: 'sha256:other', admittedSelfCount: 0 });
    expect(result.kind).toBe('envelope');
  });

  it('same request ID and fingerprint but different release does not link', () => {
    const result = promoteLogIssue({
      record: record({ release: 'f'.repeat(40) }),
      matchedStructured: match,
      logFingerprint,
      admittedSelfCount: 0
    });
    expect(result.kind).toBe('envelope');
  });

  it('missing log fingerprint or missing log release never links', () => {
    expect(promoteLogIssue({ record: record(), matchedStructured: match, admittedSelfCount: 0 }).kind).toBe('envelope');
    expect(
      promoteLogIssue({ record: record({ release: undefined }), matchedStructured: match, logFingerprint, admittedSelfCount: 0 }).kind
    ).toBe('envelope');
  });

  it('truncates the message without splitting a surrogate pair', () => {
    const message = `${'a'.repeat(1_999)}😀tail`; // the emoji straddles the 2000 limit
    const result = promoteLogIssue({ record: record({ message }), matchedStructured: null, admittedSelfCount: 0 });
    if (result.kind !== 'envelope') throw new Error('expected envelope');
    const safe = result.envelope.error.safeMessage;
    expect(safe).toBe('a'.repeat(1_999));
    expect(safe.isWellFormed()).toBe(true);
  });

  it.each([
    ['error', 'high'],
    ['critical', 'critical']
  ] as const)('the envelope goes through the existing normalization (%s => %s) and yields its fingerprint', (severity, expected) => {
    const result = promoteLogIssue({ record: record({ severity }), matchedStructured: null, admittedSelfCount: 0 });
    if (result.kind !== 'envelope') throw new Error('expected envelope');
    const event = normalizeEvent({ receivedAt: new Date('2026-12-09T08:00:01.000Z'), envelope: result.envelope });
    expect(event.source).toBe('process');
    expect(event.severity).toBe(expected);
    expect(result.fingerprint).toBe(fingerprintEvent(event));
  });
});
