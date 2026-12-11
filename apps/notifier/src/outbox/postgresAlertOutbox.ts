import { randomUUID } from 'node:crypto';

import { scheduleIssueAlerts, type AlertIssue, type AlertRule } from './scheduleAlerts.js';
import type { SafeAlert } from '../channels/safeAlert.js';

type Query = <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;

type TransactionalDatabase = {
  query: Query;
  transaction: <T>(operation: (database: { query: Query }) => Promise<T>) => Promise<T>;
};

type RuleRow = {
  id: string;
  minimumSeverity: AlertRule['minimumSeverity'];
  source: string | null;
  errorCode: string | null;
  channel: 'zalo' | 'email';
  recipientReference: string;
};

function safeCode(value: string, fallback: string, maximumLength: number): string {
  return /^[A-Za-z0-9_.:-]+$/u.test(value) ? value.slice(0, maximumLength) : fallback;
}

function safeAlert(issue: AlertIssue): SafeAlert {
  const issueId = safeCode(issue.id, 'unknown', 80);
  return {
    severity: issue.severity,
    issueId,
    title: safeCode(issue.errorCode, 'OPS_ALERT', 100),
    service: safeCode(issue.source, 'ops', 100),
    release: 'unknown',
    occurrenceCount: Math.max(0, issue.occurrenceCount),
    firstSeenAt: issue.firstSeenAt,
    lastSeenAt: issue.lastSeenAt,
    issueUrl: `https://man.thienuy.edu.vn/issues/${encodeURIComponent(issueId)}`
  };
}

export class PostgresAlertOutbox {
  constructor(private readonly database: TransactionalDatabase) {}

  async enqueue(input: {
    issue: AlertIssue;
    event: 'created' | 'regressed' | 'resolved' | 'tick';
    transitionId: string;
    occurredAt: Date;
  }): Promise<void> {
    await this.database.transaction(async (database) => {
      const { rows } = await database.query<RuleRow>(
        `
          SELECT
            id,
            minimum_severity AS "minimumSeverity",
            source,
            error_code AS "errorCode",
            notification_channel AS channel,
            destination_reference AS "recipientReference"
          FROM alert_rules
          WHERE enabled = true
        `,
      );
      const rules: AlertRule[] = rows.map((rule) => ({
        id: rule.id,
        minimumSeverity: rule.minimumSeverity,
        ...(rule.source ? { source: rule.source } : {}),
        ...(rule.errorCode ? { errorCode: rule.errorCode } : {}),
        channel: rule.channel,
        recipientReference: rule.recipientReference
      }));
      const deliveries = scheduleIssueAlerts({ ...input, rules });
      for (const delivery of deliveries) {
        const dedupKey =
          delivery.kind === 'digest'
            ? `${delivery.dedupKey}:${delivery.channel}:${delivery.recipientReference}`
            : `${input.transitionId}:${delivery.dedupKey}:${delivery.recipientReference}`;
        await database.query(
          `
            INSERT INTO alert_deliveries (
              id,
              issue_id,
              alert_rule_id,
              delivery_kind,
              notification_channel,
              transition_id,
              recipient_ref,
              recipient_generation,
              route_key,
              dispatch_state,
              requested_at,
              metadata,
              dedup_key
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, 'pending', $9, $10::jsonb, $11)
            ON CONFLICT (dedup_key) DO NOTHING
          `,
          [
            randomUUID(),
            input.issue.id,
            delivery.ruleId,
            delivery.kind,
            delivery.channel,
            input.transitionId,
            delivery.recipientReference,
            delivery.channel,
            delivery.deliverAt,
            JSON.stringify({
              recipientReference: delivery.recipientReference,
              alert: safeAlert(input.issue)
            }),
            dedupKey
          ]
        );
      }
    });
  }
}
