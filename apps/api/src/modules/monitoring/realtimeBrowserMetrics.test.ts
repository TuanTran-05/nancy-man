import { describe, expect, it, vi } from 'vitest';

import { createRealtimeMetricsSummary } from '../ingest/realtimeMetricsSummary.testSupport.js';
import {
  createRealtimeBrowserMetricsService,
  interpolateRealtimeHistogramPercentile,
  realtimeBrowserMetricsQuerySchema,
  type RealtimeBrowserMetricsBucket
} from './realtimeBrowserMetrics.js';

function bucket(input: {
  bucketStart: string;
  authenticatedContext?: boolean;
  roleBucket?: 'admin' | 'teacher' | 'accounting' | 'office' | 'parent' | 'student' | 'anonymous' | 'other';
  releaseSha?: string;
  counters?: Partial<ReturnType<typeof createRealtimeMetricsSummary>['summary']['counters']>;
  eventTouchToQuerySettledMs?: {
    count: number;
    sumMs: number;
    maxMs: number;
    buckets: number[];
  };
}): RealtimeBrowserMetricsBucket {
  const summary = createRealtimeMetricsSummary(input.bucketStart);
  summary.context.release = input.releaseSha ?? summary.context.release;
  if (input.counters) Object.assign(summary.summary.counters, input.counters);
  if (input.eventTouchToQuerySettledMs) {
    summary.summary.histograms.eventTouchToQuerySettledMs = input.eventTouchToQuerySettledMs as never;
  }
  return {
    bucketStart: input.bucketStart,
    portal: 'staff',
    releaseSha: summary.context.release,
    configDigest: '',
    roleBucket: input.roleBucket ?? 'admin',
    v2BundleEnabled: true,
    authenticatedContext: input.authenticatedContext ?? true,
    sampleReports: 1,
    counters: summary.summary.counters,
    histograms: summary.summary.histograms
  };
}

describe('realtime browser metrics calculations', () => {
  it('interpolates percentile ranks within the matching finite and overflow buckets', () => {
    expect(
      interpolateRealtimeHistogramPercentile(
        { count: 4, sumMs: 30, maxMs: 10, buckets: [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
        0.75
      )
    ).toBe(7.5);
    expect(
      interpolateRealtimeHistogramPercentile(
        { count: 4, sumMs: 44_000, maxMs: 12_000, buckets: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4] },
        0.95
      )
    ).toBe(11_900);
    expect(
      interpolateRealtimeHistogramPercentile(
        { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) },
        0.95
      )
    ).toBeNull();
  });

  it('defaults query filters by range and rejects unknown filters', () => {
    expect(realtimeBrowserMetricsQuerySchema.parse({})).toEqual({
      range: '24h',
      portal: 'staff',
      roleBucket: 'all',
      authenticatedOnly: true,
      granularity: '15m'
    });
    expect(realtimeBrowserMetricsQuerySchema.parse({ range: '30d' }).granularity).toBe('1h');
    expect(realtimeBrowserMetricsQuerySchema.parse({ range: '1h' }).granularity).toBe('5m');
    expect(realtimeBrowserMetricsQuerySchema.safeParse({ unexpected: 'value' }).success).toBe(false);
  });

  it('counts disjoint fetch 500/502/504, fetch 503 once, and subscription POST 5xx', async () => {
    const authenticated = bucket({
      bucketStart: '2026-11-26T11:55:00.000Z',
      counters: {
        subscriptionPostsOk: 2,
        subscriptionPostsSuperseded: 1,
        subscriptionPosts409: 1,
        subscriptionPosts413: 1,
        subscriptionPosts429: 1,
        subscriptionPostsOther4xx: 1,
        subscriptionPosts5xx: 2,
        subscriptionPostsAborted: 9,
        subscriptionPostsNetworkError: 7,
        fallback413: 99,
        otherRealtimeHttpRequests: 50,
        http429: 1,
        http503: 1,
        otherRealtimeHttp5xx: 3
      },
      eventTouchToQuerySettledMs: {
        count: 4,
        sumMs: 30,
        maxMs: 10,
        buckets: [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      }
    });
    const unauthenticated = bucket({
      bucketStart: '2026-11-26T11:40:00.000Z',
      authenticatedContext: false,
      roleBucket: 'anonymous'
    });
    const repository = { read: vi.fn(async () => ({ buckets: [authenticated, unauthenticated], realtimeIssueCount: 4 })) };
    const service = createRealtimeBrowserMetricsService({
      repository,
      now: () => new Date('2026-11-26T12:00:00.000Z')
    });

    const result = await service.read({
      range: '24h',
      portal: 'staff',
      roleBucket: 'all',
      authenticatedOnly: true,
      granularity: '15m'
    });

    expect(result.authenticatedReports).toBe(1);
    expect(result.unauthenticatedReports).toBe(1);
    expect(result.totals.sampleReports).toBe(1);
    expect(result.totals.counters.fallback413).toBe(99);
    expect(result.totals.counters.subscriptionPosts5xx).toBe(2);
    expect(result.totals.counters.http503).toBe(1);
    expect(result.totals.counters.otherRealtimeHttp5xx).toBe(3);
    expect(result.readiness.subscriptionPosts413429Rate).toBe(2 / 9);
    expect(result.readiness.otherRealtimeHttp429Rate).toBe(1 / 50);
    expect(result.readiness.browserHttp5xx).toBe(6);
    expect(result.readiness.browserFreshnessP95Ms).toBe(9.5);
    expect(result.realtimeIssueCount).toBe(4);
    expect(repository.read).toHaveBeenCalledWith(
      expect.objectContaining({
        from: new Date('2026-11-25T12:00:00.000Z'),
        to: new Date('2026-11-26T12:00:00.000Z'),
        interval: '15 minutes',
        portal: 'staff',
        roleBucket: 'all'
      })
    );
  });

  it('includes other realtime fetch 5xx errors in the browser readiness gate', async () => {
    const row = bucket({
      bucketStart: '2026-11-26T11:55:00.000Z',
      counters: { otherRealtimeHttp5xx: 1 }
    });
    const service = createRealtimeBrowserMetricsService({
      repository: { read: async () => ({ buckets: [row], realtimeIssueCount: 0 }) },
      now: () => new Date('2026-11-26T12:00:00.000Z')
    });
    const result = await service.read({
      range: '24h',
      portal: 'staff',
      roleBucket: 'all',
      authenticatedOnly: true,
      granularity: '15m'
    });
    expect(result.readiness.browserHttp5xx).toBe(1);
    expect(result.readiness.browserChecksPass).toBe(false);
  });
});
