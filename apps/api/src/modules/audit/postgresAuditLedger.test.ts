import { describe, expect, it } from 'vitest';

import { createAuditEntryHash } from '../../../../../packages/security/src/audit/hashChain.js';
import { PostgresOpsAuditLedger } from './postgresAuditLedger.js';

describe('PostgresOpsAuditLedger', () => {
  it('serializes an append-only hash-chain entry inside one database transaction', async () => {
    const calls: Array<{ sql: string; parameters?: readonly unknown[] }> = [];
    const ledger = new PostgresOpsAuditLedger({
      database: {
        transaction: async (operation) =>
          operation({
            query: async <T>(sql: string, parameters?: readonly unknown[]) => {
              calls.push({ sql, ...(parameters === undefined ? {} : { parameters }) });
              if (sql.includes('SELECT entry_hash')) {
                return { rows: [{ entryHash: 'a'.repeat(64) }] as T[] };
              }
              return { rows: [] as T[] };
            }
          })
      },
      now: () => new Date('2026-08-22T10:00:00.000Z'),
      issueId: () => 'f16f9426-010c-4e06-a459-9fd18c4a442d'
    });

    const result = await ledger.append({
      actorUserId: 'f16f9426-010c-4e06-a459-9fd18c4a442e',
      action: 'sql.previewed',
      subjectType: 'sql_execution',
      subjectId: 'SQL_20260822_000123',
      requestId: 'REQ_01K3',
      ipHash: 'b'.repeat(64),
      metadata: { rowCount: 2, truncated: false }
    });

    expect(result).toEqual({
      id: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
      entryHash: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(calls[0]?.sql).toContain('pg_advisory_xact_lock');
    expect(calls[1]?.sql).toContain('SELECT entry_hash');
    expect(calls[1]?.sql).toContain('FOR UPDATE');
    expect(calls[2]?.sql).toContain('INSERT INTO ops_audit_entries');
    expect(calls[2]?.parameters).toEqual(
      expect.arrayContaining([
        'f16f9426-010c-4e06-a459-9fd18c4a442d',
        'sql.previewed',
        'sql_execution',
        'SQL_20260822_000123',
        'a'.repeat(64),
        result.entryHash
      ])
    );
  });
});

describe('PostgresOpsAuditLedger dual principal (OM-13)', () => {
  type Stored = {
    id: string;
    previousHash: string | null;
    entryHash: string;
    parameters: readonly unknown[];
    sql: string;
  };

  function statefulLedger() {
    const stored: Stored[] = [];
    let counter = 0;
    const ledger = new PostgresOpsAuditLedger({
      database: {
        transaction: async (operation) =>
          operation({
            query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
              if (sql.includes('SELECT entry_hash')) {
                const last = stored.at(-1);
                return { rows: (last ? [{ entryHash: last.entryHash }] : []) as T[] };
              }
              if (sql.includes('INSERT INTO ops_audit_entries')) {
                stored.push({
                  id: String(parameters[0]),
                  previousHash: sql.includes('format_version')
                    ? (parameters.at(-2) as string | null)
                    : (parameters[9] as string | null),
                  entryHash: String(parameters.at(-1)),
                  parameters,
                  sql
                });
              }
              return { rows: [] as T[] };
            }
          })
      },
      now: () => new Date('2026-12-09T10:00:00.000Z'),
      issueId: () => `00000000-0000-4000-8000-00000000000${(counter += 1)}`
    });
    return { ledger, stored };
  }

  const base = { action: 'sql.previewed', subjectType: 'sql_execution', metadata: { n: 1 } };

  it('legacy actorUserId append still writes a v1 row without v2 columns', async () => {
    const { ledger, stored } = statefulLedger();
    await ledger.append({ ...base, actorUserId: 'f16f9426-010c-4e06-a459-9fd18c4a442e' });
    expect(stored[0]!.sql).not.toContain('format_version');
  });

  it('v1 chain verifies after v2 entries appended', async () => {
    const { ledger, stored } = statefulLedger();
    const first = await ledger.append({ ...base, actorUserId: null });
    const second = await ledger.append({
      ...base,
      actor: { kind: 'platform_staff', authUid: 'uid_abc', sessionRef: 'r'.repeat(64) }
    });
    expect(stored).toHaveLength(2);
    // v1 entry hash is exactly what the pre-OM-13 formula produces
    const payloadV1 = {
      id: stored[0]!.id,
      occurredAt: '2026-12-09T10:00:00.000Z',
      actorUserId: null,
      action: base.action,
      subjectType: base.subjectType,
      subjectId: null,
      requestId: null,
      ipHash: null,
      metadata: base.metadata
    };
    expect(first.entryHash).toBe(createAuditEntryHash({ previousHash: null, payload: payloadV1 }));
    expect(stored[1]!.previousHash).toBe(first.entryHash);
    expect(second.entryHash).not.toBe(first.entryHash);
  });

  it('v2 entry hash covers actor kind', async () => {
    const hashFor = async (actor: Parameters<PostgresOpsAuditLedger['append']>[0]['actor']) => {
      const { ledger } = statefulLedger();
      return (await ledger.append({ ...base, actor })).entryHash;
    };
    const staff = await hashFor({ kind: 'platform_staff', authUid: 'x', sessionRef: 'r'.repeat(64) });
    const user = await hashFor({ kind: 'ops_user', userId: 'x', sessionId: 'sess' });
    expect(staff).not.toBe(user);
  });

  it('v2 append stores format_version 2, actor_kind and actor_platform_uid', async () => {
    const { ledger, stored } = statefulLedger();
    await ledger.append({
      ...base,
      actor: { kind: 'platform_staff', authUid: 'uid_abc', sessionRef: 'r'.repeat(64) }
    });
    expect(stored[0]!.sql).toContain('format_version');
    expect(stored[0]!.sql).toContain('actor_kind');
    expect(stored[0]!.sql).toContain('actor_platform_uid');
    expect(stored[0]!.parameters).toEqual(expect.arrayContaining(['platform_staff', 'uid_abc', 2]));
  });

  it('null actor on the v2 path is a system entry (kind ops_user, no id)', async () => {
    const { ledger, stored } = statefulLedger();
    await ledger.append({ ...base, actor: null });
    expect(stored[0]!.parameters).toEqual(expect.arrayContaining(['ops_user', 2]));
  });
});
