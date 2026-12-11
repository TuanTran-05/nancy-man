import { describe, expect, it } from 'vitest';

import { scheduleIssueAlerts } from './scheduleAlerts.js';

const issue = {
  id: 'ISS_01K3ZABCDEF0123456789ABCDE',
  severity: 'critical' as const,
  status: 'new' as const,
  source: 'database',
  errorCode: 'DB_UNAVAILABLE',
  firstSeenAt: new Date('2026-08-22T08:00:00.000Z'),
  lastSeenAt: new Date('2026-08-22T08:00:00.000Z'),
  occurrenceCount: 1
};

describe('scheduleIssueAlerts', () => {
  it('creates an immediate, rule-specific delivery for every matching Critical channel', () => {
    const deliveries = scheduleIssueAlerts({
      issue,
      event: 'created',
      occurredAt: issue.firstSeenAt,
      rules: [
        {
          id: 'rule-zalo',
          minimumSeverity: 'critical',
          channel: 'zalo'
        },
        {
          id: 'rule-email',
          minimumSeverity: 'high',
          source: 'database',
          channel: 'email'
        },
        {
          id: 'rule-not-matched',
          minimumSeverity: 'critical',
          source: 'browser',
          channel: 'email'
        }
      ]
    });

    expect(deliveries).toEqual([
      {
        ruleId: 'rule-zalo',
        channel: 'zalo',
        kind: 'new',
        deliverAt: issue.firstSeenAt,
        dedupKey: `${issue.id}:new:rule-zalo`
      },
      {
        ruleId: 'rule-email',
        channel: 'email',
        kind: 'new',
        deliverAt: issue.firstSeenAt,
        dedupKey: `${issue.id}:new:rule-email`
      }
    ]);
  });

  it('retains the approved fifteen-minute High aggregation window and stable delivery key', () => {
    const highIssue = { ...issue, severity: 'high' as const, source: 'api' };
    const [delivery] = scheduleIssueAlerts({
      issue: highIssue,
      event: 'created',
      occurredAt: highIssue.firstSeenAt,
      rules: [
        {
          id: 'rule-email',
          minimumSeverity: 'high',
          channel: 'email'
        }
      ]
    });

    expect(delivery).toEqual({
      ruleId: 'rule-email',
      channel: 'email',
      kind: 'digest',
      deliverAt: new Date('2026-08-22T08:15:00.000Z'),
      dedupKey: `${issue.id}:digest:2026-08-22T08:00:rule-email`
    });
  });
});
