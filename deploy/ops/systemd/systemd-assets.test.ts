import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const systemdDirectory = new URL('./', import.meta.url);
const environmentDirectory = new URL('../env/', import.meta.url);

const services = {
  api: {
    executable: '/usr/bin/node apps/api/dist/apps/api/src/runtime/main.js',
    user: 'edutrack-ops-api',
    group: 'edutrack-ops-api',
    writablePaths: ['/var/lib/edutrack-ops/object-store', '/var/lib/edutrack-ops/telemetry/api']
  },
  web: {
    executable: '/usr/bin/node dist/server/web-server.js',
    user: 'edutrack-ops-web',
    group: 'edutrack-ops-shared',
    workingDirectory: '/srv/edutrack-ops/current/apps/web',
    writablePaths: ['/srv/edutrack-ops/shared', '/var/lib/edutrack-ops/telemetry/web']
  },
  collector: {
    executable: '/usr/bin/node apps/web/dist/server/collector-entry.js',
    user: 'edutrack-ops-collector',
    group: 'edutrack-ops-shared',
    writablePaths: ['/srv/edutrack-ops/shared', '/var/lib/edutrack-ops/telemetry/collector']
  },
  processor: {
    executable: '/usr/bin/node apps/processor/dist/apps/processor/src/runtime/main.js',
    user: 'edutrack-ops-processor',
    group: 'edutrack-ops-processor',
    writablePaths: ['/var/lib/edutrack-ops/telemetry/processor']
  },
  notifier: {
    executable: '/usr/bin/node apps/notifier/dist/apps/notifier/src/runtime/main.js',
    user: 'edutrack-ops-notifier',
    group: 'edutrack-ops-notifier',
    writablePaths: ['/var/lib/edutrack-ops/telemetry/notifier']
  },
  'sql-worker': {
    executable: '/usr/bin/node apps/sql-worker/dist/apps/sql-worker/src/index.js',
    user: 'edutrack-ops-sql-worker',
    group: 'edutrack-ops-sql',
    writablePaths: ['/run/edutrack-ops', '/var/lib/edutrack-ops/telemetry/sql-worker']
  },
  migrate: {
    executable: '/usr/bin/node apps/api/dist/apps/api/src/cli/migrate.js',
    user: 'edutrack-ops-migrate',
    group: 'edutrack-ops-migrate',
    writablePaths: ['/var/lib/edutrack-ops/telemetry/migrate']
  }
} as const;

async function unit(name: string): Promise<string> {
  return readFile(new URL(`edutrack-ops-${name}.service`, systemdDirectory), 'utf8');
}

function setting(contents: string, name: string): string[] {
  return contents
    .split('\n')
    .filter((line) => line.startsWith(`${name}=`))
    .map((line) => line.slice(name.length + 1));
}

function groupHasPermission(mode: number, permission: number): boolean {
  return (mode & permission) === permission;
}

function canConnectUnixSocket(input: {
  directoryMode: number;
  socketMode: number;
  directoryGroup: string;
  socketGroup: string;
  identityGroups: string[];
}): boolean {
  const isSocketGroupMember = input.identityGroups.includes(input.socketGroup);
  const canTraverseDirectory =
    input.identityGroups.includes(input.directoryGroup) &&
    groupHasPermission(input.directoryMode, 0o010);
  const canReadAndWriteSocket = isSocketGroupMember && groupHasPermission(input.socketMode, 0o060);
  return canTraverseDirectory && canReadAndWriteSocket;
}

describe('canonical Ops systemd assets', () => {
  it('ships U6 retention behind a disabled timer and a dark retention_purge flag', async () => {
    const service = await readFile(new URL('edutrack-ops-u6-retention.service', systemdDirectory), 'utf8');
    const timer = await readFile(new URL('edutrack-ops-u6-retention.timer', systemdDirectory), 'utf8');
    const topology = JSON.parse(
      await readFile(new URL('../release-topology.json', import.meta.url), 'utf8')
    ) as { units: string[]; sockets: string[] };

    expect(setting(service, 'User')).toEqual(['edutrack-ops-retention']);
    expect(setting(service, 'Group')).toEqual(['edutrack-ops-retention']);
    expect(setting(service, 'ExecStart')).toEqual([
      '/usr/bin/node /srv/edutrack-ops/current/apps/processor/dist/apps/processor/src/jobs/privilegedAuditRetention.js --apply'
    ]);
    expect(setting(service, 'LoadCredential')).toEqual([
      'ops-retention-database-url:/etc/edutrack-ops/credentials/ops-retention-database-url',
      'ops-u6-checkpoint-signing-key:/etc/edutrack-ops/credentials/ops-u6-checkpoint-signing-key'
    ]);
    expect(setting(service, 'ReadWritePaths')).toEqual([
      '/var/lib/edutrack-ops/audit-checkpoint/spool'
    ]);
    expect(setting(service, 'ReadOnlyPaths')).toEqual([
      '/var/lib/edutrack-ops/audit-checkpoint/receipt'
    ]);
    expect(setting(service, 'SupplementaryGroups')).toEqual([
      'edutrack-ops-audit-checkpoint'
    ]);
    expect(service).not.toMatch(/postgres(?:ql)?:\/\//iu);
    expect(timer).toContain('OnCalendar=*-*-* 05:00:00');
    expect(timer).toContain('Unit=edutrack-ops-u6-retention.service');
    expect(timer).not.toContain('[Install]');
    expect(topology.units).not.toContain('edutrack-ops-u6-retention.service');
    expect(topology.units).not.toContain('edutrack-ops-u6-retention.timer');
    expect(topology.units).not.toContain('edutrack-ops-audit-checkpoint-upload.service');
    expect(topology.units).not.toContain('edutrack-ops-audit-checkpoint-upload.path');
  });

  it('isolates the B2 uploader UID and credentials from the U6 signer', async () => {
    const signer = await readFile(
      new URL('edutrack-ops-u6-retention.service', systemdDirectory),
      'utf8'
    );
    const uploader = await readFile(
      new URL('edutrack-ops-audit-checkpoint-upload.service', systemdDirectory),
      'utf8'
    );
    const path = await readFile(
      new URL('edutrack-ops-audit-checkpoint-upload.path', systemdDirectory),
      'utf8'
    );
    const sharedFiles = await readFile(
      new URL('edutrack-ops-audit-checkpoint.sysusers.conf', systemdDirectory),
      'utf8'
    );
    const sharedDirectories = await readFile(
      new URL('edutrack-ops-audit-checkpoint.tmpfiles.conf', systemdDirectory),
      'utf8'
    );

    expect(setting(signer, 'User')).toEqual(['edutrack-ops-retention']);
    expect(setting(signer, 'LoadCredential')).toEqual([
      'ops-retention-database-url:/etc/edutrack-ops/credentials/ops-retention-database-url',
      'ops-u6-checkpoint-signing-key:/etc/edutrack-ops/credentials/ops-u6-checkpoint-signing-key'
    ]);
    expect(setting(signer, 'ReadWritePaths')).toEqual([
      '/var/lib/edutrack-ops/audit-checkpoint/spool'
    ]);
    expect(setting(signer, 'ReadOnlyPaths')).toEqual([
      '/var/lib/edutrack-ops/audit-checkpoint/receipt'
    ]);
    expect(signer).not.toContain('rclone');
    expect(signer).not.toContain('RCLONE_CONFIG');

    expect(setting(uploader, 'User')).toEqual(['deploy']);
    expect(setting(uploader, 'Group')).toEqual(['deploy']);
    expect(setting(uploader, 'EnvironmentFile')).toEqual([
      '/etc/edutrack-ops/audit-checkpoint-upload.env'
    ]);
    expect(setting(uploader, 'LoadCredential')).toEqual([
      'rclone.conf:/home/deploy/.config/rclone/rclone.conf'
    ]);
    expect(setting(uploader, 'LoadCredential').join('\n')).not.toMatch(
      /signing-key|database-url/iu
    );
    expect(setting(uploader, 'SupplementaryGroups')).toEqual([
      'edutrack-ops-audit-checkpoint'
    ]);
    expect(setting(uploader, 'ReadOnlyPaths')).toEqual([
      '/var/lib/edutrack-ops/audit-checkpoint/spool'
    ]);
    expect(setting(uploader, 'ReadWritePaths')).toEqual([
      '/var/lib/edutrack-ops/audit-checkpoint/receipt'
    ]);
    expect(setting(uploader, 'InaccessiblePaths')).toContain(
      '/run/credentials/edutrack-ops-u6-retention.service'
    );
    expect(setting(uploader, 'CapabilityBoundingSet')).toEqual(['']);
    expect(uploader).toContain('NoNewPrivileges=true');
    expect(uploader).toContain('PrivateTmp=true');
    expect(uploader).toContain('ProtectSystem=strict');
    expect(uploader).not.toContain('OPS_SECRET_DIRECTORY');
    expect(uploader).not.toContain('ops-u6-checkpoint-signing-key');
    expect(uploader).not.toContain('ops-retention-database-url');
    expect(signer).not.toContain('RCLONE_CONFIG');

    expect(path).toContain(
      'PathChanged=/var/lib/edutrack-ops/audit-checkpoint/spool/latest.json'
    );
    expect(path).toContain('Unit=edutrack-ops-audit-checkpoint-upload.service');
    expect(path).toContain('WantedBy=multi-user.target');
    expect(sharedFiles).toContain('g edutrack-ops-audit-checkpoint -');
    expect(sharedDirectories).toContain(
      'd /var/lib/edutrack-ops/audit-checkpoint/spool 2750 edutrack-ops-retention edutrack-ops-audit-checkpoint -'
    );
    expect(sharedDirectories).toContain(
      'd /var/lib/edutrack-ops/audit-checkpoint/receipt 2750 deploy edutrack-ops-audit-checkpoint -'
    );
    const environmentExample = await readFile(
      new URL('../env/audit-checkpoint-upload.env.example', systemdDirectory),
      'utf8'
    );
    expect(environmentExample).toContain('POSTGRES_BACKUP_RCLONE_REMOTE=');
    expect(environmentExample).not.toMatch(/(?:secret|key|token|password)\s*=/iu);
  });

  it('runs config-agent smoke commands in isolated credentialed transient units', async () => {
    const deploy = await readFile(new URL('../scripts/deploy-release.sh', import.meta.url), 'utf8');
    const telemetryCanary = await readFile(
      new URL('../../../apps/api/src/cli/telemetry-canary.ts', import.meta.url),
      'utf8'
    );

    expect(deploy).toContain('/usr/bin/systemd-run');
    expect(deploy).not.toContain('Environment=OPS_SECRET_DIRECTORY=%d');
    expect(deploy).toContain('--uid="$API_IDENTITY"');
    expect(deploy).toContain('--property="EnvironmentFile=$API_ENV"');
    expect(deploy).toContain(
      '--property="LoadCredential=config-agent-protocol-hmac:$CONFIG_DIRECTORY/credentials/config-agent-protocol-hmac"'
    );
    expect(deploy).toContain(
      '--property="LoadCredential=ops-telemetry-hmac:$CONFIG_DIRECTORY/credentials/ops-telemetry-hmac"'
    );
    expect(deploy).toContain(
      '--property="ReadWritePaths=/var/lib/edutrack-ops/telemetry/config-agent-smoke"'
    );
    expect(deploy).toContain('telemetry-canary');
    expect(telemetryCanary).toContain('configureOpsSecretDirectory(process.env)');
    expect(deploy).toContain(
      '--property="LoadCredential=ops-database-url:$CONFIG_DIRECTORY/credentials/ops-database-url"'
    );
    expect(deploy).toContain(
      '--property="ReadWritePaths=/var/lib/edutrack-ops/telemetry/telemetry-canary"'
    );
    expect(deploy).toContain('--property="RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6"');
    expect(deploy).toContain('request_as_api agent.capabilities');
    expect(deploy).toContain('request_as_api inventory.read');
  });

  it('defines an unprivileged host log writer: journal/adm groups only, private state, loopback ingest, no capabilities', async () => {
    const writer = await readFile(
      new URL('edutrack-ops-logagent-writer.service', systemdDirectory),
      'utf8'
    );

    expect(setting(writer, 'User')).toEqual(['edutrack-ops-logagent']);
    expect(setting(writer, 'Group')).toEqual(['edutrack-ops-logagent']);
    expect(setting(writer, 'SupplementaryGroups')).toEqual(['adm systemd-journal']);
    expect(setting(writer, 'ExecStart')).toEqual([
      '/usr/bin/node /srv/edutrack-ops/current/apps/api/dist/apps/api/src/logagent/writer.js'
    ]);
    expect(setting(writer, 'StateDirectory')).toEqual(['edutrack-ops-logagent']);
    expect(setting(writer, 'StateDirectoryMode')).toEqual(['0700']);
    expect(setting(writer, 'ConditionPathExists')).toEqual([
      '/etc/edutrack-ops/logagent/sources.json'
    ]);
    expect(setting(writer, 'LoadCredential')).toEqual([
      'ops-log-writer-hmac:/etc/edutrack-ops/credentials/ops-log-writer-hmac'
    ]);
    expect(setting(writer, 'Environment')).toEqual([
      'OPS_LOG_SOURCE_MANIFEST=/etc/edutrack-ops/logagent/sources.json',
      'OPS_LOG_INGEST_URL=http://127.0.0.1:3102'
    ]);
    for (const [key, value] of [
      ['NoNewPrivileges', 'true'],
      ['ProtectSystem', 'strict'],
      ['ProtectHome', 'true'],
      ['PrivateTmp', 'true'],
      ['RestrictAddressFamilies', 'AF_UNIX AF_INET AF_INET6'],
      ['CapabilityBoundingSet', ''],
      ['UMask', '0077']
    ] as const) {
      expect(setting(writer, key), key).toEqual([value]);
    }
    // read-only host: nothing but the state directory is writable, no secrets/env of other services
    expect(setting(writer, 'ReadWritePaths')).toEqual([]);
    expect(writer).not.toMatch(/api\.env|database-url|sql-worker|\/run\/edutrack-ops\b/u);
    // not auto-enabled by the release topology: it needs host provisioning first
    const topology = JSON.parse(
      await readFile(new URL('../release-topology.json', import.meta.url), 'utf8')
    ) as { units: string[]; sockets: string[] };
    expect(topology.units).not.toContain('edutrack-ops-logagent-writer.service');
  });

  it('defines an unprivileged on-host log reader: own UID, unix socket only, no network, no journal group, not auto-enabled', async () => {
    const reader = await readFile(
      new URL('edutrack-ops-logagent-reader.service', systemdDirectory),
      'utf8'
    );

    expect(setting(reader, 'User')).toEqual(['edutrack-ops-logreader']);
    expect(setting(reader, 'Group')).toEqual(['edutrack-ops-log-broker']);
    expect(setting(reader, 'SupplementaryGroups')).toEqual(['adm']);
    expect(setting(reader, 'ExecStart')).toEqual([
      '/usr/bin/node /srv/edutrack-ops/current/apps/api/dist/apps/api/src/logagent/reader.js'
    ]);
    expect(setting(reader, 'RuntimeDirectory')).toEqual(['edutrack-ops-log']);
    expect(setting(reader, 'Environment')).toEqual([
      'OPS_LOG_SOURCE_MANIFEST=/etc/edutrack-ops/logagent/sources.json',
      'OPS_LOG_READER_SOCKET=/run/edutrack-ops-log/reader.sock'
    ]);
    for (const [key, value] of [
      ['NoNewPrivileges', 'true'],
      ['ProtectSystem', 'strict'],
      ['ProtectHome', 'true'],
      ['PrivateTmp', 'true'],
      ['RestrictAddressFamilies', 'AF_UNIX'],
      ['IPAddressDeny', 'any'],
      ['CapabilityBoundingSet', ''],
      ['UMask', '0007']
    ] as const) {
      expect(setting(reader, key), key).toEqual([value]);
    }
    expect(setting(reader, 'ReadWritePaths')).toEqual([]);
    expect(reader).not.toMatch(/systemd-journal|api\.env|database-url|sql-worker|logagent-writer/u);
    // a different UID from the writer: the reader can never touch the writer's spool or credential
    expect(setting(reader, 'User')).not.toEqual(['edutrack-ops-logagent']);
    expect(reader).not.toContain('LoadCredential');
    const topology = JSON.parse(
      await readFile(new URL('../release-topology.json', import.meta.url), 'utf8')
    ) as { units: string[] };
    expect(topology.units).not.toContain('edutrack-ops-logagent-reader.service');
  });

  it('defines a private config agent with an API-only socket boundary', async () => {
    const agent = await readFile(new URL('ops-config-agent.service', systemdDirectory), 'utf8');
    const api = await unit('api');

    expect(setting(agent, 'User')).toEqual(['edutrack-config-agent']);
    expect(setting(agent, 'Group')).toEqual(['edutrack-config-api']);
    expect(setting(agent, 'SupplementaryGroups')).toEqual([
      'edutrack-config-agent edutrack-ops edutrack-ops-api deploy'
    ]);
    expect(setting(agent, 'RuntimeDirectory')).toEqual(['edutrack-config-agent']);
    expect(setting(agent, 'RuntimeDirectoryMode')).toEqual(['0750']);
    expect(setting(agent, 'Environment')).toContain(
      'OPS_CONFIG_AGENT_FREEZE_VERIFIER_SOCKET_PATH=/run/edutrack-ops-api/config-agent-freeze.sock'
    );
    expect(setting(agent, 'StateDirectory')).toEqual(['edutrack-config-agent']);
    expect(setting(agent, 'StateDirectoryMode')).toEqual(['0700']);
    expect(setting(agent, 'ExecStart')).toEqual([
      '/usr/bin/node /srv/edutrack-ops/config-agent/current/apps/config-agent/dist/apps/config-agent/src/index.js'
    ]);
    expect(setting(agent, 'ReadWritePaths')).toEqual([
      '/var/lib/edutrack-config-agent',
      '/var/lib/edutrack-ops/telemetry/config-agent',
      '/srv/edutrack/shared',
      '/etc/edutrack-ops',
      '/srv/edutrack/staging',
      '/srv/edutrack/current',
      '/srv/edutrack/releases'
    ]);
    expect(setting(agent, 'ReadOnlyPaths')).toEqual([
      '/srv/edutrack-ops/config-agent/current',
      '-/etc/beszel/hub/hub.env',
      '-/etc/beszel/agent.env'
    ]);
    expect(setting(agent, 'RestrictAddressFamilies')).toEqual(['AF_UNIX AF_INET AF_INET6']);
    expect(setting(agent, 'CapabilityBoundingSet')).toEqual(['']);
    expect(setting(agent, 'AmbientCapabilities')).toEqual(['']);
    expect(setting(agent, 'SystemCallFilter')).toEqual(['@system-service']);
    expect(setting(agent, 'LimitNOFILE')).toEqual(['4096']);
    expect(setting(agent, 'MemoryMax')).toEqual(['256M']);
    expect(setting(agent, 'TasksMax')).toEqual(['64']);
    expect(setting(agent, 'StartLimitIntervalSec')).toEqual(['60s']);
    expect(setting(agent, 'StartLimitBurst')).toEqual(['5']);
    expect(setting(agent, 'LoadCredential')).toEqual([
      'config-agent-protocol-hmac:/etc/edutrack-ops/credentials/config-agent-protocol-hmac',
      'config-agent-fingerprint-hmac:/etc/edutrack-ops/credentials/config-agent-fingerprint-hmac',
      'config-agent-staging-key:/etc/edutrack-ops/credentials/config-agent-staging-key',
      'config-agent-snapshot-key:/etc/edutrack-ops/credentials/config-agent-snapshot-key',
      'ops-telemetry-hmac:/etc/edutrack-ops/credentials/ops-telemetry-hmac'
    ]);
    expect(agent).toContain('Before=edutrack-ops-api.service');
    expect(agent).toContain('After=local-fs.target');
    expect(agent).toContain('StandardOutput=journal');
    expect(agent).toContain('StandardError=journal');
    expect(agent).toContain('LogLevelMax=notice');
    expect(agent).toContain('NoNewPrivileges=true');
    expect(agent).toContain('PrivateTmp=true');
    expect(agent).toContain('PrivateDevices=true');
    expect(agent).toContain('ProtectHome=true');
    expect(agent).toContain('ProtectSystem=strict');
    expect(agent).toContain('RestrictNamespaces=true');
    expect(agent).toContain('RestrictSUIDSGID=true');
    expect(agent).toContain('LockPersonality=true');
    expect(agent).toContain('UMask=0007');
    expect(api).toContain('SupplementaryGroups=edutrack-config-api edutrack-ops-sql');
    expect(api).toContain(
      'LoadCredential=config-agent-protocol-hmac:/etc/edutrack-ops/credentials/config-agent-protocol-hmac'
    );
    expect(api).not.toContain('Requires=ops-config-agent.service');
    expect(api).not.toContain(
      'ExecStartPre=/usr/bin/test -S /run/edutrack-config-agent/agent.sock'
    );
  });

  it('declares explicit runtime directory and socket ownership in tmpfiles assets', async () => {
    const tmpfiles = await readFile(
      new URL('ops-config-agent.tmpfiles.conf', systemdDirectory),
      'utf8'
    );
    expect(tmpfiles).toContain(
      'd /run/edutrack-config-agent 0750 edutrack-config-api edutrack-config-api -'
    );
    expect(tmpfiles).toContain('agent.sock');
    expect(tmpfiles).toContain('0660');
  });

  it('keeps the config-agent environment dark by default and value-free', async () => {
    const environment = await readFile(
      new URL('config-agent.env.example', environmentDirectory),
      'utf8'
    );
    expect(environment).toContain('OPS_CONFIG_AGENT_ENABLED=false');
    expect(environment).toContain(
      'OPS_CONFIG_AGENT_SOCKET_PATH=/run/edutrack-config-agent/agent.sock'
    );
    expect(environment).toContain(
      'OPS_CONFIG_AGENT_PROTOCOL_HMAC_REFERENCE=config-agent-protocol-hmac'
    );
    expect(environment).toContain(
      'OPS_CONFIG_AGENT_FINGERPRINT_HMAC_REFERENCE=config-agent-fingerprint-hmac'
    );
    expect(environment).not.toMatch(
      /(?:postgres(?:ql)?:\/\/|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY)/iu
    );
  });

  it('declares the ingest-only and broker listeners with the broker dark by default (OM-12b)', async () => {
    const environment = await readFile(new URL('../env/api.env.example', import.meta.url), 'utf8');
    const values = new Map(
      environment
        .split('\n')
        .filter((line) => line && !line.startsWith('#'))
        .map(
          (line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const
        )
    );
    expect(values.get('OPS_INGEST_PORT')).toBe('3102');
    expect(values.get('OPS_BROKER_PORT')).toBe('3103');
    expect(values.get('OPS_BROKER_ENABLED')).toBe('false');
    // Nothing platform-related is referenced until the broker is deliberately enabled.
    expect([...values.keys()].filter((name) => name.startsWith('OPS_PLATFORM_'))).toEqual([]);
    // The unit keeps its unprivileged user; listeners are configured only through the environment file.
    const unit = await readFile(new URL('./edutrack-ops-api.service', import.meta.url), 'utf8');
    expect(unit).toContain('User=edutrack-ops-api');
    expect(unit).toContain('EnvironmentFile=/etc/edutrack-ops/api.env');
  });

  it('does not require gated SQL credentials while both SQL rollout gates are dark', async () => {
    const [apiEnvironment, sqlWorkerEnvironment, manifestContents] = await Promise.all([
      readFile(new URL('../env/api.env.example', import.meta.url), 'utf8'),
      readFile(new URL('../env/sql-worker.env.example', import.meta.url), 'utf8'),
      readFile(new URL('../config-agent/manifest.yaml', import.meta.url), 'utf8')
    ]);
    const manifest = parseYaml(manifestContents) as {
      sources: Array<{ id: string; group: string; mode: string }>;
    };
    const mandatorySourceIds = manifest.sources.map((source) => source.id);

    expect(apiEnvironment).toContain('OPS_SQL_WORKER_ENABLED=false');
    expect(sqlWorkerEnvironment).toContain('OPS_SQL_READ_ENABLED=false');
    expect(sqlWorkerEnvironment).toContain('OPS_DATABASE_EXPLORER_ENABLED=false');
    expect(sqlWorkerEnvironment).toContain('OPS_DATABASE_EDUTRACK_ENABLED=false');
    expect(sqlWorkerEnvironment).toContain('OPS_DATABASE_OPS_ENABLED=false');
    for (const [name, value] of apiEnvironment
      .split('\n')
      .concat(sqlWorkerEnvironment.split('\n'))
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)] as const;
      })) {
      if (
        /^OPS_(?:SQL_(?:WORKER|READ|MUTATION|DDL|BREAK_GLASS)|DATABASE_(?:EXPLORER|EDUTRACK|OPS))_ENABLED$/u.test(
          name
        )
      ) {
        expect(value, `${name} must remain disabled`).toBe('false');
      }
    }
    expect(mandatorySourceIds).not.toContain('ops.credentials.ops_sql_audit_encryption_key');
    expect(mandatorySourceIds).not.toContain('ops.credentials.production_read_database_url');
    expect(manifest.sources.find((source) => source.id === 'edutrack.shared_env')).toMatchObject({
      group: 'deploy',
      mode: '0640'
    });
    for (const sourceId of [
      'ops.credentials.ops_database_url',
      'ops.credentials.ops_session_pepper',
      'ops.credentials.ops_rate_limit_pepper',
      'ops.credentials.browser_context_edutrack_v1',
      'ops.credentials.ops_auth_session_pepper',
      'ops.credentials.ops_mfa_encryption_key',
      'ops.credentials.ops_password_fingerprint_pepper',
      'ops.credentials.ops_legacy_monitoring_hmac',
      'ops.credentials.ops_sql_worker_hmac',
      'ops.credentials.ops_telemetry_hmac'
    ]) {
      expect(manifest.sources.find((source) => source.id === sourceId)).toMatchObject({
        group: 'edutrack-config-agent',
        mode: '0440'
      });
    }
  });

  it('loads Explorer credentials only from an explicit drop-in after credential checks', async () => {
    const [worker, dropIn, installer] = await Promise.all([
      unit('sql-worker'),
      readFile(
        new URL('edutrack-ops-sql-worker-database-explorer.conf.template', systemdDirectory),
        'utf8'
      ),
      readFile(new URL('../scripts/install-systemd-assets.sh', import.meta.url), 'utf8')
    ]);
    const explorerCredentials = [
      'ops-database-edutrack-reader-url',
      'ops-database-ops-reader-url',
      'ops-database-cursor-key',
      'ops-database-policy-approval'
    ];

    for (const credential of explorerCredentials) {
      expect(setting(worker, 'LoadCredential')).not.toContain(
        `${credential}:/etc/edutrack-ops/credentials/${credential}`
      );
      expect(setting(dropIn, 'LoadCredential')).toContain(
        `${credential}:/etc/edutrack-ops/credentials/${credential}`
      );
      expect(installer).toContain(credential);
    }
    expect(installer).toContain('EDUTRACK_OPS_INSTALL_DATABASE_EXPLORER_DROPIN:-false');
    expect(installer).toContain('SQL_WORKER_DROPIN_DEST');
    expect(installer).toContain('validate_credential "$EXPLORER_');
  });

  it('contains the inactive install, signed negotiation, feature-flag, restart, and smoke sequence', async () => {
    const deploy = await readFile(new URL('../scripts/deploy-release.sh', import.meta.url), 'utf8');
    const install = await readFile(
      new URL('../scripts/install-systemd-assets.sh', import.meta.url),
      'utf8'
    );
    const configureTelemetry = await readFile(
      new URL('../scripts/configure-telemetry-environment.sh', import.meta.url),
      'utf8'
    );
    const smokeLauncher = await readFile(
      new URL('../../../apps/api/scripts/config-agent-smoke.sh', import.meta.url),
      'utf8'
    );
    expect(deploy.indexOf('install-systemd-assets.sh')).toBeGreaterThanOrEqual(0);
    expect(deploy).toContain('configure-telemetry-environment.sh');
    expect(deploy).toContain('provision-telemetry-spool.sh');
    expect(deploy).toContain('systemctl restart "$AGENT_SERVICE"');
    expect(deploy.indexOf('restart "$AGENT_SERVICE"')).toBeGreaterThan(
      deploy.indexOf('install-systemd-assets.sh')
    );
    expect(deploy.indexOf('"$TELEMETRY_ENVIRONMENT_CONFIGURER" "$RELEASE"')).toBeGreaterThan(
      deploy.indexOf('"$TELEMETRY_SPOOL_PROVISIONER"')
    );
    expect(deploy.indexOf('restart "$AGENT_SERVICE"')).toBeGreaterThan(
      deploy.indexOf('"$TELEMETRY_ENVIRONMENT_CONFIGURER" "$RELEASE"')
    );
    expect(deploy.indexOf('agent.capabilities')).toBeGreaterThan(
      deploy.indexOf('restart "$AGENT_SERVICE"')
    );
    expect(deploy.indexOf('test -S "$SOCKET"')).toBeGreaterThan(
      deploy.indexOf('restart "$AGENT_SERVICE"')
    );
    expect(deploy.indexOf('agent.capabilities')).toBeGreaterThan(
      deploy.indexOf('test -S "$SOCKET"')
    );
    expect(deploy.indexOf('OPS_VARIABLES_READ_ONLY_ENABLED=true')).toBeGreaterThan(
      deploy.indexOf('agent.capabilities')
    );
    expect(deploy.indexOf('enable "$AGENT_SERVICE"')).toBeGreaterThan(
      deploy.indexOf('inventory.read')
    );
    expect(deploy.indexOf('OPS_VARIABLES_READ_ONLY_ENABLED=true')).toBeGreaterThan(
      deploy.indexOf('enable "$AGENT_SERVICE"')
    );
    expect(deploy.indexOf('restart edutrack-ops-api.service')).toBeGreaterThan(
      deploy.indexOf('OPS_VARIABLES_READ_ONLY_ENABLED=true')
    );
    expect(deploy.indexOf('healthz')).toBeGreaterThan(
      deploy.indexOf('restart edutrack-ops-api.service')
    );
    expect(deploy.indexOf('api_ready=false')).toBeGreaterThan(
      deploy.indexOf('restart edutrack-ops-api.service')
    );
    expect(deploy).toContain('for _health_attempt in {1..30}; do');
    expect(deploy).toContain('[[ "$api_ready" == true ]] || fail CONFIG_AGENT_HTTP_SMOKE_FAILED');
    expect(deploy).toContain('OPS_VARIABLES_READ_ONLY_ENABLED=true');
    expect(configureTelemetry).toContain('OPS_TELEMETRY_ENV_CONFIGURED');
    expect(configureTelemetry).toContain('OPS_TELEMETRY_RELEASE_ID_MISMATCH');
    expect(configureTelemetry).toContain('OPS_PM2_ERROR_LOG_PATH');
    expect(configureTelemetry).toContain('mv -T');
    expect(deploy).toContain('inventory.read');
    expect(install).toContain('install -D -m 0755');
    expect(install).toContain('mv -T');
    expect(install).toContain('systemd-analyze verify');
    expect(install).toContain('systemctl daemon-reload');
    expect(install).toContain('chmod 0400');
    expect(install).toContain(
      'validate_credential "${OPS_CONFIG_AGENT_STAGING_KEY_SOURCE:-$STAGING_DEST}" 32'
    );
    expect(install).toContain(
      'validate_credential "${OPS_CONFIG_AGENT_SNAPSHOT_KEY_SOURCE:-$SNAPSHOT_DEST}" 32'
    );
    expect(install).toContain('process.argv.slice(2)');
    expect(install).not.toContain('process.argv.slice(1)');
    expect(install).toContain("mode.padStart(4, '0') !== source.mode");
    expect(install).toContain('chmod 0755 "$stage"');
    expect(install).toContain('readonly PLATFORM_GROUP=deploy');
    expect(install).toContain(
      'usermod --append --groups "$SOCKET_GROUP,$CONFIG_GROUP,$PLATFORM_GROUP" "$AGENT_USER"'
    );
    expect(install).toContain('chmod 0750 "$CONFIG_DIRECTORY" "$CREDENTIAL_DIRECTORY"');
    expect(install).toContain('/usr/local/libexec/edutrack-config-agent-smoke');
    expect(install).not.toMatch(/cat\s+.*(?:env|credential)/iu);
    expect(install).not.toContain('printf "%s" "$value"');
    expect(configureTelemetry).not.toMatch(/cat\s+.*(?:env|credential)/iu);
    expect(smokeLauncher).toContain(
      '/usr/bin/node /srv/edutrack-ops/current/apps/api/dist/apps/api/src/cli/smoke-config-agent.js'
    );
  });

  it('defines exactly the seven least-privilege service identities and entrypoints', async () => {
    expect(Object.keys(services)).toHaveLength(7);

    for (const [name, expected] of Object.entries(services)) {
      const contents = await unit(name);
      expect(setting(contents, 'User')).toEqual([expected.user]);
      expect(setting(contents, 'Group')).toEqual([expected.group]);
      expect(setting(contents, 'WorkingDirectory')).toEqual([
        'workingDirectory' in expected ? expected.workingDirectory : '/srv/edutrack-ops/current'
      ]);
      expect(setting(contents, 'ExecStart')).toEqual([expected.executable]);
      expect(setting(contents, 'ReadWritePaths')).toEqual(expected.writablePaths);
      expect(contents).toContain('NoNewPrivileges=true');
      expect(contents).toContain('PrivateTmp=true');
      expect(contents).toContain('ProtectHome=true');
      expect(contents).toContain('ProtectSystem=strict');
    }
  });

  it('keeps SQLite writes in the web and collector boundary while the verifier stays read-only', async () => {
    const units = await Promise.all(
      Object.keys(services).map(async (name) => [name, await unit(name)])
    );
    const sqliteServices = units
      .filter(([, contents]) => contents.includes('/srv/edutrack-ops/shared'))
      .map(([name]) => name);

    expect(sqliteServices).toEqual(['web', 'collector']);
    expect((await unit('api')).includes('/srv/edutrack-ops/shared')).toBe(false);
    expect(setting(await unit('api'), 'ReadWritePaths')).toEqual([
      '/var/lib/edutrack-ops/object-store',
      '/var/lib/edutrack-ops/telemetry/api'
    ]);
    const verifier = await readFile(
      new URL('edutrack-ops-alert-verifier.service', systemdDirectory),
      'utf8'
    );
    expect(setting(verifier, 'SupplementaryGroups')).toEqual(['edutrack-ops-shared']);
    expect(setting(verifier, 'ReadWritePaths')).toEqual([]);
    expect(verifier).toContain('ProtectSystem=strict');
  });

  it('gives only the SQL worker identity group-level access to the private SQL socket', async () => {
    const api = await unit('api');
    const worker = await unit('sql-worker');
    const socketGroup = 'edutrack-ops-sql';

    expect(setting(api, 'SupplementaryGroups')).toEqual(['edutrack-config-api edutrack-ops-sql']);
    expect(setting(api, 'RuntimeDirectory')).toEqual(['edutrack-ops-api']);
    expect(setting(api, 'RuntimeDirectoryMode')).toEqual(['0750']);
    expect(setting(worker, 'Group')).toEqual([socketGroup]);
    expect(setting(worker, 'SupplementaryGroups')).toEqual(['edutrack-ops-api']);
    expect(setting(worker, 'RuntimeDirectoryMode')).toEqual(['0750']);
    expect(setting(worker, 'Environment')).toContain(
      'OPS_SQL_FREEZE_VERIFIER_SOCKET_PATH=/run/edutrack-ops-api/sql-worker-freeze.sock'
    );

    const access = {
      directoryMode: 0o750,
      socketMode: 0o660,
      directoryGroup: setting(worker, 'Group')[0],
      socketGroup,
      identityGroups: [socketGroup]
    };
    expect(canConnectUnixSocket(access)).toBe(true);
    expect(canConnectUnixSocket({ ...access, identityGroups: ['edutrack-ops-unrelated'] })).toBe(
      false
    );
  });

  it('keeps the platform health token behind an opt-in collector drop-in', async () => {
    const collector = await unit('collector');
    const dropIn = await readFile(
      new URL(
        'optional/edutrack-ops-collector.service.d/20-platform-health.conf',
        systemdDirectory
      ),
      'utf8'
    );

    expect(collector).not.toContain('health-token');
    expect(setting(dropIn, 'LoadCredential')).toEqual([
      'edutrack-health-token:/etc/edutrack/health-token'
    ]);
    expect(dropIn).toContain('Environment=OPS_APP_HEALTH_TOKEN_FILE=%d/edutrack-health-token');
    expect(dropIn).not.toContain('ExecStart');
  });

  it('keeps alert sender credentials and verifier dependency behind an opt-in notifier drop-in', async () => {
    const notifier = await unit('notifier');
    const senderDropIn = await readFile(
      new URL('optional/edutrack-ops-notifier.service.d/90-alert-sender.conf', systemdDirectory),
      'utf8'
    );
    const verifier = await readFile(
      new URL('edutrack-ops-alert-verifier.service', systemdDirectory),
      'utf8'
    );
    const socket = await readFile(
      new URL('edutrack-ops-alert-verifier.socket', systemdDirectory),
      'utf8'
    );
    const directoryAcl = await readFile(
      new URL('edutrack-ops-alert-verifier.tmpfiles.conf', systemdDirectory),
      'utf8'
    );
    const directoryUnit = await readFile(
      new URL('edutrack-ops-alert-verifier-directory.service', systemdDirectory),
      'utf8'
    );
    const notifierEnvironment = await readFile(
      new URL('../env/notifier-alert.env.example', import.meta.url),
      'utf8'
    );
    const verifierEnvironment = await readFile(
      new URL('../env/alert-verifier.env.example', import.meta.url),
      'utf8'
    );
    const topology = JSON.parse(
      await readFile(new URL('../release-topology.json', import.meta.url), 'utf8')
    ) as { units: string[]; sockets: string[] };

    expect(setting(verifier, 'User')).toEqual(['edutrack-ops-alert-verifier']);
    expect(setting(verifier, 'Group')).toEqual(['edutrack-ops-alert-verifier']);
    expect(setting(verifier, 'SupplementaryGroups')).toEqual(['edutrack-ops-shared']);
    expect(setting(verifier, 'ExecStart')).toEqual([
      '/usr/bin/node apps/notifier/dist/apps/notifier/src/runtime/opsAlertVerifierMain.js'
    ]);
    expect(setting(verifier, 'EnvironmentFile')).toEqual([
      '/etc/edutrack-ops/alert-verifier.env'
    ]);
    expect(setting(verifier, 'LoadCredential')).toEqual([
      'ops-alert-platform-verifier-database-url:/etc/edutrack-ops/credentials/ops-alert-platform-verifier-database-url',
      'ops-alert-recipient-decryption-key:/etc/edutrack-ops/credentials/ops-alert-recipient-decryption-key'
    ]);
    expect(setting(verifier, 'ReadWritePaths')).toEqual([]);
    expect(verifier).toContain('ProtectSystem=strict');
    expect(verifier).not.toMatch(/api\.env|ops-database-url|zalo-access-token/iu);
    expect(verifierEnvironment).toContain(
      'OPS_ALERT_PLATFORM_VERIFIER_DATABASE_URL_REFERENCE=ops-alert-platform-verifier-database-url'
    );
    expect(verifierEnvironment).toContain(
      'OPS_ALERT_RECIPIENT_DECRYPTION_KEY_REFERENCE=ops-alert-recipient-decryption-key'
    );

    expect(setting(socket, 'ListenStream')).toEqual([
      '/run/edutrack-ops/alert-recipient-verifier.sock'
    ]);
    expect(setting(socket, 'FileDescriptorName')).toEqual(['alert-recipient-verifier']);
    expect(setting(socket, 'SocketUser')).toEqual(['edutrack-ops-alert-verifier']);
    expect(setting(socket, 'SocketGroup')).toEqual(['edutrack-ops-notifier']);
    expect(setting(socket, 'SocketMode')).toEqual(['0660']);
    expect(notifier).not.toContain('edutrack-ops-alert-verifier.socket');
    expect(notifier).not.toContain('/etc/edutrack-ops/notifier-alert.env');
    expect(setting(notifier, 'LoadCredential')).not.toContain(
      'zalo-access-token:/etc/edutrack-ops/credentials/zalo-access-token'
    );
    expect(senderDropIn).toContain('Requires=edutrack-ops-alert-verifier.socket');
    expect(senderDropIn).toContain('After=edutrack-ops-alert-verifier.socket');
    expect(senderDropIn).toContain('PartOf=edutrack-ops-alert-verifier.socket');
    expect(setting(senderDropIn, 'EnvironmentFile')).toEqual([
      '/etc/edutrack-ops/notifier-alert.env'
    ]);
    expect(setting(senderDropIn, 'LoadCredential')).toEqual([
      'zalo-access-token:/etc/edutrack-ops/credentials/zalo-access-token'
    ]);
    expect(notifierEnvironment).toContain('OPS_ALERT_CHANNEL=zalo');
    expect(notifierEnvironment).toContain(
      'OPS_ALERT_ZALO_ACCESS_TOKEN_REFERENCE=zalo-access-token'
    );
    expect(notifierEnvironment).not.toMatch(/PLATFORM_VERIFIER|RECIPIENT_DECRYPTION/iu);
    expect(setting(notifier, 'SupplementaryGroups')).not.toContain('edutrack-ops-sql');
    expect(directoryAcl.trim()).toBe(
      'a+ /run/edutrack-ops - - - - u:edutrack-ops-notifier:--x'
    );
    expect(directoryUnit).toContain(
      'ExecStart=/usr/bin/systemd-tmpfiles --create /srv/edutrack-ops/current/deploy/ops/systemd/edutrack-ops-alert-verifier.tmpfiles.conf'
    );
    // The verifier service is installed for socket activation, but activation does not start it.
    expect(topology.units).toEqual(
      expect.arrayContaining([
        'edutrack-ops-notifier.service',
        'edutrack-ops-alert-verifier.service',
        'edutrack-ops-alert-verifier-directory.service'
      ])
    );
    expect(topology.sockets).toContain('edutrack-ops-alert-verifier.socket');
  });

  it('injects the monitoring adapter HMAC independently into both loopback services', async () => {
    const api = await unit('api');
    const web = await unit('web');
    expect(api).toContain(
      'LoadCredential=ops-legacy-monitoring-hmac:/etc/edutrack-ops/credentials/ops-legacy-monitoring-hmac'
    );
    expect(web).toContain(
      'LoadCredential=ops-legacy-monitoring-hmac:/etc/edutrack-ops/credentials/ops-legacy-monitoring-hmac'
    );
    expect(web).toContain(
      'Environment=OPS_LEGACY_MONITORING_HMAC_FILE=%d/ops-legacy-monitoring-hmac'
    );
  });

  it('gives each Ops service the shared telemetry credential and only its own spool directory', async () => {
    const telemetryServices = {
      api: '/var/lib/edutrack-ops/telemetry/api',
      processor: '/var/lib/edutrack-ops/telemetry/processor',
      notifier: '/var/lib/edutrack-ops/telemetry/notifier',
      web: '/var/lib/edutrack-ops/telemetry/web',
      collector: '/var/lib/edutrack-ops/telemetry/collector',
      'sql-worker': '/var/lib/edutrack-ops/telemetry/sql-worker',
      migrate: '/var/lib/edutrack-ops/telemetry/migrate'
    } as const;

    for (const [name, spoolDirectory] of Object.entries(telemetryServices)) {
      const contents = await unit(name);
      expect(contents).toContain(
        'LoadCredential=ops-telemetry-hmac:/etc/edutrack-ops/credentials/ops-telemetry-hmac'
      );
      expect(setting(contents, 'ReadWritePaths')).toContain(spoolDirectory);
    }
    const agent = await readFile(new URL('ops-config-agent.service', systemdDirectory), 'utf8');
    expect(agent).toContain(
      'LoadCredential=ops-telemetry-hmac:/etc/edutrack-ops/credentials/ops-telemetry-hmac'
    );
    expect(setting(agent, 'ReadWritePaths')).toContain(
      '/var/lib/edutrack-ops/telemetry/config-agent'
    );

    const provision = await readFile(
      new URL('../scripts/provision-telemetry-spool.sh', import.meta.url),
      'utf8'
    );
    for (const entry of [
      'edutrack-ops-migrate:edutrack-ops-migrate:migrate',
      'edutrack-config-agent:edutrack-config-api:config-agent-cleanup',
      'edutrack-ops-collector:edutrack-ops-shared:failsafe',
      'edutrack-ops-api:edutrack-ops-api:bootstrap-owner',
      'edutrack-ops-api:edutrack-ops-api:config-agent-smoke',
      'edutrack-ops-api:edutrack-ops-api:telemetry-canary',
      'edutrack-ops-web:edutrack-ops-shared:provision-user',
      'edutrack-ops-collector:edutrack-ops-shared:beszel-smoke'
    ]) {
      expect(provision).toContain(entry);
    }
  });

  it('keeps collector watchdog and failure notification under the collector identity', async () => {
    const collector = await unit('collector');
    const failed = await readFile(
      new URL('edutrack-ops-collector-failed@.service', systemdDirectory),
      'utf8'
    );

    expect(collector).toContain('OnFailure=edutrack-ops-collector-failed@%n.service');
    expect(collector).toContain('WatchdogSec=45s');
    expect(collector).toContain('NotifyAccess=all');
    expect(setting(failed, 'User')).toEqual(['edutrack-ops-collector']);
    expect(setting(failed, 'Group')).toEqual(['edutrack-ops-shared']);
    expect(setting(failed, 'WorkingDirectory')).toEqual(['/srv/edutrack-ops/current']);
    expect(setting(failed, 'ExecStart')).toEqual([
      '/usr/bin/node apps/web/dist/server/failsafe-entry.js'
    ]);
    expect(failed).toContain(
      'LoadCredential=ops-telemetry-hmac:/etc/edutrack-ops/credentials/ops-telemetry-hmac'
    );
    expect(failed).toContain('Environment=OPS_TELEMETRY_HMAC_FILE=%d/ops-telemetry-hmac');
    expect(setting(failed, 'ReadWritePaths')).toEqual([
      '/srv/edutrack-ops/shared',
      '/var/lib/edutrack-ops/telemetry/failsafe'
    ]);
  });

  it('gives config-agent cleanup its own telemetry credential and spool', async () => {
    const cleanup = await readFile(
      new URL('ops-config-agent-cleanup.service', systemdDirectory),
      'utf8'
    );

    expect(cleanup).toContain(
      'LoadCredential=ops-telemetry-hmac:/etc/edutrack-ops/credentials/ops-telemetry-hmac'
    );
    expect(cleanup).toContain('Environment=OPS_TELEMETRY_HMAC_FILE=%d/ops-telemetry-hmac');
    expect(setting(cleanup, 'ReadWritePaths')).toEqual([
      '/var/lib/edutrack-config-agent',
      '/var/lib/edutrack-ops/telemetry/config-agent-cleanup'
    ]);
  });

  it('keeps checked-in web and collector environments as empty secret placeholders', async () => {
    const web = await readFile(new URL('web.env.example', environmentDirectory), 'utf8');
    const collector = await readFile(
      new URL('collector.env.example', environmentDirectory),
      'utf8'
    );
    const secretAssignments =
      /^(?:OPS_(?:DATA_KEY|ALERT_ZALO_BOT_TOKEN|ZALO_WEBHOOK_SECRET|ZALO_LINK_CODE_PEPPER|ZALO_CHAT_HASH_SECRET|ZALO_RECIPIENT_KEY|MONITOR_DATABASE_URL|ALERT_ZALO_RECIPIENT_UIDS|BESZEL_PASSWORD))=(.*)$/gmu;

    for (const environment of [web, collector]) {
      for (const match of environment.matchAll(secretAssignments)) expect(match[1]).toBe('');
      expect(environment).not.toMatch(
        /(?:postgres(?:ql)?:\/\/|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY)/iu
      );
    }
  });

  it('contains no source-checkout path in canonical service or environment assets', async () => {
    const artifacts = [
      ...(await Promise.all(Object.keys(services).map(unit))),
      await readFile(new URL('edutrack-ops-collector-failed@.service', systemdDirectory), 'utf8'),
      await readFile(new URL('web.env.example', environmentDirectory), 'utf8'),
      await readFile(new URL('collector.env.example', environmentDirectory), 'utf8')
    ].join('\n');

    expect(artifacts).not.toMatch(/\/home\/|ops-console\/dist|\/srv\/edutrack\/current/iu);
  });
});
