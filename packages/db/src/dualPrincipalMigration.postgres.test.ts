import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { fileURLToPath } from 'node:url';

import { migrateOpsDatabase } from './migrate.js';
import { opsMigrationManifest } from './migrationManifest.js';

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

// The legacy repositories live in apps/api, a different tsc project than packages/db. They are
// loaded at runtime (not statically imported) so `tsc -b` keeps the project boundary intact.
type Db = { query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }> };
type LegacyRepositories = {
  workflow: {
    transition(input: object): Promise<boolean>;
    comment(input: object): Promise<boolean>;
    assign(input: object): Promise<boolean>;
  };
  inbox: {
    list(input: { limit: number }): Promise<{ issues: Array<{ id: string }> }>;
    detail(id: string): Promise<{ activities: unknown[] } | null>;
  };
  incidents: {
    create(input: object): Promise<{ id: string } | null>;
    linkIssue(input: object): Promise<boolean>;
    list(input: { limit: number }): Promise<Array<{ title: string; linkedIssueCount: number }>>;
  };
};
async function loadLegacyRepositories(database: Db): Promise<LegacyRepositories> {
  const load = async (relative: string) =>
    import(/* @vite-ignore */ fileURLToPath(new URL(relative, import.meta.url)));
  const { PostgresIssueWorkflow } = await load('../../../apps/api/src/modules/issues/postgresIssueWorkflow.ts');
  const { PostgresIssueInbox } = await load('../../../apps/api/src/modules/issues/postgresIssueInbox.ts');
  const { PostgresIncidentStore } = await load('../../../apps/api/src/modules/incidents/postgresIncidentStore.ts');
  return {
    workflow: new PostgresIssueWorkflow(database),
    inbox: new PostgresIssueInbox(database),
    incidents: new PostgresIncidentStore(database)
  };
}

describe.skipIf(!adminUrl)('OM-13 dual principal migrations (real PostgreSQL)', () => {
  let client: Client;
  let admin: Client;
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

  const ids = {
    user: randomUUID(),
    otherUser: randomUUID(),
    session: randomUUID(),
    issue: randomUUID(),
    issue2: randomUUID(),
    activity: randomUUID(),
    incident: randomUUID(),
    change: randomUUID(),
    run: randomUUID(),
    sqlExecution: randomUUID(),
    audit: randomUUID()
  };
  const hash64 = (c: string) => c.repeat(64);
  const database = {
    query: async <T>(sql: string, parameters: readonly unknown[] = []) => ({
      rows: (await client.query(sql, [...parameters] as never[])).rows as T[]
    })
  };

  async function seedLegacyRows() {
    await q(
      `INSERT INTO ops_users (id, username, email, display_name, role, status)
       VALUES ($1, 'om13user', $2, 'T', 'ops_owner', 'active'), ($3, 'om13other', $4, 'O', 'ops_owner', 'active')`,
      [ids.user, `${ids.user}@example.test`, ids.otherUser, `${ids.otherUser}@example.test`]
    );
    await q(
      `INSERT INTO ops_sessions (id, user_id, session_hash, csrf_secret_hash, idle_expires_at,
                                 absolute_expires_at, ip_hash, user_agent)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour', now() + interval '2 hours', $5, 'vitest')`,
      [ids.session, ids.user, hash64('1'), hash64('2'), hash64('3')]
    );
    await q(
      `INSERT INTO error_issues (id, fingerprint, title, source, severity, first_seen_at, last_seen_at, assigned_user_id)
       VALUES ($1, 'fp-1', 'Legacy issue', 'api', 'high', now(), now(), $2),
              ($3, 'fp-2', 'Second issue', 'api', 'low', now(), now(), NULL)`,
      [ids.issue, ids.user, ids.issue2]
    );
    await q(
      `INSERT INTO error_issue_activity (id, issue_id, actor_user_id, activity_type) VALUES ($1, $2, $3, 'assigned')`,
      [ids.activity, ids.issue, ids.user]
    );
    await q(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_user_id)
       VALUES ($1, 'INC_LEGACY001', 'Legacy incident', 'low', $2)`,
      [ids.incident, ids.user]
    );
    await q(`INSERT INTO incident_issues (incident_id, issue_id, linked_by_user_id) VALUES ($1, $2, $3)`, [
      ids.incident,
      ids.issue,
      ids.user
    ]);
    await q(
      `INSERT INTO ops_config_changes (id, actor_user_id, actor_session_id, application_id, state, reason,
                                       catalog_version, manifest_version, key_version, impact_plan, expires_at)
       VALUES ($1, $2, $3, 'app-legacy', 'DRAFT', 'legacy reason', 'c1', 'm1', 'k1', '{}'::jsonb, now() + interval '1 day')`,
      [ids.change, ids.user, ids.session]
    );
    await q(
      `INSERT INTO ops_config_runs (id, change_id, run_id, transition_id, event_id, sequence_number,
                                    from_state, state, actor_user_id, actor_session_id)
       VALUES ($1, $2, $3, $4, $5, 1, 'DRAFT', 'VALIDATING', $6, $7)`,
      [ids.run, ids.change, randomUUID(), randomUUID(), randomUUID(), ids.user, ids.session]
    );
    await q(
      `INSERT INTO ops_config_application_blocks (application_id, failed_run_id, failed_change_id, reason_code,
                                                  blocked_actor_user_id)
       VALUES ('app-legacy', $1, $2, 'RUN_FAILED', $3)`,
      [ids.run, ids.change, ids.user]
    );
    await q(
      `INSERT INTO sql_executions (id, execution_key, actor_user_id, session_id, execution_kind, status, reason,
                                   redacted_sql, normalized_fingerprint)
       VALUES ($1, 'legacy-key', $2, $3, 'read', 'previewed', 'legacy', 'select 1', $4)`,
      [ids.sqlExecution, ids.user, ids.session, hash64('a')]
    );
    await q(
      `INSERT INTO ops_audit_entries (id, action, subject_type, metadata, entry_hash)
       VALUES ($1, 'sql.previewed', 'sql_execution', '{}', $2)`,
      [ids.audit, hash64('a')]
    );
  }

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
    // Migrate 0001-0025 first, seed rows with the pre-OM-13 column lists, then apply 0026-0028.
    await q(`CREATE TABLE IF NOT EXISTS ops_schema_migrations (
      migration_id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum char(64))`);
    for (const migration of opsMigrationManifest.filter((m) => m.id < '0026')) {
      await client.query('BEGIN');
      await client.query(migration.sql);
      await client.query('INSERT INTO ops_schema_migrations (migration_id, checksum) VALUES ($1, $2)', [
        migration.id,
        migration.checksum
      ]);
      await client.query('COMMIT');
    }
    await seedLegacyRows();
    const applied = await migrateOpsDatabase(database);
    expect(applied.appliedMigrations.every((id) => id >= '0026')).toBe(true);
    // OM-13 owns 0026–0028; later tasks (e.g. OM-19b 0029) may add migrations after them.
    expect(applied.appliedMigrations.filter((id) => id < '0029')).toHaveLength(3);
    await q(`INSERT INTO platform_staff_identities (auth_uid, display_name) VALUES ('uid_1', 'V')`);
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

  it('existing rows seeded before 0026-0028 keep <p>_kind ops_user and their legacy user/session ids', async () => {
    const checks: Array<[string, string, string, string, string, unknown]> = [
      // table, id column, id value, kind column, legacy column, legacy value
      ['error_issue_activity', 'id', ids.activity, 'actor_kind', 'actor_user_id', ids.user],
      ['error_issues', 'id', ids.issue, 'assigned_kind', 'assigned_user_id', ids.user],
      ['incidents', 'id', ids.incident, 'declared_by_kind', 'declared_by_user_id', ids.user],
      ['ops_config_changes', 'id', ids.change, 'actor_kind', 'actor_user_id', ids.user],
      ['ops_config_runs', 'id', ids.run, 'actor_kind', 'actor_user_id', ids.user],
      ['sql_executions', 'id', ids.sqlExecution, 'actor_kind', 'actor_user_id', ids.user],
      ['ops_audit_entries', 'id', ids.audit, 'actor_kind', 'actor_user_id', null]
    ];
    for (const [table, idColumn, idValue, kindColumn, legacyColumn, legacyValue] of checks) {
      const rows = await q<Record<string, unknown>>(
        `SELECT ${kindColumn} AS kind, ${legacyColumn} AS legacy FROM ${table} WHERE ${idColumn} = $1`,
        [idValue]
      );
      expect(rows, table).toHaveLength(1);
      expect(rows[0], table).toEqual({ kind: 'ops_user', legacy: legacyValue });
    }
    const link = await q(
      `SELECT linked_by_kind AS kind, linked_by_user_id AS legacy FROM incident_issues WHERE incident_id = $1`,
      [ids.incident]
    );
    expect(link).toEqual([{ kind: 'ops_user', legacy: ids.user }]);
    const block = await q(
      `SELECT blocked_actor_kind AS blocked, acknowledged_actor_kind AS ack, cleared_actor_kind AS cleared,
              blocked_actor_user_id AS legacy
       FROM ops_config_application_blocks WHERE application_id = 'app-legacy'`
    );
    expect(block).toEqual([{ blocked: 'ops_user', ack: 'ops_user', cleared: 'ops_user', legacy: ids.user }]);
    const audit = await q(`SELECT format_version, actor_platform_uid FROM ops_audit_entries WHERE id = $1`, [
      ids.audit
    ]);
    expect(audit).toEqual([{ format_version: 1, actor_platform_uid: null }]);
  });

  it('every actor column defaults to ops_user and is NOT NULL', async () => {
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

  it('legacy writes through the pre-OM-13 repositories and SQL succeed on every table and stay ops_user', async () => {
    const { workflow, incidents } = await loadLegacyRepositories(database);
    // error_issue_activity (+ error_issues status), exactly as man calls them today
    expect(await workflow.transition({ issueId: ids.issue2, status: 'acknowledged', actorUserId: ids.user })).toBe(true);
    expect(await workflow.comment({ issueId: ids.issue2, comment: 'legacy comment', actorUserId: ids.user })).toBe(true);
    // error_issues.assigned_* (assign, then unassign)
    expect(await workflow.assign({ issueId: ids.issue2, assignedUserId: ids.otherUser, actorUserId: ids.user })).toBe(true);
    const assigned = await q(
      `SELECT assigned_user_id, assigned_kind, assigned_platform_uid FROM error_issues WHERE id = $1`,
      [ids.issue2]
    );
    expect(assigned).toEqual([
      { assigned_user_id: ids.otherUser, assigned_kind: 'ops_user', assigned_platform_uid: null }
    ]);
    expect(await workflow.assign({ issueId: ids.issue2, assignedUserId: null, actorUserId: ids.user })).toBe(true);
    const activity = await q<{ actor_kind: string; actor_user_id: string }>(
      `SELECT actor_kind, actor_user_id FROM error_issue_activity WHERE issue_id = $1`,
      [ids.issue2]
    );
    expect(activity).toHaveLength(4);
    expect(activity.every((row) => row.actor_kind === 'ops_user' && row.actor_user_id === ids.user)).toBe(true);

    // incidents + incident_issues
    const created = await incidents.create({
      actorUserId: ids.user,
      title: 'legacy created',
      severity: 'low',
      issueIds: [ids.issue]
    });
    expect(created).not.toBeNull();
    expect(await incidents.linkIssue({ incidentId: created!.id, issueId: ids.issue2, actorUserId: ids.user })).toBe(true);
    const kinds = await q(
      `SELECT i.declared_by_kind, l.linked_by_kind
       FROM incidents i JOIN incident_issues l ON l.incident_id = i.id WHERE i.id = $1 ORDER BY l.issue_id`,
      [created!.id]
    );
    expect(kinds).toHaveLength(2);
    expect(kinds.every((row) => JSON.stringify(row) === '{"declared_by_kind":"ops_user","linked_by_kind":"ops_user"}')).toBe(true);

    // ops_config_changes / ops_config_runs: the exact pre-OM-13 column lists
    const change2 = randomUUID();
    await q(
      `INSERT INTO ops_config_changes (id, actor_user_id, actor_session_id, application_id, state, reason,
                                       catalog_version, manifest_version, key_version, impact_plan, expires_at)
       VALUES ($1, $2, $3, 'app-legacy-2', 'DRAFT', 'legacy reason', 'c1', 'm1', 'k1', '{}'::jsonb, now() + interval '1 day')`,
      [change2, ids.user, ids.session]
    );
    const run2 = randomUUID();
    await q(
      `INSERT INTO ops_config_runs (id, change_id, run_id, transition_id, event_id, sequence_number,
                                    from_state, state, actor_user_id, actor_session_id)
       VALUES ($1, $2, $3, $4, $5, 1, 'DRAFT', 'VALIDATING', $6, $7)`,
      [run2, change2, randomUUID(), randomUUID(), randomUUID(), ids.user, ids.session]
    );
    // ops_config_application_blocks: blocked, acknowledged, cleared (legacy columns only)
    await q(
      `INSERT INTO ops_config_application_blocks (application_id, failed_run_id, failed_change_id, reason_code,
                                                  blocked_actor_user_id)
       VALUES ('app-legacy-2', $1, $2, 'RUN_FAILED', $3)`,
      [run2, change2, ids.user]
    );
    await q(
      `UPDATE ops_config_application_blocks SET acknowledged_actor_user_id = $2, acknowledged_at = now()
       WHERE application_id = $1 AND cleared_at IS NULL`,
      ['app-legacy-2', ids.user]
    );
    await q(
      `UPDATE ops_config_application_blocks SET cleared_actor_user_id = $2, cleared_at = now(),
         clear_remediation_summary = 'fixed the thing' WHERE application_id = $1 AND cleared_at IS NULL`,
      ['app-legacy-2', ids.user]
    );
    // sql_executions with a valid ops_user
    await q(
      `INSERT INTO sql_executions (id, execution_key, actor_user_id, session_id, execution_kind, status, reason,
                                   redacted_sql, normalized_fingerprint)
       VALUES ($1, $2, $3, $4, 'read', 'previewed', 'legacy', 'select 1', $5)`,
      [randomUUID(), `k-${randomUUID()}`, ids.user, ids.session, hash64('b')]
    );
    const after = await q<Record<string, string>>(
      `SELECT
         (SELECT string_agg(DISTINCT actor_kind, ',') FROM ops_config_changes) AS changes,
         (SELECT string_agg(DISTINCT actor_kind, ',') FROM ops_config_runs) AS runs,
         (SELECT string_agg(DISTINCT blocked_actor_kind || '/' || acknowledged_actor_kind || '/' || cleared_actor_kind, ',')
            FROM ops_config_application_blocks) AS blocks,
         (SELECT string_agg(DISTINCT actor_kind, ',') FROM sql_executions) AS sql`
    );
    expect(after).toEqual([
      { changes: 'ops_user', runs: 'ops_user', blocks: 'ops_user/ops_user/ops_user', sql: 'ops_user' }
    ]);
  });

  it('CHECK rejects a mixed actor (incidents) and accepts a clean platform_staff row', async () => {
    await expectReject(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_kind, declared_by_platform_uid, declared_by_session_ref)
       VALUES ($1, 'INC_ABCDEFGI', 'x', 'low', 'ops_user', 'uid_1', 'r')`,
      [randomUUID()]
    );
    await expectReject(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_user_id, declared_by_kind, declared_by_platform_uid, declared_by_session_ref)
       VALUES ($1, 'INC_ABCDEFGJ', 'x', 'low', $2, 'platform_staff', 'uid_1', 'r')`,
      [randomUUID(), ids.user]
    );
    await q(
      `INSERT INTO incidents (id, incident_key, title, severity, declared_by_kind, declared_by_platform_uid, declared_by_session_ref)
       VALUES ($1, 'INC_ABCDEFGK', 'staff declared', 'low', 'platform_staff', 'uid_1', $2)`,
      [randomUUID(), 'r'.repeat(64)]
    );
  });

  it('ops_user row still requires actor_user_id/session on formerly NOT NULL tables', async () => {
    await expectReject(
      `INSERT INTO sql_executions (id, execution_key, execution_kind, status, reason, redacted_sql, normalized_fingerprint)
       VALUES ($1, $2, 'read', 'previewed', 'reason', 'select 1', $3)`,
      [randomUUID(), `k-${randomUUID()}`, 'a'.repeat(64)]
    );
    await expectReject(
      `INSERT INTO ops_config_changes (id, application_id, state, reason, catalog_version, manifest_version, key_version, impact_plan, expires_at)
       VALUES ($1, 'app-x', 'DRAFT', 'reason', 'c', 'm', 'k', '{}'::jsonb, now() + interval '1 day')`,
      [randomUUID()]
    );
    await q(
      `INSERT INTO sql_executions (id, execution_key, execution_kind, status, reason, redacted_sql, normalized_fingerprint,
                                   actor_kind, actor_platform_uid, actor_session_ref)
       VALUES ($1, $2, 'read', 'previewed', 'reason', 'select 1', $3, 'platform_staff', 'uid_1', $4)`,
      [randomUUID(), `k-${randomUUID()}`, 'a'.repeat(64), 'r'.repeat(64)]
    );
  });

  it('application block ack/clear pairs accept a platform principal and still reject half-filled pairs', async () => {
    const runId = randomUUID();
    const changeId = randomUUID();
    await q(
      `INSERT INTO ops_config_changes (id, actor_kind, actor_platform_uid, actor_session_ref, application_id, state, reason,
                                       catalog_version, manifest_version, key_version, impact_plan, expires_at)
       VALUES ($1, 'platform_staff', 'uid_1', $2, 'app-staff', 'DRAFT', 'staff reason', 'c', 'm', 'k', '{}'::jsonb, now() + interval '1 day')`,
      [changeId, hash64('c')]
    );
    await q(
      `INSERT INTO ops_config_runs (id, change_id, run_id, transition_id, event_id, sequence_number, from_state, state,
                                    actor_kind, actor_platform_uid, actor_session_ref)
       VALUES ($1, $2, $3, $4, $5, 1, 'DRAFT', 'VALIDATING', 'platform_staff', 'uid_1', $6)`,
      [runId, changeId, randomUUID(), randomUUID(), randomUUID(), hash64('c')]
    );
    await q(
      `INSERT INTO ops_config_application_blocks (application_id, failed_run_id, failed_change_id, reason_code,
         blocked_actor_kind, blocked_actor_platform_uid, blocked_actor_session_ref)
       VALUES ('app-staff', $1, $2, 'RUN_FAILED', 'platform_staff', 'uid_1', $3)`,
      [runId, changeId, hash64('c')]
    );
    // half-filled pairs are rejected: platform ack without acknowledged_at, cleared_at without any actor
    await expectReject(
      `UPDATE ops_config_application_blocks SET acknowledged_actor_kind = 'platform_staff',
         acknowledged_actor_platform_uid = 'uid_1', acknowledged_actor_session_ref = 'r'
       WHERE application_id = 'app-staff'`
    );
    await expectReject(
      `UPDATE ops_config_application_blocks SET cleared_at = now(), clear_remediation_summary = 'fixed it'
       WHERE application_id = 'app-staff'`
    );
    const names = (
      await q<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'ops_config_application_blocks'::regclass AND contype = 'c'`
      )
    ).map((row) => row.conname);
    expect(names).toEqual(
      expect.arrayContaining([
        'ops_config_application_blocks_blocked_actor_principal_check',
        'ops_config_app_blocks_ack_actor_principal_check',
        'ops_config_application_blocks_cleared_actor_principal_check',
        'ops_config_application_blocks_acknowledged_pair_check',
        'ops_config_application_blocks_cleared_pair_check'
      ])
    );
    // a platform ack that mixes in a legacy user id is rejected by the principal CHECK
    await expectReject(
      `UPDATE ops_config_application_blocks SET acknowledged_actor_kind = 'platform_staff',
         acknowledged_actor_user_id = $1, acknowledged_actor_platform_uid = 'uid_1',
         acknowledged_actor_session_ref = 'r', acknowledged_at = now()
       WHERE application_id = 'app-staff'`,
      [ids.user]
    );
    await q(
      `UPDATE ops_config_application_blocks SET acknowledged_actor_kind = 'platform_staff',
         acknowledged_actor_platform_uid = 'uid_1', acknowledged_actor_session_ref = 'r', acknowledged_at = now()
       WHERE application_id = 'app-staff'`
    );
    await q(
      `UPDATE ops_config_application_blocks SET cleared_actor_kind = 'platform_staff',
         cleared_actor_platform_uid = 'uid_1', cleared_actor_session_ref = 'r', cleared_at = now(),
         clear_remediation_summary = 'fixed by staff'
       WHERE application_id = 'app-staff'`
    );
    const row = await q(
      `SELECT blocked_actor_kind AS b, acknowledged_actor_kind AS a, cleared_actor_kind AS c
       FROM ops_config_application_blocks WHERE application_id = 'app-staff'`
    );
    expect(row).toEqual([{ b: 'platform_staff', a: 'platform_staff', c: 'platform_staff' }]);
  });

  it('legacy read repositories return platform_staff rows without crashing (legacy columns are NULL)', async () => {
    const { workflow, inbox, incidents } = await loadLegacyRepositories(database);
    // staff acts on issue 1 through the new overloads, then the old read paths run over those rows
    const staff = { kind: 'platform_staff' as const, authUid: 'uid_1', sessionRef: 'r'.repeat(64) };
    expect(await workflow.assign({ issueId: ids.issue, actor: staff, assignee: staff })).toBe(true);
    expect(await workflow.comment({ issueId: ids.issue, comment: 'from staff', actor: staff })).toBe(true);
    await q(
      `INSERT INTO incident_issues (incident_id, issue_id, linked_by_kind, linked_by_platform_uid, linked_by_session_ref)
       SELECT id, $1::uuid, 'platform_staff', 'uid_1', $2::text FROM incidents WHERE declared_by_kind = 'platform_staff'`,
      [ids.issue2, hash64('d')]
    );

    const { issues: list } = await inbox.list({ limit: 10 });
    expect(list.map((issue) => issue.id).sort()).toEqual([ids.issue, ids.issue2].sort());
    const detail = await inbox.detail(ids.issue);
    expect(detail).not.toBeNull();
    const staffActivities = (detail!.activities as Array<{ actorUserId: string | null; actorDisplayName: string | null }>).filter(
      (activity) => activity.actorUserId === null
    );
    expect(staffActivities.length).toBeGreaterThanOrEqual(2);
    expect(staffActivities.every((activity) => activity.actorDisplayName === null)).toBe(true);

    const incidentList = await incidents.list({ limit: 10 });
    expect(incidentList.length).toBeGreaterThanOrEqual(3);
    const staffIncident = incidentList.find((incident) => incident.title === 'staff declared');
    expect(staffIncident?.linkedIssueCount).toBe(1);
    const raw = await q<{ declared_by_user_id: string | null }>(
      `SELECT declared_by_user_id FROM incidents WHERE declared_by_kind = 'platform_staff'`
    );
    expect(raw).toHaveLength(1);
    expect(raw[0]!.declared_by_user_id).toBeNull();
  });

  it('audit entries: v1 default, v2 staff row accepted, mixed and v1-staff rejected', async () => {
    const [row] = await q<{ format_version: number; actor_kind: string }>(
      'SELECT format_version, actor_kind FROM ops_audit_entries WHERE id = $1',
      [ids.audit]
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
    // platform_staff may only be written as format_version 2 (kills the "drop format_version = 2" mutation)
    await expectReject(
      `INSERT INTO ops_audit_entries (id, action, subject_type, metadata, entry_hash, format_version, actor_kind, actor_platform_uid)
       VALUES ($1, 'sql.previewed', 'sql_execution', '{}', $2, 1, 'platform_staff', 'uid_1')`,
      [randomUUID(), 'd'.repeat(64)]
    );
    await expectReject(
      `INSERT INTO ops_audit_entries (id, action, subject_type, metadata, entry_hash, format_version, actor_kind, actor_user_id, actor_platform_uid)
       VALUES ($1, 'sql.previewed', 'sql_execution', '{}', $2, 2, 'platform_staff', $3, 'uid_1')`,
      [randomUUID(), 'e'.repeat(64), ids.user]
    );
  });
});
