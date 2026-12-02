import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import { PostgresMetricDedupPartitionScheduler } from './postgresMetricDedupPartitionScheduler.js';

const integrationDatabaseUrl = process.env.OPS_R08_PARTITION_TEST_DATABASE_URL;

if (integrationDatabaseUrl) {
  const target = new URL(integrationDatabaseUrl);
  const databaseName = target.pathname.slice(1);
  if (
    (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') ||
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    !/^orch_codex_r08_partition_[a-z0-9_]+$/u.test(databaseName)
  ) {
    throw new Error(
      'OPS_R08_PARTITION_TEST_DATABASE_URL must target an owned R08 partition test DB on port 56471'
    );
  }
}

describe.skipIf(!integrationDatabaseUrl)(
  'R08 metric dedup partition scheduler (real PostgreSQL)',
  () => {
    it('runs the daily ensure once and leaves partition creation idempotent', async () => {
      const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
      const errors: unknown[] = [];
      let ensureCalls = 0;
      const database = {
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          if (sql.includes('ensure_realtime_metric_dedup_partitions(current_date)')) {
            ensureCalls += 1;
          }
          const result = await pool.query(sql, [...parameters] as never[]);
          return { rows: result.rows as T[] };
        }
      };
      try {
        await migrateOpsDatabase(database);
        const before = await pool.query<{ count: string }>(`
          SELECT count(*)::text AS count
          FROM pg_inherits
          WHERE inhparent = 'public.realtime_metric_ingest_dedup'::regclass
        `);
        const scheduler = new PostgresMetricDedupPartitionScheduler({
          database,
          onError: (error) => errors.push(error)
        });

        await scheduler.schedule(new Date('2026-12-03T08:00:00.000Z'));
        await scheduler.schedule(new Date('2026-12-03T08:00:01.000Z'));
        await scheduler.schedule(new Date('2026-12-04T08:00:00.000Z'));

        const after = await pool.query<{ count: string }>(`
          SELECT count(*)::text AS count
          FROM pg_inherits
          WHERE inhparent = 'public.realtime_metric_ingest_dedup'::regclass
        `);
        expect(ensureCalls).toBe(2);
        expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
        expect(errors).toEqual([]);
      } finally {
        await pool.end();
      }
    });
  }
);
