import { createHash, randomUUID } from 'node:crypto';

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
            notification_channel AS channel
          FROM alert_rules
          WHERE enabled = true
        `
      );
      const rules: AlertRule[] = rows.map((rule) => ({
        id: rule.id,
        minimumSeverity: rule.minimumSeverity,
        ...(rule.source ? { source: rule.source } : {}),
        ...(rule.errorCode ? { errorCode: rule.errorCode } : {}),
        channel: rule.channel
      }));
      const plannedTransitions = scheduleIssueAlerts({ ...input, rules }).filter(
        (planned) => planned.channel === 'zalo'
      );
      const grouped = new Map<string, typeof plannedTransitions>();
      for (const planned of plannedTransitions) {
        const groupKey = `${planned.kind}:${planned.deliverAt.toISOString()}`;
        const group = grouped.get(groupKey) ?? [];
        group.push(planned);
        grouped.set(groupKey, group);
      }
      for (const transitions of grouped.values()) {
        const transition = transitions[0];
        if (!transition) continue;
        const dedupKey = createHash('sha256')
          .update(
            `${input.transitionId}:${transition.kind}:${transition.deliverAt.toISOString()}:zalo`
          )
          .digest('hex');
        await database.query(
          `
            INSERT INTO alert_dispatch_transitions (
              id,
              transition_id,
              issue_id,
              alert_rule_id,
              delivery_kind,
              notification_channel,
              dispatch_state,
              requested_at,
              metadata,
              dedup_key
            ) VALUES ($1, $2, $3, $4, $5, 'zalo', 'pending', $6, $7::jsonb, $8)
            ON CONFLICT (dedup_key) DO NOTHING
          `,
          [
            randomUUID(),
            input.transitionId,
            input.issue.id,
            transition.ruleId,
            transition.kind,
            transition.deliverAt,
            JSON.stringify({
              alert: safeAlert(input.issue),
              matchedRuleIds: [...new Set(transitions.map((planned) => planned.ruleId))].sort()
            }),
            dedupKey
          ]
        );
      }
    });
  }
}
