import { describe, expect, it } from 'vitest';

import { createAuditEntryHash, createAuditEntryHashV2 } from '../../../../packages/security/src/audit/hashChain.js';
import type { OpsRuntimeDatabase } from '../runtime/createOpsApiRuntime.js';
import { verifyAuditChain } from './verifyAuditChain.js';

type EntryRow = {
  auditSequence: string;
  id: string;
  occurredAt: string;
  actorUserId: string | null;
  action: string;
  subjectType: string;
  subjectId: string | null;
  requestId: string | null;
  ipHash: string | null;
  metadata: Record<string, unknown>;
  previousHash: string | null;
  entryHash: string;
  formatVersion?: number;
  actorKind?: 'ops_user' | 'platform_staff';
  actorPlatformUid?: string | null;
};
type CheckpointRow = { id: string; auditSequence: string; entryHash: string };

function buildChain(count: number): EntryRow[] {
  const rows: EntryRow[] = [];
  let previousHash: string | null = null;
  for (let index = 1; index <= count; index += 1) {
    const base = {
      id: `00000000-0000-4000-8000-00000000000${index}`,
      occurredAt: `2026-12-0${index}T10:00:00.000Z`,
      actorUserId: null,
      action: 'sql.previewed',
      subjectType: 'sql_execution',
      subjectId: `SQL_${index}`,
      requestId: null,
      ipHash: null,
      metadata: { n: index }
    };
    const entryHash = createAuditEntryHash({ previousHash, payload: base });
    rows.push({ auditSequence: String(index), ...base, previousHash, entryHash });
    previousHash = entryHash;
  }
  return rows;
}

// v1, v2 platform_staff, v2 ops_user, v2 system (actor null), v1 again, as the ledger writes them.
function buildMixedChain(): EntryRow[] {
  const rows: EntryRow[] = [];
  let previousHash: string | null = null;
  const plan: Array<{
    version: 1 | 2;
    kind: 'ops_user' | 'platform_staff';
    userId: string | null;
    platformUid: string | null;
  }> = [
    { version: 1, kind: 'ops_user', userId: '11111111-1111-4111-8111-111111111111', platformUid: null },
    { version: 2, kind: 'platform_staff', userId: null, platformUid: 'uid_staff_1' },
    { version: 2, kind: 'ops_user', userId: '22222222-2222-4222-8222-222222222222', platformUid: null },
    { version: 2, kind: 'ops_user', userId: null, platformUid: null },
    { version: 1, kind: 'ops_user', userId: null, platformUid: null }
  ];
  plan.forEach((step, offset) => {
    const index = offset + 1;
    const base = {
      id: `00000000-0000-4000-8000-00000000010${index}`,
      occurredAt: `2026-12-0${index}T10:00:00.000Z`,
      actorUserId: step.userId,
      action: 'sql.previewed',
      subjectType: 'sql_execution',
      subjectId: `SQL_${index}`,
      requestId: null,
      ipHash: null,
      metadata: { n: index }
    };
    const entryHash: string =
      step.version === 1
        ? createAuditEntryHash({ previousHash, payload: base })
        : createAuditEntryHashV2({
            previousHash,
            payload: base,
            actor: { kind: step.kind, id: step.kind === 'platform_staff' ? step.platformUid : step.userId }
          });
    rows.push({
      auditSequence: String(index),
      ...base,
      previousHash,
      entryHash,
      formatVersion: step.version,
      actorKind: step.kind,
      actorPlatformUid: step.platformUid
    });
    previousHash = entryHash;
  });
  return rows;
}

function fakeDatabase(entries: EntryRow[], checkpoints: CheckpointRow[] = []): OpsRuntimeDatabase {
  const query = async <T>(sql: string, parameters: readonly unknown[] = []) => {
    if (sql.includes('FROM ops_audit_checkpoints')) {
      return { rows: checkpoints as T[] };
    }
    if (sql.includes('FROM ops_audit_entries')) {
      const after = BigInt(String(parameters[0] ?? '0'));
      const limit = Number(parameters[1] ?? 1000);
      const rows = entries.filter((row) => BigInt(row.auditSequence) > after).slice(0, limit);
      return { rows: rows as T[] };
    }
    throw new Error(`unexpected sql: ${sql}`);
  };
  return { query, transaction: async (operation) => operation({ query }) };
}

describe('verifyAuditChain', () => {
  it('valid 3-entry chain ok', async () => {
    const entries = buildChain(3);
    const checkpoints = [{ id: 'cp-1', auditSequence: '3', entryHash: entries[2]!.entryHash }];
    await expect(verifyAuditChain({ database: fakeDatabase(entries, checkpoints) })).resolves.toEqual({
      ok: true,
      entries: 3
    });
  });

  it('edited entry reports brokenAtId', async () => {
    const entries = buildChain(3);
    entries[1] = { ...entries[1]!, metadata: { n: 999 } };
    await expect(verifyAuditChain({ database: fakeDatabase(entries) })).resolves.toEqual({
      ok: false,
      brokenAtId: entries[1]!.id,
      reason: 'hash_mismatch'
    });
  });

  it('checkpoint mismatch reported', async () => {
    const entries = buildChain(3);
    const checkpoints = [{ id: 'cp-bad', auditSequence: '2', entryHash: 'f'.repeat(64) }];
    await expect(verifyAuditChain({ database: fakeDatabase(entries, checkpoints) })).resolves.toEqual({
      ok: false,
      brokenAtId: 'cp-bad',
      reason: 'checkpoint_mismatch'
    });
  });

  it('mixed v1/v2 chain ok', async () => {
    const entries = buildMixedChain();
    const checkpoints = [{ id: 'cp-1', auditSequence: '5', entryHash: entries[4]!.entryHash }];
    await expect(verifyAuditChain({ database: fakeDatabase(entries, checkpoints) })).resolves.toEqual({
      ok: true,
      entries: 5
    });
  });

  it('edited v2 entry reports brokenAtId', async () => {
    const entries = buildMixedChain();
    entries[1] = { ...entries[1]!, metadata: { n: 999 } };
    await expect(verifyAuditChain({ database: fakeDatabase(entries) })).resolves.toEqual({
      ok: false,
      brokenAtId: entries[1]!.id,
      reason: 'hash_mismatch'
    });
  });

  it('v2 entry whose actor was swapped reports hash_mismatch (actor is covered by the hash)', async () => {
    const entries = buildMixedChain();
    entries[1] = { ...entries[1]!, actorPlatformUid: 'uid_other' };
    await expect(verifyAuditChain({ database: fakeDatabase(entries) })).resolves.toEqual({
      ok: false,
      brokenAtId: entries[1]!.id,
      reason: 'hash_mismatch'
    });
  });

  it('v2 entry relabelled as v1 reports hash_mismatch', async () => {
    const entries = buildMixedChain();
    entries[2] = { ...entries[2]!, formatVersion: 1 };
    await expect(verifyAuditChain({ database: fakeDatabase(entries) })).resolves.toEqual({
      ok: false,
      brokenAtId: entries[2]!.id,
      reason: 'hash_mismatch'
    });
  });

  it('unknown format version reports hash_mismatch', async () => {
    const entries = buildMixedChain();
    entries[3] = { ...entries[3]!, formatVersion: 3 };
    await expect(verifyAuditChain({ database: fakeDatabase(entries) })).resolves.toEqual({
      ok: false,
      brokenAtId: entries[3]!.id,
      reason: 'hash_mismatch'
    });
  });
});
