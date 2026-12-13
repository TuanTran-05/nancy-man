import type { TelemetryEnvelopeV1 } from '../../../packages/contracts/src/telemetry.js';
import { describe, expect, it } from 'vitest';

import type { IssueProcessorOperations, IssueProcessorRepository } from './issues/processEnvelope.js';
import { runProcessorOnce } from './index.js';
import type { ErrorClaimToken } from './jobs/errorSchemaCutover.js';
import { installOpsRuntimeTelemetry } from './telemetry/runtimeTelemetry.js';

function claimToken(envelopeId: string): ErrorClaimToken {
  const timestamp = new Date('2026-08-22T08:00:00.000Z');
  return {
    envelopeId,
    envelopeTimestamp: timestamp,
    workerId: 'processor-1',
    claimedAt: timestamp,
    schemaVersion: 1,
    epoch: 1n
  };
}

describe('runProcessorOnce', () => {
  it('returns an error envelope to retry when processing fails', async () => {
    const retried: ErrorClaimToken[] = [];
    const result = await runProcessorOnce({
      workerId: 'processor-1',
      queue: {
        claimNext: async () => ({
          envelopeId: 'env-1',
          receivedAt: new Date('2026-08-22T08:00:00.000Z'),
          claimToken: claimToken('env-1'),
          ingestClientId: 'client-1',
          envelope: {
            schemaVersion: 1,
            eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
            idempotencyKey: 'idem-0123456789abcdef',
            capturedAt: '2026-08-22T08:00:00.000Z',
            source: 'api',
            level: 'error',
            error: { name: 'Error', code: 'SERVER_EXCEPTION', safeMessage: 'failed' },
            context: { release: 'release', service: 'edutrack-api', environment: 'production' }
          }
        }),
        markRetry: async (envelopeId) => {
          retried.push(envelopeId);
        }
      },
      repository: {
        withTransaction: async () => {
          throw new Error('database unavailable');
        },
        findIssue: async () => null,
        createIssue: async () => ({
          issue: {
            id: 'ISS_01K3ZABCDEF0123456789ABCDE',
            status: 'new' as const,
            occurrenceCount: 0,
            affectedUserCount: 0
          },
          created: true
        }),
        insertOccurrence: async () => ({ inserted: true, newAffectedUser: false }),
        updateIssue: async () => undefined,
        appendActivity: async () => undefined,
        markProcessed: async () => undefined
      }
    });

    expect(result).toEqual({ processed: false, retried: true });
    expect(retried).toEqual([claimToken('env-1')]);
  });

  it('reports the original processor failure and dead-letters it at the retry limit', async () => {
    const captured: unknown[] = [];
    const deadLetters: unknown[] = [];
    const result = await runProcessorOnce({
      workerId: 'processor-1',
      queue: {
        claimNext: async () => ({
          envelopeId: 'env-2',
          receivedAt: new Date('2026-09-04T00:00:00.000Z'),
          claimToken: claimToken('env-2'),
          ingestClientId: 'client-1',
          attemptCount: 9,
          envelope: {
            schemaVersion: 1,
            eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
            idempotencyKey: 'idem-0123456789abcdef',
            capturedAt: '2026-09-04T00:00:00.000Z',
            source: 'api',
            level: 'error',
            error: { name: 'Error', code: 'SERVER_EXCEPTION', safeMessage: 'failed' },
            context: { release: 'release', service: 'edutrack-api', environment: 'production' }
          }
        }),
        markRetry: async () => undefined,
        deadLetter: async (input) => {
          deadLetters.push(input);
        }
      },
      repository: {
        withTransaction: async () => {
          throw new Error('database unavailable');
        },
        findIssue: async () => null,
        createIssue: async () => ({
          issue: {
            id: 'ISS_01K3ZABCDEF0123456789ABCDE',
            status: 'new' as const,
            occurrenceCount: 0,
            affectedUserCount: 0
          },
          created: true
        }),
        insertOccurrence: async () => ({ inserted: true, newAffectedUser: false }),
        updateIssue: async () => undefined,
        appendActivity: async () => undefined,
        markProcessed: async () => undefined
      },
      telemetry: {
        captureException: (error) => captured.push(error)
      }
    });

    expect(result).toEqual({ processed: false, deadLettered: true });
    expect(captured).toEqual([expect.objectContaining({ message: 'database unavailable' })]);
    expect(deadLetters).toEqual([
      expect.objectContaining({
        claimToken: expect.objectContaining({ envelopeId: 'env-2' }),
        attemptCount: 10,
        failureCode: 'PROCESSING_FAILED'
      })
    ]);
  });
});

function selfCaptureEnvelope(source: TelemetryEnvelopeV1['source'] = 'job'): TelemetryEnvelopeV1 {
  return {
    schemaVersion: 1,
    eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
    idempotencyKey: 'idem-processor-self-capture',
    capturedAt: '2026-08-22T08:00:00.000Z',
    source,
    level: 'error',
    error: {
      name: 'TypeError',
      code: 'UNHANDLED_OPS_EXCEPTION',
      safeMessage: 'Source map filename could not be parsed',
      stack: 'TypeError: failed\n    at filename (/srv/edutrack-ops/current/x.js:1:2)'
    },
    context: {
      release: '0123456789abcdef0123456789abcdef01234567',
      service: 'edutrack-ops-processor',
      environment: 'production'
    }
  };
}

function failingIssueOperations(): IssueProcessorOperations {
  return {
    findIssue: async () => {
      throw new Error('issue grouping failed');
    },
    createIssue: async () => {
      throw new Error('unreachable');
    },
    insertOccurrence: async () => ({ inserted: true, newAffectedUser: false }),
    updateIssue: async () => undefined,
    appendActivity: async () => undefined,
    markProcessed: async () => undefined
  };
}

describe('runProcessorOnce self-capture handling', () => {
  async function runFailureScenario(source: TelemetryEnvelopeV1['source']) {
    const facadeCaptures: unknown[] = [];
    const processingCaptures: unknown[] = [];
    const dispose = installOpsRuntimeTelemetry({
      captureException: (error) => {
        facadeCaptures.push(error);
        return undefined;
      },
      flush: async () => undefined,
      healthy: () => true
    });
    const issueOperations = failingIssueOperations();
    const repository: IssueProcessorRepository = {
      ...issueOperations,
      withTransaction: async (_token, operation) => operation(issueOperations)
    };
    const envelope = selfCaptureEnvelope(source);

    try {
      await expect(
        runProcessorOnce({
          workerId: 'processor-1',
          queue: {
            claimNext: async () => ({
              envelopeId: 'env-self-capture',
              receivedAt: new Date('2026-08-22T08:00:01.000Z'),
              ingestClientId: 'ingest-client-1',
              attemptCount: 0,
              claimToken: claimToken('env-self-capture'),
              envelope
            }),
            markRetry: async () => undefined
          },
          repository,
          sourceMaps: {
            symbolicate: async () => {
              throw new Error('symbolication failed');
            }
          },
          telemetry: {
            captureException: (error) => {
              processingCaptures.push(error);
            }
          }
        })
      ).resolves.toEqual({ processed: false, retried: true });
    } finally {
      dispose();
    }

    return { facadeCaptures, processingCaptures };
  }

  it('does not capture failures while processing an event emitted by the processor itself', async () => {
    const captures = await runFailureScenario('job');
    expect(captures.facadeCaptures).toEqual([]);
    expect(captures.processingCaptures).toEqual([]);
  });

  it('still captures failures for a browser event that forges the processor service name', async () => {
    const captures = await runFailureScenario('browser');
    expect(captures.facadeCaptures).toHaveLength(1);
    expect(captures.processingCaptures).toHaveLength(1);
  });
});
