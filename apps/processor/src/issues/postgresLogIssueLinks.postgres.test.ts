import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';
import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import { readOpsGeneration, type OpsGeneration } from '../../../../packages/db/src/opsSchemaAdmission.js';
import { PostgresIssueInbox } from '../../../api/src/modules/issues/postgresIssueInbox.js';
import { PostgresIssueRepository } from './postgresIssueRepository.js';
import { processLogRecord } from './processLogRecord.js';

// Real PostgreSQL, OM-25B. Only the shared test cluster and a private orch_om25b_* DB are accepted.
const adminUrl = process.env.OM25B_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.OM25B_TEST_DATABASE_NAME;
if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM25B_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om25b_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM25B_TEST_DATABASE_NAME must match orch_om25b_*');
  }
}
const OWNER_ROLE = 'orch_om25b_owner';
const release = '0123456789abcdef0123456789abcdef01234567';
const requestId = 'REQ_01K3ZABCDEF0123456789ABCDE';

describe.skipIf(!adminUrl)('OM-25B log<->issue relation (real PostgreSQL)', () => {
  let admin: Client;
  let client: Client;
  let generation: OpsGeneration;
  const clientId = randomUUID();
  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await client.query(sql, parameters)).rows as T[];
  const database = {
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
      rows: (await client.query(sql, [...parameters] as never[])).rows as T[]
    }),
    transaction: async <T>(
      work: (db: {
        query: <R>(s: string, p?: readonly unknown[]) => Promise<{ rows: R[] }>;
      }) => Promise<T>
    ) => {
      await client.query('BEGIN');
      try {
        const result = await work(database);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  };
  const logAt = (id: string, over: Partial<LogRecord> = {}): LogRecord => ({
    id,
    occurredAt: '2026-12-09T08:00:00.000Z',
    sourceId: 'nginx-error',
    unit: 'nginx',
    severity: 'error',
    message: 'upstream timed out (110: Connection timed out)',
    requestId,
    release,
    self: false,
    ...over
  });

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER_ROLE]);
    if (role.rowCount === 0) await admin.query(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOLOGIN`);
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${OWNER_ROLE}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    client = new Client({ connectionString: url.toString() });
    await client.connect();
    await client.query(`SET ROLE ${OWNER_ROLE}`);
    await migrateOpsDatabase({ query: database.query });
    generation = await readOpsGeneration(database);
    await q(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name) VALUES ($1, 'om25b-client', 'server', 'api')`,
      [clientId]
    );
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
    await admin?.end();
  });

  it('promoted: production path creates the issue occurrence AND the relation; issue detail and index lookup show it', async () => {
    const repository = new PostgresIssueRepository(database, generation);
    const record = logAt('1'.repeat(64));
    const result = await processLogRecord(
      {
        enabled: true,
        record,
        matchedStructured: null,
        admittedSelfCount: 0,
        receivedAt: new Date('2026-12-09T08:00:01Z'),
        ingestClientId: clientId
      },
      repository
    );
    expect(result).toMatchObject({ kind: 'processed', duplicate: false, relationRecorded: true });
    const rows = await q<{ relation: string; issue_id: string; source_id: string; unit: string }>(
      'SELECT relation, issue_id, source_id, unit FROM log_issue_links WHERE log_id = $1',
      [record.id]
    );
    expect(rows).toEqual([
      {
        relation: 'promoted',
        issue_id: (result as { issueId: string }).issueId,
        source_id: 'nginx-error',
        unit: 'nginx'
      }
    ]);

    const inbox = new PostgresIssueInbox(database);
    const detail = await inbox.detail((result as { issueId: string }).issueId);
    expect(detail!.relatedLogs).toEqual([
      expect.objectContaining({
        logId: record.id,
        relation: 'promoted',
        sourceId: 'nginx-error',
        severity: 'error'
      })
    ]);
    expect(JSON.stringify(detail!.relatedLogs)).not.toContain('timed out'); // no message text in the relation
    expect(await inbox.relationsForLogs([record.id, '9'.repeat(64)])).toEqual([
      expect.objectContaining({
        logId: record.id,
        issueId: (result as { issueId: string }).issueId
      })
    ]);

    // Replay of the same log: same issue, no duplicate occurrence/relation, relation reported as already recorded.
    const replay = await processLogRecord(
      {
        enabled: true,
        record,
        matchedStructured: null,
        admittedSelfCount: 0,
        receivedAt: new Date('2026-12-09T08:00:02Z'),
        ingestClientId: clientId
      },
      repository
    );
    expect(replay).toMatchObject({ kind: 'processed', duplicate: true, relationRecorded: false });
    expect(await q('SELECT 1 FROM log_issue_links WHERE log_id = $1', [record.id])).toHaveLength(1);
    expect(
      await q('SELECT 1 FROM error_events WHERE issue_id = $1', [
        (result as { issueId: string }).issueId
      ])
    ).toHaveLength(1);
  });

  it('race: the same log handled on two connections at once yields one occurrence and one relation', async () => {
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    const second = new Client({ connectionString: url.toString() });
    await second.connect();
    await second.query(`SET ROLE ${OWNER_ROLE}`);
    const secondDatabase = {
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await second.query(sql, [...parameters] as never[])).rows as T[]
      }),
      transaction: async <T>(
        work: (db: {
          query: <R>(s: string, p?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) => {
        await second.query('BEGIN');
        try {
          const result = await work(secondDatabase);
          await second.query('COMMIT');
          return result;
        } catch (error) {
          await second.query('ROLLBACK');
          throw error;
        }
      }
    };
    try {
      const record = logAt('6'.repeat(64), {
        message: 'race: disk quota exceeded',
        sourceId: 'journal-race',
        unit: 'race-unit.service'
      });
      const run = (repo: PostgresIssueRepository) =>
        processLogRecord(
          {
            enabled: true,
            record,
            matchedStructured: null,
            admittedSelfCount: 0,
            receivedAt: new Date('2026-12-09T08:05:00Z'),
            ingestClientId: clientId
          },
          repo
        );
      const results = await Promise.all([
        run(new PostgresIssueRepository(database, generation)),
        run(new PostgresIssueRepository(secondDatabase, generation))
      ]);
      expect(results.map((r) => (r as { duplicate: boolean }).duplicate).sort()).toEqual([
        false,
        true
      ]);
      const issueId = (results[0] as { issueId: string }).issueId;
      expect(await q('SELECT 1 FROM log_issue_links WHERE log_id = $1', [record.id])).toHaveLength(
        1
      );
      expect(await q('SELECT 1 FROM error_events WHERE issue_id = $1', [issueId])).toHaveLength(1);
      expect(
        await q<{ occurrence_count: string }>(
          'SELECT occurrence_count FROM error_issues WHERE id = $1',
          [issueId]
        )
      ).toEqual([{ occurrence_count: '1' }]);
    } finally {
      await second.end();
    }
  });

  it('merged: relation resolves the issue from the stored structured event; unknown event records nothing', async () => {
    const repository = new PostgresIssueRepository(database, generation);
    const issueId = randomUUID();
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, status, first_seen_at, last_seen_at)
       VALUES ($1, 'fp-merged', 'merged', 'api', 'high', 'new', now(), now())`,
      [issueId]
    );
    const eventId = 'EVT_01K3ZABCDEF0123456789ABCDE';
    await q(
      `INSERT INTO error_events (id, occurred_at, received_at, event_id, issue_id, ingest_client_id, source, severity, request_id, safe_message)
       VALUES ($1, now(), now(), $2, $3, $4, 'api', 'high', $5, 'boom')`,
      [randomUUID(), eventId, issueId, clientId, requestId]
    );
    const record = logAt('2'.repeat(64));
    const input = (matchedEventId: string, id = record.id) => ({
      enabled: true,
      record: { ...record, id },
      matchedStructured: { eventId: matchedEventId, requestId, fingerprint: 'sha256:abc', release },
      logFingerprint: 'sha256:abc',
      admittedSelfCount: 0,
      receivedAt: new Date()
    });
    const merged = await processLogRecord(input(eventId), repository);
    expect(merged).toEqual({ kind: 'link', eventId, relationRecorded: true });
    expect(
      await q('SELECT relation, issue_id FROM log_issue_links WHERE log_id = $1', [record.id])
    ).toEqual([{ relation: 'merged', issue_id: issueId }]);
    // No second occurrence was written for a merged log.
    expect(await q('SELECT 1 FROM error_events WHERE issue_id = $1', [issueId])).toHaveLength(1);

    const unknown = await processLogRecord(
      input('EVT_01K3ZZZZZZZZZZZZZZZZZZZZZZ', '3'.repeat(64)),
      repository
    );
    expect(unknown).toMatchObject({ kind: 'link', relationRecorded: false });
    expect(
      await q('SELECT 1 FROM log_issue_links WHERE log_id = $1', ['3'.repeat(64)])
    ).toHaveLength(0);
  });

  it('constraints: bad log id / relation / severity are rejected; an issue with relations cannot be deleted', async () => {
    const issueId = randomUUID();
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, status, first_seen_at, last_seen_at)
       VALUES ($1, 'fp-constraints', 'c', 'api', 'high', 'new', now(), now())`,
      [issueId]
    );
    const insert = (logId: string, relation: string, severity: string) =>
      client.query(
        `INSERT INTO log_issue_links (log_id, relation, issue_id, event_id, source_id, unit, severity, occurred_at, policy_version)
         VALUES ($1, $2, $3, 'EVT_1', 's', 'u', $4, now(), 'v1')`,
        [logId, relation, issueId, severity]
      );
    for (const args of [
      ['XYZ', 'promoted', 'error'],
      ['4'.repeat(64), 'other', 'error'],
      ['4'.repeat(64), 'promoted', 'loud']
    ] as const) {
      await client.query('BEGIN');
      await expect(insert(...args)).rejects.toThrow();
      await client.query('ROLLBACK');
    }
    await insert('5'.repeat(64), 'promoted', 'error');
    await client.query('BEGIN');
    await expect(
      client.query('DELETE FROM error_issues WHERE id = $1', [issueId])
    ).rejects.toThrow();
    await client.query('ROLLBACK');
  });
});
