import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { isDirectEntrypoint } from './entrypoint.js';

describe('isDirectEntrypoint', () => {
  it('recognizes the real module when argv names a symlink to it', () => {
    const root = mkdtempSync(join(tmpdir(), 'edutrack-cli-entrypoint-'));
    try {
      const modulePath = join(root, 'releases', 'a'.repeat(40), 'apps/api/src/cli/ops.js');
      const symlinkPath = join(root, 'current/apps/api/src/cli/ops.js');
      mkdirSync(join(modulePath, '..'), { recursive: true });
      mkdirSync(join(symlinkPath, '..'), { recursive: true });
      writeFileSync(modulePath, '');
      symlinkSync(modulePath, symlinkPath);

      expect(isDirectEntrypoint(pathToFileURL(modulePath).href, symlinkPath)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns false when argv cannot be resolved to the module URL', () => {
    expect(isDirectEntrypoint('file:///release/ops.js', undefined)).toBe(false);
    expect(isDirectEntrypoint('file:///release/ops.js', '/path/that/does/not/exist')).toBe(false);
    expect(isDirectEntrypoint('file:///release/ops.js', '/different/ops.js')).toBe(false);
  });
});
