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
});
