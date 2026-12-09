import { describe, expect, it, vi } from 'vitest';

import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';

import type { IssueProcessorOperations, IssueProcessorRepository } from './processEnvelope.js';
import { processLogRecord } from './processLogRecord.js';

const release = '0123456789abcdef0123456789abcdef01234567';
const requestId = 'REQ_01K3ZABCDEF0123456789ABCDE';
const record: LogRecord = {
  id: 'a'.repeat(64),
  occurredAt: '2026-12-09T08:00:00.000Z',
  sourceId: 'ops-api-stderr',
  unit: 'edutrack-ops-api',
  severity: 'error',
  message: 'TypeError: boom',
  requestId,
  release,
  self: false
};

function fakeRepository() {
  const operations = {
    findIssue: vi.fn(async () => null),
    createIssue: vi.fn(async () => ({
      issue: { id: 'issue-1', status: 'new' as const, occurrenceCount: 0, affectedUserCount: 0 },
      created: true
    })),
    insertOccurrence: vi.fn(async () => ({ inserted: true, newAffectedUser: false })),
    updateIssue: vi.fn(async () => undefined),
    appendActivity: vi.fn(async () => undefined),
    markProcessed: vi.fn(async () => undefined)
  } satisfies IssueProcessorOperations;
  const repository: IssueProcessorRepository = {
    ...operations,
    withTransaction: (work) => work(operations)
  };
  return { repository, operations };
}

describe('processLogRecord (OPS_LOG_PROMOTE_ISSUES)', () => {
  it('flag off (default): touches nothing and reports disabled — legacy behaviour', async () => {
    const { repository, operations } = fakeRepository();
    const result = await processLogRecord(
      { enabled: false, record, matchedStructured: null, admittedSelfCount: 0, receivedAt: new Date() },
      repository
    );
    expect(result).toEqual({ kind: 'disabled' });
    for (const fn of Object.values(operations)) expect(fn).not.toHaveBeenCalled();
  });

  it('flag on: an error log becomes an issue occurrence through processEnvelope, never marking a queue row', async () => {
    const { repository, operations } = fakeRepository();
    const result = await processLogRecord(
      { enabled: true, record, matchedStructured: null, admittedSelfCount: 0, receivedAt: new Date('2026-12-09T08:00:01Z') },
      repository
    );
    expect(result.kind).toBe('processed');
    expect(operations.createIssue).toHaveBeenCalledTimes(1);
    expect(operations.insertOccurrence).toHaveBeenCalledTimes(1);
    expect(operations.markProcessed).not.toHaveBeenCalled();
  });

  it('flag on: a matching structured event links and writes nothing', async () => {
    const { repository, operations } = fakeRepository();
    const result = await processLogRecord(
      {
        enabled: true,
        record,
        matchedStructured: { eventId: 'EVT_01K3ZABCDEF0123456789ABCDE', requestId, fingerprint: 'sha256:abc', release },
        logFingerprint: 'sha256:abc',
        admittedSelfCount: 0,
        receivedAt: new Date()
      },
      repository
    );
    expect(result.kind).toBe('link');
    for (const fn of Object.values(operations)) expect(fn).not.toHaveBeenCalled();
  });

  it('flag on: below error severity does nothing', async () => {
    const { repository, operations } = fakeRepository();
    const result = await processLogRecord(
      { enabled: true, record: { ...record, severity: 'warning' }, matchedStructured: null, admittedSelfCount: 0, receivedAt: new Date() },
      repository
    );
    expect(result).toEqual({ kind: 'none' });
    expect(operations.createIssue).not.toHaveBeenCalled();
  });
});
