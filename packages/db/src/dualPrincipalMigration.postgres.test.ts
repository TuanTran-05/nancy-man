import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrateOpsDatabase } from './migrate.js';

// Real PostgreSQL, OM-13. Only the shared test cluster and a private orch_om13_* DB are accepted.
const adminUrl = process.env.OM13_TEST_ADMIN_URL; // postgres://deploy@127.0.0.1:56471/postgres
const databaseName = process.env.OM13_TEST_DATABASE_NAME;

if (adminUrl) {
  const target = new URL(adminUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== '56471' || target.username !== 'deploy') {
    throw new Error('OM13_TEST_ADMIN_URL must target the test cluster 127.0.0.1:56471 as deploy');
  }
  if (!databaseName || !/^orch_om13_[a-z0-9_]+$/u.test(databaseName)) {
    throw new Error('OM13_TEST_DATABASE_NAME must match orch_om13_*');
  }
}

const OWNER_ROLE = 'orch_om13_owner';

describe.skipIf(!adminUrl)('OM-13 dual principal migrations (real PostgreSQL)', () => {
  let client: Client;
  let admin: Client;
  const q = async <T = Record<string, unknown>>(sql: string, parameters: unknown[] = []) =>
    (await client.query(sql, parameters)).rows as T[];

  async function expectReject(sql: string, parameters: unknown[] = []) {
    await client.query('BEGIN');
    try {
      await expect(client.query(sql, parameters)).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK');
    }
  }

  const ids = {
    user: randomUUID(),
    session: randomUUID(),
    issue: randomUUID(),
    event: randomUUID()
  };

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
    await client.query(`SET ROLE ${OWNER_ROLE}`); // migration runs as a non-superuser owner
    const sup = await q<{ rolsuper: boolean }>(
      'SELECT rolsuper FROM pg_roles WHERE rolname = current_user'
    );
    expect(sup[0]!.rolsuper).toBe(false);
    await migrateOpsDatabase({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
        rows: (await client.query(sql, [...parameters] as never[])).rows as T[]
      })
    });
    await q(`INSERT INTO platform_staff_identities (auth_uid, display_name) VALUES ('uid_1', 'V')`);
    await q(
      `INSERT INTO ops_users (id, username, email, display_name, role, status)
       VALUES ($1, 'om13user', $2, 'T', 'ops_owner', 'active')`,
      [ids.user, `${ids.user}@example.test`]
    );
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin?.end();
  });

  it('creates the 15 flags all disabled and the nonce/staff tables', async () => {
    const flags = await q<{ key: string; enabled: boolean }>('SELECT key, enabled FROM ops_feature_flags');
    expect(flags).toHaveLength(15);
    expect(flags.every((flag) => flag.enabled === false)).toBe(true);
    await q('SELECT nonce, expires_at FROM ops_assertion_nonces LIMIT 1');
    await q('SELECT auth_uid, display_name, first_seen_at, last_seen_at FROM platform_staff_identities LIMIT 1');
  });

  it('existing rows keep <p>_kind ops_user on every actor table', async () => {
    const tables: Array<[string, string]> = [
      ['error_issue_activity', 'actor_kind'],
      ['error_issues', 'assigned_kind'],
      ['incidents', 'declared_by_kind'],
      ['incident_issues', 'linked_by_kind'],
      ['ops_config_changes', 'actor_kind'],
      ['ops_config_runs', 'actor_kind'],
      ['ops_config_application_blocks', 'blocked_actor_kind'],
      ['ops_config_application_blocks', 'acknowledged_actor_kind'],
      ['ops_config_application_blocks', 'cleared_actor_kind'],
      ['sql_executions', 'actor_kind'],
      ['ops_audit_entries', 'actor_kind']
    ];
    for (const [table, column] of tables) {
      const meta = await q<{ column_default: string; is_nullable: string }>(
        `SELECT column_default, is_nullable FROM information_schema.columns
         WHERE table_name = $1 AND column_name = $2`,
        [table, column]
      );
      expect(meta, `${table}.${column}`).toHaveLength(1);
      expect(meta[0]!.column_default).toContain("'ops_user'");
      expect(meta[0]!.is_nullable).toBe('NO');
    }
  });

  it('legacy insert without new columns succeeds and CHECK rejects a mixed actor', async () => {
    // legacy insert, exactly the pre-OM-13 column list used by PostgresIssueWorkflow
    await q(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_user_id)
       VALUES ($1, 'INC_ABCDEFGH', 'x', 'low', $2)`,
      [randomUUID(), ids.user]
    );
    // mixed: ops_user kind with a platform uid
    await expectReject(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_kind, declared_by_platform_uid, declared_by_session_ref)
       VALUES ($1, 'INC_ABCDEFGI', 'x', 'low', 'ops_user', 'uid_1', 'r')`,
      [randomUUID()]
    );
    // mixed: platform_staff kind that still carries the legacy user id
    await expectReject(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_user_id, declared_by_kind, declared_by_platform_uid, declared_by_session_ref)
       VALUES ($1, 'INC_ABCDEFGJ', 'x', 'low', $2, 'platform_staff', 'uid_1', 'r')`,
      [randomUUID(), ids.user]
    );
    // clean platform_staff row is accepted
    await q(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_kind, declared_by_platform_uid, declared_by_session_ref)
       VALUES ($1, 'INC_ABCDEFGK', 'x', 'low', 'platform_staff', 'uid_1', $2)`,
      [randomUUID(), 'r'.repeat(64)]
    );
  });

  it('ops_user row still requires actor_user_id/session on formerly NOT NULL tables', async () => {
    await expectReject(
      `INSERT INTO sql_executions (id, execution_key, execution_kind, status, reason, redacted_sql, normalized_fingerprint)
       VALUES ($1, $2, 'read', 'previewed', 'reason', 'select 1', $3)`,
      [randomUUID(), `k-${randomUUID()}`, 'a'.repeat(64)]
    );
    // platform_staff may omit the legacy columns
    await q(
      `INSERT INTO sql_executions (id, execution_key, execution_kind, status, reason, redacted_sql, normalized_fingerprint,
                                   actor_kind, actor_platform_uid, actor_session_ref)
       VALUES ($1, $2, 'read', 'previewed', 'reason', 'select 1', $3, 'platform_staff', 'uid_1', $4)`,
      [randomUUID(), `k-${randomUUID()}`, 'a'.repeat(64), 'r'.repeat(64)]
    );
  });

  it('application block ack/clear pairs accept a platform principal', async () => {
    const definition = await q<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'ops_config_application_blocks'::regclass AND contype = 'c'`
    );
    const joined = definition.map((row) => row.def).join('\n');
    expect(joined).toContain('acknowledged_actor_platform_uid');
    expect(joined).toContain('cleared_actor_platform_uid');
  });

  it('legacy read path returns a staff row without crashing (legacy columns are NULL)', async () => {
    const rows = await q<{ declared_by_user_id: string | null }>(
      `SELECT declared_by_user_id FROM incidents WHERE declared_by_kind = 'platform_staff'`
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.declared_by_user_id).toBeNull();
  });

  it('audit entries: v1 default, v2 staff row accepted, mixed rejected', async () => {
    await q(
      `INSERT INTO ops_audit_entries (id, action, subject_type, metadata, entry_hash)
       VALUES ($1, 'sql.previewed', 'sql_execution', '{}', $2)`,
      [randomUUID(), 'a'.repeat(64)]
    );
    const [row] = await q<{ format_version: number; actor_kind: string }>(
      'SELECT format_version, actor_kind FROM ops_audit_entries LIMIT 1'
    );
    expect(row).toEqual({ format_version: 1, actor_kind: 'ops_user' });
    await q(
      `INSERT INTO ops_audit_entries (id, action, subject_type, metadata, previous_hash, entry_hash, format_version, actor_kind, actor_platform_uid)
       VALUES ($1, 'sql.previewed', 'sql_execution', '{}', $2, $3, 2, 'platform_staff', 'uid_1')`,
      [randomUUID(), 'a'.repeat(64), 'b'.repeat(64)]
    );
    await expectReject(
      `INSERT INTO ops_audit_entries (id, action, subject_type, metadata, entry_hash, format_version, actor_kind, actor_platform_uid)
       VALUES ($1, 'sql.previewed', 'sql_execution', '{}', $2, 2, 'ops_user', 'uid_1')`,
      [randomUUID(), 'c'.repeat(64)]
    );
  });
});
