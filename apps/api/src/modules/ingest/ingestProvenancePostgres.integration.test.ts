import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../../packages/db/src/migrate.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { PostgresIngestStore } from './postgresIngestStore.js';

const databaseUrl = process.env.OM51_INGEST_PROVENANCE_TEST_DATABASE_URL;

if (databaseUrl) {
  const target = new URL(databaseUrl);
  if (
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    !/^orch_om51_[a-f0-9]{12}$/u.test(target.pathname.slice(1))
  ) {
    throw new Error('OM51 test database must be an owned orch_om51 database on port 56471');
  }
}

describe.skipIf(!databaseUrl)('OM-51 ingest provenance (real PostgreSQL)', () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const database = createPoolDatabase(pool);
  const store = new PostgresIngestStore(database);

  beforeAll(async () => {
    await migrateOpsDatabase(database);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('deduplicates the same envelope across man and vps and records each ingress separately', async () => {
    const clientId = randomUUID();
    const clientName = `om51-${randomUUID()}`;
    await pool.query(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
       VALUES ($1, $2, 'server', 'om51-test')`,
      [clientId, clientName]
    );
    const eventId = 'EVT_01K3ZABCDEF0123456789ABCDE';
    const record = {
      id: randomUUID(),
      receivedAt: new Date(),
      ingestClientId: clientId,
      idempotencyKey: 'om51-retry-key-000001',
      eventId,
      source: 'api',
      payload: { envelope: { eventId, idempotencyKey: 'om51-retry-key-000001' } },
      payloadHash: 'a'.repeat(64),
      redacted: false
    };

    await expect(
      store.insertRaw({
        ...record,
        provenance: {
          route: 'ingest_server',
          ingress: 'man',
          producer: `client:${clientId}/edutrack-api`
        }
      } as never)
    ).resolves.toEqual({ duplicate: false });
    await expect(
      store.insertRaw({
        ...record,
        id: randomUUID(),
        receivedAt: new Date(Date.now() + 1_000),
        provenance: {
          route: 'ingest_server',
          ingress: 'vps',
          producer: `client:${clientId}/edutrack-api`
        }
      } as never)
    ).resolves.toEqual({ duplicate: true });
    await expect(
      store.insertRaw({
        ...record,
        id: randomUUID(),
        idempotencyKey: 'om51-other-service-key-0001',
        eventId: 'EVT_01K3ZABCDEF0123456789ABCE',
        payloadHash: 'c'.repeat(64),
        provenance: {
          route: 'ingest_server',
          ingress: 'vps',
          producer: `client:${clientId}/edutrack-job`
        }
      } as never)
    ).resolves.toEqual({ duplicate: false });

    const rows = await pool.query<{
      ingress: string;
      outcome: string;
      count: string;
      producer: string;
    }>(
      `SELECT ingress, outcome, count::text, producer
       FROM ingest_provenance_minute
       WHERE producer = $1 ORDER BY ingress`,
      [`client:${clientId}/edutrack-api`]
    );
    expect(rows.rows).toEqual([
      {
        ingress: 'man',
        outcome: 'accepted',
        count: '1',
        producer: `client:${clientId}/edutrack-api`
      },
      {
        ingress: 'vps',
        outcome: 'duplicate',
        count: '1',
        producer: `client:${clientId}/edutrack-api`
      }
    ]);
    const hashes = await pool.query<{ payload_hash: string; count: string }>(
      `SELECT min(payload_hash) AS payload_hash, count(*)::text AS count
       FROM ingest_idempotency WHERE ingest_client_id = $1 AND idempotency_key = $2`,
      [clientId, record.idempotencyKey]
    );
    expect(hashes.rows).toEqual([{ payload_hash: 'a'.repeat(64), count: '1' }]);
    const otherProducer = await pool.query<{ producer: string; outcome: string; count: string }>(
      `SELECT producer, outcome, count::text
       FROM ingest_provenance_minute
       WHERE producer = $1`,
      [`client:${clientId}/edutrack-job`]
    );
    expect(otherProducer.rows).toEqual([
      {
        producer: `client:${clientId}/edutrack-job`,
        outcome: 'accepted',
        count: '1'
      }
    ]);
  });

  it('rolls the ingest row and idempotency key back when provenance cannot be written', async () => {
    const clientId = randomUUID();
    await pool.query(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
       VALUES ($1, $2, 'server', 'om51-rollback')`,
      [clientId, `om51-${randomUUID()}`]
    );
    await pool.query(`
      CREATE FUNCTION om51_reject_provenance_write() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'OM51_PROVENANCE_TEST_FAILURE'; END $$
    `);
    await pool.query(`
      CREATE TRIGGER om51_reject_provenance_write
      BEFORE INSERT OR UPDATE ON ingest_provenance_minute
      FOR EACH ROW EXECUTE FUNCTION om51_reject_provenance_write()
    `);

    const eventId = 'EVT_01K3ZABCDEF0123456789ABCDF';
    const idempotencyKey = 'om51-rollback-key-000001';
    try {
      await expect(
        store.insertRaw({
          id: randomUUID(),
          receivedAt: new Date(),
          ingestClientId: clientId,
          idempotencyKey,
          eventId,
          source: 'api',
          payload: { envelope: { eventId, idempotencyKey } },
          payloadHash: 'b'.repeat(64),
          redacted: false,
          provenance: {
            route: 'ingest_server',
            ingress: 'vps',
            producer: `client:${clientId}/edutrack-api`
          }
        } as never)
      ).rejects.toMatchObject({
        name: 'IngestProvenanceWriteError',
        message: 'INGEST_PROVENANCE_WRITE_FAILED'
      });
      const persisted = await pool.query<{
        idempotencyCount: string;
        envelopeCount: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM ingest_idempotency
             WHERE ingest_client_id = $1 AND idempotency_key = $2) AS "idempotencyCount",
           (SELECT count(*)::text FROM ingest_envelopes
             WHERE ingest_client_id = $1 AND idempotency_key = $2) AS "envelopeCount"`,
        [clientId, idempotencyKey]
      );
      expect(persisted.rows).toEqual([{ idempotencyCount: '0', envelopeCount: '0' }]);
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS om51_reject_provenance_write ON ingest_provenance_minute');
      await pool.query('DROP FUNCTION IF EXISTS om51_reject_provenance_write()');
    }
  });
});
