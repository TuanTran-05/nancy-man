import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadLogSourceAllowlist, readLogBatchRuntime, readLogSourceIds } from './logBatchWiring.js';

function manifest(content: unknown): string {
  const path = join(mkdtempSync(join(tmpdir(), 'ops-log-manifest-')), 'sources.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

describe('log batch runtime wiring', () => {
  it('is not mounted unless both the writer secret reference and the source manifest are configured', () => {
    const resolve = async () => 'secret';
    expect(readLogBatchRuntime({}, resolve)).toBeUndefined();
    expect(
      readLogBatchRuntime({ OPS_LOG_WRITER_HMAC_REFERENCE: 'ops-log-writer' }, resolve)
    ).toBeUndefined();
    expect(readLogBatchRuntime({ OPS_LOG_SOURCE_MANIFEST: '/x.json' }, resolve)).toBeUndefined();
  });

  it('loads a reviewed allowlist and defaults redaction to standard', () => {
    const sources = loadLogSourceAllowlist(
      manifest({ sources: [{ id: 'nginx-access' }, { id: 'kernel', redaction: 'strict' }] })
    );
    expect(sources.get('nginx-access')).toEqual({ redaction: 'standard' });
    expect(sources.get('kernel')).toEqual({ redaction: 'strict' });
  });

  it('exposes manifest source ids for coverage even when the writer secret is not configured', () => {
    const path = manifest({ sources: [{ id: 'nginx-access' }, { id: 'new-source', redaction: 'strict' }] });

    expect(readLogSourceIds({ OPS_LOG_SOURCE_MANIFEST: path })).toEqual(['nginx-access', 'new-source']);
    expect(readLogSourceIds({})).toEqual([]);
  });

  it.each([
    [{ sources: [] }],
    [{}],
    [{ sources: [{ id: 'a' }, { id: 'a' }] }],
    [{ sources: [{ id: 'a', redaction: 'none' }] }],
    [{ sources: [{ id: '' }] }],
    ['not json']
  ])('fails closed on an invalid manifest %j', (content) => {
    expect(() => loadLogSourceAllowlist(manifest(content))).toThrow();
  });

  it('resolves the secret through the reference and reads free bytes from the filesystem', async () => {
    const wiring = readLogBatchRuntime(
      {
        OPS_LOG_WRITER_HMAC_REFERENCE: 'ops-log-writer',
        OPS_LOG_SOURCE_MANIFEST: manifest({ sources: [{ id: 'nginx-access' }] })
      },
      async (reference) => (reference === 'ops-log-writer' ? 's3' : null)
    )!;
    expect(await wiring.secret()).toBe('s3');
    expect(await wiring.readFreeBytes()).toBeGreaterThan(0);
  });
});
