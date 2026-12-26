import { createHash, randomUUID } from 'node:crypto';

import type { OpsAlertRecipientIdentity } from './opsAlertRecipientVerifier.js';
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

type PrivilegedEventRow = {
  eventId: string;
  operationId: string;
  phase: 'admitted' | 'succeeded' | 'failed' | 'unknown';
  occurredAt: Date | string;
  action: string;
  safeTarget: string;
  resultCode: string | null;
};

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const point = character.codePointAt(0) ?? 0;
    return point < 32 || point === 127;
  });
}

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
    // No deep link to an issue exists in the Platform console: the id and error code identify it.
    issueUrl: ''
  };
}

export class PostgresAlertOutbox {
  constructor(private readonly database: TransactionalDatabase) {}

  /** Enabled rules this outbox can deliver (only Zalo has a sender). */
  async listRules(): Promise<AlertRule[]> {
    const { rows } = await this.database.query<RuleRow>(
      `
        SELECT
          id,
          minimum_severity AS "minimumSeverity",
          source,
          error_code AS "errorCode",
          notification_channel AS channel
        FROM alert_rules
        WHERE enabled = true AND notification_channel = 'zalo'
      `
    );
    return rows.map((rule) => ({
      id: rule.id,
      minimumSeverity: rule.minimumSeverity,
      ...(rule.source ? { source: rule.source } : {}),
      ...(rule.errorCode ? { errorCode: rule.errorCode } : {}),
      channel: rule.channel
    }));
  }

  async enqueue(input: {
    issue: AlertIssue;
    event: 'created' | 'regressed' | 'resolved' | 'tick';
    transitionId: string;
    occurredAt: Date;
    rules: readonly AlertRule[];
  }): Promise<void> {
    await this.database.transaction(async (database) => {
      const plannedTransitions = scheduleIssueAlerts(input).filter(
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
        // A tick is re-evaluated on every poll with a new `deliverAt`; its identity is the
        // issue and kind already carried by `transitionId`.
        const at = input.event === 'tick' ? '' : `:${transition.deliverAt.toISOString()}`;
        const dedupKey = createHash('sha256')
          .update(`${input.transitionId}:${transition.kind}${at}:zalo`)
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

  async enqueuePrivilegedEvents(input: {
    recipients: readonly OpsAlertRecipientIdentity[];
    occurredAt: Date;
    limit?: number;
  }): Promise<number> {
    if (!Number.isFinite(input.occurredAt.getTime()))
      throw new Error('PRIVILEGED_OUTBOX_TIME_INVALID');
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)));
    const recipients = [...input.recipients];
    const seen = new Set<string>();
    for (const recipient of recipients) {
      if (
        recipient.principalNs !== 'platform_staff' ||
        recipient.principalId.length < 1 ||
        recipient.principalId !== recipient.principalId.trim() ||
        recipient.principalId.length > 256 ||
        hasControlCharacters(recipient.principalId) ||
        !Number.isSafeInteger(recipient.linkGeneration) ||
        recipient.linkGeneration < 1
      ) {
        throw new Error('PRIVILEGED_OUTBOX_RECIPIENT_INVALID');
      }
      const key = `${recipient.principalNs}\u0000${recipient.principalId}\u0000${recipient.linkGeneration}`;
      if (seen.has(key)) throw new Error('PRIVILEGED_OUTBOX_RECIPIENT_DUPLICATE');
      seen.add(key);
    }

    return this.database.transaction(async (database) => {
      const { rows } = await database.query<PrivilegedEventRow>(
        `SELECT outbox.event_id AS "eventId", audit.operation_id AS "operationId",
                audit.phase, audit.occurred_at AS "occurredAt", audit.action,
                audit.safe_target AS "safeTarget", audit.result_code AS "resultCode"
         FROM ops_privileged_outbox AS outbox
         JOIN ops_privileged_audit_entries AS audit ON audit.id = outbox.event_id
         WHERE outbox.state IN ('pending', 'deferred') AND outbox.next_attempt_at <= $1
         ORDER BY outbox.requested_at, outbox.event_id
         LIMIT $2 FOR UPDATE OF outbox SKIP LOCKED`,
        [input.occurredAt, limit]
      );
      for (const event of rows) {
        const occurredAt = new Date(event.occurredAt);
        if (!Number.isFinite(occurredAt.getTime()))
          throw new Error('PRIVILEGED_OUTBOX_EVENT_INVALID');
        const phaseLabel = event.phase === 'admitted' ? 'requested' : event.phase;
        const title = `${event.action} ${phaseLabel}${event.resultCode ? ` ${event.resultCode}` : ''} ${event.safeTarget}`;
        const message: SafeAlert = {
          severity: 'high',
          issueId: `PRIV-${event.operationId.replaceAll('-', '').slice(0, 12)}`,
          title: title.slice(0, 180),
          service: 'ops-privileged-audit',
          release: event.phase,
          occurrenceCount: 1,
          firstSeenAt: occurredAt,
          lastSeenAt: occurredAt,
          issueUrl: 'https://vps.thienuy.edu.vn/admin/system/audit'
        };
        const metadata = JSON.stringify({ alert: message });
        const transitionId = `privileged:${event.eventId}`;
        for (const recipient of recipients) {
          const dedupKey = createHash('sha256')
            .update(
              `${event.operationId}\n${event.phase}\n${recipient.principalNs}\n${recipient.principalId}\n${recipient.linkGeneration}`,
              'utf8'
            )
            .digest('hex');
          await database.query(
            `INSERT INTO alert_deliveries (
               id, issue_id, alert_rule_id, privileged_event_id, delivery_kind,
               notification_channel, dedup_key, requested_at, metadata, transition_id,
               principal_ns, principal_id, link_generation, route_key, dispatch_state
             ) VALUES ($1, NULL, NULL, $2, 'privileged_action', 'zalo', $3, $4,
                       $5::jsonb, $6, $7, $8, $9, 'zalo', 'pending')
             ON CONFLICT DO NOTHING`,
            [
              randomUUID(),
              event.eventId,
              dedupKey,
              occurredAt,
              metadata,
              transitionId,
              recipient.principalNs,
              recipient.principalId,
              recipient.linkGeneration
            ]
          );
        }
        await database.query(
          `UPDATE ops_privileged_outbox
           SET state = 'sealed', snapshot_at = $2, attempt_count = attempt_count + 1, failure_code = NULL
           WHERE event_id = $1 AND state IN ('pending', 'deferred')`,
          [event.eventId, input.occurredAt]
        );
      }
      return rows.length;
    });
  }
}
