import type {
  RealtimeMetricsRoleBucket,
  RealtimeMetricsSummaryEnvelopeV1
} from '../ingest/realtimeMetricsSummary.js';

export type RealtimeMetricCounters = RealtimeMetricsSummaryEnvelopeV1['summary']['counters'];
export type RealtimeMetricHistograms = RealtimeMetricsSummaryEnvelopeV1['summary']['histograms'];

export type RealtimeBrowserMetricsBucket = {
  bucketStart: string;
  rawFirstBucketStart?: string;
  rawLastBucketStart?: string;
  portal: 'staff' | 'esp';
  releaseSha: string;
  configDigest: string;
  roleBucket: RealtimeMetricsRoleBucket;
  v2BundleEnabled: boolean;
  authenticatedContext: boolean;
  sampleReports: number;
  counters: RealtimeMetricCounters;
  histograms: RealtimeMetricHistograms;
};

export type RealtimeBrowserMetricsRepositoryInput = {
  from: Date;
  to: Date;
  interval: '5 minutes' | '15 minutes' | '1 hour';
  portal: 'all' | 'staff' | 'esp';
  release?: string;
  roleBucket: 'all' | RealtimeMetricsRoleBucket;
};

export type RealtimeBrowserMetricsCoverageBucket = {
  bucketStart: string;
  authenticatedContext: boolean;
};

export type RealtimeBrowserMetricsRepositoryResult = {
  buckets: RealtimeBrowserMetricsBucket[];
  coverageBuckets?: RealtimeBrowserMetricsCoverageBucket[];
  realtimeIssueCount: number;
};
