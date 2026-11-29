import type { RealtimeMetricsSummaryEnvelopeV1 } from './realtimeMetricsSummary.js';

const scalarCounterNames = [
  'v2StreamOpens',
  'v2StreamCloses',
  'v2StreamReconnects',
  'v1StreamOpens',
  'v1StreamCloses',
  'ownerSwitchesToV2',
  'ownerSwitchesToV1',
  'ownerFlapCycles',
  'fallbackToPoll',
  'fallback413',
  'capabilityMissing',
  'recoveryProbeAttempts',
  'recoveryProbeSuccesses',
  'recoveryProbeFailures',
  'subscriptionPostsOk',
  'subscriptionPostsSuperseded',
  'subscriptionPosts409',
  'subscriptionPosts413',
  'subscriptionPosts429',
  'subscriptionPostsOther4xx',
  'subscriptionPosts5xx',
  'subscriptionPostsAborted',
  'subscriptionPostsNetworkError',
  'watchdogResends',
  'otherRealtimeHttpRequests',
  'http401',
  'http403',
  'http429',
  'http503',
  'otherRealtimeHttp5xx',
  'v2Snapshots',
  'v2SnapshotTopics',
  'v2SnapshotLegacy',
  'v1Snapshots',
  'topicChanges',
  'legacyFrames',
  'configFrames',
  'storeResets',
  'outOfOrder',
  'duplicates',
  'resyncs',
  'queryFamiliesInvalidated',
  'visibleRefetchesScheduled',
  'safetyReconciliations'
] as const;

function zeroes(keys: readonly string[]): Record<string, number> {
  return Object.fromEntries(keys.map((key) => [key, 0]));
}

export function createRealtimeMetricsSummary(
  bucketStart = '2026-08-23T08:00:00.000Z',
  options: {
    idempotencyKey?: string;
    portal?: RealtimeMetricsSummaryEnvelopeV1['context']['portal'];
    roleBucket?: RealtimeMetricsSummaryEnvelopeV1['context']['roleBucket'];
  } = {}
): RealtimeMetricsSummaryEnvelopeV1 {
  const bucketStartEpochSeconds = Math.floor(Date.parse(bucketStart) / 1_000);
  const histograms = {
    subscriptionGenerationLagMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) },
    eventTouchToReceiptMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) },
    receiptToQuerySettledMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) },
    eventTouchToQuerySettledMs: { count: 0, sumMs: 0, maxMs: 0, buckets: Array(12).fill(0) }
  };

  return {
    schemaVersion: 1,
    eventType: 'realtime_metrics_summary',
    contractVersion: 1,
    eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
    idempotencyKey:
      options.idempotencyKey ?? `rtm:${bucketStartEpochSeconds}:0123456789ABCDEFGH:1`,
    capturedAt: new Date(Date.parse(bucketStart) + 10_000).toISOString(),
    source: 'browser',
    context: {
      release: '0123456789abcdef0123456789abcdef01234567',
      service: 'edutrack-web',
      portal: options.portal ?? 'staff',
      environment: 'production',
      roleBucket: options.roleBucket ?? 'admin',
      v2BundleEnabled: true,
      sampleType: 'periodic'
    },
    summary: {
      bucketStart,
      windowDurationMs: 300_000,
      counters: {
        ...zeroes(scalarCounterNames),
        v2CloseByReason: zeroes([
          'normal',
          'error',
          'leaseExpiry',
          'outage',
          'ownerSwitch',
          'auth',
          'cap429',
          'accessReset',
          'unmount'
        ]),
        fallbackToV1ByReason: zeroes([
          'watchdog',
          'auth',
          'capacity',
          'degraded',
          'unmanaged'
        ])
      },
      histograms
    }
  } as RealtimeMetricsSummaryEnvelopeV1;
}
