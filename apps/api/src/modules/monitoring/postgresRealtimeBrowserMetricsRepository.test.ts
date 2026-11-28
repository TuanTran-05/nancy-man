import { describe, expect, it } from 'vitest';

import {
  realtimeMetricCounterFields,
  realtimeMetricHistogramFields
} from '../ingest/realtimeMetricsSqlFields.js';
import { PostgresRealtimeBrowserMetricsRepository } from './postgresRealtimeBrowserMetricsRepository.js';

function buildQueryRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const row: Record<string, unknown> = {
    bucket_start: new Date('2026-11-26T11:45:00.000Z'),
    raw_first_bucket_start: new Date('2026-11-26T11:45:00.000Z'),
    raw_last_bucket_start: new Date('2026-11-26T11:55:00.000Z'),
    portal: 'staff',
    release_sha: 'a'.repeat(40),
    config_digest: '',
    role_bucket: 'teacher',
    v2_bundle_enabled: true,
    authenticated_context: true,
    sample_reports: '3'
  };
  for (const { column } of realtimeMetricCounterFields) {
    row[column] = '0';
  }
  for (const { column } of realtimeMetricHistogramFields) {
    row[`${column}_count`] = '0';
    row[`${column}_sum_ms`] = '0';
    row[`${column}_max_ms`] = '0';
    for (let index = 1; index <= 12; index += 1) {
      row[`${column}_bucket_${index}`] = '0';
    }
  }
  return { ...row, ...overrides };
}

describe('PostgreSQL realtime browser metrics repository', () => {
  it('aggregates 5-minute rows into the requested interval with bound filters, raw bounds, and histogram buckets', async () => {
    const calls: Array<{ sql: string; parameters?: readonly unknown[] }> = [];
    const repository = new PostgresRealtimeBrowserMetricsRepository({
      query: async <T>(sql: string, parameters?: readonly unknown[]) => {
        calls.push({ sql, parameters });
        if (sql.includes('COUNT(*)')) {
          return { rows: [{ count: '3' }] as T[] };
        }
        if (sql.includes('SELECT DISTINCT')) {
          return {
            rows: [
              { bucket_start: new Date('2026-11-26T11:45:00.000Z'), authenticated_context: true },
              { bucket_start: new Date('2026-11-26T11:50:00.000Z'), authenticated_context: true }
            ] as T[]
          };
        }
        return { rows: [buildQueryRow()] as T[] };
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

    const metricQuery = calls.find(({ sql }) => sql.includes('date_bin($3::interval'));
    const coverageQuery = calls.find(({ sql }) => sql.includes('SELECT DISTINCT'));
    const issueQuery = calls.find(({ sql }) => sql.includes('FROM error_issues'));
    expect(metricQuery?.sql).toContain('date_bin($3::interval');
    expect(metricQuery?.sql).toContain('MIN(bucket_start) AS raw_first_bucket_start');
    expect(metricQuery?.sql).toContain('MAX(bucket_start) AS raw_last_bucket_start');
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
    expect(coverageQuery?.sql).toContain("bucket_start > ($1::timestamptz - interval '5 minutes')");
    expect(coverageQuery?.sql).toContain('AND bucket_start < $2');
    expect(coverageQuery?.sql).toContain('AND sample_reports > 0');
    expect(coverageQuery?.parameters).toEqual([
      new Date('2026-11-25T12:00:00.000Z'),
      new Date('2026-11-26T12:00:00.000Z'),
      'all',
      'a'.repeat(40),
      'teacher'
    ]);
    expect(issueQuery?.sql).toContain("source = 'browser'");
    expect(issueQuery?.sql).toContain("left(error_code, 9) = 'REALTIME_'");
    expect(result.realtimeIssueCount).toBe(3);
    expect(result.coverageBuckets).toEqual([
      { bucketStart: '2026-11-26T11:45:00.000Z', authenticatedContext: true },
      { bucketStart: '2026-11-26T11:50:00.000Z', authenticatedContext: true }
    ]);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      bucketStart: '2026-11-26T11:45:00.000Z',
      rawFirstBucketStart: '2026-11-26T11:45:00.000Z',
      rawLastBucketStart: '2026-11-26T11:55:00.000Z',
      sampleReports: 3
    });
  });
});
