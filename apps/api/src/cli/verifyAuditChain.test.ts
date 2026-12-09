import { describe, expect, it } from 'vitest';

import { createAuditEntryHash } from '../../../../packages/security/src/audit/hashChain.js';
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
});
