import { realtimeMetricCounterFields, realtimeMetricHistogramFields } from '../ingest/realtimeMetricsSqlFields.js';
import type {
  RealtimeBrowserMetricsBucket,
  RealtimeBrowserMetricsCoverageBucket,
  RealtimeBrowserMetricsRepositoryInput,
  RealtimeBrowserMetricsRepositoryResult,
  RealtimeMetricCounters,
  RealtimeMetricHistograms
} from './realtimeBrowserMetricsTypes.js';

type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

type MetricQueryRow = Record<string, unknown> & {
  bucket_start: Date | string;
  raw_first_bucket_start?: Date | string | null;
  raw_last_bucket_start?: Date | string | null;
  portal: 'staff' | 'esp';
  release_sha: string;
  config_digest: string;
  role_bucket: RealtimeBrowserMetricsBucket['roleBucket'];
  v2_bundle_enabled: boolean;
  authenticated_context: boolean;
  sample_reports: string | number;
};

type CoverageQueryRow = {
  bucket_start: Date | string;
  authenticated_context: boolean;
};

function integer(value: unknown, field: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid realtime browser metric aggregate: ${field}`);
  }
  return parsed;
}

function readCounters(row: MetricQueryRow): RealtimeMetricCounters {
  const counters: Record<string, unknown> = {};
  for (const { column, path } of realtimeMetricCounterFields) {
    const value = integer(row[column], column);
    if (path.length === 1) {
      counters[path[0]!] = value;
      continue;
    }
    const groupName = path[0]!;
    const group = (counters[groupName] ??= {}) as Record<string, unknown>;
    group[path[1]!] = value;
  }
  return counters as RealtimeMetricCounters;
}

function readHistograms(row: MetricQueryRow): RealtimeMetricHistograms {
  const histograms: Record<string, unknown> = {};
  for (const { column, key } of realtimeMetricHistogramFields) {
    histograms[key] = {
      count: integer(row[`${column}_count`], `${column}_count`),
      sumMs: integer(row[`${column}_sum_ms`], `${column}_sum_ms`),
      maxMs: integer(row[`${column}_max_ms`], `${column}_max_ms`),
      buckets: Array.from({ length: 12 }, (_, index) =>
        integer(row[`${column}_bucket_${index + 1}`], `${column}_bucket_${index + 1}`)
      )
    };
  }
  return histograms as RealtimeMetricHistograms;
}

function parseTimestamp(value: Date | string, errorMessage: string): Date {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(errorMessage);
  }
  return parsed;
}

function parseOptionalTimestamp(value: Date | string | null | undefined, fallback: Date): Date {
  if (value === undefined || value === null) return fallback;
  return parseTimestamp(value, 'Invalid realtime browser metrics raw bucket timestamp');
}

function mapMetricRow(row: MetricQueryRow): RealtimeBrowserMetricsBucket {
  const bucketStart = parseTimestamp(
    row.bucket_start,
    'Invalid realtime browser metrics bucket timestamp'
  );
  const rawFirstBucketStart = parseOptionalTimestamp(row.raw_first_bucket_start, bucketStart);
  const rawLastBucketStart = parseOptionalTimestamp(row.raw_last_bucket_start, bucketStart);
  return {
    bucketStart: bucketStart.toISOString(),
    rawFirstBucketStart: rawFirstBucketStart.toISOString(),
    rawLastBucketStart: rawLastBucketStart.toISOString(),
    portal: row.portal,
    releaseSha: row.release_sha.trimEnd(),
    configDigest: row.config_digest,
    roleBucket: row.role_bucket,
    v2BundleEnabled: row.v2_bundle_enabled,
    authenticatedContext: row.authenticated_context,
    sampleReports: integer(row.sample_reports, 'sample_reports'),
    counters: readCounters(row),
    histograms: readHistograms(row)
  };
}

function mapCoverageBucketRow(row: CoverageQueryRow): RealtimeBrowserMetricsCoverageBucket {
  const bucketStart = parseTimestamp(
    row.bucket_start,
    'Invalid realtime browser metrics coverage bucket timestamp'
  );
  return {
    bucketStart: bucketStart.toISOString(),
    authenticatedContext: Boolean(row.authenticated_context)
  };
}

function metricsSelectColumns(): string[] {
  const counters = realtimeMetricCounterFields.map(({ column }) => `SUM(${column}) AS ${column}`);
  const histograms = realtimeMetricHistogramFields.flatMap(({ column }) => [
    `SUM(${column}_count) AS ${column}_count`,
    `SUM(${column}_sum_ms) AS ${column}_sum_ms`,
    `MAX(${column}_max_ms) AS ${column}_max_ms`,
    ...Array.from(
      { length: 12 },
      (_, index) => `SUM(${column}_buckets[${index + 1}]) AS ${column}_bucket_${index + 1}`
    )
  ]);
  return [...counters, ...histograms];
}

export class PostgresRealtimeBrowserMetricsRepository {
  constructor(private readonly database: QueryDatabase) {}

  async read(
    input: RealtimeBrowserMetricsRepositoryInput
  ): Promise<RealtimeBrowserMetricsRepositoryResult> {
    const metricSql = `
      SELECT
        date_bin($3::interval, bucket_start, TIMESTAMPTZ '2000-01-01 00:00:00+00') AS bucket_start,
        portal,
        release_sha,
        config_digest,
        role_bucket,
        v2_bundle_enabled,
        authenticated_context,
        MIN(bucket_start) AS raw_first_bucket_start,
        MAX(bucket_start) AS raw_last_bucket_start,
        SUM(sample_reports) AS sample_reports,
        ${metricsSelectColumns().join(',\n        ')}
      FROM realtime_browser_metric_buckets
      WHERE bucket_start >= $1
        AND bucket_start < $2
        AND ($4::text = 'all' OR portal = $4)
        AND ($5::text IS NULL OR release_sha = $5::char(40))
        AND ($6::text = 'all' OR role_bucket = $6)
      GROUP BY 1, 2, 3, 4, 5, 6, 7
      ORDER BY 1, 2, 3, 4, 5, 6, 7
    `;
    const coverageSql = `
      SELECT DISTINCT
        bucket_start,
        authenticated_context
      FROM realtime_browser_metric_buckets
      WHERE bucket_start > ($1::timestamptz - interval '5 minutes')
        AND bucket_start < $2
        AND sample_reports > 0
        AND ($3::text = 'all' OR portal = $3)
        AND ($4::text IS NULL OR release_sha = $4::char(40))
        AND ($5::text = 'all' OR role_bucket = $5)
      ORDER BY bucket_start, authenticated_context
    `;
    const issueSql = `
      SELECT COUNT(*) AS count
      FROM error_issues
      WHERE source = 'browser'
        AND left(error_code, 9) = 'REALTIME_'
        AND last_seen_at >= $1
        AND last_seen_at < $2
    `;
    const filterParameters = [
      input.from,
      input.to,
      input.portal,
      input.release ?? null,
      input.roleBucket
    ];
    const parameters = [
      input.from,
      input.to,
      input.interval,
      input.portal,
      input.release ?? null,
      input.roleBucket
    ];
    const [metrics, coverage, issues] = await Promise.all([
      this.database.query<MetricQueryRow>(metricSql, parameters),
      this.database.query<CoverageQueryRow>(coverageSql, filterParameters),
      this.database.query<{ count: string | number }>(issueSql, [input.from, input.to])
    ]);
    return {
      buckets: metrics.rows.map(mapMetricRow),
      coverageBuckets: coverage.rows.map(mapCoverageBucketRow),
      realtimeIssueCount: integer(issues.rows[0]?.count ?? 0, 'realtime_issue_count')
    };
  }
}
