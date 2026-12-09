import { describe, expect, it } from 'vitest';

import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';

import { PostgresLogIssueLinks } from './postgresLogIssueLinks.js';

const record: LogRecord = {
  id: 'b'.repeat(64),
  occurredAt: '2026-12-09T08:00:00.000Z',
  sourceId: 'nginx-error',
  unit: 'nginx',
  severity: 'error',
  message: 'must never be persisted in the relation row',
  requestId: 'REQ_01K3ZABCDEF0123456789ABCDE',
  release: '0123456789abcdef0123456789abcdef01234567',
  self: false
};

function fakeDatabase(rowCount: number) {
  const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  return {
    calls,
    database: {
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        return { rows: Array.from({ length: rowCount }, () => ({ logId: record.id })) as T[] };
      }
    }
  };
}

describe('PostgresLogIssueLinks', () => {
  it('stores a promoted relation with the log source as provenance and no message text', async () => {
    const { calls, database } = fakeDatabase(1);
    const result = await new PostgresLogIssueLinks(database).record({
      record,
      relation: 'promoted',
      issueId: '11111111-1111-4111-8111-111111111111',
      eventId: 'EVT_01K3ZABCDEF0123456789ABCD'
    });
    expect(result).toEqual({ recorded: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain('INSERT INTO log_issue_links');
    expect(calls[0]!.sql).toContain('ON CONFLICT (log_id) DO NOTHING');
    expect(calls[0]!.parameters).toContain('nginx-error');
    expect(calls[0]!.parameters).toContain('promoted');
    expect(calls[0]!.parameters).not.toContain(record.message);
  });

  it('resolves the issue of a merged relation from the structured event, never from the client', async () => {
    const { calls, database } = fakeDatabase(1);
    await new PostgresLogIssueLinks(database).record({
      record,
      relation: 'merged',
      eventId: 'EVT_01K3ZABCDEF0123456789ABCD'
    });
    expect(calls[0]!.sql).toContain('FROM error_events');
    expect(calls[0]!.parameters).toContain('merged');
  });

  it('is idempotent: an existing relation (or an unknown event) reports recorded=false', async () => {
    const { database } = fakeDatabase(0);
    await expect(
      new PostgresLogIssueLinks(database).record({
        record,
        relation: 'merged',
        eventId: 'EVT_01K3ZABCDEF0123456789ABCD'
      })
    ).resolves.toEqual({ recorded: false });
  });

  it('rejects a promoted relation without an issue id (safe default: nothing written)', async () => {
    const { calls, database } = fakeDatabase(1);
    await expect(
      new PostgresLogIssueLinks(database).record({ record, relation: 'promoted', eventId: 'EVT_X' })
    ).rejects.toThrow(/issueId/u);
    expect(calls).toHaveLength(0);
  });

  it('lock takes a per-log transaction advisory lock; find joins the issue fingerprint', async () => {
    const { calls, database } = fakeDatabase(1);
    const links = new PostgresLogIssueLinks(database);
    await links.lock(record.id);
    await links.find(record.id);
    expect(calls[0]!.sql).toContain('pg_advisory_xact_lock');
    expect(calls[0]!.parameters).toEqual([`ops:log_issue_link:${record.id}`]);
    expect(calls[1]!.sql).toContain('JOIN error_issues');
    expect(calls[1]!.parameters).toEqual([record.id]);
  });
});
