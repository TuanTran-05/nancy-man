import { describe, expect, it } from 'vitest';

import { PostgresMetricDedupPartitionScheduler } from './postgresMetricDedupPartitionScheduler.js';

describe('PostgresMetricDedupPartitionScheduler', () => {
  it('ensures current-date partitions once per day through the notifier poll loop', async () => {
    const queries: string[] = [];
    const errors: unknown[] = [];
    const scheduler = new PostgresMetricDedupPartitionScheduler({
      database: {
        query: async <T>(sql: string) => {
          queries.push(sql);
          return { rows: [] as T[] };
        }
      },
      onError: (error) => errors.push(error)
    });

    await scheduler.schedule(new Date('2026-12-03T10:00:00.000Z'));
    await scheduler.schedule(new Date('2026-12-03T10:00:01.000Z'));
    await scheduler.schedule(new Date('2026-12-04T00:00:00.000Z'));

    expect(queries).toEqual([
      'SELECT ensure_realtime_metric_dedup_partitions(current_date)',
      'SELECT ensure_realtime_metric_dedup_partitions(current_date)'
    ]);
    expect(errors).toEqual([]);
  });

  it('reports an ensure failure and retries after the cooldown', async () => {
    const queries: string[] = [];
    const errors: unknown[] = [];
    const failure = new Error('database unavailable');
    const scheduler = new PostgresMetricDedupPartitionScheduler({
      database: {
        query: async <T>(sql: string) => {
          queries.push(sql);
          if (queries.length === 1) throw failure;
          return { rows: [] as T[] };
        }
      },
      onError: (error) => errors.push(error),
      retryIntervalMs: 60_000
    });

    await scheduler.schedule(new Date('2026-12-03T10:00:00.000Z'));
    await scheduler.schedule(new Date('2026-12-03T10:00:30.000Z'));
    await scheduler.schedule(new Date('2026-12-03T10:01:00.000Z'));

    expect(queries).toHaveLength(2);
    expect(errors).toEqual([failure]);
  });
});
