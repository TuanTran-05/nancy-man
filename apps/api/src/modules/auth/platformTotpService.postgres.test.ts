import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { Secret, TOTP } from 'otpauth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { opsMigrationManifest } from '../../../../../packages/db/src/migrationManifest.js';
import { createPoolDatabase } from '../../runtime/poolDatabase.js';
import { createPlatformTotpService, type PlatformStaffDirectory } from './platformTotpService.js';
import { PostgresPlatformTotpRepository } from './postgresPlatformTotpRepository.js';

const adminUrl = process.env.OPS_OM31_TEST_ADMIN_URL;
if (adminUrl) {
  const parsed = new URL(adminUrl);
  if (
    parsed.hostname !== '127.0.0.1' ||
    parsed.port !== '56471' ||
    parsed.username !== 'deploy' ||
    parsed.pathname !== '/postgres'
  ) {
    throw new Error(
      'OPS_OM31_TEST_ADMIN_URL must target the isolated cluster maintenance connection'
    );
  }
}

const databaseName = `orch_om31_ops_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const describePostgres = adminUrl ? describe : describe.skip;
const key = Buffer.alloc(32, 31);
const actor = { kind: 'ops_user' as const, userId: 'edutrack-ops-cli', sessionId: 'cli' };

describePostgres.sequential('Platform TOTP factor generation on isolated PostgreSQL', () => {
  let admin: Client | undefined;
  let pool: Pool | undefined;
  let repository: PostgresPlatformTotpRepository;
  const roles = new Map<string, { active: boolean; isAdmin: boolean }>();
  const directory: PlatformStaffDirectory = {
    async verifyAdminByAuthUid(authUid) {
      return roles.get(authUid) ?? { active: true, isAdmin: true };
    }
  };
  const service = () =>
    createPlatformTotpService({
      repository,
      directory,
      encryptionKey: key
    });

  beforeAll(async () => {
    if (!adminUrl) throw new Error('OPS_OM31_TEST_ADMIN_URL is required');
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const databaseUrl = new URL(adminUrl);
    databaseUrl.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: databaseUrl.toString(), max: 4 });
    for (const id of [
      '0001_ops_foundation',
      '0002_error_operations',
      '0009_alert_delivery_outbox',
      '0035_ops_alert_sender',
      '0036_ops_privileged_outbox',
      '0037_ops_platform_totp',
      '0038_ops_platform_grants'
    ]) {
      const migration = opsMigrationManifest.find((entry) => entry.id === id);
      if (!migration) throw new Error(`OPS_OM31_MIGRATION_MISSING:${id}`);
      await pool.query(migration.sql);
    }
    repository = new PostgresPlatformTotpRepository(createPoolDatabase(pool));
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

  it('parallelEnrollAndResetInvalidateOldGeneration', async () => {
    const authUid = `om31-${randomUUID()}`;
    const now = new Date('2026-12-12T02:00:15.000Z');
    const first = await service().beginEnrollment({ authUid, mode: 'enroll', now, actor });
    const code = codeFor(first.otpauthUri, now);
    const confirmations = await Promise.allSettled([
      service().confirmEnrollment({ pendingId: first.pendingId, authUid, code, now }),
      service().confirmEnrollment({ pendingId: first.pendingId, authUid, code, now })
    ]);
    expect(
      confirmations.map((result) =>
        result.status === 'rejected' ? (result.reason as Error).message : 'fulfilled'
      )
    ).toEqual(expect.arrayContaining(['fulfilled', 'ENROLLMENT_ALREADY_ACTIVE']));
    const completed = confirmations.filter((result) => result.status === 'fulfilled');
    const rejected = confirmations.filter((result) => result.status === 'rejected');
    expect(completed).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      message: 'ENROLLMENT_ALREADY_ACTIVE'
    });
    const firstGeneration = (completed[0] as PromiseFulfilledResult<{ factorGeneration: number }>)
      .value.factorGeneration;

    await pool!.query(
      `INSERT INTO ops_platform_grants
        (grant_id, auth_uid, session_id, factor_id, factor_generation, capability, target_key, subject_digest, expires_at)
       VALUES ($1, $2, 'session-1', $3, $4, 'variables_reveal', 'inventory', $5, $6)`,
      [
        randomUUID(),
        authUid,
        first.pendingId,
        firstGeneration,
        'a'.repeat(64),
        new Date(now.getTime() + 60_000)
      ]
    );
    const replacement = await service().beginEnrollment({
      authUid,
      mode: 'reset',
      now: new Date(now.getTime() + 1_000),
      actor
    });
    const stateAfterReset = await pool!.query<{ generation: number; state: string }>(
      `SELECT generation, state FROM ops_platform_totp_factors WHERE auth_uid=$1 ORDER BY generation`,
      [authUid]
    );
    expect(stateAfterReset.rows).toEqual([
      { generation: firstGeneration, state: 'revoked' },
      { generation: firstGeneration + 1, state: 'pending' }
    ]);
    expect(
      (await pool!.query(`SELECT revoked_at FROM ops_platform_grants WHERE auth_uid=$1`, [authUid]))
        .rows[0]?.revoked_at
    ).not.toBeNull();
    const active = await service().confirmEnrollment({
      pendingId: replacement.pendingId,
      authUid,
      code: codeFor(replacement.otpauthUri, now),
      now
    });
    expect(active.factorGeneration).toBe(firstGeneration + 1);
  }, 30_000);

  it('rechecks current admin state at confirmation time', async () => {
    const authUid = `om31-revoked-${randomUUID()}`;
    const now = new Date('2026-12-12T02:00:15.000Z');
    const pending = await service().beginEnrollment({ authUid, mode: 'enroll', now, actor });
    roles.set(authUid, { active: true, isAdmin: false });
    await expect(
      service().confirmEnrollment({
        pendingId: pending.pendingId,
        authUid,
        code: codeFor(pending.otpauthUri, now),
        now
      })
    ).rejects.toMatchObject({ message: 'PLATFORM_ADMIN_REQUIRED' });
    const factor = await pool!.query(
      `SELECT state FROM ops_platform_totp_factors WHERE factor_id=$1`,
      [pending.pendingId]
    );
    expect(factor.rows).toEqual([{ state: 'pending' }]);
  });

  it('rejects a timestep already consumed by the pending factor generation', async () => {
    const authUid = `om31-replay-${randomUUID()}`;
    const now = new Date('2026-12-12T02:00:15.000Z');
    const pending = await service().beginEnrollment({ authUid, mode: 'enroll', now, actor });
    const factor = await repository.findPendingFactor({
      pendingId: pending.pendingId,
      authUid,
      now
    });
    expect(factor).not.toBeNull();
    const timeStep = Math.floor(now.getTime() / 30_000);

    await pool!.query(
      `INSERT INTO ops_totp_timestep_use (factor_id, factor_generation, time_step, used_at)
       VALUES ($1, $2, $3, $4)`,
      [pending.pendingId, factor!.generation, timeStep, now]
    );

    await expect(
      repository.confirmEnrollment({
        pendingId: pending.pendingId,
        authUid,
        factorGeneration: factor!.generation,
        timeStep,
        now
      })
    ).rejects.toMatchObject({ message: 'TOTP_CODE_REPLAYED' });
    expect(
      (
        await pool!.query('SELECT state FROM ops_platform_totp_factors WHERE factor_id = $1', [
          pending.pendingId
        ])
      ).rows
    ).toEqual([{ state: 'pending' }]);
  });
});
