import { describe, expect, it } from 'vitest';
import type {
  OpsGeneration,
  OpsRuntimeDatabase
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import type { ErrorClaimToken } from '../jobs/errorSchemaCutover.js';

import { PostgresProcessorQueue } from './postgresProcessorQueue.js';

const generation: OpsGeneration = { admission: 'open', schemaVersion: 1, epoch: 1n };

function token(envelopeId = 'env-1'): ErrorClaimToken {
  const timestamp = new Date('2026-08-22T08:00:00.000Z');
  return {
    envelopeId,
    envelopeTimestamp: timestamp,
    workerId: 'processor-1',
    claimedAt: timestamp,
    schemaVersion: 1,
    epoch: 1n
  };
}

function fencedDatabase(query: OpsRuntimeDatabase['query']): OpsRuntimeDatabase {
  return {
    query,
    transaction: async (operation) =>
      operation({
        query: async <T>(sql: string, parameters?: readonly unknown[]) => {
          if (sql.includes('SELECT admission, schema_version, epoch')) {
            return { rows: [{ admission: 'open', schema_version: 1, epoch: '1' }] as T[] };
          }
          if (sql.includes('SELECT 1 FROM ingest_processing')) return { rows: [{}] as T[] };
          return query<T>(sql, parameters);
        }
      })
  };
}

describe('PostgresProcessorQueue', () => {
  it('claims one ready raw envelope with SKIP LOCKED and carries its ingest identity to the processor', async () => {
    const queries: string[] = [];
    const queue = new PostgresProcessorQueue(
      fencedDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('UPDATE ingest_processing AS processing')) {
          return {
            rows: [
              {
                envelopeId: 'env-1',
                envelopeTimestamp: new Date('2026-08-22T08:00:00.000Z'),
                receivedAt: new Date('2026-08-22T08:00:00.000Z'),
                ingestClientId: 'e4eec74b-9dfd-4ba7-9b6a-3689ccbb9d49',
                claimedAt: new Date('2026-08-22T08:00:01.000Z'),
                payload: {
                  envelope: {
                    schemaVersion: 1,
                    eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
                    idempotencyKey: 'idem-0123456789abcdef',
                    capturedAt: '2026-08-22T08:00:00.000Z',
                    source: 'api',
                    level: 'error',
                    error: { name: 'Error', code: 'SERVER_EXCEPTION', safeMessage: 'failed' },
                    context: {
                      release: 'release',
                      service: 'edutrack-api',
                      environment: 'production'
                    }
                  }
                }
              }
            ] as T[]
          };
        }
        return { rows: [] as T[] };
      }),
      generation
    );

    await expect(
      queue.claimNext('processor-1', new Date('2026-08-22T08:00:01.000Z'))
    ).resolves.toMatchObject({
      envelopeId: 'env-1',
      ingestClientId: 'e4eec74b-9dfd-4ba7-9b6a-3689ccbb9d49',
      envelope: { eventId: 'EVT_01K3ZABCDEF0123456789ABCDE' }
    });
    const claimQuery = queries.find((sql) =>
      sql.includes('UPDATE ingest_processing AS processing')
    );
    expect(claimQuery).toContain('FOR UPDATE OF processing SKIP LOCKED');
    expect(claimQuery).toContain("SET state = 'claimed'");
  });

  it('returns a claimed envelope to retry with a bounded next attempt', async () => {
    const queries: string[] = [];
    const queue = new PostgresProcessorQueue(
      fencedDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('UPDATE ingest_processing'))
          return { rows: [{ envelopeId: 'env-1' }] as T[] };
        return { rows: [] as T[] };
      }),
      generation
    );

    await queue.markRetry(token(), new Date('2026-08-22T08:00:00.000Z'));
    const retryQuery = queries.find((sql) => sql.includes('SET state = CASE'));
    expect(retryQuery).toContain('attempt_count = attempt_count + 1');
    expect(retryQuery).toContain("'dead_lettered'");
  });

  it('casts the claim release clock before subtracting an interval', async () => {
    const queries: string[] = [];
    const queue = new PostgresProcessorQueue(
      fencedDatabase(async <T>(sql: string) => {
        queries.push(sql);
        return { rows: [] as T[] };
      }),
      generation
    );

    await queue.releaseExpiredClaims(new Date('2026-08-22T08:00:00.000Z'));
    expect(
      queries.find((sql) => sql.includes('claimed_at < $1::timestamptz - INTERVAL'))
    ).toBeTruthy();
  });

  it('atomically records a terminal processing failure in the dead-letter queue', async () => {
    const queries: string[] = [];
    const database: OpsRuntimeDatabase = {
      query: async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes("SET state = 'dead_lettered'")) {
          return { rows: [{ envelopeId: 'env-1' }] as T[] };
        }
        return { rows: [] as T[] };
      },
      transaction: async <T>(
        operation: (transaction: { query: typeof database.query }) => Promise<T>
      ) =>
        operation({
          query: async <R>(sql: string, parameters?: readonly unknown[]) => {
            if (sql.includes('SELECT admission, schema_version, epoch')) {
              return { rows: [{ admission: 'open', schema_version: 1, epoch: '1' }] as R[] };
            }
            if (sql.includes('SELECT 1 FROM ingest_processing')) return { rows: [{}] as R[] };
            return database.query<R>(sql, parameters);
          }
        })
    };
    const queue = new PostgresProcessorQueue(database, generation);

    await queue.deadLetter({
      claimToken: token(),
      envelope: {
        schemaVersion: 1,
        eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
        idempotencyKey: 'idem-0123456789abcdef',
        capturedAt: '2026-09-04T00:00:00.000Z',
        source: 'api',
        level: 'error',
        error: { name: 'Error', code: 'SERVER_EXCEPTION', safeMessage: 'failed' },
        context: { release: 'release', service: 'edutrack-api', environment: 'production' }
      },
      attemptCount: 5,
      now: new Date('2026-09-04T00:00:00.000Z'),
      failureCode: 'PROCESSING_FAILED'
    });

    const transition = queries.find((sql) => sql.includes("SET state = 'dead_lettered'"));
    const deadLetterInsert = queries.find((sql) => sql.includes('INSERT INTO ingest_dead_letters'));
    expect(transition).toContain('completed_at');
    expect(deadLetterInsert).toContain('retry_count');
  });
});
