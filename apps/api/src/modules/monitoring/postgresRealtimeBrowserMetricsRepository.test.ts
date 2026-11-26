import { describe, expect, it } from 'vitest';

import { PostgresRealtimeBrowserMetricsRepository } from './postgresRealtimeBrowserMetricsRepository.js';

describe('PostgreSQL realtime browser metrics repository', () => {
  it('aggregates 5-minute rows into the requested interval with bound filters and histogram buckets', async () => {
    const calls: Array<{ sql: string; parameters?: readonly unknown[] }> = [];
    const repository = new PostgresRealtimeBrowserMetricsRepository({
      query: async <T>(sql: string, parameters?: readonly unknown[]) => {
        calls.push({ sql, parameters });
        return { rows: (sql.includes('COUNT(*)') ? [{ count: '3' }] : []) as T[] };
      }
    });

    const result = await repository.read({
      from: new Date('2026-11-25T12:00:00.000Z'),
      to: new Date('2026-11-26T12:00:00.000Z'),
      interval: '15 minutes',
      portal: 'all',
      release: 'a'.repeat(40),
      roleBucket: 'teacher'
    });

    const metricQuery = calls.find(({ sql }) => sql.includes('FROM realtime_browser_metric_buckets'));
    const issueQuery = calls.find(({ sql }) => sql.includes('FROM error_issues'));
    expect(metricQuery?.sql).toContain('date_bin($3::interval');
    expect(metricQuery?.sql).toContain('SUM(fallback_413) AS fallback_413');
    expect(metricQuery?.sql).toContain('SUM(subscription_posts_5xx) AS subscription_posts_5xx');
    expect(metricQuery?.sql).toContain('SUM(http_503) AS http_503');
    expect(metricQuery?.sql).toContain('SUM(other_realtime_http_5xx) AS other_realtime_http_5xx');
    expect(metricQuery?.sql).toContain('MAX(event_touch_to_query_settled_ms_max_ms)');
    expect(metricQuery?.sql).toContain('SUM(event_touch_to_query_settled_ms_buckets[12])');
    expect(metricQuery?.sql).toContain('GROUP BY 1, 2, 3, 4, 5, 6, 7');
    expect(metricQuery?.parameters).toEqual([
      new Date('2026-11-25T12:00:00.000Z'),
      new Date('2026-11-26T12:00:00.000Z'),
      '15 minutes',
      'all',
      'a'.repeat(40),
      'teacher'
    ]);
    expect(issueQuery?.sql).toContain("source = 'browser'");
    expect(issueQuery?.sql).toContain("left(error_code, 9) = 'REALTIME_'");
    expect(result.realtimeIssueCount).toBe(3);
    expect(result.buckets).toEqual([]);
  });
});
