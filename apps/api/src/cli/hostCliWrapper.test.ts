import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const wrapper = fileURLToPath(new URL('../../scripts/edutrack-ops.sh', import.meta.url));
const testModePolicy = fileURLToPath(new URL('../../scripts/edutrack-ops-test-mode-policy.sh', import.meta.url));

type Fixture = { root: string; cli: string; systemdRun: string };

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'edutrack-ops-cli-test-'));
  const cli = join(root, 'current/apps/api/dist/bin/edutrack-ops-cli');
  const systemdRun = join(root, 'stubs/systemd-run');
  mkdirSync(join(cli, '..'), { recursive: true });
  mkdirSync(join(root, 'installed/etc/edutrack-ops/credentials'), { recursive: true });
  mkdirSync(join(systemdRun, '..'), { recursive: true });
  writeFileSync(join(root, 'installed/etc/edutrack-ops/api.env'), '# isolated test fixture\n');
  writeFileSync(cli, '#!/usr/bin/env bash\nexit 0\n');
  chmodSync(cli, 0o755);
  const stub = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `printf '<%q>' "$@" >> "$EDUTRACK_OPS_CLI_TEST_ROOT/systemd-run-args.log"`,
    `printf '\\n' >> "$EDUTRACK_OPS_CLI_TEST_ROOT/systemd-run-args.log"`,
    `env > "$EDUTRACK_OPS_CLI_TEST_ROOT/systemd-run-env.log"`
  ].join('\n');
  writeFileSync(systemdRun, `${stub}\n`);
  chmodSync(systemdRun, 0o755);
  return { root, cli, systemdRun };
}

function runCli(
  input: Fixture,
  args: string[],
  options: { tty?: boolean; sudoUser?: string } = {}
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('bash', [wrapper, ...args], {
    env: {
      ...process.env,
      EDUTRACK_OPS_CLI_TEST_MODE: '1',
      EDUTRACK_OPS_CLI_TEST_ROOT: input.root,
      EDUTRACK_OPS_CLI_TEST_SYSTEMD_RUN: input.systemdRun,
      ...(options.tty ? { EDUTRACK_OPS_CLI_TEST_TTY: '1' } : {}),
      ...(options.sudoUser ? { SUDO_USER: options.sudoUser } : {}),
      OPS_DATABASE_URL: 'DO_NOT_FORWARD_SENTINEL',
      OPS_SECRET_DIRECTORY: '/caller/secret/directory'
    },
    encoding: 'utf8'
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function log(input: Fixture): string {
  return readFileSync(join(input.root, 'systemd-run-args.log'), 'utf8');
}

describe('edutrack-ops host wrapper', () => {
  it('rejects test-mode routing for the privileged production wrapper', () => {
    const wrapperSource = readFileSync(wrapper, 'utf8');
    expect(wrapperSource).toContain('ops_cli_test_mode_allowed "$TEST_MODE" "$EUID"');

    const decide = (mode: string, effectiveUid: string) =>
      spawnSync(
        'bash',
        [
          '-c',
          'source "$1"; ops_cli_test_mode_allowed "$2" "$3"',
          'policy-test',
          testModePolicy,
          mode,
          effectiveUid
        ],
        { encoding: 'utf8' }
      ).status;

    expect(decide('1', '0')).toBe(1);
    expect(decide('1', '1000')).toBe(0);
    expect(decide('2', '1000')).toBe(1);
  });

  it('runs flags with API environment and only its database credential', () => {
    const s = fixture();
    try {
      expect(runCli(s, ['flags', 'list'], { sudoUser: 'ops.operator' }).status).toBe(0);
      expect(runCli(s, ['flags', 'set', 'workflow_write', 'off', '--reason', 'change-42']).status).toBe(0);
      const args = log(s);
      expect(args).toContain('<--wait>');
      expect(args).toContain('<--pipe>');
      expect(args).toContain('<--service-type=oneshot>');
      expect(args).toContain(
        `<--property=EnvironmentFile=${join(s.root, 'installed/etc/edutrack-ops/api.env')}>`
      );
      expect(args).not.toContain('OPS_SECRET_DIRECTORY=%d');
      expect(args).not.toContain('OPS_SECRET_DIRECTORY=');
      expect(args).not.toContain('%d');
      expect(args).toContain('<--property=Environment=SUDO_USER=ops.operator>');
      expect(args).toContain(
        `<--property=LoadCredential=ops-database-url:${join(s.root, 'installed/etc/edutrack-ops/credentials/ops-database-url')}>`
      );
      expect(args).not.toContain('ops-mfa-encryption-key');
      expect(args).toContain(`<${s.cli}><flags><list>`);
      expect(args).toContain(`<${s.cli}><flags><set><workflow_write><off><--reason><change-42>`);
      const environment = readFileSync(join(s.root, 'systemd-run-env.log'), 'utf8');
      expect(environment).not.toContain('DO_NOT_FORWARD_SENTINEL');
      expect(environment).not.toContain('/caller/secret/directory');
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it('loads the freeze verifier credential for status', () => {
    const s = fixture();
    try {
      expect(runCli(s, ['freeze', 'status', '--live']).status).toBe(0);
      const args = log(s);
      expect(args).toContain(
        `<--property=LoadCredential=ops-database-url:${join(s.root, 'installed/etc/edutrack-ops/credentials/ops-database-url')}>`
      );
      expect(args).toContain(
        `<--property=LoadCredential=platform-verifier-database-url:${join(s.root, 'installed/etc/edutrack-ops/credentials/platform-verifier-database-url')}>`
      );
      expect(args).toContain(`<${s.cli}><freeze><status><--live>`);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it('loads the freeze write credential and run directory access for mutations', () => {
    const s = fixture();
    try {
      expect(runCli(s, ['freeze', 'on', '--reason', 'incident-42']).status).toBe(0);
      const args = log(s);
      expect(args).toContain('<--property=ReadWritePaths=/run/edutrack-ops>');
      expect(args).toContain(
        `<--property=LoadCredential=ops-freeze-operator-database-url:${join(s.root, 'installed/etc/edutrack-ops/credentials/ops-freeze-operator-database-url')}>`
      );
      expect(args).toContain(
        '<--property=Environment=OPS_FREEZE_VERIFIER_URL_REFERENCE=platform-verifier-database-url\\ OPS_FREEZE_OPERATOR_URL_REFERENCE=ops-freeze-operator-database-url>'
      );
      expect(args).not.toContain('OPS_SECRET_DIRECTORY=');
      expect(args).not.toContain('%d');
      expect(args).toContain(`<${s.cli}><freeze><on><--reason><incident-42>`);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it('uses a PTY for interactive TOTP enrollment and never puts the code in argv', () => {
    const s = fixture();
    try {
      expect(runCli(s, ['totp-enroll', '--auth-uid', 'staff-42'], { tty: true }).status).toBe(0);
      const args = log(s);
      expect(args).toContain('<--pty>');
      expect(args).not.toContain('<--pipe>');
      expect(args).toContain(
        `<--property=LoadCredential=ops-mfa-encryption-key:${join(s.root, 'installed/etc/edutrack-ops/credentials/ops-mfa-encryption-key')}>`
      );
      expect(args).toContain(
        `<--property=LoadCredential=ops-platform-totp-enroller-database-url:${join(s.root, 'installed/etc/edutrack-ops/credentials/ops-platform-totp-enroller-database-url')}>`
      );
      expect(args).toContain(`<${s.cli}><totp-enroll><--auth-uid><staff-42>`);
      expect(args).not.toContain('DO_NOT_FORWARD_SENTINEL');
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it('requires a TTY for TOTP and rejects commands outside the host allowlist', () => {
    const s = fixture();
    try {
      expect(runCli(s, ['totp-enroll', '--auth-uid', 'staff-42']).status).toBe(2);
      expect(runCli(s, ['unknown-command']).status).toBe(2);
      expect(() => log(s)).toThrow();
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});
