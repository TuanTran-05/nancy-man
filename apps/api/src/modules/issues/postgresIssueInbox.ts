type Database = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
  queryWithSignal?: <T>(
    sql: string,
    parameters: readonly unknown[],
    options: { signal: AbortSignal; timeoutMs: number }
  ) => Promise<{ rows: T[] }>;
};

type IssueRow = {
  id: string;
  fingerprint: string;
  title: string;
  errorCode: string | null;
  source: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  status: string;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrenceCount: number | string;
  affectedUserCount: number | string;
};

export type InboxIssue = Omit<IssueRow, 'occurrenceCount' | 'affectedUserCount'> & {
  occurrenceCount: number;
  affectedUserCount: number;
};

export type IssueInboxFilter = {
  from?: Date;
  to?: Date;
  source?: string[];
  severity?: string[];
  status?: string[];
  /** Matches an issue whose first or last release has this release_sha or build_id. */
  release?: string;
  /** Issues with an occurrence on this route (the same occurrence as requestId when both are given). */
  route?: string;
  requestId?: string;
  /** Case-insensitive substring of the title; % _ and backslash are literal; max 100 characters. */
  q?: string;
};

/** Relation of an issue to an indexed log (OM-25B). Identifying metadata only, never the message. */
export type IssueLogRelation = {
  logId: string;
  relation: 'merged' | 'promoted';
  eventId: string;
  sourceId: string;
  unit: string;
  severity: string;
  occurredAt: string;
};

const RELATED_LOG_LIMIT = 50;
const MAX_RELATION_LOOKUP = 500;
const LOG_ID = /^[0-9a-f]{64}$/u;

export class IssueInboxInputError extends Error {
  constructor(
    readonly code: 'INVALID_ISSUE_CURSOR' | 'INVALID_ISSUE_FILTER',
    message: string
  ) {
    super(message);
    this.name = 'IssueInboxInputError';
  }
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY_LENGTH = 100;
// Cursor = base64url(`<last_seen_at::text exactly as PostgreSQL printed it>|<issue uuid>`). The text form
// keeps microseconds, which a JS Date would truncate and then skip or repeat rows.
const CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:\d{2})?)?$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LIKE_SPECIAL = /[\\%_]/gu;
const ERROR_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(Math.trunc(limit), MAX_LIMIT));
}

function decodeCursor(cursor: string): { timestamp: string; id: string } {
  const invalid = () => new IssueInboxInputError('INVALID_ISSUE_CURSOR', 'Invalid issue cursor');
  if (!/^[A-Za-z0-9_-]{1,200}$/u.test(cursor)) throw invalid();
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const separator = decoded.lastIndexOf('|');
  const timestamp = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);
  if (separator < 0 || !CURSOR_TIMESTAMP.test(timestamp) || !UUID.test(id)) throw invalid();
  return { timestamp, id };
}

function encodeCursor(timestamp: string, id: string): string {
  return Buffer.from(`${timestamp}|${id}`, 'utf8').toString('base64url');
}

function escapeLike(value: string): string {
  return value.replace(LIKE_SPECIAL, (character) => `\\${character}`);
}

function nonEmpty(values: string[] | undefined): string[] | null {
  const cleaned = (values ?? []).filter((value) => typeof value === 'string' && value !== '');
  return cleaned.length ? cleaned : null;
}

function validDate(value: Date | undefined, name: string): Date | null {
  if (value === undefined) return null;
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new IssueInboxInputError('INVALID_ISSUE_FILTER', `Invalid ${name} date`);
  }
  return value;
}

export class PostgresIssueInbox {
  constructor(
    private readonly database: Database,
    private readonly now: () => Date = () => new Date()
  ) {}

  private errorReadCutoff(): Date {
    const now = this.now();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new IssueInboxInputError('INVALID_ISSUE_FILTER', 'Invalid retention timestamp');
    }
    return new Date(now.getTime() - ERROR_RETENTION_MS);
  }

  async list(input: {
    limit: number;
    cursor?: string;
    filter?: IssueInboxFilter;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ issues: InboxIssue[]; nextCursor: string | null }> {
    const limit = clampLimit(input.limit);
    const parameters: unknown[] = [];
    const bind = (value: unknown) => `$${parameters.push(value)}`;
    const where: string[] = [];
    const filter = input.filter ?? {};

    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      where.push(
        `(last_seen_at, id) < (${bind(cursor.timestamp)}::timestamptz, ${bind(cursor.id)}::uuid)`
      );
    }
    const from = validDate(filter.from, 'from');
    if (from) where.push(`last_seen_at >= ${bind(from)}`);
    const to = validDate(filter.to, 'to');
    if (to) where.push(`last_seen_at <= ${bind(to)}`);
    const source = nonEmpty(filter.source);
    if (source) where.push(`source = ANY(${bind(source)}::text[])`);
    const severity = nonEmpty(filter.severity);
    if (severity) where.push(`severity = ANY(${bind(severity)}::text[])`);
    const status = nonEmpty(filter.status);
    if (status) where.push(`status = ANY(${bind(status)}::text[])`);
    if (filter.release) {
      const release = bind(filter.release);
      const matching = `(SELECT id FROM releases WHERE release_sha::text = ${release} OR build_id = ${release})`;
      where.push(`(first_release_id IN ${matching} OR last_release_id IN ${matching})`);
    }
    const occurrence: string[] = [];
    if (filter.route) occurrence.push(`e.route = ${bind(filter.route)}`);
    if (filter.requestId) occurrence.push(`e.request_id = ${bind(filter.requestId)}`);
    const cutoff = bind(this.errorReadCutoff());
    if (occurrence.length) {
      where.push(
        `EXISTS (
          SELECT 1 FROM (
            SELECT issue_id, route, request_id FROM error_events
             WHERE (SELECT schema_version FROM ops_schema_generation WHERE singleton = true) = 1
               AND received_at >= ${cutoff}
            UNION ALL
            SELECT issue_id, route, request_id FROM error_events_v2
             WHERE (SELECT schema_version FROM ops_schema_generation WHERE singleton = true) = 2
               AND first_indexed_at >= ${cutoff}
          ) AS e
          WHERE e.issue_id = error_issues.id AND ${occurrence.join(' AND ')})`
      );
    }
    const q = filter.q?.trim().slice(0, MAX_QUERY_LENGTH);
    if (q)
      where.push(
        `last_seen_at >= ${cutoff} AND tombstoned_at IS NULL AND title ILIKE ${bind(`%${escapeLike(q)}%`)} ESCAPE '\\'`
      );

    const sql = `SELECT id, fingerprint,
        CASE WHEN (last_seen_at < ${cutoff} OR tombstoned_at IS NOT NULL) THEN 'Expired issue' ELSE title END AS title,
        error_code AS "errorCode", source,
        CASE WHEN (last_seen_at < ${cutoff} OR tombstoned_at IS NOT NULL) THEN 'low' ELSE severity END AS severity,
        status,
        first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt",
        occurrence_count AS "occurrenceCount", affected_user_count AS "affectedUserCount",
        last_seen_at::text AS "cursorTs"
       FROM error_issues
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY last_seen_at DESC, id DESC LIMIT ${bind(limit + 1)}`;
    let rows: (IssueRow & { cursorTs: string })[];
    if (input.signal) {
      if (!this.database.queryWithSignal || !Number.isFinite(input.timeoutMs) || (input.timeoutMs ?? 0) < 1) {
        throw new Error('Deadline-bounded issue queries are unavailable');
      }
      ({ rows } = await this.database.queryWithSignal<IssueRow & { cursorTs: string }>(sql, parameters, {
        signal: input.signal,
        timeoutMs: input.timeoutMs!
      }));
    } else {
      ({ rows } = await this.database.query<IssueRow & { cursorTs: string }>(sql, parameters));
    }
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      issues: page.map((row) => {
        const issue: IssueRow & { cursorTs?: string } = { ...row };
        delete issue.cursorTs; // internal paging value, never part of the issue summary
        return {
          ...issue,
          occurrenceCount: Number(issue.occurrenceCount),
          affectedUserCount: Number(issue.affectedUserCount)
        };
      }),
      nextCursor: rows.length > limit && last ? encodeCursor(last.cursorTs, last.id) : null
    };
  }

  async detail(issueId: string): Promise<{
    issue: InboxIssue;
    events: unknown[];
    activities: unknown[];
    relatedLogs: IssueLogRelation[];
  } | null> {
    const cutoff = this.errorReadCutoff();
    const issueRows = await this.listById(issueId, cutoff);
    const issue = issueRows[0];
    if (!issue) return null;
    const { rows: events } = await this.database.query(
      `SELECT event_id AS "eventId", occurred_at AS "occurredAt", source, severity,
        user_reference AS "userReference", route, method, http_status AS "httpStatus",
        error_code AS "errorCode", exception_type AS "exceptionType", safe_message AS "safeMessage",
        stack_trace AS "stackTrace", component_stack AS "componentStack", request_id AS "requestId",
        COALESCE(context->'frames', '[]'::jsonb) AS frames,
        COALESCE(context->>'symbolication', 'unavailable') AS symbolication
       FROM (
         SELECT event_id, occurred_at, source, severity, user_reference, route, method,
                http_status, error_code, exception_type, safe_message, stack_trace,
                component_stack, request_id, context
           FROM error_events
          WHERE issue_id = $1
            AND received_at >= $2
            AND (SELECT schema_version FROM ops_schema_generation WHERE singleton = true) = 1
         UNION ALL
         SELECT event_id, occurred_at, source, severity, user_reference, route, method,
                http_status, error_code, exception_type, safe_message, stack_trace,
                component_stack, request_id, context
           FROM error_events_v2
          WHERE issue_id = $1
            AND first_indexed_at >= $2
            AND (SELECT schema_version FROM ops_schema_generation WHERE singleton = true) = 2
       ) AS retained_events
       ORDER BY occurred_at DESC LIMIT 50`,
      [issueId, cutoff]
    );
    const { rows: activities } = await this.database.query(
      `SELECT activity.id, activity.activity_type AS "activityType",
        activity.occurred_at AS "occurredAt", activity.comment, activity.metadata,
        activity.actor_user_id AS "actorUserId", actor.display_name AS "actorDisplayName"
       FROM error_issue_activity AS activity
       LEFT JOIN ops_users AS actor ON actor.id = activity.actor_user_id
       WHERE activity.issue_id = $1 AND activity.occurred_at >= $2
       ORDER BY activity.occurred_at DESC, activity.id DESC LIMIT 100`,
      [issueId, cutoff]
    );
    const { rows: relatedLogs } = await this.database.query<IssueLogRelation>(
      `SELECT log_id AS "logId", relation, event_id AS "eventId", source_id AS "sourceId",
        unit, severity, occurred_at AS "occurredAt"
       FROM log_issue_links WHERE issue_id = $1
       ORDER BY occurred_at DESC, log_id DESC LIMIT ${RELATED_LOG_LIMIT}`,
      [issueId]
    );
    return { issue, events, activities, relatedLogs };
  }

  /** Index side of the relation: which issue (if any) each of the given log ids belongs to. */
  async relationsForLogs(
    logIds: readonly string[]
  ): Promise<Array<IssueLogRelation & { issueId: string }>> {
    if (logIds.length === 0) return [];
    if (logIds.length > MAX_RELATION_LOOKUP || !logIds.every((id) => LOG_ID.test(id))) {
      throw new IssueInboxInputError('INVALID_ISSUE_FILTER', 'Invalid log id list');
    }
    const { rows } = await this.database.query<IssueLogRelation & { issueId: string }>(
      `SELECT log_id AS "logId", issue_id AS "issueId", relation, event_id AS "eventId",
        source_id AS "sourceId", unit, severity, occurred_at AS "occurredAt"
       FROM log_issue_links WHERE log_id = ANY($1::char(64)[])
       ORDER BY occurred_at DESC, log_id DESC`,
      [[...logIds]]
    );
    return rows;
  }

  private async listById(issueId: string, cutoff: Date): Promise<InboxIssue[]> {
    const { rows } = await this.database.query<IssueRow>(
      `SELECT id, fingerprint,
        CASE WHEN (last_seen_at < $2 OR tombstoned_at IS NOT NULL) THEN 'Expired issue' ELSE title END AS title,
        error_code AS "errorCode", source,
        CASE WHEN (last_seen_at < $2 OR tombstoned_at IS NOT NULL) THEN 'low' ELSE severity END AS severity,
        status,
        first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt", occurrence_count AS "occurrenceCount", affected_user_count AS "affectedUserCount"
       FROM error_issues WHERE id = $1 LIMIT 1`,
      [issueId, cutoff]
    );
    return rows.map((row) => ({
      ...row,
      occurrenceCount: Number(row.occurrenceCount),
      affectedUserCount: Number(row.affectedUserCount)
    }));
  }
}
