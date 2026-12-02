import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../../packages/db/src/migrate.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { createBrowserIngestService, type IngestStore } from './browserIngest.js';
import { PostgresIngestStore } from './postgresIngestStore.js';
import { createRealtimeMetricsSummary } from './realtimeMetricsSummary.testSupport.js';

const integrationDatabaseUrl = process.env.R08_T4_TEST_DATABASE_URL;

if (integrationDatabaseUrl) {
  const target = new URL(integrationDatabaseUrl);
  const databaseName = target.pathname.slice(1);
  if (
    (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') ||
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    !/^orch_codex_r08_t4_[a-z0-9_]+$/u.test(databaseName)
  ) {
    throw new Error('R08_T4_TEST_DATABASE_URL must target an owned R08-T4 database on port 56471');
  }
}

describe.skipIf(!integrationDatabaseUrl)('R08-T4 metrics ingest (real PostgreSQL)', () => {
  it('deduplicates a retry across UTC midnight and rejects a changed bucket without writes', async () => {
    const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
    const ingestClientId = randomUUID();
    const clientName = `r08-t4-${randomUUID()}`;
    try {
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          const result = await pool.query(sql, [...parameters] as never[]);
          return { rows: result.rows as T[] };
        }
      });
      const bucketStart = '2026-11-25T23:55:00.000Z';
      await pool.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', [
        bucketStart.slice(0, 10)
      ]);
      await pool.query(
        `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
         VALUES ($1, $2, 'browser', 'r08-t4-test')`,
        [ingestClientId, clientName]
      );

      const postgresStore = new PostgresIngestStore(createPoolDatabase(pool));
      const store: IngestStore = {
        findBrowserClient: async () => ({
          id: ingestClientId,
          clientKind: 'browser',
          status: 'active',
          allowedOrigins: ['https://thienuy.edu.vn']
        }),
        insertRaw: (record) => postgresStore.insertRaw(record),
        insertMetricsSummary: (record) => postgresStore.insertMetricsSummary(record)
      };
      let currentTime = new Date('2026-11-25T23:59:58.000Z');
      const service = createBrowserIngestService({
        store,
        sessionPepper: 'r08-t4-test-pepper',
        browserContextKeyring: {},
        rateLimiter: { allow: async () => true },
        now: () => new Date(currentTime)
      });
      const summary = createRealtimeMetricsSummary(bucketStart);
      summary.context.release = randomUUID().replaceAll('-', '').padEnd(40, '0').slice(0, 40);
      summary.summary.counters.v2StreamOpens = 2;
      summary.summary.histograms.subscriptionGenerationLagMs = {
        count: 1,
        sumMs: 42,
        maxMs: 42,
        buckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      };
      const ingest = (body: unknown) =>
        service.ingest({
          origin: 'https://thienuy.edu.vn',
          projectKey: 'test-browser-key',
          clientIp: '203.0.113.10',
          rawBody: JSON.stringify(body)
        });

      await expect(ingest(summary)).resolves.toMatchObject({
        status: 202,
        accepted: true,
        duplicate: false
      });
      currentTime = new Date('2026-11-26T00:00:01.000Z');
      await expect(ingest(summary)).resolves.toMatchObject({
        status: 202,
        accepted: true,
        duplicate: true
      });

      const changedBucket = {
        ...summary,
        summary: { ...summary.summary, bucketStart: '2026-11-26T00:00:00.000Z' }
      };
      await expect(ingest(changedBucket)).resolves.toMatchObject({
        status: 400,
        accepted: false,
        code: 'INVALID_IDEMPOTENCY_KEY'
      });

      const dedupRows = await pool.query<{
        bucketDate: string;
        receivedAt: Date;
      }>(
        `SELECT bucket_date::text AS "bucketDate", received_at AS "receivedAt"
         FROM realtime_metric_ingest_dedup
         WHERE ingest_client_id = $1 AND idempotency_key = $2`,
        [ingestClientId, summary.idempotencyKey]
      );
      expect(dedupRows.rows).toHaveLength(1);
      expect(dedupRows.rows[0]?.bucketDate).toBe('2026-11-25');
      expect(new Date(dedupRows.rows[0]!.receivedAt).toISOString()).toBe('2026-11-25T23:59:58.000Z');

      const rollupRows = await pool.query<{
        sampleReports: string;
        v2StreamOpens: string;
        histogramCount: string;
        histogramSumMs: string;
        histogramMaxMs: string;
        histogramBuckets: string;
        roleBucket: string;
        authenticatedContext: boolean;
      }>(
        `SELECT sample_reports AS "sampleReports", v2_stream_opens AS "v2StreamOpens",
                subscription_generation_lag_ms_count AS "histogramCount",
                subscription_generation_lag_ms_sum_ms AS "histogramSumMs",
                subscription_generation_lag_ms_max_ms AS "histogramMaxMs",
                subscription_generation_lag_ms_buckets::text AS "histogramBuckets",
                role_bucket AS "roleBucket", authenticated_context AS "authenticatedContext"
         FROM realtime_browser_metric_buckets
         WHERE release_sha = $1
         ORDER BY bucket_start`,
        [summary.context.release]
      );
      expect(rollupRows.rows).toEqual([
        {
          sampleReports: '1',
          v2StreamOpens: '2',
          histogramCount: '1',
          histogramSumMs: '42',
          histogramMaxMs: '42',
          histogramBuckets: '{1,0,0,0,0,0,0,0,0,0,0,0}',
          roleBucket: 'anonymous',
          authenticatedContext: false
        }
      ]);

      const legacyRows = await pool.query<{ count: string }>(
        `SELECT
           (SELECT count(*) FROM ingest_idempotency WHERE ingest_client_id = $1) +
           (SELECT count(*) FROM ingest_envelopes WHERE ingest_client_id = $1) AS count`,
        [ingestClientId]
      );
      expect(legacyRows.rows[0]?.count).toBe('0');
    } finally {
      await pool.end();
    }
  });
});
