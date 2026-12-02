import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from './migrate.js';

const integrationDatabaseUrl = process.env.OPS_MIGRATION_TEST_DATABASE_URL;

if (integrationDatabaseUrl) {
  const target = new URL(integrationDatabaseUrl);
  const databaseName = target.pathname.slice(1);
  if (
    target.protocol !== 'postgres:' && target.protocol !== 'postgresql:'
  ) {
    throw new Error('OPS_MIGRATION_TEST_DATABASE_URL must use PostgreSQL');
  }
  if (
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    !/^orch_codex_r08_t1_[a-z0-9_]+$/u.test(databaseName)
  ) {
    throw new Error('OPS_MIGRATION_TEST_DATABASE_URL must target the owned R08-T1 test DB');
  }
}

describe.skipIf(!integrationDatabaseUrl)('R08-T1 daily dedup partitions (real PostgreSQL)', () => {
  it('creates and routes inserts to the correct UTC date partitions', async () => {
    const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
    try {
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          const result = await pool.query(sql, [...parameters] as never[]);
          return { rows: result.rows as T[] };
        }
      });

      const referenceDate = '2042-03-15';
      await pool.query('SELECT ensure_realtime_metric_dedup_partitions($1::date)', [referenceDate]);

      const expectedPartitionNames = Array.from({ length: 10 }, (_, index) => {
        const date = new Date(`${referenceDate}T00:00:00.000Z`);
        date.setUTCDate(date.getUTCDate() + index - 2);
        const suffix = [
          date.getUTCFullYear().toString().padStart(4, '0'),
          (date.getUTCMonth() + 1).toString().padStart(2, '0'),
          date.getUTCDate().toString().padStart(2, '0')
        ].join('');
        return `realtime_metric_ingest_dedup_${suffix}`;
      });
      const partitions = await pool.query<{ partitionName: string }>(`
        SELECT child.relname AS "partitionName"
        FROM pg_inherits AS inheritance
        JOIN pg_class AS parent ON parent.oid = inheritance.inhparent
        JOIN pg_class AS child ON child.oid = inheritance.inhrelid
        WHERE parent.oid = 'public.realtime_metric_ingest_dedup'::regclass
      `);
      const referenceYearPartitions = partitions.rows
        .map(({ partitionName }) => partitionName)
        .filter((partitionName) => partitionName.startsWith('realtime_metric_ingest_dedup_2042'))
        .sort();
      expect(referenceYearPartitions).toEqual([...expectedPartitionNames].sort());

      const ingestClientId = randomUUID();
      await pool.query(
        `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
         VALUES ($1, $2, 'browser', 'r08-t1-test')`,
        [ingestClientId, `r08-t1-${randomUUID()}`]
      );
      await pool.query(
        `INSERT INTO realtime_metric_ingest_dedup
           (bucket_date, ingest_client_id, idempotency_key, payload_hash)
         VALUES
           ($1::date, $2, 'test-key-day-one', repeat('a', 64)),
           ($3::date, $2, 'test-key-day-two', repeat('b', 64))`,
        [referenceDate, ingestClientId, '2042-03-16']
      );

      const inserted = await pool.query<{
        bucketDate: string;
        partitionName: string;
      }>(`
        SELECT to_char(dedup.bucket_date, 'YYYY-MM-DD') AS "bucketDate",
               child.relname AS "partitionName"
        FROM realtime_metric_ingest_dedup AS dedup
        JOIN pg_class AS child ON child.oid = dedup.tableoid
        WHERE dedup.ingest_client_id = $1
        ORDER BY dedup.bucket_date
      `, [ingestClientId]);
      expect(inserted.rows).toEqual([
        {
          bucketDate: '2042-03-15',
          partitionName: 'realtime_metric_ingest_dedup_20420315'
        },
        {
          bucketDate: '2042-03-16',
          partitionName: 'realtime_metric_ingest_dedup_20420316'
        }
      ]);
    } finally {
      await pool.end();
    }
  });
});
