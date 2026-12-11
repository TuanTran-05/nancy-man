import type { LogRecord } from '../../../../packages/contracts/src/opsLogs.js';

import type { LogIssueLinkStore } from './postgresLogIssueLinks.js';
import {
  processEnvelope,
  type IssueProcessorOperations,
  type IssueProcessorRepository
} from './processEnvelope.js';
import { promoteLogIssue, type MatchedStructuredEvent } from './promoteLogIssue.js';

export type { LogIssueLinkStore } from './postgresLogIssueLinks.js';

export type ProcessLogRecordResult =
  | { kind: 'disabled' }
  | { kind: 'none' }
  | { kind: 'link'; eventId: string; relationRecorded: boolean }
  | {
      kind: 'processed';
      issueId: string;
      fingerprint: string;
      duplicate: boolean;
      relationRecorded: boolean;
    };

/**
 * Log -> issue promotion entry point (OM-25 + OM-25B). `enabled` is OPS_LOG_PROMOTE_ISSUES (default
 * false): when off nothing is evaluated or written. Promoted envelopes reuse processEnvelope unchanged;
 * there is no processing-queue row for a log, so markProcessed is neutralised.
 *
 * Idempotency and provenance: everything for one log runs in ONE transaction, serialised per log ID
 * by an advisory lock. The relation row (log_issue_links) is the replay guard: a log that already has
 * one is answered from it and writes nothing (error_events has no uniqueness on event_id, so the
 * occurrence insert alone does not make a replay a no-op). The occurrence and its relation commit
 * together or not at all. Without a relation store (fakes) the relation is simply not recorded.
 */
export async function processLogRecord(
  input: {
    enabled: boolean;
    record: LogRecord;
    matchedStructured: MatchedStructuredEvent | null;
    logFingerprint?: string;
    admittedSelfCount: number;
    receivedAt: Date;
    /** Ingest client the promoted occurrence is attributed to; the Postgres repository refuses to write without it. */
    ingestClientId?: string;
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

  return repository.withTransaction(async (transaction): Promise<ProcessLogRecordResult> => {
    const links: LogIssueLinkStore | undefined = transaction.logLinks;
    if (links) {
      await links.lock(input.record.id);
      const existing = await links.find(input.record.id);
      if (existing) {
        return existing.relation === 'merged'
          ? { kind: 'link', eventId: existing.eventId, relationRecorded: false }
          : {
              kind: 'processed',
              issueId: existing.issueId,
              fingerprint: existing.fingerprint,
              duplicate: true,
              relationRecorded: false
            };
      }
    }

    if (promotion.kind === 'link') {
      const relation = await links?.record({
        record: input.record,
        relation: 'merged',
        eventId: promotion.eventId
      });
      return {
        kind: 'link',
        eventId: promotion.eventId,
        relationRecorded: relation?.recorded ?? false
      };
    }

    // Reuse this transaction: processEnvelope's own withTransaction just runs on the open one.
    const operations: IssueProcessorOperations = {
      findIssue: (fingerprint) => transaction.findIssue(fingerprint),
      createIssue: (value) => transaction.createIssue(value),
      insertOccurrence: (value) => transaction.insertOccurrence(value),
      updateIssue: (value) => transaction.updateIssue(value),
      appendActivity: (value) => transaction.appendActivity(value),
      markProcessed: async () => undefined
    };
    const result = await processEnvelope(
      {
        envelopeId: `log:${promotion.logId}`,
        receivedAt: input.receivedAt,
        envelope: promotion.envelope,
        ...(input.ingestClientId ? { ingestClientId: input.ingestClientId } : {})
      },
      { ...operations, withTransaction: (work) => work(operations) }
    );
    const relation = await links?.record({
      record: input.record,
      relation: 'promoted',
      issueId: result.issueId,
      eventId: promotion.envelope.eventId
    });
    return {
      kind: 'processed',
      issueId: result.issueId,
      fingerprint: result.fingerprint,
      duplicate: result.duplicate,
      relationRecorded: relation?.recorded ?? false
    };
  });
}
