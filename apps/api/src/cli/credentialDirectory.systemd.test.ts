import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('Ops CLI systemd credential directory integration', () => {
  it('maps the real user-unit CREDENTIALS_DIRECTORY into OPS_SECRET_DIRECTORY', (context) => {
    if (typeof process.getuid !== 'function' || process.getuid() === 0) {
      context.skip('requires an unprivileged user');
    }
    const systemdRun = '/usr/bin/systemd-run';
    const systemctl = '/usr/bin/systemctl';
    if (!existsSync(systemdRun) || !existsSync(systemctl)) {
      context.skip('systemd user tools are unavailable');
    }

    const manager = spawnSync(systemctl, ['--user', 'show-environment'], {
      encoding: 'utf8',
      timeout: 10_000
    });
    if (manager.status !== 0) context.skip('systemd user manager is unavailable');

    const root = mkdtempSync(join(tmpdir(), 'ops-cli-creddir-systemd-'));
    const credentialPath = join(root, 'probe-credential');
    const unit = `ops-cli-creddir-test-${process.pid}-${randomUUID().slice(0, 8)}`;
    const helper = fileURLToPath(new URL('./credentialDirectory.ts', import.meta.url));
    writeFileSync(credentialPath, 'isolated test-only credential\n', { mode: 0o600 });
    try {
      const source = [
        `import { configureOpsSecretDirectory } from ${JSON.stringify(helper)};`,
        `import { isAbsolute } from 'node:path';`,
        `const directory = configureOpsSecretDirectory(process.env);`,
        `if (!process.env.CREDENTIALS_DIRECTORY || directory !== process.env.CREDENTIALS_DIRECTORY || !isAbsolute(directory)) process.exit(41);`,
        `process.stdout.write('OPS_CREDENTIAL_DIRECTORY_READY\\n');`
      ].join(' ');
      const result = spawnSync(systemdRun, [
        '--user', '--wait', '--pipe', '--collect', '--service-type=exec',
        `--unit=${unit}`,
        `--property=WorkingDirectory=${process.cwd()}`,
        `--property=LoadCredential=probe:${credentialPath}`,
        '/usr/bin/node', '--experimental-strip-types', '--input-type=module', '-e', source
      ], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 30_000
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('OPS_CREDENTIAL_DIRECTORY_READY');
    } finally {
      spawnSync(systemctl, ['--user', 'stop', unit], { encoding: 'utf8', timeout: 10_000 });
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});
