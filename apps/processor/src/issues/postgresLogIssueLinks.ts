import type {
  LogIssueRelationKind,
  LogRecord
} from '../../../../packages/contracts/src/opsLogs.js';

import { LOG_PROMOTION_POLICY_VERSION } from './promoteLogIssue.js';

type Database = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

export type LogIssueLinkInput = {
  record: LogRecord;
  relation: LogIssueRelationKind;
  eventId: string;
  /** Required for `promoted`. For `merged` the issue is resolved from the structured event itself. */
  issueId?: string;
};

export type ExistingLogIssueLink = {
  relation: LogIssueRelationKind;
  issueId: string;
  eventId: string;
  fingerprint: string;
};

/** Persists the log<->issue relation (OM-25B). Bound to one connection, so inside a transaction it is atomic with it. */
export type LogIssueLinkStore = {
  record: (input: LogIssueLinkInput) => Promise<{ recorded: boolean }>;
  /** Serialises concurrent handling of the same log for the rest of the transaction. */
  lock: (logId: string) => Promise<void>;
  find: (logId: string) => Promise<ExistingLogIssueLink | null>;
};

/**
 * Writes the log<->issue relation (OM-25B). Idempotent on log ID: a replay, or a relation that already
 * exists, reports `recorded: false`. Only identifying metadata is stored; the log message never is.
 */
export class PostgresLogIssueLinks implements LogIssueLinkStore {
  constructor(private readonly database: Database) {}

  async record(input: LogIssueLinkInput): Promise<{ recorded: boolean }> {
    const { record } = input;
    const common = [
      record.id,
      input.relation,
      input.eventId,
      record.sourceId,
      record.unit,
      record.severity,
      record.occurredAt,
      LOG_PROMOTION_POLICY_VERSION
    ];
    let result: { rows: unknown[] };
    if (input.relation === 'promoted') {
      if (!input.issueId) throw new Error('A promoted log relation requires issueId');
      result = await this.database.query(
        `INSERT INTO log_issue_links
           (log_id, relation, event_id, source_id, unit, severity, occurred_at, policy_version, issue_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9::uuid)
         ON CONFLICT (log_id) DO NOTHING
         RETURNING log_id AS "logId"`,
        [...common, input.issueId]
      );
    } else {
      // The issue comes from the stored structured event, never from the log or the caller.
      result = await this.database.query(
        `INSERT INTO log_issue_links
           (log_id, relation, event_id, source_id, unit, severity, occurred_at, policy_version, issue_id)
         SELECT $1, $2, $3, $4, $5, $6, $7::timestamptz, $8, issue_id
           FROM error_events WHERE event_id = $3 LIMIT 1
         ON CONFLICT (log_id) DO NOTHING
         RETURNING log_id AS "logId"`,
        common
      );
    }
    return { recorded: result.rows.length > 0 };
  }

  async lock(logId: string): Promise<void> {
    await this.database.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `ops:log_issue_link:${logId}`
    ]);
  }

  async find(logId: string): Promise<ExistingLogIssueLink | null> {
    const { rows } = await this.database.query<ExistingLogIssueLink>(
      `SELECT l.relation, l.issue_id AS "issueId", l.event_id AS "eventId", i.fingerprint
         FROM log_issue_links l JOIN error_issues i ON i.id = l.issue_id
        WHERE l.log_id = $1`,
      [logId]
    );
    return rows[0] ?? null;
  }
}
