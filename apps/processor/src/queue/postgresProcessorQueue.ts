import { randomUUID } from 'node:crypto';

import type { TelemetryEnvelopeV1 } from '../../../../packages/contracts/src/telemetry.js';
import {
  OpsAdmissionError,
  withOpsAdmission,
  withOpsGeneration,
  type OpsGeneration,
  type OpsRuntimeDatabase,
  type OpsTransaction
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import type { ErrorClaimToken } from '../jobs/errorSchemaCutover.js';

type ClaimedRow = {
  envelopeId: string;
  envelopeTimestamp: Date;
  receivedAt: Date;
  ingestClientId: string;
  attemptCount: number | string;
  claimedAt: Date;
  payload: unknown;
};

type SignedIdentity = {
  userRef: string;
  role: string;
  displayLabel: string;
  sessionHash: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unpackPayload(
  payload: unknown
): { envelope: TelemetryEnvelopeV1; identity?: SignedIdentity } | null {
  if (!isRecord(payload) || !isRecord(payload.envelope)) return null;
  const envelope = payload.envelope;
  if (
    envelope.schemaVersion !== 1 ||
    typeof envelope.eventId !== 'string' ||
    typeof envelope.idempotencyKey !== 'string' ||
    !isRecord(envelope.error) ||
    !isRecord(envelope.context)
  ) {
    return null;
  }
  const identity = isRecord(payload.identity)
    ? {
        userRef: String(payload.identity.userRef ?? ''),
        role: String(payload.identity.role ?? ''),
        displayLabel: String(payload.identity.displayLabel ?? ''),
        sessionHash: String(payload.identity.sessionHash ?? '')
      }
    : undefined;
  return {
    envelope: envelope as unknown as TelemetryEnvelopeV1,
    ...(identity &&
    identity.userRef &&
    identity.role &&
    identity.displayLabel &&
    identity.sessionHash
      ? { identity }
      : {})
  };
}

function tables(version: OpsGeneration['schemaVersion']) {
  return version === 1
    ? {
        envelopes: 'ingest_envelopes',
        processing: 'ingest_processing',
        envelopeTimestamp: 'received_at',
        processingTimestamp: 'envelope_received_at'
      }
    : {
        envelopes: 'ingest_envelopes_v2',
        processing: 'ingest_processing_v2',
        envelopeTimestamp: 'first_indexed_at',
        processingTimestamp: 'envelope_first_indexed_at'
      };
}

function staleClaimError(): Error & { code: string } {
  const error = new Error('OPS_PROCESSOR_CLAIM_STALE') as Error & { code: string };
  error.code = 'OPS_PROCESSOR_CLAIM_STALE';
  return error;
}

export class PostgresProcessorQueue {
  private readonly maxAttempts: number;

  constructor(
    private readonly database: OpsRuntimeDatabase,
    private readonly generation: OpsGeneration,
    options: { maxAttempts?: number } = {}
  ) {
    this.maxAttempts = options.maxAttempts ?? 10;
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1 || this.maxAttempts > 100) {
      throw new Error('Processor max attempts must be between 1 and 100');
    }
  }

  async claimNext(
    workerId: string,
    now: Date
  ): Promise<{
    envelopeId: string;
    receivedAt: Date;
    ingestClientId: string;
    attemptCount: number;
    envelope: TelemetryEnvelopeV1;
    identity?: SignedIdentity;
    claimToken: ErrorClaimToken;
  } | null> {
    const schema = tables(this.generation.schemaVersion);
    const { rows } = await withOpsAdmission({
      database: this.database,
      schemaVersion: this.generation.schemaVersion,
      epoch: this.generation.epoch,
      work: (transaction) =>
        transaction.query<ClaimedRow>(
          `
            WITH next_envelope AS (
              SELECT
                processing.envelope_id,
                processing.${schema.processingTimestamp} AS envelope_timestamp,
                envelope.received_at,
                envelope.ingest_client_id,
                processing.attempt_count,
                envelope.payload
              FROM ${schema.processing} AS processing
              JOIN ${schema.envelopes} AS envelope
                ON envelope.id = processing.envelope_id
               AND envelope.${schema.envelopeTimestamp} = processing.${schema.processingTimestamp}
              WHERE processing.state IN ('pending', 'retrying')
                AND (processing.next_attempt_at IS NULL OR processing.next_attempt_at <= $1)
              ORDER BY processing.received_at ASC
              FOR UPDATE OF processing SKIP LOCKED
              LIMIT 1
            )
            UPDATE ${schema.processing} AS processing
            SET state = 'claimed', claimed_at = $1, claimed_by = $2
            FROM next_envelope
            WHERE processing.envelope_id = next_envelope.envelope_id
              AND processing.${schema.processingTimestamp} = next_envelope.envelope_timestamp
            RETURNING
              next_envelope.envelope_id AS "envelopeId",
              next_envelope.envelope_timestamp AS "envelopeTimestamp",
              next_envelope.received_at AS "receivedAt",
              next_envelope.ingest_client_id AS "ingestClientId",
              next_envelope.attempt_count AS "attemptCount",
              processing.claimed_at AS "claimedAt",
              next_envelope.payload
          `,
          [now, workerId]
        )
    });
    const row = rows[0];
    if (!row) return null;
    const claimToken: ErrorClaimToken = {
      envelopeId: row.envelopeId,
      envelopeTimestamp: new Date(row.envelopeTimestamp),
      workerId,
      claimedAt: new Date(row.claimedAt),
      schemaVersion: this.generation.schemaVersion,
      epoch: this.generation.epoch
    };
    const unpacked = unpackPayload(row.payload);
    if (!unpacked) {
      const attemptCount = Number(row.attemptCount) + 1;
      if (attemptCount >= this.maxAttempts) {
        await this.deadLetterPayload({
          claimToken,
          payload: { malformedPayload: true },
          attemptCount,
          now,
          failureCode: 'INGEST_PAYLOAD_INVALID'
        });
      } else {
        await this.markRetry(claimToken, now);
      }
      return null;
    }
    return {
      envelopeId: row.envelopeId,
      receivedAt: new Date(row.receivedAt),
      ingestClientId: row.ingestClientId,
      attemptCount: Number(row.attemptCount),
      envelope: unpacked.envelope,
      ...(unpacked.identity ? { identity: unpacked.identity } : {}),
      claimToken
    };
  }

  async markRetry(claimToken: ErrorClaimToken, now: Date): Promise<void> {
    await this.withClaimCompletion(claimToken, async (transaction, schema) => {
      const transitioned = await transaction.query<{ envelopeId: string }>(
        `
          UPDATE ${schema.processing}
          SET state = CASE WHEN attempt_count + 1 >= $5 THEN 'dead_lettered' ELSE 'retrying' END,
              attempt_count = attempt_count + 1,
              next_attempt_at = CASE WHEN attempt_count + 1 >= $5 THEN NULL ELSE $4::timestamptz + INTERVAL '1 minute' END,
              claimed_at = NULL,
              claimed_by = NULL,
              completed_at = CASE WHEN attempt_count + 1 >= $5 THEN $4::timestamptz ELSE NULL END,
              last_error_code = CASE WHEN attempt_count + 1 >= $5 THEN 'PROCESSING_RETRY_LIMIT' ELSE 'PROCESSING_FAILED' END
          WHERE envelope_id = $1 AND ${schema.processingTimestamp} = $2
            AND claimed_by = $3 AND claimed_at = $6 AND state = 'claimed'
          RETURNING envelope_id AS "envelopeId"
        `,
        [
          claimToken.envelopeId,
          claimToken.envelopeTimestamp,
          claimToken.workerId,
          now,
          this.maxAttempts,
          claimToken.claimedAt
        ]
      );
      if (!transitioned.rows[0]) throw staleClaimError();
    });
  }

  async releaseExpiredClaims(now: Date): Promise<void> {
    const schema = tables(this.generation.schemaVersion);
    await withOpsAdmission({
      database: this.database,
      schemaVersion: this.generation.schemaVersion,
      epoch: this.generation.epoch,
      work: (transaction) =>
        transaction.query(
          `
            UPDATE ${schema.processing}
            SET state = 'retrying',
                next_attempt_at = $1,
                claimed_at = NULL,
                claimed_by = NULL,
                last_error_code = 'CLAIM_TIMEOUT'
            WHERE state = 'claimed' AND claimed_at < $1::timestamptz - INTERVAL '5 minutes'
          `,
          [now]
        )
    });
  }

  async deadLetter(input: {
    claimToken: ErrorClaimToken;
    envelope: TelemetryEnvelopeV1;
    attemptCount: number;
    now: Date;
    failureCode: 'PROCESSING_FAILED';
  }): Promise<void> {
    await this.deadLetterPayload({
      claimToken: input.claimToken,
      payload: { envelope: input.envelope },
      attemptCount: input.attemptCount,
      now: input.now,
      failureCode: input.failureCode
    });
  }

  private async withClaimCompletion<T>(
    claimToken: ErrorClaimToken,
    work: (transaction: OpsTransaction, schema: ReturnType<typeof tables>) => Promise<T>
  ): Promise<T> {
    if (
      claimToken.schemaVersion !== this.generation.schemaVersion ||
      claimToken.epoch !== this.generation.epoch
    ) {
      throw new OpsAdmissionError('OPS_SCHEMA_GENERATION_MISMATCH');
    }
    const schema = tables(claimToken.schemaVersion);
    return withOpsGeneration({
      database: this.database,
      schemaVersion: claimToken.schemaVersion,
      epoch: claimToken.epoch,
      allowClosed: true,
      work: async (transaction) => {
        const claim = await transaction.query(
          `SELECT 1 FROM ${schema.processing}
            WHERE envelope_id = $1 AND ${schema.processingTimestamp} = $2
              AND claimed_by = $3 AND claimed_at = $4 AND state = 'claimed'
            FOR UPDATE`,
          [
            claimToken.envelopeId,
            claimToken.envelopeTimestamp,
            claimToken.workerId,
            claimToken.claimedAt
          ]
        );
        if (claim.rows.length !== 1) throw staleClaimError();
        return work(transaction, schema);
      }
    });
  }

  private async deadLetterPayload(input: {
    claimToken: ErrorClaimToken;
    payload: object;
    attemptCount: number;
    now: Date;
    failureCode: 'PROCESSING_FAILED' | 'INGEST_PAYLOAD_INVALID';
  }): Promise<void> {
    await this.withClaimCompletion(input.claimToken, async (transaction, schema) => {
      const transitioned = await transaction.query<{ envelopeId: string }>(
        `
          UPDATE ${schema.processing}
          SET state = 'dead_lettered',
              attempt_count = GREATEST(attempt_count, $5),
              next_attempt_at = NULL,
              claimed_at = NULL,
              claimed_by = NULL,
              completed_at = $4::timestamptz,
              last_error_code = $3,
              last_error_detail = 'Processing retry limit reached'
          WHERE envelope_id = $1 AND ${schema.processingTimestamp} = $2
            AND claimed_by = $6 AND claimed_at = $7 AND state = 'claimed'
          RETURNING envelope_id AS "envelopeId"
        `,
        [
          input.claimToken.envelopeId,
          input.claimToken.envelopeTimestamp,
          input.failureCode,
          input.now,
          input.attemptCount,
          input.claimToken.workerId,
          input.claimToken.claimedAt
        ]
      );
      if (!transitioned.rows[0]) throw staleClaimError();
      await transaction.query(
        `
          INSERT INTO ingest_dead_letters (
            id, envelope_id, received_at, failure_code, failure_detail, payload, retry_count, metadata
          ) VALUES ($1, $2, $3, $4, 'Processing retry limit reached', $5::jsonb, $6, $7::jsonb)
        `,
        [
          randomUUID(),
          input.claimToken.envelopeId,
          input.now,
          input.failureCode,
          JSON.stringify(input.payload),
          input.attemptCount,
          JSON.stringify({ service: 'edutrack-ops-processor' })
        ]
      );
    });
  }
}
