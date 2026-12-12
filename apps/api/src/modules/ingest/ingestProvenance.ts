import { captureOpsException } from '../../telemetry/runtimeTelemetry.js';
import type {
  OpsRuntimeDatabase,
  OpsTransaction
} from '../../../../../packages/db/src/opsSchemaAdmission.js';

export type IngestProvenanceRoute =
  | 'ingest_browser'
  | 'ingest_server'
  | 'ingest_server_batch'
  | 'releases';
export type IngestIngress = 'man' | 'vps' | 'loopback' | 'unknown';
export type IngestProvenanceOutcome =
  | 'accepted'
  | 'duplicate'
  | 'rejected_4xx'
  | 'failed_5xx';

export type IngestProvenanceIdentity = {
  route: IngestProvenanceRoute;
  ingress: IngestIngress;
  producer: string;
};

export type IngestProvenanceDependencies = {
  database: OpsRuntimeDatabase;
  now?: () => Date;
  onWriteFailure?: (error: unknown, code: 'INGEST_PROVENANCE_WRITE_FAILED') => void;
};

export type IngestIngressResolver = (input: {
  peerAddress: string | null | undefined;
  forwardedIngress: string | null | undefined;
}) => IngestIngress;

type ProvenanceDatabase = OpsTransaction | OpsRuntimeDatabase;

export class IngestProvenanceWriteError extends Error {
  constructor(cause: unknown) {
    super('INGEST_PROVENANCE_WRITE_FAILED', { cause });
    this.name = 'IngestProvenanceWriteError';
  }
}

function minuteBucket(at: Date): Date {
  const timestamp = at.getTime();
  if (!Number.isFinite(timestamp)) throw new Error('INGEST_PROVENANCE_TIME_INVALID');
  return new Date(Math.floor(timestamp / 60_000) * 60_000);
}

export async function recordIngestProvenance(
  database: ProvenanceDatabase,
  input: IngestProvenanceIdentity & {
    outcome: IngestProvenanceOutcome;
    at: Date;
    n?: number;
  }
): Promise<void> {
  const count = input.n ?? 1;
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('INGEST_PROVENANCE_COUNT_INVALID');
  try {
    await database.query(
      `INSERT INTO ingest_provenance_minute (bucket, route, ingress, producer, outcome, count)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (bucket, route, ingress, producer, outcome)
       DO UPDATE SET count = ingest_provenance_minute.count + EXCLUDED.count`,
      [minuteBucket(input.at), input.route, input.ingress, input.producer, input.outcome, count]
    );
  } catch (error) {
    throw new IngestProvenanceWriteError(error);
  }
}

function statusClass(httpStatus: number): '2xx' | '4xx' | '5xx' {
  if (Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus < 300) return '2xx';
  if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus < 500) return '4xx';
  if (Number.isInteger(httpStatus) && httpStatus >= 500 && httpStatus < 600) return '5xx';
  throw new Error('INGEST_HTTP_STATUS_UNSUPPORTED');
}

export async function recordIngestRequest(
  database: OpsRuntimeDatabase,
  input: Pick<IngestProvenanceIdentity, 'route' | 'ingress'> & {
    httpStatus: number;
    at: Date;
  }
): Promise<void> {
  try {
    await database.query(
      `INSERT INTO ingest_request_minute (bucket, route, ingress, http_status_class, count)
       VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (bucket, route, ingress, http_status_class)
       DO UPDATE SET count = ingest_request_minute.count + EXCLUDED.count`,
      [minuteBucket(input.at), input.route, input.ingress, statusClass(input.httpStatus)]
    );
  } catch (error) {
    throw new IngestProvenanceWriteError(error);
  }
}

export const resolveIngestIngress: IngestIngressResolver = ({ peerAddress, forwardedIngress }) => {
  const peerIsLoopback =
    peerAddress === '127.0.0.1' || peerAddress === '::ffff:127.0.0.1' || peerAddress === '::1';
  if (!peerIsLoopback) return 'unknown';
  if (forwardedIngress === undefined || forwardedIngress === null || forwardedIngress === '') {
    return 'loopback';
  }
  const normalized = forwardedIngress.trim().toLowerCase();
  return normalized === 'man' || normalized === 'vps' ? normalized : 'unknown';
};

function safeProducerSegment(value: string): string {
  const segment = value.trim().toLowerCase().replace(/[^a-z0-9._-]/gu, '_').slice(0, 128);
  return segment || 'unknown';
}

export function serverIngestProducer(clientId: string, service: string): string {
  return `client:${safeProducerSegment(clientId)}/${safeProducerSegment(service)}`;
}

export function browserIngestProducer(projectKey: string, origin: string, service: string): string {
  return `browser:${safeProducerSegment(projectKey)}|${origin}/${safeProducerSegment(service)}`;
}

export function releaseIngestProducer(serviceName: string): string {
  return `release:${safeProducerSegment(serviceName)}`;
}

export function logIngestProvenanceWriteFailure(error: unknown): void {
  try {
    captureOpsException(error, {
      code: 'INGEST_PROVENANCE_WRITE_FAILED',
      source: 'database',
      status: 500
    });
  } catch {
    // Provenance and its diagnostic must never replace the original ingest response.
  }
}

export async function recordIngestProvenanceBestEffort(
  database: OpsRuntimeDatabase,
  input: IngestProvenanceIdentity & {
    outcome: IngestProvenanceOutcome;
    at: Date;
    n?: number;
  },
  onWriteFailure?: IngestProvenanceDependencies['onWriteFailure']
): Promise<void> {
  try {
    await recordIngestProvenance(database, input);
  } catch (error) {
    if (onWriteFailure) onWriteFailure(error, 'INGEST_PROVENANCE_WRITE_FAILED');
    else logIngestProvenanceWriteFailure(error);
  }
}

export async function recordIngestRequestBestEffort(
  database: OpsRuntimeDatabase,
  input: Pick<IngestProvenanceIdentity, 'route' | 'ingress'> & {
    httpStatus: number;
    at: Date;
  },
  onWriteFailure?: IngestProvenanceDependencies['onWriteFailure']
): Promise<void> {
  try {
    await recordIngestRequest(database, input);
  } catch (error) {
    if (onWriteFailure) onWriteFailure(error, 'INGEST_PROVENANCE_WRITE_FAILED');
    else logIngestProvenanceWriteFailure(error);
  }
}
