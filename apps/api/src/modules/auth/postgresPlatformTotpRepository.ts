import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';
import {
  createPrivilegedOperationService,
  type AdmitPrivilegedOperationInput,
  type PrivilegedOperationService
} from '../audit/privilegedOperationService.js';
import type {
  PlatformTotpMode,
  PlatformTotpPendingFactor,
  PlatformTotpRepository
} from './platformTotpService.js';

type QueryDatabase = Pick<TransactionalQueryDatabase, 'query' | 'transaction'>;

const LOCK_NAMESPACE = 31_071;

export class PostgresPlatformTotpRepository implements PlatformTotpRepository {
  private readonly privilegedOperations: Pick<
    PrivilegedOperationService,
    'admitPrivilegedOperationWithinTransaction' | 'completePrivilegedOperationWithinTransaction'
  >;

  constructor(
    private readonly database: QueryDatabase,
    privilegedOperations?: Pick<
      PrivilegedOperationService,
      'admitPrivilegedOperationWithinTransaction' | 'completePrivilegedOperationWithinTransaction'
    >
  ) {
    this.privilegedOperations =
      privilegedOperations ?? createPrivilegedOperationService({ database });
  }

  async beginEnrollment(input: {
    authUid: string;
    mode: PlatformTotpMode;
    factorId: string;
    encryptedSecret: string;
    expiresAt: Date;
    now: Date;
    operation: AdmitPrivilegedOperationInput;
  }): Promise<{ factorGeneration: number }> {
    const result = await this.database.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, $2))', [input.authUid, LOCK_NAMESPACE]);
      const expired = await tx.query<{ factorId: string; operationId: string | null }>(
        `SELECT factor.factor_id AS "factorId", operation.operation_id AS "operationId"
           FROM ops_platform_totp_factors AS factor
           LEFT JOIN ops_privileged_operations AS operation ON operation.operation_id = factor.factor_id
          WHERE factor.auth_uid = $1 AND factor.state = 'pending' AND factor.expires_at <= $2
          ORDER BY factor.generation FOR UPDATE OF factor`,
        [input.authUid, input.now]
      );
      for (const row of expired.rows) {
        if (!row.operationId) continue;
        await this.privilegedOperations.completePrivilegedOperationWithinTransaction(tx, {
          operationId: row.operationId,
          phase: 'failed',
          resultCode: 'TOTP_ENROLLMENT_EXPIRED',
          observedAt: input.now
        });
      }
      await tx.query(
        `DELETE FROM ops_platform_totp_factors
          WHERE auth_uid = $1 AND state = 'pending' AND expires_at <= $2`,
        [input.authUid, input.now]
      );
      await tx.query(
        `UPDATE ops_platform_totp_rotate_requests
            SET status = 'expired'
          WHERE status = 'pending' AND expires_at <= $1`,
        [input.now]
      );
      await tx.query(
        `DELETE FROM ops_platform_totp_rotate_requests
          WHERE status = 'expired'`
      );
      const active = await tx.query<{ factor_id: string; generation: number }>(
        `SELECT factor_id, generation FROM ops_platform_totp_factors
          WHERE auth_uid = $1 AND state = 'active' ORDER BY generation DESC LIMIT 1 FOR UPDATE`,
        [input.authUid]
      );
      if (input.mode === 'enroll' && active.rows.length)
        throw new Error('ENROLLMENT_ALREADY_ACTIVE');
      if (input.mode === 'enroll') {
        const pending = await tx.query<{ factor_id: string }>(
          `SELECT factor_id FROM ops_platform_totp_factors
            WHERE auth_uid = $1 AND state = 'pending' LIMIT 1`,
          [input.authUid]
        );
        if (pending.rows.length) throw new Error('ENROLLMENT_PENDING');
      } else if (input.mode === 'rotate') {
        const activeFactor = active.rows[0];
        if (!activeFactor) return null;
        const consumedRequest = await tx.query<{ request_id: string }>(
          `UPDATE ops_platform_totp_rotate_requests
              SET status = 'consumed', consumed_at = $4
            WHERE auth_uid = $1 AND factor_id = $2 AND factor_generation = $3
              AND status = 'pending' AND expires_at > $4
            RETURNING request_id`,
          [input.authUid, activeFactor.factor_id, activeFactor.generation, input.now]
        );
        if (!consumedRequest.rows.length) return null;
        await tx.query(
          `UPDATE ops_platform_totp_factors
              SET state = 'revoked', revoked_at = $2
            WHERE auth_uid = $1 AND state IN ('active', 'pending')`,
          [input.authUid, input.now]
        );
        await tx.query(
          `UPDATE ops_platform_grants SET revoked_at = $2
            WHERE auth_uid = $1 AND revoked_at IS NULL`,
          [input.authUid, input.now]
        );
      } else {
        await tx.query(
          `UPDATE ops_platform_totp_factors
              SET state = 'revoked', revoked_at = $2
            WHERE auth_uid = $1 AND state IN ('active', 'pending')`,
          [input.authUid, input.now]
        );
        await tx.query(
          `UPDATE ops_platform_grants SET revoked_at = $2
            WHERE auth_uid = $1 AND revoked_at IS NULL`,
          [input.authUid, input.now]
        );
      }
      const generation = await tx.query<{ next_generation: number }>(
        `SELECT COALESCE(max(generation), 0) + 1 AS next_generation
           FROM ops_platform_totp_factors WHERE auth_uid = $1`,
        [input.authUid]
      );
      const factorGeneration = Number(generation.rows[0]?.next_generation ?? 1);
      await tx.query(
        `INSERT INTO ops_platform_totp_factors
          (factor_id, auth_uid, generation, state, encrypted_secret, created_at, expires_at)
         VALUES ($1, $2, $3, 'pending', $4, $5, $6)`,
        [
          input.factorId,
          input.authUid,
          factorGeneration,
          input.encryptedSecret,
          input.now,
          input.expiresAt
        ]
      );
      await this.privilegedOperations.admitPrivilegedOperationWithinTransaction(
        tx,
        input.operation
      );
      return { factorGeneration };
    });
    if (!result) throw new Error('ROTATE_REQUEST_REQUIRED');
    return result;
  }

  async findPendingFactor(input: {
    pendingId: string;
    authUid: string;
    now: Date;
  }): Promise<PlatformTotpPendingFactor | null> {
    const { rows } = await this.database.query<{
      factorId: string;
      generation: number;
      encryptedSecret: string;
    }>(
      `SELECT factor_id AS "factorId", generation, encrypted_secret AS "encryptedSecret"
         FROM ops_platform_totp_factors
        WHERE factor_id = $1 AND auth_uid = $2 AND state = 'pending' AND expires_at > $3`,
      [input.pendingId, input.authUid, input.now]
    );
    if (rows[0]) return rows[0];
    const active = await this.database.query<{ factor_id: string }>(
      `SELECT factor_id FROM ops_platform_totp_factors
        WHERE auth_uid = $1 AND state = 'active' LIMIT 1`,
      [input.authUid]
    );
    if (active.rows.length) throw new Error('ENROLLMENT_ALREADY_ACTIVE');
    return null;
  }

  async confirmEnrollment(input: {
    pendingId: string;
    authUid: string;
    factorGeneration: number;
    timeStep: number;
    now: Date;
  }): Promise<void> {
    await this.database.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, $2))', [
        input.authUid,
        LOCK_NAMESPACE
      ]);
      const active = await tx.query<{ factor_id: string }>(
        `SELECT factor_id FROM ops_platform_totp_factors
          WHERE auth_uid = $1 AND state = 'active' LIMIT 1`,
        [input.authUid]
      );
      if (active.rows.length) throw new Error('ENROLLMENT_ALREADY_ACTIVE');
      const pending = await tx.query<{ factor_id: string }>(
        `SELECT factor_id FROM ops_platform_totp_factors
          WHERE factor_id = $1 AND auth_uid = $2 AND generation = $3
            AND state = 'pending' AND expires_at > $4 FOR UPDATE`,
        [input.pendingId, input.authUid, input.factorGeneration, input.now]
      );
      if (!pending.rows.length) throw new Error('ENROLLMENT_EXPIRED');
      const replayFence = await tx.query<{ factor_id: string }>(
        `INSERT INTO ops_totp_timestep_use (factor_id, factor_generation, time_step, used_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING factor_id`,
        [input.pendingId, input.factorGeneration, input.timeStep, input.now]
      );
      if (!replayFence.rows.length) throw new Error('TOTP_CODE_REPLAYED');
      const activated = await tx.query<{ factor_id: string }>(
        `UPDATE ops_platform_totp_factors
            SET state = 'active', activated_at = $4
          WHERE factor_id = $1 AND auth_uid = $2 AND generation = $3
            AND state = 'pending' AND expires_at > $4
          RETURNING factor_id`,
        [input.pendingId, input.authUid, input.factorGeneration, input.now]
      );
      if (!activated.rows.length) throw new Error('ENROLLMENT_EXPIRED');
      await this.privilegedOperations.completePrivilegedOperationWithinTransaction(tx, {
        operationId: input.pendingId,
        phase: 'succeeded',
        resultCode: 'TOTP_ENROLLED',
        observedAt: input.now
      });
    });
  }
}
