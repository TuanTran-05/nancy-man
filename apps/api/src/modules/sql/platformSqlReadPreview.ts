import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseTargetId } from '../../../../../packages/contracts/src/databaseExplorer.js';
import type { GrantSubject, GrantView, StaffOpsContext } from '../../../../../packages/contracts/src/platformOpsGrants.js';
import type { WorkerResponseV2 } from '../../../../../packages/contracts/src/workerProtocol.js';
import type { PrivilegedOperationService } from '../audit/privilegedOperationService.js';

export type PlatformSqlReadWorker = {
  platformCommand(input: {
    actor: {
      kind: 'platform_staff';
      authUid: string;
      sessionRef: string;
      capability: 'sql_read_preview';
      targetId: DatabaseTargetId;
    };
    kind: 'sql.previewRead';
    payload: { targetId: DatabaseTargetId; sql: string };
  }): Promise<WorkerResponseV2>;
};

export class PlatformSqlReadPreviewError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = 'PlatformSqlReadPreviewError';
  }
}

export function platformSqlReadSubject(targetId: DatabaseTargetId, sql: string): GrantSubject {
  return {
    capability: 'sql_read_preview',
    targetKey: targetId,
    subjectDigest: createHash('sha256')
      .update(`ops-grant-subject-v1\nsql_read_preview\n${targetId}\npolicy=1\n`, 'utf8')
      .update(sql, 'utf8')
      .digest('hex')
  };
}

function reasonCommitment(reason: string): string {
  if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 1_000) {
    throw new PlatformSqlReadPreviewError('INVALID_REQUEST', 400);
  }
  return `REASON_SHA256_${createHash('sha256').update(reason.trim(), 'utf8').digest('hex').toUpperCase()}`;
}

function safeWorkerError(response: Extract<WorkerResponseV2, { ok: false }>): PlatformSqlReadPreviewError {
  const status = response.error.code === 'COLUMN_ACCESS_DENIED' ? 403 :
    response.error.code === 'SQL_READ_ONLY_REQUIRED' || response.error.code === 'WORKER_COMMAND_INVALID' ? 400 : 503;
  return new PlatformSqlReadPreviewError(response.error.code, status);
}

export function createPlatformSqlReadPreview(input: {
  worker: PlatformSqlReadWorker;
  operations: Pick<PrivilegedOperationService, 'admitPrivilegedOperation' | 'completePrivilegedOperation'>;
  issueId?: () => string;
  now?: () => Date;
}) {
  const now = input.now ?? (() => new Date());
  const issueId = input.issueId ?? randomUUID;

  return {
    async preview(request: {
      ctx: StaffOpsContext;
      targetId: DatabaseTargetId;
      sql: string;
      reason: string;
      grantId: string;
    }): Promise<{ executionId: string; rows: readonly Record<string, unknown>[]; truncated: boolean }> {
      const reasonCode = reasonCommitment(request.reason);
      if (request.sql.trim().length === 0 || request.sql.length > 65_536) {
        throw new PlatformSqlReadPreviewError('INVALID_REQUEST', 400);
      }
      const subject = platformSqlReadSubject(request.targetId, request.sql);
      const operationId = issueId();
      const grant: GrantView = {
        grantId: request.grantId,
        expiresAt: request.ctx.deadline.toISOString(),
        subject,
        reusable: true
      };
      await input.operations.admitPrivilegedOperation({
        operationId,
        executionId: operationId,
        actor: request.ctx.principal,
        action: 'sql_read_preview',
        safeTarget: request.targetId,
        subjectDigest: subject.subjectDigest,
        requestId: request.ctx.requestId,
        reasonCode,
        grant,
        grantContext: request.ctx
      });
      try {
        const response = await input.worker.platformCommand({
          actor: {
            kind: 'platform_staff',
            authUid: request.ctx.principal.authUid,
            sessionRef: request.ctx.principal.sessionRef,
            capability: 'sql_read_preview',
            targetId: request.targetId
          },
          kind: 'sql.previewRead',
          payload: { targetId: request.targetId, sql: request.sql }
        });
        if (!response.ok) throw safeWorkerError(response);
        const value = response.result as { rows?: unknown; truncated?: unknown };
        if (
          !value || !Array.isArray(value.rows) || value.rows.length > 500 ||
          typeof value.truncated !== 'boolean' ||
          !Number.isSafeInteger((value as { encodedBytes?: unknown }).encodedBytes) ||
          Number((value as { encodedBytes: number }).encodedBytes) < 0 ||
          Number((value as { encodedBytes: number }).encodedBytes) > 10 * 1024 * 1024 ||
          value.rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
        ) throw new PlatformSqlReadPreviewError('WORKER_DATABASE_RESPONSE_INVALID', 503);
        await input.operations.completePrivilegedOperation({
          operationId,
          phase: 'succeeded',
          resultCode: 'SQL_PREVIEW_SUCCEEDED',
          observedAt: now()
        });
        return {
          executionId: operationId,
          rows: value.rows as Record<string, unknown>[],
          truncated: value.truncated
        };
      } catch (error) {
        try {
          await input.operations.completePrivilegedOperation({
            operationId,
            phase: 'failed',
            resultCode: error instanceof PlatformSqlReadPreviewError ? error.code : 'SQL_PREVIEW_FAILED',
            observedAt: now()
          });
        } catch {
          // No SQL result is returned if the completion record cannot be persisted.
        }
        throw error;
      }
    }
  };
}
