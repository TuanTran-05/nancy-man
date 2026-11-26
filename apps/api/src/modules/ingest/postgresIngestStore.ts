import { realtimeMetricsBucketStartEpochMs } from './realtimeMetricsSummary.js';
import type { MetricsSummaryIngestRecord } from './browserIngest.js';

type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

type TransactionalDatabase = QueryDatabase & {
  transaction: <T>(operation: (database: QueryDatabase) => Promise<T>) => Promise<T>;
};

type PersistedRawIngestRecord = {
  id: string;
  receivedAt: Date;
  ingestClientId: string;
  idempotencyKey: string;
  eventId: string;
  source: string;
  requestId?: string;
  traceId?: string;
  payload: object;
  payloadHash: string;
  redacted: boolean;
};

type ExistingIdempotency = { eventId: string; payloadHash: string };
type ExistingMetricsIdempotency = { payloadHash: string };

const metricCounterColumns = [
  'v2_stream_opens',
  'v2_stream_closes',
  'v2_stream_reconnects',
  'v1_stream_opens',
  'v1_stream_closes',
  'v2_close_normal',
  'v2_close_error',
  'v2_close_lease_expiry',
  'v2_close_outage',
  'v2_close_owner_switch',
  'v2_close_auth',
  'v2_close_cap429',
  'v2_close_access_reset',
  'v2_close_unmount',
  'owner_switches_to_v2',
  'owner_switches_to_v1',
  'owner_flap_cycles',
  'fallback_to_v1_watchdog',
  'fallback_to_v1_auth',
  'fallback_to_v1_capacity',
  'fallback_to_v1_degraded',
  'fallback_to_v1_unmanaged',
  'fallback_to_poll',
  'fallback_413',
  'capability_missing',
  'recovery_probe_attempts',
  'recovery_probe_successes',
  'recovery_probe_failures',
  'subscription_posts_ok',
  'subscription_posts_superseded',
  'subscription_posts_409',
  'subscription_posts_413',
  'subscription_posts_429',
  'subscription_posts_other_4xx',
  'subscription_posts_5xx',
  'subscription_posts_aborted',
  'subscription_posts_network_error',
  'watchdog_resends',
  'other_realtime_http_requests',
  'http_401',
  'http_403',
  'http_429',
  'http_503',
  'other_realtime_http_5xx',
  'v2_snapshots',
  'v2_snapshot_topics',
  'v2_snapshot_legacy',
  'v1_snapshots',
  'topic_changes',
  'legacy_frames',
  'config_frames',
  'store_resets',
  'out_of_order',
  'duplicates',
  'resyncs',
  'query_families_invalidated',
  'visible_refetches_scheduled',
  'safety_reconciliations'
] as const;

const metricHistogramColumns = [
  ['subscription_generation_lag_ms', 'subscriptionGenerationLagMs'],
  ['event_touch_to_receipt_ms', 'eventTouchToReceiptMs'],
  ['receipt_to_query_settled_ms', 'receiptToQuerySettledMs'],
  ['event_touch_to_query_settled_ms', 'eventTouchToQuerySettledMs']
] as const;

const metricKeyColumns = [
  'bucket_start',
  'portal',
  'release_sha',
  'config_digest',
  'role_bucket',
  'v2_bundle_enabled',
  'authenticated_context'
] as const;

function toSnakeCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

const metricCounterColumnOverrides: Record<string, string> = {
  fallback413: 'fallback_413',
  subscriptionPosts409: 'subscription_posts_409',
  subscriptionPosts413: 'subscription_posts_413',
  subscriptionPosts429: 'subscription_posts_429',
  subscriptionPostsOther4xx: 'subscription_posts_other_4xx',
  subscriptionPosts5xx: 'subscription_posts_5xx',
  http401: 'http_401',
  http403: 'http_403',
  http429: 'http_429',
  http503: 'http_503',
  otherRealtimeHttp5xx: 'other_realtime_http_5xx'
};

function metricCounterValues(record: MetricsSummaryIngestRecord): number[] {
  const counters = record.summary.summary.counters;
  const { v2CloseByReason, fallbackToV1ByReason, ...scalarCounters } = counters;
  const flattenedCounters = new Map<string, number>();
  for (const [name, value] of Object.entries(scalarCounters)) {
    flattenedCounters.set(metricCounterColumnOverrides[name] ?? toSnakeCase(name), value);
  }
  for (const [name, value] of Object.entries(v2CloseByReason)) {
    flattenedCounters.set(`v2_close_${toSnakeCase(name)}`, value);
  }
  for (const [name, value] of Object.entries(fallbackToV1ByReason)) {
    flattenedCounters.set(`fallback_to_v1_${toSnakeCase(name)}`, value);
  }

  if (
    flattenedCounters.size !== metricCounterColumns.length ||
    metricCounterColumns.some((column) => !flattenedCounters.has(column))
  ) {
    throw new Error('Invalid realtime metrics counter mapping');
  }
  return metricCounterColumns.map((column) => {
    const value = flattenedCounters.get(column);
    if (value === undefined || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
      throw new Error('Invalid realtime metrics counter value');
    }
    return value;
  });
}

function metricHistogramValues(record: MetricsSummaryIngestRecord): unknown[] {
  const histograms = record.summary.summary.histograms;
  return metricHistogramColumns.flatMap(([, key]) => {
    const histogram = histograms[key];
    return [histogram.count, histogram.sumMs, histogram.maxMs, histogram.buckets];
  });
}

function bucketAddExpression(column: string): string {
  const additions = Array.from(
    { length: 12 },
    (_, index) =>
      `realtime_browser_metric_buckets.${column}[${index + 1}] + EXCLUDED.${column}[${index + 1}]`
  );
  return `${column} = ARRAY[${additions.join(', ')}]::bigint[]`;
}

export class IngestIdempotencyConflictError extends Error {
  constructor() {
    super('The idempotency key was previously used with a different event payload');
  }
}

export class PostgresIngestStore {
  constructor(private readonly database: TransactionalDatabase) {}

  async findBrowserClient(projectKey: string): Promise<{
    id: string;
    clientKind: 'browser';
    status: 'active' | 'disabled' | 'rotated';
    allowedOrigins: string[];
  } | null> {
    const { rows } = await this.database.query<{
      id: string;
      clientKind: 'browser';
      status: 'active' | 'disabled' | 'rotated';
      allowedOrigins: string[];
    }>(
      `
        SELECT
          id,
          client_kind AS "clientKind",
          status,
          allowed_origins AS "allowedOrigins"
        FROM ingest_clients
        WHERE public_key_id = $1 AND client_kind = 'browser'
        LIMIT 1
      `,
      [projectKey]
    );
    return rows[0] ?? null;
  }

  async findServerClient(keyId: string): Promise<{
    id: string;
    clientKind: 'server' | 'worker' | 'synthetic';
    status: 'active' | 'disabled' | 'rotated';
    secretReference: string;
  } | null> {
    const { rows } = await this.database.query<{
      id: string;
      clientKind: 'server' | 'worker' | 'synthetic';
      status: 'active' | 'disabled' | 'rotated';
      secretReference: string | null;
    }>(
      `
        SELECT
          id,
          client_kind AS "clientKind",
          status,
          secret_reference AS "secretReference"
        FROM ingest_clients
        WHERE public_key_id = $1 AND client_kind IN ('server', 'worker', 'synthetic')
        LIMIT 1
      `,
      [keyId]
    );
    const client = rows[0];
    return client?.secretReference ? { ...client, secretReference: client.secretReference } : null;
  }

  async insertRaw(record: PersistedRawIngestRecord): Promise<{ duplicate: boolean }> {
    return this.database.transaction(async (database) => {
      const accepted = await database.query<ExistingIdempotency>(
        `
          INSERT INTO ingest_idempotency (
            ingest_client_id,
            idempotency_key,
            event_id,
            payload_hash
          ) VALUES ($1, $2, $3, $4)
          ON CONFLICT (ingest_client_id, idempotency_key) DO NOTHING
          RETURNING event_id AS "eventId", payload_hash AS "payloadHash"
        `,
        [record.ingestClientId, record.idempotencyKey, record.eventId, record.payloadHash]
      );

      if (!accepted.rows[0]) {
        const existing = await database.query<ExistingIdempotency>(
          `
            SELECT event_id AS "eventId", payload_hash AS "payloadHash"
            FROM ingest_idempotency
            WHERE ingest_client_id = $1 AND idempotency_key = $2
            FOR KEY SHARE
          `,
          [record.ingestClientId, record.idempotencyKey]
        );
        const previous = existing.rows[0];
        if (
          !previous ||
          previous.eventId !== record.eventId ||
          previous.payloadHash !== record.payloadHash
        ) {
          throw new IngestIdempotencyConflictError();
        }
        return { duplicate: true };
      }

      await database.query(
        `
          INSERT INTO ingest_envelopes (
            id,
            received_at,
            ingest_client_id,
            idempotency_key,
            event_id,
            source,
            request_id,
            trace_id,
            payload,
            payload_hash,
            redacted
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
        `,
        [
          record.id,
          record.receivedAt,
          record.ingestClientId,
          record.idempotencyKey,
          record.eventId,
          record.source,
          record.requestId ?? null,
          record.traceId ?? null,
          JSON.stringify(record.payload),
          record.payloadHash,
          record.redacted
        ]
      );
      await database.query(
        `
          INSERT INTO ingest_processing (
            envelope_id,
            envelope_received_at,
            received_at
          ) VALUES ($1, $2, $3)
        `,
        [record.id, record.receivedAt, record.receivedAt]
      );
      return { duplicate: false };
    });
  }

  async insertMetricsSummary(
    record: MetricsSummaryIngestRecord
  ): Promise<{ duplicate: boolean }> {
    const bucketStartEpochMs = realtimeMetricsBucketStartEpochMs(record.summary.summary.bucketStart);
    if (bucketStartEpochMs === null) {
      throw new Error('Invalid realtime metrics bucket start');
    }
    const bucketStart = new Date(bucketStartEpochMs);
    const bucketDate = bucketStart.toISOString().slice(0, 10);
    const counterValues = metricCounterValues(record);
    const histogramValues = metricHistogramValues(record);
    const columnNames = [
      ...metricKeyColumns,
      'sample_reports',
      ...metricCounterColumns,
      ...metricHistogramColumns.flatMap(([prefix]) => [
        `${prefix}_count`,
        `${prefix}_sum_ms`,
        `${prefix}_max_ms`,
        `${prefix}_buckets`
      ])
    ];
    const additiveColumns = [
      'sample_reports',
      ...metricCounterColumns,
      ...metricHistogramColumns.flatMap(([prefix]) => [`${prefix}_count`, `${prefix}_sum_ms`])
    ];
    const updateColumns = [
      ...additiveColumns.map(
        (column) =>
          `${column} = realtime_browser_metric_buckets.${column} + EXCLUDED.${column}`
      ),
      ...metricHistogramColumns.flatMap(([prefix]) => [
        `${prefix}_max_ms = GREATEST(realtime_browser_metric_buckets.${prefix}_max_ms, EXCLUDED.${prefix}_max_ms)`,
        bucketAddExpression(`${prefix}_buckets`)
      ]),
      'updated_at = now()'
    ];
    const values: unknown[] = [
      bucketStart,
      record.summary.context.portal,
      record.summary.context.release,
      record.summary.context.configDigest ?? '',
      record.roleBucket,
      record.summary.context.v2BundleEnabled,
      record.authenticatedContext,
      1,
      ...counterValues,
      ...histogramValues
    ];
    const placeholders = values.map((_, index) => `$${index + 1}`);

    return this.database.transaction(async (database) => {
      const accepted = await database.query<ExistingMetricsIdempotency>(
        `
          INSERT INTO realtime_metric_ingest_dedup (
            bucket_date,
            ingest_client_id,
            idempotency_key,
            payload_hash,
            received_at
          ) VALUES ($1::date, $2, $3, $4, $5)
          ON CONFLICT (bucket_date, ingest_client_id, idempotency_key) DO NOTHING
          RETURNING payload_hash AS "payloadHash"
        `,
        [bucketDate, record.ingestClientId, record.idempotencyKey, record.payloadHash, record.receivedAt]
      );

      if (!accepted.rows[0]) {
        const existing = await database.query<ExistingMetricsIdempotency>(
          `
            SELECT payload_hash AS "payloadHash"
            FROM realtime_metric_ingest_dedup
            WHERE bucket_date = $1::date
              AND ingest_client_id = $2
              AND idempotency_key = $3
            FOR KEY SHARE
          `,
          [bucketDate, record.ingestClientId, record.idempotencyKey]
        );
        if (existing.rows[0]?.payloadHash !== record.payloadHash) {
          throw new IngestIdempotencyConflictError();
        }
        return { duplicate: true };
      }

      await database.query(
        `
          INSERT INTO realtime_browser_metric_buckets (
            ${columnNames.join(',\n            ')}
          ) VALUES (${placeholders.join(', ')})
          ON CONFLICT (${metricKeyColumns.join(', ')}) DO UPDATE SET
            ${updateColumns.join(',\n            ')}
        `,
        values
      );
      return { duplicate: false };
    });
  }
}
