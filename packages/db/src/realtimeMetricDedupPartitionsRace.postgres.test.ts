import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from './migrate.js';

const integrationDatabaseUrl = process.env.OPS_R08_PARTITION_REVIEW_R1_TEST_DATABASE_URL;

if (integrationDatabaseUrl) {
  const target = new URL(integrationDatabaseUrl);
  const databaseName = target.pathname.slice(1);
  if (
    (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') ||
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    !/^orch_codex_r08_partition_review_r1_[a-z0-9_]+$/u.test(databaseName)
  ) {
    throw new Error(
      'OPS_R08_PARTITION_REVIEW_R1_TEST_DATABASE_URL must target an owned R08 partition review DB on port 56471'
    );
  }
}

describe.skipIf(!integrationDatabaseUrl)(
  'R08 metric dedup partition function concurrency (real PostgreSQL)',
  () => {
    it('serializes concurrent ensure calls so both callers succeed', async () => {
      const pool = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
      try {
        await migrateOpsDatabase({
          query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
            const result = await pool.query(sql, [...parameters] as never[]);
            return { rows: result.rows as T[] };
          }
        });

        const failures: unknown[] = [];
        for (let round = 0; round < 10; round += 1) {
          const referenceDate = new Date(Date.UTC(2042, 0, round + 1))
            .toISOString()
            .slice(0, 10);
          const clients = [await pool.connect(), await pool.connect()];
          let arrived = 0;
          let releaseBarrier = () => {};
          const barrier = new Promise<void>((resolve) => {
            releaseBarrier = resolve;
          });
          const ensure = (client: (typeof clients)[number]) => async () => {
            arrived += 1;
            if (arrived === clients.length) releaseBarrier();
            await barrier;
            await client.query(
              'SELECT ensure_realtime_metric_dedup_partitions($1::date)',
              [referenceDate]
            );
          };

          const results = await Promise.allSettled(clients.map((client) => ensure(client)()));
          failures.push(
            ...results
              .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
              .map(({ reason }) => reason)
          );
          for (const client of clients) client.release();
        }

        expect(failures).toEqual([]);
      } finally {
        await pool.end();
      }
    });
  }
);
