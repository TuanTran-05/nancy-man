import { describe, expect, it } from 'vitest';

import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';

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

const match = { eventId: 'EVT_01K3ZABCDEF0123456789ABCDE', requestId, fingerprint: 'sha256:abc' };

describe('promoteLogIssue', () => {
  it('structuredAndStderrLinkOneOccurrence: same request ID and fingerprint links, no new envelope', () => {
    const result = promoteLogIssue({ record: record(), matchedStructured: match, admittedSelfCount: 0 });
    expect(result).toEqual({ kind: 'link', eventId: match.eventId, logId });
  });

  it('does not infer a match by text when the log has no request ID', () => {
    const result = promoteLogIssue({
      record: record({ requestId: undefined }),
      matchedStructured: match,
      admittedSelfCount: 0
    });
    expect(result.kind).toBe('envelope');
  });

  it('does not link when the structured event belongs to another request', () => {
    const result = promoteLogIssue({
      record: record(),
      matchedStructured: { ...match, requestId: 'REQ_01K3ZABCDEF0123456789ABCDF' },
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
});
