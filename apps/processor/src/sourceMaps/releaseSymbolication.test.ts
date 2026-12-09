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
import { readReleaseSymbolicationEnabled } from '../runtime/processorConfig.js';

import { PostgresSourceMapStorage } from './postgresSourceMapStorage.js';
import { createProcessorSymbolicator } from './releaseSymbolication.js';

const release = '0123456789abcdef0123456789abcdef01234567';
const stack = 'TypeError: boom\n    at run (https://vps.thienuy.edu.vn/assets/app-abc123.js:1:10)';
const generatedFrame = 'run (https://vps.thienuy.edu.vn/assets/app-abc123.js:1:10)';
const temporaryDirectories: string[] = [];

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
    withTransaction: async (operation) => operation(store),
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
      query: async <T>() => ({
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
    const symbolicator = createProcessorSymbolicator({ readMap: (query) => storage.find(query) });
    const repository = capturingRepository();

    await processEnvelope(
      { envelopeId: 'env-1', receivedAt: new Date('2026-08-22T08:00:01.000Z'), envelope: envelope() },
      repository,
      symbolicator
    );

    expect(repository.events).toHaveLength(1);
    expect(repository.events[0]?.stackFrames.some((frame) => frame.includes('src/handler.ts:12:5'))).toBe(true);
  });

  it('missing map: occurrence still recorded with the filtered generated frame', async () => {
    const { storage } = await objectStoreWith(null);
    const repository = capturingRepository();

    await processEnvelope(
      { envelopeId: 'env-1', receivedAt: new Date('2026-08-22T08:00:01.000Z'), envelope: envelope() },
      repository,
      createProcessorSymbolicator({ readMap: (query) => storage.find(query) })
    );

    expect(repository.events).toHaveLength(1);
    expect(repository.events[0]?.stackFrames.join('\n')).toContain('app-abc123.js:1:10');
    expect(repository.events[0]?.stackFrames.join('\n')).not.toContain('src/handler.ts');
  });

  it.each([
    ['corrupt map with matching checksum', async () => (await objectStoreWith('not json')).storage],
    ['checksum mismatch', async () => (await objectStoreWith(sourceMap(), 'f'.repeat(64))).storage]
  ])('%s: falls back to the generated frame without throwing', async (_name, build) => {
    const storage = await build();
    const symbolicator = createProcessorSymbolicator({ readMap: (query) => storage.find(query) });

    await expect(symbolicator.symbolicate({ serviceName: 'edutrack-web', release, stack })).resolves.toEqual({
      stackFrames: [generatedFrame]
    });
  });

  it('reader failure, oversize map and a hung read all fall back and never throw or hang', async () => {
    const failing = createProcessorSymbolicator({
      readMap: async () => {
        throw new Error('EACCES: /var/lib/edutrack-ops/object-store secret-path');
      }
    });
    const huge = 'x'.repeat(10 * 1024 * 1024 + 1);
    const oversize = createProcessorSymbolicator({ readMap: async () => ({ content: huge, sha256: sha(huge) }) });
    const hung = createProcessorSymbolicator({ readMap: () => new Promise(() => undefined), timeoutMs: 20 });

    for (const symbolicator of [failing, oversize, hung]) {
      await expect(symbolicator.symbolicate({ serviceName: 'edutrack-web', release, stack })).resolves.toEqual({
        stackFrames: [generatedFrame]
      });
    }
  });

  it('rejects unsafe service/release/file names before touching the store', async () => {
    const readMap = vi.fn(async () => null);
    const symbolicator = createProcessorSymbolicator({ readMap });

    await symbolicator.symbolicate({ serviceName: '../etc', release, stack });
    await symbolicator.symbolicate({ serviceName: 'edutrack-web', release: 'not-a-sha', stack });
    await symbolicator.symbolicate({
      serviceName: 'edutrack-web',
      release,
      stack: 'E: x\n    at f (https://h/assets/..%2f..%2fpasswd:1:1)'
    });

    expect(readMap).not.toHaveBeenCalled();
  });

  it('is gated by OPS_RELEASE_SYMBOLICATION, default off', () => {
    expect(readReleaseSymbolicationEnabled({})).toBe(false);
    expect(readReleaseSymbolicationEnabled({ OPS_RELEASE_SYMBOLICATION: 'true' })).toBe(true);
    expect(() => readReleaseSymbolicationEnabled({ OPS_RELEASE_SYMBOLICATION: 'yes' })).toThrow(/OPS_RELEASE_SYMBOLICATION/);
  });
});
