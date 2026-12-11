import { describe, expect, it, vi } from 'vitest';

import type { LogQuery, LogRecord, LogSourceCoverage } from '../../../../../packages/contracts/src/opsLogs.js';
import { LogQueryInputError, PostgresLogQueryRepository } from './logQueryRepository.js';

const queryInput: LogQuery = {
  sourceIds: ['nginx-access'],
  from: '2026-12-01T09:00:00.000Z',
  to: '2026-12-01T10:00:00.000Z',
  limit: 1,
  layer: 'indexed'
};

function record(id: string, occurredAt: string): LogRecord {
  return {
    id,
    occurredAt,
    sourceId: 'nginx-access',
    unit: 'nginx.service',
    severity: 'error',
    message: 'safe fixture',
    self: false
  };
}

function setup(rows: unknown[] = [], sourceIds: readonly string[] = []) {
  const query = vi.fn(async (sql: string, parameters?: readonly unknown[]) => {
    void parameters;
    return { rows: sql.includes('FROM log_events') ? rows : [] };
  });
  const transaction = vi.fn(async (operation: (database: { query: typeof query }) => Promise<unknown>) =>
    operation({ query })
  );
  const database = { query, transaction } as never;
  return { repository: new PostgresLogQueryRepository(database, undefined, sourceIds), query, transaction };
}

describe('PostgresLogQueryRepository', () => {
  it('returns source coverage from acknowledged cursors and one-hour admission gaps', async () => {
    const rows = [
      {
        sourceId: 'nginx-access',
        lastIngestedAt: new Date('2026-12-01T09:59:30.000Z'),
        lagSeconds: '30',
        droppedCount: '5',
        gapCount: '2',
        partial: false,
        reason: null
      },
      {
        sourceId: 'host-journal',
        lastIngestedAt: null,
        lagSeconds: null,
        droppedCount: null,
        gapCount: '1',
        partial: true,
        reason: 'cursor-unavailable'
      },
      {
        sourceId: 'esp-error',
        lastIngestedAt: '2026-12-01T09:59:55.000Z',
        lagSeconds: '5',
        droppedCount: null,
        gapCount: '1',
        partial: true,
        reason: 'dropped-count-unknown'
      }
    ];
    const query = vi.fn(async () => ({ rows }));
    const transaction = vi.fn(async (operation: (database: { query: typeof query }) => Promise<unknown>) =>
      operation({ query })
    );
    const repository = new PostgresLogQueryRepository(
      { query, transaction } as never,
      () => new Date('2026-12-01T10:00:00.000Z'),
      ['nginx-access', 'host-journal', 'esp-error']
    );

    const coverage: readonly LogSourceCoverage[] = await repository.queryCoverage(new AbortController().signal);

    expect(coverage).toEqual([
      {
        sourceId: 'nginx-access',
        lastIngestedAt: '2026-12-01T09:59:30.000Z',
        lagSeconds: 30,
        droppedCount: 5,
        gapCount: 2,
        partial: false,
        reason: null
      },
      {
        sourceId: 'host-journal',
        lastIngestedAt: null,
        lagSeconds: null,
        droppedCount: null,
        gapCount: 1,
        partial: true,
        reason: 'cursor-unavailable'
      },
      {
        sourceId: 'esp-error',
        lastIngestedAt: '2026-12-01T09:59:55.000Z',
        lagSeconds: 5,
        droppedCount: null,
        gapCount: 1,
        partial: true,
        reason: 'dropped-count-unknown'
      }
    ] satisfies readonly LogSourceCoverage[]);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[0]).toContain("set_config('statement_timeout'");
    expect(query.mock.calls[0]?.[1]).toEqual(['4000ms', true]);
    expect(query.mock.calls[1]?.[0]).toContain('unnest($3::text[])');
    expect(query.mock.calls[1]?.[0]).toContain('JOIN logagent_cursors');
    expect(query.mock.calls[1]?.[0]).toContain('FROM log_gaps');
    expect(query.mock.calls[1]?.[0]).toContain("reason IN ('quota', 'spool-full')");
    expect(query.mock.calls[1]?.[1]).toEqual([
      '2026-12-01T09:00:00.000Z',
      '2026-12-01T10:00:00.000Z',
      ['esp-error', 'host-journal', 'nginx-access']
    ]);
  });

  it('returns an unknown partial row for a configured source with no cursor or gaps', async () => {
    const query = vi.fn(async () => ({
      rows: [
        {
          sourceId: 'never-ingested',
          lastIngestedAt: null,
          lagSeconds: null,
          droppedCount: null,
          gapCount: '0',
          partial: true,
          reason: 'cursor-unavailable'
        }
      ]
    }));
    const transaction = vi.fn(async (operation: (database: { query: typeof query }) => Promise<unknown>) =>
      operation({ query })
    );
    const repository = new PostgresLogQueryRepository(
      { query, transaction } as never,
      undefined,
      ['never-ingested']
    );

    const coverage = await repository.queryCoverage(new AbortController().signal);

    expect(coverage).toEqual([
      {
        sourceId: 'never-ingested',
        lastIngestedAt: null,
        lagSeconds: null,
        droppedCount: null,
        gapCount: 0,
        partial: true,
        reason: 'cursor-unavailable'
      }
    ]);
    expect(query.mock.calls.at(-1)?.[0]).toContain('unnest($3::text[])');
    expect(query.mock.calls.at(-1)?.[1]?.[2]).toEqual(['never-ingested']);
  });

  it('uses a transaction-local statement timeout for coverage SQL', async () => {
    const { repository, query, transaction } = setup();

    await repository.queryCoverage(new AbortController().signal);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toContain("set_config('statement_timeout'");
    expect(query.mock.calls[0]?.[1]).toEqual(['4000ms', true]);
    expect(query.mock.calls[1]?.[0]).toContain('WITH source_ids AS');
  });

  it('uses bounded parameterized indexed SQL and emits a filter-bound keyset cursor', async () => {
    const rows = [
      {
        ...record('a'.repeat(64), '2026-12-01T09:15:00.000Z'),
        cursorAt: '2026-12-01 09:15:00+00',
        cursorKey: `log:${'a'.repeat(64)}`
      },
      {
        ...record('b'.repeat(64), '2026-12-01T09:30:00.000Z'),
        cursorAt: '2026-12-01 09:30:00+00',
        cursorKey: `log:${'b'.repeat(64)}`
      }
    ];
    const { repository, query } = setup(rows);
    const input = { ...queryInput, term: "x%' OR true --" };
    const page = await repository.queryIndexed(input, new AbortController().signal);

    const expectedRecord = { ...(rows[0] as Record<string, unknown>) };
    delete expectedRecord.cursorAt;
    delete expectedRecord.cursorKey;
    expect(page.records).toEqual([expectedRecord]);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(page.partial).toBe(true);
    expect(query.mock.calls[0]?.[0]).toContain("first_indexed_at >= now() - interval '30 days'");
    expect(query.mock.calls[0]?.[0]).not.toContain("x%' OR true --");
    expect(query.mock.calls[0]?.[1]).toContain("%x\\%' OR true --%");

    await repository.queryIndexed(
      { ...input, after: page.nextCursor! },
      new AbortController().signal
    );
    expect(query.mock.calls[2]?.[0]).toContain("(occurred_at, 'log:' || id::text) >");

    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as {
      filter: string;
    };
    await expect(
      repository.queryIndexed(
        { ...input, after: page.nextCursor!, term: 'different' },
        new AbortController().signal
      )
    ).rejects.toBeInstanceOf(LogQueryInputError);
    expect(decoded.filter).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('rejects windows beyond indexed retention before touching the database', async () => {
    const { repository, query } = setup();

    await expect(
      repository.queryIndexed(
        { ...queryInput, from: '2026-10-31T09:00:00.000Z' },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: 'LOG_QUERY_WINDOW_TOO_LARGE' });
    expect(query).not.toHaveBeenCalled();
  });

  it('resolves an issue to a server-owned occurrence time and safe request id', async () => {
    const query = vi.fn(async (sql: string, parameters?: readonly unknown[]) => {
      void sql;
      void parameters;
      return { rows: [{ occurredAt: '2026-12-01T09:45:00.000Z', requestId: 'REQ_issue-1' }] };
    });
    const repository = new PostgresLogQueryRepository({ query });

    await expect(
      repository.resolveIssue('3f2b8c1e-5a7d-4e90-8c11-0a1b2c3d4e5f', new AbortController().signal)
    ).resolves.toEqual({ occurredAt: '2026-12-01T09:45:00.000Z', requestId: 'REQ_issue-1' });
    expect(query.mock.calls[0]?.[0]).toContain('FROM error_issues');
    expect(query.mock.calls[0]?.[1]).toEqual(['3f2b8c1e-5a7d-4e90-8c11-0a1b2c3d4e5f']);
  });

  it('pages gap-only results with a filter-bound cursor', async () => {
    const gaps = [1, 2].map((id) => ({
      id: String(id),
      cursorKey: `gap:${id}`,
      sourceId: 'nginx-access',
      from: { kind: 'file', device: '1', inode: String(id), byteOffset: '0', generation: 0 },
      to: null,
      observedAt: '2026-12-01T09:15:00.000Z',
      cursorAt: '2026-12-01 09:15:00+00',
      count: 1,
      reason: 'quota'
    }));
    const query = vi.fn(async (sql: string, parameters?: readonly unknown[]) => {
      void parameters;
      return { rows: sql.includes('FROM log_gaps') ? gaps : [] };
    });
    const repository = new PostgresLogQueryRepository({ query });
    const input = { ...queryInput, limit: 1 };
    const first = await repository.queryIndexed(input, new AbortController().signal);

    expect(first.records).toEqual([]);
    expect(first.gaps).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    await repository.queryIndexed(
      { ...input, after: first.nextCursor! },
      new AbortController().signal
    );
    expect(query.mock.calls[3]?.[0]).toContain("(observed_at, 'gap:' || id::text) >");
  });

  it('rejects a tail cursor minted for another source', async () => {
    const { repository, query } = setup();
    const cursor = Buffer.from(
      JSON.stringify({
        v: 1,
        sourceId: 'ssh-auth',
        logs: null,
        gaps: null
      })
    ).toString('base64url');

    await expect(
      repository.queryTail(
        { sourceId: 'nginx-access', after: cursor },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: 'INVALID_LOG_TAIL_CURSOR' });
    expect(query).not.toHaveBeenCalled();
  });
});
