import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const repoDeployScript = fileURLToPath(new URL('./deploy-release.sh', import.meta.url));
const repoConfigureScript = fileURLToPath(
  new URL('./configure-telemetry-environment.sh', import.meta.url)
);
const releaseSha = '0123456789abcdef0123456789abcdef01234567';
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function executable(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  chmodSync(path, 0o755);
}

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'edutrack-telemetry-env-test-'));
  tempDirs.push(root);

  const scriptsDir = join(root, 'scripts');
  const configDir = join(root, 'etc', 'edutrack-ops');
  const releaseDir = join(root, 'releases', releaseSha);
  const binDir = join(root, 'bin');
  const logFile = join(root, 'invocations.log');

  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(releaseDir, 'apps', 'api', 'dist', 'apps', 'api', 'src', 'cli'), {
    recursive: true
  });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(join(scriptsDir, 'deploy-release.sh'), readFileSync(repoDeployScript, 'utf8'));
  chmodSync(join(scriptsDir, 'deploy-release.sh'), 0o755);
  writeFileSync(
    join(scriptsDir, 'configure-telemetry-environment.sh'),
    readFileSync(repoConfigureScript, 'utf8')
  );
  chmodSync(join(scriptsDir, 'configure-telemetry-environment.sh'), 0o755);

  executable(
    join(scriptsDir, 'install-systemd-assets.sh'),
    `printf 'install-systemd-assets %s\\n' "$*" >> "${logFile}"`
  );
  executable(
    join(scriptsDir, 'provision-telemetry-spool.sh'),
    `printf 'provision-telemetry-spool\\n' >> "${logFile}"`
  );

  const smokeClient = join(root, 'smoke-client');
  executable(smokeClient, `printf 'smoke-client %s\\n' "$*" >> "${logFile}"`);

  writeFileSync(
    join(releaseDir, '.release-source.json'),
    `${JSON.stringify({ gitSha: releaseSha, treeSha: 'a'.repeat(40), manifestDigest: 'b'.repeat(64) })}\n`
  );
  writeFileSync(
    join(releaseDir, 'apps', 'api', 'dist', 'apps', 'api', 'src', 'cli', 'telemetry-canary.js'),
    '// stub canary\n'
  );

  for (const name of [
    'api.env',
    'web.env',
    'collector.env',
    'config-agent.env',
    'sql-worker.env'
  ]) {
    writeFileSync(join(configDir, name), `OPS_TELEMETRY_ENABLED=false\n`);
  }

  executable(
    join(binDir, 'systemctl'),
    `printf 'systemctl %s\\n' "$*" >> "${logFile}"\nexit 0`
  );
  executable(join(binDir, 'runuser'), `printf 'runuser %s\\n' "$*" >> "${logFile}"\nexit 0`);
  executable(
    join(binDir, 'curl'),
    `printf 'curl %s\\n' "$*" >> "${logFile}"\nexit 0`
  );
  executable(
    join(binDir, 'systemd-run'),
    `printf 'systemd-run %s\\n' "$*" >> "${logFile}"\nexit 0`
  );

  return {
    root,
    deployScript: join(scriptsDir, 'deploy-release.sh'),
    configDir,
    releaseDir,
    binDir,
    logFile,
    smokeClient
  };
}

describe('deploy-release.sh F-01 and H1', () => {
  it('defaults health smoke to loopback http://127.0.0.1:3100/healthz and preserves man defaults for both telemetry endpoints', () => {
    const sandbox = createSandbox();
    const res = spawnSync('bash', [sandbox.deployScript, sandbox.releaseDir], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${sandbox.binDir}:${process.env.PATH ?? ''}`,
        EDUTRACK_OPS_CONFIG_DIRECTORY: sandbox.configDir,
        EDUTRACK_OPS_TELEMETRY_TEST_MODE: '1',
        EDUTRACK_OPS_TELEMETRY_TEST_ROOT: sandbox.root,
        EDUTRACK_OPS_CONFIG_AGENT_SMOKE_CLIENT: sandbox.smokeClient,
        EDUTRACK_OPS_SYSTEMD_RUN_BIN: join(sandbox.binDir, 'systemd-run')
      }
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`CONFIG_AGENT_RELEASE_ACTIVE release=${releaseSha}`);

    const log = readFileSync(sandbox.logFile, 'utf8');
    expect(log).toContain('http://127.0.0.1:3100/healthz');
    expect(log).not.toContain('https://man.thienuy.edu.vn/healthz');

    expect(readFileSync(join(sandbox.configDir, 'api.env'), 'utf8')).toContain(
      'OPS_TELEMETRY_INGEST_URL=https://man.thienuy.edu.vn/api/v1/ingest/server'
    );
    expect(readFileSync(join(sandbox.configDir, 'web.env'), 'utf8')).toContain(
      'VITE_OPS_BROWSER_INGEST_URL=https://man.thienuy.edu.vn/api/v1/ingest/browser'
    );
  });

  it('passes independent server and browser ingest URLs without cross-overwriting', () => {
    const sandbox = createSandbox();
    const res = spawnSync(
      'bash',
      [
        sandbox.deployScript,
        '--server-ingest-url',
        'https://vps.thienuy.edu.vn/api/v1/ingest/server',
        sandbox.releaseDir
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${sandbox.binDir}:${process.env.PATH ?? ''}`,
          EDUTRACK_OPS_CONFIG_DIRECTORY: sandbox.configDir,
          EDUTRACK_OPS_TELEMETRY_TEST_MODE: '1',
          EDUTRACK_OPS_TELEMETRY_TEST_ROOT: sandbox.root,
          EDUTRACK_OPS_CONFIG_AGENT_SMOKE_CLIENT: sandbox.smokeClient,
          EDUTRACK_OPS_SYSTEMD_RUN_BIN: join(sandbox.binDir, 'systemd-run')
        }
      }
    );
    expect(res.status, res.stderr).toBe(0);

    expect(readFileSync(join(sandbox.configDir, 'api.env'), 'utf8')).toContain(
      'OPS_TELEMETRY_INGEST_URL=https://vps.thienuy.edu.vn/api/v1/ingest/server'
    );
    expect(readFileSync(join(sandbox.configDir, 'web.env'), 'utf8')).toContain(
      'OPS_TELEMETRY_INGEST_URL=https://vps.thienuy.edu.vn/api/v1/ingest/server'
    );
    expect(readFileSync(join(sandbox.configDir, 'web.env'), 'utf8')).toContain(
      'VITE_OPS_BROWSER_INGEST_URL=https://man.thienuy.edu.vn/api/v1/ingest/browser'
    );
  });

  it('supports --dry-run without running installers, systemctl, or modifying env files', () => {
    const sandbox = createSandbox();
    const beforeApi = readFileSync(join(sandbox.configDir, 'api.env'), 'utf8');
    const res = spawnSync(
      'bash',
      [
        sandbox.deployScript,
        '--dry-run',
        '--server-ingest-url',
        'https://vps.thienuy.edu.vn/api/v1/ingest/server',
        sandbox.releaseDir
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${sandbox.binDir}:${process.env.PATH ?? ''}`,
          EDUTRACK_OPS_CONFIG_DIRECTORY: sandbox.configDir,
          EDUTRACK_OPS_TELEMETRY_TEST_MODE: '1',
          EDUTRACK_OPS_TELEMETRY_TEST_ROOT: sandbox.root,
          EDUTRACK_OPS_CONFIG_AGENT_SMOKE_CLIENT: sandbox.smokeClient
        }
      }
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`DEPLOY_DRY_RUN release=${releaseSha}`);
    expect(res.stdout).toContain('health_smoke_url=http://127.0.0.1:3100/healthz');
    expect(res.stdout).toContain('DRY_RUN_DIFF file=api.env action=add key=OPS_TELEMETRY_INGEST_URL');
    expect(readFileSync(join(sandbox.configDir, 'api.env'), 'utf8')).toBe(beforeApi);
  });
});
