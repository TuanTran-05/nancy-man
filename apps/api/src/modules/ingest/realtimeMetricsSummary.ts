import { z } from 'zod';

const utcIsoTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const idempotencyKeyPattern = /^rtm:([0-9]{10}):[0-9A-HJKMNP-TV-Z]{16,26}:([0-9]{1,6})$/;

function parseUtcIsoTimestamp(value: string): number | null {
  if (!utcIsoTimestampPattern.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
    ? timestamp
    : null;
}

export function parseRealtimeMetricsIdempotencyKey(
  value: unknown
): { bucketStartEpochSeconds: number } | null {
  if (typeof value !== 'string') return null;
  const match = idempotencyKeyPattern.exec(value);
  if (!match) return null;
  const sequence = Number(match[2]);
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 999_999) return null;
  return { bucketStartEpochSeconds: Number(match[1]) };
}

export function realtimeMetricsBucketStartEpochMs(value: string): number | null {
  const timestamp = parseUtcIsoTimestamp(value);
  return timestamp !== null && timestamp % 300_000 === 0 ? timestamp : null;
}

const safeInteger = z.number().int().refine(Number.isSafeInteger, 'Expected a safe integer');
const metricCounter = safeInteger.refine((value) => value >= 0 && value <= 1_000_000);
const roleBucket = z.enum([
  'admin',
  'teacher',
  'accounting',
  'office',
  'parent',
  'student',
  'anonymous',
  'other'
]);

const histogramSchema = z
  .object({
    count: metricCounter,
    sumMs: safeInteger,
    maxMs: safeInteger,
    buckets: z.array(metricCounter).length(12)
  })
  .strict()
  .superRefine((histogram, context) => {
    const bucketCount = histogram.buckets.reduce((total, value) => total + value, 0);
    if (histogram.count !== bucketCount) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Histogram count must equal bucket sum' });
    }
    if (histogram.sumMs < 0 || histogram.sumMs > histogram.count * 7_200_000) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Histogram sum is out of range' });
    }
    if (histogram.maxMs < 0 || histogram.maxMs > 7_200_000) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Histogram max is out of range' });
    }
    if (histogram.count === 0 && (histogram.sumMs !== 0 || histogram.maxMs !== 0)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Empty histogram must have zero sum and max' });
    }
    if (histogram.count > 0 && histogram.sumMs < histogram.maxMs) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Histogram sum must cover its max' });
    }
  });

const countersSchema = z
  .object({
    v2StreamOpens: metricCounter,
    v2StreamCloses: metricCounter,
    v2StreamReconnects: metricCounter,
    v1StreamOpens: metricCounter,
    v1StreamCloses: metricCounter,
    v2CloseByReason: z
      .object({
        normal: metricCounter,
        error: metricCounter,
        leaseExpiry: metricCounter,
        outage: metricCounter,
        ownerSwitch: metricCounter,
        auth: metricCounter,
        cap429: metricCounter,
        accessReset: metricCounter,
        unmount: metricCounter
      })
      .strict(),
    ownerSwitchesToV2: metricCounter,
    ownerSwitchesToV1: metricCounter,
    ownerFlapCycles: metricCounter,
    fallbackToV1ByReason: z
      .object({
        watchdog: metricCounter,
        auth: metricCounter,
        capacity: metricCounter,
        degraded: metricCounter,
        unmanaged: metricCounter
      })
      .strict(),
    fallbackToPoll: metricCounter,
    fallback413: metricCounter,
    capabilityMissing: metricCounter,
    recoveryProbeAttempts: metricCounter,
    recoveryProbeSuccesses: metricCounter,
    recoveryProbeFailures: metricCounter,
    subscriptionPostsOk: metricCounter,
    subscriptionPostsSuperseded: metricCounter,
    subscriptionPosts409: metricCounter,
    subscriptionPosts413: metricCounter,
    subscriptionPosts429: metricCounter,
    subscriptionPostsOther4xx: metricCounter,
    subscriptionPosts5xx: metricCounter,
    subscriptionPostsAborted: metricCounter,
    subscriptionPostsNetworkError: metricCounter,
    watchdogResends: metricCounter,
    otherRealtimeHttpRequests: metricCounter,
    http401: metricCounter,
    http403: metricCounter,
    http429: metricCounter,
    http503: metricCounter,
    otherRealtimeHttp5xx: metricCounter,
    v2Snapshots: metricCounter,
    v2SnapshotTopics: metricCounter,
    v2SnapshotLegacy: metricCounter,
    v1Snapshots: metricCounter,
    topicChanges: metricCounter,
    legacyFrames: metricCounter,
    configFrames: metricCounter,
    storeResets: metricCounter,
    outOfOrder: metricCounter,
    duplicates: metricCounter,
    resyncs: metricCounter,
    queryFamiliesInvalidated: metricCounter,
    visibleRefetchesScheduled: metricCounter,
    safetyReconciliations: metricCounter
  })
  .strict();

export const realtimeMetricsSummarySchema = z
  .object({
    schemaVersion: z.literal(1),
    eventType: z.literal('realtime_metrics_summary'),
    contractVersion: z.literal(1),
    eventId: z.string().regex(/^EVT_[0-9A-HJKMNP-TV-Z]{26}$/),
    idempotencyKey: z.string().refine((value) => parseRealtimeMetricsIdempotencyKey(value) !== null),
    capturedAt: z.string().refine((value) => parseUtcIsoTimestamp(value) !== null),
    source: z.literal('browser'),
    context: z
      .object({
        release: z.string().regex(/^[a-f0-9]{40}$/),
        configDigest: z.string().regex(/^[a-f0-9]{8,64}$/).optional(),
        service: z.enum(['edutrack-web', 'edutrack-esp']),
        portal: z.enum(['staff', 'esp']),
        environment: z.literal('production'),
        roleBucket,
        v2BundleEnabled: z.boolean(),
        sampleType: z.enum(['periodic', 'hidden', 'pagehide'])
      })
      .strict(),
    summary: z
      .object({
        bucketStart: z.string().refine((value) => realtimeMetricsBucketStartEpochMs(value) !== null),
        windowDurationMs: safeInteger.refine((value) => value >= 1 && value <= 3_600_000),
        counters: countersSchema,
        histograms: z
          .object({
            subscriptionGenerationLagMs: histogramSchema,
            eventTouchToReceiptMs: histogramSchema,
            receiptToQuerySettledMs: histogramSchema,
            eventTouchToQuerySettledMs: histogramSchema
          })
          .strict()
      })
      .strict()
  })
  .strict();

export type RealtimeMetricsSummaryEnvelopeV1 = z.infer<typeof realtimeMetricsSummarySchema>;
export type RealtimeMetricsRoleBucket = z.infer<typeof roleBucket>;
