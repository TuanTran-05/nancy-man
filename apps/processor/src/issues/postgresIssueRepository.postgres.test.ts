import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TelemetryEnvelopeV1 } from '../../../../packages/contracts/src/telemetry.js';
import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import {
  readOpsGeneration,
  type OpsRuntimeDatabase
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import { PostgresIngestStore } from '../../../api/src/modules/ingest/postgresIngestStore.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import { runProcessorOnce } from '../index.js';
import { PostgresProcessorQueue } from '../queue/postgresProcessorQueue.js';
import { PostgresIssueRepository } from './postgresIssueRepository.js';

const adminUrl = process.env.ISSUE_SOURCE_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.ISSUE_SOURCE_TEST_DATABASE_NAME;
const ownerRole = 'orch_issue_source_owner';

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('ISSUE_SOURCE_TEST_ADMIN_URL must target 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('ISSUE_SOURCE_TEST_DATABASE_NAME must match orch_*');
  }
}

function envelope(input: {
  eventId: `EVT_${string}`;
  idempotencyKey: string;
  source: TelemetryEnvelopeV1['source'];
  code: string;
}): TelemetryEnvelopeV1 {
  return {
    schemaVersion: 1,
    eventId: input.eventId,
    idempotencyKey: input.idempotencyKey,
    capturedAt: new Date().toISOString(),
    source: input.source,
    level: 'error',
    error: {
      name: 'Error',
      code: input.code,
      safeMessage: `Failure for ${input.code}`
    },
    context: {
      release: '0123456789abcdef0123456789abcdef01234567',
      service: 'edutrack-ops-web',
      environment: 'production'
    }
  };
}

describe.skipIf(!adminUrl)(
  'PostgresIssueRepository source check normalization (real PostgreSQL)',
  () => {
    let admin: Client;
    let owner: Client;
    let pool: Pool;
    let database: OpsRuntimeDatabase;
    const ingestClientId = randomUUID();

    const query = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
      (await owner.query(sql, parameters)).rows as T[];

    beforeAll(async () => {
      admin = new Client({ connectionString: adminUrl });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      const found = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [ownerRole]);
      if (found.rowCount === 0) await admin.query(`CREATE ROLE ${ownerRole} NOSUPERUSER NOLOGIN`);
      await admin.query(`CREATE DATABASE ${databaseName} OWNER ${ownerRole}`);
      const url = new URL(adminUrl!);
      url.pathname = `/${databaseName}`;
      owner = new Client({ connectionString: url.toString() });
      await owner.connect();
      await owner.query(`SET ROLE ${ownerRole}`);
      pool = new Pool({ connectionString: url.toString(), max: 4 });
      database = createPoolDatabase({
        query: async <T>(sql: string, parameters?: readonly unknown[]) =>
          pool.query<T>(sql, parameters as unknown[]),
        connect: async () => {
          const client = await pool.connect();
          await client.query(`SET ROLE ${ownerRole}`);
          return client;
        }
      });
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
          rows: (await owner.query(sql, [...parameters])).rows as T[]
        })
      });
      await query(
        `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
         VALUES ($1, 'issue-source-client', 'server', 'edutrack-ops-web')`,
        [ingestClientId]
      );
    }, 120_000);

    afterAll(async () => {
      await pool?.end();
      await owner?.end();
      await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin?.query(`DROP ROLE IF EXISTS ${ownerRole}`).catch(() => undefined);
      await admin?.end();
    }, 120_000);

    it('persists issues and occurrences for document_store, deployment, and unexpected payload sources without violating error_issues_source_check', async () => {
      const store = new PostgresIngestStore(database);
      const generation = await readOpsGeneration({ query: database.query });
      const queue = new PostgresProcessorQueue(database, generation);
      const repository = new PostgresIssueRepository(database, generation);

      const cases: Array<{
        eventId: `EVT_${string}`;
        idempotencyKey: string;
        ingestSource: TelemetryEnvelopeV1['source'];
        payloadSource: TelemetryEnvelopeV1['source'];
        code: string;
        expectedIssueSource: string;
        expectedEventSource: string;
      }> = [
        {
          eventId: 'EVT_01K3ZABCDEF0123456789ABCD1',
          idempotencyKey: 'idem-doc-store-0001',
          ingestSource: 'document_store',
          payloadSource: 'document_store',
          code: 'OBJECT_READ_FAILED',
          expectedIssueSource: 'database',
          expectedEventSource: 'document_store'
        },
        {
          eventId: 'EVT_01K3ZABCDEF0123456789ABCD2',
          idempotencyKey: 'idem-deployment-0001',
          ingestSource: 'deployment',
          payloadSource: 'deployment',
          code: 'DEPLOY_HOOK_FAILED',
          expectedIssueSource: 'process',
          expectedEventSource: 'deployment'
        },
        {
          eventId: 'EVT_01K3ZABCDEF0123456789ABCD3',
          idempotencyKey: 'idem-unexpected-0001',
          ingestSource: 'api',
          payloadSource: 'unexpected_source' as unknown as TelemetryEnvelopeV1['source'],
          code: 'UNEXPECTED_SOURCE_ERROR',
          expectedIssueSource: 'api',
          expectedEventSource: 'api'
        }
      ];

      for (const testCase of cases) {
        const receivedAt = new Date();
        await store.insertRaw({
          id: randomUUID(),
          receivedAt,
          ingestClientId,
          idempotencyKey: testCase.idempotencyKey,
          eventId: testCase.eventId,
          source: testCase.ingestSource,
          payload: {
            envelope: envelope({
              eventId: testCase.eventId,
              idempotencyKey: testCase.idempotencyKey,
              source: testCase.payloadSource,
              code: testCase.code
            })
          },
          payloadHash: 'a'.repeat(64),
          redacted: false
        });
      }

      for (let index = 0; index < cases.length; index += 1) {
        const result = await runProcessorOnce({
          workerId: 'issue-source-worker',
          queue,
          repository,
          telemetry: {
            captureException: (error) => {
              throw error;
            }
          }
        });
        expect(result).toEqual({ processed: true });
      }

      const issues = await query<{ error_code: string; source: string; occurrence_count: string }>(
        `SELECT error_code, source, occurrence_count FROM error_issues ORDER BY error_code`
      );
      expect(issues).toEqual([
        { error_code: 'DEPLOY_HOOK_FAILED', source: 'process', occurrence_count: '1' },
        { error_code: 'OBJECT_READ_FAILED', source: 'database', occurrence_count: '1' },
        { error_code: 'UNEXPECTED_SOURCE_ERROR', source: 'api', occurrence_count: '1' }
      ]);

      const events = await query<{ error_code: string; source: string }>(
        `SELECT error_code, source FROM error_events ORDER BY error_code`
      );
      expect(events).toEqual([
        { error_code: 'DEPLOY_HOOK_FAILED', source: 'deployment' },
        { error_code: 'OBJECT_READ_FAILED', source: 'document_store' },
        { error_code: 'UNEXPECTED_SOURCE_ERROR', source: 'api' }
      ]);
    });
  }
);
