import type {
  OpsGeneration,
  OpsRuntimeDatabase,
  OpsSchemaVersion
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import {
  OpsAdmissionError,
  readOpsGeneration
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import type { ErrorWatermark, ParityResult } from './errorCutoverParity.js';

export type ErrorParity = ParityResult;

export type ErrorClaimToken = {
  envelopeId: string;
  envelopeTimestamp: Date;
  workerId: string;
  claimedAt: Date;
  schemaVersion: OpsSchemaVersion;
  epoch: bigint;
};

export class ErrorSchemaCutoverError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'ErrorSchemaCutoverError';
    this.code = code;
  }
}

function assertExpectedEpoch(generation: OpsGeneration, expectedEpoch: bigint): void {
  if (generation.epoch !== expectedEpoch) {
    throw new OpsAdmissionError('OPS_SCHEMA_GENERATION_MISMATCH');
  }
}

function isValidWatermark(watermark: ErrorWatermark, expectedEpoch: bigint): boolean {
  const isIsoUtc = (value: unknown) =>
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(value) &&
    Number.isFinite(Date.parse(value));
  return (
    watermark.epoch === expectedEpoch.toString() &&
    isIsoUtc(watermark.envelopesThrough) &&
    isIsoUtc(watermark.occurrencesThrough) &&
    isIsoUtc(watermark.capturedAt)
  );
}

function isZeroParity(parity: ErrorParity): boolean {
  return (
    parity.ok === true &&
    parity.missing === 0 &&
    parity.unexpected === 0 &&
    parity.stateMismatch === 0 &&
    parity.hashMismatch === 0
  );
}

export async function closeErrorAdmission(input: {
  database: OpsRuntimeDatabase;
  expectedEpoch: bigint;
}): Promise<void> {
  await input.database.transaction(async (transaction) => {
    // Exclusive lock drains admitted writers and keeps later shared-lock readers behind this close.
    await transaction.query('SELECT pg_advisory_xact_lock(ops_admission_lock_key())');
    const generation = await readOpsGeneration(transaction);
    assertExpectedEpoch(generation, input.expectedEpoch);
    if (generation.admission === 'closed') return;
    const updated = await transaction.query<{ singleton: boolean }>(
      `UPDATE ops_schema_generation
          SET admission = 'closed', changed_at = now()
        WHERE singleton = true AND epoch = $1
        RETURNING singleton`,
      [input.expectedEpoch.toString()]
    );
    if (updated.rows.length !== 1) {
      throw new OpsAdmissionError('OPS_SCHEMA_GENERATION_MISMATCH');
    }
  });
}

export async function activateErrorSchema(input: {
  database: OpsRuntimeDatabase;
  expectedEpoch: bigint;
  nextVersion: OpsSchemaVersion;
  parity: ErrorParity;
  watermark: ErrorWatermark;
}): Promise<{ epoch: bigint }> {
  if (!isZeroParity(input.parity)) throw new ErrorSchemaCutoverError('OPS_CUTOVER_PARITY_FAILED');
  if (!isValidWatermark(input.watermark, input.expectedEpoch)) {
    throw new ErrorSchemaCutoverError('OPS_CUTOVER_WATERMARK_INVALID');
  }
  if (input.expectedEpoch < 1n || input.expectedEpoch >= 9_223_372_036_854_775_807n) {
    throw new ErrorSchemaCutoverError('OPS_CUTOVER_EPOCH_EXHAUSTED');
  }

  return input.database.transaction(async (transaction) => {
    await transaction.query('SELECT pg_advisory_xact_lock(ops_admission_lock_key())');
    const generation = await readOpsGeneration(transaction);
    assertExpectedEpoch(generation, input.expectedEpoch);
    if (generation.admission !== 'closed') {
      throw new ErrorSchemaCutoverError('OPS_CUTOVER_ADMISSION_NOT_CLOSED');
    }
    const claims = await transaction.query<{ claimed: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM ingest_processing WHERE state = 'claimed'
         UNION ALL
         SELECT 1 FROM ingest_processing_v2 WHERE state = 'claimed'
       ) AS claimed`
    );
    if (claims.rows[0]?.claimed)
      throw new ErrorSchemaCutoverError('OPS_CUTOVER_CLAIMS_NOT_DRAINED');

    const updated = await transaction.query<{ epoch: string }>(
      `UPDATE ops_schema_generation
          SET schema_version = $1,
              epoch = epoch + 1,
              admission = 'open',
              changed_at = now()
        WHERE singleton = true AND epoch = $2 AND admission = 'closed'
        RETURNING epoch::text AS epoch`,
      [input.nextVersion, input.expectedEpoch.toString()]
    );
    if (updated.rows.length !== 1 || !updated.rows[0]?.epoch) {
      throw new OpsAdmissionError('OPS_SCHEMA_GENERATION_MISMATCH');
    }
    return { epoch: BigInt(updated.rows[0].epoch) };
  });
}
