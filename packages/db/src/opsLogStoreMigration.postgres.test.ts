import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from './migrate.js';

// Real PostgreSQL, OM-21. Only the shared test cluster and a private orch_om21_* DB are accepted.
const adminUrl = process.env.OM21_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.OM21_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM21_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om21_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM21_TEST_DATABASE_NAME must match orch_om21_*');
  }
}

const OWNER_ROLE = 'orch_om21_owner';
const sha = (c: string) => c.repeat(64);

describe.skipIf(!adminUrl)('OM-21 log store and quota migrations (real PostgreSQL)', () => {
  let admin: Client;
  let client: Client;
  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await client.query(sql, parameters)).rows as T[];

  async function expectReject(sql: string, parameters: unknown[] = []) {
    const label = sql.replace(/\s+/g, ' ').slice(0, 90);
    await client.query('BEGIN');
    try {
      await expect(client.query(sql, parameters), label).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK');
    }
  }

  const insertEvent = (id: string, extra: { severity?: string; at?: string } = {}) =>
    q(
      `INSERT INTO log_events (id, first_indexed_at, occurred_at, source_id, unit, severity, message, self)
       VALUES ($1, $2::timestamptz, now(), 'journal-sshd', 'sshd.service', $3, 'Failed password for invalid user', false)`,
      [id, extra.at ?? new Date().toISOString(), extra.severity ?? 'error']
    );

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
    await client.query(`SET ROLE ${OWNER_ROLE}`); // migrations run as a non-superuser owner
    const sup = await q<{ rolsuper: boolean }>(
      'SELECT rolsuper FROM pg_roles WHERE rolname = current_user'
    );
    expect(sup[0]!.rolsuper).toBe(false);
    const database = {
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await client.query(sql, [...parameters] as never[])).rows as T[]
      })
    };
    const applied = await migrateOpsDatabase(database);
    expect(applied.appliedMigrations).toEqual(
      expect.arrayContaining(['0030_ops_log_store', '0031_ops_log_quota'])
    );
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.query('DROP ROLE IF EXISTS orch_om21_app');
      await admin.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
      await admin.end();
    }
  });

  it('is idempotent and pins pg_trgm', async () => {
    const database = {
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await client.query(sql, [...parameters] as never[])).rows as T[]
      })
    };
    expect((await migrateOpsDatabase(database)).appliedMigrations).toEqual([]);
    expect(await q("SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'")).toHaveLength(1);
  });

  it('partitions log_events by first_indexed_at (UTC days) and has today..+7 partitions', async () => {
    const parent = await q<{ partstrat: string; attname: string }>(
      `SELECT p.partstrat, a.attname FROM pg_partitioned_table p
         JOIN pg_class c ON c.oid = p.partrelid
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = p.partattrs[0]
        WHERE c.relname = 'log_events'`
    );
    expect(parent).toEqual([{ partstrat: 'r', attname: 'first_indexed_at' }]);
    const partitions = await q<{ relname: string }>(
      `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'log_events'::regclass ORDER BY 1`
    );
    expect(partitions.length).toBeGreaterThanOrEqual(8);
    const todayRows = await q<{ today: string }>(
      "SELECT 'log_events_' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD') AS today"
    );
    expect(partitions.map((p) => p.relname)).toContain(todayRows[0]!.today);
    await q('SELECT ensure_log_event_partitions()'); // re-runnable
  });

  it('stores events and rejects bad shape, duplicates inside a partition and first_indexed_at changes', async () => {
    await insertEvent(sha('a'));
    await expectReject(
      `INSERT INTO log_events (id, source_id, unit, severity, message, occurred_at, self)
       VALUES ('short', 's', 'u', 'info', 'm', now(), false)`
    );
    await expectReject(
      `INSERT INTO log_events (id, source_id, unit, severity, message, occurred_at, self)
       VALUES ($1, 's', 'u', 'fatal', 'm', now(), false)`,
      [sha('b')]
    );
    await expectReject(
      `INSERT INTO log_events (id, source_id, unit, severity, message, occurred_at, self)
       VALUES ($1, 's', 'u', 'info', repeat('x', 8193), now(), false)`,
      [sha('c')]
    );
    await expectReject(
      `INSERT INTO log_events (id, first_indexed_at, source_id, unit, severity, message, occurred_at, self)
       SELECT id, first_indexed_at, source_id, unit, severity, message, occurred_at, self FROM log_events WHERE id = $1`,
      [sha('a')]
    );
    await expectReject(
      "UPDATE log_events SET first_indexed_at = first_indexed_at + interval '1 day' WHERE id = $1",
      [sha('a')]
    );
    await expectReject('UPDATE log_events SET id = $2 WHERE id = $1', [sha('a'), sha('d')]);
    await expectReject(
      `INSERT INTO log_events (id, first_indexed_at, source_id, unit, severity, message, occurred_at, self)
       VALUES ($1, now() - interval '400 days', 's', 'u', 'info', 'm', now(), false)`,
      [sha('e')]
    ); // no partition that old
  });

  it('indexes time/severity/source/request id and trigram-searches the filtered message', async () => {
    await insertEvent(sha('f'), { severity: 'critical' });
    await q("UPDATE log_events SET request_id = 'req-0001' WHERE id = $1", [sha('f')]);
    const indexes = (
      await q<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE tablename = 'log_events'"
      )
    ).map((row) => row.indexdef);
    expect(indexes.some((def) => /gin_trgm_ops/u.test(def))).toBe(true);
    expect(indexes.some((def) => /\(severity, first_indexed_at/u.test(def))).toBe(true);
    expect(indexes.some((def) => /\(source_id, occurred_at/u.test(def))).toBe(true);
    expect(indexes.some((def) => /\(request_id/u.test(def))).toBe(true);
    await q('SET enable_seqscan = off');
    const hits = await q<{ id: string }>(
      "SELECT id FROM log_events WHERE message ILIKE '%invalid user%' AND request_id = 'req-0001'"
    );
    await q('RESET enable_seqscan');
    expect(hits.map((row) => row.id)).toEqual([sha('f')]);
  });

  it('records gaps with an unknown count and an open end, bounded per row and coalesced per (source, from)', async () => {
    await q(
      `INSERT INTO log_gaps (source_id, from_cursor, to_cursor, observed_at, count, reason)
       VALUES ('journal-sshd', '{"kind":"journal","bootId":"b","value":"s=1"}', NULL, now(), NULL, 'quota')`
    );
    await q(
      `INSERT INTO log_gaps (source_id, from_cursor, to_cursor, observed_at, count, reason)
       VALUES ('journal-sshd', '{"kind":"journal","bootId":"b","value":"s=2"}',
               '{"kind":"journal","bootId":"b","value":"s=9"}', now(), 7, 'journal-vacuum')`
    );
    await expectReject(
      `INSERT INTO log_gaps (source_id, from_cursor, to_cursor, observed_at, count, reason)
       VALUES ('journal-sshd', '{"kind":"journal","bootId":"b","value":"s=1"}', NULL, now(), NULL, 'quota')`
    );
    await expectReject(
      `INSERT INTO log_gaps (source_id, from_cursor, observed_at, count, reason)
       VALUES ('x', '{"kind":"journal"}', now(), -1, 'quota')`
    );
    await expectReject(
      `INSERT INTO log_gaps (source_id, from_cursor, observed_at, count, reason)
       VALUES ('x', '{"kind":"journal"}', now(), 1, 'disk-on-fire')`
    );
    await expectReject(
      `INSERT INTO log_gaps (source_id, from_cursor, observed_at, count, reason)
       VALUES ('x', jsonb_build_object('kind', 'journal', 'value', repeat('x', 2000)), now(), 1, 'quota')`
    );
  });

  it('keeps one durable cursor row per source with the latest ACK', async () => {
    const cursor = '{"kind":"file","device":"1","inode":"2","byteOffset":"3","generation":1}';
    await q(
      `INSERT INTO logagent_cursors (source_id, committed_through, last_segment_id, last_disposition, last_stored_count, last_gap_count)
       VALUES ('nginx-access', $1::jsonb, $2, 'stored', 10, 0)`,
      [cursor, sha('1')]
    );
    await q(
      `INSERT INTO logagent_cursors AS c (source_id, committed_through, last_segment_id, last_disposition, last_stored_count, last_gap_count)
       VALUES ('nginx-access', $1::jsonb, $2, 'dropped-recorded', 0, NULL)
       ON CONFLICT (source_id) DO UPDATE SET last_segment_id = EXCLUDED.last_segment_id,
         last_disposition = EXCLUDED.last_disposition, last_stored_count = EXCLUDED.last_stored_count,
         last_gap_count = EXCLUDED.last_gap_count, acked_at = now()`,
      [cursor, sha('2')]
    );
    expect(
      await q('SELECT last_segment_id, last_disposition, last_gap_count FROM logagent_cursors')
    ).toEqual([
      { last_segment_id: sha('2'), last_disposition: 'dropped-recorded', last_gap_count: null }
    ]);
    await expectReject(
      `INSERT INTO logagent_cursors (source_id, committed_through, last_segment_id, last_disposition, last_stored_count)
       VALUES ('y', '{}', $1, 'maybe', 0)`,
      [sha('3')]
    );
    await expectReject(
      `INSERT INTO logagent_cursors (source_id, committed_through, last_segment_id, last_disposition, last_stored_count)
       VALUES ('y', '{}', 'nothex', 'stored', 0)`
    );
  });

  it('reserves quota per lock key and generation, one open reservation at a time', async () => {
    await q(
      `INSERT INTO log_quota_reservations (lock_key, generation, estimate_bytes, owner)
       VALUES ('journal-sshd', 1, 524288, 'receiver-1')`
    );
    await expectReject(
      `INSERT INTO log_quota_reservations (lock_key, generation, estimate_bytes, owner)
       VALUES ('journal-sshd', 1, 1024, 'receiver-2')`
    );
    await q(
      `INSERT INTO log_quota_reservations (lock_key, generation, estimate_bytes, owner)
       VALUES ('journal-sshd', 2, 1024, 'receiver-2')`
    );
    await expectReject(
      `INSERT INTO log_quota_reservations (lock_key, generation, estimate_bytes, owner)
       VALUES ('k', 1, 0, 'o')`
    );
    await q(
      "UPDATE log_quota_reservations SET released_at = now(), release_reason = 'committed' WHERE lock_key = 'journal-sshd' AND generation = 1"
    );
    await q(
      `INSERT INTO log_quota_reservations (lock_key, generation, estimate_bytes, owner)
       VALUES ('journal-sshd', 1, 2048, 'receiver-3')`
    );
    await expectReject(
      "UPDATE log_quota_reservations SET released_at = now() WHERE lock_key = 'journal-sshd' AND generation = 2"
    ); // a release needs a reason
  });

  it('app roles keep DML only: no extension or DDL privileges are granted by the migrations', async () => {
    await admin.query(`DROP ROLE IF EXISTS orch_om21_app`);
    await admin.query('CREATE ROLE orch_om21_app NOSUPERUSER NOLOGIN');
    await q(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON log_events, log_gaps, logagent_cursors, log_quota_reservations TO orch_om21_app'
    );
    await q('SET ROLE orch_om21_app');
    try {
      await expect(client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto')).rejects.toThrow();
      await expect(client.query('CREATE TABLE should_fail (a int)')).rejects.toThrow();
      await expect(client.query('ALTER TABLE log_gaps ADD COLUMN x int')).rejects.toThrow();
      await expect(client.query('DROP TABLE log_gaps')).rejects.toThrow();
    } finally {
      await client.query('RESET ROLE');
      await client.query(`SET ROLE ${OWNER_ROLE}`);
      await client.query(
        'REVOKE ALL ON log_events, log_gaps, logagent_cursors, log_quota_reservations FROM orch_om21_app'
      );
    }
  });
});
