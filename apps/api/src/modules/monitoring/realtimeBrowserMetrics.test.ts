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
  rawFirstBucketStart?: string;
  rawLastBucketStart?: string;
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
  const summary = createRealtimeMetricsSummary(input.rawFirstBucketStart ?? input.bucketStart);
  summary.context.release = input.releaseSha ?? summary.context.release;
  if (input.counters) Object.assign(summary.summary.counters, input.counters);
  if (input.eventTouchToQuerySettledMs) {
    summary.summary.histograms.eventTouchToQuerySettledMs = input.eventTouchToQuerySettledMs as never;
  }
  return {
    bucketStart: input.bucketStart,
    ...(input.rawFirstBucketStart ? { rawFirstBucketStart: input.rawFirstBucketStart } : {}),
    ...(input.rawLastBucketStart ? { rawLastBucketStart: input.rawLastBucketStart } : {}),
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

const passingLatency = {
  count: 4,
  sumMs: 30,
  maxMs: 10,
  buckets: [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
};

const granularityDurationMs = {
  '5m': 5 * 60 * 1_000,
  '15m': 15 * 60 * 1_000,
  '1h': 60 * 60 * 1_000
} as const;

function buildRawFiveMinuteStarts(fromIso: string, toIso: string): string[] {
  const fiveMinMs = 5 * 60 * 1_000;
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  const firstAlignedMs = Math.ceil(fromMs / fiveMinMs) * fiveMinMs;
  const starts: string[] = [];
  for (let ms = firstAlignedMs; ms < toMs; ms += fiveMinMs) {
    starts.push(new Date(ms).toISOString());
  }
  return starts;
}

function aggregateFiveMinuteBuckets(
  rawStarts: readonly string[],
  granularity: keyof typeof granularityDurationMs,
  options: { authenticatedContext?: boolean } = {}
): RealtimeBrowserMetricsBucket[] {
  const stepMs = granularityDurationMs[granularity];
  const groups = new Map<number, number[]>();
  for (const iso of rawStarts) {
    const ms = Date.parse(iso);
    const binMs = Math.floor(ms / stepMs) * stepMs;
    const list = groups.get(binMs) ?? [];
    list.push(ms);
    groups.set(binMs, list);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([binMs, rawTimes], index) => {
      rawTimes.sort((left, right) => left - right);
      return bucket({
        bucketStart: new Date(binMs).toISOString(),
        rawFirstBucketStart: new Date(rawTimes[0]!).toISOString(),
        rawLastBucketStart: new Date(rawTimes.at(-1)!).toISOString(),
        authenticatedContext: options.authenticatedContext ?? true,
        ...(index === 0 ? { eventTouchToQuerySettledMs: passingLatency } : {})
      });
    });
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

  it('marks a fully populated 24h window as 24h coverage and passing across 5m, 15m, and 1h granularities', async () => {
    const rawStarts = buildRawFiveMinuteStarts(
      '2026-11-25T12:00:00.000Z',
      '2026-11-26T12:00:00.000Z'
    );
    expect(rawStarts).toHaveLength(288);

    const expectedLastByGranularity = {
      '5m': '2026-11-26T11:55:00.000Z',
      '15m': '2026-11-26T11:45:00.000Z',
      '1h': '2026-11-26T11:00:00.000Z'
    } as const;

    for (const granularity of ['5m', '15m', '1h'] as const) {
      const buckets = aggregateFiveMinuteBuckets(rawStarts, granularity);
      const service = createRealtimeBrowserMetricsService({
        repository: { read: async () => ({ buckets, realtimeIssueCount: 0 }) },
        now: () => new Date('2026-11-26T12:00:00.000Z')
      });

      const result = await service.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity
      });

      expect(result.coverage).toEqual({
        firstBucketStart: '2026-11-25T12:00:00.000Z',
        lastBucketStart: expectedLastByGranularity[granularity],
        observedDurationMs: 24 * 60 * 60 * 1_000
      });
      expect(result.readiness.browserChecksPass).toBe(true);
    }

    // Also passes when the 24h window aligns to 5m (12:05) rather than 15m/1h
    const fiveMinAlignedRaw = buildRawFiveMinuteStarts(
      '2026-11-25T12:05:00.000Z',
      '2026-11-26T12:05:00.000Z'
    );
    for (const granularity of ['15m', '1h'] as const) {
      const buckets = aggregateFiveMinuteBuckets(fiveMinAlignedRaw, granularity);
      const service = createRealtimeBrowserMetricsService({
        repository: { read: async () => ({ buckets, realtimeIssueCount: 0 }) },
        now: () => new Date('2026-11-26T12:05:00.000Z')
      });
      const result = await service.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity
      });
      expect(result.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000);
      expect(result.readiness.browserChecksPass).toBe(true);
    }
  });

  it('does not overcount missing edge buckets or partial aggregated buckets', async () => {
    const fullRaw = buildRawFiveMinuteStarts(
      '2026-11-25T12:00:00.000Z',
      '2026-11-26T12:00:00.000Z'
    );

    // Missing last 5m bucket (11:55): last 15m/1h bin only covers through 11:55 -> 23h55m
    const missingTrailing = fullRaw.slice(0, -1);
    for (const granularity of ['5m', '15m', '1h'] as const) {
      const buckets = aggregateFiveMinuteBuckets(missingTrailing, granularity);
      const service = createRealtimeBrowserMetricsService({
        repository: { read: async () => ({ buckets, realtimeIssueCount: 0 }) },
        now: () => new Date('2026-11-26T12:00:00.000Z')
      });
      const result = await service.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity
      });
      expect(result.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000 - 5 * 60 * 1_000);
      expect(result.readiness.browserChecksPass).toBe(false);
    }

    // Missing first 10m (12:00, 12:05): date_bin('15m') still starts at 12:00, but raw starts at 12:10 -> 23h50m
    const missingLeading = fullRaw.slice(2);
    for (const granularity of ['15m', '1h'] as const) {
      const buckets = aggregateFiveMinuteBuckets(missingLeading, granularity);
      const service = createRealtimeBrowserMetricsService({
        repository: { read: async () => ({ buckets, realtimeIssueCount: 0 }) },
        now: () => new Date('2026-11-26T12:00:00.000Z')
      });
      const result = await service.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity
      });
      expect(result.coverage.firstBucketStart).toBe('2026-11-25T12:00:00.000Z');
      expect(result.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000 - 10 * 60 * 1_000);
      expect(result.readiness.browserChecksPass).toBe(false);
    }

    // Unauthenticated edge buckets must not inflate authenticatedOnly coverage
    const authBuckets = aggregateFiveMinuteBuckets(fullRaw.slice(1, -1), '15m', {
      authenticatedContext: true
    });
    const unauthBuckets = [
      bucket({
        bucketStart: '2026-11-25T12:00:00.000Z',
        rawFirstBucketStart: '2026-11-25T12:00:00.000Z',
        rawLastBucketStart: '2026-11-25T12:00:00.000Z',
        authenticatedContext: false,
        roleBucket: 'anonymous'
      }),
      bucket({
        bucketStart: '2026-11-26T11:45:00.000Z',
        rawFirstBucketStart: '2026-11-26T11:55:00.000Z',
        rawLastBucketStart: '2026-11-26T11:55:00.000Z',
        authenticatedContext: false,
        roleBucket: 'anonymous'
      })
    ];
    const authOnlyService = createRealtimeBrowserMetricsService({
      repository: { read: async () => ({ buckets: [...authBuckets, ...unauthBuckets], realtimeIssueCount: 0 }) },
      now: () => new Date('2026-11-26T12:00:00.000Z')
    });
    const authOnlyResult = await authOnlyService.read({
      range: '24h',
      portal: 'staff',
      roleBucket: 'all',
      authenticatedOnly: true,
      granularity: '15m'
    });
    expect(authOnlyResult.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000 - 10 * 60 * 1_000);
    expect(authOnlyResult.readiness.browserChecksPass).toBe(false);
  });

  it('clamps boundary-clipped buckets to query [from, to] across supported ranges and granularities', async () => {
    // Query window [25T 12:07, 26T 12:07): raw buckets inside [from, to) are 25T 12:10 .. 26T 12:05
    // 26T 12:05 is cut at to = 12:07, so observed coverage is 23h57m (< 24h)
    const clipped24hRaw = buildRawFiveMinuteStarts(
      '2026-11-25T12:07:00.000Z',
      '2026-11-26T12:07:00.000Z'
    );
    for (const granularity of ['5m', '15m', '1h'] as const) {
      const buckets = aggregateFiveMinuteBuckets(clipped24hRaw, granularity);
      const service = createRealtimeBrowserMetricsService({
        repository: { read: async () => ({ buckets, realtimeIssueCount: 0 }) },
        now: () => new Date('2026-11-26T12:07:00.000Z')
      });
      const result = await service.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity
      });
      expect(result.coverage.observedDurationMs).toBe(23 * 60 * 60 * 1_000 + 57 * 60 * 1_000);
      expect(result.readiness.browserChecksPass).toBe(false);
    }

    // Single raw 5m bucket at 12:00 clipped by to = 12:02 in 1h range at 15m/1h granularity -> 2m
    for (const granularity of ['5m', '15m', '1h'] as const) {
      const singleClipped = aggregateFiveMinuteBuckets(['2026-11-26T12:00:00.000Z'], granularity);
      const service = createRealtimeBrowserMetricsService({
        repository: { read: async () => ({ buckets: singleClipped, realtimeIssueCount: 0 }) },
        now: () => new Date('2026-11-26T12:02:00.000Z')
      });
      const result = await service.read({
        range: '1h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity
      });
      expect(result.coverage.observedDurationMs).toBe(2 * 60 * 1_000);
      expect(result.readiness.browserChecksPass).toBe(false);
    }

    // Full 1h range at 1h granularity gives 1h (not 0), fails 24h gate; 7d and 30d at 1h pass
    const full1hBuckets = aggregateFiveMinuteBuckets(
      buildRawFiveMinuteStarts('2026-11-26T11:00:00.000Z', '2026-11-26T12:00:00.000Z'),
      '1h'
    );
    const service1h = createRealtimeBrowserMetricsService({
      repository: { read: async () => ({ buckets: full1hBuckets, realtimeIssueCount: 0 }) },
      now: () => new Date('2026-11-26T12:00:00.000Z')
    });
    const res1h = await service1h.read({
      range: '1h',
      portal: 'staff',
      roleBucket: 'all',
      authenticatedOnly: true,
      granularity: '1h'
    });
    expect(res1h.coverage.observedDurationMs).toBe(60 * 60 * 1_000);
    expect(res1h.readiness.browserChecksPass).toBe(false);

    for (const [range, days] of [
      ['7d', 7],
      ['30d', 30]
    ] as const) {
      const fromIso = new Date(Date.parse('2026-11-26T12:00:00.000Z') - days * 86_400_000).toISOString();
      const rangeBuckets = [
        bucket({
          bucketStart: fromIso,
          rawFirstBucketStart: fromIso,
          rawLastBucketStart: fromIso,
          eventTouchToQuerySettledMs: passingLatency
        }),
        bucket({
          bucketStart: '2026-11-26T11:00:00.000Z',
          rawFirstBucketStart: '2026-11-26T11:00:00.000Z',
          rawLastBucketStart: '2026-11-26T11:55:00.000Z'
        })
      ];
      const rangeService = createRealtimeBrowserMetricsService({
        repository: { read: async () => ({ buckets: rangeBuckets, realtimeIssueCount: 0 }) },
        now: () => new Date('2026-11-26T12:00:00.000Z')
      });
      const rangeRes = await rangeService.read({
        range,
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '1h'
      });
      expect(rangeRes.coverage.observedDurationMs).toBe(days * 86_400_000);
      expect(rangeRes.readiness.browserChecksPass).toBe(true);
    }
  });
});
