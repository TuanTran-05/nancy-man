import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';

import { processEnvelope, type IssueProcessorRepository } from './processEnvelope.js';
import { promoteLogIssue, type MatchedStructuredEvent } from './promoteLogIssue.js';

export type ProcessLogRecordResult =
  | { kind: 'disabled' }
  | { kind: 'none' }
  | { kind: 'link'; eventId: string }
  | { kind: 'processed'; issueId: string; fingerprint: string; duplicate: boolean };

/**
 * Log -> issue promotion entry point (OM-25). `enabled` is OPS_LOG_PROMOTE_ISSUES (default false):
 * when off nothing is evaluated or written. Promoted envelopes reuse processEnvelope unchanged; there
 * is no processing-queue row for a log, so markProcessed is neutralised (the idempotency key and
 * the occurrence insert already make a replay a no-op).
 */
export async function processLogRecord(
  input: {
    enabled: boolean;
    record: LogRecord;
    matchedStructured: MatchedStructuredEvent | null;
    logFingerprint?: string;
    admittedSelfCount: number;
    receivedAt: Date;
  },
  repository: IssueProcessorRepository
): Promise<ProcessLogRecordResult> {
  if (!input.enabled) return { kind: 'disabled' };
  const promotion = promoteLogIssue({
    record: input.record,
    matchedStructured: input.matchedStructured,
    ...(input.logFingerprint !== undefined ? { logFingerprint: input.logFingerprint } : {}),
    admittedSelfCount: input.admittedSelfCount
  });
  if (promotion.kind === 'none') return { kind: 'none' };
  if (promotion.kind === 'link') return { kind: 'link', eventId: promotion.eventId };

  const logRepository: IssueProcessorRepository = {
    findIssue: (fingerprint) => repository.findIssue(fingerprint),
    createIssue: (value) => repository.createIssue(value),
    insertOccurrence: (value) => repository.insertOccurrence(value),
    updateIssue: (value) => repository.updateIssue(value),
    appendActivity: (value) => repository.appendActivity(value),
    markProcessed: async () => undefined,
    withTransaction: (work) =>
      repository.withTransaction((transaction) =>
        work({
          findIssue: (fingerprint) => transaction.findIssue(fingerprint),
          createIssue: (value) => transaction.createIssue(value),
          insertOccurrence: (value) => transaction.insertOccurrence(value),
          updateIssue: (value) => transaction.updateIssue(value),
          appendActivity: (value) => transaction.appendActivity(value),
          markProcessed: async () => undefined
        })
      )
  };
  const result = await processEnvelope(
    {
      envelopeId: `log:${promotion.logId}`,
      receivedAt: input.receivedAt,
      envelope: promotion.envelope
    },
    logRepository
  );
  return {
    kind: 'processed',
    issueId: result.issueId,
    fingerprint: result.fingerprint,
    duplicate: result.duplicate
  };
}
