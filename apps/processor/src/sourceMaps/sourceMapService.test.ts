import { createHash } from 'node:crypto';

import { SourceMapGenerator } from 'source-map';
import { describe, expect, it } from 'vitest';

import { installOpsRuntimeTelemetry } from '../telemetry/runtimeTelemetry.js';

import { SourceMapService } from './sourceMapService.js';

function createMap(): string {
  const generator = new SourceMapGenerator({ file: 'app.min.js' });
  generator.addMapping({
    generated: { line: 1, column: 10 },
    original: { line: 42, column: 9 },
    source: 'src/pages/Students.tsx',
    name: 'loadStudents'
  });
  return generator.toString();
}

describe('SourceMapService', () => {
  it('symbolicates matching release frames after checksum verification', async () => {
    const map = createMap();
    const service = new SourceMapService({
      find: async ({ serviceName, release, generatedFile }) =>
        serviceName === 'edutrack-web' && release === 'release-1' && generatedFile === 'app.min.js'
          ? {
              content: map,
              sha256: createHash('sha256').update(map, 'utf8').digest('hex')
            }
          : null
    });

    await expect(
      service.symbolicate({
        serviceName: 'edutrack-web',
        release: 'release-1',
        stack: 'TypeError: failed\n    at a (https://thienuy.edu.vn/assets/app.min.js:1:10)'
      })
    ).resolves.toEqual({
      status: 'symbolicated',
      stackFrames: ['loadStudents (src/pages/Students.tsx:42:9)']
    });
  });

  it('preserves safe generated frames instead of trusting a source map with a bad checksum', async () => {
    const map = createMap();
    const service = new SourceMapService({
      find: async () => ({ content: map, sha256: '0'.repeat(64) })
    });

    await expect(
      service.symbolicate({
        serviceName: 'edutrack-web',
        release: 'release-1',
        stack: 'TypeError: failed\n    at a (https://thienuy.edu.vn/assets/app.min.js:1:10)'
      })
    ).resolves.toEqual({
      status: 'checksum_mismatch',
      stackFrames: ['a (https://thienuy.edu.vn/assets/app.min.js:1:10)']
    });
  });

  it('silently extracts filenames from non-URL stack frames without capturing exceptions', async () => {
    const lookedUp: string[] = [];
    const captured: unknown[] = [];
    const dispose = installOpsRuntimeTelemetry({
      captureException: (error) => {
        captured.push(error);
        return undefined;
      },
      flush: async () => undefined,
      healthy: () => true
    });
    const service = new SourceMapService({
      find: async ({ generatedFile }) => {
        lookedUp.push(generatedFile);
        return null;
      }
    });

    try {
      await expect(
        service.symbolicate({
          serviceName: 'edutrack-ops-processor',
          release: 'release-1',
          stack:
            'TypeError: failed\n    at load (/srv/edutrack/current/x.js:1:2)\n    at node:internal/url:818:25\n    at <anonymous>:3:4\n    at <anonymous>'
        })
      ).resolves.toMatchObject({ status: 'unavailable' });
    } finally {
      dispose();
    }

    expect(lookedUp).toEqual(['x.js', 'url', '<anonymous>']);
    expect(captured).toEqual([]);
  });
});
