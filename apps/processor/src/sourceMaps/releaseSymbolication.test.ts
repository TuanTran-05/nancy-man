import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SourceMapGenerator } from 'source-map';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TelemetryEnvelopeV1 } from '../../../../packages/contracts/src/telemetry.js';
import { FileObjectStore } from '../../../api/src/modules/releases/fileObjectStore.js';
import type { NormalizedEvent } from '../normalize/normalizeEvent.js';
import { processEnvelope, type IssueProcessorRepository } from '../issues/processEnvelope.js';
import type { ErrorClaimToken } from '../jobs/errorSchemaCutover.js';
import { installOpsRuntimeTelemetry } from '../telemetry/runtimeTelemetry.js';

import { PostgresSourceMapStorage } from './postgresSourceMapStorage.js';
import { createProcessorSymbolicator } from './releaseSymbolication.js';

const release = '0123456789abcdef0123456789abcdef01234567';
const stack = 'TypeError: boom\n    at run (https://vps.thienuy.edu.vn/assets/app-abc123.js:1:10)';
const generatedFrame = 'run (https://vps.thienuy.edu.vn/assets/app-abc123.js:1:10)';
const temporaryDirectories: string[] = [];

function claimToken(envelopeId: string): ErrorClaimToken {
  const timestamp = new Date('2026-08-22T08:00:00.000Z');
  return {
    envelopeId,
    envelopeTimestamp: timestamp,
    workerId: 'processor-test',
    claimedAt: timestamp,
    schemaVersion: 1,
    epoch: 1n
  };
}

function sha(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function sourceMap(): string {
  const generator = new SourceMapGenerator({ file: 'app-abc123.js' });
  generator.addMapping({
    generated: { line: 1, column: 10 },
    original: { line: 12, column: 5 },
    source: 'src/handler.ts',
    name: 'handle'
  });
  return generator.toString();
}

function envelope(): TelemetryEnvelopeV1 {
  return {
    schemaVersion: 1,
    eventId: 'EVT_01K3ZABCDEF0123456789ABCDE',
    idempotencyKey: 'idem-om26',
    capturedAt: '2026-08-22T08:00:00.000Z',
    source: 'browser',
    level: 'error',
    error: { name: 'TypeError', code: 'HANDLER_FAILED', safeMessage: 'boom', stack },
    context: { release, service: 'edutrack-web', environment: 'production', route: '/x' }
  };
}

function capturingRepository(): IssueProcessorRepository & { events: NormalizedEvent[] } {
  const events: NormalizedEvent[] = [];
  const store: IssueProcessorRepository & { events: NormalizedEvent[] } = {
    events,
    withTransaction: async (_claimToken, operation) => operation(store),
    findIssue: async () => null,
    createIssue: async () => ({
      issue: { id: 'ISS_1', status: 'new', occurrenceCount: 0, affectedUserCount: 0 },
      created: true
    }),
    insertOccurrence: async ({ event }) => {
      events.push(event);
      return { inserted: true, newAffectedUser: true };
    },
    updateIssue: async () => undefined,
    appendActivity: async () => undefined,
    markProcessed: async () => undefined
  };
  return store;
}

async function objectStoreWith(content: string | null, declaredSha?: string) {
  const root = await mkdtemp(join(tmpdir(), 'om26-objects-'));
  temporaryDirectories.push(root);
  const store = new FileObjectStore(root);
  const key = `source-maps/edutrack-web/${release}/${sha(content ?? 'x')}.map`;
  if (content !== null) await store.putIfAbsent(key, content, sha(content));
  const storage = new PostgresSourceMapStorage(
    {
      queryWithSignal: async <T>() => ({
        rows: [{ objectKey: key, sha256: declaredSha ?? sha(content ?? 'x') }] as T[]
      })
    },
    store
  );
  return { storage, store };
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('release symbolication from the private object store', () => {
  it('publishThenResolveReleaseFrame: resolves the original frame through metadata + private object', async () => {
    const { storage } = await objectStoreWith(sourceMap());
    const symbolicator = createProcessorSymbolicator({
      readMap: (query, signal) => storage.find(query, signal),
      isEnabled: async () => true
    });
    const repository = capturingRepository();

    await processEnvelope(
      {
        envelopeId: 'env-1',
        receivedAt: new Date('2026-08-22T08:00:01.000Z'),
        claimToken: claimToken('env-1'),
        envelope: envelope()
      },
      repository,
      symbolicator
    );

    expect(repository.events).toHaveLength(1);
    expect(repository.events[0]?.stackFrames.some((frame) => frame.includes('src/handler.ts:12:5'))).toBe(true);
    expect(repository.events[0]?.symbolication).toBe('symbolicated');
  });

  it('missing map: occurrence still recorded with the filtered generated frame', async () => {
    const { storage } = await objectStoreWith(null);
    const repository = capturingRepository();

    await processEnvelope(
      {
        envelopeId: 'env-1',
        receivedAt: new Date('2026-08-22T08:00:01.000Z'),
        claimToken: claimToken('env-1'),
        envelope: envelope()
      },
      repository,
      createProcessorSymbolicator({
        readMap: (query, signal) => storage.find(query, signal),
        isEnabled: async () => true
      })
    );

    expect(repository.events).toHaveLength(1);
    expect(repository.events[0]?.stackFrames.join('\n')).toContain('app-abc123.js:1:10');
    expect(repository.events[0]?.stackFrames.join('\n')).not.toContain('src/handler.ts');
    expect(repository.events[0]?.symbolication).toBe('unavailable');
  });

  it('release_metadata off returns safe fallback frames without reading map metadata or objects', async () => {
    const readMap = vi.fn(async () => ({ content: sourceMap(), sha256: sha(sourceMap()) }));
    const symbolicator = createProcessorSymbolicator({
      readMap,
      isEnabled: async () => false
    });

    await expect(
      symbolicator.symbolicate({ serviceName: 'edutrack-web', source: 'browser', release, stack })
    ).resolves.toEqual({
      status: 'unavailable',
      stackFrames: [generatedFrame]
    });
    expect(readMap).not.toHaveBeenCalled();
  });

  it('checks the current release_metadata flag for every occurrence so OFF stops later reads', async () => {
    const isEnabled = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const readMap = vi.fn(async () => ({ content: sourceMap(), sha256: sha(sourceMap()) }));
    const symbolicator = createProcessorSymbolicator({ readMap, isEnabled });

    await symbolicator.symbolicate({ serviceName: 'edutrack-web', source: 'browser', release, stack });
    await symbolicator.symbolicate({ serviceName: 'edutrack-web', source: 'browser', release, stack });

    expect(isEnabled).toHaveBeenCalledTimes(2);
    expect(readMap).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['corrupt map with matching checksum', async () => (await objectStoreWith('not json')).storage, 'unavailable'],
    ['checksum mismatch', async () => (await objectStoreWith(sourceMap(), 'f'.repeat(64))).storage, 'checksum_mismatch']
  ])('%s: falls back to the generated frame without throwing', async (_name, build, status) => {
    const storage = await build();
    const symbolicator = createProcessorSymbolicator({
      readMap: (query, signal) => storage.find(query, signal),
      isEnabled: async () => true
    });

    await expect(
      symbolicator.symbolicate({ serviceName: 'edutrack-web', source: 'browser', release, stack })
    ).resolves.toEqual({
      status,
      stackFrames: [generatedFrame]
    });
  });

  it('reader failure, oversize map and a hung read all fall back and never throw or hang', async () => {
    const failing = createProcessorSymbolicator({
      readMap: async () => {
        throw new Error('EACCES: /var/lib/edutrack-ops/object-store secret-path');
      },
      isEnabled: async () => true
    });
    const huge = 'x'.repeat(10 * 1024 * 1024 + 1);
    const oversize = createProcessorSymbolicator({
      readMap: async () => ({ content: huge, sha256: sha(huge) }),
      isEnabled: async () => true
    });
    let aborted = false;
    const hung = createProcessorSymbolicator({
      readMap: (_query, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve(null);
            },
            { once: true }
          );
        }),
      isEnabled: async () => true,
      timeoutMs: 20
    });

    for (const symbolicator of [failing, oversize, hung]) {
      await expect(
        symbolicator.symbolicate({ serviceName: 'edutrack-web', source: 'browser', release, stack })
      ).resolves.toEqual({
        status: 'unavailable',
        stackFrames: [generatedFrame]
      });
    }
    expect(aborted).toBe(true);
  });

  it('does not report source-map failures while symbolication processes a processor self-capture', async () => {
    const captured: unknown[] = [];
    const dispose = installOpsRuntimeTelemetry({
      captureException: (error) => {
        captured.push(error);
        return undefined;
      },
      flush: async () => undefined,
      healthy: () => true
    });
    const symbolicator = createProcessorSymbolicator({
      readMap: async () => {
        throw new Error('source map unavailable');
      },
      isEnabled: async () => true
    });

    try {
      await expect(
        symbolicator.symbolicate({
          serviceName: 'edutrack-ops-processor',
          source: 'job',
          release,
          stack
        })
      ).resolves.toMatchObject({ status: 'unavailable' });
    } finally {
      dispose();
    }

    expect(captured).toEqual([]);
  });

  it('reports source-map failures for a browser event that forges the processor service name', async () => {
    const captured: unknown[] = [];
    const dispose = installOpsRuntimeTelemetry({
      captureException: (error) => {
        captured.push(error);
        return undefined;
      },
      flush: async () => undefined,
      healthy: () => true
    });
    const symbolicator = createProcessorSymbolicator({
      readMap: async () => {
        throw new Error('source map unavailable');
      },
      isEnabled: async () => true
    });
    const forgedBrowserEvent = {
      serviceName: 'edutrack-ops-processor',
      source: 'browser' as const,
      release,
      stack
    };

    try {
      await expect(symbolicator.symbolicate(forgedBrowserEvent)).resolves.toMatchObject({
        status: 'unavailable'
      });
    } finally {
      dispose();
    }

    expect(captured).toHaveLength(1);
  });

  it('rejects unsafe service/release/file names before touching the store', async () => {
    const readMap = vi.fn(async () => null);
    const symbolicator = createProcessorSymbolicator({ readMap, isEnabled: async () => true });

    await symbolicator.symbolicate({ serviceName: '../etc', source: 'browser', release, stack });
    await symbolicator.symbolicate({
      serviceName: 'edutrack-web',
      source: 'browser',
      release: 'not-a-sha',
      stack
    });
    await symbolicator.symbolicate({
      serviceName: 'edutrack-web',
      source: 'browser',
      release,
      stack: 'E: x\n    at f (https://h/assets/..%2f..%2fpasswd:1:1)'
    });

    expect(readMap).not.toHaveBeenCalled();
  });

});
