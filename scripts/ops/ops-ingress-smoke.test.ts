import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const temporaryDirectories: string[] = [];
const smokeScript = resolve('scripts/ops/ops-ingress-smoke.sh');
const apiEnvExample = resolve('deploy/ops/env/api.env.example');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ops-ingress-smoke-'));
  temporaryDirectories.push(root);
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const baseline = join(root, 'ingress-baseline.json');
  const callLog = join(root, 'curl-calls.jsonl');
  const curl = join(bin, 'curl');
  const curlSource = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let output = '';
let headersFile = '';
let method = 'GET';
let origin = '';
let dataFile = '';
let url = '';
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--output') output = args[++i];
  else if (args[i] === '--dump-header') headersFile = args[++i];
  else if (args[i] === '--request' || args[i] === '-X') method = args[++i];
  else if (args[i] === '--header' || args[i] === '-H') {
    const header = args[++i];
    if (header.toLowerCase().startsWith('origin:')) origin = header.slice(header.indexOf(':') + 1).trim();
  } else if (args[i] === '--data-binary') dataFile = args[++i].replace(/^@/, '');
  else if (args[i].startsWith('https://')) url = args[i];
}
const parsed = new URL(url);
const requestTarget = parsed.pathname + parsed.search;
const key = method + ' ' + requestTarget + (origin ? ' ' + origin : '');
fs.appendFileSync(process.env.OPS_SMOKE_CURL_LOG, JSON.stringify({ key, dataFile, curlrcDisabled: args[0] === '--disable' }) + '\\n');
let status = 200;
let body = '';
let responseHeaders = 'HTTP/1.1 200 OK\\r\\n';
if (parsed.pathname === '/api/v1/health') status = 200;
if (parsed.pathname === '/api/v2/realtime/config') status = 200;
if (parsed.pathname === '/api/v1/zalo/webhook') status = 403;
if (parsed.pathname.startsWith('/receipt/')) status = 404;
if (method === 'GET' && parsed.pathname === '/api/v1/payments/payos/status') status = 401;
else if (parsed.pathname.startsWith('/api/v1/payments/payos')) status = 404;
if (method === 'GET' && parsed.pathname === '/api/v1/auth/session') status = 401;
else if (parsed.pathname === '/api/v1/auth') status = 404;
if (parsed.pathname === '/api/v1/ingest/server') {
  status = process.env.OPS_SMOKE_PLATFORM_404 === '1' ? 404 : 401;
  body = process.env.OPS_SMOKE_PLATFORM_404 === '1' ? '<!doctype html>' : '{"accepted":false,"code":"INVALID_SIGNATURE"}';
  responseHeaders = 'HTTP/1.1 ' + status + ' Test\\r\\nContent-Type: application/json\\r\\n';
}
if (parsed.pathname === '/api/v1/ingest/browser') {
  const allowlist = new Set(
    (
      process.env.OPS_SMOKE_CORS_ALLOWLIST ||
      'https://man.thienuy.edu.vn,https://vps.thienuy.edu.vn,https://esp.thienuy.edu.vn,https://thienuy.edu.vn'
    )
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
  const allowedByServer =
    (origin && allowlist.has(origin)) ||
    (origin === 'https://tracuu.thienuy.edu.vn' && process.env.OPS_SMOKE_ALLOW_TRACUU === '1');
  if (allowedByServer) {
    status = 204;
    responseHeaders = 'HTTP/1.1 204 No Content\\r\\nAccess-Control-Allow-Origin: ' + origin + '\\r\\n';
  } else {
    status = Number(process.env.OPS_SMOKE_BLOCKED_STATUS || '403');
    responseHeaders = 'HTTP/1.1 ' + status + ' Test\\r\\n';
    if (process.env.OPS_SMOKE_BLOCKED_ACAO === '1' && origin) {
      responseHeaders += 'Access-Control-Allow-Origin: ' + origin + '\\r\\n';
    }
  }
}
if (parsed.pathname === '/api/v1/releases') {
  status = dataFile && fs.statSync(dataFile).size > 25 * 1024 * 1024 ? 413 : 201;
}
if (process.env.OPS_SMOKE_FAIL_ROUTE && parsed.pathname === process.env.OPS_SMOKE_FAIL_ROUTE) status = 502;
if (parsed.pathname === '/api/v1/ingest/server' && status === 401 && process.env.OPS_SMOKE_BAD_SHAPE === '1') body = '{"accepted":true}';
if (output) fs.writeFileSync(output, body);
if (headersFile) fs.writeFileSync(headersFile, responseHeaders);
process.stdout.write(String(status));
`;
  writeFileSync(curl, curlSource);
  chmodSync(curl, 0o755);
  return { root, bin, baseline, callLog };
}

function run(files: ReturnType<typeof fixture>, extra: string[] = [], env: Record<string, string> = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.OPS_BROWSER_CORS_ORIGINS;
  delete cleanEnv.OPS_API_ENV_FILE;
  return spawnSync(
    'bash',
    [smokeScript, '--host', 'vps.thienuy.edu.vn', '--baseline', files.baseline, ...extra],
    {
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        PATH: `${files.bin}:${process.env.PATH ?? ''}`,
        OPS_SMOKE_CURL_LOG: files.callLog,
        ...env,
      },
      timeout: 20_000,
    }
  );
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('Ops VPS ingress smoke', () => {
  it('records a neighboring-route baseline, requires resolved allowlist, and runs the full allowlist and body-limit matrix', () => {
    const files = fixture();
    const baselineResult = run(files, ['--record-baseline']);
    expect(baselineResult.status, baselineResult.stderr).toBe(0);
    expect(run(files).status).not.toBe(0);

    writeFileSync(files.callLog, '');
    const result = run(files, [], { OPS_API_ENV_FILE: apiEnvExample });
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(files.callLog, 'utf8');
    const invocations = calls.trim().split('\n').map((line) => JSON.parse(line) as { key: string; curlrcDisabled: boolean });
    expect(invocations.every((invocation) => invocation.curlrcDisabled)).toBe(true);
    for (const expected of [
      'GET /',
      'GET /api/v1/health',
      'GET /api/v2/realtime/config',
      'POST /api/v1/zalo/webhook',
      'GET /receipt/__smoke_nonexistent__',
      'GET /api/v1/payments/payos/status',
      'GET /api/v1/auth/session',
      'POST /api/v1/ingest/server',
      'OPTIONS /api/v1/ingest/browser https://man.thienuy.edu.vn',
      'OPTIONS /api/v1/ingest/browser https://vps.thienuy.edu.vn',
      'OPTIONS /api/v1/ingest/browser https://esp.thienuy.edu.vn',
      'OPTIONS /api/v1/ingest/browser https://thienuy.edu.vn',
      'OPTIONS /api/v1/ingest/browser https://tracuu.thienuy.edu.vn',
      'OPTIONS /api/v1/ingest/browser https://evil.example',
      'POST /api/v1/releases',
    ]) expect(calls).toContain(expected);
    const vpsPreflights = invocations.filter(
      (invocation) => invocation.key === 'OPTIONS /api/v1/ingest/browser https://vps.thienuy.edu.vn'
    );
    expect(vpsPreflights.length).toBe(1);
    expect(JSON.parse(readFileSync(files.baseline, 'utf8'))).toMatchObject({
      schemaVersion: 2,
      host: 'vps.thienuy.edu.vn',
      checks: {
        get_root: { status: 200 },
        get_health: { status: 200 },
        payos_status: { status: 401 },
        staff_session: { status: 401 },
      },
    });
  });

  it('resolves allowed origins from --api-env-file, api.env, env var, or --allowed-origins and accepts 2xx without ACAO for blocked origins', () => {
    const files = fixture();
    expect(run(files, ['--record-baseline']).status).toBe(0);

    writeFileSync(files.callLog, '');
    const fromExample = run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_BLOCKED_STATUS: '204' });
    expect(fromExample.status, fromExample.stderr).toBe(0);
    const exampleCalls = readFileSync(files.callLog, 'utf8');
    expect(exampleCalls).toContain('OPTIONS /api/v1/ingest/browser https://man.thienuy.edu.vn');
    expect(exampleCalls).toContain('OPTIONS /api/v1/ingest/browser https://vps.thienuy.edu.vn');
    expect(exampleCalls).toContain('OPTIONS /api/v1/ingest/browser https://esp.thienuy.edu.vn');
    expect(exampleCalls).toContain('OPTIONS /api/v1/ingest/browser https://thienuy.edu.vn');
    expect(exampleCalls).toContain('OPTIONS /api/v1/ingest/browser https://tracuu.thienuy.edu.vn');
    expect(exampleCalls).toContain('OPTIONS /api/v1/ingest/browser https://evil.example');

    const apiEnv = join(files.root, 'api.env');
    writeFileSync(
      apiEnv,
      "NODE_ENV=production\nOPS_BROWSER_CORS_ORIGINS='https://vps.thienuy.edu.vn,https://esp.thienuy.edu.vn'\n"
    );
    writeFileSync(files.callLog, '');
    const fromEnvFile = run(files, [], { OPS_API_ENV_FILE: apiEnv });
    expect(fromEnvFile.status, fromEnvFile.stderr).toBe(0);
    const envFileCalls = readFileSync(files.callLog, 'utf8');
    expect(envFileCalls).toContain('OPTIONS /api/v1/ingest/browser https://vps.thienuy.edu.vn');
    expect(envFileCalls).toContain('OPTIONS /api/v1/ingest/browser https://esp.thienuy.edu.vn');
    expect(envFileCalls).not.toContain('OPTIONS /api/v1/ingest/browser https://man.thienuy.edu.vn');

    writeFileSync(files.callLog, '');
    const fromCliEnvFile = run(files, ['--api-env-file', apiEnvExample], {
      OPS_API_ENV_FILE: apiEnv,
      OPS_BROWSER_CORS_ORIGINS: 'https://esp.thienuy.edu.vn',
    });
    expect(fromCliEnvFile.status, fromCliEnvFile.stderr).toBe(0);
    const cliEnvFileCalls = readFileSync(files.callLog, 'utf8');
    expect(cliEnvFileCalls).toContain('OPTIONS /api/v1/ingest/browser https://man.thienuy.edu.vn');
    expect(cliEnvFileCalls).toContain('OPTIONS /api/v1/ingest/browser https://thienuy.edu.vn');

    writeFileSync(files.callLog, '');
    const fromCli = run(files, ['--allowed-origins', 'https://vps.thienuy.edu.vn', '--api-env-file', apiEnvExample], {
      OPS_API_ENV_FILE: apiEnv,
      OPS_BROWSER_CORS_ORIGINS: 'https://esp.thienuy.edu.vn',
    });
    expect(fromCli.status, fromCli.stderr).toBe(0);
    const cliCalls = readFileSync(files.callLog, 'utf8');
    expect(cliCalls).toContain('OPTIONS /api/v1/ingest/browser https://vps.thienuy.edu.vn');
    expect(cliCalls).not.toContain('OPTIONS /api/v1/ingest/browser https://esp.thienuy.edu.vn');
  });

  it('fails when any neighboring status changes, ingest falls through to Platform, JSON is wrong, allowlist is missing, or CORS fails', () => {
    const files = fixture();
    expect(run(files, ['--record-baseline']).status).toBe(0);
    expect(run(files).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_FAIL_ROUTE: '/' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_FAIL_ROUTE: '/api/v1/payments/payos/status' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_FAIL_ROUTE: '/api/v1/auth/session' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_PLATFORM_404: '1' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_BAD_SHAPE: '1' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_FAIL_ROUTE: '/api/v1/ingest/browser' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_ALLOW_TRACUU: '1' }).status).not.toBe(0);
    expect(
      run(files, [], {
        OPS_API_ENV_FILE: apiEnvExample,
        OPS_SMOKE_CORS_ALLOWLIST: 'https://vps.thienuy.edu.vn,https://esp.thienuy.edu.vn,https://thienuy.edu.vn',
      }).status
    ).not.toBe(0);
    expect(
      run(files, [], {
        OPS_API_ENV_FILE: apiEnvExample,
        OPS_SMOKE_CORS_ALLOWLIST: 'https://man.thienuy.edu.vn,https://vps.thienuy.edu.vn,https://esp.thienuy.edu.vn',
      }).status
    ).not.toBe(0);
    expect(run(files, ['--allowed-origins', 'https://tracuu.thienuy.edu.vn']).status).not.toBe(0);
    expect(run(files, ['--allowed-origins', '']).status).not.toBe(0);
    expect(run(files, ['--api-env-file', ''], { OPS_API_ENV_FILE: apiEnvExample }).status).not.toBe(0);
    expect(run(files, ['--api-env-file', join(files.root, 'missing.env')]).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: join(files.root, 'missing.env') }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_BLOCKED_STATUS: '403', OPS_SMOKE_BLOCKED_ACAO: '1' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_BLOCKED_STATUS: '204', OPS_SMOKE_BLOCKED_ACAO: '1' }).status).not.toBe(0);
    expect(run(files, [], { OPS_API_ENV_FILE: apiEnvExample, OPS_SMOKE_BLOCKED_STATUS: '404' }).status).not.toBe(0);
  }, 25_000);
});
