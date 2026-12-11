import { describe, expect, it } from 'vitest';

import { errorReadCutoff, planEventPartitionRetention } from './retention.js';

describe('error retention cutoff', () => {
  it('uses a fixed thirty-day UTC window regardless of low-warning retention policy', () => {
    expect(errorReadCutoff(new Date('2026-12-31T04:30:00.000Z'))).toBe('2026-12-01T04:30:00.000Z');
  });
});

describe('event partition retention', () => {
  it('drops monthly raw/occurrence partitions whose exact end is beyond the thirty-day window', () => {
    const plan = planEventPartitionRetention({
      now: new Date('2026-08-22T08:00:00.000Z'),
      partitions: [
        'ingest_envelopes_202604',
        'ingest_envelopes_202605',
        'error_events_202604',
        'error_events_202605',
        'error_issues',
        'incidents',
        'error_issue_activity'
      ]
    });

    expect(plan.drop).toEqual([
      'error_events_202604',
      'error_events_202605',
      'ingest_envelopes_202604',
      'ingest_envelopes_202605'
    ]);
    expect(plan.keep).toEqual(
      expect.arrayContaining(['error_issues', 'incidents', 'error_issue_activity'])
    );
  });

  it('never accepts a partition name outside the append-only raw event families', () => {
    const plan = planEventPartitionRetention({
      now: new Date('2026-12-01T00:00:00.000Z'),
      partitions: ['ops_users_202001', 'error_events_bad', 'ingest_envelopes_202001']
    });

    expect(plan.drop).toEqual(['ingest_envelopes_202001']);
    expect(plan.keep).toEqual(expect.arrayContaining(['ops_users_202001', 'error_events_bad']));
  });
});
