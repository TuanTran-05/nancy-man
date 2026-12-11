import { createHash } from 'node:crypto';

import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';
import { createAuditEntryHashV2 } from '../../../../../packages/security/src/audit/hashChain.js';
import { sixMonthsUtcBefore } from './privilegedOperationService.js';

export type PrivilegedAuditBoundaryCheckpoint = {
  version: 1;
  checkpointId: string;
  chain: 'ops_privileged_audit';
  auditSequence: string;
  eventId: string;
  occurredAt: string;
  entryHash: string;
};

export type PrivilegedAuditRetentionPorts = {
  sign: (canonicalPayload: string) => Promise<{ keyId: string; signature: string }>;
  readLatestCheckpoint: () => Promise<{
    checkpoint: PrivilegedAuditBoundaryCheckpoint;
    keyId: string;
    signature: string;
  } | null>;
  verify: (input: { canonicalPayload: string; keyId: string; signature: string }) => Promise<boolean>;
  writeOutsideDatabase: (input: {
    checkpoint: PrivilegedAuditBoundaryCheckpoint;
    keyId: string;
    signature: string;
  }) => Promise<void>;
};

type BoundaryRow = {
  auditSequence: string;
  eventId: string;
  occurredAt: Date | string;
  entryHash: string;
};

type AnchorRow = BoundaryRow & {
  checkpointId: string;
  keyId: string;
  signature: string;
};

type ChainRow = {
  auditSequence: string;
  eventId: string;
  occurredAt: Date | string;
  entryHash: string;
  previousHash: string | null;
  actorKind: 'ops_user' | 'platform_staff';
  actorRef: string | null;
  actorSessionDigest: string | null;
  actorDisplay: string | null;
  operationId: string;
  phase: 'admitted' | 'succeeded' | 'failed' | 'unknown';
  action: 'totp_reset' | 'variables_reveal' | 'variables_apply' | 'database_pii' | 'sql_read_preview' | 'sql_write';
  safeTarget: string;
  subjectDigest: string;
  requestId: string;
  reasonCode: string | null;
  resultCode: string | null;
  payload: Record<string, unknown>;
};

const AUDIT_LOCK_ID = 3_700_037;

function checkpointIdFor(boundary: BoundaryRow): string {
  const digest = createHash('sha256')
    .update(
      `ops-privileged-checkpoint-v1\n${boundary.auditSequence}\n${boundary.eventId}\n${boundary.entryHash}`,
      'utf8'
    )
    .digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

async function findExpiredPrefixBoundary(
  database: Pick<TransactionalQueryDatabase, 'query'>,
  cutoff: Date
): Promise<BoundaryRow | null> {
  const { rows } = await database.query<BoundaryRow>(
    `SELECT audit_sequence AS "auditSequence", id AS "eventId", occurred_at AS "occurredAt",
            entry_hash AS "entryHash"
     FROM ops_privileged_audit_entries
     WHERE audit_sequence < COALESCE(
       (SELECT min(audit_sequence) FROM ops_privileged_audit_entries WHERE occurred_at >= $1),
       (SELECT COALESCE(max(audit_sequence), 0) + 1 FROM ops_privileged_audit_entries)
     )
       AND audit_sequence > COALESCE(
         (SELECT audit_sequence FROM ops_privileged_audit_anchor WHERE singleton = true), 0
       )
     ORDER BY audit_sequence DESC LIMIT 1`,
    [cutoff]
  );
  return rows[0] ?? null;
}

async function verifyAnchorAndPrefix(input: {
  database: Pick<TransactionalQueryDatabase, 'query'>;
  boundary: BoundaryRow;
  ports: PrivilegedAuditRetentionPorts;
}): Promise<void> {
  const anchorResult = await input.database.query<AnchorRow>(
    `SELECT audit_sequence AS "auditSequence", boundary_event_id AS "eventId",
            boundary_at AS "occurredAt", boundary_hash AS "entryHash",
            checkpoint_id AS "checkpointId", signer_key_id AS "keyId", signature
     FROM ops_privileged_audit_anchor WHERE singleton = true`
  );
  const anchor = anchorResult.rows[0] ?? null;
  const external = await input.ports.readLatestCheckpoint();
  let previousHash: string | null = null;
  let previousSequence = '0';
  if (anchor) {
    const anchorAt = new Date(anchor.occurredAt);
    if (
      !Number.isFinite(anchorAt.getTime()) ||
      !/^[a-f0-9]{64}$/u.test(anchor.entryHash) ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(anchor.keyId) ||
      !/^[A-Za-z0-9_+/=-]{16,2048}$/u.test(anchor.signature)
    ) {
      throw new Error('PRIVILEGED_AUDIT_ANCHOR_INVALID');
    }
    const checkpoint: PrivilegedAuditBoundaryCheckpoint = {
      version: 1,
      checkpointId: anchor.checkpointId,
      chain: 'ops_privileged_audit',
      auditSequence: String(anchor.auditSequence),
      eventId: anchor.eventId,
      occurredAt: anchorAt.toISOString(),
      entryHash: anchor.entryHash
    };
    if (
      !external ||
      JSON.stringify(external.checkpoint) !== JSON.stringify(checkpoint) ||
      external.keyId !== anchor.keyId ||
      external.signature !== anchor.signature
    ) {
      throw new Error('PRIVILEGED_AUDIT_ANCHOR_STALE');
    }
    const verified = await input.ports.verify({
      canonicalPayload: JSON.stringify(checkpoint),
      keyId: anchor.keyId,
      signature: anchor.signature
    });
    if (!verified) throw new Error('PRIVILEGED_AUDIT_ANCHOR_INVALID');
    const staleRows = await input.database.query(
      'SELECT 1 FROM ops_privileged_audit_entries WHERE audit_sequence <= $1 LIMIT 1',
      [anchor.auditSequence]
    );
    if (staleRows.rows.length) throw new Error('PRIVILEGED_AUDIT_ANCHOR_STALE');
    previousHash = anchor.entryHash;
    previousSequence = String(anchor.auditSequence);
  } else if (external) {
    throw new Error('PRIVILEGED_AUDIT_ANCHOR_STALE');
  }

  const chain = await input.database.query<ChainRow>(
    `SELECT audit_sequence AS "auditSequence", id AS "eventId", occurred_at AS "occurredAt",
            entry_hash AS "entryHash", previous_hash AS "previousHash", actor_kind AS "actorKind",
            actor_ref AS "actorRef", actor_session_digest AS "actorSessionDigest",
            actor_display AS "actorDisplay", operation_id AS "operationId", phase, action,
            safe_target AS "safeTarget", subject_digest AS "subjectDigest", request_id AS "requestId",
            reason_code AS "reasonCode", result_code AS "resultCode", payload
     FROM ops_privileged_audit_entries
     WHERE audit_sequence > $1 AND audit_sequence <= $2
     ORDER BY audit_sequence ASC`,
    [previousSequence, input.boundary.auditSequence]
  );
  let last: ChainRow | undefined;
  for (const row of chain.rows) {
    const occurredAt = new Date(row.occurredAt);
    const payload = row.payload;
    if (
      !Number.isFinite(occurredAt.getTime()) ||
      !/^[a-f0-9]{64}$/u.test(row.entryHash) ||
      row.previousHash !== previousHash ||
      payload.id !== row.eventId ||
      payload.operationId !== row.operationId ||
      payload.phase !== row.phase ||
      payload.occurredAt !== occurredAt.toISOString() ||
      payload.actorSessionDigest !== row.actorSessionDigest ||
      payload.actorDisplay !== row.actorDisplay ||
      payload.action !== row.action ||
      payload.safeTarget !== row.safeTarget ||
      payload.subjectDigest !== row.subjectDigest ||
      payload.requestId !== row.requestId ||
      payload.reasonCode !== row.reasonCode ||
      payload.resultCode !== row.resultCode
    ) {
      throw new Error('PRIVILEGED_AUDIT_CHAIN_BROKEN');
    }
    const expectedHash = createAuditEntryHashV2({
      previousHash,
      payload,
      actor: { kind: row.actorKind, id: row.actorRef }
    });
    if (expectedHash !== row.entryHash) throw new Error('PRIVILEGED_AUDIT_CHAIN_BROKEN');
    previousHash = row.entryHash;
    last = row;
  }
  if (
    !last ||
    String(last.auditSequence) !== String(input.boundary.auditSequence) ||
    last.eventId !== input.boundary.eventId ||
    last.entryHash !== input.boundary.entryHash
  ) {
    throw new Error('PRIVILEGED_AUDIT_CHAIN_BROKEN');
  }
}

/** Purges only a chain prefix after the signed boundary has been written outside PostgreSQL. */
export async function prunePrivilegedAudit(input: {
  database: TransactionalQueryDatabase;
  now: Date;
  ports: PrivilegedAuditRetentionPorts;
}): Promise<{ cutoff: string; prunedEntries: number; checkpointId: string | null }> {
  if (!Number.isFinite(input.now.getTime())) throw new Error('PRIVILEGED_TIME_INVALID');
  const cutoff = sixMonthsUtcBefore(input.now);
  return input.database.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_LOCK_ID]);
    const boundary = await findExpiredPrefixBoundary(tx, cutoff);
    if (!boundary) return { cutoff: cutoff.toISOString(), prunedEntries: 0, checkpointId: null };

    const occurredAt = new Date(boundary.occurredAt);
    if (!Number.isFinite(occurredAt.getTime()) || !/^[a-f0-9]{64}$/u.test(boundary.entryHash)) {
      throw new Error('PRIVILEGED_AUDIT_BOUNDARY_INVALID');
    }
    await verifyAnchorAndPrefix({ database: tx, boundary, ports: input.ports });
    const checkpoint: PrivilegedAuditBoundaryCheckpoint = {
      version: 1,
      checkpointId: checkpointIdFor(boundary),
      chain: 'ops_privileged_audit',
      auditSequence: String(boundary.auditSequence),
      eventId: boundary.eventId,
      occurredAt: occurredAt.toISOString(),
      entryHash: boundary.entryHash
    };
    const canonicalPayload = JSON.stringify(checkpoint);
    const signed = await input.ports.sign(canonicalPayload);
    if (
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(signed.keyId) ||
      !/^[A-Za-z0-9_+/=-]{16,2048}$/u.test(signed.signature)
    ) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_SIGNATURE_INVALID');
    }
    await input.ports.writeOutsideDatabase({ checkpoint, ...signed });

    const current = await tx.query<BoundaryRow>(
      `SELECT audit_sequence AS "auditSequence", id AS "eventId", occurred_at AS "occurredAt",
              entry_hash AS "entryHash"
       FROM ops_privileged_audit_entries
       WHERE audit_sequence = $1 AND id = $2 AND entry_hash = $3
       FOR UPDATE`,
      [boundary.auditSequence, boundary.eventId, boundary.entryHash]
    );
    if (!current.rows[0]) {
      const { rows } = await tx.query<{ auditSequence: string; boundaryHash: string }>(
        `SELECT audit_sequence AS "auditSequence", boundary_hash AS "boundaryHash"
         FROM ops_privileged_audit_anchor WHERE singleton = true FOR UPDATE`
      );
      if (rows[0]?.boundaryHash === boundary.entryHash) {
        return {
          cutoff: cutoff.toISOString(),
          prunedEntries: 0,
          checkpointId: checkpoint.checkpointId
        };
      }
      throw new Error('PRIVILEGED_AUDIT_BOUNDARY_CHANGED');
    }
    const count = await tx.query<{ total: number | string }>(
      'SELECT count(*) AS total FROM ops_privileged_audit_entries WHERE audit_sequence <= $1',
      [boundary.auditSequence]
    );
    await tx.query(
      `INSERT INTO ops_privileged_audit_anchor (
         singleton, checkpoint_id, audit_sequence, boundary_event_id, boundary_at,
         boundary_hash, signer_key_id, signature, stored_at
       ) VALUES (true, $1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (singleton) DO UPDATE SET
         checkpoint_id = EXCLUDED.checkpoint_id,
         audit_sequence = EXCLUDED.audit_sequence,
         boundary_event_id = EXCLUDED.boundary_event_id,
         boundary_at = EXCLUDED.boundary_at,
         boundary_hash = EXCLUDED.boundary_hash,
         signer_key_id = EXCLUDED.signer_key_id,
         signature = EXCLUDED.signature,
         stored_at = EXCLUDED.stored_at
       WHERE ops_privileged_audit_anchor.audit_sequence < EXCLUDED.audit_sequence`,
      [
        checkpoint.checkpointId,
        boundary.auditSequence,
        boundary.eventId,
        occurredAt,
        boundary.entryHash,
        signed.keyId,
        signed.signature,
        input.now
      ]
    );
    await tx.query(
      `UPDATE ops_privileged_operations
       SET actor_ref = NULL, actor_session_digest = NULL, actor_display = NULL,
           safe_target = NULL, subject_digest = NULL, request_id = NULL, reason_code = NULL
       WHERE admitted_at < $1`,
      [cutoff]
    );
    await tx.query('DELETE FROM ops_privileged_audit_entries WHERE audit_sequence <= $1', [
      boundary.auditSequence
    ]);
    return {
      cutoff: cutoff.toISOString(),
      prunedEntries: Number(count.rows[0]?.total ?? 0),
      checkpointId: checkpoint.checkpointId
    };
  });
}
