import {
  createAuditEntryHash,
  createAuditEntryHashV2
} from '../../../../packages/security/src/audit/hashChain.js';
import type { OpsRuntimeDatabase } from '../runtime/createOpsApiRuntime.js';

export type VerifyAuditChainResult =
  | { ok: true; entries: number }
  | {
      ok: false;
      brokenAtId: string;
      reason: 'hash_mismatch' | 'prev_mismatch' | 'checkpoint_mismatch';
    };

type AuditEntryRow = {
  auditSequence: string;
  id: string;
  occurredAt: string | Date;
  actorUserId: string | null;
  action: string;
  subjectType: string;
  subjectId: string | null;
  requestId: string | null;
  ipHash: string | null;
  metadata: Record<string, unknown>;
  previousHash: string | null;
  entryHash: string;
  formatVersion?: number | string | null;
  actorKind?: string | null;
  actorPlatformUid?: string | null;
};

type CheckpointRow = { id: string; auditSequence: string; entryHash: string };

const PAGE_SIZE = 1000;

// Read-only: only SELECTs. occurred_at is rendered in the same ISO form the ledger hashed.
const ENTRIES_SQL = `SELECT audit_sequence::text AS "auditSequence", id::text AS id,
       to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt",
       actor_user_id::text AS "actorUserId", action, subject_type AS "subjectType",
       subject_id AS "subjectId", request_id AS "requestId", ip_hash AS "ipHash",
       metadata, previous_hash AS "previousHash", entry_hash AS "entryHash",
       format_version AS "formatVersion", actor_kind AS "actorKind",
       actor_platform_uid AS "actorPlatformUid"
FROM ops_audit_entries
WHERE audit_sequence > $1::bigint
ORDER BY audit_sequence ASC
LIMIT $2`;

const CHECKPOINTS_SQL = `SELECT id::text AS id, audit_sequence::text AS "auditSequence",
       entry_hash AS "entryHash"
FROM ops_audit_checkpoints
WHERE audit_sequence >= $1::bigint
ORDER BY audit_sequence ASC`;

const ENTRY_BY_ID_SQL = `SELECT audit_sequence::text AS "auditSequence"
FROM ops_audit_entries WHERE id = $1::uuid`;

function payloadOf(row: AuditEntryRow): Record<string, unknown> {
  return {
    id: row.id,
    occurredAt: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : row.occurredAt,
    actorUserId: row.actorUserId,
    action: row.action,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    requestId: row.requestId,
    ipHash: row.ipHash,
    metadata: row.metadata
  };
}

// v1 (format_version 1, or absent): hash over the payload only. v2: the hash also covers
// formatVersion and the actor (platform_staff => actor_platform_uid, ops_user => actor_user_id).
function expectedHashOf(row: AuditEntryRow): string {
  const payload = payloadOf(row);
  const version =
    row.formatVersion === undefined || row.formatVersion === null ? 1 : Number(row.formatVersion);
  if (version === 1) return createAuditEntryHash({ previousHash: row.previousHash, payload });
  if (version === 2) {
    if (row.actorKind !== 'ops_user' && row.actorKind !== 'platform_staff') {
      throw new Error('Audit actor kind is invalid');
    }
    return createAuditEntryHashV2({
      previousHash: row.previousHash,
      payload,
      actor: {
        kind: row.actorKind,
        id: row.actorKind === 'platform_staff' ? (row.actorPlatformUid ?? null) : row.actorUserId
      }
    });
  }
  throw new Error('Audit format version is unsupported');
}

/**
 * Verifies the ops_audit_entries hash chain and ops_audit_checkpoints (read-only).
 * With `fromId`, verification starts at that entry: its stored previous_hash is trusted
 * as the anchor (earlier history is not re-verified); a checkpoint is only checked when its
 * sequence is at or after the start. Checkpoint signatures are not verified here (no key access).
 */
export async function verifyAuditChain(input: {
  database: OpsRuntimeDatabase;
  fromId?: string;
}): Promise<VerifyAuditChainResult> {
  const { database } = input;
  let afterSequence = '0';
  let startSequence = '1';
  if (input.fromId !== undefined) {
    const start = await database.query<{ auditSequence: string }>(ENTRY_BY_ID_SQL, [input.fromId]);
    const found = start.rows[0];
    if (!found) throw new Error('AUDIT_FROM_ID_NOT_FOUND');
    startSequence = found.auditSequence;
    afterSequence = (BigInt(found.auditSequence) - 1n).toString();
  }

  const hashBySequence = new Map<string, string>();
  let previousHash: string | null | undefined;
  let entries = 0;
  for (;;) {
    const page = await database.query<AuditEntryRow>(ENTRIES_SQL, [afterSequence, PAGE_SIZE]);
    if (page.rows.length === 0) break;
    for (const row of page.rows) {
      // previousHash === undefined: first entry of a partial (fromId) walk; anchor on its own link.
      if (previousHash !== undefined && row.previousHash !== previousHash) {
        return { ok: false, brokenAtId: row.id, reason: 'prev_mismatch' };
      }
      let expected: string;
      try {
        expected = expectedHashOf(row);
      } catch {
        return { ok: false, brokenAtId: row.id, reason: 'hash_mismatch' };
      }
      if (expected !== row.entryHash) {
        return { ok: false, brokenAtId: row.id, reason: 'hash_mismatch' };
      }
      hashBySequence.set(row.auditSequence, row.entryHash);
      previousHash = row.entryHash;
      entries += 1;
      afterSequence = row.auditSequence;
    }
    if (page.rows.length < PAGE_SIZE) break;
  }

  const checkpoints = await database.query<CheckpointRow>(CHECKPOINTS_SQL, [startSequence]);
  for (const checkpoint of checkpoints.rows) {
    if (hashBySequence.get(checkpoint.auditSequence) !== checkpoint.entryHash) {
      return { ok: false, brokenAtId: checkpoint.id, reason: 'checkpoint_mismatch' };
    }
  }
  return { ok: true, entries };
}
