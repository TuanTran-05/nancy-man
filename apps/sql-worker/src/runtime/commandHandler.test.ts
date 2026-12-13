import { describe, expect, it, vi } from 'vitest';

import type { PlatformWorkerCommand, WorkerCommand } from '../../../../packages/contracts/src/workerProtocol.js';

import { createSqlWorkerCommandHandler } from './commandHandler.js';

const actor = { userId: 'usr_1', sessionId: 'ses_1', role: 'ops_maintainer' as const };

function command(input: Pick<WorkerCommand, 'kind' | 'payload'>): WorkerCommand {
  return {
    protocolVersion: 1,
    commandId: 'cmd_1',
    issuedAt: '2026-08-22T10:00:00.000Z',
    nonce: 'nonce_1',
    actor,
    ...input,
    signature: 'signature'
  };
}

describe('createSqlWorkerCommandHandler', () => {
  it('does not preview a mutation when its reservation is denied', async () => {
    const preview = vi.fn(async () => ({ affectedRows: 1, changes: [], truncated: false }));
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      mutation: { enabled: true, preview },
      verifyReservation: async () => 'denied'
    });

    await expect(
      handler(
        command({
          kind: 'sql.previewMutation',
          payload: {
            executionId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
            executionKey: 'SQL-20260822-preview',
            reason: 'Correct incorrect data.',
            sql: 'DELETE FROM public.students WHERE id = 1',
            maxChanges: 100
          }
        })
      )
    ).rejects.toMatchObject({ code: 'SQL_RESERVATION_NOT_OPEN' });
    expect(preview).not.toHaveBeenCalled();
  });

  it('does not preview a mutation when reservation verification is unavailable', async () => {
    const preview = vi.fn(async () => ({ affectedRows: 1, changes: [], truncated: false }));
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      mutation: { enabled: true, preview },
      verifyReservation: async () => 'unavailable'
    });

    await expect(
      handler(
        command({
          kind: 'sql.previewMutation',
          payload: {
            executionId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
            executionKey: 'SQL-20260822-preview',
            reason: 'Correct incorrect data.',
            sql: 'DELETE FROM public.students WHERE id = 1',
            maxChanges: 100
          }
        })
      )
    ).rejects.toMatchObject({ code: 'SQL_RESERVATION_UNAVAILABLE' });
    expect(preview).not.toHaveBeenCalled();
  });

  it('classifies a read query without opening a production database connection', async () => {
    const handler = createSqlWorkerCommandHandler({ read: { enabled: false } });

    await expect(
      handler(command({ kind: 'sql.classify', payload: { sql: 'SELECT id FROM students' } }))
    ).resolves.toEqual({ allowed: true, kind: 'select' });
  });

  it('classifies DML without opening a production write connection', async () => {
    const handler = createSqlWorkerCommandHandler({ read: { enabled: false } });

    await expect(
      handler(
        command({
          kind: 'sql.classifyMutation',
          payload: { sql: "UPDATE public.students SET name = 'An' WHERE id = '1'" }
        })
      )
    ).resolves.toEqual({ allowed: true, kind: 'update', requiresTypedConfirmation: false });
  });

  it('refuses a DML preview while mutation rollout is disabled', async () => {
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      mutation: { enabled: false }
    });

    await expect(
      handler(
        command({
          kind: 'sql.previewMutation',
          payload: {
            executionId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
            executionKey: 'SQL-20260822-preview',
            reason: 'Correct incorrect data.',
            sql: 'DELETE FROM public.students WHERE id = 1'
          }
        })
      )
    ).rejects.toMatchObject({ code: 'SQL_MUTATION_DISABLED' });
  });

  it('passes signed actor context and a validated preview request only to an enabled mutation worker', async () => {
    const requests: unknown[] = [];
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      verifyReservation: async () => 'allowed',
      mutation: {
        enabled: true,
        preview: async (input) => {
          requests.push(input);
          return { affectedRows: 1, changes: [], truncated: false };
        }
      }
    });

    await expect(
      handler(
        command({
          kind: 'sql.previewMutation',
          payload: {
            executionId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
            executionKey: 'SQL-20260822-preview',
            reason: 'Correct incorrect data.',
            sql: 'DELETE FROM public.students WHERE id = 1',
            maxChanges: 100
          }
        })
      )
    ).resolves.toEqual({ affectedRows: 1, changes: [], truncated: false });
    expect(requests).toEqual([
      {
        executionId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
        executionKey: 'SQL-20260822-preview',
        actorUserId: 'usr_1',
        actorSessionId: 'ses_1',
        reason: 'Correct incorrect data.',
        sql: 'DELETE FROM public.students WHERE id = 1',
        maxChanges: 100
      }
    ]);
  });

  it('refuses a read preview while the read-only rollout flag is disabled', async () => {
    const handler = createSqlWorkerCommandHandler({ read: { enabled: false } });

    await expect(
      handler(command({ kind: 'sql.previewRead', payload: { sql: 'SELECT id FROM students' } }))
    ).rejects.toMatchObject({ code: 'SQL_READ_DISABLED' });
  });

  it('executes a bounded preview through the worker-owned read connection only', async () => {
    const previews: Array<{ sql: string; maxRows?: number }> = [];
    const handler = createSqlWorkerCommandHandler({
      read: {
        enabled: true,
        preview: async (input) => {
          previews.push(input);
          return { rows: [{ id: 1 }], truncated: true };
        }
      }
    });

    await expect(
      handler(
        command({
          kind: 'sql.previewRead',
          payload: { sql: 'SELECT id FROM students', maxRows: 1 }
        })
      )
    ).resolves.toEqual({ rows: [{ id: 1 }], truncated: true });
    expect(previews).toEqual([{ sql: 'SELECT id FROM students', maxRows: 1 }]);
  });

  it('returns a structural schema snapshot only through the enabled read worker', async () => {
    const snapshot = { checksum: 'a'.repeat(64), schemas: [] };
    const handler = createSqlWorkerCommandHandler({
      read: {
        enabled: true,
        preview: async () => ({ rows: [], truncated: false }),
        schema: async () => snapshot
      }
    });

    await expect(handler(command({ kind: 'schema.read', payload: {} }))).resolves.toBe(snapshot);
  });

  it('allows ops_viewer to read schema but rejects data and related rows', async () => {
    const viewerActor = {
      userId: 'usr_viewer',
      sessionId: 'ses_viewer',
      role: 'ops_viewer' as const
    };
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async (targetId) => ({
          targetId,
          targetLabel: 'Ops Database',
          checksum: 'a'.repeat(64),
          policyVersion: 'test-policy',
          schemas: [],
          edges: []
        }),
        rows: async () => ({ rows: [] }),
        relatedRows: async () => ({ rows: [] })
      }
    });

    await expect(
      handler({
        protocolVersion: 1,
        commandId: 'cmd_s',
        issuedAt: new Date().toISOString(),
        nonce: 'n1',
        actor: viewerActor,
        kind: 'database.schema',
        payload: { targetId: 'ops' },
        signature: 's'
      })
    ).resolves.toMatchObject({ targetId: 'ops', targetLabel: 'Ops Database' });

    await expect(
      handler({
        protocolVersion: 1,
        commandId: 'cmd_r',
        issuedAt: new Date().toISOString(),
        nonce: 'n2',
        actor: viewerActor,
        kind: 'database.rows',
        payload: { targetId: 'ops' },
        signature: 's'
      })
    ).rejects.toMatchObject({ code: 'DATABASE_DATA_PERMISSION_DENIED' });

    await expect(
      handler({
        protocolVersion: 1,
        commandId: 'cmd_rel',
        issuedAt: new Date().toISOString(),
        nonce: 'n3',
        actor: viewerActor,
        kind: 'database.relatedRows',
        payload: { targetId: 'ops' },
        signature: 's'
      })
    ).rejects.toMatchObject({ code: 'DATABASE_DATA_PERMISSION_DENIED' });
  });

  it('returns stable disabled codes for the platform explorer and target paths', async () => {
    const platformCommand = {
      protocolVersion: 2 as const,
      commandId: 'cmd_platform',
      issuedAt: new Date().toISOString(),
      nonce: 'nonce-platform',
      actor: {
        kind: 'platform_staff' as const,
        authUid: 'staff-1',
        sessionRef: 'a'.repeat(64),
        capability: 'database_read' as const,
        targetId: 'edutrack_production' as const
      },
      kind: 'database.schema' as const,
      payload: { targetId: 'edutrack_production' },
      signature: 'signature'
    } satisfies PlatformWorkerCommand;
    const explorerDisabled = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: { enabled: false, targets: async () => [] }
    });
    await expect(explorerDisabled(platformCommand)).rejects.toMatchObject({
      code: 'DATABASE_EXPLORER_DISABLED'
    });

    const sqlPreviewCommand = {
      ...platformCommand,
      actor: { ...platformCommand.actor, capability: 'sql_read_preview' as const },
      kind: 'sql.previewRead' as const,
      payload: { targetId: 'edutrack_production', sql: 'SELECT 1' }
    } satisfies PlatformWorkerCommand;
    await expect(explorerDisabled(sqlPreviewCommand)).rejects.toMatchObject({
      code: 'DATABASE_EXPLORER_DISABLED'
    });

    const targetDisabled = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        schema: async () => {
          throw Object.assign(new Error('private target configuration'), {
            code: 'DATABASE_TARGET_UNAVAILABLE'
          });
        },
        rows: async () => ({}),
        relatedRows: async () => ({})
      }
    });
    await expect(targetDisabled(platformCommand)).rejects.toMatchObject({
      code: 'DATABASE_TARGET_UNAVAILABLE'
    });
  });

  it('rejects invalid target ID in database.schema', async () => {
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        schema: async () => ({}),
        rows: async () => ({}),
        relatedRows: async () => ({})
      }
    });

    await expect(
      handler(command({ kind: 'database.schema', payload: { targetId: 'invalid_target' } }))
    ).rejects.toMatchObject({ code: 'DATABASE_TARGET_INVALID' });
  });

  it('rejects a missing required target ID with the target error code', async () => {
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async () => ({}),
        rows: async () => ({}),
        relatedRows: async () => ({})
      }
    });

    await expect(handler(command({ kind: 'database.schema', payload: {} }))).rejects.toMatchObject({
      code: 'DATABASE_TARGET_INVALID'
    });
  });

  it('lists the closed target set and validates the target result', async () => {
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [
          {
            id: 'edutrack_production',
            label: 'EduTrack Production',
            status: 'disabled',
            readOnly: true
          },
          { id: 'ops', label: 'Ops Database', status: 'available', readOnly: true }
        ],
        schema: async () => ({}),
        rows: async () => ({}),
        relatedRows: async () => ({})
      }
    });

    await expect(handler(command({ kind: 'database.targets', payload: {} }))).resolves.toEqual([
      {
        id: 'edutrack_production',
        label: 'EduTrack Production',
        status: 'disabled',
        readOnly: true
      },
      { id: 'ops', label: 'Ops Database', status: 'available', readOnly: true }
    ]);
  });

  it('rejects malformed explorer requests before calling a reader', async () => {
    let readerCalls = 0;
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async () => ({}),
        rows: async () => {
          readerCalls++;
          return {};
        },
        relatedRows: async () => ({})
      }
    });

    await expect(
      handler(
        command({
          kind: 'database.rows',
          payload: {
            targetId: 'ops',
            schema: 'public',
            relation: 'students',
            pageSize: 25,
            filters: [],
            piiMode: 'masked',
            unexpected: true
          }
        })
      )
    ).rejects.toMatchObject({ code: 'WORKER_COMMAND_INVALID' });
    expect(readerCalls).toBe(0);
  });

  it('rejects malformed explorer reader results at the worker boundary', async () => {
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async () => ({ targetId: 'ops', unexpected: true }),
        rows: async () => ({}),
        relatedRows: async () => ({})
      }
    });

    await expect(
      handler(command({ kind: 'database.schema', payload: { targetId: 'ops' } }))
    ).rejects.toMatchObject({ code: 'WORKER_RESULT_INVALID' });
  });

  it('returns a stable result error for non-JSON nested cell values', async () => {
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async () => ({}),
        rows: async () => ({
          targetId: 'ops',
          schemaChecksum: 'a'.repeat(64),
          policyVersion: 'test-policy',
          schema: 'public',
          relation: 'students',
          columns: [],
          rows: [
            {
              rowRef: null,
              cells: { profile: { state: 'value', value: { nested: [new Date()] } } }
            }
          ],
          nextCursor: null,
          truncated: false,
          encodedBytes: 0,
          consistency: 'stable',
          piiMode: 'masked'
        }),
        relatedRows: async () => ({})
      }
    });

    await expect(
      handler(
        command({
          kind: 'database.rows',
          payload: {
            targetId: 'ops',
            schema: 'public',
            relation: 'students',
            pageSize: 25,
            filters: [],
            piiMode: 'masked'
          }
        })
      )
    ).rejects.toMatchObject({ code: 'WORKER_RESULT_INVALID' });
  });

  it('returns a stable result error for cyclic cell values', async () => {
    const cyclicValue: Record<string, unknown> = {};
    cyclicValue.self = cyclicValue;
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async () => ({}),
        rows: async () => ({
          targetId: 'ops',
          schemaChecksum: 'a'.repeat(64),
          policyVersion: 'test-policy',
          schema: 'public',
          relation: 'students',
          columns: [],
          rows: [{ rowRef: null, cells: { profile: { state: 'value', value: cyclicValue } } }],
          nextCursor: null,
          truncated: false,
          encodedBytes: 0,
          consistency: 'stable',
          piiMode: 'masked'
        }),
        relatedRows: async () => ({})
      }
    });

    await expect(
      handler(
        command({
          kind: 'database.rows',
          payload: {
            targetId: 'ops',
            schema: 'public',
            relation: 'students',
            pageSize: 25,
            filters: [],
            piiMode: 'masked'
          }
        })
      )
    ).rejects.toMatchObject({ code: 'WORKER_RESULT_INVALID' });
  });

  it('denies viewers before resolving rows or related rows', async () => {
    let readerCalls = 0;
    const handler = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async () => ({}),
        rows: async () => {
          readerCalls++;
          return {};
        },
        relatedRows: async () => {
          readerCalls++;
          return {};
        }
      }
    });
    const viewer = { ...actor, role: 'ops_viewer' as const };

    await expect(
      handler({ ...command({ kind: 'database.rows', payload: {} }), actor: viewer })
    ).rejects.toMatchObject({ code: 'DATABASE_DATA_PERMISSION_DENIED' });
    await expect(
      handler({ ...command({ kind: 'database.relatedRows', payload: {} }), actor: viewer })
    ).rejects.toMatchObject({ code: 'DATABASE_DATA_PERMISSION_DENIED' });
    expect(readerCalls).toBe(0);
  });
});

describe('Platform worker protocol v2', () => {
  const actor: PlatformWorkerCommand['actor'] = {
    kind: 'platform_staff', authUid: 'staff-1', sessionRef: 'a'.repeat(64),
    capability: 'sql_read_preview', targetId: 'ops'
  };

  it('dispatches only the target-bound SQL preview command', async () => {
    const previewRead = vi.fn(async (payload: { targetId: string; sql: string }) => ({
      rows: [{ safe_value: payload.sql }], encodedBytes: 40, truncated: false
    }));
    const handle = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: {
        enabled: true,
        targets: async () => [],
        schema: async () => ({}),
        rows: async () => ({}),
        relatedRows: async () => ({}),
        previewRead
      }
    });
    const command: PlatformWorkerCommand = {
      protocolVersion: 2, commandId: '00000000-0000-4000-8000-000000000001',
      issuedAt: '2026-12-12T00:00:00.000Z', nonce: '00000000-0000-4000-8000-000000000002',
      actor, kind: 'sql.previewRead', payload: { targetId: 'ops', sql: 'select safe_value from public.explorer_rows' },
      signature: '0'.repeat(64)
    };
    await expect(handle(command)).resolves.toMatchObject({ rows: [{ safe_value: expect.any(String) }] });
    expect(previewRead).toHaveBeenCalledWith(command.payload);
    await expect(handle({ ...command, payload: { targetId: 'edutrack_production', sql: 'select 1' } }))
      .rejects.toMatchObject({ code: 'WORKER_COMMAND_INVALID' });
  });

  it('refuses PII row projection unless the signed actor has the database_pii capability', async () => {
    const rows = vi.fn(async () => ({ rows: [] }));
    const handle = createSqlWorkerCommandHandler({
      read: { enabled: false },
      explorer: { enabled: true, schema: async () => ({}), rows, relatedRows: async () => ({}) }
    });
    const command: PlatformWorkerCommand = {
      protocolVersion: 2, commandId: '00000000-0000-4000-8000-000000000003',
      issuedAt: '2026-12-12T00:00:00.000Z', nonce: '00000000-0000-4000-8000-000000000004',
      actor: { ...actor, capability: 'database_read', targetId: 'ops' }, kind: 'database.rows',
      payload: { targetId: 'ops', schema: 'public', relation: 'explorer_rows', pageSize: 25, filters: [], piiMode: 'revealed' },
      signature: '0'.repeat(64)
    };
    await expect(handle(command)).rejects.toMatchObject({ code: 'DATABASE_PII_REVEAL_REQUIRED' });
    expect(rows).not.toHaveBeenCalled();
  });
});
