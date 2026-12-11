import { createHash } from 'node:crypto';

import { LOG_SOURCE_COVERAGE_WINDOW_SECONDS } from '../../../../../packages/contracts/src/opsLogs.js';
import type {
  LogGap,
  LogQuery,
  LogQueryPage,
  LogRecord,
  LogSourceCoverage,
  LogTailEvent,
  LogTailPage
} from '../../../../../packages/contracts/src/opsLogs.js';
import { HAS_CONTROL_CHARS } from '../../logagent/redact.js';
import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const INDEXED_MAX_WINDOW_MS = 30 * DAY_MS;
const INDEXED_DEFAULT_LIMIT = 100;
const INDEXED_MAX_LIMIT = 500;
const INDEXED_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const TAIL_LIMIT = 100;
const COVERAGE_WINDOW_MS = LOG_SOURCE_COVERAGE_WINDOW_SECONDS * 1_000;
const COVERAGE_STATEMENT_TIMEOUT_MS = 4_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHA256 = /^[0-9a-f]{64}$/u;
const SOURCE_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
const PG_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:[+-]\d{2}(?::?\d{2})?|Z)?$/u;

type QueryDatabase = Pick<TransactionalQueryDatabase, 'query' | 'transaction'>;

export class LogQueryInputError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 404 = 400
  ) {
    super(code);
    this.name = 'LogQueryInputError';
  }
}

type IndexedRow = LogRecord & { cursorAt: string; cursorKey: string };
type GapRow = {
  id: string;
  cursorKey: string;
  sourceId: string;
  from: LogGap['from'] | string;
  to: LogGap['to'] | string | null;
  observedAt: string | Date;
  cursorAt: string;
  count: number | string | null;
  reason: LogGap['reason'];
};
type IssueRow = { occurredAt: string | Date; requestId: string | null };
type TailLogRow = LogRecord & { cursorAt: string; cursorKey?: string };
type TailGapRow = GapRow & { cursorKey: string };
type TailPosition = { at: string; key: string };
type TailCursor = {
  v: 1;
  sourceId: string;
  logs: TailPosition;
  gaps: TailPosition;
};
type CoverageRow = {
  sourceId: string;
  lastIngestedAt: string | Date | null;
  lagSeconds: string | number | null;
  droppedCount: string | number | null;
  gapCount: string | number | null;
  partial: boolean;
  reason: LogSourceCoverage['reason'];
};

function safeCount(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isoDate(value: string): Date | null {
  if (!ISO_UTC.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function timestampText(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function parseJsonCursor<T>(value: T | string): T {
  if (typeof value !== 'string') return value;
  return JSON.parse(value) as T;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (character) => `\\${character}`);
}

function indexedFilter(query: LogQuery): Record<string, unknown> {
  return {
    layer: 'indexed',
    sourceIds: [...new Set(query.sourceIds)].sort(),
    from: query.from,
    to: query.to,
    term: query.term ?? null,
    requestId: query.requestId ?? null,
    issueId: query.issueId ?? null
  };
}

function filterDigest(query: LogQuery): string {
  return createHash('sha256')
    .update(JSON.stringify(indexedFilter(query)))
    .digest('hex');
}

export function encodeLogQueryCursor(input: {
  query: LogQuery;
  occurredAt: string;
  key: string;
}): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      filter: filterDigest(input.query),
      at: input.occurredAt,
      key: input.key
    }),
    'utf8'
  ).toString('base64url');
}

function decodeLogQueryCursor(cursor: string, query: LogQuery): { at: string; key: string } {
  const invalid = () => new LogQueryInputError('INVALID_LOG_QUERY_CURSOR');
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(cursor)) throw invalid();
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (
      Object.keys(parsed).sort().join(',') !== 'at,filter,key,v' ||
      parsed.v !== 1 ||
      parsed.filter !== filterDigest(query) ||
      typeof parsed.at !== 'string' ||
      !(PG_TIMESTAMP.test(parsed.at) || ISO_UTC.test(parsed.at)) ||
      !Number.isFinite(Date.parse(parsed.at)) ||
      typeof parsed.key !== 'string' ||
      !/^(?:log:[0-9a-f]{64}|gap:\d{1,20})$/u.test(parsed.key)
    ) {
      throw invalid();
    }
    return { at: parsed.at, key: parsed.key };
  } catch {
    throw invalid();
  }
}

function toRecord(row: IndexedRow | TailLogRow): LogRecord {
  const record: Record<string, unknown> = { ...row };
  delete record.cursorAt;
  delete record.cursorKey;
  return {
    ...record,
    occurredAt: new Date(row.occurredAt).toISOString()
  } as LogRecord;
}

function toGap(row: GapRow): LogGap {
  const from = parseJsonCursor(row.from);
  const to = row.to === null ? null : parseJsonCursor(row.to);
  return {
    sourceId: row.sourceId,
    from,
    to,
    observedAt: new Date(row.observedAt).toISOString(),
    count: row.count === null ? null : Number(row.count),
    reason: row.reason
  };
}

function validIndexedQuery(query: LogQuery): {
  sources: string[];
  from: Date;
  to: Date;
  limit: number;
} {
  if (query.layer !== 'indexed') throw new LogQueryInputError('INVALID_LOG_QUERY_LAYER');
  if (
    !Array.isArray(query.sourceIds) ||
    query.sourceIds.length < 1 ||
    query.sourceIds.length > 8 ||
    !query.sourceIds.every((source) => typeof source === 'string' && SOURCE_ID.test(source)) ||
    new Set(query.sourceIds).size !== query.sourceIds.length
  ) {
    throw new LogQueryInputError('INVALID_LOG_QUERY_SOURCES');
  }
  const from = isoDate(query.from);
  const to = isoDate(query.to);
  if (!from || !to || to <= from) throw new LogQueryInputError('INVALID_LOG_QUERY_WINDOW');
  if (to.getTime() - from.getTime() > INDEXED_MAX_WINDOW_MS) {
    throw new LogQueryInputError('LOG_QUERY_WINDOW_TOO_LARGE');
  }
  if (
    query.term !== undefined &&
    (typeof query.term !== 'string' ||
      query.term.length > 200 ||
      HAS_CONTROL_CHARS.test(query.term))
  ) {
    throw new LogQueryInputError('INVALID_LOG_QUERY_TERM');
  }
  if (
    query.requestId !== undefined &&
    (typeof query.requestId !== 'string' ||
      query.requestId.length > 128 ||
      HAS_CONTROL_CHARS.test(query.requestId))
  ) {
    throw new LogQueryInputError('INVALID_LOG_QUERY_REQUEST_ID');
  }
  if (query.issueId !== undefined && !UUID.test(query.issueId)) {
    throw new LogQueryInputError('INVALID_LOG_QUERY_ISSUE');
  }
  const limit = query.limit ?? INDEXED_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > INDEXED_MAX_LIMIT) {
    throw new LogQueryInputError('INVALID_LOG_QUERY_LIMIT');
  }
  if (
    query.after !== undefined &&
    (typeof query.after !== 'string' || query.after.length < 1 || query.after.length > 512)
  ) {
    throw new LogQueryInputError('INVALID_LOG_QUERY_CURSOR');
  }
  return { sources: [...query.sourceIds], from, to, limit };
}

function encodeTailCursor(cursor: TailCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeTailCursor(after: string | undefined, sourceId: string, now: Date): TailCursor {
  const initialAt = new Date(now.getTime() - 5_000).toISOString();
  const initial: TailCursor = {
    v: 1,
    sourceId,
    logs: { at: initialAt, key: '0'.repeat(64) },
    gaps: { at: initialAt, key: '' }
  };
  if (after === undefined) return initial;
  const invalid = () => new LogQueryInputError('INVALID_LOG_TAIL_CURSOR');
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(after)) throw invalid();
  try {
    const parsed = JSON.parse(Buffer.from(after, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (
      Object.keys(parsed).sort().join(',') !== 'gaps,logs,sourceId,v' ||
      parsed.v !== 1 ||
      parsed.sourceId !== sourceId ||
      !isTailPosition(parsed.logs, true) ||
      !isTailPosition(parsed.gaps, false)
    ) {
      throw invalid();
    }
    return parsed as TailCursor;
  } catch {
    throw invalid();
  }
}

function isTailPosition(value: unknown, log: boolean): value is TailPosition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const position = value as Record<string, unknown>;
  return (
    Object.keys(position).sort().join(',') === 'at,key' &&
    typeof position.at === 'string' &&
    (PG_TIMESTAMP.test(position.at) || ISO_UTC.test(position.at)) &&
    Number.isFinite(Date.parse(position.at)) &&
    typeof position.key === 'string' &&
    position.key.length <= 512 &&
    (log ? SHA256.test(position.key) : !HAS_CONTROL_CHARS.test(position.key))
  );
}

export class PostgresLogQueryRepository {
  private readonly sourceIds: readonly string[];

  constructor(
    private readonly database: QueryDatabase,
    private readonly now: () => Date = () => new Date(),
    sourceIds: readonly string[] = []
  ) {
    if (sourceIds.some((sourceId) => !SOURCE_ID.test(sourceId))) {
      throw new Error('LOG_QUERY_SOURCE_INVENTORY_INVALID');
    }
    this.sourceIds = [...new Set(sourceIds)].sort();
  }

  /** Aggregate the durable cursor and bounded admission-gap records without adding schema. */
  async queryCoverage(signal: AbortSignal): Promise<readonly LogSourceCoverage[]> {
    signal.throwIfAborted();
    const endedAt = this.now();
    const startedAt = new Date(endedAt.getTime() - COVERAGE_WINDOW_MS);
    const rows = await this.database.transaction(async (database) => {
      signal.throwIfAborted();
      await database.query(
        `SELECT set_config('statement_timeout', $1, $2)`,
        [`${COVERAGE_STATEMENT_TIMEOUT_MS}ms`, true]
      );
      signal.throwIfAborted();
      const result = await database.query<CoverageRow>(
        `WITH source_ids AS (
         SELECT unnest($3::text[]) AS source_id
       ), gap_metrics AS (
         SELECT source_id,
                count(*)::text AS gap_count,
                sum(count) FILTER (WHERE reason IN ('quota', 'spool-full'))::text AS dropped_count,
                coalesce(bool_or(count IS NULL) FILTER (WHERE reason IN ('quota', 'spool-full')), false)
                  AS dropped_count_unknown
           FROM log_gaps
          WHERE observed_at >= $1::timestamptz AND observed_at <= $2::timestamptz
          GROUP BY source_id
       )
       SELECT sources.source_id AS "sourceId",
              cursors.acked_at AS "lastIngestedAt",
              CASE WHEN cursors.source_id IS NULL THEN NULL
                   ELSE greatest(0, floor(extract(epoch FROM ($2::timestamptz - cursors.acked_at))))::text
              END AS "lagSeconds",
              CASE WHEN cursors.source_id IS NULL OR metrics.dropped_count_unknown THEN NULL
                   ELSE coalesce(metrics.dropped_count, '0')
              END AS "droppedCount",
              coalesce(metrics.gap_count, '0') AS "gapCount",
              (cursors.source_id IS NULL OR coalesce(metrics.dropped_count_unknown, false)) AS partial,
              CASE WHEN cursors.source_id IS NULL THEN 'cursor-unavailable'
                   WHEN coalesce(metrics.dropped_count_unknown, false) THEN 'dropped-count-unknown'
                   ELSE NULL
              END AS reason
         FROM source_ids AS sources
         LEFT JOIN logagent_cursors AS cursors ON cursors.source_id = sources.source_id
         LEFT JOIN gap_metrics AS metrics ON metrics.source_id = sources.source_id
        ORDER BY sources.source_id ASC`,
        [startedAt.toISOString(), endedAt.toISOString(), this.sourceIds]
      );
      signal.throwIfAborted();
      return result.rows;
    });
    signal.throwIfAborted();

    return rows.map((row) => {
      let reason = row.reason;
      const lastIngestedAt =
        row.lastIngestedAt === null
          ? null
          : row.lastIngestedAt instanceof Date
            ? row.lastIngestedAt
            : new Date(row.lastIngestedAt);
      const validLastIngestedAt = lastIngestedAt && Number.isFinite(lastIngestedAt.getTime());
      const lagSeconds = safeCount(row.lagSeconds);
      const droppedCount = row.droppedCount === null ? null : safeCount(row.droppedCount);
      const gapCount = safeCount(row.gapCount);
      if (row.lastIngestedAt !== null && !validLastIngestedAt && reason === null) {
        reason = 'lag-unavailable';
      } else if (row.lagSeconds !== null && lagSeconds === null && reason === null) {
        reason = 'lag-unavailable';
      }
      if (
        ((row.droppedCount !== null && droppedCount === null) || gapCount === null) &&
        reason === null
      ) {
        reason = 'count-out-of-range';
      }
      return {
        sourceId: row.sourceId,
        lastIngestedAt: validLastIngestedAt ? lastIngestedAt.toISOString() : null,
        lagSeconds,
        droppedCount,
        gapCount,
        partial: row.partial || reason !== null,
        reason
      };
    });
  }

  async queryIndexed(query: LogQuery, signal: AbortSignal): Promise<LogQueryPage> {
    signal.throwIfAborted();
    const { sources, from, to, limit } = validIndexedQuery(query);
    const after = query.after ? decodeLogQueryCursor(query.after, query) : undefined;
    const eventParameters: unknown[] = [sources, from.toISOString(), to.toISOString()];
    const bindEvent = (value: unknown) => `$${eventParameters.push(value)}`;
    const eventWhere = [
      'source_id = ANY($1::text[])',
      'occurred_at >= $2::timestamptz',
      'occurred_at <= $3::timestamptz',
      `first_indexed_at >= now() - interval '30 days'`
    ];
    if (query.term)
      eventWhere.push(`message ILIKE ${bindEvent(`%${escapeLike(query.term)}%`)} ESCAPE '\\'`);
    if (query.requestId) eventWhere.push(`request_id = ${bindEvent(query.requestId)}`);
    if (after) {
      eventWhere.push(
        `(occurred_at, 'log:' || id::text) > (${bindEvent(after.at)}::timestamptz, ${bindEvent(after.key)}::text)`
      );
    }
    const eventLimit = bindEvent(limit + 1);

    const gapParameters: unknown[] = [sources, from.toISOString(), to.toISOString()];
    const bindGap = (value: unknown) => `$${gapParameters.push(value)}`;
    const gapWhere = [
      'source_id = ANY($1::text[])',
      'observed_at >= $2::timestamptz',
      'observed_at <= $3::timestamptz'
    ];
    if (after) {
      gapWhere.push(
        `(observed_at, 'gap:' || id::text) > (${bindGap(after.at)}::timestamptz, ${bindGap(after.key)}::text)`
      );
    }
    const gapLimit = bindGap(limit + 1);
    const [eventResult, gapResult] = await Promise.all([
      this.database.query<IndexedRow>(
        `SELECT id, 'log:' || id::text AS "cursorKey", occurred_at AS "occurredAt",
                occurred_at::text AS "cursorAt", source_id AS "sourceId",
                unit, severity, message, request_id AS "requestId", release, self
           FROM log_events
          WHERE ${eventWhere.join('\n            AND ')}
          ORDER BY occurred_at ASC, ('log:' || id::text) ASC LIMIT ${eventLimit}`,
        eventParameters
      ),
      this.database.query<GapRow>(
        `SELECT id::text AS id, 'gap:' || id::text AS "cursorKey", source_id AS "sourceId",
                from_cursor AS "from", to_cursor AS "to", observed_at AS "observedAt",
                observed_at::text AS "cursorAt", count, reason
           FROM log_gaps
          WHERE ${gapWhere.join('\n            AND ')}
          ORDER BY observed_at ASC, ('gap:' || id::text) ASC LIMIT ${gapLimit}`,
        gapParameters
      )
    ]);
    signal.throwIfAborted();

    const candidates = [
      ...eventResult.rows.map((row) => ({
        at: row.cursorAt,
        key: row.cursorKey,
        event: { type: 'log' as const, record: toRecord(row) }
      })),
      ...gapResult.rows.map((row) => ({
        at: row.cursorAt,
        key: row.cursorKey,
        event: { type: 'gap' as const, gap: toGap(row) }
      }))
    ].sort((left, right) => {
      const time = Date.parse(left.at) - Date.parse(right.at);
      return time || left.key.localeCompare(right.key);
    });
    const records: LogRecord[] = [];
    const gaps: LogGap[] = [];
    let outputTooLarge = false;
    let last: { at: string; key: string } | undefined;
    for (const candidate of candidates.slice(0, limit)) {
      const nextRecords =
        candidate.event.type === 'log' ? [...records, candidate.event.record] : records;
      const nextGaps = candidate.event.type === 'gap' ? [...gaps, candidate.event.gap] : gaps;
      if (
        Buffer.byteLength(JSON.stringify({ records: nextRecords, gaps: nextGaps }), 'utf8') >
        INDEXED_MAX_OUTPUT_BYTES
      ) {
        outputTooLarge = true;
        break;
      }
      if (candidate.event.type === 'log') records.push(candidate.event.record);
      else gaps.push(candidate.event.gap);
      last = { at: candidate.at, key: candidate.key };
    }
    const hasMore = candidates.length > limit;
    const partial = hasMore || outputTooLarge;
    return {
      records,
      gaps,
      nextCursor:
        partial && last
          ? encodeLogQueryCursor({ query, occurredAt: last.at, key: last.key })
          : null,
      scanned: { from: from.toISOString(), to: to.toISOString() },
      partial,
      reason: partial ? 'limit' : null
    };
  }

  async resolveIssue(
    issueId: string,
    signal: AbortSignal
  ): Promise<{ occurredAt: string; requestId?: string } | null> {
    signal.throwIfAborted();
    if (!UUID.test(issueId)) throw new LogQueryInputError('INVALID_LOG_QUERY_ISSUE');
    const { rows } = await this.database.query<IssueRow>(
      `SELECT coalesce(event.occurred_at, issue.last_seen_at) AS "occurredAt", event.request_id AS "requestId"
         FROM error_issues AS issue
         LEFT JOIN LATERAL (
           SELECT occurred_at, request_id FROM error_events
            WHERE issue_id = issue.id ORDER BY occurred_at DESC LIMIT 1
         ) AS event ON true
        WHERE issue.id = $1::uuid LIMIT 1`,
      [issueId]
    );
    signal.throwIfAborted();
    const issue = rows[0];
    if (!issue) return null;
    const requestId =
      issue.requestId && /^REQ_[A-Za-z0-9_-]{1,100}$/u.test(issue.requestId)
        ? issue.requestId
        : undefined;
    return {
      occurredAt: timestampText(issue.occurredAt),
      ...(requestId ? { requestId } : {})
    };
  }

  async queryTail(
    input: { sourceId: string; after?: string },
    signal: AbortSignal
  ): Promise<LogTailPage> {
    signal.throwIfAborted();
    if (!SOURCE_ID.test(input.sourceId)) throw new LogQueryInputError('INVALID_LOG_TAIL_SOURCE');
    const cursor = decodeTailCursor(input.after, input.sourceId, this.now());
    const [logResult, gapResult] = await Promise.all([
      this.database.query<TailLogRow>(
        `SELECT id, occurred_at AS "occurredAt", first_indexed_at::text AS "cursorAt",
                source_id AS "sourceId", unit, severity, message, request_id AS "requestId", release, self
           FROM log_events
          WHERE source_id = $1
            AND first_indexed_at >= now() - interval '30 days'
            AND (first_indexed_at, id) > ($2::timestamptz, $3::text)
          ORDER BY first_indexed_at ASC, id ASC LIMIT $4`,
        [input.sourceId, cursor.logs.at, cursor.logs.key, TAIL_LIMIT + 1]
      ),
      this.database.query<TailGapRow>(
        `SELECT source_id AS "sourceId", from_cursor AS "from", to_cursor AS "to",
                observed_at AS "observedAt", observed_at::text AS "cursorAt", from_cursor::text AS "cursorKey",
                count, reason
           FROM log_gaps
          WHERE source_id = $1 AND observed_at >= now() - interval '30 days'
            AND (observed_at, from_cursor::text) > ($2::timestamptz, $3::text)
          ORDER BY observed_at ASC, from_cursor::text ASC LIMIT $4`,
        [input.sourceId, cursor.gaps.at, cursor.gaps.key, TAIL_LIMIT + 1]
      )
    ]);
    signal.throwIfAborted();

    const events: Array<{
      at: string;
      key: string;
      channel: 'logs' | 'gaps';
      event: LogTailEvent;
    }> = [
      ...logResult.rows.slice(0, TAIL_LIMIT).map((row) => ({
        at: row.cursorAt,
        key: row.id,
        channel: 'logs' as const,
        event: { type: 'log' as const, record: toRecord(row), cursor: '' }
      })),
      ...gapResult.rows.slice(0, TAIL_LIMIT).map((row) => ({
        at: row.cursorAt,
        key: row.cursorKey,
        channel: 'gaps' as const,
        event: { type: 'gap' as const, gap: toGap(row), cursor: '' }
      }))
    ];
    events.sort((left, right) => {
      const time = Date.parse(left.at) - Date.parse(right.at);
      return time || left.key.localeCompare(right.key);
    });

    const pageEvents: LogTailEvent[] = [];
    let next: TailCursor = cursor;
    for (const item of events.slice(0, TAIL_LIMIT)) {
      next = {
        ...next,
        [item.channel]: { at: item.at, key: item.key }
      };
      const event = { ...item.event, cursor: encodeTailCursor(next) } as LogTailEvent;
      pageEvents.push(event);
    }
    return { events: pageEvents, nextCursor: encodeTailCursor(next) };
  }
}
