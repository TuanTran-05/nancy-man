import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { StaffOpsContext } from '../../../../../packages/contracts/src/platformOpsGrants.js';
import { createPlatformSqlReadPreview, platformSqlReadSubject } from './platformSqlReadPreview.js';

const ctx: StaffOpsContext = {
  principal: { kind: 'platform_staff', authUid: 'auth-admin-1', sessionRef: 'a'.repeat(64) },
  sid: 'session-1',
  deadline: new Date('2026-12-12T12:30:00.000Z'),
  maintenanceGeneration: 1n,
  requestId: 'request-1'
};

describe('Platform SQL read preview', () => {
  it('binds the exact target and SQL digest to the reusable grant and signed worker v2 request', async () => {
    const grantId = randomUUID();
    const sql = 'select safe_value from public.explorer_rows';
    const operations = {
      admitPrivilegedOperation: vi.fn(async () => ({ operationId: randomUUID(), admittedAt: '2026-12-12T12:00:00.000Z' })),
      completePrivilegedOperation: vi.fn(async () => undefined)
    };
    const worker = {
      platformCommand: vi.fn(async () => ({
        protocolVersion: 2 as const,
        commandId: randomUUID(),
        ok: true as const,
        result: { rows: [{ safe_value: 'fixture' }], encodedBytes: 40, truncated: false }
      }))
    };
    const service = createPlatformSqlReadPreview({ worker, operations });

    const result = await service.preview({
      ctx,
      targetId: 'edutrack_production',
      sql,
      reason: 'Incident investigation',
      grantId
    });

    const expectedDigest = createHash('sha256')
      .update(`ops-grant-subject-v1\nsql_read_preview\nedutrack_production\npolicy=1\n${sql}`, 'utf8')
      .digest('hex');
    expect(platformSqlReadSubject('edutrack_production', sql).subjectDigest).toBe(expectedDigest);
    expect(operations.admitPrivilegedOperation).toHaveBeenCalledWith(expect.objectContaining({
      actor: ctx.principal,
      action: 'sql_read_preview',
      executionId: expect.any(String),
      safeTarget: 'edutrack_production',
      subjectDigest: expectedDigest,
      requestId: 'request-1',
      grantContext: ctx,
      grant: expect.objectContaining({ grantId, reusable: true, subject: expect.objectContaining({
        capability: 'sql_read_preview', targetKey: 'edutrack_production', subjectDigest: expectedDigest
      }) })
    }));
    expect(worker.platformCommand).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({
        kind: 'platform_staff', authUid: ctx.principal.authUid, sessionRef: ctx.principal.sessionRef,
        capability: 'sql_read_preview', targetId: 'edutrack_production'
      }),
      kind: 'sql.previewRead',
      payload: { targetId: 'edutrack_production', sql }
    }));
    expect(JSON.stringify(operations.admitPrivilegedOperation.mock.calls[0]?.[0], (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value
    )).not.toContain(sql);
    expect(result.rows).toEqual([{ safe_value: 'fixture' }]);
    expect(operations.completePrivilegedOperation).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'succeeded', resultCode: 'SQL_PREVIEW_SUCCEEDED'
    }));
  });

  it('never dispatches when grant admission or audit storage fails', async () => {
    const worker = { platformCommand: vi.fn() };
    const service = createPlatformSqlReadPreview({
      worker,
      operations: {
        admitPrivilegedOperation: vi.fn(async () => { throw new Error('PRIVILEGED_AUDIT_UNAVAILABLE'); }),
        completePrivilegedOperation: vi.fn(async () => undefined)
      }
    });
    await expect(service.preview({
      ctx, targetId: 'ops', sql: 'select 1', reason: 'Support', grantId: randomUUID()
    })).rejects.toThrow('PRIVILEGED_AUDIT_UNAVAILABLE');
    expect(worker.platformCommand).not.toHaveBeenCalled();
  });

  it('preserves the explorer-disabled worker code as a safe 503 failure', async () => {
    const operations = {
      admitPrivilegedOperation: vi.fn(async () => ({ operationId: 'operation-1', admittedAt: 'now' })),
      completePrivilegedOperation: vi.fn(async () => undefined)
    };
    const worker = {
      platformCommand: vi.fn(async () => ({
        protocolVersion: 2 as const,
        commandId: 'worker-1',
        ok: false as const,
        error: { code: 'DATABASE_EXPLORER_DISABLED', safeMessage: 'private explorer configuration' }
      }))
    };
    const service = createPlatformSqlReadPreview({ worker, operations });

    await expect(service.preview({
      ctx, targetId: 'edutrack_production', sql: 'SELECT 1', reason: 'Support review', grantId: 'grant-1'
    })).rejects.toMatchObject({
      code: 'DATABASE_EXPLORER_DISABLED',
      status: 503,
      message: 'DATABASE_EXPLORER_DISABLED'
    });
    expect(operations.completePrivilegedOperation).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'failed', resultCode: 'DATABASE_EXPLORER_DISABLED'
    }));
    expect(JSON.stringify(operations.completePrivilegedOperation.mock.calls)).not.toContain('private explorer configuration');
  });
});
