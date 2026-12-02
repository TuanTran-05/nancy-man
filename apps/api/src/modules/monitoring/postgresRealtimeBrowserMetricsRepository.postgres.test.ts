import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../../packages/db/src/migrate.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { PostgresIngestStore } from '../ingest/postgresIngestStore.js';
import { createRealtimeMetricsSummary } from '../ingest/realtimeMetricsSummary.testSupport.js';
import { PostgresRealtimeBrowserMetricsRepository } from './postgresRealtimeBrowserMetricsRepository.js';
import { createRealtimeBrowserMetricsService } from './realtimeBrowserMetrics.js';

const integrationDatabaseUrl = process.env.R08_T5_TEST_DATABASE_URL;

if (integrationDatabaseUrl) {
  const target = new URL(integrationDatabaseUrl);
  const databaseName = target.pathname.slice(1);
  if (
    (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') ||
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    !/^orch_codex_r08_t5_[a-z0-9_]+$/u.test(databaseName)
  ) {
    throw new Error('R08_T5_TEST_DATABASE_URL must target an owned R08-T5 database on port 56471');
  }
}

describe.skipIf(!integrationDatabaseUrl)('R08-T5 realtime browser metrics (real PostgreSQL)', () => {
  it('reads the production rollup query and keeps auth totals while filtering the series', async () => {
    const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
    const ingestClientId = randomUUID();
    try {
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          const result = await pool.query(sql, [...parameters] as never[]);
          return { rows: result.rows as T[] };
        }
      });
      await pool.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', ['2026-11-26']);
      await pool.query(
        `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
         VALUES ($1, $2, 'browser', 'r08-t5-test')`,
        [ingestClientId, `r08-t5-${randomUUID()}`]
      );

      const database = createPoolDatabase(pool);
      const ingestStore = new PostgresIngestStore(database);
      const firstSummary = createRealtimeMetricsSummary('2026-11-26T11:55:00.000Z', {
        roleBucket: 'teacher'
      });
      firstSummary.summary.counters.v2StreamOpens = 2;
      firstSummary.summary.histograms.eventTouchToQuerySettledMs = {
        count: 2,
        sumMs: 20,
        maxMs: 15,
        buckets: [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      };
      const secondSummary = createRealtimeMetricsSummary('2026-11-26T11:40:00.000Z', {
        roleBucket: 'anonymous'
      });
      for (const [index, summary] of [firstSummary, secondSummary].entries()) {
        await ingestStore.insertMetricsSummary({
          receivedAt: new Date('2026-11-26T12:00:00.000Z'),
          ingestClientId,
          idempotencyKey: summary.idempotencyKey,
          payloadHash: `${index === 0 ? 'a' : 'b'}`.repeat(64),
          summary,
          roleBucket: summary.context.roleBucket,
          authenticatedContext: index === 0
        });
      }

      const service = createRealtimeBrowserMetricsService({
        repository: new PostgresRealtimeBrowserMetricsRepository(database),
        now: () => new Date('2026-11-26T12:00:00.000Z')
      });
      const allContexts = await service.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: false,
        granularity: '15m'
      });

      expect(allContexts.authenticatedReports).toBe(1);
      expect(allContexts.unauthenticatedReports).toBe(1);
      expect(allContexts.totals.sampleReports).toBe(2);
      expect(allContexts.series).toHaveLength(2);
      expect(allContexts.breakdown.map(({ roleBucket }) => roleBucket).sort()).toEqual([
        'anonymous',
        'teacher'
      ]);
      expect(allContexts.realtimeIssueCount).toBe(0);

      const authenticatedOnly = await service.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '15m'
      });
      expect(authenticatedOnly.authenticatedReports).toBe(1);
      expect(authenticatedOnly.unauthenticatedReports).toBe(1);
      expect(authenticatedOnly.totals.sampleReports).toBe(1);
      expect(authenticatedOnly.totals.counters.v2StreamOpens).toBe(2);
      expect(authenticatedOnly.totals.histograms.eventTouchToQuerySettledMs.count).toBe(2);
    } finally {
      await pool.end();
    }
  });

  it('computes 24h readiness coverage from raw 5m bounds and query boundaries without overcounting partial or clipped buckets', async () => {
    const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
    const ingestClientId = randomUUID();
    try {
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          const result = await pool.query(sql, [...parameters] as never[]);
          return { rows: result.rows as T[] };
        }
      });
      await pool.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', ['2026-11-26']);
      await pool.query(
        `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
         VALUES ($1, $2, 'browser', 'r08-t5-coverage-test')`,
        [ingestClientId, `r08-t5-cov-${randomUUID()}`]
      );

      const database = createPoolDatabase(pool);
      const ingestStore = new PostgresIngestStore(database);

      // Populate full 24h of 5m buckets from 2026-11-25T12:00:00Z through 2026-11-26T12:05:00Z
      // (290 buckets: covers [12:00, 12:00) and also has 12:00 & 12:05 on 2026-11-26 for clipped test)
      const fiveMinMs = 5 * 60 * 1_000;
      const startMs = Date.parse('2026-11-25T12:00:00.000Z');
      const endMs = Date.parse('2026-11-26T12:10:00.000Z');
      let seq = 1;
      for (let ms = startMs; ms < endMs; ms += fiveMinMs) {
        const bucketStart = new Date(ms).toISOString();
        const epochSec = Math.floor(ms / 1_000);
        const summary = createRealtimeMetricsSummary(bucketStart, {
          idempotencyKey: `rtm:${epochSec}:0123456789ABCDEFGH:${seq}`,
          roleBucket: 'teacher'
        });
        summary.summary.histograms.eventTouchToQuerySettledMs = {
          count: 2,
          sumMs: 20,
          maxMs: 15,
          buckets: [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        };
        const hexFill = seq.toString(16).padStart(4, '0');
        await ingestStore.insertMetricsSummary({
          receivedAt: new Date(ms + 60_000),
          ingestClientId,
          idempotencyKey: summary.idempotencyKey,
          payloadHash: `${hexFill}`.repeat(16),
          summary,
          roleBucket: 'teacher',
          authenticatedContext: true
        });
        seq += 1;
      }

      const repository = new PostgresRealtimeBrowserMetricsRepository(database);

      // 1. Full 24h aligned window across 5m, 15m, 1h -> 24h coverage, PASS
      for (const granularity of ['5m', '15m', '1h'] as const) {
        const service = createRealtimeBrowserMetricsService({
          repository,
          now: () => new Date('2026-11-26T12:00:00.000Z')
        });
        const res = await service.read({
          range: '24h',
          portal: 'staff',
          roleBucket: 'all',
          authenticatedOnly: true,
          granularity
        });
        expect(res.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000);
        expect(res.readiness.browserChecksPass).toBe(true);
      }

      // 2. Unaligned boundary with continuous 5m buckets (including 25T 12:05 overlapping 12:07 left edge
      //    and 26T 12:05 overlapping 12:07 right edge) -> full 24h contiguous coverage, PASS
      const clippedService = createRealtimeBrowserMetricsService({
        repository,
        now: () => new Date('2026-11-26T12:07:00.000Z')
      });
      const clippedRes = await clippedService.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '15m'
      });
      expect(clippedRes.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000);
      expect(clippedRes.readiness.browserChecksPass).toBe(true);

      // 3. Deleting the left-edge overlapping bucket 25T 12:05 clips the left boundary to 12:10 -> 23h57m, FAIL
      await pool.query(
        `DELETE FROM realtime_browser_metric_buckets WHERE bucket_start = $1`,
        [new Date('2026-11-25T12:05:00.000Z')]
      );
      const missingLeftEdgeRes = await clippedService.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '15m'
      });
      expect(missingLeftEdgeRes.coverage.observedDurationMs).toBe(23 * 60 * 60 * 1_000 + 57 * 60 * 1_000);
      expect(missingLeftEdgeRes.readiness.browserChecksPass).toBe(false);

      // 4. Deleting trailing edge 2026-11-26T11:55:00Z (with 25T 12:05 already deleted above)
      //    leaves [25T 12:10, 26T 11:55) as the longest contiguous stretch -> 23h45m, FAIL
      await pool.query(
        `DELETE FROM realtime_browser_metric_buckets WHERE bucket_start = $1`,
        [new Date('2026-11-26T11:55:00.000Z')]
      );
      const missingEdgeService = createRealtimeBrowserMetricsService({
        repository,
        now: () => new Date('2026-11-26T12:00:00.000Z')
      });
      const missingEdgeRes = await missingEdgeService.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '15m'
      });
      expect(missingEdgeRes.coverage.lastBucketStart).toBe('2026-11-26T11:45:00.000Z');
      expect(missingEdgeRes.coverage.observedDurationMs).toBe(23 * 60 * 60 * 1_000 + 45 * 60 * 1_000);
      expect(missingEdgeRes.readiness.browserChecksPass).toBe(false);
    } finally {
      await pool.end();
    }
  });

  it('rejects sparse endpoint/mid-window gaps and passes full unaligned 24h windows with auth and filter isolation (PG)', async () => {
    const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
    const ingestClientId = randomUUID();
    try {
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          const result = await pool.query(sql, [...parameters] as never[]);
          return { rows: result.rows as T[] };
        }
      });
      await pool.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', ['2026-02-04']);
      await pool.query(`DELETE FROM realtime_browser_metric_buckets`);
      await pool.query(`DELETE FROM realtime_metric_ingest_dedup`);
      await pool.query(
        `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
         VALUES ($1, $2, 'browser', 'r08-t5-contiguous-test')`,
        [ingestClientId, `r08-t5-contig-${randomUUID()}`]
      );

      const database = createPoolDatabase(pool);
      const ingestStore = new PostgresIngestStore(database);
      const insertBucket = async (input: {
        bucketStart: string;
        seq: number;
        roleBucket?: 'teacher' | 'anonymous';
        authenticatedContext?: boolean;
        portal?: 'staff' | 'esp';
      }) => {
        const ms = Date.parse(input.bucketStart);
        const epochSec = Math.floor(ms / 1_000);
        const summary = createRealtimeMetricsSummary(input.bucketStart, {
          idempotencyKey: `rtm:${epochSec}:0123456789ABCDEFGH:${input.seq}`,
          portal: input.portal ?? 'staff',
          roleBucket: input.roleBucket ?? 'teacher'
        });
        summary.summary.histograms.eventTouchToQuerySettledMs = {
          count: 2,
          sumMs: 20,
          maxMs: 15,
          buckets: [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        };
        const hexFill = input.seq.toString(16).padStart(4, '0');
        await ingestStore.insertMetricsSummary({
          receivedAt: new Date(ms + 60_000),
          ingestClientId,
          idempotencyKey: summary.idempotencyKey,
          payloadHash: `${hexFill}`.repeat(16),
          summary,
          roleBucket: input.roleBucket ?? 'teacher',
          authenticatedContext: input.authenticatedContext ?? true
        });
      };

      // 1. Two-endpoint sparse buckets across 24h must fail readiness
      await insertBucket({ bucketStart: '2026-02-03T02:10:00.000Z', seq: 1 });
      await insertBucket({ bucketStart: '2026-02-04T02:05:00.000Z', seq: 2 });

      const repository = new PostgresRealtimeBrowserMetricsRepository(database);
      const alignedService = createRealtimeBrowserMetricsService({
        repository,
        now: () => new Date('2026-02-04T02:10:00.000Z')
      });
      const twoEndpointRes = await alignedService.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '15m'
      });
      expect(twoEndpointRes.coverage.observedDurationMs).toBe(5 * 60 * 1_000);
      expect(twoEndpointRes.readiness.browserChecksPass).toBe(false);

      // 2. Populate the remaining buckets for full continuous unaligned window [2026-02-03T02:11:30Z, 2026-02-04T02:11:30Z)
      const fiveMinMs = 5 * 60 * 1_000;
      let seq = 3;
      for (
        let ms = Date.parse('2026-02-03T02:15:00.000Z');
        ms <= Date.parse('2026-02-04T02:10:00.000Z');
        ms += fiveMinMs
      ) {
        if (ms === Date.parse('2026-02-04T02:05:00.000Z')) continue;
        await insertBucket({ bucketStart: new Date(ms).toISOString(), seq });
        seq += 1;
      }
      await insertBucket({
        bucketStart: '2026-02-03T02:15:00.000Z',
        seq: 1_000,
        portal: 'esp'
      });

      const unalignedService = createRealtimeBrowserMetricsService({
        repository,
        now: () => new Date('2026-02-04T02:11:30.000Z')
      });
      for (const granularity of ['5m', '15m', '1h'] as const) {
        const unalignedRes = await unalignedService.read({
          range: '24h',
          portal: 'staff',
          roleBucket: 'all',
          authenticatedOnly: true,
          granularity
        });
        expect(unalignedRes.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000);
        expect(unalignedRes.readiness.browserChecksPass).toBe(true);
        // series & totals keep strict [from, to) scoping (left-edge 02:10 is not counted in totals)
        expect(unalignedRes.totals.sampleReports).toBe(288);
      }

      // Both portals have data at this bucket; each filtered read must see only its own row.
      const espRes = await unalignedService.read({
        range: '24h',
        portal: 'esp',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '15m'
      });
      expect(espRes.totals.sampleReports).toBe(1);
      expect(espRes.coverage.observedDurationMs).toBe(5 * 60 * 1_000);
      expect(espRes.readiness.browserChecksPass).toBe(false);

      // 3. Replace left-edge 2026-02-03T02:10 with unauthenticated bucket only:
      //    authenticatedOnly=true drops to 23h56m30s (FAIL); authenticatedOnly=false passes 24h (PASS).
      await pool.query(
        `DELETE FROM realtime_browser_metric_buckets WHERE bucket_start = $1`,
        [new Date('2026-02-03T02:10:00.000Z')]
      );
      await insertBucket({
        bucketStart: '2026-02-03T02:10:00.000Z',
        seq: 900,
        roleBucket: 'anonymous',
        authenticatedContext: false
      });

      const unauthLeftAuthOnly = await unalignedService.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '15m'
      });
      expect(unauthLeftAuthOnly.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000 - 210_000);
      expect(unauthLeftAuthOnly.readiness.browserChecksPass).toBe(false);

      const unauthLeftAll = await unalignedService.read({
        range: '24h',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: false,
        granularity: '15m'
      });
      expect(unauthLeftAll.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000);
      expect(unauthLeftAll.readiness.browserChecksPass).toBe(true);

      // 4. Short mid-window 5m gap fails even on 7d range
      await pool.query(
        `DELETE FROM realtime_browser_metric_buckets WHERE bucket_start = $1`,
        [new Date('2026-02-03T14:00:00.000Z')]
      );
      const midGapRes = await unalignedService.read({
        range: '7d',
        portal: 'staff',
        roleBucket: 'all',
        authenticatedOnly: false,
        granularity: '1h'
      });
      expect(midGapRes.coverage.observedDurationMs).toBeLessThan(24 * 60 * 60 * 1_000);
      expect(midGapRes.readiness.browserChecksPass).toBe(false);
    } finally {
      await pool.end();
    }
  });

  it('keeps filtered metrics and coverage on one snapshot across a concurrent metrics ingest (PG)', async () => {
    const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 3 });
    const ingestClientId = randomUUID();
    let resumeMetricsRead: () => void = () => undefined;
    let resumeCoverageRead: () => void = () => undefined;
    let signalMetricsSnapshot: () => void = () => undefined;
    const metricsSnapshotCaptured = new Promise<void>((resolve) => {
      signalMetricsSnapshot = resolve;
    });
    const metricsReadBarrier = new Promise<void>((resolve) => {
      resumeMetricsRead = resolve;
    });
    const coverageReadBarrier = new Promise<void>((resolve) => {
      resumeCoverageRead = resolve;
    });
    try {
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          const result = await pool.query(sql, [...parameters] as never[]);
          return { rows: result.rows as T[] };
        }
      });
      await pool.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', ['2026-03-17']);
      await pool.query(
        `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
         VALUES ($1, $2, 'browser', 'r08-t5-race-test')`,
        [ingestClientId, `r08-t5-race-${randomUUID()}`]
      );

      const ingestStore = new PostgresIngestStore(createPoolDatabase(pool));
      const insertBucket = async (
        bucketStart: string,
        seq: number,
        options: {
          portal?: 'staff' | 'esp';
          roleBucket?: 'teacher' | 'anonymous';
          authenticatedContext?: boolean;
          subscriptionPosts5xx?: number;
        } = {}
      ) => {
        const ms = Date.parse(bucketStart);
        const epochSec = Math.floor(ms / 1_000);
        const roleBucket = options.roleBucket ?? 'teacher';
        const summary = createRealtimeMetricsSummary(bucketStart, {
          idempotencyKey: `rtm:${epochSec}:0123456789ABCDEFGH:${seq}`,
          portal: options.portal ?? 'staff',
          roleBucket
        });
        summary.context.release = '9'.repeat(40);
        summary.summary.counters.subscriptionPosts5xx = options.subscriptionPosts5xx ?? 0;
        summary.summary.histograms.eventTouchToQuerySettledMs = {
          count: 2,
          sumMs: 20,
          maxMs: 15,
          buckets: [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        };
        const hexFill = seq.toString(16).padStart(4, '0');
        await ingestStore.insertMetricsSummary({
          receivedAt: new Date(ms + 60_000),
          ingestClientId,
          idempotencyKey: summary.idempotencyKey,
          payloadHash: `${hexFill}`.repeat(16),
          summary,
          roleBucket,
          authenticatedContext: options.authenticatedContext ?? true
        });
      };

      let seq = 1;
      for (
        let ms = Date.parse('2026-03-17T02:10:00.000Z');
        ms < Date.parse('2026-03-18T02:05:00.000Z');
        ms += 5 * 60 * 1_000
      ) {
        await insertBucket(new Date(ms).toISOString(), seq);
        seq += 1;
      }
      expect(seq - 1).toBe(287);
      await insertBucket('2026-03-18T02:05:00.000Z', seq, {
        portal: 'esp',
        subscriptionPosts5xx: 100
      });
      seq += 1;
      await insertBucket('2026-03-18T02:05:00.000Z', seq, {
        roleBucket: 'anonymous',
        authenticatedContext: false,
        subscriptionPosts5xx: 100
      });
      seq += 1;

      const snapshotDatabase = {
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          const isMetricsQuery = sql.includes('date_bin($3::interval');
          const isSeparateCoverageQuery = sql.includes('SELECT DISTINCT') && !isMetricsQuery;
          if (isSeparateCoverageQuery) await coverageReadBarrier;
          if (isMetricsQuery) {
            const client = await pool.connect();
            try {
              const result = await client.query<T>(sql, [...parameters] as never[]);
              signalMetricsSnapshot();
              await metricsReadBarrier;
              return { rows: result.rows };
            } finally {
              client.release();
            }
          }
          const result = await pool.query<T>(sql, [...parameters] as never[]);
          return { rows: result.rows };
        }
      };
      const service = createRealtimeBrowserMetricsService({
        repository: new PostgresRealtimeBrowserMetricsRepository(snapshotDatabase),
        now: () => new Date('2026-03-18T02:10:00.000Z')
      });
      const inFlightRead = service.read({
        range: '24h',
        portal: 'staff',
        release: '9'.repeat(40),
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '5m'
      });

      await metricsSnapshotCaptured;
      await insertBucket('2026-03-18T02:05:00.000Z', seq, { subscriptionPosts5xx: 1 });
      resumeCoverageRead();
      resumeMetricsRead();

      const interleaved = await inFlightRead;
      expect(interleaved.authenticatedReports).toBe(287);
      expect(interleaved.unauthenticatedReports).toBe(1);
      expect(interleaved.totals.sampleReports).toBe(287);
      expect(interleaved.readiness.browserHttp5xx).toBe(0);
      expect(interleaved.coverage.observedDurationMs).toBe(86_100_000);
      expect(interleaved.readiness.browserChecksPass).toBe(false);

      const afterCommit = await service.read({
        range: '24h',
        portal: 'staff',
        release: '9'.repeat(40),
        roleBucket: 'all',
        authenticatedOnly: true,
        granularity: '5m'
      });
      expect(afterCommit.authenticatedReports).toBe(288);
      expect(afterCommit.unauthenticatedReports).toBe(1);
      expect(afterCommit.totals.sampleReports).toBe(288);
      expect(afterCommit.readiness.browserHttp5xx).toBe(1);
      expect(afterCommit.coverage.observedDurationMs).toBe(24 * 60 * 60 * 1_000);
      expect(afterCommit.readiness.browserChecksPass).toBe(false);
    } finally {
      resumeCoverageRead();
      resumeMetricsRead();
      await pool.end();
    }
  });
});
