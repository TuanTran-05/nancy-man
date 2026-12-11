import { describe, expect, it } from 'vitest';

import { PostgresIssueInbox } from './postgresIssueInbox.js';

describe('PostgresIssueInbox', () => {
  it('returns redacted, cursor-paginated issue summaries without event payloads', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const inbox = new PostgresIssueInbox(
      {
        query: async <T>(sql, parameters: readonly unknown[] = []) => {
          calls.push({ sql, parameters });
          return {
            rows: [
              {
                id: 'issue-id',
                fingerprint: 'fp',
                title: 'API failed',
                errorCode: 'API_FAILURE',
                source: 'api',
                severity: 'high',
                status: 'new',
                firstSeenAt: '2026-08-22T03:00:00.000Z',
                lastSeenAt: '2026-08-22T03:01:00.000Z',
                occurrenceCount: '2',
                affectedUserCount: '1'
              }
            ] as T[]
          };
        }
      },
      () => new Date('2026-08-22T03:02:00.000Z')
    );
    await expect(inbox.list({ limit: 20 })).resolves.toEqual({
      issues: [expect.objectContaining({ severity: 'high', occurrenceCount: 2 })],
      nextCursor: null
    });
    expect(calls[0]?.sql).toContain('FROM error_issues');
    expect(calls[0]?.sql).not.toContain('stack_trace');
    expect(calls[0]?.parameters).toEqual([new Date('2026-07-23T03:02:00.000Z'), 21]);
  });

  it('uses the deadline-aware database path for export pages', async () => {
    const controller = new AbortController();
    let observed: { sql: string; parameters: readonly unknown[]; signal: AbortSignal; timeoutMs: number } | undefined;
    const inbox = new PostgresIssueInbox({
      query: async <T>() => ({ rows: [] as T[] }),
      queryWithSignal: async <T>(sql, parameters, options) => {
        observed = { sql, parameters, ...options };
        return { rows: [] as T[] };
      }
    });

    await inbox.list({ limit: 10, signal: controller.signal, timeoutMs: 4321 });

    expect(observed).toMatchObject({
      sql: expect.stringContaining('FROM error_issues'),
      parameters: [expect.any(Date), 11],
      signal: controller.signal,
      timeoutMs: 4321
    });
  });

  it('loads a bounded sanitized event timeline for a single issue', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const now = new Date('2026-08-22T03:03:00.000Z');
    const inbox = new PostgresIssueInbox(
      {
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          calls.push({ sql, parameters });
          if (sql.includes('WHERE id = $1'))
            return {
              rows: [
                {
                  id: 'issue-id',
                  fingerprint: 'fp',
                  title: 'failed',
                  errorCode: 'FAIL',
                  source: 'api',
                  severity: 'high',
                  status: 'new',
                  firstSeenAt: '2026-08-22T03:00:00.000Z',
                  lastSeenAt: '2026-08-22T03:01:00.000Z',
                  occurrenceCount: '1',
                  affectedUserCount: '1'
                }
              ] as T[]
            };
          if (sql.includes('FROM error_issue_activity'))
            return {
              rows: [
                {
                  id: 'activity-id',
                  activityType: 'commented',
                  occurredAt: '2026-08-22T03:02:00.000Z',
                  comment: 'Investigating the timeout.',
                  metadata: {},
                  actorUserId: 'maintainer-id',
                  actorDisplayName: 'Maintainer'
                }
              ] as T[]
            };
          return { rows: [{ eventId: 'EVT_1', safeMessage: 'failed' }] as T[] };
        }
      },
      () => now
    );
    await expect(inbox.detail('issue-id')).resolves.toMatchObject({
      events: [{ eventId: 'EVT_1' }],
      activities: [
        {
          activityType: 'commented',
          actorDisplayName: 'Maintainer',
          comment: 'Investigating the timeout.'
        }
      ]
    });
    const eventQuery = calls.find(({ sql }) => sql.includes('FROM error_events'));
    expect(eventQuery?.sql).toContain('LIMIT 50');
    expect(eventQuery?.sql).toContain('first_indexed_at >= $2');
    const eventProjection = eventQuery?.sql.slice(0, eventQuery.sql.indexOf('FROM (')) ?? '';
    expect(eventProjection).toContain("COALESCE(context->'frames', '[]'::jsonb) AS frames");
    expect(eventProjection).toContain("COALESCE(context->>'symbolication', 'unavailable') AS symbolication");
    expect(eventProjection).not.toMatch(/(?:^|[, ])context(?:\s*,|\s+AS\b)/iu);
    expect(eventQuery?.parameters).toEqual(['issue-id', new Date('2026-07-23T03:03:00.000Z')]);
    const activityQuery = calls.find(({ sql }) => sql.includes('FROM error_issue_activity'));
    expect(activityQuery?.sql).toContain('LEFT JOIN ops_users AS actor');
    expect(activityQuery?.sql).toContain('occurred_at >= $2');
    expect(activityQuery?.sql).toContain('LIMIT 100');
    expect(activityQuery?.parameters).toEqual(['issue-id', new Date('2026-07-23T03:03:00.000Z')]);
  });

  it('uses a tombstone projection for stale summaries in list and deep links', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const inbox = new PostgresIssueInbox(
      {
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          calls.push({ sql, parameters });
          return { rows: [] as T[] };
        }
      },
      () => new Date('2026-12-11T04:30:00.000Z')
    );

    await inbox.list({ limit: 10 });
    const listQuery = calls.at(-1)!;
    expect(listQuery.sql).toContain(
      "CASE WHEN (last_seen_at < $1 OR tombstoned_at IS NOT NULL) THEN 'Expired issue'"
    );
    expect(listQuery.sql).toContain(
      "CASE WHEN (last_seen_at < $1 OR tombstoned_at IS NOT NULL) THEN 'low'"
    );
    expect(listQuery.parameters[0]).toEqual(new Date('2026-11-11T04:30:00.000Z'));

    await inbox.list({ limit: 10, filter: { q: 'Old private title' } });
    const searchQuery = calls.at(-1)!;
    expect(searchQuery.sql).toContain(
      'last_seen_at >= $1 AND tombstoned_at IS NULL AND title ILIKE'
    );

    await inbox.detail('issue-id');
    const detailQuery = calls.find(({ sql }) => sql.includes('WHERE id = $1'));
    expect(detailQuery?.sql).toContain(
      "CASE WHEN (last_seen_at < $2 OR tombstoned_at IS NOT NULL) THEN 'Expired issue'"
    );
    expect(detailQuery?.sql).toContain(
      "CASE WHEN (last_seen_at < $2 OR tombstoned_at IS NOT NULL) THEN 'low'"
    );
    expect(detailQuery?.parameters).toEqual(['issue-id', new Date('2026-11-11T04:30:00.000Z')]);
  });

  describe('filters and keyset paging (OM-16)', () => {
    const row = (id: string, lastSeen = '2026-08-22 03:01:00.123456+00') => ({
      id,
      fingerprint: `fp-${id}`,
      title: 't',
      errorCode: null,
      source: 'api',
      severity: 'high',
      status: 'new',
      firstSeenAt: '2026-08-22T03:00:00.000Z',
      lastSeenAt: '2026-08-22T03:01:00.123Z',
      occurrenceCount: '1',
      affectedUserCount: '0',
      cursorTs: lastSeen
    });
    const capture = (
      rows: unknown[] = [],
      clock: () => Date = () => new Date('2026-12-11T04:30:00.000Z')
    ) => {
      const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
      const inbox = new PostgresIssueInbox(
        {
          query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
            calls.push({ sql, parameters });
            return { rows: rows as T[] };
          }
        },
        clock
      );
      return { inbox, calls };
    };
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '22222222-2222-4222-8222-222222222222';
    const C = '33333333-3333-4333-8333-333333333333';

    it('limit clamps 1..100 and fetches one extra row', async () => {
      for (const [given, expected] of [
        [0, 1],
        [-5, 1],
        [500, 100],
        [Number.NaN, 50],
        [7.9, 7]
      ] as const) {
        const { inbox, calls } = capture();
        await inbox.list({ limit: given });
        expect(calls[0]?.parameters.at(-1), String(given)).toBe(expected + 1);
      }
    });

    it('orders by (last_seen_at, id) descending and emits an opaque cursor with the exact timestamp', async () => {
      const { inbox, calls } = capture([row(A), row(B), row(C)]);
      const page = await inbox.list({ limit: 2 });
      expect(calls[0]?.sql).toContain('ORDER BY last_seen_at DESC, id DESC');
      expect(page.issues.map((issue) => issue.id)).toEqual([A, B]);
      expect(page.issues[0]).not.toHaveProperty('cursorTs');
      expect(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')).toBe(
        `2026-08-22 03:01:00.123456+00|${B}`
      );
    });

    it('applies a cursor as a row-value comparison and rejects malformed cursors', async () => {
      const cursor = Buffer.from(`2026-08-22 03:01:00.123456+00|${B}`).toString('base64url');
      const { inbox, calls } = capture();
      await inbox.list({ limit: 10, cursor });
      expect(calls[0]?.sql).toContain('(last_seen_at, id) < ($1::timestamptz, $2::uuid)');
      expect(calls[0]?.parameters.slice(0, 2)).toEqual(['2026-08-22 03:01:00.123456+00', B]);
      for (const bad of [
        '!!!',
        Buffer.from('nope').toString('base64url'),
        Buffer.from(`x|${B}`).toString('base64url'),
        Buffer.from(`2026-08-22 03:01:00+00|not-a-uuid`).toString('base64url')
      ]) {
        await expect(capture().inbox.list({ limit: 10, cursor: bad })).rejects.toMatchObject({
          code: 'INVALID_ISSUE_CURSOR'
        });
      }
    });

    it('filters combine with AND and are fully parameterised', async () => {
      const from = new Date('2026-08-01T00:00:00.000Z');
      const to = new Date('2026-08-31T00:00:00.000Z');
      const { inbox, calls } = capture();
      await inbox.list({
        limit: 10,
        filter: {
          from,
          to,
          source: ['api', 'browser'],
          severity: ['high'],
          status: ['new', 'regressed'],
          release: 'abc',
          route: '/api/x',
          requestId: 'req-1',
          q: 'timeout'
        }
      });
      const sql = calls[0]!.sql;
      for (const fragment of [
        'last_seen_at >=',
        'last_seen_at <=',
        'source = ANY(',
        'severity = ANY(',
        'status = ANY(',
        'FROM releases',
        'e.route =',
        'e.request_id =',
        'received_at >= $9',
        'title ILIKE'
      ]) {
        expect(sql, fragment).toContain(fragment);
      }
      expect(sql.match(/\bAND\b/gu)!.length).toBeGreaterThanOrEqual(8);
      expect(sql).not.toContain('timeout');
      expect(sql).not.toContain('/api/x');
      expect(calls[0]!.parameters).toEqual(
        expect.arrayContaining([
          from,
          to,
          ['api', 'browser'],
          ['high'],
          ['new', 'regressed'],
          'abc',
          '/api/x',
          'req-1',
          new Date('2026-11-11T04:30:00.000Z')
        ])
      );
    });

    it('q escapes % _ and backslash and is limited to 100 characters', async () => {
      const { inbox, calls } = capture();
      await inbox.list({ limit: 10, filter: { q: '50%_off\\x' } });
      expect(calls[0]!.sql).toContain("ESCAPE '\\'");
      expect(calls[0]!.parameters).toContain('%50\\%\\_off\\\\x%');
      const long = capture();
      await long.inbox.list({ limit: 10, filter: { q: 'a'.repeat(250) } });
      expect(long.calls[0]!.parameters).toContain(`%${'a'.repeat(100)}%`);
    });

    it('ignores empty filters and rejects invalid dates', async () => {
      const { inbox, calls } = capture();
      await inbox.list({ limit: 10, filter: { source: [], q: '   ', route: '' } });
      expect(calls[0]!.sql).not.toContain('ANY(');
      expect(calls[0]!.sql).not.toContain('ILIKE');
      await expect(
        capture().inbox.list({ limit: 10, filter: { from: new Date('nope') } })
      ).rejects.toMatchObject({ code: 'INVALID_ISSUE_FILTER' });
    });
  });

  describe('log relations (OM-25B)', () => {
    const logId = 'c'.repeat(64);
    const relationRow = {
      logId,
      relation: 'promoted',
      eventId: 'EVT_1',
      sourceId: 'nginx-error',
      unit: 'nginx',
      severity: 'error',
      occurredAt: '2026-12-09T08:00:00.000Z'
    };

    it('issue detail lists bounded related logs from the relation table, without message text', async () => {
      const calls: string[] = [];
      const inbox = new PostgresIssueInbox({
        query: async <T>(sql: string) => {
          calls.push(sql);
          if (sql.includes('FROM log_issue_links')) return { rows: [relationRow] as T[] };
          if (sql.includes('FROM error_issues'))
            return {
              rows: [
                {
                  id: 'issue-id',
                  fingerprint: 'fp',
                  title: 't',
                  errorCode: null,
                  source: 'process',
                  severity: 'high',
                  status: 'new',
                  firstSeenAt: 'a',
                  lastSeenAt: 'b',
                  occurrenceCount: '1',
                  affectedUserCount: '0'
                }
              ] as T[]
            };
          return { rows: [] as T[] };
        }
      });
      const detail = (await inbox.detail('issue-id')) as { relatedLogs: unknown[] };
      expect(detail.relatedLogs).toEqual([relationRow]);
      const relationQuery = calls.find((sql) => sql.includes('FROM log_issue_links'))!;
      expect(relationQuery).toContain('LIMIT 50');
      expect(relationQuery).not.toContain('message');
    });

    it('relationsForLogs returns the issue relations of the given log ids (index side)', async () => {
      const seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
      const inbox = new PostgresIssueInbox({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          seen.push({ sql, parameters });
          return { rows: [{ ...relationRow, issueId: 'issue-id' }] as T[] };
        }
      });
      await expect(inbox.relationsForLogs([logId])).resolves.toEqual([
        { ...relationRow, issueId: 'issue-id' }
      ]);
      expect(seen[0]!.sql).toContain('log_id = ANY($1::char(64)[])');
      expect(seen[0]!.parameters).toEqual([[logId]]);
    });

    it('relationsForLogs rejects malformed ids and more than 500 ids before querying', async () => {
      const seen: string[] = [];
      const inbox = new PostgresIssueInbox({
        query: async <T>(sql: string) => {
          seen.push(sql);
          return { rows: [] as T[] };
        }
      });
      await expect(inbox.relationsForLogs(['not-a-hash'])).rejects.toMatchObject({
        code: 'INVALID_ISSUE_FILTER'
      });
      await expect(
        inbox.relationsForLogs(Array.from({ length: 501 }, () => logId))
      ).rejects.toMatchObject({ code: 'INVALID_ISSUE_FILTER' });
      await expect(inbox.relationsForLogs([])).resolves.toEqual([]);
      expect(seen).toEqual([]);
    });
  });
});
