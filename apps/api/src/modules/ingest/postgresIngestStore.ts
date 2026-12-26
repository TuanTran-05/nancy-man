import { realtimeMetricsBucketStartEpochMs } from './realtimeMetricsSummary.js';
import {
  realtimeMetricCounterFields,
  realtimeMetricHistogramFields
} from './realtimeMetricsSqlFields.js';
import type { MetricsSummaryIngestRecord } from './browserIngest.js';
import { withCurrentOpsAdmission } from '../../../../../packages/db/src/opsSchemaAdmission.js';
import {
  recordIngestProvenance,
  type IngestProvenanceIdentity
} from './ingestProvenance.js';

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
  provenance?: IngestProvenanceIdentity;
};

type ExistingIdempotency = { eventId: string; payloadHash: string };
type ExistingMetricsIdempotency = { payloadHash: string };

function isMissingMetricsDedupPartitionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const postgresError = error as { code?: unknown; message?: unknown };
  return (
    postgresError.code === '23514' &&
    typeof postgresError.message === 'string' &&
    /no partition of relation ["']?realtime_metric_ingest_dedup["']? found for row/iu.test(
      postgresError.message
    )
  );
}

const metricKeyColumns = [
  'bucket_start',
  'portal',
  'release_sha',
  'config_digest',
  'role_bucket',
  'v2_bundle_enabled',
  'authenticated_context'
] as const;

function counterLeafPaths(value: unknown, parent: readonly string[] = []): string[] {
  if (typeof value !== 'object' || value === null) return [parent.join('.')];
  return Object.entries(value).flatMap(([key, child]) => counterLeafPaths(child, [...parent, key]));
}

function metricCounterValues(record: MetricsSummaryIngestRecord): number[] {
  const sourcePaths = new Set(counterLeafPaths(record.summary.summary.counters));
  const mappedPaths = realtimeMetricCounterFields.map(({ path }) => path.join('.'));
  if (
    mappedPaths.length !== sourcePaths.size ||
    new Set(mappedPaths).size !== sourcePaths.size ||
    mappedPaths.some((path) => !sourcePaths.has(path))
  ) {
    throw new Error('Invalid realtime metrics counter mapping');
  }

  return realtimeMetricCounterFields.map(({ path }) => {
    let value: unknown = record.summary.summary.counters;
    for (const part of path) {
      if (typeof value !== 'object' || value === null) {
        throw new Error('Invalid realtime metrics counter mapping');
      }
      value = (value as Record<string, unknown>)[part];
    }
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > 1_000_000
    ) {
      throw new Error('Invalid realtime metrics counter value');
    }
    return value as number;
  });
}

function metricHistogramValues(record: MetricsSummaryIngestRecord): unknown[] {
  const histograms = record.summary.summary.histograms;
  return realtimeMetricHistogramFields.flatMap(({ key }) => {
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
    return withCurrentOpsAdmission({
      database: this.database,
      work: async (database, generation) => {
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
          // No row lock: any FOR ... SHARE needs UPDATE, which these append-only tables do not grant.
          // ON CONFLICT already waited for the other writer, so this read sees its committed row.
          const existing = await database.query<ExistingIdempotency>(
            `
            SELECT event_id AS "eventId", payload_hash AS "payloadHash"
            FROM ingest_idempotency
            WHERE ingest_client_id = $1 AND idempotency_key = $2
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
          if (record.provenance) {
            await recordIngestProvenance(database, {
              ...record.provenance,
              outcome: 'duplicate',
              at: record.receivedAt
            });
          }
          return { duplicate: true };
        }

        if (generation.schemaVersion === 1) {
          await database.query(
            `
            INSERT INTO ingest_envelopes (
              id, received_at, ingest_client_id, idempotency_key, event_id, source,
              request_id, trace_id, payload, payload_hash, redacted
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
            `INSERT INTO ingest_processing (envelope_id, envelope_received_at, received_at)
           VALUES ($1, $2, $3)`,
            [record.id, record.receivedAt, record.receivedAt]
          );
        } else {
          await database.query(
            `
            INSERT INTO ingest_envelopes_v2 (
              id, received_at, first_indexed_at, ingest_client_id, idempotency_key, event_id,
              source, request_id, trace_id, payload, payload_hash, redacted
            ) VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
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
            `INSERT INTO ingest_processing_v2 (
             envelope_id, envelope_first_indexed_at, received_at
           ) VALUES ($1, $2, $3)`,
            [record.id, record.receivedAt, record.receivedAt]
          );
        }
        if (record.provenance) {
          await recordIngestProvenance(database, {
            ...record.provenance,
            outcome: 'accepted',
            at: record.receivedAt
          });
        }
        return { duplicate: false };
      }
    });
  }

  async insertMetricsSummary(record: MetricsSummaryIngestRecord): Promise<{ duplicate: boolean }> {
    const bucketStartEpochMs = realtimeMetricsBucketStartEpochMs(
      record.summary.summary.bucketStart
    );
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
      ...realtimeMetricCounterFields.map(({ column }) => column),
      ...realtimeMetricHistogramFields.flatMap(({ column: prefix }) => [
        `${prefix}_count`,
        `${prefix}_sum_ms`,
        `${prefix}_max_ms`,
        `${prefix}_buckets`
      ])
    ];
    const additiveColumns = [
      'sample_reports',
      ...realtimeMetricCounterFields.map(({ column }) => column),
      ...realtimeMetricHistogramFields.flatMap(({ column: prefix }) => [
        `${prefix}_count`,
        `${prefix}_sum_ms`
      ])
    ];
    const updateColumns = [
      ...additiveColumns.map(
        (column) => `${column} = realtime_browser_metric_buckets.${column} + EXCLUDED.${column}`
      ),
      ...realtimeMetricHistogramFields.flatMap(({ column: prefix }) => [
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

    return withCurrentOpsAdmission({
      database: this.database,
      work: async (database) => {
        const dedupInsert = `
          INSERT INTO realtime_metric_ingest_dedup (
            bucket_date,
            ingest_client_id,
            idempotency_key,
            payload_hash,
            received_at
          ) VALUES ($1::date, $2, $3, $4, $5)
          ON CONFLICT (bucket_date, ingest_client_id, idempotency_key) DO NOTHING
          RETURNING payload_hash AS "payloadHash"
        `;
        const dedupInsertParameters = [
          bucketDate,
          record.ingestClientId,
          record.idempotencyKey,
          record.payloadHash,
          record.receivedAt
        ];
        const partitionSavepoint = 'realtime_metric_dedup_partition_retry';
        await database.query(`SAVEPOINT ${partitionSavepoint}`);
        let accepted: { rows: ExistingMetricsIdempotency[] };
        try {
          accepted = await database.query<ExistingMetricsIdempotency>(
            dedupInsert,
            dedupInsertParameters
          );
        } catch (error) {
          if (!isMissingMetricsDedupPartitionError(error)) throw error;
          await database.query(`ROLLBACK TO SAVEPOINT ${partitionSavepoint}`);
          await database.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', [
            bucketDate
          ]);
          accepted = await database.query<ExistingMetricsIdempotency>(
            dedupInsert,
            dedupInsertParameters
          );
        }
        await database.query(`RELEASE SAVEPOINT ${partitionSavepoint}`);

        if (!accepted.rows[0]) {
          const existing = await database.query<ExistingMetricsIdempotency>(
            `
            SELECT payload_hash AS "payloadHash"
            FROM realtime_metric_ingest_dedup
            WHERE bucket_date = $1::date
              AND ingest_client_id = $2
              AND idempotency_key = $3
          `,
            [bucketDate, record.ingestClientId, record.idempotencyKey]
          );
          if (existing.rows[0]?.payloadHash !== record.payloadHash) {
            throw new IngestIdempotencyConflictError();
          }
          if (record.provenance) {
            await recordIngestProvenance(database, {
              ...record.provenance,
              outcome: 'duplicate',
              at: record.receivedAt
            });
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
        if (record.provenance) {
          await recordIngestProvenance(database, {
            ...record.provenance,
            outcome: 'accepted',
            at: record.receivedAt
          });
        }
        return { duplicate: false };
      }
    });
  }
}
