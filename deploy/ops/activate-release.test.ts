import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const activate = fileURLToPath(new URL('./activate-release.sh', import.meta.url));
const manifestTool = fileURLToPath(new URL('./release-manifest.mjs', import.meta.url));
const internalCliRunner = fileURLToPath(
  new URL('../../apps/api/scripts/edutrack-ops-cli.sh', import.meta.url)
);

const CORE_UNITS = [
  'edutrack-ops-api.service',
  'edutrack-ops-web.service',
  'edutrack-ops-collector.service',
  'edutrack-ops-collector-failed@.service',
  'edutrack-ops-processor.service',
  'edutrack-ops-notifier.service',
  'edutrack-ops-sql-worker.service',
  'edutrack-ops-migrate.service'
];
const API_CREDENTIALS = [
  'ops-database-url',
  'ops-session-pepper',
  'ops-rate-limit-pepper',
  'ops-auth-session-pepper',
  'ops-mfa-encryption-key',
  'ops-password-fingerprint-pepper',
  'ops-legacy-monitoring-hmac',
  'browser-context-edutrack-v1',
  'config-agent-protocol-hmac',
  'ops-telemetry-hmac',
  'platform-verifier-database-url'
] as const;
const INGEST_UNIT = 'edutrack-ops-ingest.service';
const MAN_VHOST = 'man.thienuy.edu.vn-api.conf';
const RETIRED_FLAG = '/etc/edutrack-ops/man-retired';
const INCLUDE_LINE = 'include /etc/nginx/edutrack-freeze.d/*.conf;';
const ROUTING = `server {
  server_name man.thienuy.edu.vn;
  ${INCLUDE_LINE}
  location ^~ /api/v1/ { proxy_pass http://127.0.0.1:3100; }
  location = /api/zalo-bot/webhook { proxy_pass http://127.0.0.1:3101; }
  location = /api/session { return 410; }
  location / { proxy_pass http://127.0.0.1:3101; }
}
`;
const SECRET = 'SECRET_SENTINEL';

type Topology = {
  units: string[];
  sockets?: string[];
  nginx: {
    vhosts: Array<{ name: string; file: string; serverNames: string[]; retiredFlag?: string }>;
    externalVhosts: Array<{ serverNames: string[] }>;
  };
  listeners: Array<{ unit: string; port: number }>;
  binLinks?: Array<{ from: string; to: string }>;
  freezeFloor?: true;
};

function topology(extra: Partial<Topology> = {}): Topology {
  return {
    units: [...CORE_UNITS],
    nginx: {
      vhosts: [
        {
          name: 'man',
          file: MAN_VHOST,
          serverNames: ['man.thienuy.edu.vn'],
          retiredFlag: RETIRED_FLAG
        }
      ],
      externalVhosts: [{ serverNames: ['vps.thienuy.edu.vn'] }]
    },
    listeners: [
      { unit: 'edutrack-ops-api.service', port: 3100 },
      { unit: 'edutrack-ops-web.service', port: 3101 }
    ],
    ...extra
  };
}

function fixtureRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), 'edutrack-ops-release-test-activate-'));
  mkdirSync(join(directory, 'releases'), { recursive: true });
  mkdirSync(join(directory, 'stubs'), { recursive: true });
  mkdirSync(join(directory, 'host'), { recursive: true });
  writeFileSync(
    join(directory, 'host', 'edutrack-ops-safe-log.conf'),
    "log_format ops_safe '$status';\n"
  );
  return directory;
}

function executable(path: string, body: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\nset -uo pipefail\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const FREEZE_CLI = `
ROOT="$EDUTRACK_OPS_RELEASE_TEST_ROOT"
printf '%s\\n' "$*" >> "$ROOT/cli-argv.log"
env >> "$ROOT/cli-env.log"
LOCK="$ROOT/installed/run/activate.lock"
if flock -n "$LOCK" true 2>/dev/null; then echo free >> "$ROOT/cli-lock.log"; else echo held >> "$ROOT/cli-lock.log"; fi
: "\${CREDENTIALS_DIRECTORY:?CREDENTIALS_DIRECTORY is required}"
[[ "$CREDENTIALS_DIRECTORY" == /* ]] || exit 1
OPS_SECRET_DIRECTORY="$CREDENTIALS_DIRECTORY"
export OPS_SECRET_DIRECTORY
: "\${OPS_DATABASE_URL_REFERENCE:?OPS_DATABASE_URL_REFERENCE is required}"
[ -f "$OPS_SECRET_DIRECTORY/$OPS_DATABASE_URL_REFERENCE" ] || exit 1
: "\${OPS_FREEZE_VERIFIER_URL_REFERENCE:?OPS_FREEZE_VERIFIER_URL_REFERENCE is required}"
[ -f "$OPS_SECRET_DIRECTORY/$OPS_FREEZE_VERIFIER_URL_REFERENCE" ] || exit 1
[ ! -f "$ROOT/freeze-exit" ] || exit "$(cat "$ROOT/freeze-exit")"
n=$(( $(cat "$ROOT/freeze-count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$ROOT/freeze-count"
line="$(sed -n "\${n}p" "$ROOT/freeze-sequence")"
[ -n "$line" ] || line="$(tail -n 1 "$ROOT/freeze-sequence")"
printf '%s\\n' "$line"
`;

function makeRelease(
  root: string,
  sha: string,
  topo: Topology | null,
  options: { cli?: boolean; cliRunner?: boolean } = {}
): string {
  const release = join(root, 'releases', sha);
  for (const file of [
    'apps/api/dist/apps/api/src/runtime/main.js',
    'apps/api/dist/bin/edutrack-ops',
    'apps/api/dist/bin/edutrack-ops-test-mode-policy.sh',
    'apps/api/dist/bin/edutrack-ops-cli',
    'apps/notifier/dist/apps/notifier/src/runtime/main.js',
    'apps/notifier/dist/apps/notifier/src/runtime/opsAlertVerifierMain.js',
    'apps/processor/dist/apps/processor/src/runtime/main.js',
    'apps/sql-worker/dist/apps/sql-worker/src/index.js',
    'apps/web/dist/server/web-entry.js',
    'apps/web/dist/server/collector-entry.js',
    'apps/web/dist/server/failsafe-entry.js'
  ]) {
    mkdirSync(join(release, file, '..'), { recursive: true });
    writeFileSync(join(release, file), `// ${file}\n`);
  }
  const units = new Set([...CORE_UNITS, ...(topo?.units ?? [])]);
  const sockets = new Set(topo?.sockets ?? []);
  for (const unit of [...units, ...sockets]) {
    mkdirSync(join(release, 'deploy/ops/systemd'), { recursive: true });
    writeFileSync(join(release, 'deploy/ops/systemd', unit), `[Unit]\nDescription=${unit} ${sha.slice(0, 4)}\n`);
  }
  mkdirSync(join(release, 'deploy/ops/nginx'), { recursive: true });
  writeFileSync(join(release, 'deploy/ops/nginx', MAN_VHOST), ROUTING);
  if (topo) {
    writeFileSync(join(release, 'deploy/ops/release-topology.json'), `${JSON.stringify(topo, null, 2)}\n`);
  }
  if (options.cliRunner) {
    const runnerPath = join(release, 'apps/api/dist/bin/edutrack-ops-cli');
    const cliEntry = join(release, 'apps/api/dist/apps/api/src/cli/ops.js');
    writeFileSync(runnerPath, readFileSync(internalCliRunner));
    chmodSync(runnerPath, 0o755);
    mkdirSync(join(cliEntry, '..'), { recursive: true });
    writeFileSync(
      cliEntry,
      `const fs = require('node:fs');
const path = require('node:path');
const root = process.env.EDUTRACK_OPS_RELEASE_TEST_ROOT;
fs.appendFileSync(path.join(root, 'cli-entrypoint-path.log'), process.argv[1] + '\\n');
fs.appendFileSync(path.join(root, 'cli-argv.log'), process.argv.slice(2).join(' ') + '\\n');
const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
if (!credentialDirectory || !path.isAbsolute(credentialDirectory)) process.exit(1);
process.env.OPS_SECRET_DIRECTORY = credentialDirectory;
fs.appendFileSync(path.join(root, 'cli-env.log'), Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n') + '\\n');
const secretDirectory = process.env.OPS_SECRET_DIRECTORY;
if (!secretDirectory || !process.env.OPS_DATABASE_URL_REFERENCE || !process.env.OPS_FREEZE_VERIFIER_URL_REFERENCE) process.exit(1);
if (!fs.existsSync(path.join(secretDirectory, process.env.OPS_DATABASE_URL_REFERENCE)) || !fs.existsSync(path.join(secretDirectory, process.env.OPS_FREEZE_VERIFIER_URL_REFERENCE))) process.exit(1);
if (fs.existsSync(path.join(root, 'freeze-exit'))) process.exit(Number(fs.readFileSync(path.join(root, 'freeze-exit'), 'utf8')));
const countFile = path.join(root, 'freeze-count');
const count = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8') : '0') + 1;
fs.writeFileSync(countFile, String(count) + '\\n');
const sequence = fs.readFileSync(path.join(root, 'freeze-sequence'), 'utf8').trim().split('\\n');
process.stdout.write((sequence[count - 1] || sequence.at(-1) || '') + '\\n');
`
    );
  } else if (options.cli) {
    executable(join(release, 'apps/api/dist/bin/edutrack-ops-cli'), FREEZE_CLI);
  }
  for (const link of topo?.binLinks ?? []) {
    executable(join(release, link.to), 'exit 0');
  }
  const generated = spawnSync(process.execPath, [manifestTool, 'generate', release], {
    encoding: 'utf8'
  });
  if (generated.status !== 0) throw new Error(generated.stderr);
  const digest = createHash('sha256')
    .update(`${JSON.stringify(JSON.parse(readFileSync(join(release, '.release-manifest.json'), 'utf8')))}\n`)
    .digest('hex');
  writeFileSync(
    join(release, '.release-source.json'),
    `${JSON.stringify({ gitSha: sha, treeSha: 'b'.repeat(40), manifestDigest: digest })}\n`
  );
  return release;
}

function nginxConfig(
  blocks: Array<{ names: string[]; include: boolean; proxy?: boolean }>
): string {
  return `${blocks
    .map(
      (block) =>
        `server {\n  listen 443 ssl;\n  server_name ${block.names.join(' ')};\n${
          block.include ? `  ${INCLUDE_LINE}\n` : ''
        }  location / { ${block.proxy === false ? 'return 308 https://x;' : 'proxy_pass http://127.0.0.1:3101;'} }\n}\n`
    )
    .join('')}`;
}

const GOOD_NGINX = nginxConfig([
  { names: ['man.thienuy.edu.vn'], include: true },
  { names: ['vps.thienuy.edu.vn'], include: true }
]);

type Setup = {
  root: string;
  prev: string;
  next: string;
};

function setup(options: {
  previous?: Topology | null;
  target: Topology;
  previousCli?: boolean;
  targetCli?: boolean;
  previousCliRunner?: boolean;
  targetCliRunner?: boolean;
  active?: string[];
  freeze?: string[];
  fence?: boolean;
  credential?: boolean;
  nginxT?: string;
  /** Effective `nginx -T` output after the Nth `nginx -s reload` (index = reloads so far; 0 = before any). */
  nginxTByReload?: Record<number, string>;
  systemctlExtra?: string;
}): Setup {
  const root = fixtureRoot();
  const prevSha = 'a'.repeat(40);
  const nextSha = 'c'.repeat(40);
  const previousTopo = options.previous === undefined ? topology() : options.previous;
  const prev = makeRelease(root, prevSha, previousTopo, {
    cli: options.previousCli,
    cliRunner: options.previousCliRunner
  });
  const next = makeRelease(root, nextSha, options.target, {
    cli: options.targetCli,
    cliRunner: options.targetCliRunner
  });
  symlinkSync(prev, join(root, 'current'));
  mkdirSync(join(root, 'installed/systemd'), { recursive: true });
  mkdirSync(join(root, 'installed/nginx'), { recursive: true });
  mkdirSync(join(root, 'installed/run'), { recursive: true });
  const apiConfig = join(root, 'installed/etc/edutrack-ops');
  mkdirSync(join(apiConfig, 'credentials'), { recursive: true });
  writeFileSync(
    join(apiConfig, 'api.env'),
    'OPS_DATABASE_URL_REFERENCE=ops-database-url\nOPS_FREEZE_VERIFIER_URL_REFERENCE=platform-verifier-database-url\n'
  );
  for (const credential of API_CREDENTIALS) {
    if (credential !== 'ops-database-url' || options.credential !== false) {
      writeFileSync(join(apiConfig, 'credentials', credential), 'test credential ' + SECRET + '\n');
    }
  }
  if (options.target.freezeFloor) {
    for (const vhost of previousTopo?.nginx.vhosts ?? []) {
      writeFileSync(
        join(root, 'installed/nginx', vhost.file),
        readFileSync(join(prev, 'deploy/ops/nginx', vhost.file))
      );
    }
  }
  if (options.fence !== undefined) {
    mkdirSync(join(root, 'installed/nginx-freeze.d'), { recursive: true });
    if (options.fence) writeFileSync(join(root, 'installed/nginx-freeze.d/00-freeze.conf'), 'return 503;\n');
  }
  writeFileSync(join(root, 'freeze-sequence'), `${(options.freeze ?? ['off']).join('\n')}\n`);
  writeFileSync(join(root, 'active.txt'), `${(options.active ?? []).join('\n')}\n`);
  writeFileSync(join(root, 'nginx-T.txt'), options.nginxT ?? GOOD_NGINX);
  writeFileSync(join(root, 'nginx-T-rollback.txt'), GOOD_NGINX);
  for (const [count, text] of Object.entries(options.nginxTByReload ?? {})) {
    writeFileSync(join(root, `nginx-T-${count}.txt`), text);
  }
  executable(
    join(root, 'stubs/systemctl'),
    `printf '%s\\n' "$*" >> "$EDUTRACK_OPS_RELEASE_TEST_ROOT/calls.log"
printf '<%q>' "$@" >> "$EDUTRACK_OPS_RELEASE_TEST_ROOT/systemctl-args.log"
printf '\\n' >> "$EDUTRACK_OPS_RELEASE_TEST_ROOT/systemctl-args.log"
case "$1" in
  verify) exit 0;;
  is-active) grep -qx "$3" "$EDUTRACK_OPS_RELEASE_TEST_ROOT/active.txt" && exit 0 || exit 1;;
esac
${options.systemctlExtra ?? ''}
exit 0`
  );
  executable(
    join(root, 'stubs/nginx'),
    `R="$EDUTRACK_OPS_RELEASE_TEST_ROOT"
printf 'nginx %s\\n' "$*" >> "$R/calls.log"
n=$(cat "$R/reload-count" 2>/dev/null || echo 0)
case "$1" in
  -s) [ "$2" = reload ] && echo $((n + 1)) > "$R/reload-count";;
  -T) if [ "$(basename "$(readlink "$R/current" 2>/dev/null || true)")" = aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ] && [ "$n" = 1 ]; then cat "$R/nginx-T-rollback.txt"; elif [ -f "$R/nginx-T-$n.txt" ]; then cat "$R/nginx-T-$n.txt"; else cat "$R/nginx-T.txt"; fi;;
esac
exit 0`
  );
  executable(
    join(root, 'stubs/systemd-run'),
    `args="$*"
test_root=''
environment_file=''
declare -a credentials=()
while (($#)); do
  case "$1" in
    --property=Environment=EDUTRACK_OPS_RELEASE_TEST_ROOT=*) test_root="\${1#*=Environment=EDUTRACK_OPS_RELEASE_TEST_ROOT=}" ;;
    --property=EnvironmentFile=*) environment_file="\${1#*=EnvironmentFile=}" ;;
    --property=LoadCredential=*) credentials+=("\${1#*=LoadCredential=}") ;;
    --*) ;;
    *) command="$1"; shift; break ;;
  esac
  shift
done
[ -n "$test_root" ] || exit 90
printf '%s\\n' "$args" >> "$test_root/systemd-run.log"
env >> "$test_root/systemd-run-env.log"
[ "$environment_file" = "$test_root/installed/etc/edutrack-ops/api.env" ] || exit 91
[ ! -f "$test_root/probe-timeout" ] || exit 124
set -a
. "$environment_file"
set +a
mkdir -p "$test_root/credential-directory"
for credential in "\${credentials[@]}"; do
  name="\${credential%%:*}"
  source="\${credential#*:}"
  [ "$source" = "$test_root/installed/etc/edutrack-ops/credentials/$name" ] || exit 92
  [ -f "$source" ] || exit 93
  cp -- "$source" "$test_root/credential-directory/$name" || exit 94
done
export CREDENTIALS_DIRECTORY="$test_root/credential-directory"
unset OPS_SECRET_DIRECTORY
export EDUTRACK_OPS_RELEASE_TEST_ROOT="$test_root"
exec "$command" "$@"`
  );
  return { root, prev, next };
}

function runActivate(
  s: Setup,
  args: string[] = ['c'.repeat(40)],
  extraEnv: Record<string, string> = {}
): { status: number | null; stdout: string; stderr: string; calls: string } {
  const result = spawnSync('bash', [activate, ...args], {
    env: {
      ...process.env,
      ...extraEnv,
      EDUTRACK_OPS_RELEASE_TEST_MODE: '1',
      EDUTRACK_OPS_RELEASE_TEST_ROOT: s.root,
      EDUTRACK_OPS_TEST_SYSTEMCTL: join(s.root, 'stubs/systemctl'),
      EDUTRACK_OPS_TEST_NGINX: join(s.root, 'stubs/nginx'),
      EDUTRACK_OPS_TEST_NGINX_LOG_FORMAT: join(s.root, 'host', 'edutrack-ops-safe-log.conf'),
      EDUTRACK_OPS_TEST_SYSTEMD_RUN: join(s.root, 'stubs/systemd-run')
    },
    encoding: 'utf8'
  });
  const callsPath = join(s.root, 'calls.log');
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: existsSync(callsPath) ? readFileSync(callsPath, 'utf8') : ''
  };
}

const read = (path: string) => readFileSync(path, 'utf8');
const reloads = (calls: string) => calls.split('\n').filter((line) => line === 'nginx -s reload').length;

describe('topology-driven activate-release', () => {
  it('installs and starts socket-activated runtime units without directly starting their service', () => {
    const socket = 'edutrack-ops-alert-verifier.socket';
    const verifier = 'edutrack-ops-alert-verifier.service';
    const directory = 'edutrack-ops-alert-verifier-directory.service';
    const target = topology({
      units: [...CORE_UNITS, verifier, directory],
      sockets: [socket]
    });
    const s = setup({ previous: topology(), target });
    const result = runActivate(s);

    expect(result.status).toBe(0);
    expect(result.calls).toContain(`enable --now ${socket}`);
    expect(result.calls).not.toContain(`enable --now ${verifier}`);
    expect(result.calls).not.toContain(`enable --now ${directory}`);
    expect(read(join(s.root, 'installed/systemd', socket))).toContain('Description');
    expect(read(join(s.root, 'installed/systemd', verifier))).toContain('Description');
  });

  it('activates a topology release from a legacy release without passing empty systemd names', () => {
    const socket = 'edutrack-ops-alert-verifier.socket';
    const target = topology({
      units: [
        ...CORE_UNITS,
        'edutrack-ops-alert-verifier.service',
        'edutrack-ops-alert-verifier-directory.service'
      ],
      sockets: [socket]
    });
    const s = setup({ previous: null, target });

    const result = runActivate(s);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('RELEASE_ACTIVATED');
    expect(read(join(s.root, 'systemctl-args.log'))).not.toContain("<''>");
    expect(result.calls).toContain(`enable --now ${socket}`);
  });

  it('does not pass empty systemd names while rolling back a legacy topology activation', () => {
    const socket = 'edutrack-ops-alert-verifier.socket';
    const target = topology({
      units: [
        ...CORE_UNITS,
        'edutrack-ops-alert-verifier.service',
        'edutrack-ops-alert-verifier-directory.service'
      ],
      sockets: [socket]
    });
    const s = setup({
      previous: null,
      target,
      systemctlExtra: `case "$*" in "restart edutrack-ops-sql-worker.service") exit 9;; esac`
    });

    const result = runActivate(s);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('RELEASE_ACTIVATION_SERVICE_FAILED');
    expect(readlinkSync(join(s.root, 'current'))).toBe(s.prev);
    expect(read(join(s.root, 'systemctl-args.log'))).not.toContain("<''>");
  });

  it('preserves socket handling when both releases have the same topology', () => {
    const socket = 'edutrack-ops-alert-verifier.socket';
    const sameTopology = topology({
      units: [
        ...CORE_UNITS,
        'edutrack-ops-alert-verifier.service',
        'edutrack-ops-alert-verifier-directory.service'
      ],
      sockets: [socket]
    });
    const s = setup({ previous: sameTopology, target: sameTopology, active: [socket] });

    const result = runActivate(s);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('RELEASE_ACTIVATED');
    expect(result.calls).toContain(`restart ${socket}`);
    expect(result.calls).not.toContain(`enable --now ${socket}`);
    expect(read(join(s.root, 'systemctl-args.log'))).not.toContain("<''>");
  });

  it('installs units declared by target topology and stops units only in current topology', () => {
    const withIngest = topology({ units: [...CORE_UNITS, INGEST_UNIT] });
    const forward = setup({ previous: topology(), target: withIngest });
    const forwardResult = runActivate(forward);
    expect(forwardResult.status).toBe(0);
    expect(forwardResult.calls).toContain(`enable --now ${INGEST_UNIT}`);
    expect(read(join(forward.root, 'installed/systemd', INGEST_UNIT))).toContain('Description');

    const backward = setup({ previous: withIngest, target: topology(), active: [INGEST_UNIT] });
    const backwardResult = runActivate(backward);
    expect(backwardResult.status).toBe(0);
    expect(backwardResult.calls).toContain(`disable --now ${INGEST_UNIT}`);
  });

  it('rolls back new units and restores previous vhost files, removing vhosts not in previous topology', () => {
    const extraVhost = { name: 'extra', file: 'extra.conf', serverNames: ['extra.example'] };
    const target = topology({
      units: [...CORE_UNITS, INGEST_UNIT],
      nginx: { ...topology().nginx, vhosts: [...topology().nginx.vhosts, extraVhost] }
    });
    const s = setup({
      previous: topology(),
      target,
      systemctlExtra: `case "$*" in "restart edutrack-ops-sql-worker.service") exit 9;; esac`
    });
    writeFileSync(join(s.next, 'deploy/ops/nginx/extra.conf'), 'server { server_name extra.example; }\n');
    writeFileSync(join(s.root, 'installed/nginx', MAN_VHOST), 'old-man-vhost\n');
    // rebuild manifest after adding the extra vhost asset
    spawnSync(process.execPath, [manifestTool, 'generate', s.next]);
    const digest = createHash('sha256')
      .update(`${JSON.stringify(JSON.parse(read(join(s.next, '.release-manifest.json'))))}\n`)
      .digest('hex');
    writeFileSync(
      join(s.next, '.release-source.json'),
      `${JSON.stringify({ gitSha: 'c'.repeat(40), treeSha: 'b'.repeat(40), manifestDigest: digest })}\n`
    );
    const result = runActivate(s);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('RELEASE_ACTIVATION_SERVICE_FAILED');
    expect(read(join(s.root, 'installed/nginx', MAN_VHOST))).toBe('old-man-vhost\n');
    expect(existsSync(join(s.root, 'installed/nginx/extra.conf'))).toBe(false);
    expect(readlinkSync(join(s.root, 'current'))).toBe(s.prev);
    expect(result.calls).toContain(`disable --now ${INGEST_UNIT}`);
  });

  it('never writes or deletes the freeze fence directory', () => {
    const s = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      freeze: ['on']
    });
    const fenceFile = join(s.root, 'installed/nginx-freeze.d/00-freeze.conf');
    const before = read(fenceFile);
    expect(runActivate(s).status).toBe(0);
    expect(read(fenceFile)).toBe(before);
    // rollback path
    const failing = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      freeze: ['on'],
      systemctlExtra: `case "$*" in "restart edutrack-ops-api.service") exit 9;; esac`
    });
    const failingFile = join(failing.root, 'installed/nginx-freeze.d/00-freeze.conf');
    const failingBefore = read(failingFile);
    expect(runActivate(failing).status).toBe(1);
    expect(read(failingFile)).toBe(failingBefore);
  });

  it('refuses when DB freeze flag is on and fence dir is empty', () => {
    const s = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: false,
      freeze: ['on']
    });
    const result = runActivate(s);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('FREEZE_FENCE_MISSING');
    expect(readlinkSync(join(s.root, 'current'))).toBe(s.prev);
    expect(reloads(result.calls)).toBe(0);
  });

  it('decides only on a live read, never on the cache file or an assume flag', () => {
    const s = setup({
      previous: topology({ freezeFloor: true }),
      previousCli: true,
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: false
    });
    writeFileSync(join(s.root, 'installed/run/freeze-state'), 'off\n');
    writeFileSync(join(s.root, 'freeze-exit'), '7');
    const result = runActivate(s);
    expect(result.status).toBe(5);
    expect(result.stderr).toContain('FREEZE_STATE_UNKNOWN');
    expect(read(join(s.root, 'systemd-run.log'))).toContain(
      join(s.prev, 'apps/api/dist/bin/edutrack-ops-cli') + ' freeze status --live'
    );
    expect(reloads(result.calls)).toBe(0);
    const assume = runActivate(s, ['--assume-no-freeze']);
    expect(assume.status).not.toBe(0);
    expect(assume.stderr).toContain('RELEASE_SHA_INVALID');
  });

  it('stops when freeze turns on between preflight and reload', () => {
    const s = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: false,
      freeze: ['off', 'on']
    });
    const result = runActivate(s);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('FREEZE_FENCE_MISSING');
    expect(read(join(s.root, 'freeze-count'))).toBe('2\n');
    expect(reloads(result.calls)).toBe(0);
    expect(readlinkSync(join(s.root, 'current'))).toBe(s.prev);
  });

  it('bootstrap before floor reads freeze live via the target release CLI without leaking the credential', () => {
    const s = setup({
      previous: topology(),
      target: topology({ freezeFloor: true }),
      targetCliRunner: true,
      fence: true,
      freeze: ['off']
    });
    const result = runActivate(s);
    expect(result.status).toBe(0);
    const log = read(join(s.root, 'systemd-run.log'));
    const targetCli = join(s.next, 'apps/api/dist/bin/edutrack-ops-cli');
    expect(log.split('\n').filter((line) => line.includes(targetCli + ' freeze status --live'))).toHaveLength(2);
    expect(read(join(s.root, 'cli-entrypoint-path.log')).trim().split('\n')).toEqual([
      join(s.next, 'apps/api/dist/apps/api/src/cli/ops.js'),
      join(s.next, 'apps/api/dist/apps/api/src/cli/ops.js')
    ]);
    expect(log).toContain('--uid=edutrack-ops-api');
    expect(log).toContain('--gid=edutrack-ops-api');
    expect(log).toContain('--property=SupplementaryGroups=edutrack-config-api edutrack-ops-sql');
    expect(log).toContain('--working-directory=' + join(s.root, 'current'));
    expect(log).toContain(
      '--property=EnvironmentFile=' + join(s.root, 'installed/etc/edutrack-ops/api.env')
    );
    expect(log).not.toContain('--property=Environment=OPS_SECRET_DIRECTORY=%d');
    expect(log).not.toContain('OPS_SECRET_DIRECTORY=');
    expect(log).not.toContain('%d');
    const systemdRunEnvironment = read(join(s.root, 'systemd-run-env.log'));
    expect(systemdRunEnvironment).toContain('PATH=/usr/bin:/bin');
    expect(
      systemdRunEnvironment
        .trim()
        .split('\n')
        .every((entry) => /^(?:PWD|SHLVL|PATH|_)=/u.test(entry))
    ).toBe(true);
    const cliEnvironment = read(join(s.root, 'cli-env.log'));
    expect(cliEnvironment).toContain('OPS_DATABASE_URL_REFERENCE=ops-database-url');
    expect(cliEnvironment).toContain(
      'OPS_FREEZE_VERIFIER_URL_REFERENCE=platform-verifier-database-url'
    );
    expect(cliEnvironment).toContain('OPS_SECRET_DIRECTORY=' + join(s.root, 'credential-directory'));
    expect(cliEnvironment).toContain('CREDENTIALS_DIRECTORY=' + join(s.root, 'credential-directory'));
    for (const credential of API_CREDENTIALS) {
      expect(log).toContain(
        'LoadCredential=' +
          credential +
          ':' +
          join(s.root, 'installed/etc/edutrack-ops/credentials', credential)
      );
    }
    for (const text of [
      log,
      systemdRunEnvironment,
      read(join(s.root, 'cli-argv.log')),
      cliEnvironment,
      result.stdout,
      result.stderr,
      result.calls
    ]) {
      expect(text).not.toContain(SECRET);
    }

    const noCredential = setup({
      previous: topology(),
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      credential: false
    });
    const missing = runActivate(noCredential);
    expect(missing.status).toBe(5);
    expect(missing.stderr).toContain('FREEZE_STATE_UNKNOWN');
  });

  it('fails closed when the bounded systemd freeze probe times out', () => {
    const s = setup({
      previous: topology({ freezeFloor: true }),
      previousCli: true,
      target: topology({ freezeFloor: true }),
      targetCli: true
    });
    writeFileSync(join(s.root, 'probe-timeout'), '');

    const result = runActivate(s);

    expect(result.status).toBe(5);
    expect(result.stderr).toContain('FREEZE_STATE_UNKNOWN');
    expect(read(join(s.root, 'systemd-run.log'))).toContain('--property=TimeoutStartSec=15s');
    expect(reloads(result.calls)).toBe(0);
  });

  it('holds the activate lock for every freeze read between preflight and reload', () => {
    const s = setup({ target: topology({ freezeFloor: true }), targetCli: true, fence: true });
    expect(runActivate(s).status).toBe(0);
    expect(read(join(s.root, 'cli-lock.log')).trim().split('\n')).toEqual(['held', 'held']);
  });

  it('creates binLinks pointing at the target release and restores them on rollback', () => {
    const link = { from: '/usr/local/bin/edutrack-ops', to: 'apps/api/dist/bin/edutrack-ops' };
    const ok = setup({ target: topology({ binLinks: [link] }) });
    expect(runActivate(ok).status).toBe(0);
    expect(readlinkSync(join(ok.root, 'installed/usr/local/bin/edutrack-ops'))).toBe(
      join(ok.next, link.to)
    );

    const failing = setup({
      target: topology({ binLinks: [link] }),
      systemctlExtra: `case "$*" in "restart edutrack-ops-api.service") exit 9;; esac`
    });
    mkdirSync(join(failing.root, 'installed/usr/local/bin'), { recursive: true });
    symlinkSync('/previous/target', join(failing.root, 'installed/usr/local/bin/edutrack-ops'));
    expect(runActivate(failing).status).toBe(1);
    expect(readlinkSync(join(failing.root, 'installed/usr/local/bin/edutrack-ops'))).toBe('/previous/target');

    const fresh = setup({
      target: topology({ binLinks: [link] }),
      systemctlExtra: `case "$*" in "restart edutrack-ops-api.service") exit 9;; esac`
    });
    expect(runActivate(fresh).status).toBe(1);
    expect(existsSync(join(fresh.root, 'installed/usr/local/bin/edutrack-ops'))).toBe(false);
  });

  it('skips a vhost with retiredFlag when the flag file exists', () => {
    const s = setup({ target: topology() });
    mkdirSync(join(s.root, 'installed/etc/edutrack-ops'), { recursive: true });
    writeFileSync(join(s.root, 'installed/etc/edutrack-ops/man-retired'), '');
    expect(runActivate(s).status).toBe(0);
    expect(existsSync(join(s.root, 'installed/nginx', MAN_VHOST))).toBe(false);

    const live = setup({ target: topology() });
    expect(runActivate(live).status).toBe(0);
    expect(existsSync(join(live.root, 'installed/nginx', MAN_VHOST))).toBe(true);
  });

  it('validates the include inside every active proxying server block before reload', () => {
    const missingOne = nginxConfig([
      { names: ['man.thienuy.edu.vn'], include: true },
      { names: ['man.thienuy.edu.vn'], include: false },
      { names: ['vps.thienuy.edu.vn'], include: true }
    ]);
    const s = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      nginxT: missingOne
    });
    const result = runActivate(s);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('FREEZE_INCLUDE_MISSING');
    expect(reloads(result.calls)).toBe(0);

    const vpsMissing = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      nginxT: nginxConfig([
        { names: ['man.thienuy.edu.vn'], include: true },
        { names: ['vps.thienuy.edu.vn'], include: false }
      ])
    });
    expect(runActivate(vpsMissing).status).toBe(4);

    const redirectOnly = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      nginxT: `${nginxConfig([{ names: ['man.thienuy.edu.vn'], include: false, proxy: false }])}${GOOD_NGINX}`
    });
    expect(runActivate(redirectOnly).status).toBe(0);
  });

  it('re-validates the include after reload and rolls back with a second reload when it is gone (exit 4)', () => {
    const missingOne = nginxConfig([
      { names: ['man.thienuy.edu.vn'], include: true },
      { names: ['vps.thienuy.edu.vn'], include: false }
    ]);
    const s = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      nginxT: GOOD_NGINX, // before the first reload the candidate looks fine
      nginxTByReload: { 1: missingOne, 2: GOOD_NGINX } // after reload #1 the live config lost the include
    });
    const result = runActivate(s);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('FREEZE_INCLUDE_MISSING');
    expect(reloads(result.calls)).toBe(2);
    expect(readlinkSync(join(s.root, 'current'))).toBe(s.prev);
    expect(result.stderr).not.toContain('RELEASE_ROLLBACK_FREEZE_INCLUDE_MISSING');
  });

  it('checks the include again on the restored configuration after a post-reload rollback', () => {
    const missingOne = nginxConfig([
      { names: ['man.thienuy.edu.vn'], include: true },
      { names: ['vps.thienuy.edu.vn'], include: false }
    ]);
    const s = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      nginxT: GOOD_NGINX,
      nginxTByReload: { 1: missingOne, 2: missingOne } // rolled-back config still lacks the include
    });
    const result = runActivate(s);
    expect(result.status).toBe(4); // primary exit code is unchanged
    expect(result.stderr).toContain('FREEZE_INCLUDE_MISSING');
    expect(result.stderr).toContain('RELEASE_ROLLBACK_FREEZE_INCLUDE_MISSING');
    expect(reloads(result.calls)).toBe(2);
  });

  it('rollbackConfigWithoutFenceNeverReloads', () => {
    const s = setup({
      previous: topology(),
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      freeze: ['on'],
      systemctlExtra: `case "$*" in "restart edutrack-ops-api.service") exit 9;; esac`
    });
    writeFileSync(
      join(s.root, 'installed/nginx', MAN_VHOST),
      `server { server_name man.thienuy.edu.vn; location / { proxy_pass http://127.0.0.1:3100; } }\n`
    );

    const result = runActivate(s);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('RELEASE_ROLLBACK_FREEZE_INCLUDE_MISSING');
    expect(reloads(result.calls)).toBe(0);
    expect(read(join(s.root, 'installed/nginx', MAN_VHOST))).not.toContain(INCLUDE_LINE);
  });

  it('rollbackBelowFreezeFloorDoesNotMarkTheRestoredHandlerCompatible', () => {
    const s = setup({
      previous: topology(),
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      freeze: ['off'],
      systemctlExtra: `case "$*" in "restart edutrack-ops-api.service") exit 9;; esac`
    });

    const result = runActivate(s);

    expect(result.status).toBe(1);
    expect(readlinkSync(join(s.root, 'current'))).toBe(s.prev);
    expect(existsSync(join(s.root, 'installed/run/freeze-fence-verified'))).toBe(false);
  });

  it('does not leak a credential reference from the caller environment into the freeze CLI', () => {
    const s = setup({ target: topology({ freezeFloor: true }), targetCli: true, fence: true });
    const result = runActivate(s, ['c'.repeat(40)], {
      OPS_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE: `postgresql://u:${SECRET}@x/db`
    });
    expect(result.status).toBe(0);
    expect(read(join(s.root, 'cli-env.log'))).not.toContain(SECRET);
    expect(read(join(s.root, 'cli-env.log'))).not.toContain('OPS_PLATFORM_VERIFIER');
    expect(read(join(s.root, 'systemd-run-env.log'))).not.toContain('OPS_PLATFORM_VERIFIER');
  });

  it('after man is retired only the vps block is required', () => {
    const s = setup({
      target: topology({ freezeFloor: true }),
      targetCli: true,
      fence: true,
      nginxT: nginxConfig([{ names: ['vps.thienuy.edu.vn'], include: true }])
    });
    mkdirSync(join(s.root, 'installed/etc/edutrack-ops'), { recursive: true });
    writeFileSync(join(s.root, 'installed/etc/edutrack-ops/man-retired'), '');
    const result = runActivate(s);
    expect(result.status).toBe(0);
    expect(reloads(result.calls)).toBe(1);
  });
});
