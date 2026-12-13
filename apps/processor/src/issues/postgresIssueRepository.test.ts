import { describe, expect, it } from 'vitest';

import { PostgresIssueRepository } from './postgresIssueRepository.js';
import type {
  OpsGeneration,
  OpsRuntimeDatabase
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import type { ErrorClaimToken } from '../jobs/errorSchemaCutover.js';

type Query = <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
const generation: OpsGeneration = { admission: 'open', schemaVersion: 1, epoch: 1n };

function token(envelopeId = 'envelope-1'): ErrorClaimToken {
  const timestamp = new Date('2026-08-22T08:00:00.000Z');
  return {
    envelopeId,
    envelopeTimestamp: timestamp,
    workerId: 'processor-test',
    claimedAt: timestamp,
    schemaVersion: 1,
    epoch: 1n
  };
}

function fencedQuery(query: Query): Query {
  return async <T>(sql: string, parameters?: readonly unknown[]) => {
    if (sql.includes('SELECT admission, schema_version, epoch')) {
      return { rows: [{ admission: 'open', schema_version: 1, epoch: '1' }] as T[] };
    }
    if (sql.includes('SELECT 1 FROM ingest_processing')) return { rows: [{}] as T[] };
    return query<T>(sql, parameters);
  };
}

function transactionalDatabase(query: Query): OpsRuntimeDatabase {
  return {
    query,
    transaction: async <T>(operation: (database: { query: Query }) => Promise<T>) => {
      await query('BEGIN');
      try {
        const result = await operation({ query: fencedQuery(query) });
        await query('COMMIT');
        return result;
      } catch (error) {
        await query('ROLLBACK');
        throw error;
      }
    }
  };
}

describe('PostgresIssueRepository', () => {
  it('binds every issue write to the transaction-scoped connection', async () => {
    const rootQueries: string[] = [];
    const transactionQueries: string[] = [];
    const escapedRootQuery: Query = async (sql) => {
      rootQueries.push(sql);
      throw new Error('An issue write escaped its transaction connection');
    };
    const repository = new PostgresIssueRepository(
      {
        query: escapedRootQuery,
        transaction: async <T>(operation: (database: { query: Query }) => Promise<T>) =>
          operation({ query: fencedQuery(transactionQuery) })
      },
      generation
    );

    async function transactionQuery<T>(sql: string) {
      transactionQueries.push(sql);
      return { rows: [] as T[] };
    }

    await expect(
      repository.withTransaction(token(), async (transaction) =>
        transaction.findIssue('sha256:abc')
      )
    ).resolves.toBeNull();
    expect(rootQueries).toEqual([]);
    expect(transactionQueries).toEqual(
      expect.arrayContaining([expect.stringContaining('FOR UPDATE')])
    );
  });

  it('uses a transaction, locked fingerprint lookup and idempotent affected-user registry', async () => {
    const queries: string[] = [];
    const repository = new PostgresIssueRepository(
      transactionalDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('INSERT INTO error_issues')) {
          return { rows: [{ id: 'fdb575cc-8ff6-4ef7-ae45-0a38d857b1d4' }] as T[] };
        }
        if (sql.includes('INSERT INTO error_events')) {
          return { rows: [{ inserted: true }] as T[] };
        }
        if (sql.includes('INSERT INTO error_issue_affected_users')) {
          return { rows: [{ userReference: 'USR_1' }] as T[] };
        }
        return { rows: [] as T[] };
      }),
      generation
    );

    await repository.withTransaction(token(), async (transaction) => {
      await transaction.findIssue('sha256:abc');
      const created = await transaction.createIssue({
        fingerprint: 'sha256:abc',
        event: {
          eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
          occurredAt: new Date('2026-08-22T08:00:00.000Z'),
          receivedAt: new Date('2026-08-22T08:00:01.000Z'),
          source: 'browser',
          severity: 'medium',
          errorCode: 'STUDENT_LOAD_FAILED',
          exceptionType: 'TypeError',
          safeMessage: 'failed',
          service: 'edutrack-web',
          release: 'release',
          ingestClientId: 'e4eec74b-9dfd-4ba7-9b6a-3689ccbb9d49',
          tags: {},
          breadcrumbs: [],
          stackFrames: []
        }
      });
      await transaction.insertOccurrence({
        issueId: created.issue.id,
        event: {
          eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
          occurredAt: new Date('2026-08-22T08:00:00.000Z'),
          receivedAt: new Date('2026-08-22T08:00:01.000Z'),
          source: 'browser',
          severity: 'medium',
          errorCode: 'STUDENT_LOAD_FAILED',
          exceptionType: 'TypeError',
          safeMessage: 'failed',
          service: 'edutrack-web',
          release: 'release',
          ingestClientId: 'e4eec74b-9dfd-4ba7-9b6a-3689ccbb9d49',
          userRef: 'USR_1',
          tags: {},
          breadcrumbs: [],
          stackFrames: []
        }
      });
    });

    expect(queries).toEqual(
      expect.arrayContaining([
        'BEGIN',
        expect.stringContaining('FOR UPDATE'),
        expect.stringContaining('INSERT INTO error_issues'),
        expect.stringContaining('INSERT INTO error_events'),
        expect.stringContaining('INSERT INTO error_issue_affected_users'),
        'COMMIT'
      ])
    );
  });

  it('marks successfully processed envelopes with a terminal completion time', async () => {
    const queries: string[] = [];
    const repository = new PostgresIssueRepository(
      transactionalDatabase(async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('UPDATE ingest_processing')) {
          return { rows: [{ envelopeId: 'envelope-1' }] as T[] };
        }
        return { rows: [] as T[] };
      }),
      generation
    );

    await repository.withTransaction(token(), (transaction) => transaction.markProcessed(token()));

    expect(queries).toEqual(
      expect.arrayContaining([
        expect.stringContaining('pg_advisory_xact_lock_shared'),
        expect.stringContaining("state = 'processed', processed_at = now(), completed_at = now()")
      ])
    );
  });

  it('maps extended and unexpected sources for error_issues while preserving valid TelemetrySource on error_events', async () => {
    const calls: Array<{ sql: string; parameters?: readonly unknown[] }> = [];
    const repository = new PostgresIssueRepository(
      transactionalDatabase(async <T>(sql: string, parameters?: readonly unknown[]) => {
        calls.push({ sql, parameters });
        if (sql.includes('INSERT INTO error_issues')) {
          return { rows: [{ id: 'fdb575cc-8ff6-4ef7-ae45-0a38d857b1d4' }] as T[] };
        }
        if (sql.includes('INSERT INTO error_events')) {
          return { rows: [{ inserted: true }] as T[] };
        }
        return { rows: [] as T[] };
      }),
      generation
    );

    const baseEvent = {
      eventId: 'EVT_01K3ZABCDEF0123456789ABCDE' as const,
      occurredAt: new Date('2026-08-22T08:00:00.000Z'),
      receivedAt: new Date('2026-08-22T08:00:01.000Z'),
      severity: 'medium' as const,
      errorCode: 'OBJECT_READ_FAILED',
      exceptionType: 'Error',
      safeMessage: 'failed',
      service: 'edutrack-ops-web',
      release: 'release',
      ingestClientId: 'e4eec74b-9dfd-4ba7-9b6a-3689ccbb9d49',
      tags: {},
      breadcrumbs: [],
      stackFrames: [],
      symbolication: 'unavailable' as const
    };

    await repository.withTransaction(token(), async (transaction) => {
      await transaction.createIssue({
        fingerprint: 'sha256:doc',
        event: { ...baseEvent, source: 'document_store' }
      });
      await transaction.insertOccurrence({
        issueId: 'fdb575cc-8ff6-4ef7-ae45-0a38d857b1d4',
        event: { ...baseEvent, source: 'document_store' }
      });
      await transaction.createIssue({
        fingerprint: 'sha256:dep',
        event: { ...baseEvent, source: 'deployment' }
      });
      await transaction.insertOccurrence({
        issueId: 'fdb575cc-8ff6-4ef7-ae45-0a38d857b1d4',
        event: { ...baseEvent, source: 'deployment' }
      });
      await transaction.createIssue({
        fingerprint: 'sha256:unk',
        event: { ...baseEvent, source: 'custom_unknown' as unknown as 'api' }
      });
      await transaction.insertOccurrence({
        issueId: 'fdb575cc-8ff6-4ef7-ae45-0a38d857b1d4',
        event: { ...baseEvent, source: 'custom_unknown' as unknown as 'api' }
      });
    });

    const issueSources = calls
      .filter((c) => c.sql.includes('INSERT INTO error_issues'))
      .map((c) => c.parameters?.[5]);
    const eventSources = calls
      .filter((c) => c.sql.includes('INSERT INTO error_events'))
      .map((c) => c.parameters?.[6]);

    expect(issueSources).toEqual(['database', 'process', 'api']);
    expect(eventSources).toEqual(['document_store', 'deployment', 'api']);
  });
});
