import { z } from 'zod';

import { realtimeMetricCounterFields, realtimeMetricHistogramFields } from '../ingest/realtimeMetricsSqlFields.js';
import type { RealtimeMetricsRoleBucket } from '../ingest/realtimeMetricsSummary.js';
import type {
  RealtimeBrowserMetricsBucket,
  RealtimeBrowserMetricsCoverageBucket,
  RealtimeBrowserMetricsRepositoryInput,
  RealtimeBrowserMetricsRepositoryResult,
  RealtimeMetricCounters,
  RealtimeMetricHistograms
} from './realtimeBrowserMetricsTypes.js';

export type { RealtimeBrowserMetricsBucket } from './realtimeBrowserMetricsTypes.js';

const rawBucketDurationMs = 5 * 60 * 1_000;
const readinessMinCoverageMs = 24 * 60 * 60 * 1_000;

const rangeMilliseconds = {
  '1h': 60 * 60 * 1_000,
  '6h': 6 * 60 * 60 * 1_000,
  '24h': 24 * 60 * 60 * 1_000,
  '7d': 7 * 24 * 60 * 60 * 1_000,
  '30d': 30 * 24 * 60 * 60 * 1_000
} as const;

const defaultGranularityByRange = {
  '1h': '5m',
  '6h': '5m',
  '24h': '15m',
  '7d': '1h',
  '30d': '1h'
} as const;

const intervalByGranularity = {
  '5m': '5 minutes',
  '15m': '15 minutes',
  '1h': '1 hour'
} as const;

const roles = [
  'admin',
  'teacher',
  'accounting',
  'office',
  'parent',
  'student',
  'anonymous',
  'other'
] as const satisfies readonly RealtimeMetricsRoleBucket[];

export const realtimeBrowserMetricsQuerySchema = z
  .object({
    range: z.enum(['1h', '6h', '24h', '7d', '30d']).default('24h'),
    portal: z.enum(['all', 'staff', 'esp']).default('staff'),
    release: z.string().regex(/^[a-f0-9]{40}$/u).optional(),
    roleBucket: z.enum(['all', ...roles]).default('all'),
    authenticatedOnly: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
    granularity: z.enum(['5m', '15m', '1h']).optional()
  })
  .strict()
  .transform((value) => ({
    ...value,
    granularity: value.granularity ?? defaultGranularityByRange[value.range]
  }));

export type RealtimeBrowserMetricsFilters = z.infer<typeof realtimeBrowserMetricsQuerySchema>;

export type RealtimeBrowserMetricsRepository = {
  read: (
    input: RealtimeBrowserMetricsRepositoryInput
  ) => Promise<RealtimeBrowserMetricsRepositoryResult>;
};

export type RealtimeMetricPercentiles = Record<
  (typeof realtimeMetricHistogramFields)[number]['key'],
  { p50Ms: number | null; p95Ms: number | null }
>;

export type RealtimeMetricAggregate = {
  sampleReports: number;
  counters: RealtimeMetricCounters;
  histograms: RealtimeMetricHistograms;
  percentiles: RealtimeMetricPercentiles;
};

export type RealtimeBrowserMetricsResponse = {
  filters: RealtimeBrowserMetricsFilters;
  from: string;
  to: string;
  authenticatedReports: number;
  unauthenticatedReports: number;
  realtimeIssueCount: number;
  coverage: {
    firstBucketStart: string | null;
    lastBucketStart: string | null;
    observedDurationMs: number;
  };
  totals: RealtimeMetricAggregate;
  readiness: {
    title: 'Browser Telemetry Readiness (Một phần Gate Promote — §11)';
    notice: 'Browser checks PASS ≠ đủ điều kiện promote `v2-primary`';
    browserChecksPass: boolean;
    browserFreshnessP95Ms: number | null;
    subscriptionPosts413429Rate: number;
    otherRealtimeHttp429Rate: number;
    browserHttp5xx: number;
    realtimeIssueCount: number;
  };
  series: Array<RealtimeMetricAggregate & { bucketStart: string }>;
  breakdown: Array<RealtimeMetricAggregate & { releaseSha: string; roleBucket: RealtimeMetricsRoleBucket }>;
};

const latencyBucketUpperBounds = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_000, 5_000, 10_000] as const;

export function interpolateRealtimeHistogramPercentile(
  histogram: { count: number; maxMs: number; buckets: readonly number[] },
  percentile: number
): number | null {
  if (
    !Number.isFinite(percentile) ||
    percentile < 0 ||
    percentile > 1 ||
    histogram.buckets.length !== 12
  ) {
    return null;
  }
  const total = histogram.buckets.reduce((sum, value) => sum + value, 0);
  if (total === 0) return null;

  const targetRank = percentile * total;
  let cumulative = 0;
  for (const [index, count] of histogram.buckets.entries()) {
    if (!Number.isSafeInteger(count) || count < 0) return null;
    if (count === 0) continue;
    const lowerBound = index === 0 ? 0 : latencyBucketUpperBounds[index - 1]!;
    const upperBound =
      index < latencyBucketUpperBounds.length
        ? latencyBucketUpperBounds[index]!
        : Math.max(latencyBucketUpperBounds.at(-1)!, histogram.maxMs);
    const position = Math.max(0, Math.min(1, (targetRank - cumulative) / count));
    if (targetRank <= cumulative + count || index === histogram.buckets.length - 1) {
      return lowerBound + (upperBound - lowerBound) * position;
    }
    cumulative += count;
  }
  return null;
}

function getCounterValue(counters: RealtimeMetricCounters, path: readonly string[]): number {
  let current: unknown = counters;
  for (const part of path) {
    if (typeof current !== 'object' || current === null) return 0;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'number' && Number.isFinite(current) ? current : 0;
}

function setCounterValue(
  counters: Record<string, unknown>,
  path: readonly string[],
  value: number
): void {
  if (path.length === 1) {
    counters[path[0]!] = value;
    return;
  }
  const group = (counters[path[0]!] ??= {}) as Record<string, unknown>;
  group[path[1]!] = value;
}

function emptyCounters(): RealtimeMetricCounters {
  const counters: Record<string, unknown> = {};
  for (const { path } of realtimeMetricCounterFields) setCounterValue(counters, path, 0);
  return counters as RealtimeMetricCounters;
}

function emptyHistograms(): RealtimeMetricHistograms {
  const histograms: Record<string, unknown> = {};
  for (const { key } of realtimeMetricHistogramFields) {
    histograms[key] = { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) };
  }
  return histograms as RealtimeMetricHistograms;
}

function addBucket(
  aggregate: Omit<RealtimeMetricAggregate, 'percentiles'>,
  bucket: RealtimeBrowserMetricsBucket
): void {
  aggregate.sampleReports += bucket.sampleReports;
  const targetCounters = aggregate.counters as unknown as Record<string, unknown>;
  for (const { path } of realtimeMetricCounterFields) {
    setCounterValue(
      targetCounters,
      path,
      getCounterValue(aggregate.counters, path) + getCounterValue(bucket.counters, path)
    );
  }
  const targetHistograms = aggregate.histograms as unknown as Record<
    string,
    { count: number; sumMs: number; maxMs: number; buckets: number[] }
  >;
  for (const { key } of realtimeMetricHistogramFields) {
    const target = targetHistograms[key]!;
    const source = bucket.histograms[key];
    target.count += source.count;
    target.sumMs += source.sumMs;
    target.maxMs = Math.max(target.maxMs, source.maxMs);
    for (let index = 0; index < 12; index += 1) {
      target.buckets[index] = (target.buckets[index] ?? 0) + (source.buckets[index] ?? 0);
    }
  }
}

function emptyAggregate(): Omit<RealtimeMetricAggregate, 'percentiles'> {
  return { sampleReports: 0, counters: emptyCounters(), histograms: emptyHistograms() };
}

function aggregateBuckets(buckets: readonly RealtimeBrowserMetricsBucket[]): Omit<RealtimeMetricAggregate, 'percentiles'> {
  const aggregate = emptyAggregate();
  for (const bucket of buckets) addBucket(aggregate, bucket);
  return aggregate;
}

function withPercentiles(
  aggregate: Omit<RealtimeMetricAggregate, 'percentiles'>
): RealtimeMetricAggregate {
  const percentiles = Object.fromEntries(
    realtimeMetricHistogramFields.map(({ key }) => {
      const histogram = aggregate.histograms[key];
      return [
        key,
        {
          p50Ms: interpolateRealtimeHistogramPercentile(histogram, 0.5),
          p95Ms: interpolateRealtimeHistogramPercentile(histogram, 0.95)
        }
      ];
    })
  ) as RealtimeMetricPercentiles;
  return { ...aggregate, percentiles };
}

function rateValues(counters: RealtimeMetricCounters) {
  const value = (path: readonly string[]) => getCounterValue(counters, path);
  const totalSubscriptionResponses = [
    'subscriptionPostsOk',
    'subscriptionPostsSuperseded',
    'subscriptionPosts409',
    'subscriptionPosts413',
    'subscriptionPosts429',
    'subscriptionPostsOther4xx',
    'subscriptionPosts5xx'
  ].reduce((sum, key) => sum + value([key]), 0);
  const subscriptionPosts413429Rate =
    (value(['subscriptionPosts413']) + value(['subscriptionPosts429'])) /
    Math.max(1, totalSubscriptionResponses);
  const otherRealtimeHttp429Rate =
    value(['http429']) / Math.max(1, value(['otherRealtimeHttpRequests']));
  const browserHttp5xx =
    value(['subscriptionPosts5xx']) +
    value(['http503']) +
    value(['otherRealtimeHttp5xx']);
  return { subscriptionPosts413429Rate, otherRealtimeHttp429Rate, browserHttp5xx };
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}

type CoverageInterval = {
  startMs: number;
  endMs: number;
};

function clampCoverageInterval(
  startMs: number,
  endMs: number,
  fromMs: number,
  toMs: number
): CoverageInterval | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const clampedStartMs = Math.max(fromMs, startMs);
  const clampedEndMs = Math.min(toMs, endMs);
  return clampedEndMs > clampedStartMs ? { startMs: clampedStartMs, endMs: clampedEndMs } : null;
}

function collectCoverageIntervals(
  buckets: readonly RealtimeBrowserMetricsBucket[],
  coverageBuckets: readonly RealtimeBrowserMetricsCoverageBucket[] | undefined,
  authenticatedOnly: boolean,
  fromMs: number,
  toMs: number
): CoverageInterval[] {
  const intervals: CoverageInterval[] = [];
  if (coverageBuckets !== undefined) {
    for (const entry of coverageBuckets) {
      if (authenticatedOnly && !entry.authenticatedContext) continue;
      const startMs = Date.parse(entry.bucketStart);
      const interval = clampCoverageInterval(startMs, startMs + rawBucketDurationMs, fromMs, toMs);
      if (interval) intervals.push(interval);
    }
    return intervals;
  }
  // Fallback for synthetic unit mocks without explicit raw coverageBuckets: never bridge across bucket gaps.
  for (const bucket of buckets) {
    const rawFirstMs = Date.parse(bucket.rawFirstBucketStart ?? bucket.bucketStart);
    const rawLastMs = Date.parse(bucket.rawLastBucketStart ?? bucket.bucketStart);
    const interval = clampCoverageInterval(rawFirstMs, rawLastMs + rawBucketDurationMs, fromMs, toMs);
    if (interval) intervals.push(interval);
  }
  return intervals;
}

function longestContiguousDurationMs(intervals: CoverageInterval[]): number {
  if (intervals.length === 0) return 0;
  intervals.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
  let maxDurationMs = 0;
  let currentStartMs = intervals[0]!.startMs;
  let currentEndMs = intervals[0]!.endMs;

  for (let index = 1; index < intervals.length; index += 1) {
    const next = intervals[index]!;
    if (next.startMs <= currentEndMs) {
      if (next.endMs > currentEndMs) currentEndMs = next.endMs;
      continue;
    }
    maxDurationMs = Math.max(maxDurationMs, currentEndMs - currentStartMs);
    currentStartMs = next.startMs;
    currentEndMs = next.endMs;
  }
  return Math.max(maxDurationMs, currentEndMs - currentStartMs);
}

function computeCoverage(
  buckets: readonly RealtimeBrowserMetricsBucket[],
  coverageBuckets: readonly RealtimeBrowserMetricsCoverageBucket[] | undefined,
  authenticatedOnly: boolean,
  from: Date,
  to: Date
): RealtimeBrowserMetricsResponse['coverage'] {
  const fromMs = from.getTime();
  const toMs = to.getTime();
  let minBucketStartMs = Number.POSITIVE_INFINITY;
  let maxBucketStartMs = Number.NEGATIVE_INFINITY;

  for (const bucket of buckets) {
    const bucketStartMs = Date.parse(bucket.bucketStart);
    if (!Number.isFinite(bucketStartMs)) continue;
    if (bucketStartMs < minBucketStartMs) minBucketStartMs = bucketStartMs;
    if (bucketStartMs > maxBucketStartMs) maxBucketStartMs = bucketStartMs;
  }

  const firstBucketStart = Number.isFinite(minBucketStartMs)
    ? new Date(minBucketStartMs).toISOString()
    : null;
  const lastBucketStart = Number.isFinite(maxBucketStartMs)
    ? new Date(maxBucketStartMs).toISOString()
    : null;
  const intervals = collectCoverageIntervals(
    buckets,
    coverageBuckets,
    authenticatedOnly,
    fromMs,
    toMs
  );
  const observedDurationMs = longestContiguousDurationMs(intervals);

  return { firstBucketStart, lastBucketStart, observedDurationMs };
}

export function createRealtimeBrowserMetricsService(input: {
  repository: RealtimeBrowserMetricsRepository;
  now?: () => Date;
}): { read: (filters: RealtimeBrowserMetricsFilters) => Promise<RealtimeBrowserMetricsResponse> } {
  const now = input.now ?? (() => new Date());
  return {
    read: async (filters) => {
      const to = now();
      const from = new Date(to.getTime() - rangeMilliseconds[filters.range]);
      const repositoryInput: RealtimeBrowserMetricsRepositoryInput = {
        from,
        to,
        interval: intervalByGranularity[filters.granularity],
        portal: filters.portal,
        roleBucket: filters.roleBucket,
        ...(filters.release ? { release: filters.release } : {})
      };
      const result = await input.repository.read(repositoryInput);
      const authenticatedReports = result.buckets
        .filter((bucket) => bucket.authenticatedContext)
        .reduce((total, bucket) => total + bucket.sampleReports, 0);
      const unauthenticatedReports = result.buckets
        .filter((bucket) => !bucket.authenticatedContext)
        .reduce((total, bucket) => total + bucket.sampleReports, 0);
      const selectedBuckets = filters.authenticatedOnly
        ? result.buckets.filter((bucket) => bucket.authenticatedContext)
        : result.buckets;
      const totals = withPercentiles(aggregateBuckets(selectedBuckets));

      const series = [...groupBy(selectedBuckets, (bucket) => bucket.bucketStart).entries()]
        .map(([bucketStart, buckets]) => ({
          bucketStart,
          ...withPercentiles(aggregateBuckets(buckets))
        }))
        .sort((left, right) => left.bucketStart.localeCompare(right.bucketStart));
      const breakdown = [...
        groupBy(selectedBuckets, (bucket) => `${bucket.releaseSha}\u0000${bucket.roleBucket}`).entries()
      ]
        .map(([key, buckets]) => {
          const [releaseSha, roleBucket] = key.split('\u0000');
          return {
            releaseSha: releaseSha ?? '',
            roleBucket: (roleBucket ?? 'other') as RealtimeMetricsRoleBucket,
            ...withPercentiles(aggregateBuckets(buckets))
          };
        })
        .sort((left, right) =>
          left.releaseSha.localeCompare(right.releaseSha) || left.roleBucket.localeCompare(right.roleBucket)
        );

      const coverage = computeCoverage(
        selectedBuckets,
        result.coverageBuckets,
        filters.authenticatedOnly,
        from,
        to
      );
      const rates = rateValues(totals.counters);
      const browserFreshnessP95Ms = totals.percentiles.eventTouchToQuerySettledMs.p95Ms;
      const browserChecksPass =
        browserFreshnessP95Ms !== null &&
        browserFreshnessP95Ms <= 1_000 &&
        rates.subscriptionPosts413429Rate < 0.001 &&
        rates.otherRealtimeHttp429Rate < 0.001 &&
        rates.browserHttp5xx === 0 &&
        coverage.observedDurationMs >= readinessMinCoverageMs;

      return {
        filters,
        from: from.toISOString(),
        to: to.toISOString(),
        authenticatedReports,
        unauthenticatedReports,
        realtimeIssueCount: result.realtimeIssueCount,
        coverage,
        totals,
        readiness: {
          title: 'Browser Telemetry Readiness (Một phần Gate Promote — §11)',
          notice: 'Browser checks PASS ≠ đủ điều kiện promote `v2-primary`',
          browserChecksPass,
          browserFreshnessP95Ms,
          ...rates,
          realtimeIssueCount: result.realtimeIssueCount
        },
        series,
        breakdown
      };
    }
  };
}
