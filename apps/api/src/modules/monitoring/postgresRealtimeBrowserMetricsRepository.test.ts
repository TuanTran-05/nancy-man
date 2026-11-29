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
        if (sql.includes('FROM error_issues')) {
          return { rows: [{ count: '3' }] as T[] };
        }
        return {
          rows: [
            { row_type: 'metric', row_data: buildQueryRow() },
            {
              row_type: 'coverage',
              row_data: {
                bucket_start: new Date('2026-11-26T11:45:00.000Z'),
                authenticated_context: true
              }
            },
            {
              row_type: 'coverage',
              row_data: {
                bucket_start: new Date('2026-11-26T11:50:00.000Z'),
                authenticated_context: true
              }
            }
          ] as T[]
        };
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

    const snapshotQuery = calls.find(({ sql }) => sql.includes('WITH metrics AS'));
    const issueQuery = calls.find(({ sql }) => sql.includes('FROM error_issues'));
    expect(snapshotQuery?.sql).toContain('date_bin($3::interval');
    expect(snapshotQuery?.sql).toContain('MIN(bucket_start) AS raw_first_bucket_start');
    expect(snapshotQuery?.sql).toContain('MAX(bucket_start) AS raw_last_bucket_start');
    expect(snapshotQuery?.sql).toContain('SUM(fallback_413)::text AS fallback_413');
    expect(snapshotQuery?.sql).toContain('SUM(subscription_posts_5xx)::text AS subscription_posts_5xx');
    expect(snapshotQuery?.sql).toContain('SUM(http_503)::text AS http_503');
    expect(snapshotQuery?.sql).toContain('SUM(other_realtime_http_5xx)::text AS other_realtime_http_5xx');
    expect(snapshotQuery?.sql).toContain('MAX(event_touch_to_query_settled_ms_max_ms)::text');
    expect(snapshotQuery?.sql).toContain('SUM(event_touch_to_query_settled_ms_buckets[12])::text');
    expect(snapshotQuery?.sql).toContain('GROUP BY 1, 2, 3, 4, 5, 6, 7');
    expect(snapshotQuery?.sql).toContain("bucket_start > ($1::timestamptz - interval '5 minutes')");
    expect(snapshotQuery?.sql).toContain('AND sample_reports > 0');
    expect(snapshotQuery?.sql).toContain("'metric'::text AS row_type");
    expect(snapshotQuery?.sql).toContain("'coverage'::text AS row_type");
    expect(snapshotQuery?.parameters).toEqual([
      new Date('2026-11-25T12:00:00.000Z'),
      new Date('2026-11-26T12:00:00.000Z'),
      '15 minutes',
      'all',
      'a'.repeat(40),
      'teacher'
    ]);
    expect(calls.filter(({ sql }) => sql.includes('FROM realtime_browser_metric_buckets'))).toHaveLength(1);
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
