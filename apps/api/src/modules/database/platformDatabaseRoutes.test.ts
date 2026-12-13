import { describe, expect, it, vi } from 'vitest';
import { createPlatformDatabaseRoutes } from './platformDatabaseRoutes.js';

const context = {
  principal: {
    ref: { kind: 'platform_staff', authUid: 'staff-1', sessionRef: 'a'.repeat(64) },
    sid: 'session-1', deadline: new Date('2099-12-12T12:30:00.000Z'), displayName: 'Admin'
  },
  gate: { freeze: false, maintenance_on: false, maintenance_generation: 1n, session_pass_valid: true },
  requestId: 'request-1', entry: { method: 'POST', pattern: /^$/, suffix: 'database/:targetId/rows/query', mutation: false, maxBodyBytes: 65_536 }, params: ['ops']
} as const;

function reply() {
  const state: { status?: number; body?: unknown; ended?: boolean; headers: Record<string, string> } = { headers: {} };
  const response = {
    setHeader: (name: string, value: string) => { state.headers[name.toLowerCase()] = value; return response; },
    status: (status: number) => { state.status = status; return response; },
    json: (body: unknown) => { state.body = body; return response; },
    end: () => { state.ended = true; return response; },
    headersSent: false
  };
  return { response: response as never, state };
}

describe('Platform database broker routes', () => {
  it('forces a missing or expired PII activation back to the worker masked projection', async () => {
    const worker = { platformCommand: vi.fn(async () => ({
      protocolVersion: 2 as const, commandId: 'worker-1', ok: true as const,
      result: {
        targetId: 'ops', schemaChecksum: 'a'.repeat(64), policyVersion: 'v1', schema: 'public',
        relation: 'explorer_rows', columns: [], rows: [], nextCursor: null, truncated: false,
        encodedBytes: 0, consistency: 'stable' as const, piiMode: 'masked' as const
      }
    })) };
    const operations = {
      admitPrivilegedOperation: vi.fn(async () => ({ operationId: 'operation-1', admittedAt: '2026-12-12T12:00:00Z' })),
      completePrivilegedOperation: vi.fn(async () => undefined)
    };
    const routes = createPlatformDatabaseRoutes({
      worker: worker as never,
      operations,
      flags: { read: async () => ({ console_read: true }) },
      identities: { upsert: async () => undefined }
    });
    const { response, state } = reply();
    const request = { body: Buffer.from(JSON.stringify({
      schema: 'public', relation: 'explorer_rows', pageSize: 25, filters: [], piiMode: 'revealed'
    })), get: () => undefined };

    await routes['POST database/:targetId/rows/query']!(context as never, request as never, response);

    expect(worker.platformCommand).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({ capability: 'database_read', targetId: 'ops' }),
      kind: 'database.rows',
      payload: expect.objectContaining({ targetId: 'ops', piiMode: 'masked' })
    }));
    expect(state.status).toBe(200);
    expect(state.body).toMatchObject({ piiMode: 'masked' });
    expect(operations.admitPrivilegedOperation).not.toHaveBeenCalled();
  });

  it('uses fresh write admission and persists privileged audit before accepting a PII grant', async () => {
    const grantId = '00000000-0000-4000-8000-000000000001';
    const worker = { platformCommand: vi.fn() };
    const operations = {
      admitPrivilegedOperation: vi.fn(async () => ({ operationId: 'operation-1', admittedAt: '2026-12-12T12:00:00Z' })),
      completePrivilegedOperation: vi.fn(async () => undefined)
    };
    const routes = createPlatformDatabaseRoutes({
      worker: worker as never,
      operations,
      flags: { read: async () => ({ console_read: true, workflow_write: true, reveal_pii: true }) },
      identities: { upsert: async () => undefined }
    });
    const { response, state } = reply();
    const request = {
      body: Buffer.from(JSON.stringify({ targetId: 'ops', reason: 'incident investigation' })),
      get: (name: string) => name.toLowerCase() === 'x-ops-grant-id' ? grantId : undefined
    };

    await routes['POST database/pii-reveal']!(context as never, request as never, response);

    expect(operations.admitPrivilegedOperation).toHaveBeenCalledWith(expect.objectContaining({
      action: 'database_pii', safeTarget: 'ops', requestId: 'request-1',
      grantContext: expect.objectContaining({ sid: 'session-1', maintenanceGeneration: 1n }),
      grant: expect.objectContaining({ grantId, reusable: true, subject: expect.objectContaining({
        capability: 'database_pii', targetKey: 'ops'
      }) })
    }));
    expect(operations.completePrivilegedOperation).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'succeeded', resultCode: 'DATABASE_PII_ACTIVATED'
    }));
    expect(worker.platformCommand).not.toHaveBeenCalled();
    expect(state.status).toBe(200);
    expect(state.body).toMatchObject({ activationId: expect.any(String), expiresAt: expect.any(String) });
  });

  it('falls back to masked rows when an activated grant has expired or been revoked', async () => {
    const grantId = '00000000-0000-4000-8000-000000000001';
    const worker = { platformCommand: vi.fn(async (input: { payload: { piiMode?: string } }) => ({
      protocolVersion: 2 as const, commandId: 'worker-1', ok: true as const,
      result: {
        targetId: 'ops', schemaChecksum: 'a'.repeat(64), policyVersion: 'v1', schema: 'public',
        relation: 'explorer_rows', columns: [], rows: [], nextCursor: null, truncated: false,
        encodedBytes: 0, consistency: 'stable' as const, piiMode: input.payload.piiMode as 'masked' | 'revealed'
      }
    })) };
    const operations = {
      admitPrivilegedOperation: vi.fn()
        .mockResolvedValueOnce({ operationId: 'operation-1', admittedAt: '2026-12-12T12:00:00Z' })
        .mockRejectedValueOnce(new Error('GRANT_REQUIRED')),
      completePrivilegedOperation: vi.fn(async () => undefined)
    };
    const routes = createPlatformDatabaseRoutes({
      worker: worker as never, operations,
      flags: { read: async () => ({ console_read: true, workflow_write: true, reveal_pii: true }) },
      identities: { upsert: async () => undefined }
    });
    const request = {
      body: Buffer.from(JSON.stringify({ targetId: 'ops', reason: 'incident investigation' })),
      get: (name: string) => name.toLowerCase() === 'x-ops-grant-id' ? grantId : undefined
    };
    const revealReply = reply();
    await routes['POST database/pii-reveal']!(context as never, request as never, revealReply.response);

    const rowsReply = reply();
    await routes['POST database/:targetId/rows/query']!(context as never, {
      body: Buffer.from(JSON.stringify({ schema: 'public', relation: 'explorer_rows', pageSize: 25, filters: [], piiMode: 'revealed' })),
      get: () => undefined
    } as never, rowsReply.response);

    expect(worker.platformCommand).toHaveBeenCalledTimes(1);
    expect(worker.platformCommand).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({ capability: 'database_read' }),
      payload: expect.objectContaining({ piiMode: 'masked' })
    }));
    expect(rowsReply.state.status).toBe(200);
    expect(rowsReply.state.body).toMatchObject({ piiMode: 'masked' });
  });

  it('revalidates and audits the current grant before dispatching a PII projection', async () => {
    const events: string[] = [];
    const grantId = '00000000-0000-4000-8000-000000000001';
    const worker = { platformCommand: vi.fn(async () => {
      events.push('worker');
      return {
        protocolVersion: 2 as const, commandId: 'worker-1', ok: true as const,
        result: {
          targetId: 'ops', schemaChecksum: 'a'.repeat(64), policyVersion: 'v1', schema: 'public',
          relation: 'explorer_rows', columns: [], rows: [], nextCursor: null, truncated: false,
          encodedBytes: 0, consistency: 'stable' as const, piiMode: 'revealed' as const
        }
      };
    }) };
    const operations = {
      admitPrivilegedOperation: vi.fn(async () => {
        events.push('admit');
        return { operationId: 'operation-1', admittedAt: '2026-12-12T12:00:00Z' };
      }),
      completePrivilegedOperation: vi.fn(async () => { events.push('complete'); })
    };
    const routes = createPlatformDatabaseRoutes({
      worker: worker as never, operations,
      flags: { read: async () => ({ console_read: true, workflow_write: true, reveal_pii: true }) },
      identities: { upsert: async () => undefined }
    });
    const revealReply = reply();
    await routes['POST database/pii-reveal']!(context as never, {
      body: Buffer.from(JSON.stringify({ targetId: 'ops', reason: 'incident investigation' })),
      get: (name: string) => name.toLowerCase() === 'x-ops-grant-id' ? grantId : undefined
    } as never, revealReply.response);
    const rowsReply = reply();
    await routes['POST database/:targetId/rows/query']!(context as never, {
      body: Buffer.from(JSON.stringify({ schema: 'public', relation: 'explorer_rows', pageSize: 25, filters: [], piiMode: 'revealed' })),
      get: () => undefined
    } as never, rowsReply.response);

    expect(events).toEqual(['admit', 'complete', 'admit', 'worker', 'complete']);
    expect(worker.platformCommand).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({ capability: 'database_pii', targetId: 'ops' }),
      payload: expect.objectContaining({ piiMode: 'revealed' })
    }));
    expect(rowsReply.state.status).toBe(200);
    expect(rowsReply.state.body).toMatchObject({ piiMode: 'revealed' });
  });

  it('turns a disabled explorer worker response into a safe 503 and logs only its code', async () => {
    const worker = {
      platformCommand: vi.fn(async () => ({
        protocolVersion: 2 as const,
        commandId: 'worker-1',
        ok: false as const,
        error: { code: 'DATABASE_EXPLORER_DISABLED', safeMessage: 'secret internal detail' }
      }))
    };
    const routes = createPlatformDatabaseRoutes({
      worker: worker as never,
      operations: {
        admitPrivilegedOperation: vi.fn(async () => ({ operationId: 'op', admittedAt: 'now' })),
        completePrivilegedOperation: vi.fn(async () => undefined)
      },
      flags: { read: async () => ({ console_read: true }) },
      identities: { upsert: async () => undefined }
    });
    const { response, state } = reply();
    const journal = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await routes['GET database/:targetId/schema']!(
        { ...context, params: ['edutrack_production'] } as never,
        {} as never,
        response
      );

      expect(state.status).toBe(503);
      expect(state.body).toMatchObject({ code: 'DATABASE_EXPLORER_DISABLED' });
      expect(JSON.stringify(state.body)).not.toContain('secret internal detail');
      expect(journal).toHaveBeenCalledWith(expect.stringContaining('code=DATABASE_EXPLORER_DISABLED'));
      expect(journal.mock.calls.flat().join('')).not.toContain('secret internal detail');
    } finally {
      journal.mockRestore();
    }
  });

  it('returns a specific unavailable code when the requested database target is disabled', async () => {
    const routes = createPlatformDatabaseRoutes({
      worker: {
        platformCommand: vi.fn(async () => ({
          protocolVersion: 2 as const,
          commandId: 'worker-1',
          ok: false as const,
          error: { code: 'DATABASE_TARGET_UNAVAILABLE', safeMessage: 'secret target configuration' }
        }))
      } as never,
      operations: {
        admitPrivilegedOperation: vi.fn(async () => ({ operationId: 'op', admittedAt: 'now' })),
        completePrivilegedOperation: vi.fn(async () => undefined)
      },
      flags: { read: async () => ({ console_read: true }) },
      identities: { upsert: async () => undefined }
    });
    const { response, state } = reply();

    await routes['GET database/:targetId/schema']!(
      { ...context, params: ['edutrack_production'] } as never,
      {} as never,
      response
    );

    expect(state.status).toBe(503);
    expect(state.body).toMatchObject({ code: 'DATABASE_TARGET_UNAVAILABLE' });
    expect(JSON.stringify(state.body)).not.toContain('secret target configuration');
  });

  it('maps a rejected SQL worker command to a safe unavailable response', async () => {
    const worker = {
      platformCommand: vi.fn(async () => {
        throw new Error('connect /run/private/worker.sock: internal-secret');
      })
    };
    const routes = createPlatformDatabaseRoutes({
      worker: worker as never,
      operations: {
        admitPrivilegedOperation: vi.fn(async () => ({ operationId: 'op', admittedAt: 'now' })),
        completePrivilegedOperation: vi.fn(async () => undefined)
      },
      flags: { read: async () => ({ console_read: true }) },
      identities: { upsert: async () => undefined }
    });
    const { response, state } = reply();
    const journal = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await routes['GET database/:targetId/schema']!(
        { ...context, params: ['edutrack_production'] } as never,
        {} as never,
        response
      );

      expect(state.status).toBe(503);
      expect(state.body).toMatchObject({ code: 'SQL_WORKER_UNAVAILABLE' });
      expect(JSON.stringify(state.body)).not.toContain('internal-secret');
      expect(journal).toHaveBeenCalledWith(expect.stringContaining('code=SQL_WORKER_UNAVAILABLE'));
      expect(journal.mock.calls.flat().join('')).not.toContain('internal-secret');
    } finally {
      journal.mockRestore();
    }
  });
});
