import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from './migrate.js';
import { opsMigrationManifest } from './migrationManifest.js';
import {
  readOpsGeneration,
  withOpsAdmission,
  type OpsRuntimeDatabase
} from './opsSchemaAdmission.js';

// Real PostgreSQL, OM-27a. Only the shared test cluster and a private orch_om27a_* DB are accepted.
// Not wired into the docker runner's env: run with
//   OM27A_TEST_ADMIN_URL=postgres://deploy@127.0.0.1:56471/postgres OM27A_TEST_DATABASE_NAME=orch_om27a_x
const adminUrl = process.env.OM27A_TEST_ADMIN_URL;
const databaseName = process.env.OM27A_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM27A_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om27a_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM27A_TEST_DATABASE_NAME must match orch_om27a_*');
  }
}

const OWNER_ROLE = 'orch_om27a_owner';
const PLAIN_ROLE = 'orch_om27a_plain';
const JOB_ROLE = 'ops_partition_job';
const migrationIds = [
  '0030_ops_log_store',
  '0031_ops_log_quota',
  '0032_ops_schema_admission',
  '0033_ops_error_daily_expand',
  '0034_ops_error_daily_dependencies',
  '0035_ops_alert_sender'
];

describe.skipIf(!adminUrl)('OM-27a schema admission and daily partitions (real PostgreSQL)', () => {
  let admin: Client; // superuser on the cluster (role/db management, SET ROLE probes)
  let dbAdmin: Client; // superuser on the test DB
  let owner: Client; // non-superuser migration owner
  let pool: Pool;
  let createdJobRole = false;

  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await owner.query(sql, parameters)).rows as T[];

  // Autocommit probe: the statement either fails with its SQLSTATE or succeeds (null).
  // Inside an explicit transaction the caller rolls back after a failure.
  async function errorCode(client: Client, sql: string, parameters: unknown[] = []) {
    try {
      await client.query(sql, parameters);
      return null;
    } catch (error) {
      return (error as { code?: string }).code ?? 'unknown';
    }
  }

  const database = (): OpsRuntimeDatabase => ({
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
      rows: (await pool.query(sql, [...parameters])).rows as T[]
    }),
    transaction: async <T>(operation: Parameters<OpsRuntimeDatabase['transaction']>[0]) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await operation({
          query: async <R>(sql: string, parameters: readonly unknown[] = []) => ({
            rows: (await client.query(sql, [...parameters])).rows as R[]
          })
        } as never);
        await client.query('COMMIT');
        return result as T;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
  });

  const ids = {
    client: randomUUID(),
    issue: randomUUID(),
    envelope: randomUUID(),
    event: randomUUID()
  };
  const receivedAt = '2026-11-20T08:30:00.000Z';
  const payload = { message: 'legacy payload', nested: { a: [1, 2, 3] } };

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    for (const role of [OWNER_ROLE, PLAIN_ROLE]) {
      const found = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (found.rowCount === 0) await admin.query(`CREATE ROLE ${role} NOSUPERUSER NOLOGIN`);
    }
    const job = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [JOB_ROLE]);
    if (job.rowCount === 0) {
      await admin.query(`CREATE ROLE ${JOB_ROLE} NOSUPERUSER NOLOGIN`);
      createdJobRole = true;
    }
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${OWNER_ROLE}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    dbAdmin = new Client({ connectionString: url.toString() });
    await dbAdmin.connect();
    owner = new Client({ connectionString: url.toString() });
    await owner.connect();
    await owner.query(`SET ROLE ${OWNER_ROLE}`);
    pool = new Pool({ connectionString: url.toString(), max: 6 });
    pool.on('connect', (client) => {
      void client.query(`SET ROLE ${OWNER_ROLE}`);
    });
    const sup = await q<{ rolsuper: boolean }>(
      'SELECT rolsuper FROM pg_roles WHERE rolname = current_user'
    );
    expect(sup[0]!.rolsuper).toBe(false);

    // Migrate the base (before 0030), seed a legacy row, then apply 0030-0032 on top.
    await q(`CREATE TABLE IF NOT EXISTS ops_schema_migrations (
      migration_id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum char(64))`);
    for (const migration of opsMigrationManifest.filter((m) => m.id < migrationIds[0]!)) {
      await owner.query('BEGIN');
      await owner.query(migration.sql);
      await owner.query(
        'INSERT INTO ops_schema_migrations (migration_id, checksum) VALUES ($1, $2)',
        [migration.id, migration.checksum]
      );
      await owner.query('COMMIT');
    }
    await q(
      `INSERT INTO ingest_clients (id, client_name, client_kind, service_name) VALUES ($1, 'om27a-client', 'server', 'svc')`,
      [ids.client]
    );
    await q(
      `INSERT INTO ingest_idempotency (ingest_client_id, idempotency_key, event_id, payload_hash)
       VALUES ($1, 'idem-key-0000000001', 'evt-0000001', $2)`,
      [ids.client, 'a'.repeat(64)]
    );
    // Legacy monthly partition for the seeded row.
    await q(
      `CREATE TABLE IF NOT EXISTS ingest_envelopes_202611 PARTITION OF ingest_envelopes
         FOR VALUES FROM ('2026-11-01') TO ('2026-12-01')`
    );
    await q(
      `INSERT INTO ingest_envelopes (id, received_at, ingest_client_id, idempotency_key, event_id, source,
                                     payload, payload_hash)
       VALUES ($1, $2, $3, 'idem-key-0000000001', 'evt-0000001', 'api', $4::jsonb, $5)`,
      [ids.envelope, receivedAt, ids.client, JSON.stringify(payload), 'a'.repeat(64)]
    );
    const applied = await migrateOpsDatabase({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await owner.query(sql, [...parameters])).rows as T[]
      })
    });
    expect(applied.appliedMigrations.filter((id) => migrationIds.includes(id))).toEqual(
      migrationIds
    );
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await owner?.end();
    await dbAdmin?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    for (const role of [OWNER_ROLE, PLAIN_ROLE, ...(createdJobRole ? [JOB_ROLE] : [])]) {
      await admin?.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
    await admin?.end();
  });

  it('starts at epoch 1, schema 1, admission open with exactly one row', async () => {
    expect(
      await readOpsGeneration({
        query: async (sql, p) => ({ rows: (await owner.query(sql, p as never[])).rows as never[] })
      })
    ).toEqual({
      admission: 'open',
      schemaVersion: 1,
      epoch: 1n
    });
    expect(
      await errorCode(
        owner,
        `INSERT INTO ops_schema_generation (singleton, admission, schema_version, epoch)
                                   VALUES (false, 'open', 1, 1)`
      )
    ).not.toBeNull();
    expect(await q('SELECT 1 FROM ops_schema_generation')).toHaveLength(1);
  });

  it('derives the admission lock key on the server for every role', async () => {
    const [row] = await q<{ a: string; b: string }>(
      `SELECT ops_admission_lock_key()::text AS a, hashtextextended('edutrack-ops-log-admission-v1', 0)::text AS b`
    );
    expect(row!.a).toBe(row!.b);
  });

  it('expandPreservesPayloadAndProcessingFk', async () => {
    await q(`SELECT ensure_ops_daily_partitions('2026-11-20'::date, '2026-11-20'::date)`);
    await q(
      `INSERT INTO ingest_envelopes_v2 (id, received_at, first_indexed_at, ingest_client_id, idempotency_key,
                                        event_id, source, request_id, trace_id, release_id, payload, payload_hash, redacted)
       SELECT id, received_at, received_at, ingest_client_id, idempotency_key, event_id, source, request_id,
              trace_id, release_id, payload, payload_hash, redacted
       FROM ingest_envelopes WHERE id = $1`,
      [ids.envelope]
    );
    const [copied] = await q<{ payload: unknown; first_indexed_at: Date; received_at: Date }>(
      'SELECT payload, first_indexed_at, received_at FROM ingest_envelopes_v2 WHERE id = $1',
      [ids.envelope]
    );
    expect(copied!.payload).toEqual(payload);
    expect(copied!.first_indexed_at.toISOString()).toBe(receivedAt);
    expect(copied!.received_at.toISOString()).toBe(receivedAt);
    await q(
      `INSERT INTO ingest_processing_v2 (envelope_id, envelope_first_indexed_at, received_at)
       VALUES ($1, $2, $2)`,
      [ids.envelope, receivedAt]
    );
    const violatingInserts: string[] = [];
    // Orphan processing row: FK violation.
    violatingInserts.push(
      (await errorCode(
        owner,
        `INSERT INTO ingest_processing_v2 (envelope_id, envelope_first_indexed_at, received_at)
         VALUES ($1, $2, $2)`,
        [randomUUID(), receivedAt]
      ))!
    );
    // Duplicate envelope primary key.
    violatingInserts.push(
      (await errorCode(
        owner,
        `INSERT INTO ingest_envelopes_v2 (id, received_at, first_indexed_at, ingest_client_id, idempotency_key,
                                          event_id, source, payload, payload_hash)
         VALUES ($1, $2, $2, $3, 'idem-key-0000000001', 'evt-0000001', 'api', '{}'::jsonb, $4)`,
        [ids.envelope, receivedAt, ids.client, 'a'.repeat(64)]
      ))!
    );
    expect(violatingInserts).toEqual(['23503', '23505']);
    // The legacy row is untouched and the envelope's first_indexed_at must equal received_at.
    expect(await q('SELECT 1 FROM ingest_envelopes WHERE id = $1', [ids.envelope])).toHaveLength(1);
    expect(
      await errorCode(
        owner,
        `INSERT INTO ingest_envelopes_v2 (id, received_at, first_indexed_at, ingest_client_id, idempotency_key,
                                          event_id, source, payload, payload_hash)
         VALUES ($1, $2, $3, $4, 'idem-key-0000000001', 'evt-0000001', 'api', '{}'::jsonb, $5)`,
        [randomUUID(), receivedAt, '2026-11-20T09:00:00.000Z', ids.client, 'a'.repeat(64)]
      )
    ).toBe('23514');
  });

  it('rerunning the migrations is a no-op and leaves no orphan processing rows or extra foreign keys', async () => {
    const countFks = async () =>
      (
        await q<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_constraint
           WHERE contype = 'f' AND conrelid IN ('ingest_processing_v2'::regclass, 'ingest_envelopes_v2'::regclass, 'error_events_v2'::regclass)`
        )
      )[0]!.n;
    const before = await countFks();
    for (let round = 0; round < 2; round += 1) {
      for (const id of migrationIds) {
        const file = readFileSync(
          fileURLToPath(new URL(`../migrations/${id}.sql`, import.meta.url)),
          'utf8'
        );
        await owner.query(file);
      }
    }
    expect(await countFks()).toBe(before);
    expect(
      await q(
        `SELECT 1 FROM ingest_processing_v2 p LEFT JOIN ingest_envelopes_v2 e
           ON e.id = p.envelope_id AND e.first_indexed_at = p.envelope_first_indexed_at
         WHERE e.id IS NULL`
      )
    ).toHaveLength(0);
    expect(await q('SELECT 1 FROM ops_schema_generation')).toHaveLength(1);
  });

  it('keeps the legacy append-only triggers and makes the v2 tables append-only too', async () => {
    const triggers = await q<{ tgname: string; tgenabled: string }>(
      `SELECT tgname, tgenabled FROM pg_trigger
       WHERE NOT tgisinternal AND tgname IN ('ingest_envelopes_append_only', 'error_events_append_only')
         AND tgrelid IN ('ingest_envelopes'::regclass, 'error_events'::regclass)`
    );
    expect(triggers.map((t) => t.tgname).sort()).toEqual([
      'error_events_append_only',
      'ingest_envelopes_append_only'
    ]);
    expect(triggers.every((t) => t.tgenabled === 'O')).toBe(true);
    const v2 = await q<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O'
         AND tgrelid IN ('ingest_envelopes_v2'::regclass, 'error_events_v2'::regclass)`
    );
    expect(v2.map((t) => t.tgname).sort()).toEqual([
      'error_events_v2_append_only',
      'ingest_envelopes_v2_append_only'
    ]);
    expect(
      await errorCode(owner, `UPDATE ingest_envelopes_v2 SET event_id = 'x' WHERE id = $1`, [
        ids.envelope
      ])
    ).toBe('P0001');
    expect(
      await errorCode(owner, `DELETE FROM ingest_envelopes_v2 WHERE id = $1`, [ids.envelope])
    ).toBe('P0001');
  });

  it('writes first_indexed_at at the first insert of a new occurrence and never moves it', async () => {
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, first_seen_at, last_seen_at)
       VALUES ($1, 'fp-om27a', 'Issue', 'api', 'high', now(), now())`,
      [ids.issue]
    );
    await q(
      `INSERT INTO error_events_v2 (id, occurred_at, received_at, event_id, issue_id, ingest_client_id, source,
                                    severity, safe_message)
       VALUES ($1, now(), now(), 'evt-0000002', $2, $3, 'api', 'high', 'boom')`,
      [ids.event, ids.issue, ids.client]
    );
    const [row] = await q<{ today: boolean }>(
      `SELECT (first_indexed_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
               AND first_indexed_at <= now()) AS today FROM error_events_v2 WHERE id = $1`,
      [ids.event]
    );
    expect(row!.today).toBe(true);
    expect(
      await errorCode(owner, `UPDATE error_events_v2 SET first_indexed_at = now() WHERE id = $1`, [
        ids.event
      ])
    ).toBe('P0001');
  });

  it('precreates today and the next 7 UTC days for both V2 tables, and only a job role may create partitions', async () => {
    const days = await q<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhparent
       WHERE c.relname = ANY($1)
       GROUP BY c.relname`,
      [['ingest_envelopes_v2', 'error_events_v2']]
    );
    expect(days).toHaveLength(2);
    for (const row of days) expect(Number(row.n)).toBeGreaterThanOrEqual(8);
    const [today] = await q<{ name: string }>(
      `SELECT 'error_events_v2_' || to_char((now() AT TIME ZONE 'UTC')::date + 7, 'YYYYMMDD') AS name`
    );
    expect(await q('SELECT to_regclass($1) AS r', [today!.name])).toEqual([{ r: today!.name }]);

    // Bounds are validated and the scope is fixed to the two V2 parents.
    expect(
      await errorCode(owner, `SELECT ensure_ops_daily_partitions('2026-11-02', '2026-11-01')`)
    ).not.toBeNull();
    expect(
      await errorCode(owner, `SELECT ensure_ops_daily_partitions('2020-01-01', '2026-11-01')`)
    ).not.toBeNull();
    expect(
      await errorCode(owner, `SELECT ensure_ops_daily_partitions('1999-01-01', '1999-01-02')`)
    ).not.toBeNull();

    await dbAdmin.query(`SET ROLE ${PLAIN_ROLE}`);
    expect(
      await errorCode(dbAdmin, `SELECT ensure_ops_daily_partitions('2026-11-21', '2026-11-21')`)
    ).toBe('42501');
    await dbAdmin.query('RESET ROLE');
    await dbAdmin.query(`SET ROLE ${JOB_ROLE}`);
    expect(
      await errorCode(dbAdmin, `SELECT ensure_ops_daily_partitions('2026-11-21', '2026-11-21')`)
    ).toBeNull();
    // The job role has no direct DDL or write rights on the tables.
    expect(await errorCode(dbAdmin, `DROP TABLE ingest_envelopes_v2_20261121`)).toBe('42501');
    expect(
      await errorCode(
        dbAdmin,
        `INSERT INTO ops_schema_generation (singleton, admission, schema_version, epoch) VALUES (true,'open',1,1)`
      )
    ).toBe('42501');
    await dbAdmin.query('RESET ROLE');
  });

  describe('withOpsAdmission', () => {
    it('rejects a mismatched schema version or epoch and runs the work in the same transaction', async () => {
      await expect(
        withOpsAdmission({
          database: database(),
          schemaVersion: 2,
          epoch: 1n,
          work: async () => 'x'
        })
      ).rejects.toMatchObject({ code: 'OPS_SCHEMA_GENERATION_MISMATCH' });
      await expect(
        withOpsAdmission({
          database: database(),
          schemaVersion: 1,
          epoch: 2n,
          work: async () => 'x'
        })
      ).rejects.toMatchObject({ code: 'OPS_SCHEMA_GENERATION_MISMATCH' });
      const marker = randomUUID();
      await expect(
        withOpsAdmission({
          database: database(),
          schemaVersion: 1,
          epoch: 1n,
          work: async (tx) => {
            await tx.query(
              `INSERT INTO ingest_clients (id, client_name, client_kind, service_name)
                            VALUES ($1, $2, 'server', 'svc')`,
              [marker, `rolled-back-${marker}`]
            );
            throw new Error('boom');
          }
        })
      ).rejects.toThrow('boom');
      expect(await q('SELECT 1 FROM ingest_clients WHERE id = $1', [marker])).toHaveLength(0);
      await expect(
        withOpsAdmission({
          database: database(),
          schemaVersion: 1,
          epoch: 1n,
          work: async () => 'ok'
        })
      ).resolves.toBe('ok');
    });

    it('sharedAdmissionHeldUntilCommit: closing the gate waits for an older in-flight admission, then new work is refused', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const inFlight = withOpsAdmission({
        database: database(),
        schemaVersion: 1,
        epoch: 1n,
        work: async () => {
          entered();
          await gate;
          return 'old-tx-done';
        }
      });
      await inside;
      // A second shared holder is not blocked by the first.
      await expect(
        withOpsAdmission({
          database: database(),
          schemaVersion: 1,
          epoch: 1n,
          work: async () => 'parallel'
        })
      ).resolves.toBe('parallel');

      const closer = new Client(ownerParams());
      await closer.connect();
      try {
        await closer.query(`SET ROLE ${OWNER_ROLE}`);
        await closer.query('BEGIN');
        await closer.query(`SET LOCAL lock_timeout = '400ms'`);
        expect(
          await errorCode(closer, 'SELECT pg_advisory_xact_lock(ops_admission_lock_key())')
        ).toBe('55P03');
        await closer.query('ROLLBACK');

        await closer.query('BEGIN');
        const closing = closer.query('SELECT pg_advisory_xact_lock(ops_admission_lock_key())');
        let closed = false;
        void closing.then(() => {
          closed = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(closed).toBe(false);
        release();
        await expect(inFlight).resolves.toBe('old-tx-done');
        await closing;
        await closer.query(
          `UPDATE ops_schema_generation SET admission = 'closed', epoch = epoch + 1`
        );
        await closer.query('COMMIT');
      } finally {
        await closer.end();
      }
      await expect(
        withOpsAdmission({
          database: database(),
          schemaVersion: 1,
          epoch: 1n,
          work: async () => 'late'
        })
      ).rejects.toMatchObject({ code: 'OPS_SCHEMA_GENERATION_MISMATCH' });
      await expect(
        withOpsAdmission({
          database: database(),
          schemaVersion: 1,
          epoch: 2n,
          work: async () => 'late'
        })
      ).rejects.toMatchObject({ code: 'OPS_ADMISSION_CLOSED' });
      await q(`UPDATE ops_schema_generation SET admission = 'open', epoch = 1`);
    }, 30_000);
  });

  function ownerParams() {
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    return { connectionString: url.toString() };
  }
});
