import { randomUUID } from 'node:crypto';

import {
  OpsAdmissionError,
  withOpsGeneration,
  type OpsGeneration,
  type OpsRuntimeDatabase
} from '../../../../packages/db/src/opsSchemaAdmission.js';
import type { ErrorClaimToken } from '../jobs/errorSchemaCutover.js';
import {
  normalizeIssueSource,
  normalizeTelemetrySource,
  type NormalizedEvent
} from '../normalize/normalizeEvent.js';
import { PostgresLogIssueLinks } from './postgresLogIssueLinks.js';
import type {
  IssueProcessorOperations,
  IssueProcessorRepository,
  LogIssueProcessorRepository
} from './processEnvelope.js';

type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

type IssueRow = {
  id: string;
  status: 'new' | 'acknowledged' | 'investigating' | 'resolved' | 'ignored' | 'regressed';
  occurrenceCount: number | string;
  affectedUserCount: number | string;
};

function mapIssue(row: IssueRow): {
  id: string;
  status: IssueRow['status'];
  occurrenceCount: number;
  affectedUserCount: number;
} {
  return {
    id: row.id,
    status: row.status,
    occurrenceCount: Number(row.occurrenceCount),
    affectedUserCount: Number(row.affectedUserCount)
  };
}

class PostgresIssueOperations implements IssueProcessorOperations {
  readonly logLinks: PostgresLogIssueLinks;

  constructor(
    private readonly database: QueryDatabase,
    protected readonly generation: OpsGeneration,
    private readonly claimToken?: ErrorClaimToken
  ) {
    this.logLinks = new PostgresLogIssueLinks(database);
  }

  async findIssue(fingerprint: string) {
    const { rows } = await this.database.query<IssueRow>(
      `
        SELECT
          id,
          status,
          occurrence_count AS "occurrenceCount",
          affected_user_count AS "affectedUserCount"
        FROM error_issues
        WHERE fingerprint = $1
        FOR UPDATE
      `,
      [fingerprint]
    );
    return rows[0] ? mapIssue(rows[0]) : null;
  }

  async createIssue(input: { fingerprint: string; event: NormalizedEvent }) {
    const id = randomUUID();
    const { rows } = await this.database.query<{ id: string }>(
      `
        INSERT INTO error_issues (
          id,
          fingerprint,
          title,
          error_code,
          exception_type,
          source,
          severity,
          status,
          first_seen_at,
          last_seen_at,
          occurrence_count,
          affected_user_count,
          metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'new', $8, $8, 0, 0, $9::jsonb)
        ON CONFLICT (fingerprint) DO NOTHING
        RETURNING id
      `,
      [
        id,
        input.fingerprint,
        input.event.safeMessage,
        input.event.errorCode,
        input.event.exceptionType,
        normalizeIssueSource(input.event.source),
        input.event.severity,
        input.event.occurredAt,
        JSON.stringify({ service: input.event.service, release: input.event.release })
      ]
    );
    if (!rows[0]) {
      const issue = await this.findIssue(input.fingerprint);
      if (!issue) throw new Error('Issue insert conflicted but no issue could be locked');
      return { issue, created: false };
    }
    await this.database.query(
      `
        INSERT INTO error_issue_activity (id, issue_id, activity_type, occurred_at, metadata)
        VALUES ($1, $2, 'created', $3, $4::jsonb)
      `,
      [randomUUID(), id, input.event.occurredAt, JSON.stringify({ fingerprint: input.fingerprint })]
    );
    return {
      issue: { id, status: 'new' as const, occurrenceCount: 0, affectedUserCount: 0 },
      created: true
    };
  }

  async insertOccurrence(input: { issueId: string; event: NormalizedEvent }) {
    const { event } = input;
    if (!event.ingestClientId) {
      throw new Error('Normalized event is missing its ingest client identity');
    }
    const eventTable = this.generation.schemaVersion === 1 ? 'error_events' : 'error_events_v2';
    const { rows } = await this.database.query<{ inserted: boolean }>(
      `
        INSERT INTO ${eventTable} (
          id,
          occurred_at,
          received_at,
          event_id,
          issue_id,
          ingest_client_id,
          source,
          severity,
          request_id,
          trace_id,
          user_reference,
          session_hash,
          route,
          error_code,
          exception_type,
          safe_message,
          stack_trace,
          component_stack,
          context,
          breadcrumbs
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20::jsonb)
        RETURNING true AS inserted
      `,
      [
        randomUUID(),
        event.occurredAt,
        event.receivedAt,
        event.eventId,
        input.issueId,
        event.ingestClientId,
        normalizeTelemetrySource(event.source),
        event.severity,
        event.requestId ?? null,
        event.traceId ?? null,
        event.userRef ?? null,
        event.sessionHash ?? null,
        event.route ?? null,
        event.errorCode,
        event.exceptionType,
        event.safeMessage,
        event.stackTrace ?? null,
        event.componentStack ?? null,
        JSON.stringify({
          service: event.service,
          release: event.release,
          tags: event.tags,
          frames: event.stackFrames,
          symbolication: event.symbolication
        }),
        JSON.stringify(event.breadcrumbs)
      ]
    );
    if (!rows[0]?.inserted) return { inserted: false, newAffectedUser: false };
    if (!event.userRef) return { inserted: true, newAffectedUser: false };
    const affected = await this.database.query<{ userReference: string }>(
      `
        INSERT INTO error_issue_affected_users (issue_id, user_reference, first_seen_at)
        VALUES ($1, $2, $3)
        ON CONFLICT (issue_id, user_reference) DO NOTHING
        RETURNING user_reference AS "userReference"
      `,
      [input.issueId, event.userRef, event.occurredAt]
    );
    return { inserted: true, newAffectedUser: Boolean(affected.rows[0]) };
  }

  async updateIssue(input: {
    issueId: string;
    status: 'new' | 'acknowledged' | 'investigating' | 'resolved' | 'ignored' | 'regressed';
    occurrenceCount: number;
    affectedUserCount: number;
    lastSeenAt: Date;
  }): Promise<void> {
    await this.database.query(
      `
        UPDATE error_issues
        SET status = $2,
            occurrence_count = $3,
            affected_user_count = $4,
            last_seen_at = $5
        WHERE id = $1
      `,
      [
        input.issueId,
        input.status,
        input.occurrenceCount,
        input.affectedUserCount,
        input.lastSeenAt
      ]
    );
  }

  async appendActivity(input: {
    issueId: string;
    activityType: 'regressed';
    occurredAt: Date;
  }): Promise<void> {
    await this.database.query(
      `
        INSERT INTO error_issue_activity (id, issue_id, activity_type, occurred_at, metadata)
        VALUES ($1, $2, $3, $4, '{}'::jsonb)
      `,
      [randomUUID(), input.issueId, input.activityType, input.occurredAt]
    );
  }

  async markProcessed(claimToken: ErrorClaimToken): Promise<void> {
    if (
      !this.claimToken ||
      claimToken.envelopeId !== this.claimToken.envelopeId ||
      claimToken.workerId !== this.claimToken.workerId ||
      claimToken.epoch !== this.claimToken.epoch ||
      claimToken.schemaVersion !== this.claimToken.schemaVersion ||
      claimToken.claimedAt.getTime() !== this.claimToken.claimedAt.getTime() ||
      claimToken.envelopeTimestamp.getTime() !== this.claimToken.envelopeTimestamp.getTime()
    ) {
      throw new OpsAdmissionError('OPS_SCHEMA_GENERATION_MISMATCH');
    }
    const processing =
      this.generation.schemaVersion === 1 ? 'ingest_processing' : 'ingest_processing_v2';
    const processingTimestamp =
      this.generation.schemaVersion === 1 ? 'envelope_received_at' : 'envelope_first_indexed_at';
    const { rows } = await this.database.query<{ envelopeId: string }>(
      `
        UPDATE ${processing}
        SET state = 'processed', processed_at = now(), completed_at = now(), claimed_by = NULL
        WHERE envelope_id = $1 AND ${processingTimestamp} = $2
          AND claimed_by = $3 AND claimed_at = $4 AND state = 'claimed'
        RETURNING envelope_id AS "envelopeId"
      `,
      [
        claimToken.envelopeId,
        claimToken.envelopeTimestamp,
        claimToken.workerId,
        claimToken.claimedAt
      ]
    );
    if (rows.length !== 1) {
      const error = new Error('OPS_PROCESSOR_CLAIM_STALE') as Error & { code: string };
      error.code = 'OPS_PROCESSOR_CLAIM_STALE';
      throw error;
    }
  }
}

export class PostgresIssueRepository
  extends PostgresIssueOperations
  implements IssueProcessorRepository, LogIssueProcessorRepository
{
  constructor(
    private readonly transactionDatabase: OpsRuntimeDatabase,
    generation: OpsGeneration
  ) {
    super(transactionDatabase, generation);
  }

  async withTransaction<T>(
    claimToken: ErrorClaimToken,
    operation: (repository: IssueProcessorOperations) => Promise<T>
  ): Promise<T> {
    if (
      claimToken.schemaVersion !== this.generation.schemaVersion ||
      claimToken.epoch !== this.generation.epoch
    ) {
      throw new OpsAdmissionError('OPS_SCHEMA_GENERATION_MISMATCH');
    }
    const processing =
      claimToken.schemaVersion === 1 ? 'ingest_processing' : 'ingest_processing_v2';
    const processingTimestamp =
      claimToken.schemaVersion === 1 ? 'envelope_received_at' : 'envelope_first_indexed_at';
    return withOpsGeneration({
      database: this.transactionDatabase,
      schemaVersion: this.generation.schemaVersion,
      epoch: this.generation.epoch,
      allowClosed: true,
      work: async (database) => {
        const claim = await database.query(
          `SELECT 1 FROM ${processing}
            WHERE envelope_id = $1 AND ${processingTimestamp} = $2
              AND claimed_by = $3 AND claimed_at = $4 AND state = 'claimed'
            FOR UPDATE`,
          [
            claimToken.envelopeId,
            claimToken.envelopeTimestamp,
            claimToken.workerId,
            claimToken.claimedAt
          ]
        );
        if (claim.rows.length !== 1) {
          const error = new Error('OPS_PROCESSOR_CLAIM_STALE') as Error & { code: string };
          error.code = 'OPS_PROCESSOR_CLAIM_STALE';
          throw error;
        }
        return operation(new PostgresIssueOperations(database, this.generation, claimToken));
      }
    });
  }

  async withLogTransaction<T>(
    operation: (repository: IssueProcessorOperations) => Promise<T>
  ): Promise<T> {
    return withOpsGeneration({
      database: this.transactionDatabase,
      schemaVersion: this.generation.schemaVersion,
      epoch: this.generation.epoch,
      work: (database) => operation(new PostgresIssueOperations(database, this.generation))
    });
  }
}
