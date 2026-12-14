import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const temporaryDirectories: string[] = [];
const smokeScript = resolve('scripts/ops/post-retirement-smoke.sh');
const ingressSmokeScript = resolve('scripts/ops/ops-ingress-smoke.sh');
const apiEnvExample = resolve('deploy/ops/env/api.env.example');

const DEFAULT_NGINX_T = `# configuration file /etc/nginx/nginx.conf:
events {}
http {
  log_format ops_safe '$status';
  # retired man.thienuy.edu.vn and 127.0.0.1:3100 must not trigger false positives in comments
  server {
    listen 80 default_server;
    server_name _;
    return 444;
  }
  server {
    listen 443 ssl default_server;
    server_name _;
    return 444;
  }
  server {
    listen 443 ssl http2;
    server_name vps.thienuy.edu.vn;
    include /etc/nginx/edutrack-freeze.d/*.conf;
    location = /ops-auth/v1/totp/status {
      proxy_pass http://127.0.0.1:3103;
    }
    location = /ops-auth/v1/step-up {
      proxy_pass http://127.0.0.1:3103;
    }
    location = /ops-auth/v1/totp/rotate {
      proxy_pass http://127.0.0.1:3103;
    }
    location = /api/v1/ingest/browser {
      proxy_pass http://127.0.0.1:3102;
    }
    location = /api/v1/ingest/server {
      proxy_pass http://127.0.0.1:3102;
    }
    location = /api/v1/ingest/server/batch {
      proxy_pass http://127.0.0.1:3102;
    }
    location = /api/v1/releases {
      proxy_pass http://127.0.0.1:3102;
    }
    location = /ops-hooks/zalo-bot {
      proxy_pass http://127.0.0.1:3101/api/zalo-bot/webhook;
    }
    location / {
      proxy_pass http://127.0.0.1:3000;
    }
  }
}
`;

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'post-retirement-smoke-'));
  temporaryDirectories.push(root);
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const baseline = join(root, 'ingress-baseline.json');
  writeFileSync(
    baseline,
    JSON.stringify({
      schemaVersion: 2,
      host: 'vps.thienuy.edu.vn',
      checks: {
        get_root: { status: 200 },
        get_health: { status: 200 },
        realtime_config: { status: 200 },
        zalo_zns_unsigned: { status: 403 },
        missing_receipt: { status: 404 },
        payos_status: { status: 401 },
        staff_session: { status: 401 }
      }
    }) + '\n'
  );
  const curlLog = join(root, 'curl-calls.jsonl');
  const digLog = join(root, 'dig-calls.jsonl');
  const nginxConfigFile = join(root, 'nginx-effective.conf');
  writeFileSync(nginxConfigFile, DEFAULT_NGINX_T);

  writeExecutable(
    join(bin, 'curl'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let output = '';
let headersFile = '';
let writeOut = '';
let method = 'GET';
let origin = '';
let dataFile = '';
let inlineData = '';
let resolveEntry = '';
let url = '';
const headers = {};
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--output' || a === '-o') output = args[++i];
  else if (a === '--dump-header') headersFile = args[++i];
  else if (a === '--write-out' || a === '-w') writeOut = args[++i];
  else if (a === '--request' || a === '-X') method = args[++i];
  else if (a === '--header' || a === '-H') {
    const header = args[++i];
    const idx = header.indexOf(':');
    if (idx > 0) {
      const k = header.slice(0, idx).trim().toLowerCase();
      const v = header.slice(idx + 1).trim();
      headers[k] = v;
      if (k === 'origin') origin = v;
    }
  } else if (a === '--data-binary' || a === '--data' || a === '-d') {
    const raw = args[++i];
    if (raw.startsWith('@')) dataFile = raw.slice(1);
    else inlineData = raw;
  } else if (a === '--resolve') resolveEntry = args[++i];
  else if (a.startsWith('http://') || a.startsWith('https://')) url = a;
}
const parsed = new URL(url);
fs.appendFileSync(
  process.env.OPS_SMOKE_CURL_LOG,
  JSON.stringify({
    method,
    host: parsed.host,
    scheme: parsed.protocol.replace(':', ''),
    pathname: parsed.pathname,
    origin,
    resolve: resolveEntry,
    headers,
    inlineData,
    curlrcDisabled: args.includes('--disable')
  }) + '\\n'
);

if (parsed.hostname === 'man.thienuy.edu.vn') {
  const port = parsed.protocol === 'https:' ? '443' : '80';
  const mode = process.env['OPS_SMOKE_MAN_' + port + '_MODE'] || process.env.OPS_SMOKE_MAN_MODE || 'drop_444';
  if (mode === 'drop_444') {
    if (output) fs.writeFileSync(output, '');
    if (headersFile) fs.writeFileSync(headersFile, '');
    if (writeOut === '%{http_code}') process.stdout.write('000');
    process.stderr.write('curl: (52) Empty reply from server\\n');
    process.exit(52);
  }
  const statusMap = {
    ok_200: [200, '<!doctype html><title>EduTrack Ops</title>'],
    redirect_308: [308, ''],
    ops_401: [401, '{"code":"AUTH_DENIED","message":"Authentication required"}'],
    default_404: [404, '<html><body>404 Not Found</body></html>']
  };
  const [status, body] = statusMap[mode] || [404, ''];
  if (output) fs.writeFileSync(output, body);
  if (headersFile) fs.writeFileSync(headersFile, 'HTTP/1.1 ' + status + ' Test\\r\\n');
  if (writeOut === '%{http_code}') process.stdout.write(String(status));
  process.exit(0);
}

let status = 200;
let body = '';
let responseHeaders = 'HTTP/1.1 200 OK\\r\\n';
if (parsed.pathname === '/api/v1/health') status = 200;
else if (parsed.pathname === '/api/v2/realtime/config') status = 200;
else if (parsed.pathname === '/api/v1/zalo/webhook') status = 403;
else if (parsed.pathname.startsWith('/receipt/')) status = 404;
else if (method === 'GET' && parsed.pathname === '/api/v1/payments/payos/status') status = 401;
else if (method === 'GET' && parsed.pathname === '/api/v1/auth/session') status = 401;
else if (parsed.pathname === '/api/v1/ingest/server') {
  status = 401;
  body = '{"accepted":false,"code":"INVALID_SIGNATURE"}';
  responseHeaders = 'HTTP/1.1 401 Unauthorized\\r\\nContent-Type: application/json\\r\\n';
} else if (parsed.pathname === '/api/v1/ingest/browser') {
  const allowlist = new Set(
    (
      process.env.OPS_SMOKE_CORS_ALLOWLIST ||
      'https://man.thienuy.edu.vn,https://vps.thienuy.edu.vn,https://esp.thienuy.edu.vn,https://thienuy.edu.vn'
    )
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
  if (origin && allowlist.has(origin)) {
    responseHeaders += 'Access-Control-Allow-Origin: ' + origin + '\\r\\n';
  } else {
    status = 403;
  }
} else if (parsed.pathname === '/api/v1/releases') {
  status = dataFile && fs.statSync(dataFile).size > 25 * 1024 * 1024 ? 413 : 201;
} else if (parsed.pathname === '/ops-hooks/zalo-bot') {
  if (process.env.OPS_SMOKE_WEBHOOK_HTML === '1') {
    status = 200;
    body = '<!doctype html><html><body>Platform SPA</body></html>';
  } else {
    status = 403;
    body = '{"error":"forbidden"}';
    responseHeaders = 'HTTP/1.1 403 Forbidden\\r\\nContent-Type: application/json\\r\\n';
  }
} else if (parsed.pathname === '/broker/v1/flags') {
  const mode = process.env.OPS_SMOKE_FLAGS_MODE || 'spa_200';
  if (mode === 'spa_200') {
    status = 200;
    body = '<!doctype html><html><body>Platform SPA</body></html>';
  } else if (mode === 'not_found_404') {
    status = 404;
    body = 'Not Found';
  } else if (mode === 'broker_json') {
    status = 200;
    body = '{"flags":{"totp":true}}';
  } else if (mode === 'broker_error_json') {
    status = 401;
    body = '{"code":"ASSERTION_REQUIRED","safeMessage":"ASSERTION_REQUIRED","requestId":"req-1"}';
  }
} else if (parsed.pathname.startsWith('/ops-auth/v1/')) {
  const target = process.env.OPS_SMOKE_TOTP_FAIL_ROUTE;
  if (!target || target === parsed.pathname) {
    const mode = target === parsed.pathname ? (process.env.OPS_SMOKE_TOTP_MODE || 'ok') : 'ok';
    if (mode === 'ok') {
      status = 401;
      const code = parsed.pathname === '/ops-auth/v1/step-up' ? 'SESSION_REQUIRED' : 'SESSION_INACTIVE';
      body = JSON.stringify({ code, safeMessage: code, requestId: 'req-totp-1' });
    } else if (mode === 'html_200') {
      status = 200;
      body = '<!doctype html><html><body>SPA</body></html>';
    } else if (mode === 'html_401') {
      status = 401;
      body = '<html><body>Unauthorized</body></html>';
    } else if (mode === 'non_ops_json') {
      status = 401;
      body = '{"error":"Unauthorized"}';
    } else if (mode === 'wrong_code_json') {
      status = 401;
      body = '{"code":"INVALID_TOKEN","safeMessage":"INVALID_TOKEN","requestId":"req-1"}';
    }
  } else {
    status = 401;
    body = JSON.stringify({ code: 'SESSION_INACTIVE', safeMessage: 'SESSION_INACTIVE', requestId: 'req-totp-1' });
  }
}

if (output) fs.writeFileSync(output, body);
if (headersFile) fs.writeFileSync(headersFile, responseHeaders);
if (writeOut === '%{http_code}') process.stdout.write(String(status));
`
  );

  writeExecutable(
    join(bin, 'dig'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.OPS_SMOKE_DIG_LOG, JSON.stringify({ args }) + '\\n');
if (args.includes('+short') && args.includes('A') && args.includes('vps.thienuy.edu.vn')) {
  process.stdout.write((process.env.OPS_SMOKE_DIG_VPS_IP || '203.0.113.10') + '\\n');
  process.exit(0);
}
if (args.includes('+short') && args.includes('NS') && args.includes('thienuy.edu.vn')) {
  const ns = process.env.OPS_SMOKE_DIG_NS ?? 'ns1.thienuy.edu.vn.\\nns2.thienuy.edu.vn.';
  if (ns) process.stdout.write(ns + '\\n');
  process.exit(Number(process.env.OPS_SMOKE_DIG_NS_EXIT || '0'));
}
const nsArg = args.find((a) => a.startsWith('@')) || '';
const qtype = args.includes('AAAA') ? 'AAAA' : 'A';
const nsName = nsArg.slice(1).replace(/\\.$/, '');
const key = 'OPS_SMOKE_DIG_' + qtype + '_' + nsName.replace(/[^A-Za-z0-9]/g, '_');
const mode = process.env[key] || process.env['OPS_SMOKE_DIG_' + qtype] || (nsName.includes('ns2') ? 'noerror_empty' : 'nxdomain');
if (mode === 'timeout') {
  process.stdout.write(';; connection timed out; no servers could be reached\\n');
  process.exit(9);
}
if (mode === 'servfail') {
  process.stdout.write(';; ->>HEADER<<- opcode: QUERY, status: SERVFAIL, id: 1234\\n');
  process.exit(0);
}
if (mode === 'refused') {
  process.stdout.write(';; ->>HEADER<<- opcode: QUERY, status: REFUSED, id: 1234\\n');
  process.exit(0);
}
if (mode === 'noerror_empty') {
  process.stdout.write(';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1234\\n;; flags: qr aa rd; QUERY: 1, ANSWER: 0, AUTHORITY: 1, ADDITIONAL: 0\\n');
  process.exit(0);
}
if (mode === 'has_record') {
  const rdata = qtype === 'AAAA' ? '2001:db8::10' : '203.0.113.10';
  process.stdout.write(';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1234\\n;; flags: qr aa rd; QUERY: 1, ANSWER: 1, AUTHORITY: 0, ADDITIONAL: 0\\n\\n;; ANSWER SECTION:\\nman.thienuy.edu.vn.\\t300\\tIN\\t' + qtype + '\\t' + rdata + '\\n');
  process.exit(0);
}
process.stdout.write(';; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN, id: 1234\\n;; flags: qr aa rd; QUERY: 1, ANSWER: 0, AUTHORITY: 1, ADDITIONAL: 0\\n');
`
  );

  writeExecutable(
    join(bin, 'nginx'),
    `#!/usr/bin/env bash
if [[ "\${1:-}" == "-T" ]]; then
  if [[ -n "\${OPS_SMOKE_NGINX_EXIT:-}" ]]; then
    exit "\${OPS_SMOKE_NGINX_EXIT}"
  fi
  cat "\${OPS_SMOKE_NGINX_T_FILE}"
  exit 0
fi
exit 2
`
  );

  writeExecutable(
    join(bin, 'ss'),
    `#!/usr/bin/env bash
if [[ "\${1:-}" == "-ltn" ]]; then
  cat <<'EOF'
State   Recv-Q  Send-Q   Local Address:Port    Peer Address:Port
LISTEN  0       511          127.0.0.1:3101         0.0.0.0:*
LISTEN  0       511          127.0.0.1:3102         0.0.0.0:*
LISTEN  0       511          127.0.0.1:3103         0.0.0.0:*
LISTEN  0       511            0.0.0.0:443          0.0.0.0:*
LISTEN  0       511            0.0.0.0:80           0.0.0.0:*
EOF
  if [[ "\${OPS_SMOKE_SS_3100:-}" == "1" ]]; then
    echo "LISTEN  0       511          127.0.0.1:3100         0.0.0.0:*"
  fi
  exit 0
fi
exit 2
`
  );

  writeExecutable(
    join(bin, 'systemctl'),
    `#!/usr/bin/env bash
if [[ "\${1:-}" == "is-active" ]]; then
  unit="\${2:-}"
  if [[ -n "\${OPS_SMOKE_INACTIVE_UNIT:-}" && "\${unit}" == "\${OPS_SMOKE_INACTIVE_UNIT}" ]]; then
    echo "inactive"
    exit 3
  fi
  echo "active"
  exit 0
fi
exit 2
`
  );

  writeExecutable(
    join(bin, 'edutrack-ops'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'freeze' && args[1] === 'status' && args[2] === '--live') {
  const exitCode = Number(process.env.OPS_SMOKE_FREEZE_EXIT || '0');
  if (exitCode !== 0) {
    process.stderr.write('FREEZE_STATE_UNKNOWN\\n');
    process.exit(exitCode);
  }
  process.stdout.write((process.env.OPS_SMOKE_FREEZE_STATE || 'off') + '\\n');
  process.exit(0);
}
if (args[0] === 'status' && args.length === 1) {
  const exitCode = Number(process.env.OPS_SMOKE_STATUS_EXIT || '0');
  const observed = process.env.OPS_SMOKE_STATUS_OBSERVED || new Date().toISOString();
  process.stdout.write('overview observed ' + observed + '\\n');
  process.stdout.write('monitor collector: healthy\\n');
  process.stdout.write('monitor host_services: healthy\\n');
  if (process.env.OPS_SMOKE_NOTIFIER_DISPATCH !== 'omit') {
    const dispatched = process.env.OPS_SMOKE_NOTIFIER_DISPATCH || new Date().toISOString();
    const cycleMs = process.env.OPS_SMOKE_NOTIFIER_CYCLE_MS || '1000';
    const checked = process.env.OPS_SMOKE_NOTIFIER_CHECKED || new Date().toISOString();
    const owner = process.env.OPS_SMOKE_NOTIFIER_OWNER || 'ops_notifier';
    const sender = process.env.OPS_SMOKE_NOTIFIER_SENDER || 'on';
    process.stdout.write(
      'notifier dispatch ' +
        dispatched +
        ' cycle_ms ' +
        cycleMs +
        ' checked ' +
        checked +
        ' owner ' +
        owner +
        ' sender ' +
        sender +
        '\\n'
    );
  }
  process.stdout.write('recent issues: 0\\n');
  if (process.env.OPS_SMOKE_STATUS_DEGRADED) {
    process.stdout.write('degraded: ' + process.env.OPS_SMOKE_STATUS_DEGRADED + '\\n');
  }
  process.exit(exitCode);
}
process.exit(2);
`
  );

  return { root, bin, baseline, curlLog, digLog, nginxConfigFile };
}

function run(
  files: ReturnType<typeof fixture>,
  args: string[] = ['--phase', 'final', '--expect-freeze', 'off'],
  env: Record<string, string> = {},
  scriptPath = smokeScript
) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.OPS_BROWSER_CORS_ORIGINS;
  delete cleanEnv.OPS_API_ENV_FILE;
  return spawnSync('bash', [scriptPath, '--baseline', files.baseline, ...args], {
    encoding: 'utf8',
    env: {
      ...cleanEnv,
      PATH: `${files.bin}:${process.env.PATH ?? ''}`,
      OPS_SMOKE_CURL_LOG: files.curlLog,
      OPS_SMOKE_DIG_LOG: files.digLog,
      OPS_SMOKE_NGINX_T_FILE: files.nginxConfigFile,
      OPS_API_ENV_FILE: apiEnvExample,
      ...env
    },
    timeout: 20_000
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Ops post-retirement smoke (OM-55)', () => {
  it('passes on expected matrix in final phase for both freeze off and freeze on', () => {
    const files = fixture();
    const offResult = run(files, ['--phase', 'final', '--expect-freeze', 'off']);
    expect(offResult.status, offResult.stderr).toBe(0);

    writeFileSync(files.curlLog, '');
    writeFileSync(files.digLog, '');
    const onResult = run(
      files,
      ['--phase', 'final', '--expect-freeze', 'on'],
      { OPS_SMOKE_FREEZE_STATE: 'on' }
    );
    expect(onResult.status, onResult.stderr).toBe(0);
  }, 30_000);

  it('vhost-off phase skips DNS check for man.thienuy.edu.vn', () => {
    const files = fixture();
    const result = run(
      files,
      ['--phase', 'vhost-off', '--expect-freeze', 'off'],
      {
        OPS_SMOKE_DIG_A: 'has_record',
        OPS_SMOKE_DIG_AAAA: 'has_record',
        OPS_SMOKE_DIG_NS: ''
      }
    );
    expect(result.status, result.stderr).toBe(0);
    const digCalls = readFileSync(files.digLog, 'utf8');
    expect(digCalls).not.toContain('man.thienuy.edu.vn');
    expect(digCalls).not.toContain('"NS"');
  }, 15_000);

  it('final phase fails if any authoritative NS returns A or AAAA for man', () => {
    const files = fixture();
    const aRecordFail = run(files, ['--phase', 'final', '--expect-freeze', 'off'], {
      OPS_SMOKE_DIG_A_ns2_thienuy_edu_vn: 'has_record'
    });
    expect(aRecordFail.status).not.toBe(0);

    const aaaaRecordFail = run(files, ['--phase', 'final', '--expect-freeze', 'off'], {
      OPS_SMOKE_DIG_AAAA_ns2_thienuy_edu_vn: 'has_record'
    });
    expect(aaaaRecordFail.status).not.toBe(0);
  }, 20_000);

  it('final phase fails on SERVFAIL, REFUSED, timeout, or empty NS list (not treated as removed)', () => {
    const files = fixture();
    for (const extraEnv of [
      { OPS_SMOKE_DIG_A_ns2_thienuy_edu_vn: 'servfail' },
      { OPS_SMOKE_DIG_AAAA_ns1_thienuy_edu_vn: 'refused' },
      { OPS_SMOKE_DIG_A_ns1_thienuy_edu_vn: 'timeout' },
      { OPS_SMOKE_DIG_NS: '' }
    ] as Record<string, string>[]) {
      const result = run(files, ['--phase', 'final', '--expect-freeze', 'off'], extraEnv);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('DNS_CHECK_INCONCLUSIVE');
    }
  }, 30_000);

  it('NXDOMAIN and NOERROR-empty are both accepted in final phase', () => {
    const files = fixture();
    const result = run(files, ['--phase', 'final', '--expect-freeze', 'off'], {
      OPS_SMOKE_DIG_A_ns1_thienuy_edu_vn: 'nxdomain',
      OPS_SMOKE_DIG_AAAA_ns1_thienuy_edu_vn: 'noerror_empty',
      OPS_SMOKE_DIG_A_ns2_thienuy_edu_vn: 'noerror_empty',
      OPS_SMOKE_DIG_AAAA_ns2_thienuy_edu_vn: 'nxdomain'
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it('expect-freeze mismatch fails', () => {
    const files = fixture();
    const mismatchOff = run(files, ['--phase', 'final', '--expect-freeze', 'off'], {
      OPS_SMOKE_FREEZE_STATE: 'on'
    });
    expect(mismatchOff.status).not.toBe(0);
    expect(mismatchOff.stderr).toContain('FREEZE_STATE_MISMATCH');

    const mismatchOn = run(files, ['--phase', 'final', '--expect-freeze', 'on'], {
      OPS_SMOKE_FREEZE_STATE: 'off'
    });
    expect(mismatchOn.status).not.toBe(0);
    expect(mismatchOn.stderr).toContain('FREEZE_STATE_MISMATCH');

    const unknownFreeze = run(files, ['--phase', 'final', '--expect-freeze', 'off'], {
      OPS_SMOKE_FREEZE_EXIT: '5'
    });
    expect(unknownFreeze.status).not.toBe(0);
    expect(unknownFreeze.stderr).toContain('freeze status --live failed');
  }, 30_000);

  it('probes all three TOTP routes without cookies and sends expected headers/bodies', () => {
    const files = fixture();
    const result = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']);
    expect(result.status, result.stderr).toBe(0);

    const calls = readFileSync(files.curlLog, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string;
            host: string;
            pathname: string;
            headers: Record<string, string>;
            inlineData: string;
          }
      );

    const statusCall = calls.find(
      (c) => c.host === 'vps.thienuy.edu.vn' && c.method === 'GET' && c.pathname === '/ops-auth/v1/totp/status'
    );
    const stepUpCall = calls.find(
      (c) => c.host === 'vps.thienuy.edu.vn' && c.method === 'POST' && c.pathname === '/ops-auth/v1/step-up'
    );
    const rotateCall = calls.find(
      (c) => c.host === 'vps.thienuy.edu.vn' && c.method === 'POST' && c.pathname === '/ops-auth/v1/totp/rotate'
    );

    expect(statusCall).toBeDefined();
    expect(statusCall?.headers.cookie).toBeUndefined();
    expect(stepUpCall).toMatchObject({
      headers: {
        'content-type': 'application/json',
        origin: 'https://vps.thienuy.edu.vn',
        'sec-fetch-site': 'same-origin'
      },
      inlineData: '{"phase":"begin"}'
    });
    expect(stepUpCall?.headers.cookie).toBeUndefined();
    expect(rotateCall).toMatchObject({
      headers: {
        'content-type': 'application/json',
        origin: 'https://vps.thienuy.edu.vn',
        'sec-fetch-site': 'same-origin'
      },
      inlineData: '{"code":"000000"}'
    });
    expect(rotateCall?.headers.cookie).toBeUndefined();
  }, 15_000);

  it('fails if forced-IP request with SNI/Host man gets 2xx/3xx or proxies to ops', () => {
    const files = fixture();
    const r200 = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_MAN_443_MODE: 'ok_200'
    });
    expect(r200.status).not.toBe(0);
    expect(r200.stderr).toContain('forced-IP request to man.thienuy.edu.vn:443 returned 200');

    const r308 = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_MAN_80_MODE: 'redirect_308'
    });
    expect(r308.status).not.toBe(0);
    expect(r308.stderr).toContain('forced-IP request to man.thienuy.edu.vn:80 returned 308');

    const rOps = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_MAN_443_MODE: 'ops_401'
    });
    expect(rOps.status).not.toBe(0);
    expect(rOps.stderr).toContain('body contains Ops indicator');

    expect(
      run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
        OPS_SMOKE_MAN_443_MODE: 'default_404',
        OPS_SMOKE_MAN_80_MODE: 'default_404'
      }).status
    ).toBe(0);
  }, 30_000);

  it('fails if nginx effective config exposes :3103 outside the 3 exact TOTP locations, keeps :3100, or keeps man vhost', () => {
    const files = fixture();

    writeFileSync(
      files.nginxConfigFile,
      DEFAULT_NGINX_T.replace(
        'location / {',
        'location ^~ /ops-auth/ { proxy_pass http://127.0.0.1:3103; }\n    location / {'
      )
    );
    expect(run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']).status).not.toBe(0);

    writeFileSync(
      files.nginxConfigFile,
      DEFAULT_NGINX_T.replace('location = /ops-auth/v1/totp/status', 'location /ops-auth/v1/totp/status')
    );
    expect(run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']).status).not.toBe(0);

    writeFileSync(
      files.nginxConfigFile,
      DEFAULT_NGINX_T.replace('location / {', 'location = /broker/v1/flags { proxy_pass http://127.0.0.1:3103; }\n    location / {')
    );
    expect(run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']).status).not.toBe(0);

    writeFileSync(
      files.nginxConfigFile,
      DEFAULT_NGINX_T.replace('events {}', 'events {}\nupstream ops_broker { server 127.0.0.1:3103; }')
    );
    expect(run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']).status).not.toBe(0);

    writeFileSync(
      files.nginxConfigFile,
      DEFAULT_NGINX_T.replace('location / {', 'location = /legacy { proxy_pass http://127.0.0.1:3100; }\n    location / {')
    );
    expect(run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']).status).not.toBe(0);

    writeFileSync(
      files.nginxConfigFile,
      DEFAULT_NGINX_T + '\nhttp { server { server_name man.thienuy.edu.vn; return 410; } }\n'
    );
    const manRes = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']);
    expect(manRes.status).not.toBe(0);
    expect(manRes.stderr).toContain('NGINX_MAN_VHOST_PRESENT');
  }, 30_000);

  it('fails if any TOTP probe returns HTML or non-Ops JSON', () => {
    const files = fixture();
    for (const route of ['/ops-auth/v1/totp/status', '/ops-auth/v1/step-up', '/ops-auth/v1/totp/rotate']) {
      for (const mode of ['html_200', 'html_401', 'non_ops_json', 'wrong_code_json']) {
        const result = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
          OPS_SMOKE_TOTP_FAIL_ROUTE: route,
          OPS_SMOKE_TOTP_MODE: mode
        });
        expect(result.status, `expected failure for ${route} ${mode}`).not.toBe(0);
        expect(result.stderr).toContain('TOTP probe');
      }
    }
  }, 60_000);

  it('fails if /broker/v1/flags body contains broker JSON and accepts SPA HTML 200 or 404', () => {
    const files = fixture();
    const brokerJson = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_FLAGS_MODE: 'broker_json'
    });
    expect(brokerJson.status).not.toBe(0);
    expect(brokerJson.stderr).toContain('/broker/v1/flags returned broker JSON');

    const brokerErr = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_FLAGS_MODE: 'broker_error_json'
    });
    expect(brokerErr.status).not.toBe(0);
    expect(brokerErr.stderr).toContain('/broker/v1/flags returned broker JSON');

    expect(
      run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], { OPS_SMOKE_FLAGS_MODE: 'not_found_404' }).status
    ).toBe(0);
  }, 30_000);

  it('fails when :3100 is listening, a systemd unit is inactive, status is degraded, or webhook falls through', () => {
    const files = fixture();
    const ssRes = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], { OPS_SMOKE_SS_3100: '1' });
    expect(ssRes.status).not.toBe(0);
    expect(ssRes.stderr).toContain('legacy listener :3100');

    const unitRes = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_INACTIVE_UNIT: 'edutrack-ops-notifier.service'
    });
    expect(unitRes.status).not.toBe(0);
    expect(unitRes.stderr).toContain('edutrack-ops-notifier.service is not active');

    const statusRes = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_STATUS_EXIT: '2'
    });
    expect(statusRes.status).not.toBe(0);
    expect(statusRes.stderr).toContain('edutrack-ops status exited non-zero');

    const staleRes = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_STATUS_OBSERVED: '2020-01-01T00:00:00.000Z'
    });
    expect(staleRes.status).not.toBe(0);
    expect(staleRes.stderr).toContain('overview timestamp stale');

    const hookRes = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_WEBHOOK_HTML: '1'
    });
    expect(hookRes.status).not.toBe(0);
    expect(hookRes.stderr).toContain('/ops-hooks/zalo-bot returned 200');
  }, 30_000);

  it('checks notifier dispatch freshness from edutrack-ops status (fresh passes; missing, disabled, unexpected owner, or stale fails)', () => {
    const files = fixture();
    const baseMs = Date.now();
    const checkedIso = new Date(baseMs).toISOString();

    const jitterFresh = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: new Date(baseMs - 1_200).toISOString(),
      OPS_SMOKE_NOTIFIER_CYCLE_MS: '1000',
      OPS_SMOKE_NOTIFIER_CHECKED: checkedIso
    });
    expect(jitterFresh.status, jitterFresh.stderr).toBe(0);

    const omitted = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: 'omit'
    });
    expect(omitted.status).not.toBe(0);
    expect(omitted.stderr).toContain('missing notifier dispatch');

    const missingDispatch = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: 'none'
    });
    expect(missingDispatch.status).not.toBe(0);
    expect(missingDispatch.stderr).toContain('notifier dispatch missing');

    const staleWithinMinutes = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: new Date(baseMs - 2_500).toISOString(),
      OPS_SMOKE_NOTIFIER_CYCLE_MS: '1000',
      OPS_SMOKE_NOTIFIER_CHECKED: checkedIso
    });
    expect(staleWithinMinutes.status).not.toBe(0);
    expect(staleWithinMinutes.stderr).toContain('notifier dispatch stale');

    const staleAncient = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: '2020-01-01T00:00:00.000Z',
      OPS_SMOKE_NOTIFIER_CYCLE_MS: '1000',
      OPS_SMOKE_NOTIFIER_CHECKED: checkedIso
    });
    expect(staleAncient.status).not.toBe(0);
    expect(staleAncient.stderr).toContain('notifier dispatch stale');

    const futureDispatch = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: new Date(baseMs + 120_000).toISOString(),
      OPS_SMOKE_NOTIFIER_CYCLE_MS: '1000',
      OPS_SMOKE_NOTIFIER_CHECKED: checkedIso
    });
    expect(futureDispatch.status).not.toBe(0);
    expect(futureDispatch.stderr).toContain('notifier dispatch stale');

    const senderOff = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_SENDER: 'off'
    });
    expect(senderOff.status).not.toBe(0);
    expect(senderOff.stderr).toContain('alert sender is disabled');

    const senderUnknown = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: checkedIso,
      OPS_SMOKE_NOTIFIER_CYCLE_MS: '1000',
      OPS_SMOKE_NOTIFIER_CHECKED: checkedIso,
      OPS_SMOKE_NOTIFIER_OWNER: 'ops_notifier',
      OPS_SMOKE_NOTIFIER_SENDER: 'unknown'
    });
    expect(senderUnknown.status).not.toBe(0);
    expect(senderUnknown.stderr).toContain('alert sender is not enabled (unknown)');

    const senderOther = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_DISPATCH: checkedIso,
      OPS_SMOKE_NOTIFIER_CYCLE_MS: '1000',
      OPS_SMOKE_NOTIFIER_CHECKED: checkedIso,
      OPS_SMOKE_NOTIFIER_OWNER: 'ops_notifier',
      OPS_SMOKE_NOTIFIER_SENDER: 'degraded'
    });
    expect(senderOther.status).not.toBe(0);
    expect(senderOther.stderr).toContain('alert sender is not enabled (degraded)');

    const wrongOwner = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_OWNER: 'legacy'
    });
    expect(wrongOwner.status).not.toBe(0);
    expect(wrongOwner.stderr).toContain('unexpected notifier owner');

    const invalidCycle = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_NOTIFIER_CYCLE_MS: '0'
    });
    expect(invalidCycle.status).not.toBe(0);
    expect(invalidCycle.stderr).toContain('invalid notifier cycle_ms');
  }, 30_000);

  it('invokes sibling ops-ingress-smoke.sh with default production baseline and authoritative api.env when omitted, and forwards explicit allowlist overrides', () => {
    const files = fixture();
    const copyDir = join(files.root, 'ops-scripts');
    mkdirSync(copyDir, { recursive: true });
    const copiedSmoke = join(copyDir, 'post-retirement-smoke.sh');
    writeExecutable(copiedSmoke, readFileSync(smokeScript, 'utf8'));
    const ingressLog = join(files.root, 'ingress-args.txt');
    writeExecutable(
      join(copyDir, 'ops-ingress-smoke.sh'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${ingressLog}"\n`
    );

    const cleanEnv = { ...process.env };
    delete cleanEnv.OPS_BROWSER_CORS_ORIGINS;
    delete cleanEnv.OPS_API_ENV_FILE;
    const baseEnv = {
      ...cleanEnv,
      PATH: `${files.bin}:${process.env.PATH ?? ''}`,
      OPS_SMOKE_CURL_LOG: files.curlLog,
      OPS_SMOKE_DIG_LOG: files.digLog,
      OPS_SMOKE_NGINX_T_FILE: files.nginxConfigFile
    };

    const result = spawnSync('bash', [copiedSmoke, '--phase', 'vhost-off', '--expect-freeze', 'off'], {
      encoding: 'utf8',
      env: baseEnv,
      timeout: 20_000
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(ingressLog, 'utf8').trim()).toBe(
      '--host vps.thienuy.edu.vn --baseline /var/lib/edutrack-ops/smoke/ingress-baseline.json --api-env-file /etc/edutrack-ops/api.env'
    );

    const envOverride = spawnSync('bash', [copiedSmoke, '--phase', 'vhost-off', '--expect-freeze', 'off'], {
      encoding: 'utf8',
      env: { ...baseEnv, OPS_API_ENV_FILE: apiEnvExample },
      timeout: 20_000
    });
    expect(envOverride.status, envOverride.stderr).toBe(0);
    expect(readFileSync(ingressLog, 'utf8').trim()).toBe(
      `--host vps.thienuy.edu.vn --baseline /var/lib/edutrack-ops/smoke/ingress-baseline.json --api-env-file ${apiEnvExample}`
    );

    const cliOverride = spawnSync(
      'bash',
      [
        copiedSmoke,
        '--phase',
        'vhost-off',
        '--expect-freeze',
        'off',
        '--allowed-origins',
        'https://vps.thienuy.edu.vn,https://thienuy.edu.vn'
      ],
      {
        encoding: 'utf8',
        env: { ...baseEnv, OPS_API_ENV_FILE: apiEnvExample },
        timeout: 20_000
      }
    );
    expect(cliOverride.status, cliOverride.stderr).toBe(0);
    expect(readFileSync(ingressLog, 'utf8').trim()).toBe(
      '--host vps.thienuy.edu.vn --baseline /var/lib/edutrack-ops/smoke/ingress-baseline.json --allowed-origins https://vps.thienuy.edu.vn,https://thienuy.edu.vn'
    );
    expect(ingressSmokeScript).toBeTruthy();
  });

  it('probes full Ops CORS allowlist from api.env.example and fails if man or thienuy CORS breaks or allowlist is missing', () => {
    const files = fixture();
    const okResult = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off']);
    expect(okResult.status, okResult.stderr).toBe(0);

    const calls = readFileSync(files.curlLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; pathname: string; origin: string });
    for (const allowedOrigin of [
      'https://man.thienuy.edu.vn',
      'https://vps.thienuy.edu.vn',
      'https://esp.thienuy.edu.vn',
      'https://thienuy.edu.vn'
    ]) {
      expect(
        calls.some(
          (call) =>
            call.method === 'OPTIONS' &&
            call.pathname === '/api/v1/ingest/browser' &&
            call.origin === allowedOrigin
        )
      ).toBe(true);
    }

    const brokenMan = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_CORS_ALLOWLIST: 'https://vps.thienuy.edu.vn,https://esp.thienuy.edu.vn,https://thienuy.edu.vn'
    });
    expect(brokenMan.status).not.toBe(0);

    const brokenThienuy = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_SMOKE_CORS_ALLOWLIST: 'https://man.thienuy.edu.vn,https://vps.thienuy.edu.vn,https://esp.thienuy.edu.vn'
    });
    expect(brokenThienuy.status).not.toBe(0);

    const missingEnv = run(files, ['--phase', 'vhost-off', '--expect-freeze', 'off'], {
      OPS_API_ENV_FILE: join(files.root, 'missing.env')
    });
    expect(missingEnv.status).not.toBe(0);

    const emptyCli = run(files, [
      '--phase',
      'vhost-off',
      '--expect-freeze',
      'off',
      '--allowed-origins',
      ''
    ]);
    expect(emptyCli.status).not.toBe(0);
  }, 30_000);
});
