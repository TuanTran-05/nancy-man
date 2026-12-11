import { describe, expect, it } from 'vitest';

import { PostgresIngestStore } from './postgresIngestStore.js';
import { createRealtimeMetricsSummary } from './realtimeMetricsSummary.testSupport.js';

const record = {
  id: '8d771951-51be-451a-9c34-c77e32a7303d',
  receivedAt: new Date('2026-08-22T08:00:00.000Z'),
  ingestClientId: 'e4eec74b-9dfd-4ba7-9b6a-3689ccbb9d49',
  idempotencyKey: 'idem-0123456789abcdef',
  eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
  source: 'browser',
  payload: { envelope: { schemaVersion: 1 } },
  payloadHash: 'a'.repeat(64),
  redacted: false
};

function metricsRecord(receivedAt = new Date('2026-08-24T00:00:01.000Z')) {
  const summary = createRealtimeMetricsSummary();
  return {
    ingestClientId: record.ingestClientId,
    idempotencyKey: summary.idempotencyKey,
    payloadHash: 'b'.repeat(64),
    receivedAt,
    summary,
    roleBucket: 'admin' as const,
    authenticatedContext: true
  };
}

type Query = <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;

function admissionAwareQuery(query: Query): Query {
  return async <T>(sql: string, parameters?: readonly unknown[]) => {
    if (sql.includes('SELECT admission, schema_version, epoch')) {
      return {
        rows: [{ admission: 'open', schema_version: 1, epoch: '1' }] as T[]
      };
    }
    return query<T>(sql, parameters);
  };
}

function transactionalDatabase(query: Query) {
  return {
    query,
    transaction: async <T>(operation: (database: { query: Query }) => Promise<T>) => {
      await query('BEGIN');
      try {
        const result = await operation({ query: admissionAwareQuery(query) });
        await query('COMMIT');
        return result;
      } catch (error) {
        await query('ROLLBACK');
        throw error;
      }
    }
  };
}

describe('PostgreSQL ingest store', () => {
  it('keeps idempotency, raw-envelope, and processing writes on one transaction connection', async () => {
    const rootQueries: string[] = [];
    const transactionQueries: string[] = [];
    let transactions = 0;
    const escapedRootQuery: Query = async (sql) => {
      rootQueries.push(sql);
      throw new Error('A transaction write escaped its dedicated connection');
    };
    const store = new PostgresIngestStore({
      query: escapedRootQuery,
      transaction: async <T>(operation: (database: { query: Query }) => Promise<T>) => {
        transactions += 1;
        return operation({ query: admissionAwareQuery(storeQuery) });
      }
    });

    async function storeQuery<T>(sql: string) {
      transactionQueries.push(sql);
      if (sql.includes('INSERT INTO ingest_idempotency')) {
        return { rows: [{ eventId: record.eventId, payloadHash: record.payloadHash }] as T[] };
      }
      return { rows: [] as T[] };
    }

    await expect(store.insertRaw(record)).resolves.toEqual({ duplicate: false });
    expect(transactions).toBe(1);
    expect(rootQueries).toEqual([]);
    expect(transactionQueries).toEqual(
      expect.arrayContaining([
        expect.stringContaining('INSERT INTO ingest_idempotency'),
        expect.stringContaining('INSERT INTO ingest_envelopes'),
        expect.stringContaining('INSERT INTO ingest_processing')
      ])
    );
  });

  it('commits idempotency, append-only raw envelope and processing state atomically', async () => {
    const queries: string[] = [];
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('INSERT INTO ingest_idempotency')) {
          return { rows: [{ eventId: record.eventId, payloadHash: record.payloadHash }] as T[] };
        }
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertRaw(record)).resolves.toEqual({ duplicate: false });
    expect(queries).toEqual(
      expect.arrayContaining([
        'BEGIN',
        expect.stringContaining('INSERT INTO ingest_idempotency'),
        expect.stringContaining('INSERT INTO ingest_envelopes'),
        expect.stringContaining('INSERT INTO ingest_processing'),
        'COMMIT'
      ])
    );
  });

  it('does not insert a second raw envelope after an idempotent retry', async () => {
    const queries: string[] = [];
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('INSERT INTO ingest_idempotency')) {
          return { rows: [] as T[] };
        }
        if (sql.includes('SELECT event_id AS')) {
          return { rows: [{ eventId: record.eventId, payloadHash: record.payloadHash }] as T[] };
        }
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertRaw(record)).resolves.toEqual({ duplicate: true });
    expect(queries.join('\n')).not.toContain('INSERT INTO ingest_envelopes');
    expect(queries.at(-1)).toBe('COMMIT');
  });

  it('inserts metrics dedup and rollup atomically without writing legacy error-ingest tables', async () => {
    const queries: string[] = [];
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('INSERT INTO realtime_metric_ingest_dedup')) {
          return { rows: [{ payloadHash: metricsRecord().payloadHash }] as T[] };
        }
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertMetricsSummary(metricsRecord())).resolves.toEqual({ duplicate: false });
    expect(queries).toEqual(
      expect.arrayContaining([
        'BEGIN',
        expect.stringContaining('INSERT INTO realtime_metric_ingest_dedup'),
        expect.stringContaining('INSERT INTO realtime_browser_metric_buckets'),
        'COMMIT'
      ])
    );
    expect(queries.join('\n')).not.toMatch(/ingest_idempotency|ingest_envelopes|ingest_processing|error_issues/);
    expect(queries.find((sql) => sql.includes('INSERT INTO realtime_browser_metric_buckets'))).toContain(
      'ON CONFLICT'
    );
  });

  it('ensures a missing metrics dedup partition and retries the insert once', async () => {
    const queries: Array<{ sql: string; parameters?: readonly unknown[] }> = [];
    const input = metricsRecord();
    let insertAttempts = 0;
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string, parameters?: readonly unknown[]) => {
        queries.push({ sql, parameters });
        if (sql.includes('INSERT INTO realtime_metric_ingest_dedup')) {
          insertAttempts += 1;
          if (insertAttempts === 1) {
            throw Object.assign(
              new Error('no partition of relation "realtime_metric_ingest_dedup" found for row'),
              { code: '23514' }
            );
          }
          return { rows: [{ payloadHash: input.payloadHash }] as T[] };
        }
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertMetricsSummary(input)).resolves.toEqual({ duplicate: false });

    expect(insertAttempts).toBe(2);
    expect(queries.map(({ sql }) => sql)).toEqual(
      expect.arrayContaining([
        'SAVEPOINT realtime_metric_dedup_partition_retry',
        'ROLLBACK TO SAVEPOINT realtime_metric_dedup_partition_retry',
        expect.stringContaining('SELECT ensure_realtime_metric_dedup_partitions($1::date)'),
        'RELEASE SAVEPOINT realtime_metric_dedup_partition_retry'
      ])
    );
    const ensure = queries.find(({ sql }) => sql.includes('ensure_realtime_metric_dedup_partitions'));
    expect(ensure?.parameters).toEqual(['2026-08-23']);
  });

  it('does not repair unrelated check violations from the dedup insert', async () => {
    const queries: string[] = [];
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('INSERT INTO realtime_metric_ingest_dedup')) {
          throw Object.assign(new Error('new row violates check constraint'), { code: '23514' });
        }
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertMetricsSummary(metricsRecord())).rejects.toThrow(
      'new row violates check constraint'
    );
    expect(queries.some((sql) => sql.includes('ensure_realtime_metric_dedup_partitions'))).toBe(
      false
    );
  });

  it('rejects a metrics counter without a SQL mapping before writing', async () => {
    const queries: string[] = [];
    const input = metricsRecord();
    Object.assign(input.summary.summary.counters, { unmappedCounter: 1 });
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string) => {
        queries.push(sql);
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertMetricsSummary(input)).rejects.toThrow(
      'Invalid realtime metrics counter mapping'
    );
    expect(queries).toEqual([]);
  });

  it('deduplicates metrics by the summary UTC date when the retry arrives after midnight', async () => {
    const queries: Array<{ sql: string; parameters?: readonly unknown[] }> = [];
    const input = metricsRecord(new Date('2026-08-24T00:00:01.000Z'));
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string, parameters?: readonly unknown[]) => {
        queries.push({ sql, parameters });
        if (sql.includes('INSERT INTO realtime_metric_ingest_dedup')) {
          return { rows: [] as T[] };
        }
        if (sql.includes('SELECT payload_hash')) {
          return { rows: [{ payloadHash: input.payloadHash }] as T[] };
        }
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertMetricsSummary(input)).resolves.toEqual({ duplicate: true });
    const dedupInsert = queries.find(({ sql }) => sql.includes('INSERT INTO realtime_metric_ingest_dedup'));
    expect(dedupInsert?.parameters?.[0]).toBe('2026-08-23');
    expect(queries.some(({ sql }) => sql.includes('INSERT INTO realtime_browser_metric_buckets'))).toBe(
      false
    );
    expect(queries.at(-1)?.sql).toBe('COMMIT');
  });

  it('rejects a metrics idempotency replay with a different payload hash', async () => {
    const input = metricsRecord();
    const store = new PostgresIngestStore(
      transactionalDatabase(async <T>(sql: string) => {
        if (sql.includes('INSERT INTO realtime_metric_ingest_dedup')) return { rows: [] as T[] };
        if (sql.includes('SELECT payload_hash')) {
          return { rows: [{ payloadHash: 'c'.repeat(64) }] as T[] };
        }
        return { rows: [] as T[] };
      })
    );

    await expect(store.insertMetricsSummary(input)).rejects.toThrow(
      'The idempotency key was previously used with a different event payload'
    );
  });
});
