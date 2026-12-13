import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const runner = fileURLToPath(new URL('../../scripts/edutrack-ops-cli.sh', import.meta.url));

describe('internal edutrack-ops CLI runner', () => {
  it('resolves the JavaScript entrypoint from the runner release, not current', () => {
    const source = readFileSync(runner, 'utf8');

    expect(source).toContain('readlink -f');
    expect(source).not.toContain('/srv/edutrack-ops/current/apps/api/dist/apps/api/src/cli/ops.js');
  });

  it('runs the entrypoint beside a target release runner and follows current for host calls', () => {
    const root = mkdtempSync(join(tmpdir(), 'edutrack-internal-cli-runner-'));
    const previous = join(root, 'releases', 'a'.repeat(40));
    const target = join(root, 'releases', 'c'.repeat(40));
    const current = join(root, 'current');

    const installFixture = (release: string, label: string) => {
      const fixtureRunner = join(release, 'apps/api/dist/bin/edutrack-ops-cli');
      const entrypoint = join(release, 'apps/api/dist/apps/api/src/cli/ops.js');
      mkdirSync(join(fixtureRunner, '..'), { recursive: true });
      mkdirSync(join(entrypoint, '..'), { recursive: true });
      writeFileSync(fixtureRunner, readFileSync(runner));
      chmodSync(fixtureRunner, 0o755);
      writeFileSync(
        entrypoint,
        `process.stdout.write(JSON.stringify({ release: '${label}', entrypoint: process.argv[1], args: process.argv.slice(2) }));\n`
      );
      return { fixtureRunner, entrypoint };
    };

    try {
      const previousFixture = installFixture(previous, 'previous');
      const targetFixture = installFixture(target, 'target');
      symlinkSync(previous, current, 'dir');

      const bootstrap = spawnSync(targetFixture.fixtureRunner, ['freeze', 'status', '--live'], {
        encoding: 'utf8'
      });
      expect(bootstrap.status).toBe(0);
      expect(JSON.parse(bootstrap.stdout)).toEqual({
        release: 'target',
        entrypoint: targetFixture.entrypoint,
        args: ['freeze', 'status', '--live']
      });

      const active = spawnSync(join(current, 'apps/api/dist/bin/edutrack-ops-cli'), ['flags', 'list'], {
        encoding: 'utf8'
      });
      expect(active.status).toBe(0);
      expect(JSON.parse(active.stdout)).toEqual({
        release: 'previous',
        entrypoint: previousFixture.entrypoint,
        args: ['flags', 'list']
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
