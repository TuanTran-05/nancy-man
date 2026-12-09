import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from '../../../../packages/db/src/migrate.js';
import { createPostgresAssertionNonceStore } from './postgresAssertionNonceStore.js';

// Real PostgreSQL, OM-12c. Only the shared test cluster and a private orch_om12c_* DB are accepted.
const adminUrl = process.env.OM12C_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.OM12C_TEST_NONCE_DATABASE_NAME;
const OWNER_ROLE = 'orch_om12c_nonce_owner';

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM12C_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om12c_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM12C_TEST_NONCE_DATABASE_NAME must match orch_om12c_*');
  }
}

describe.skipIf(!adminUrl)('ops_assertion_nonces store (real PostgreSQL)', () => {
  let admin: Client;
  let pool: Pool;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER_ROLE]);
    if (role.rowCount === 0) await admin.query(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOLOGIN`);
    await admin.query(`CREATE DATABASE ${databaseName} OWNER ${OWNER_ROLE}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${databaseName}`;
    // Every pooled connection runs as the non-superuser owner; migrations go through the same pool.
    pool = new Pool({ connectionString: url.toString(), max: 4, options: `-c role=${OWNER_ROLE}` });
    const who = await pool.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    expect(who.rows[0].rolsuper).toBe(false);
    await migrateOpsDatabase({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await pool.query(sql, [...parameters] as never[])).rows as T[]
      })
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
    await admin?.end();
  });

  it('nonce stored in ops_assertion_nonces and replay rejected', async () => {
    const store = createPostgresAssertionNonceStore({ pool });
    const expiresAt = new Date(Date.now() + 120_000);
    expect(await store.consume('replay_nonce_0000000001', expiresAt)).toBe(true);
    expect(await store.consume('replay_nonce_0000000001', expiresAt)).toBe(false);
    const rows = await pool.query('SELECT nonce, expires_at FROM ops_assertion_nonces WHERE nonce = $1', ['replay_nonce_0000000001']);
    expect(rows.rowCount).toBe(1);
    expect(new Date(rows.rows[0].expires_at).getTime()).toBe(expiresAt.getTime());
  });

  it('exactly one of many concurrent consumers of the same nonce wins', async () => {
    const store = createPostgresAssertionNonceStore({ pool });
    const expiresAt = new Date(Date.now() + 120_000);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => store.consume('race_nonce_000000000002', expiresAt))
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('rejects a nonce that violates the table CHECK (surfaced as an error, not a replay)', async () => {
    const store = createPostgresAssertionNonceStore({ pool });
    await expect(store.consume('short', new Date(Date.now() + 1000))).rejects.toThrow();
  });

  it('cleanup removes expired rows only', async () => {
    const now = new Date('2026-12-09T10:00:00Z');
    const store = createPostgresAssertionNonceStore({ pool, now: () => now });
    await store.consume('expired_nonce_00000000003', new Date(now.getTime() - 1000));
    await store.consume('expiring_now_nonce_000004', now);
    await store.consume('fresh_nonce_000000000005', new Date(now.getTime() + 60_000));
    expect(await store.cleanup()).toBeGreaterThanOrEqual(2);
    const left = await pool.query(
      `SELECT nonce FROM ops_assertion_nonces WHERE nonce IN ('expired_nonce_00000000003','expiring_now_nonce_000004','fresh_nonce_000000000005')`
    );
    expect(left.rows.map((row) => row.nonce)).toEqual(['fresh_nonce_000000000005']);
  });
});
