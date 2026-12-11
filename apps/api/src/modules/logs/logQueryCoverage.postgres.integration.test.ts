import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { PostgresLogQueryRepository } from './logQueryRepository.js';

// Isolated test cluster only: OM29C_TEST_ADMIN_URL=postgres://deploy@127.0.0.1:56471/postgres
// OM29C_TEST_DATABASE_NAME=orch_om29c_r1_fix
const adminUrl = process.env.OM29C_TEST_ADMIN_URL;
const databaseName = process.env.OM29C_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM29C_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om29c_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM29C_TEST_DATABASE_NAME must match orch_om29c_*');
  }
}

describe.skipIf(!adminUrl)('OM-29C log coverage (isolated PostgreSQL)', () => {
  let admin: Client;
  let pool: Pool;
  let databaseUrl: string;
  let databaseCreated = false;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
    if (existing.rowCount !== 0) throw new Error('OM29C_TEST_DATABASE_ALREADY_EXISTS');
    await admin.query(`CREATE DATABASE ${databaseName}`);
    databaseCreated = true;

    const target = new URL(adminUrl!);
    target.pathname = `/${databaseName}`;
    databaseUrl = target.toString();
    const setupClient = new Client({ connectionString: databaseUrl });
    await setupClient.connect();
    await setupClient.query(`
      CREATE TABLE logagent_cursors (
        source_id text PRIMARY KEY,
        acked_at timestamptz NOT NULL
      );
      CREATE TABLE log_gaps (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        source_id text NOT NULL,
        observed_at timestamptz NOT NULL,
        count integer NULL,
        reason text NOT NULL
      );
    `);
    await setupClient.end();
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
    if (databaseCreated) {
      await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`).catch(() => undefined);
    }
    await admin?.end();
  });

  it('returns partial unknown coverage for a manifest source with no persisted rows', async () => {
    const repository = new PostgresLogQueryRepository(
      createPoolDatabase(pool as never),
      undefined,
      ['never-ingested']
    );

    await expect(repository.queryCoverage(new AbortController().signal)).resolves.toEqual([
      {
        sourceId: 'never-ingested',
        lastIngestedAt: null,
        lagSeconds: null,
        droppedCount: null,
        gapCount: 0,
        partial: true,
        reason: 'cursor-unavailable'
      }
    ]);
  });

  it('cancels a coverage statement blocked on a table lock within its statement timeout', async () => {
    const blocker = new Client({ connectionString: databaseUrl });
    await blocker.connect();
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE logagent_cursors IN ACCESS EXCLUSIVE MODE');
    const repository = new PostgresLogQueryRepository(
      createPoolDatabase(pool as never),
      undefined,
      ['never-ingested']
    );
    const startedAt = Date.now();
    const releaseLock = setTimeout(() => {
      void blocker.query('ROLLBACK').catch(() => undefined);
    }, 5_300);

    try {
      await expect(repository.queryCoverage(new AbortController().signal)).rejects.toMatchObject({
        code: '57014'
      });
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      clearTimeout(releaseLock);
      await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end();
    }
  }, 10_000);
});
