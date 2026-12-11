import { describe, expect, it, vi } from 'vitest';

import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';

import type {
  IssueProcessorOperations,
  LogIssueProcessorRepository
} from './processEnvelope.js';
import { processLogRecord, type LogIssueLinkStore } from './processLogRecord.js';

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
  const repository: LogIssueProcessorRepository = {
    ...operations,
    withLogTransaction: (work) => work(operations)
  };
  return { repository, operations };
}

describe('processLogRecord (OPS_LOG_PROMOTE_ISSUES)', () => {
  it('flag off (default): touches nothing and reports disabled — legacy behaviour', async () => {
    const { repository, operations } = fakeRepository();
    const result = await processLogRecord(
      {
        enabled: false,
        record,
        matchedStructured: null,
        admittedSelfCount: 0,
        receivedAt: new Date()
      },
      repository
    );
    expect(result).toEqual({ kind: 'disabled' });
    for (const fn of Object.values(operations)) expect(fn).not.toHaveBeenCalled();
  });

  it('flag on: an error log becomes an issue occurrence through processEnvelope, never marking a queue row', async () => {
    const { repository, operations } = fakeRepository();
    const result = await processLogRecord(
      {
        enabled: true,
        record,
        matchedStructured: null,
        admittedSelfCount: 0,
        receivedAt: new Date('2026-12-09T08:00:01Z')
      },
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
        matchedStructured: {
          eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
          requestId,
          fingerprint: 'sha256:abc',
          release
        },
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
      {
        enabled: true,
        record: { ...record, severity: 'warning' },
        matchedStructured: null,
        admittedSelfCount: 0,
        receivedAt: new Date()
      },
      repository
    );
    expect(result).toEqual({ kind: 'none' });
    expect(operations.createIssue).not.toHaveBeenCalled();
  });
});

describe('processLogRecord relation provenance (OM-25B)', () => {
  const eventId = 'EVT_01K3ZABCDEF0123456789ABCDE';
  type Existing = Awaited<ReturnType<LogIssueLinkStore['find']>>;
  function withLinks(options: { recorded?: boolean; existing?: Existing } = {}) {
    const { operations } = fakeRepository();
    const order: string[] = [];
    const logLinks = {
      lock: vi.fn(async () => void order.push('lock')),
      find: vi.fn(async () => options.existing ?? null),
      record: vi.fn(async () => ({ recorded: options.recorded ?? true }))
    } satisfies LogIssueLinkStore;
    const ops = { ...operations, logLinks };
    const repo: LogIssueProcessorRepository = {
      ...ops,
      withLogTransaction: (work) => work(ops)
    };
    return { repo, operations, logLinks, order };
  }
  const base = { enabled: true, record, admittedSelfCount: 0, receivedAt: new Date() };

  it('promoted log: records a promoted relation to the issue created by processEnvelope', async () => {
    const { repo, logLinks } = withLinks();
    const result = await processLogRecord({ ...base, matchedStructured: null }, repo);
    expect(result).toMatchObject({ kind: 'processed', issueId: 'issue-1', relationRecorded: true });
    expect(logLinks.lock).toHaveBeenCalledWith(record.id);
    expect(logLinks.record).toHaveBeenCalledWith(
      expect.objectContaining({ relation: 'promoted', issueId: 'issue-1', record })
    );
  });

  it('merged log: records a merged relation keyed by the structured event id and writes no occurrence', async () => {
    const { repo, operations, logLinks } = withLinks();
    const result = await processLogRecord(
      {
        ...base,
        matchedStructured: { eventId, requestId, fingerprint: 'sha256:abc', release },
        logFingerprint: 'sha256:abc'
      },
      repo
    );
    expect(result).toEqual({ kind: 'link', eventId, relationRecorded: true });
    expect(logLinks.record).toHaveBeenCalledWith(
      expect.objectContaining({ relation: 'merged', eventId })
    );
    expect(operations.insertOccurrence).not.toHaveBeenCalled();
  });

  it('replay: an existing relation answers from it and writes nothing (error_events is not unique on event_id)', async () => {
    const existing = {
      relation: 'promoted',
      issueId: 'issue-9',
      eventId,
      fingerprint: 'sha256:fp'
    } as const;
    const { repo, operations, logLinks } = withLinks({ existing });
    const result = await processLogRecord({ ...base, matchedStructured: null }, repo);
    expect(result).toEqual({
      kind: 'processed',
      issueId: 'issue-9',
      fingerprint: 'sha256:fp',
      duplicate: true,
      relationRecorded: false
    });
    for (const fn of [
      operations.createIssue,
      operations.insertOccurrence,
      operations.updateIssue
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(logLinks.record).not.toHaveBeenCalled();
  });

  it('flag off, below error, or self-suppressed: no lock, no relation', async () => {
    const { repo, logLinks } = withLinks();
    await processLogRecord({ ...base, enabled: false, matchedStructured: null }, repo);
    await processLogRecord(
      { ...base, record: { ...record, severity: 'info' }, matchedStructured: null },
      repo
    );
    await processLogRecord(
      { ...base, record: { ...record, self: true }, admittedSelfCount: 1, matchedStructured: null },
      repo
    );
    expect(logLinks.lock).not.toHaveBeenCalled();
    expect(logLinks.record).not.toHaveBeenCalled();
  });

  it('recorded=false (relation raced/unresolvable) is reported, never thrown', async () => {
    const { repo } = withLinks({ recorded: false });
    const result = await processLogRecord({ ...base, matchedStructured: null }, repo);
    expect(result).toMatchObject({ kind: 'processed', relationRecorded: false });
  });
});
