// OM-27a: shared admission gate for the issue-store schema switch.
// Writers run inside a transaction that holds the shared advisory lock until commit; the switch takes
// the same key exclusively, so closing the gate waits for every in-flight admission. The key is
// derived on the server (ops_admission_lock_key()) so every role and daemon agrees on it.

// Structurally identical to apps/api TransactionalQueryDatabase (packages/db cannot import apps/api).
export type OpsTransaction = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};
export type OpsRuntimeDatabase = {
  query: OpsTransaction['query'];
  transaction: <T>(operation: (transaction: OpsTransaction) => Promise<T>) => Promise<T>;
};

export type OpsSchemaVersion = 1 | 2;
export type OpsGeneration = {
  admission: 'open' | 'closed';
  schemaVersion: OpsSchemaVersion;
  epoch: bigint;
};

export type OpsAdmissionErrorCode = 'OPS_ADMISSION_CLOSED' | 'OPS_SCHEMA_GENERATION_MISMATCH';

export class OpsAdmissionError extends Error {
  readonly code: OpsAdmissionErrorCode;
  constructor(code: OpsAdmissionErrorCode) {
    super(code);
    this.name = 'OpsAdmissionError';
    this.code = code;
  }
}

export async function readOpsGeneration(tx: OpsTransaction): Promise<OpsGeneration> {
  const { rows } = await tx.query<{ admission: string; schema_version: number; epoch: string }>(
    'SELECT admission, schema_version, epoch::text AS epoch FROM ops_schema_generation WHERE singleton'
  );
  const row = rows[0];
  if (
    !row ||
    (row.admission !== 'open' && row.admission !== 'closed') ||
    (Number(row.schema_version) !== 1 && Number(row.schema_version) !== 2)
  ) {
    throw new Error('OPS_SCHEMA_GENERATION_UNREADABLE');
  }
  return {
    admission: row.admission,
    schemaVersion: Number(row.schema_version) as OpsSchemaVersion,
    epoch: BigInt(row.epoch)
  };
}

export async function withOpsAdmission<T>(input: {
  database: OpsRuntimeDatabase;
  schemaVersion: OpsSchemaVersion;
  epoch: bigint;
  work: (transaction: OpsTransaction) => Promise<T>;
}): Promise<T> {
  return withOpsGeneration({ ...input, allowClosed: false });
}

/** Read the active generation under the shared fence for writers that route by current schema. */
export async function withCurrentOpsAdmission<T>(input: {
  database: OpsRuntimeDatabase;
  work: (transaction: OpsTransaction, generation: OpsGeneration) => Promise<T>;
}): Promise<T> {
  return input.database.transaction(async (transaction) => {
    // Held until this transaction commits or rolls back.
    await transaction.query('SELECT pg_advisory_xact_lock_shared(ops_admission_lock_key())');
    const generation = await readOpsGeneration(transaction);
    if (generation.admission !== 'open') {
      throw new OpsAdmissionError('OPS_ADMISSION_CLOSED');
    }
    return input.work(transaction, generation);
  });
}

/** Hold the shared fence while enforcing a worker's startup generation. Claim completion may
 * finish while admission is closed, but never after the schema epoch changes. */
export async function withOpsGeneration<T>(input: {
  database: OpsRuntimeDatabase;
  schemaVersion: OpsSchemaVersion;
  epoch: bigint;
  allowClosed?: boolean;
  work: (transaction: OpsTransaction, generation: OpsGeneration) => Promise<T>;
}): Promise<T> {
  return input.database.transaction(async (transaction) => {
    await transaction.query('SELECT pg_advisory_xact_lock_shared(ops_admission_lock_key())');
    const generation = await readOpsGeneration(transaction);
    if (generation.schemaVersion !== input.schemaVersion || generation.epoch !== input.epoch) {
      throw new OpsAdmissionError('OPS_SCHEMA_GENERATION_MISMATCH');
    }
    if (generation.admission !== 'open' && !input.allowClosed) {
      throw new OpsAdmissionError('OPS_ADMISSION_CLOSED');
    }
    return input.work(transaction, generation);
  });
}
