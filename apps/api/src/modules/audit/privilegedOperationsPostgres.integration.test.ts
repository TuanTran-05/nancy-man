import { createHash, randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { Secret, TOTP } from 'otpauth';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { opsMigrationManifest } from '../../../../../packages/db/src/migrationManifest.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { PostgresPlatformTotpRepository } from '../auth/postgresPlatformTotpRepository.js';
import { createPlatformTotpService } from '../auth/platformTotpService.js';
import { createPrivilegedOperationService } from './privilegedOperationService.js';
import { prunePrivilegedAudit } from './privilegedAuditRetention.js';
import { PostgresAlertOutbox } from '../../../../notifier/src/outbox/postgresAlertOutbox.js';
import {
  createPostgresAlertDeliveryStore,
  dispatchPending
} from '../../../../notifier/src/outbox/dispatchPending.js';

const adminUrl = process.env.OPS_OM37_TEST_ADMIN_URL;
if (adminUrl) {
  const target = new URL(adminUrl);
  if (
    target.hostname !== '127.0.0.1' ||
    target.port !== '56471' ||
    target.username !== 'deploy' ||
    target.pathname !== '/postgres'
  ) {
    throw new Error('OPS_OM37_TEST_ADMIN_URL must target 127.0.0.1:56471/orch_* as deploy');
  }
}

const databaseName = `orch_om37_ops_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const migrationIds = [
  '0001_ops_foundation',
  '0002_error_operations',
  '0009_alert_delivery_outbox',
  '0035_ops_alert_sender',
  '0036_ops_privileged_outbox',
  '0037_ops_platform_totp',
  '0038_ops_platform_grants'
] as const;
const describePostgres = adminUrl ? describe : describe.skip;
const encryptionKey = Buffer.alloc(32, 37);
const principal = { kind: 'ops_user' as const, userId: 'edutrack-ops-cli', sessionId: 'cli' };
const recipient = {
  principalNs: 'platform_staff' as const,
  principalId: 'staff-zalo-1',
  linkGeneration: 4
};

describePostgres.sequential('OM-37 privileged operations on isolated PostgreSQL', () => {
  let admin: Client | undefined;
  let pool: Pool | undefined;
  let repository: PostgresPlatformTotpRepository;

  const database = () => createPoolDatabase(pool!);
  const service = () =>
    createPlatformTotpService({
      repository,
      directory: { verifyAdminByAuthUid: async () => ({ active: true, isAdmin: true }) },
      encryptionKey
    });
  const operationService = (now?: () => Date) =>
    createPrivilegedOperationService({
      database: database(),
      ...(now ? { now } : {})
    });

  beforeAll(async () => {
    if (!adminUrl) throw new Error('OPS_OM37_TEST_ADMIN_URL is required');
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const target = new URL(adminUrl);
    target.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: target.toString(), max: 6 });
    for (const id of migrationIds) {
      const migration = opsMigrationManifest.find((entry) => entry.id === id);
      if (!migration) throw new Error(`OM37_MIGRATION_MISSING:${id}`);
      await pool.query(migration.sql);
    }
    repository = new PostgresPlatformTotpRepository(database());
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }
  });

  function codeFor(uri: string, at: Date): string {
    const parsed = new URL(uri);
    const secret = Secret.fromBase32(parsed.searchParams.get('secret') ?? '');
    return new TOTP({ secret, algorithm: 'SHA1', digits: 6, period: 30 }).generate({
      timestamp: at.getTime()
    });
  }

  async function installOutboxFailure(phase?: string): Promise<void> {
    await pool!.query(`CREATE FUNCTION fail_om37_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${phase ? `NEW.phase = '${phase}'` : 'true'} THEN RAISE EXCEPTION 'OM37_TEST_OUTBOX_FAILURE'; END IF;
        RETURN NEW;
      END $$`);
    await pool!.query(
      'CREATE TRIGGER fail_om37_outbox BEFORE INSERT ON ops_privileged_outbox FOR EACH ROW EXECUTE FUNCTION fail_om37_outbox()'
    );
  }

  async function removeOutboxFailure(): Promise<void> {
    await pool!.query('DROP TRIGGER IF EXISTS fail_om37_outbox ON ops_privileged_outbox');
    await pool!.query('DROP FUNCTION IF EXISTS fail_om37_outbox()');
  }

  it('commits TOTP activation, audit, and outbox together; routes current-recipient deliveries through the OM-28-V sender', async () => {
    const authUid = `om37-enroll-${randomUUID()}`;
    const now = new Date('2026-12-12T03:00:15.000Z');
    const pending = await service().beginEnrollment({
      authUid,
      mode: 'enroll',
      now,
      actor: principal,
      requestId: `REQ_${randomUUID()}`
    });
    await service().confirmEnrollment({
      pendingId: pending.pendingId,
      authUid,
      code: codeFor(pending.otpauthUri, now),
      now
    });

    const operation = await pool!.query(
      'SELECT state, result_code FROM ops_privileged_operations WHERE operation_id = $1',
      [pending.pendingId]
    );
    expect(operation.rows).toEqual([{ state: 'succeeded', result_code: 'TOTP_ENROLLED' }]);
    const events = await pool!.query(
      'SELECT phase, actor_session_digest FROM ops_privileged_audit_entries WHERE operation_id = $1 ORDER BY audit_sequence',
      [pending.pendingId]
    );
    expect(events.rows.map((row) => row.phase)).toEqual(['admitted', 'succeeded']);
    expect(events.rows[1]?.actor_session_digest).toBe(events.rows[0]?.actor_session_digest);

    const outbox = new PostgresAlertOutbox(database());
    await expect(
      outbox.enqueuePrivilegedEvents({ recipients: [recipient], occurredAt: now })
    ).resolves.toBe(2);
    const deliveries = await pool!.query(
      `SELECT delivery_kind, issue_id, alert_rule_id, privileged_event_id, principal_id, link_generation
       FROM alert_deliveries ORDER BY requested_at, id`
    );
    expect(deliveries.rows).toHaveLength(2);
    expect(
      deliveries.rows.every(
        (row) =>
          row.delivery_kind === 'privileged_action' &&
          row.issue_id === null &&
          row.alert_rule_id === null
      )
    ).toBe(true);
    expect(deliveries.rows.map((row) => [row.principal_id, row.link_generation])).toEqual([
      [recipient.principalId, recipient.linkGeneration],
      [recipient.principalId, recipient.linkGeneration]
    ]);
    await expect(
      pool!.query(
        `INSERT INTO alert_deliveries
       (id, issue_id, alert_rule_id, privileged_event_id, delivery_kind, notification_channel, dedup_key)
       VALUES ($1, NULL, NULL, NULL, 'privileged_action', 'zalo', $2)`,
        [randomUUID(), `invalid-source-${randomUUID()}`]
      )
    ).rejects.toMatchObject({ code: '23514' });

    const send = vi.fn(async () => ({ receiptId: 'should-not-send' }));
    await dispatchPending({
      store: createPostgresAlertDeliveryStore(database()),
      verifier: {
        listCurrentAdminRecipients: async () => ({ status: 'available', recipients: [recipient] }),
        authorizeForSend: async () => ({ status: 'revoked' })
      },
      send,
      now: new Date(now.getTime() + 1_000),
      signal: new AbortController().signal
    });
    expect(send).not.toHaveBeenCalled();
    const skipped = await pool!.query(
      "SELECT count(*)::int AS count FROM alert_deliveries WHERE dispatch_state = 'quarantined'"
    );
    expect(skipped.rows[0]?.count).toBe(2);
  }, 30_000);

  it('records an expired pending enrollment as failed before replacing it', async () => {
    const authUid = `om37-expired-${randomUUID()}`;
    const startedAt = new Date('2026-12-12T03:00:15.000Z');
    const expiredAt = new Date(startedAt.getTime() + 10 * 60 * 1_000 + 1);
    const first = await service().beginEnrollment({
      authUid,
      mode: 'enroll',
      now: startedAt,
      actor: principal,
      requestId: `REQ_${randomUUID()}`
    });

    const replacement = await service().beginEnrollment({
      authUid,
      mode: 'enroll',
      now: expiredAt,
      actor: principal,
      requestId: `REQ_${randomUUID()}`
    });

    expect(replacement.pendingId).not.toBe(first.pendingId);
    expect(
      (
        await pool!.query(
          'SELECT state, result_code FROM ops_privileged_operations WHERE operation_id = $1',
          [first.pendingId]
        )
      ).rows
    ).toEqual([{ state: 'failed', result_code: 'TOTP_ENROLLMENT_EXPIRED' }]);
    expect(
      (
        await pool!.query(
          'SELECT phase FROM ops_privileged_audit_entries WHERE operation_id = $1 ORDER BY audit_sequence',
          [first.pendingId]
        )
      ).rows
    ).toEqual([{ phase: 'admitted' }, { phase: 'failed' }]);
    expect(
      (
        await pool!.query(
          'SELECT phase FROM ops_privileged_outbox WHERE operation_id = $1 ORDER BY requested_at, phase',
          [first.pendingId]
        )
      ).rows
    ).toEqual([{ phase: 'admitted' }, { phase: 'failed' }]);
  }, 30_000);

  it('rolls back factor creation and reset revocation when admission outbox insertion fails', async () => {
    const firstUid = `om37-enroll-fail-${randomUUID()}`;
    const now = new Date('2026-12-12T03:00:15.000Z');
    const requestId = `REQ_${randomUUID()}`;
    await installOutboxFailure();
    try {
      await expect(
        service().beginEnrollment({
          authUid: firstUid,
          mode: 'enroll',
          now,
          actor: principal,
          requestId
        })
      ).rejects.toThrow('OM37_TEST_OUTBOX_FAILURE');
    } finally {
      await removeOutboxFailure();
    }
    expect(
      (
        await pool!.query('SELECT factor_id FROM ops_platform_totp_factors WHERE auth_uid = $1', [
          firstUid
        ])
      ).rows
    ).toEqual([]);
    expect(
      (
        await pool!.query(
          'SELECT operation_id FROM ops_privileged_operations WHERE request_id = $1',
          [requestId]
        )
      ).rows
    ).toEqual([]);

    const authUid = `om37-reset-fail-${randomUUID()}`;
    const first = await service().beginEnrollment({
      authUid,
      mode: 'enroll',
      now,
      actor: principal,
      requestId: `REQ_${randomUUID()}`
    });
    await service().confirmEnrollment({
      pendingId: first.pendingId,
      authUid,
      code: codeFor(first.otpauthUri, now),
      now
    });
    const generation = (
      await pool!.query<{ generation: number }>(
        'SELECT generation FROM ops_platform_totp_factors WHERE factor_id = $1',
        [first.pendingId]
      )
    ).rows[0]!.generation;
    await pool!.query(
      `INSERT INTO ops_platform_grants
       (grant_id, auth_uid, session_id, factor_id, factor_generation, capability, target_key, subject_digest, expires_at)
       VALUES ($1, $2, 'session', $3, $4, 'variables_reveal', 'inventory', $5, $6)`,
      [
        randomUUID(),
        authUid,
        first.pendingId,
        generation,
        'a'.repeat(64),
        new Date(now.getTime() + 60_000)
      ]
    );
    await installOutboxFailure('admitted');
    try {
      await expect(
        service().beginEnrollment({
          authUid,
          mode: 'reset',
          now: new Date(now.getTime() + 1_000),
          actor: principal,
          requestId: `REQ_${randomUUID()}`
        })
      ).rejects.toThrow('OM37_TEST_OUTBOX_FAILURE');
    } finally {
      await removeOutboxFailure();
    }
    expect(
      (
        await pool!.query(
          'SELECT state FROM ops_platform_totp_factors WHERE auth_uid = $1 ORDER BY generation',
          [authUid]
        )
      ).rows
    ).toEqual([{ state: 'active' }]);
    expect(
      (
        await pool!.query('SELECT revoked_at FROM ops_platform_grants WHERE auth_uid = $1', [
          authUid
        ])
      ).rows[0]?.revoked_at
    ).toBeNull();
  }, 30_000);

  it('rolls back factor activation and terminal audit when completion outbox insertion fails', async () => {
    const authUid = `om37-complete-fail-${randomUUID()}`;
    const now = new Date('2026-12-12T03:00:15.000Z');
    const pending = await service().beginEnrollment({
      authUid,
      mode: 'enroll',
      now,
      actor: principal,
      requestId: `REQ_${randomUUID()}`
    });
    await installOutboxFailure('succeeded');
    try {
      await expect(
        service().confirmEnrollment({
          pendingId: pending.pendingId,
          authUid,
          code: codeFor(pending.otpauthUri, now),
          now
        })
      ).rejects.toThrow('OM37_TEST_OUTBOX_FAILURE');
    } finally {
      await removeOutboxFailure();
    }
    expect(
      (
        await pool!.query('SELECT state FROM ops_platform_totp_factors WHERE factor_id = $1', [
          pending.pendingId
        ])
      ).rows
    ).toEqual([{ state: 'pending' }]);
    expect(
      (
        await pool!.query('SELECT state FROM ops_privileged_operations WHERE operation_id = $1', [
          pending.pendingId
        ])
      ).rows
    ).toEqual([{ state: 'requested' }]);
    expect(
      (
        await pool!.query(
          'SELECT phase FROM ops_privileged_audit_entries WHERE operation_id = $1 ORDER BY audit_sequence',
          [pending.pendingId]
        )
      ).rows
    ).toEqual([{ phase: 'admitted' }]);
  }, 30_000);

  it('reconciles an already committed run once without retrying its side effect', async () => {
    const operationId = randomUUID();
    const now = new Date('2026-12-12T03:00:15.000Z');
    const operations = operationService(() => now);
    await operations.admitPrivilegedOperation({
      operationId,
      runId: 'RUN_OM37_001',
      actor: principal,
      action: 'variables_apply',
      safeTarget: 'application:billing',
      subjectDigest: createHash('sha256').update('fixture', 'utf8').digest('hex'),
      requestId: `REQ_${randomUUID()}`
    });
    const lookupRun = vi.fn(async () => 'succeeded' as const);
    await expect(
      operations.reconcilePrivilegedOperations({
        limit: 20,
        now,
        lookupRun,
        lookupExecution: async () => 'unknown'
      })
    ).resolves.toEqual({ resolved: 1, unknown: 0 });
    await expect(
      operations.reconcilePrivilegedOperations({
        limit: 20,
        now,
        lookupRun,
        lookupExecution: async () => 'unknown'
      })
    ).resolves.toEqual({ resolved: 0, unknown: 0 });
    expect(lookupRun).toHaveBeenCalledTimes(1);
    expect(
      (
        await pool!.query(
          'SELECT phase FROM ops_privileged_audit_entries WHERE operation_id = $1 ORDER BY audit_sequence',
          [operationId]
        )
      ).rows
    ).toEqual([{ phase: 'admitted' }, { phase: 'succeeded' }]);
    expect(
      (
        await pool!.query(
          `SELECT phase FROM ops_privileged_outbox WHERE operation_id = $1
       ORDER BY CASE phase WHEN 'admitted' THEN 0 ELSE 1 END`,
          [operationId]
        )
      ).rows
    ).toEqual([{ phase: 'admitted' }, { phase: 'succeeded' }]);
  }, 30_000);

  it('writes a signed six-month boundary before purging and preserves the next chain link', async () => {
    const retentionDatabaseName = `orch_om37_retention_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await admin!.query(`DROP DATABASE IF EXISTS ${retentionDatabaseName}`);
    await admin!.query(`CREATE DATABASE ${retentionDatabaseName}`);
    const retentionUrl = new URL(adminUrl!);
    retentionUrl.pathname = `/${retentionDatabaseName}`;
    const retentionPool = new Pool({ connectionString: retentionUrl.toString(), max: 4 });
    try {
      for (const id of migrationIds) {
        const migration = opsMigrationManifest.find((entry) => entry.id === id)!;
        await retentionPool.query(migration.sql);
      }
      let clock = new Date('2026-01-01T00:00:00.000Z');
      const retentionDatabase = createPoolDatabase(retentionPool);
      const operations = createPrivilegedOperationService({
        database: retentionDatabase,
        now: () => clock
      });
      const oldOperationId = randomUUID();
      await operations.admitPrivilegedOperation({
        operationId: oldOperationId,
        actor: principal,
        actorDisplay: 'Admin test',
        action: 'totp_reset',
        safeTarget: 'admin:staff-1',
        subjectDigest: 'b'.repeat(64),
        requestId: `REQ_${randomUUID()}`
      });
      await operations.completePrivilegedOperation({
        operationId: oldOperationId,
        phase: 'succeeded',
        resultCode: 'TOTP_ENROLLED',
        observedAt: new Date(clock.getTime() + 1_000)
      });
      clock = new Date('2026-12-12T00:00:00.000Z');
      await operations.admitPrivilegedOperation({
        operationId: randomUUID(),
        actor: principal,
        action: 'database_pii',
        safeTarget: 'database:ops',
        subjectDigest: 'c'.repeat(64),
        requestId: `REQ_${randomUUID()}`
      });
      expect(
        (
          await retentionPool.query<{ phase: string; occurred_at: Date }>(
            'SELECT phase, occurred_at FROM ops_privileged_audit_entries ORDER BY audit_sequence'
          )
        ).rows.map((row) => [row.phase, row.occurred_at.toISOString()])
      ).toEqual([
        ['admitted', '2026-01-01T00:00:00.000Z'],
        ['succeeded', '2026-01-01T00:00:01.000Z'],
        ['admitted', '2026-12-12T00:00:00.000Z']
      ]);
      const written: string[] = [];
      const result = await prunePrivilegedAudit({
        database: retentionDatabase,
        now: clock,
        ports: {
          sign: async (payload) => ({
            keyId: 'test-key-v1',
            signature: `fixture-signature-${createHash('sha256').update(payload).digest('hex')}`
          }),
          writeOutsideDatabase: async ({ checkpoint, signature }) => {
            written.push(`${checkpoint.entryHash}:${signature}`);
          }
        }
      });
      expect(result.prunedEntries).toBe(2);
      expect(result.checkpointId).not.toBeNull();
      expect(written).toHaveLength(1);
      const anchor = (
        await retentionPool.query(
          'SELECT boundary_hash FROM ops_privileged_audit_anchor WHERE singleton = true'
        )
      ).rows[0]?.boundary_hash;
      expect(anchor).toBe(written[0]?.split(':', 1)[0]);
      expect(
        (
          await retentionPool.query(
            'SELECT count(*)::int AS count FROM ops_privileged_audit_entries'
          )
        ).rows[0]?.count
      ).toBe(1);
      expect(
        (await retentionPool.query('SELECT previous_hash FROM ops_privileged_audit_entries'))
          .rows[0]?.previous_hash
      ).toBe(anchor);
      expect(
        (
          await retentionPool.query(
            'SELECT actor_ref, actor_display, safe_target, subject_digest, request_id FROM ops_privileged_operations WHERE operation_id = $1',
            [oldOperationId]
          )
        ).rows
      ).toEqual([
        {
          actor_ref: null,
          actor_display: null,
          safe_target: null,
          subject_digest: null,
          request_id: null
        }
      ]);
    } finally {
      await retentionPool.end();
      await admin!.query(`DROP DATABASE IF EXISTS ${retentionDatabaseName}`);
    }
  }, 30_000);
});
