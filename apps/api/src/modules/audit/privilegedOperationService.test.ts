import { describe, expect, it, vi } from 'vitest';

import {
  createPrivilegedOperationService,
  sixMonthsUtcBefore
} from './privilegedOperationService.js';

const operationInput = {
  operationId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
  actor: { kind: 'platform_staff' as const, authUid: 'staff_42', sessionRef: 'a'.repeat(64) },
  actorDisplay: 'Admin Forty Two',
  action: 'variables_apply' as const,
  safeTarget: 'application:billing',
  subjectDigest: 'b'.repeat(64),
  requestId: 'REQ_01K3'
};
const operationGrantContext = {
  principal: operationInput.actor,
  sid: 'verified-staff-session',
  deadline: new Date('2026-12-12T04:00:00.000Z'),
  maintenanceGeneration: 1n,
  requestId: operationInput.requestId
};
const oneTimeOperationGrant = {
  grantId: '19b0ee62-c675-4a0a-8a74-f5547e508ced',
  expiresAt: '2026-12-12T03:30:00.000Z',
  subject: {
    capability: 'variables_apply' as const,
    targetKey: operationInput.safeTarget,
    subjectDigest: operationInput.subjectDigest
  },
  reusable: false
};

function fakePlatformGrants() {
  return {
    authorizePlatformGrant: vi.fn(async () => ({
      factorGeneration: 1,
      expiresAt: new Date('2026-12-12T03:30:00.000Z')
    })),
    consumePlatformGrant: vi.fn(async () => ({
      factorGeneration: 1,
      expiresAt: new Date('2026-12-12T03:30:00.000Z')
    }))
  };
}

describe('privileged operation ledger', () => {
  it('writes the operation, chained admission audit, and notification outbox in one transaction', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const database = {
      query: async <T>() => ({ rows: [] as T[] }),
      transaction: async <T>(
        operation: (tx: {
          query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) =>
        operation({
          query: async <R>(sql: string, parameters: readonly unknown[] = []) => {
            calls.push({ sql, parameters });
            return { rows: [] as R[] };
          }
        })
    };
    const platformGrants = fakePlatformGrants();
    const service = createPrivilegedOperationService({
      database,
      platformGrants,
      now: () => new Date('2026-12-12T03:00:00.000Z')
    });

    await expect(service.admitPrivilegedOperation({
      ...operationInput,
      grant: oneTimeOperationGrant,
      grantContext: operationGrantContext
    })).resolves.toEqual({
      operationId: operationInput.operationId,
      admittedAt: '2026-12-12T03:00:00.000Z'
    });
    expect(platformGrants.consumePlatformGrant).toHaveBeenCalledWith(expect.objectContaining({
      ctx: operationGrantContext,
      grantId: oneTimeOperationGrant.grantId,
      subject: oneTimeOperationGrant.subject,
      transaction: expect.objectContaining({ query: expect.any(Function) })
    }));
    expect(platformGrants.authorizePlatformGrant).not.toHaveBeenCalled();

    expect(calls.map(({ sql }) => sql)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('INSERT INTO ops_privileged_operations'),
        expect.stringContaining('INSERT INTO ops_privileged_audit_entries'),
        expect.stringContaining('INSERT INTO ops_privileged_outbox')
      ])
    );
    expect(calls.map(({ sql }) => sql).join('\n')).toContain('pg_advisory_xact_lock');
    expect(JSON.stringify(calls)).not.toContain('grantId');
    expect(JSON.stringify(calls)).not.toContain('sql bytes');
  });

  it('fails closed when notification outbox insertion fails', async () => {
    let rolledBack = false;
    const database = {
      query: async <T>() => ({ rows: [] as T[] }),
      transaction: async <T>(
        operation: (tx: {
          query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) => {
        try {
          return await operation({
            query: async <R>(sql: string) => {
              if (sql.includes('INSERT INTO ops_privileged_outbox'))
                throw new Error('OUTBOX_UNAVAILABLE');
              return { rows: [] as R[] };
            }
          });
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      }
    };
    const sideEffect = vi.fn();
    const platformGrants = fakePlatformGrants();
    const service = createPrivilegedOperationService({ database, platformGrants });

    await expect(
      service.admitPrivilegedOperation({
        ...operationInput,
        grant: oneTimeOperationGrant,
        grantContext: operationGrantContext
      }).then(() => sideEffect())
    ).rejects.toThrow('OUTBOX_UNAVAILABLE');
    expect(rolledBack).toBe(true);
    expect(sideEffect).not.toHaveBeenCalled();
    expect(platformGrants.consumePlatformGrant).toHaveBeenCalledTimes(1);
  });

  it('requires a grant before admitting any grant-protected action', async () => {
    const database = {
      query: async <T>() => ({ rows: [] as T[] }),
      transaction: async <T>(operation: (tx: { query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }> }) => Promise<T>) =>
        operation({ query: async <R>() => ({ rows: [] as R[] }) })
    };
    const service = createPrivilegedOperationService({ database });

    await expect(service.admitPrivilegedOperation(operationInput)).rejects.toThrow(
      'PRIVILEGED_GRANT_REQUIRED'
    );
  });

  it('authorizes reusable grants without consuming them', async () => {
    const database = {
      query: async <T>() => ({ rows: [] as T[] }),
      transaction: async <T>(
        operation: (tx: { query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }> }) => Promise<T>
      ) => operation({ query: async <R>() => ({ rows: [] as R[] }) })
    };
    const platformGrants = fakePlatformGrants();
    const service = createPrivilegedOperationService({ database, platformGrants });
    const requestId = 'REQ_REVEAL_01';
    const grantContext = { ...operationGrantContext, requestId };
    const grant = {
      ...oneTimeOperationGrant,
      grantId: 'df9568b1-f92f-4a66-8113-49c85ab617b3',
      subject: {
        capability: 'variables_reveal' as const,
        targetKey: 'application:billing',
        subjectDigest: operationInput.subjectDigest
      },
      reusable: true
    };

    await service.admitPrivilegedOperation({
      ...operationInput,
      operationId: '45dc739f-97cf-427a-b480-581b1fe66aac',
      action: 'variables_reveal',
      grant,
      grantContext,
      requestId
    });

    expect(platformGrants.authorizePlatformGrant).toHaveBeenCalledTimes(1);
    expect(platformGrants.consumePlatformGrant).not.toHaveBeenCalled();
  });

  it('uses six calendar months in UTC and clamps month-end dates', () => {
    expect(sixMonthsUtcBefore(new Date('2026-12-31T23:59:00.000Z')).toISOString()).toBe(
      '2026-06-30T23:59:00.000Z'
    );
  });

  it('projects the safe six-month audit view with an opaque keyset cursor and receipt state', async () => {
    const operationId = 'f16f9426-010c-4e06-a459-9fd18c4a442d';
    const laterId = '1d50390d-a88d-4e4c-a14a-43531e855be5';
    const cursorAt = '2026-12-11 23:59:59.123456+00';
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const rows = [
      {
        operationId,
        admittedAt: new Date('2026-12-11T23:59:59.123Z'),
        cursorAt,
        actorKind: 'platform_staff',
        actorRef: 'staff_42',
        actorDisplay: 'Admin Forty Two',
        action: 'totp_reset',
        safeTarget: 'staff:staff_42',
        status: 'requested',
        outboxState: 'sealed',
        deliveryCount: 1,
        sentCount: 0,
        hasAmbiguous: true,
        hasPending: false
      },
      {
        operationId: laterId,
        admittedAt: new Date('2026-12-11T23:59:58.000Z'),
        cursorAt: '2026-12-11 23:59:58.000000+00',
        actorKind: 'ops_user',
        actorRef: 'ops_1',
        actorDisplay: 'Ops one',
        action: 'variables_reveal',
        safeTarget: 'inventory',
        status: 'succeeded',
        outboxState: 'sealed',
        deliveryCount: 1,
        sentCount: 1,
        hasAmbiguous: false,
        hasPending: false
      }
    ];
    const database = {
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        return { rows: rows as unknown as T[] };
      },
      transaction: async <T>(
        operation: (tx: {
          query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) => operation({ query: async <R>() => ({ rows: [] as R[] }) })
    };
    const service = createPrivilegedOperationService({
      database,
      now: () => new Date('2026-12-12T00:00:00.000Z')
    });
    const input = {
      ctx: operationGrantContext as never,
      from: '2020-01-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      limit: 1,
      action: 'totp_reset'
    };

    const page = await service.listOpsAudit(input);

    expect(page.items).toEqual([
      {
        operationId,
        occurredAt: '2026-12-11T23:59:59.123Z',
        actorDisplay: 'Admin Forty Two',
        action: 'totp_reset',
        safeTarget: 'staff:staff_42',
        status: 'requested',
        notification: 'ambiguous'
      }
    ]);
    expect(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')).toBe(`${cursorAt}|${operationId}`);
    expect(calls[0]?.parameters).toEqual([
      '2026-06-12T00:00:00.000Z',
      '2026-12-12T00:00:00.000Z',
      'totp_reset',
      null,
      null,
      2
    ]);
    expect(calls[0]?.sql).toContain('(operation.admitted_at, operation.operation_id) <');
    expect(calls[0]?.sql).not.toMatch(/payload|subject_digest|actor_session_digest|request_id|result_code/iu);
    expect(page.items[0]).not.toHaveProperty('actorRef');
  });

  it('rejects malformed opaque audit cursors before querying', async () => {
    const query = vi.fn(async <T>() => ({ rows: [] as T[] }));
    const database = {
      query,
      transaction: async <T>(
        operation: (tx: {
          query: <R>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) => operation({ query: async <R>() => ({ rows: [] as R[] }) })
    };
    const service = createPrivilegedOperationService({ database });

    await expect(service.listOpsAudit({
      ctx: operationGrantContext as never,
      after: '!!!'
    })).rejects.toMatchObject({ code: 'PRIVILEGED_AUDIT_CURSOR_INVALID' });
    expect(query).not.toHaveBeenCalled();
  });
});
