import { captureOpsException, isProcessorSelfCapture } from '../telemetry/runtimeTelemetry.js';

import type {
  TelemetryEnvelopeV1,
  TelemetrySource
} from '../../../../packages/contracts/src/telemetry.js';

import { fingerprintEvent } from './fingerprint.js';
import { normalizeEvent, type NormalizedEvent } from '../normalize/normalizeEvent.js';
import type { SymbolicationStatus } from '../normalize/normalizeEvent.js';
import type { ErrorClaimToken } from '../jobs/errorSchemaCutover.js';
import type { LogIssueLinkStore } from './postgresLogIssueLinks.js';

type IssueStatus = 'new' | 'acknowledged' | 'investigating' | 'resolved' | 'ignored' | 'regressed';

type IssueSnapshot = {
  id: string;
  status: IssueStatus;
  occurrenceCount: number;
  affectedUserCount: number;
};

export type IssueProcessorOperations = {
  findIssue: (fingerprint: string) => Promise<IssueSnapshot | null>;
  createIssue: (input: {
    fingerprint: string;
    event: NormalizedEvent;
  }) => Promise<{ issue: IssueSnapshot; created: boolean }>;
  insertOccurrence: (input: {
    issueId: string;
    event: NormalizedEvent;
  }) => Promise<{ inserted: boolean; newAffectedUser: boolean }>;
  updateIssue: (input: {
    issueId: string;
    status: IssueStatus;
    occurrenceCount: number;
    affectedUserCount: number;
    lastSeenAt: Date;
  }) => Promise<void>;
  appendActivity: (input: {
    issueId: string;
    activityType: 'regressed';
    occurredAt: Date;
  }) => Promise<void>;
  markProcessed: (claimToken: ErrorClaimToken) => Promise<void>;
  /** OM-25B: log<->issue relation store bound to the same connection/transaction; absent on fakes. */
  logLinks?: LogIssueLinkStore;
};

export type IssueProcessorRepository = IssueProcessorOperations & {
  withTransaction: <T>(
    claimToken: ErrorClaimToken,
    operation: (repository: IssueProcessorOperations) => Promise<T>
  ) => Promise<T>;
};

export type LogIssueProcessorRepository = IssueProcessorOperations & {
  withLogTransaction: <T>(
    operation: (repository: IssueProcessorOperations) => Promise<T>
  ) => Promise<T>;
};

type SignedIdentity = {
  userRef: string;
  role: string;
  displayLabel: string;
  sessionHash: string;
};

export type ProcessorSymbolicator = {
  symbolicate: (input: {
    serviceName: string;
    source: TelemetrySource;
    release: string;
    stack?: string;
  }) => Promise<{ status: SymbolicationStatus; stackFrames: string[] }>;
};

export async function processEnvelopeInTransaction(
  input: {
    receivedAt: Date;
    envelope: TelemetryEnvelopeV1;
    identity?: SignedIdentity;
    ingestClientId?: string;
  },
  transaction: IssueProcessorOperations,
  sourceMaps?: ProcessorSymbolicator
): Promise<{
  issueId: string;
  fingerprint: string;
  duplicate: boolean;
  stateChange?: 'created' | 'regressed';
  shouldNotify: boolean;
}> {
  let event = normalizeEvent({
    receivedAt: input.receivedAt,
    envelope: input.envelope,
    ...(input.identity ? { identity: input.identity } : {}),
    ...(input.ingestClientId ? { ingestClientId: input.ingestClientId } : {})
  });
  if (sourceMaps && event.stackTrace) {
    try {
      const symbolicated = await sourceMaps.symbolicate({
        serviceName: event.service,
        source: event.source,
        release: event.release,
        stack: event.stackTrace
      });
      // An empty result means "unavailable": keep the already-filtered generated frames.
      event = {
        ...event,
        symbolication: symbolicated.status,
        ...(symbolicated.stackFrames.length > 0 ? { stackFrames: symbolicated.stackFrames } : {})
      };
    } catch (error) {
      if (!isProcessorSelfCapture(event.service, event.source)) {
        captureOpsException(error, {
          code: 'UNHANDLED_OPS_EXCEPTION',
          source: 'job',
          status: 500
        });
      }
      event = { ...event, symbolication: 'unavailable' };
      // Persist the sanitized generated stack; source-map failures must not drop an error occurrence.
    }
  }
  const fingerprint = fingerprintEvent(event);

  let issue = await transaction.findIssue(fingerprint);
  let stateChange: 'created' | 'regressed' | undefined;
  if (!issue) {
    const created = await transaction.createIssue({ fingerprint, event });
    issue = created.issue;
    if (created.created) stateChange = 'created';
  }

  const occurrence = await transaction.insertOccurrence({ issueId: issue.id, event });
  if (!occurrence.inserted) {
    return {
      issueId: issue.id,
      fingerprint,
      duplicate: true,
      shouldNotify: false
    };
  }

  const nextStatus: IssueStatus = issue.status === 'resolved' ? 'regressed' : issue.status;
  if (nextStatus === 'regressed' && issue.status !== 'regressed') {
    stateChange = 'regressed';
    await transaction.appendActivity({
      issueId: issue.id,
      activityType: 'regressed',
      occurredAt: event.occurredAt
    });
  }
  await transaction.updateIssue({
    issueId: issue.id,
    status: nextStatus,
    occurrenceCount: issue.occurrenceCount + 1,
    affectedUserCount: issue.affectedUserCount + (occurrence.newAffectedUser ? 1 : 0),
    lastSeenAt: event.occurredAt
  });

  return {
    issueId: issue.id,
    fingerprint,
    duplicate: false,
    ...(stateChange ? { stateChange } : {}),
    shouldNotify:
      nextStatus !== 'ignored' && (stateChange === 'created' || stateChange === 'regressed')
  };
}

export async function processEnvelope(
  input: {
    envelopeId: string;
    receivedAt: Date;
    claimToken: ErrorClaimToken;
    envelope: TelemetryEnvelopeV1;
    identity?: SignedIdentity;
    ingestClientId?: string;
  },
  repository: IssueProcessorRepository,
  sourceMaps?: ProcessorSymbolicator
): Promise<{
  issueId: string;
  fingerprint: string;
  duplicate: boolean;
  stateChange?: 'created' | 'regressed';
  shouldNotify: boolean;
}> {
  return repository.withTransaction(input.claimToken, async (transaction) => {
    const result = await processEnvelopeInTransaction(input, transaction, sourceMaps);
    await transaction.markProcessed(input.claimToken);
    return result;
  });
}
