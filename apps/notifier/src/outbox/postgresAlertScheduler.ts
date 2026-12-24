import { type AlertIssue, type AlertRule } from './scheduleAlerts.js';

type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

type ActivityRow = {
  id: string;
  event: 'created' | 'regressed' | 'resolved';
  occurredAt: Date;
  issueId: string;
  severity: AlertIssue['severity'];
  status: AlertIssue['status'];
  source: string;
  errorCode: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  occurrenceCount: number | string;
};

const SEVERITY_ORDER = `ARRAY['low', 'medium', 'high', 'critical']`;

/**
 * SQL twin of the rule match in scheduleAlerts: rows no enabled Zalo rule would alert on are never
 * returned, so they cannot occupy the LIMIT on every poll. Events older than the rule's last
 * change are skipped, so enabling a rule does not send the whole backlog.
 */
function matchedByRule(eventTime: string): string {
  return `EXISTS (
            SELECT 1
            FROM alert_rules AS rule
            WHERE rule.enabled = true
              AND rule.notification_channel = 'zalo'
              AND array_position(${SEVERITY_ORDER}, issue.severity)
                  >= array_position(${SEVERITY_ORDER}, rule.minimum_severity)
              AND (COALESCE(rule.source, '') = '' OR rule.source = issue.source)
              AND (COALESCE(rule.error_code, '') = '' OR rule.error_code = issue.error_code)
              AND ${eventTime} >= GREATEST(rule.created_at, rule.updated_at)
          )`;
}

function issue(row: ActivityRow): AlertIssue {
  return {
    id: row.issueId,
    severity: row.severity,
    status: row.status,
    source: row.source,
    errorCode: row.errorCode,
    firstSeenAt: new Date(row.firstSeenAt),
    lastSeenAt: new Date(row.lastSeenAt),
    occurrenceCount: Number(row.occurrenceCount)
  };
}

export class PostgresAlertScheduler {
  constructor(
    private readonly input: {
      database: QueryDatabase;
      outbox: {
        listRules: () => Promise<AlertRule[]>;
        enqueue: (input: {
          issue: AlertIssue;
          event: 'created' | 'regressed' | 'resolved' | 'tick';
          transitionId: string;
          occurredAt: Date;
          rules: readonly AlertRule[];
        }) => Promise<void>;
      };
    }
  ) {}

  async schedule(now: Date): Promise<void> {
    const rules = await this.input.outbox.listRules();
    if (rules.length === 0) return;
    const activities = await this.input.database.query<ActivityRow>(
      `
        SELECT
          activity.id,
          activity.activity_type AS event,
          activity.occurred_at AS "occurredAt",
          issue.id AS "issueId",
          issue.severity,
          issue.status,
          issue.source,
          issue.error_code AS "errorCode",
          issue.first_seen_at AS "firstSeenAt",
          issue.last_seen_at AS "lastSeenAt",
          issue.occurrence_count AS "occurrenceCount"
        FROM error_issue_activity AS activity
        JOIN error_issues AS issue ON issue.id = activity.issue_id
        WHERE activity.activity_type IN ('created', 'regressed', 'resolved')
          AND issue.status <> 'ignored'
          AND activity.occurred_at >= (
            SELECT started_at FROM alert_sender_watermark WHERE singleton = true
          )
          AND NOT EXISTS (
            SELECT 1
            FROM alert_dispatch_transitions AS transition
            WHERE transition.transition_id = activity.id::text
          )
          AND ${matchedByRule('activity.occurred_at')}
        ORDER BY activity.occurred_at DESC
        LIMIT 100
      `
    );
    for (const activity of activities.rows) {
      await this.input.outbox.enqueue({
        issue: issue(activity),
        event: activity.event,
        transitionId: activity.id,
        occurredAt: new Date(activity.occurredAt),
        rules
      });
    }

    // One reminder after 5 minutes and one escalation after 15 (see planIssueAlerts).
    const tickKind = `CASE WHEN issue.first_seen_at <= $1::timestamptz - interval '15 minutes'
            THEN 'escalation' ELSE 'reminder' END`;
    const critical = await this.input.database.query<ActivityRow & { tickKind: string }>(
      `
        SELECT
          issue.id AS "issueId",
          issue.severity,
          issue.status,
          issue.source,
          issue.error_code AS "errorCode",
          issue.first_seen_at AS "firstSeenAt",
          issue.last_seen_at AS "lastSeenAt",
          issue.occurrence_count AS "occurrenceCount",
          ${tickKind} AS "tickKind"
        FROM error_issues AS issue
        WHERE issue.severity = 'critical'
          AND issue.status = 'new'
          AND issue.first_seen_at <= $1::timestamptz - interval '5 minutes'
          AND issue.first_seen_at >= (
            SELECT started_at FROM alert_sender_watermark WHERE singleton = true
          )
          AND NOT EXISTS (
            SELECT 1
            FROM alert_dispatch_transitions AS transition
            WHERE transition.transition_id = 'tick:' || issue.id::text || ':' || ${tickKind}
          )
          AND ${matchedByRule('issue.first_seen_at')}
        ORDER BY issue.first_seen_at ASC
        LIMIT 100
      `,
      [now]
    );
    for (const candidate of critical.rows) {
      await this.input.outbox.enqueue({
        issue: issue(candidate),
        event: 'tick',
        transitionId: `tick:${candidate.issueId}:${candidate.tickKind}`,
        occurredAt: now,
        rules
      });
    }
  }
}
