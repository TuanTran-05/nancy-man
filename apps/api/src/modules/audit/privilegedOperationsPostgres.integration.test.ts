import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, Pool } from 'pg';
import { Secret, TOTP } from 'otpauth';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { opsMigrationManifest } from '../../../../../packages/db/src/migrationManifest.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import {
  createPlatformGrantService,
  PostgresPlatformGrantRepository
} from '../auth/platformGrantService.js';
import { PostgresPlatformTotpRepository } from '../auth/postgresPlatformTotpRepository.js';
import { createPlatformTotpService } from '../auth/platformTotpService.js';
import { createPrivilegedOperationService } from './privilegedOperationService.js';
import {
  prunePrivilegedAudit,
  type PrivilegedAuditBoundaryCheckpoint
} from './privilegedAuditRetention.js';
import { FilePrivilegedAuditCheckpointAdapter, createLocalPrivilegedAuditCheckpointStorage } from './privilegedAuditCheckpointStore.js';
import { runPrivilegedAuditRetentionJob } from './privilegedAuditRetentionJob.js';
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
  '0026_platform_identity_foundation',
  '0035_ops_alert_sender',
  '0036_ops_privileged_outbox',
  '0037_ops_platform_totp',
  '0038_ops_platform_grants',
  '0041_ops_privileged_audit_retention'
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
  let createdRetentionRole = false;

  const database = () => createPoolDatabase(pool!);
  const service = () =>
    createPlatformTotpService({
      repository,
      directory: { verifyAdminByAuthUid: async () => ({ active: true, isAdmin: true }) },
      encryptionKey
    });
  const operationService = (now?: () => Date) => {
    const db = database();
    const platformGrants = createPlatformGrantService({
      repository: new PostgresPlatformGrantRepository(db),
      encryptionKey,
      rateLimitPepper: 'r'.repeat(40),
      resolveSubject: async (_context, subject) => ({ subject, targetLabel: 'OM-37 fixture' })
    });
    return createPrivilegedOperationService({
      database: db,
      platformGrants,
      ...(now ? { now } : {})
    });
  };

  async function installGrant(input: {
    now: Date;
    capability: 'variables_reveal' | 'variables_apply' | 'database_pii' | 'sql_read_preview' | 'sql_write';
    targetKey: string;
    subjectDigest: string;
    reusable: boolean;
  }) {
    const factorId = randomUUID();
    const authUid = `om37-staff-${randomUUID()}`;
    const sid = `session-${randomUUID()}`;
    const requestId = `REQ_${randomUUID()}`;
    const grantId = randomUUID();
    const actor = {
      kind: 'platform_staff' as const,
      authUid,
      sessionRef: createHash('sha256').update(sid, 'utf8').digest('hex')
    };
    const subject = {
      capability: input.capability,
      targetKey: input.targetKey,
      subjectDigest: input.subjectDigest
    };
    const expiresAt = new Date(input.now.getTime() + 5 * 60_000);
    await pool!.query(
      `INSERT INTO ops_platform_totp_factors
       (factor_id, auth_uid, generation, state, encrypted_secret, created_at, activated_at)
       VALUES ($1, $2, 1, 'active', 'fixture-ciphertext', $3, $3)`,
      [factorId, authUid, input.now]
    );
    await pool!.query(
      `INSERT INTO ops_platform_grants
       (grant_id, auth_uid, session_id, factor_id, factor_generation, capability,
        target_key, subject_digest, reusable, created_at, expires_at)
       VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10)`,
      [grantId, authUid, sid, factorId, input.capability, input.targetKey,
        input.subjectDigest, input.reusable, input.now, expiresAt]
    );
    return {
      actor,
      grant: { grantId, expiresAt: expiresAt.toISOString(), subject, reusable: input.reusable },
      grantContext: {
        principal: actor,
        sid,
        deadline: new Date(input.now.getTime() + 15 * 60_000),
        maintenanceGeneration: 1n,
        requestId
      }
    };
  }

  beforeAll(async () => {
    if (!adminUrl) throw new Error('OPS_OM37_TEST_ADMIN_URL is required');
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    const existingRetentionRole = await admin.query(
      'SELECT 1 FROM pg_roles WHERE rolname = $1',
      ['ops_retention_job']
    );
    if (existingRetentionRole.rowCount === 0) {
      await admin.query(
        'CREATE ROLE ops_retention_job NOSUPERUSER NOLOGIN NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
      );
      createdRetentionRole = true;
    }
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
      if (createdRetentionRole) await admin.query('DROP ROLE IF EXISTS ops_retention_job');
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

  it('projects only the safe operation fields and keeps an ambiguous delivery out of the success state', async () => {
    const now = new Date('2026-12-12T03:00:15.000Z');
    const operationId = randomUUID();
    const requestId = `REQ_${randomUUID()}`;
    const operations = operationService(() => now);
    await operations.admitPrivilegedOperation({
      operationId,
      actor: principal,
      actorDisplay: 'Ops fixture',
      action: 'totp_reset',
      safeTarget: 'staff:projection-fixture',
      subjectDigest: 'e'.repeat(64),
      requestId
    });
    await new PostgresAlertOutbox(database()).enqueuePrivilegedEvents({
      recipients: [recipient],
      occurredAt: now
    });
    await pool!.query(
      `UPDATE alert_deliveries SET dispatch_state = 'ambiguous', failed_at = $2,
         failure_code = 'DELIVERY_AMBIGUOUS'
       WHERE privileged_event_id IN (
         SELECT id FROM ops_privileged_audit_entries WHERE operation_id = $1
       )`,
      [operationId, now]
    );

    const page = await operations.listOpsAudit({
      ctx: {
        principal: {
          kind: 'platform_staff',
          authUid: 'audit-reader',
          sessionRef: 'f'.repeat(64)
        },
        sid: 'audit-reader-session',
        deadline: new Date(now.getTime() + 60_000),
        maintenanceGeneration: 1n,
        requestId: `REQ_${randomUUID()}`
      } as never,
      from: new Date(now.getTime() - 60_000).toISOString(),
      to: now.toISOString(),
      limit: 10,
      action: 'totp_reset'
    });

    expect(page).toEqual({
      items: [{
        operationId,
        occurredAt: now.toISOString(),
        actorDisplay: 'Ops fixture',
        action: 'totp_reset',
        safeTarget: 'staff:projection-fixture',
        status: 'requested',
        notification: 'ambiguous'
      }],
      nextCursor: null
    });
    expect(JSON.stringify(page)).not.toContain('subjectDigest');
    expect(JSON.stringify(page)).not.toContain(requestId);
    await operations.completePrivilegedOperation({
      operationId,
      phase: 'failed',
      resultCode: 'TEST_CLEANUP',
      observedAt: now
    });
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
    const subjectDigest = createHash('sha256').update('fixture', 'utf8').digest('hex');
    const binding = await installGrant({
      now,
      capability: 'variables_apply',
      targetKey: 'application:billing',
      subjectDigest,
      reusable: false
    });
    const admission = {
      operationId,
      runId: 'RUN_OM37_001',
      actor: binding.actor,
      action: 'variables_apply',
      safeTarget: 'application:billing',
      subjectDigest,
      requestId: binding.grantContext.requestId,
      grant: binding.grant,
      grantContext: binding.grantContext
    };
    const wrongSession = await installGrant({
      now,
      capability: 'variables_apply',
      targetKey: 'application:billing',
      subjectDigest,
      reusable: false
    });
    await expect(operations.admitPrivilegedOperation({
      ...admission,
      operationId: randomUUID(),
      actor: wrongSession.actor,
      requestId: wrongSession.grantContext.requestId,
      grant: wrongSession.grant,
      grantContext: { ...wrongSession.grantContext, sid: 'different-session' }
    })).rejects.toThrow('GRANT_REQUIRED');
    expect((await pool!.query(
      'SELECT consumed_at FROM ops_platform_grants WHERE grant_id = $1',
      [wrongSession.grant.grantId]
    )).rows).toEqual([{ consumed_at: null }]);

    const expired = await installGrant({
      now,
      capability: 'variables_apply',
      targetKey: 'application:billing',
      subjectDigest,
      reusable: false
    });
    await pool!.query(
      'UPDATE ops_platform_grants SET expires_at = $2 WHERE grant_id = $1',
      [expired.grant.grantId, new Date(now.getTime() - 1)]
    );
    await expect(operations.admitPrivilegedOperation({
      ...admission,
      operationId: randomUUID(),
      actor: expired.actor,
      requestId: expired.grantContext.requestId,
      grant: expired.grant,
      grantContext: expired.grantContext
    })).rejects.toThrow('GRANT_REQUIRED');

    await expect(operations.admitPrivilegedOperation({
      ...admission,
      operationId: randomUUID(),
      safeTarget: 'application:other'
    })).rejects.toThrow('PRIVILEGED_GRANT_SUBJECT_MISMATCH');

    await installOutboxFailure('admitted');
    await expect(operations.admitPrivilegedOperation(admission)).rejects.toThrow(
      'OM37_TEST_OUTBOX_FAILURE'
    );
    expect((await pool!.query(
      'SELECT consumed_at FROM ops_platform_grants WHERE grant_id = $1',
      [binding.grant.grantId]
    )).rows).toEqual([{ consumed_at: null }]);
    expect((await pool!.query(
      'SELECT operation_id FROM ops_privileged_operations WHERE operation_id = $1',
      [operationId]
    )).rows).toEqual([]);
    await removeOutboxFailure();
    await operations.admitPrivilegedOperation(admission);
    const consumed = await pool!.query<{ consumed_at: Date | null }>(
      'SELECT consumed_at FROM ops_platform_grants WHERE grant_id = $1',
      [binding.grant.grantId]
    );
    expect(consumed.rows[0]?.consumed_at).toBeInstanceOf(Date);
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

  it('runs U6 pruning under the retention capability role with only the OM-37 grants', async () => {
    const retentionDatabaseName = `orch_om37r_retention_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const loginRole = `orch_om37r_login_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const password = randomUUID().replaceAll('-', '');
    await admin!.query(`DROP DATABASE IF EXISTS ${retentionDatabaseName}`);
    await admin!.query(`CREATE DATABASE ${retentionDatabaseName}`);
    const retentionUrl = new URL(adminUrl!);
    retentionUrl.pathname = `/${retentionDatabaseName}`;
    const ownerPool = new Pool({ connectionString: retentionUrl.toString(), max: 4 });
    let retentionPool: Pool | undefined;
    try {
      for (const id of migrationIds) {
        const migration = opsMigrationManifest.find((entry) => entry.id === id)!;
        await ownerPool.query(migration.sql);
      }
      let clock = new Date('2026-01-01T00:00:00.000Z');
      const ownerDatabase = createPoolDatabase(ownerPool);
      const operations = createPrivilegedOperationService({ database: ownerDatabase, now: () => clock });
      const expiredOperationId = randomUUID();
      await operations.admitPrivilegedOperation({
        operationId: expiredOperationId,
        actor: principal,
        actorDisplay: 'Expired U6 fixture',
        action: 'totp_reset',
        safeTarget: 'admin:expired-target',
        subjectDigest: 'b'.repeat(64),
        requestId: `REQ_${randomUUID()}`
      });
      await operations.completePrivilegedOperation({
        operationId: expiredOperationId,
        phase: 'succeeded',
        resultCode: 'TOTP_ENROLLED',
        observedAt: new Date(clock.getTime() + 1_000)
      });
      await new PostgresAlertOutbox(ownerDatabase).enqueuePrivilegedEvents({
        recipients: [recipient],
        occurredAt: new Date(clock.getTime() + 2_000)
      });
      clock = new Date('2026-12-12T00:00:00.000Z');
      await operations.admitPrivilegedOperation({
        operationId: randomUUID(),
        actor: principal,
        action: 'totp_reset',
        safeTarget: 'admin:retained-target',
        subjectDigest: 'c'.repeat(64),
        requestId: `REQ_${randomUUID()}`
      });
      const defaultFlag = await ownerPool.query<{ enabled: boolean }>(
        "SELECT enabled FROM ops_feature_flags WHERE key = 'retention_purge'"
      );
      expect(defaultFlag.rows[0]?.enabled).toBe(false);
      const expiredEventIds = (
        await ownerPool.query<{ id: string }>(
          'SELECT id FROM ops_privileged_audit_entries WHERE operation_id = $1',
          [expiredOperationId]
        )
      ).rows.map(({ id }) => id);
      expect(expiredEventIds).toHaveLength(2);
      expect(
        Number((await ownerPool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM alert_deliveries WHERE privileged_event_id = ANY($1::uuid[])',
          [expiredEventIds]
        )).rows[0]?.count)
      ).toBeGreaterThan(0);
      await ownerPool.query(
        "UPDATE ops_feature_flags SET enabled = true WHERE key = 'retention_purge'"
      );
      await admin!.query(
        `CREATE ROLE ${loginRole} LOGIN INHERIT PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS IN ROLE ops_retention_job`
      );
      const memberUrl = new URL(retentionUrl.toString());
      memberUrl.username = loginRole;
      memberUrl.password = password;
      retentionPool = new Pool({ connectionString: memberUrl.toString(), max: 2 });
      const privileges = await retentionPool.query<{
        current_user: string;
        can_login: boolean;
        is_superuser: boolean;
        is_capability_member: boolean;
        can_read_flags: boolean;
        can_delete_audit: boolean;
        can_insert_anchor: boolean;
        can_update_snapshot: boolean;
        can_update_action: boolean;
        can_delete_operation: boolean;
        can_read_grants: boolean;
        can_read_outbox: boolean;
      }>(`
        SELECT current_user,
               role.rolcanlogin AS can_login,
               role.rolsuper AS is_superuser,
               pg_has_role(current_user, 'ops_retention_job', 'MEMBER') AS is_capability_member,
               has_table_privilege(current_user, 'ops_feature_flags', 'SELECT') AS can_read_flags,
               has_table_privilege(current_user, 'ops_privileged_audit_entries', 'DELETE') AS can_delete_audit,
               has_table_privilege(current_user, 'ops_privileged_audit_anchor', 'INSERT') AS can_insert_anchor,
               has_column_privilege(current_user, 'ops_privileged_operations', 'safe_target', 'UPDATE') AS can_update_snapshot,
               has_column_privilege(current_user, 'ops_privileged_operations', 'action', 'UPDATE') AS can_update_action,
               has_table_privilege(current_user, 'ops_privileged_operations', 'DELETE') AS can_delete_operation,
               has_table_privilege(current_user, 'ops_platform_grants', 'SELECT') AS can_read_grants,
               has_table_privilege(current_user, 'ops_privileged_outbox', 'SELECT') AS can_read_outbox
          FROM pg_roles AS role WHERE role.rolname = current_user
      `);
      expect(privileges.rows[0]).toEqual({
        current_user: loginRole,
        can_login: true,
        is_superuser: false,
        is_capability_member: true,
        can_read_flags: true,
        can_delete_audit: true,
        can_insert_anchor: true,
        can_update_snapshot: true,
        can_update_action: false,
        can_delete_operation: false,
        can_read_grants: false,
        can_read_outbox: false
      });

      let externalCheckpoint: {
        checkpoint: PrivilegedAuditBoundaryCheckpoint;
        keyId: string;
        signature: string;
      } | null = null;
      const sign = async (canonicalPayload: string) => ({
        keyId: 'test-key-v1',
        signature: `fixture-signature-${createHash('sha256').update(canonicalPayload).digest('hex')}`
      });
      const ports = {
        sign,
        readLatestCheckpoint: async () => externalCheckpoint,
        verify: async (input: { canonicalPayload: string; keyId: string; signature: string }) =>
          input.keyId === 'test-key-v1' && input.signature === (await sign(input.canonicalPayload)).signature,
        writeOutsideDatabase: async (value: {
          checkpoint: PrivilegedAuditBoundaryCheckpoint;
          keyId: string;
          signature: string;
        }) => {
          externalCheckpoint = value;
        }
      };
      const result = await runPrivilegedAuditRetentionJob({
        database: createPoolDatabase(retentionPool),
        now: clock,
        mode: 'apply',
        resolvePorts: async () => ports
      });
      expect(result).toMatchObject({ status: 'applied', prunedEntries: 2 });
      expect(result.cutoff).toBe('2026-06-12T00:00:00.000Z');
      expect(externalCheckpoint?.checkpoint.auditSequence).toBeTruthy();
      expect(
        (await ownerPool.query(
          'SELECT count(*)::int AS count FROM ops_privileged_audit_entries WHERE operation_id = $1',
          [expiredOperationId]
        )).rows[0]?.count
      ).toBe(0);
      expect(
        (await ownerPool.query(
          'SELECT count(*)::int AS count FROM ops_privileged_outbox WHERE operation_id = $1',
          [expiredOperationId]
        )).rows[0]?.count
      ).toBe(0);
      expect(
        (await ownerPool.query(
          'SELECT count(*)::int AS count FROM alert_deliveries WHERE privileged_event_id = ANY($1::uuid[])',
          [expiredEventIds]
        )).rows[0]?.count
      ).toBe(0);
      expect(
        (await ownerPool.query(
          'SELECT state, actor_ref, safe_target, subject_digest, request_id FROM ops_privileged_operations WHERE operation_id = $1',
          [expiredOperationId]
        )).rows
      ).toEqual([{
        state: 'succeeded',
        actor_ref: null,
        safe_target: null,
        subject_digest: null,
        request_id: null
      }]);
    } finally {
      await retentionPool?.end();
      await admin!.query(`DROP ROLE IF EXISTS ${loginRole}`);
      await ownerPool.end();
      await admin!.query(`DROP DATABASE IF EXISTS ${retentionDatabaseName}`);
    }
  }, 30_000);

  it('recovers a signed checkpoint after PostgreSQL rolls back the anchor update', async () => {
    const retentionDatabaseName = `orch_om37r_recovery_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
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
      const appendCompleted = async (safeTarget: string, subjectDigest: string) => {
        const operationId = randomUUID();
        await operations.admitPrivilegedOperation({
          operationId,
          actor: principal,
          action: 'totp_reset',
          safeTarget,
          subjectDigest,
          requestId: `REQ_${randomUUID()}`
        });
        await operations.completePrivilegedOperation({
          operationId,
          phase: 'succeeded',
          resultCode: 'TOTP_ENROLLED',
          observedAt: new Date(clock.getTime() + 1_000)
        });
        return operationId;
      };

      await appendCompleted('admin:first-expired', '1'.repeat(64));
      clock = new Date('2026-12-12T00:00:00.000Z');
      await operations.admitPrivilegedOperation({
        operationId: randomUUID(),
        actor: principal,
        action: 'totp_reset',
        safeTarget: 'admin:first-current',
        subjectDigest: '2'.repeat(64),
        requestId: `REQ_${randomUUID()}`
      });

      let externalCheckpoint: {
        checkpoint: PrivilegedAuditBoundaryCheckpoint;
        keyId: string;
        signature: string;
      } | null = null;
      const sign = vi.fn(async (canonicalPayload: string) => ({
        keyId: 'test-key-v1',
        signature: `fixture-signature-${createHash('sha256').update(canonicalPayload).digest('hex')}`
      }));
      const writeOutsideDatabase = vi.fn(async (value: {
        checkpoint: PrivilegedAuditBoundaryCheckpoint;
        keyId: string;
        signature: string;
      }) => {
        externalCheckpoint = value;
      });
      const ports = {
        sign,
        readLatestCheckpoint: async () => externalCheckpoint,
        verify: async (input: { canonicalPayload: string; keyId: string; signature: string }) =>
          input.keyId === 'test-key-v1' &&
          input.signature ===
            `fixture-signature-${createHash('sha256').update(input.canonicalPayload).digest('hex')}`,
        writeOutsideDatabase
      };

      const initial = await prunePrivilegedAudit({ database: retentionDatabase, now: clock, ports });
      expect(initial.prunedEntries).toBe(2);
      const firstAnchor = await retentionPool.query<{ audit_sequence: string }>(
        'SELECT audit_sequence::text FROM ops_privileged_audit_anchor WHERE singleton = true'
      );
      expect(firstAnchor.rows[0]?.audit_sequence).toBe(externalCheckpoint?.checkpoint.auditSequence);

      clock = new Date('2026-12-20T00:00:00.000Z');
      await appendCompleted('admin:second-expired', '3'.repeat(64));
      clock = new Date('2027-08-12T00:00:00.000Z');
      await operations.admitPrivilegedOperation({
        operationId: randomUUID(),
        actor: principal,
        action: 'totp_reset',
        safeTarget: 'admin:second-current',
        subjectDigest: '4'.repeat(64),
        requestId: `REQ_${randomUUID()}`
      });
      await retentionPool.query(`
        CREATE FUNCTION fail_om37r_anchor_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'OM37R_TEST_ANCHOR_WRITE_FAILURE'; END
        $$
      `);
      await retentionPool.query(`
        CREATE TRIGGER fail_om37r_anchor_write
        BEFORE INSERT OR UPDATE ON ops_privileged_audit_anchor
        FOR EACH ROW EXECUTE FUNCTION fail_om37r_anchor_write()
      `);

      await expect(
        prunePrivilegedAudit({ database: retentionDatabase, now: clock, ports })
      ).rejects.toThrow('OM37R_TEST_ANCHOR_WRITE_FAILURE');
      const pendingCheckpoint = externalCheckpoint;
      expect(pendingCheckpoint?.checkpoint.auditSequence).not.toBe(firstAnchor.rows[0]?.audit_sequence);
      expect(writeOutsideDatabase).toHaveBeenCalledTimes(2);
      expect(
        (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_entries'))
          .rows[0]?.count
      ).toBe(4);
      expect(
        (await retentionPool.query(
          'SELECT audit_sequence::text FROM ops_privileged_audit_anchor WHERE singleton = true'
        )).rows[0]?.audit_sequence
      ).toBe(firstAnchor.rows[0]?.audit_sequence);

      await retentionPool.query('DROP TRIGGER fail_om37r_anchor_write ON ops_privileged_audit_anchor');
      await retentionPool.query('DROP FUNCTION fail_om37r_anchor_write()');
      const recovered = await prunePrivilegedAudit({ database: retentionDatabase, now: clock, ports });
      expect(recovered.prunedEntries).toBe(3);
      expect(recovered.checkpointId).toBe(pendingCheckpoint?.checkpoint.checkpointId);
      expect(externalCheckpoint).toEqual(pendingCheckpoint);
      expect(sign).toHaveBeenCalledTimes(2);
      expect(writeOutsideDatabase).toHaveBeenCalledTimes(2);
      expect(
        (await retentionPool.query(
          'SELECT audit_sequence::text FROM ops_privileged_audit_anchor WHERE singleton = true'
        )).rows[0]?.audit_sequence
      ).toBe(pendingCheckpoint?.checkpoint.auditSequence);
      expect(
        (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_entries'))
          .rows[0]?.count
      ).toBe(1);
    } finally {
      await retentionPool.end();
      await admin!.query(`DROP DATABASE IF EXISTS ${retentionDatabaseName}`);
    }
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
        action: 'totp_reset',
        safeTarget: 'admin:staff-retention',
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
      const originalPayload = (
        await retentionPool.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM ops_privileged_audit_entries
           WHERE operation_id = $1 AND phase = 'admitted'`,
          [oldOperationId]
        )
      ).rows[0]?.payload;
      expect(originalPayload).toBeDefined();
      await retentionPool.query(
        `UPDATE ops_privileged_audit_entries
         SET payload = jsonb_set(payload, '{actorDisplay}', '"Tampered"'::jsonb)
         WHERE operation_id = $1 AND phase = 'admitted'`,
        [oldOperationId]
      );
      const tamperSign = vi.fn(async (payload: string) => ({
        keyId: 'test-key-v1',
        signature: `fixture-signature-${createHash('sha256').update(payload).digest('hex')}`
      }));
      const tamperWrite = vi.fn(async () => undefined);
      let externalCheckpoint: {
        checkpoint: PrivilegedAuditBoundaryCheckpoint;
        keyId: string;
        signature: string;
      } | null = null;
      const readLatestCheckpoint = async () => externalCheckpoint;
      const verify = async (input: { canonicalPayload: string; keyId: string; signature: string }) =>
        input.keyId === 'test-key-v1' &&
        input.signature === `fixture-signature-${createHash('sha256').update(input.canonicalPayload).digest('hex')}`;
      await expect(prunePrivilegedAudit({
        database: retentionDatabase,
        now: clock,
        ports: {
          sign: tamperSign,
          readLatestCheckpoint,
          verify,
          writeOutsideDatabase: tamperWrite
        }
      })).rejects.toThrow('PRIVILEGED_AUDIT_CHAIN_BROKEN');
      expect(tamperSign).not.toHaveBeenCalled();
      expect(tamperWrite).not.toHaveBeenCalled();
      expect(
        (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_entries'))
          .rows[0]?.count
      ).toBe(3);
      await retentionPool.query(
        `UPDATE ops_privileged_audit_entries SET payload = $2::jsonb
         WHERE operation_id = $1 AND phase = 'admitted'`,
        [oldOperationId, JSON.stringify(originalPayload)]
      );
      const uploadFailure = new Error('PRIVILEGED_AUDIT_RCLONE_FAILED');
      const failCheckpointUpload = vi.fn(async () => {
        throw uploadFailure;
      });
      await expect(prunePrivilegedAudit({
        database: retentionDatabase,
        now: clock,
        ports: {
          sign: async (payload: string) => ({
            keyId: 'test-key-v1',
            signature: `fixture-signature-${createHash('sha256').update(payload).digest('hex')}`
          }),
          readLatestCheckpoint,
          verify,
          writeOutsideDatabase: failCheckpointUpload
        }
      })).rejects.toBe(uploadFailure);
      expect(failCheckpointUpload).toHaveBeenCalledOnce();
      expect(
        (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_entries'))
          .rows[0]?.count
      ).toBe(3);
      expect(
        (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_anchor'))
          .rows[0]?.count
      ).toBe(0);

      const checkpointDirectory = await mkdtemp(join(tmpdir(), 'om37r-b2-pg-receipt-'));
      const spoolDirectory = join(checkpointDirectory, 'spool');
      const receiptDirectory = join(checkpointDirectory, 'receipt');
      await Promise.all([
        mkdir(spoolDirectory, { mode: 0o2750 }),
        mkdir(receiptDirectory, { mode: 0o2750 })
      ]);
      await Promise.all([chmod(spoolDirectory, 0o2750), chmod(receiptDirectory, 0o2750)]);
      try {
        const checkpointStorage = createLocalPrivilegedAuditCheckpointStorage({
          spoolDirectory,
          receiptDirectory,
          remoteRoot: 'offsite:edutrack/backups',
          receiptWaitTimeoutMs: 20,
          receiptPollIntervalMs: 2
        });
        const checkpointAdapter = new FilePrivilegedAuditCheckpointAdapter(checkpointStorage);
        const checkpointSign = async (payload: string) => ({
          keyId: 'test-key-v1',
          signature: `fixture-signature-${createHash('sha256').update(payload).digest('hex')}`
        });
        const checkpointVerify = async (input: {
          canonicalPayload: string;
          keyId: string;
          signature: string;
        }) =>
          input.keyId === 'test-key-v1' &&
          input.signature === `fixture-signature-${createHash('sha256').update(input.canonicalPayload).digest('hex')}`;
        const checkpointPorts = checkpointAdapter.ports({
          sign: checkpointSign,
          verify: checkpointVerify
        });

        await expect(
          prunePrivilegedAudit({ database: retentionDatabase, now: clock, ports: checkpointPorts })
        ).rejects.toThrow('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISSING');
        expect(
          (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_entries'))
            .rows[0]?.count
        ).toBe(3);
        expect(
          (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_anchor'))
            .rows[0]?.count
        ).toBe(0);

        const spoolContents = await readFile(checkpointStorage.filePath, 'utf8');
        const checkpointId = JSON.parse(spoolContents).checkpoint.checkpointId as string;
        await writeFile(
          checkpointStorage.receiptFilePath,
          `${JSON.stringify({
            checkpointId,
            sha256: '0'.repeat(64),
            objectKey: 'offsite:edutrack/backups/privileged-audit-checkpoints/latest.json',
            uploadedAt: '2026-12-12T00:00:00.000Z'
          })}\n`,
          { mode: 0o640 }
        );
        await chmod(checkpointStorage.receiptFilePath, 0o640);
        await expect(
          prunePrivilegedAudit({ database: retentionDatabase, now: clock, ports: checkpointPorts })
        ).rejects.toThrow('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISMATCH');
        expect(
          (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_entries'))
            .rows[0]?.count
        ).toBe(3);
        expect(
          (await retentionPool.query('SELECT count(*)::int AS count FROM ops_privileged_audit_anchor'))
            .rows[0]?.count
        ).toBe(0);
      } finally {
        await rm(checkpointDirectory, { recursive: true, force: true });
      }

      const written: string[] = [];
      const countsWhenCheckpointWasWritten: number[] = [];
      const retentionPorts = {
        sign: async (payload: string) => ({
          keyId: 'test-key-v1',
          signature: `fixture-signature-${createHash('sha256').update(payload).digest('hex')}`
        }),
        readLatestCheckpoint,
        verify,
        writeOutsideDatabase: async (value: {
          checkpoint: PrivilegedAuditBoundaryCheckpoint;
          keyId: string;
          signature: string;
        }) => {
          externalCheckpoint = value;
          countsWhenCheckpointWasWritten.push(
            Number((await retentionPool.query<{ count: number }>(
              'SELECT count(*)::int AS count FROM ops_privileged_audit_entries'
            )).rows[0]?.count ?? 0)
          );
          written.push(`${value.checkpoint.entryHash}:${value.signature}`);
        }
      };
      const result = await prunePrivilegedAudit({ database: retentionDatabase, now: clock, ports: retentionPorts });
      expect(result.prunedEntries).toBe(2);
      expect(result.cutoff).toBe('2026-06-12T00:00:00.000Z');
      expect(result.checkpointId).not.toBeNull();
      expect(written).toHaveLength(1);
      expect(countsWhenCheckpointWasWritten).toEqual([3]);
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

      clock = new Date('2027-08-12T00:00:00.000Z');
      await operations.admitPrivilegedOperation({
        operationId: randomUUID(),
        actor: principal,
        action: 'totp_reset',
        safeTarget: 'admin:staff-after-anchor',
        subjectDigest: 'd'.repeat(64),
        requestId: `REQ_${randomUUID()}`
      });
      const savedSignature = (
        await retentionPool.query<{ signature: string }>(
          'SELECT signature FROM ops_privileged_audit_anchor WHERE singleton = true'
        )
      ).rows[0]?.signature;
      expect(savedSignature).toBeDefined();
      await retentionPool.query(
        "UPDATE ops_privileged_audit_anchor SET signature = 'signature-corrupt' WHERE singleton = true"
      );
      const staleSign = vi.fn(retentionPorts.sign);
      const staleWrite = vi.fn(retentionPorts.writeOutsideDatabase);
      await expect(prunePrivilegedAudit({
        database: retentionDatabase,
        now: clock,
        ports: { ...retentionPorts, sign: staleSign, writeOutsideDatabase: staleWrite }
      })).rejects.toThrow('PRIVILEGED_AUDIT_ANCHOR_STALE');
      expect(staleSign).not.toHaveBeenCalled();
      expect(staleWrite).not.toHaveBeenCalled();
      await retentionPool.query(
        'UPDATE ops_privileged_audit_anchor SET signature = $1 WHERE singleton = true',
        [savedSignature]
      );
      const nextPrune = await prunePrivilegedAudit({
        database: retentionDatabase,
        now: clock,
        ports: retentionPorts
      });
      expect(nextPrune.prunedEntries).toBe(1);
      expect(written).toHaveLength(2);
    } finally {
      await retentionPool.end();
      await admin!.query(`DROP DATABASE IF EXISTS ${retentionDatabaseName}`);
    }
  }, 30_000);
});
