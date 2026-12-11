import { createHash, randomUUID } from 'node:crypto';

import { Secret, TOTP } from 'otpauth';

import {
  encryptTotpSecret,
  generateTotpSecret,
  matchTotpTimeStep
} from '../../../../../packages/security/src/mfa/totp.js';
import type { OpsPrincipalRef } from '../../../../../packages/contracts/src/opsPrincipal.js';
import type { AdmitPrivilegedOperationInput } from '../audit/privilegedOperationService.js';

export type PlatformTotpMode = 'enroll' | 'reset' | 'rotate';
export type PlatformStaffDirectory = {
  verifyAdminByAuthUid(authUid: string): Promise<{ active: boolean; isAdmin: boolean }>;
};
export type PlatformTotpPendingFactor = {
  factorId: string;
  generation: number;
  encryptedSecret: string;
};
export type PlatformTotpRepository = {
  beginEnrollment(input: {
    authUid: string;
    mode: PlatformTotpMode;
    factorId: string;
    encryptedSecret: string;
    expiresAt: Date;
    now: Date;
    operation: AdmitPrivilegedOperationInput;
  }): Promise<{ factorGeneration: number }>;
  findPendingFactor(input: {
    pendingId: string;
    authUid: string;
    now: Date;
  }): Promise<PlatformTotpPendingFactor | null>;
  confirmEnrollment(input: {
    pendingId: string;
    authUid: string;
    factorGeneration: number;
    timeStep: number;
    now: Date;
  }): Promise<void>;
};

export type PlatformTotpService = {
  beginEnrollment(input: {
    authUid: string;
    mode: PlatformTotpMode;
    now: Date;
    actor: OpsPrincipalRef;
    actorDisplay?: string;
    requestId?: string;
  }): Promise<{ pendingId: string; otpauthUri: string; expiresAt: Date }>;
  confirmEnrollment(input: {
    pendingId: string;
    authUid: string;
    code: string;
    now: Date;
  }): Promise<{ factorGeneration: number }>;
};

const AUTH_UID = /^[A-Za-z0-9:_-]{1,256}$/u;
const ENROLLMENT_TTL_MS = 10 * 60 * 1000;

function assertAuthUid(authUid: string): void {
  if (!AUTH_UID.test(authUid)) throw new Error('PLATFORM_ADMIN_REQUIRED');
}

async function assertCurrentAdmin(
  directory: PlatformStaffDirectory,
  authUid: string
): Promise<void> {
  const staff = await directory.verifyAdminByAuthUid(authUid);
  if (!staff.active || !staff.isAdmin) throw new Error('PLATFORM_ADMIN_REQUIRED');
}

export function createPlatformTotpService(input: {
  repository: PlatformTotpRepository;
  directory: PlatformStaffDirectory;
  encryptionKey: Buffer;
}): PlatformTotpService {
  if (input.encryptionKey.length !== 32)
    throw new Error('TOTP encryption key must contain exactly 32 bytes');

  return {
    async beginEnrollment(request) {
      assertAuthUid(request.authUid);
      if (!Number.isFinite(request.now.getTime())) throw new Error('INVALID_ENROLLMENT_TIME');
      await assertCurrentAdmin(input.directory, request.authUid);
      const pendingId = randomUUID();
      const secret = generateTotpSecret();
      const encryptedSecret = encryptTotpSecret(secret, input.encryptionKey);
      const expiresAt = new Date(request.now.getTime() + ENROLLMENT_TTL_MS);
      const requestId = request.requestId ?? randomUUID();
      const subjectDigest = createHash('sha256')
        .update(`ops-platform-totp-v1\n${request.mode}\n${request.authUid}`, 'utf8')
        .digest('hex');
      await input.repository.beginEnrollment({
        authUid: request.authUid,
        mode: request.mode,
        factorId: pendingId,
        encryptedSecret,
        expiresAt,
        now: request.now,
        operation: {
          operationId: pendingId,
          actor: request.actor,
          ...(request.actorDisplay ? { actorDisplay: request.actorDisplay } : {}),
          action: 'totp_reset',
          safeTarget: 'admin:platform-staff',
          subjectDigest,
          requestId,
          reasonCode: `TOTP_${request.mode.toUpperCase()}_REQUESTED`
        }
      });
      const otpauthUri = new TOTP({
        issuer: 'EduTrack Ops',
        label: request.authUid,
        secret: Secret.fromBase32(secret),
        algorithm: 'SHA1',
        digits: 6,
        period: 30
      }).toString();
      return { pendingId, otpauthUri, expiresAt };
    },

    async confirmEnrollment(request) {
      assertAuthUid(request.authUid);
      if (!Number.isFinite(request.now.getTime())) throw new Error('INVALID_ENROLLMENT_TIME');
      if (!/^\d{6}$/u.test(request.code)) throw new Error('TOTP_CODE_INVALID');
      await assertCurrentAdmin(input.directory, request.authUid);
      const pending = await input.repository.findPendingFactor({
        pendingId: request.pendingId,
        authUid: request.authUid,
        now: request.now
      });
      if (!pending) {
        // The same pending ID can be confirmed in parallel; the second caller observes the active factor.
        throw new Error('ENROLLMENT_EXPIRED');
      }
      const timeStep = matchTotpTimeStep({
        encryptedSecret: pending.encryptedSecret,
        encryptionKey: input.encryptionKey,
        token: request.code,
        now: request.now
      });
      if (timeStep === null) throw new Error('TOTP_CODE_INVALID');
      await input.repository.confirmEnrollment({
        pendingId: request.pendingId,
        authUid: request.authUid,
        factorGeneration: pending.generation,
        timeStep,
        now: request.now
      });
      return { factorGeneration: pending.generation };
    }
  };
}
