import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import { createWriteAdmission, FreezeError, reconcileTerminalRuns } from './freezeGate.js';
import { createPostgresReservationStore, createRunTerminalChecker } from './postgresReservationStore.js';

// Real PostgreSQL, OM-19b. Only the shared test cluster and a private orch_om19b_* DB are accepted.
const adminUrl = process.env.OM19B_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.OM19B_TEST_DATABASE_NAME;
if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM19B_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om19b_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM19B_TEST_DATABASE_NAME must match orch_om19b_*');
  }
}
const OWNER_ROLE = 'orch_om19b_owner';

describe.skipIf(!adminUrl)('OM-19b reservations + admission (real PostgreSQL, >=2 connections)', () => {
  let admin: Client;
  let pool: Pool;
  let createdRetentionRole = false;
  const ownerRoleApplied = new WeakSet<object>();
  const setOwnerRole = async (client: { query: (sql: string) => Promise<unknown> }) => {
    if (ownerRoleApplied.has(client)) return;
    await client.query(`SET ROLE ${OWNER_ROLE}`);
    ownerRoleApplied.add(client);
  };
  const query = async <T>(sql: string, parameters: readonly unknown[] = []) => {
    const client = await pool.connect();
    try {
      await setOwnerRole(client);
      return { rows: (await client.query(sql, [...parameters] as never[])).rows as T[] };
    } finally {
      client.release();
    }
  };
  const transaction = async <T>(operation: (database: {
    query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
  }) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    await setOwnerRole(client);
    await client.query('BEGIN');
    const database = {
      query: async <R>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await client.query(sql, [...parameters] as never[])).rows as R[]
      })
    };
    try {
      const result = await operation(database);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER_ROLE]);
    if (role.rowCount === 0) await admin.query(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOLOGIN`);
    await admin.query(`GRANT ${OWNER_ROLE} TO deploy`).catch(() => undefined);
    const retentionRole = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', ['ops_retention_job']);
    if (retentionRole.rowCount === 0) {
      await admin.query('CREATE ROLE ops_retention_job NOSUPERUSER NOLOGIN');
      createdRetentionRole = true;
    }
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${OWNER_ROLE}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: url.toString(), max: 8 });
    const sup = await query<{ rolsuper: boolean }>('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    expect(sup.rows[0]!.rolsuper).toBe(false);
    const migrationClient = await pool.connect();
    try {
      await setOwnerRole(migrationClient);
      await migrateOpsDatabase({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
          rows: (await migrationClient.query(sql, [...parameters] as never[])).rows as T[]
        })
      });
    } finally {
      migrationClient.release();
    }
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    if (createdRetentionRole) await admin?.query('DROP ROLE IF EXISTS ops_retention_job');
    await admin?.end();
  });

  it('0029 table: finished_at and finished_reason must be set together; kinds and reasons are constrained', async () => {
    await expect(
      query(`INSERT INTO ops_privileged_reservations (id, kind, owner, finished_at) VALUES ($1, 'workflow', 'x', now())`, [randomUUID()])
    ).rejects.toThrow();
    await expect(
      query(`INSERT INTO ops_privileged_reservations (id, kind, owner) VALUES ($1, 'bogus', 'x')`, [randomUUID()])
    ).rejects.toThrow();
    await expect(
      query(
        `INSERT INTO ops_privileged_reservations (id, kind, owner, finished_at, finished_reason) VALUES ($1, 'workflow', 'x', now(), 'whatever')`,
        [randomUUID()]
      )
    ).rejects.toThrow();
  });

  it('store: insert/count/ambiguous/stale/finish/remove behave as the in-memory contract', async () => {
    const store = createPostgresReservationStore({ query, transaction });
    const before = await store.countActive();
    const a = await store.insert('workflow', 'legacy:a');
    const b = await store.insert('config_apply', 'legacy:b');
    expect(await store.countActive()).toBe(before + 2);
    await store.setSubjectRef(b.id, randomUUID());
    await store.markAmbiguous(b.id);
    await query(`UPDATE ops_privileged_reservations SET heartbeat_at = now() - interval '2 minutes' WHERE id = $1`, [a.id]);
    const listed = await store.listActive(60_000);
    expect(listed.find((r) => r.id === a.id)).toMatchObject({ stale: true, ambiguousAt: null });
    expect(listed.find((r) => r.id === b.id)).toMatchObject({ stale: false });
    expect(listed.find((r) => r.id === b.id)?.ambiguousAt).not.toBeNull();
    expect(await store.finish(a.id, 'completed')).toBe(true);
    expect(await store.finish(a.id, 'completed')).toBe(false);
    await store.remove(b.id);
    expect(await store.countActive()).toBe(before);
  });

  it('terminal-run checker queries the real ops_config_runs / sql_executions columns', async () => {
    const check = createRunTerminalChecker({ query });
    const base = { owner: 'legacy:x', startedAt: new Date(), heartbeatAt: new Date(), finishedAt: null, finishedReason: null, ambiguousAt: null };
    for (const kind of ['config_apply', 'sql_mutation'] as const) {
      expect(await check({ ...base, id: randomUUID(), kind, subjectRef: randomUUID() })).toBe(false);
    }
    expect(await check({ ...base, id: randomUUID(), kind: 'workflow', subjectRef: randomUUID() })).toBe(false);
    const store = createPostgresReservationStore({ query });
    expect(await reconcileTerminalRuns(store, check)).toBe(0);
  });

  it('keeps concurrent unclaimed owners separate and reuses the durable run reservation', async () => {
    const backendPids: number[] = [];
    let arrivals = 0;
    let releaseBarrier!: () => void;
    const bothStarted = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    const concurrentTransaction = async <T>(operation: (database: {
      query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
    }) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      await setOwnerRole(client);
      await client.query('BEGIN');
      const pid = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      backendPids.push(pid.rows[0]!.pid);
      arrivals += 1;
      if (arrivals === 2) releaseBarrier();
      await bothStarted;
      const database = {
        query: async <R>(sql: string, parameters: readonly unknown[] = []) => ({
          rows: (await client.query(sql, [...parameters] as never[])).rows as R[]
        })
      };
      try {
        const result = await operation(database);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };
    const store = createPostgresReservationStore({ query, transaction: concurrentTransaction });
    const owner = `platform:config-apply:${randomUUID()}`;

    const results = await Promise.all([
      store.insert('config_apply', owner),
      store.insert('config_apply', owner)
    ]);

    expect(new Set(backendPids).size).toBe(2);
    expect(results[0]!.id).not.toBe(results[1]!.id);
    expect(results.every((result) => result.created === true)).toBe(true);
    const open = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ops_privileged_reservations
        WHERE kind = 'config_apply' AND owner = $1 AND finished_at IS NULL`,
      [owner]
    );
    expect(open.rows[0]?.count).toBe('2');
    await store.setSubjectRef(results[0]!.id, randomUUID());
    expect(await store.finish(results[1]!.id, 'dispatch_failed')).toBe(true);
    const retry = await store.insert('config_apply', owner);
    expect(retry).toEqual({ id: results[0]!.id, created: false });
    expect(await store.finish(retry.id, 'completed')).toBe(true);
  });

  it('admission over real connections: after the flag is on and countActive() reaches 0, every admitted write has already finished', async () => {
    const store = createPostgresReservationStore({ query });
    const flag = { frozen: false };
    const { withWriteAdmission } = createWriteAdmission({
      readGate: async () => ({ freeze: flag.frozen }),
      store,
      heartbeatMs: 0
    });
    const started: number[] = [];
    const finished: number[] = [];
    let rejected = 0;
    const writers = Array.from({ length: 40 }, (_, index) =>
      (async () => {
        await new Promise((r) => setTimeout(r, index % 8));
        try {
          await withWriteAdmission({
            kind: 'workflow',
            owner: `legacy:race-${index}`,
            work: async () => {
              started.push(index);
              await new Promise((r) => setTimeout(r, 15));
              finished.push(index);
            }
          });
        } catch (error) {
          if (error instanceof FreezeError) rejected += 1;
          else throw error;
        }
      })()
    );
    await new Promise((r) => setTimeout(r, 6));
    flag.frozen = true; // freeze on
    while ((await store.countActive()) > 0) await new Promise((r) => setTimeout(r, 2)); // wait-drain
    const startedAtDrain = [...started];
    const finishedAtDrain = [...finished];
    expect(finishedAtDrain.sort()).toEqual(startedAtDrain.sort()); // nothing in flight at "drained"
    await Promise.all(writers);
    expect(started.length).toBe(startedAtDrain.length); // nothing started after drained
    expect(started.length + rejected).toBe(40);
    expect(rejected).toBeGreaterThan(0);
    expect(await store.countActive()).toBe(0);
  });
});
