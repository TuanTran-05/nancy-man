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

      // 2. Clipped boundary: now = 2026-11-26T12:07:00Z -> [25T 12:07, 26T 12:07) excludes 25T 12:05
      //    and clips 26T 12:05 at 12:07 -> 23h57m (< 24h), FAIL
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
      expect(clippedRes.coverage.observedDurationMs).toBe(23 * 60 * 60 * 1_000 + 57 * 60 * 1_000);
      expect(clippedRes.readiness.browserChecksPass).toBe(false);

      // 3. Missing edge: remove 2026-11-26T11:55:00Z -> last 15m bin 11:45 is partial (ends at 11:55) -> 23h55m, FAIL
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
      expect(missingEdgeRes.coverage.observedDurationMs).toBe(23 * 60 * 60 * 1_000 + 55 * 60 * 1_000);
      expect(missingEdgeRes.readiness.browserChecksPass).toBe(false);
    } finally {
      await pool.end();
    }
  });
});
