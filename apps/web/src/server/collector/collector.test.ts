import { mkdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { MonitorName, MonitorSample } from '../../shared/models.js';
import type { AppProbeConfig } from './healthProbe.js';
import { createOpsStore } from '../storage/store.js';
import { runCollectorCycle, type CollectorDeps } from './collector.js';
import { createAuthService, provisionAccount } from '../security/auth.js';
import { createOpsApp } from '../http/app.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statfsSync: vi.fn(actual.statfsSync) };
});

function createBackupCycleFixture(directory: string, diskUsage: () => number) {
  const backupDirectory = join(directory, 'backups');
  const postgresDirectory = join(backupDirectory, 'postgres');
  mkdirSync(postgresDirectory, { recursive: true });
  const backupPath = join(postgresDirectory, 'db.age');
  writeFileSync(backupPath, 'encrypted');
  writeFileSync(`${backupPath}.sha256`, 'checksum');
  const offsiteLogPath = join(directory, 'backup.log');
  writeFileSync(
    offsiteLogPath,
    `2026-08-23T00:59:00Z encrypted PostgreSQL backup verified locally and offsite: ${backupPath}\n`
  );
  const cronLogPath = join(directory, 'cron.log');
  writeFileSync(cronLogPath, 'ops-cron job=nightly status=success\n');
  const pidPath = join(directory, 'app.pid');
  writeFileSync(pidPath, String(process.pid));
  const errorLogPath = join(directory, 'app-error.log');
  writeFileSync(errorLogPath, '');
  const dbPath = join(directory, 'ops.sqlite');
  const store = createOpsStore(dbPath);
  const deps: CollectorDeps = {
    config: {
      nodeEnv: 'test',
      dbPath,
      appUrl: 'http://127.0.0.1:3000',
      postgresUrl: 'postgres://test',
      pm2PidPath: pidPath,
      pm2ErrorLogPath: errorLogPath,
      cronLogPath,
      backupDir: backupDirectory,
      backupOffsiteLogPath: offsiteLogPath,
      zaloBotToken: 'test',
      recipientIds: [],
      zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
      zaloRecipientKey: Buffer.alloc(32),
      zaloTimeoutMs: 5000,
      beszel: { enabled: false }
    },
    store,
    histories: new Map(),
    backupDiskUsagePercent: diskUsage,
    appProbe: async (_config, kind, now = new Date()) => ({
      monitor: kind === 'liveness' ? 'app_liveness' : 'app_health',
      level: 'healthy',
      observedAt: now.toISOString(),
      latencyMs: 1,
      details: { probeOk: true },
      errorCode: null
    }),
    postgresProbe: async (_config, now = new Date()) => ({
      monitor: 'postgres',
      level: 'healthy',
      observedAt: now.toISOString(),
      latencyMs: 1,
      details: { probeOk: true },
      errorCode: null
    })
  };
  return { deps, store };
}

describe('collector cron and backup monitors', () => {
  it('probes the internal listener only when a health token file is configured', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-collector-health-'));
    const { deps, store } = createBackupCycleFixture(directory, () => 10);
    const seen: AppProbeConfig['internal'][] = [];
    const healthy = deps.appProbe!;
    deps.appProbe = (config, kind, now) => {
      seen.push(config.internal);
      return healthy(config, kind, now);
    };
    try {
      await runCollectorCycle(deps, new Date('2026-08-23T01:00:00Z'));
      const tokenFile = join(directory, 'health-token');
      writeFileSync(tokenFile, `${'c'.repeat(64)}\n`);
      deps.config.appHealthTokenFile = tokenFile;
      await runCollectorCycle(deps, new Date('2026-08-23T01:00:15Z'));
      expect(seen).toEqual([
        undefined,
        undefined,
        { token: 'c'.repeat(64) },
        { token: 'c'.repeat(64) }
      ]);
    } finally {
      store.getDatabaseForBackup().close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('captures the original Beszel probe error before converting it to a critical sample', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-collector-beszel-'));
    const pidPath = join(directory, 'app.pid');
    const errorLogPath = join(directory, 'app-error.log');
    const cronLogPath = join(directory, 'cron.log');
    writeFileSync(pidPath, String(process.pid));
    writeFileSync(errorLogPath, '');
    writeFileSync(cronLogPath, 'ops-cron job=nightly status=success\n');
    const original = new Error('Beszel unavailable');
    const captured: unknown[] = [];
    const store = createOpsStore(join(directory, 'ops.sqlite'));
    try {
      await runCollectorCycle(
        {
          config: {
            nodeEnv: 'test',
            dbPath: join(directory, 'ops.sqlite'),
            appUrl: 'http://127.0.0.1:3000',
            postgresUrl: 'postgres://test',
            pm2PidPath: pidPath,
            pm2ErrorLogPath: errorLogPath,
            cronLogPath,
            backupDir: directory,
            zaloBotToken: 'test',
            recipientIds: [],
            zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
            zaloRecipientKey: Buffer.alloc(32),
            zaloTimeoutMs: 5000,
            beszel: {
              enabled: true,
              baseUrl: 'http://127.0.0.1:8090',
              username: 'ops-telemetry@thienuy.invalid',
              passwordFile: join(directory, 'beszel-password'),
              systemId: 'abc123def456ghi',
              timeoutMs: 5000
            }
          },
          store,
          histories: new Map(),
          telemetry: { captureException: (error) => captured.push(error) },
          beszelProbe: async () => {
            throw original;
          },
          appProbe: async (_config, kind, observedAt = new Date('2026-09-04T00:00:00.000Z')) => ({
            monitor: kind === 'liveness' ? 'app_liveness' : 'app_health',
            level: 'healthy',
            observedAt: observedAt.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          }),
          postgresProbe: async (_config, observedAt = new Date('2026-09-04T00:00:00.000Z')) => ({
            monitor: 'postgres',
            level: 'healthy',
            observedAt: observedAt.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          })
        },
        new Date('2026-09-04T00:00:00.000Z')
      );

      expect(captured).toEqual([original]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports a log-reader failure while continuing the collection cycle', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-collector-log-reader-'));
    const pidPath = join(directory, 'app.pid');
    const cronLogPath = join(directory, 'cron.log');
    writeFileSync(pidPath, String(process.pid));
    writeFileSync(cronLogPath, 'ops-cron job=nightly status=success\n');
    const captured: unknown[] = [];
    const store = createOpsStore(join(directory, 'ops.sqlite'));
    try {
      await runCollectorCycle(
        {
          config: {
            nodeEnv: 'test',
            dbPath: join(directory, 'ops.sqlite'),
            appUrl: 'http://127.0.0.1:3000',
            postgresUrl: 'postgres://test',
            pm2PidPath: pidPath,
            pm2ErrorLogPath: join(directory, 'missing-app-error.log'),
            cronLogPath,
            backupDir: directory,
            zaloBotToken: 'test',
            recipientIds: [],
            zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
            zaloRecipientKey: Buffer.alloc(32),
            zaloTimeoutMs: 5000,
            beszel: { enabled: false }
          },
          store,
          histories: new Map(),
          telemetry: { captureException: (error) => captured.push(error) },
          appProbe: async (_config, kind, observedAt = new Date('2026-09-04T00:00:00.000Z')) => ({
            monitor: kind === 'liveness' ? 'app_liveness' : 'app_health',
            level: 'healthy',
            observedAt: observedAt.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          }),
          postgresProbe: async (_config, observedAt = new Date('2026-09-04T00:00:00.000Z')) => ({
            monitor: 'postgres',
            level: 'healthy',
            observedAt: observedAt.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          })
        },
        new Date('2026-09-04T00:00:00.000Z')
      );

      expect(captured).toEqual([expect.any(Error)]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: 'nested JSON',
      sentinel: 'TOPSECRET-MALFORMED-SINGLE-QUOTE-917406',
      line: (sentinel: string) => `error={"context":{"route":"/login"},"api_key":"${sentinel}"}`,
      expected: 'error=[payload redacted]'
    },
    {
      label: 'single-quoted object with an early closing brace',
      sentinel: 'TOPSECRET-MALFORMED-SINGLE-QUOTE-917406',
      line: (sentinel: string) => `error={'message':'literal }',"api_key":"${sentinel}"}`,
      expected: 'error=[payload redacted]'
    },
    {
      label: 'single-quoted array with an early closing bracket',
      sentinel: 'TOPSECRET-MALFORMED-SINGLE-QUOTE-917406',
      line: (sentinel: string) => `prefix=['literal ]',"secret":"${sentinel}"]`,
      expected: 'prefix=[payload redacted]'
    },
    {
      label: 'valid JSON prefix with malformed JSON continuation',
      sentinel: 'TOPSECRET-VALID-PREFIX-BYPASS-482901',
      line: (sentinel: string) => `error={"message":"literal }"},"private":"${sentinel}"}`,
      expected: 'error=[payload redacted]'
    },
    {
      label: 'valid JSON prefix with the reviewer quoted-key suffix',
      sentinel: 'TOPSECRET-POSTPREFIX-640177',
      line: (sentinel: string) => `error={"message":"ok"} "api_key":"${sentinel}"`,
      expected: 'error=[payload redacted]'
    }
  ])(
    'removes a $label sentinel before SQLite persistence and authenticated API output',
    async ({ line, expected, sentinel }) => {
      const directory = mkdtempSync(join(tmpdir(), 'ops-redaction-pipeline-'));
      const now = new Date('2026-08-23T01:00:00.000Z');
      const pidPath = join(directory, 'app.pid');
      const errorLogPath = join(directory, 'app-error.log');
      const cronLogPath = join(directory, 'cron.log');
      writeFileSync(pidPath, String(process.pid));
      writeFileSync(errorLogPath, `${line(sentinel)}\n`);
      writeFileSync(cronLogPath, 'ops-cron job=nightly status=success\n');
      const store = createOpsStore(join(directory, 'ops.sqlite'), () => now);
      const errorCursorStat = statSync(errorLogPath);
      store.setCursor(errorLogPath, { inode: Number(errorCursorStat.ino), offset: 0 });
      try {
        await runCollectorCycle(
          {
            config: {
              nodeEnv: 'test',
              dbPath: join(directory, 'ops.sqlite'),
              appUrl: 'http://127.0.0.1:3000',
              postgresUrl: 'postgres://test',
              pm2PidPath: pidPath,
              pm2ErrorLogPath: errorLogPath,
              cronLogPath,
              backupDir: directory,
              zaloBotToken: 'test',
              recipientIds: [],
              zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
              zaloRecipientKey: Buffer.alloc(32),
              zaloTimeoutMs: 5000,
              beszel: { enabled: false }
            },
            store,
            histories: new Map(),
            appProbe: async (_config, kind, observedAt = now) => ({
              monitor: kind === 'liveness' ? 'app_liveness' : 'app_health',
              level: 'healthy',
              observedAt: observedAt.toISOString(),
              latencyMs: 1,
              details: { probeOk: true },
              errorCode: null
            }),
            postgresProbe: async (_config, observedAt = now) => ({
              monitor: 'postgres',
              level: 'healthy',
              observedAt: observedAt.toISOString(),
              latencyMs: 1,
              details: { probeOk: true },
              errorCode: null
            })
          },
          now
        );

        const database = store.getDatabaseForBackup();
        const persisted = database
          .prepare("SELECT details_json FROM monitor_samples WHERE monitor = 'errors'")
          .get() as { details_json: string };
        expect(persisted.details_json).not.toContain(sentinel);

        const dataKey = Buffer.alloc(32, 7);
        const provisioned = provisionAccount(
          store,
          {
            username: 'ops-redaction',
            password: 'correct horse battery staple',
            totpSeed: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
          },
          dataKey,
          now
        );
        const auth = createAuthService({ store, dataKey, now: () => now });
        const session = auth.createSession(provisioned.account);
        const response = await request(createOpsApp({ store, auth }))
          .get('/api/overview')
          .set('Cookie', `__Host-ops_session=${session.token}`)
          .expect(200);
        expect(JSON.stringify(response.body)).not.toContain(sentinel);
        expect(response.body.latestByMonitor.errors.details.safeExcerpt).toBe(expected);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it('records independent cron and backup levels from the deployed backup layout', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-collector-'));
    const backupDirectory = join(directory, 'backups');
    const postgresDirectory = join(backupDirectory, 'postgres');
    mkdirSync(postgresDirectory, { recursive: true });
    const backupPath = join(postgresDirectory, 'edutrack-20260823.dump.age');
    writeFileSync(backupPath, 'encrypted');
    writeFileSync(`${backupPath}.sha256`, 'checksum');
    const cronLogPath = join(directory, 'cron.log');
    writeFileSync(cronLogPath, 'ops-cron job=nightly status=success\n');
    const pidPath = join(directory, 'app.pid');
    writeFileSync(pidPath, String(process.pid));
    const store = createOpsStore(join(directory, 'ops.sqlite'));
    const cursorStat = statSync(cronLogPath);
    store.setCursor(cronLogPath, { inode: Number(cursorStat.ino), offset: 0 });
    store.upsertIncident({
      dedupeKey: 'cron:backup_stale',
      monitor: 'cron',
      level: 'critical',
      state: 'open',
      recoveredAt: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
      note: null,
      safeSummary: 'cron critical',
      now: '2026-08-23T00:00:00Z'
    });
    store.upsertIncident({
      dedupeKey: 'backup:backup_stale',
      monitor: 'backup',
      level: 'critical',
      state: 'open',
      recoveredAt: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
      note: null,
      safeSummary: 'backup critical',
      now: '2026-08-23T00:00:00Z'
    });
    vi.mocked(statfsSync).mockImplementationOnce(
      () => ({ blocks: 100, bavail: 50 }) as ReturnType<typeof statfsSync>
    );
    try {
      await runCollectorCycle(
        {
          config: {
            nodeEnv: 'test',
            dbPath: join(directory, 'ops.sqlite'),
            appUrl: 'http://127.0.0.1:3000',
            postgresUrl: 'postgres://test',
            pm2PidPath: pidPath,
            pm2ErrorLogPath: join(directory, 'app-error.log'),
            cronLogPath,
            backupDir: backupDirectory,
            zaloBotToken: 'test',
            recipientIds: [],
            zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
            zaloRecipientKey: Buffer.alloc(32),
            zaloTimeoutMs: 5000,
            beszel: { enabled: false }
          },
          store,
          histories: new Map(),
          appProbe: async (_config, kind, now = new Date()) => ({
            monitor: kind === 'liveness' ? 'app_liveness' : 'app_health',
            level: 'healthy',
            observedAt: now.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          }),
          postgresProbe: async (_config, now = new Date()) => ({
            monitor: 'postgres',
            level: 'healthy',
            observedAt: now.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          })
        },
        new Date('2026-08-23T01:00:00Z')
      );

      const latest = store.readDashboardOverview().latestByMonitor;
      expect(latest.cron).toMatchObject({ level: 'healthy', errorCode: null });
      expect(latest.backup).toMatchObject({ level: 'warning', errorCode: 'backup_local_only' });
      expect(store.readDashboardOverview().openIncidents).toEqual([
        expect.objectContaining({
          monitor: 'backup',
          dedupeKey: 'backup:backup_local_only',
          state: 'open'
        })
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses the offsite log and injected disk reading before creating incidents', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-backup-offsite-collector-'));
    const backupDirectory = join(directory, 'backups');
    const postgresDirectory = join(backupDirectory, 'postgres');
    mkdirSync(postgresDirectory, { recursive: true });
    const backupPath = join(postgresDirectory, 'db.age');
    writeFileSync(backupPath, 'encrypted');
    writeFileSync(`${backupPath}.sha256`, 'checksum');
    const offsiteLogPath = join(directory, 'backup.log');
    writeFileSync(
      offsiteLogPath,
      '2026-08-23T00:59:00Z encrypted PostgreSQL backup verified locally and offsite: /srv/backups/db.age\n'
    );
    const cronLogPath = join(directory, 'cron.log');
    writeFileSync(cronLogPath, 'ops-cron job=nightly status=success\n');
    const pidPath = join(directory, 'app.pid');
    writeFileSync(pidPath, String(process.pid));
    writeFileSync(join(directory, 'app-error.log'), '');
    const store = createOpsStore(join(directory, 'ops.sqlite'));
    try {
      const transitions = await runCollectorCycle(
        {
          config: {
            nodeEnv: 'test',
            dbPath: join(directory, 'ops.sqlite'),
            appUrl: 'http://127.0.0.1:3000',
            postgresUrl: 'postgres://test',
            pm2PidPath: pidPath,
            pm2ErrorLogPath: join(directory, 'app-error.log'),
            cronLogPath,
            backupDir: backupDirectory,
            backupOffsiteLogPath: offsiteLogPath,
            zaloBotToken: 'test',
            recipientIds: [],
            zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
            zaloRecipientKey: Buffer.alloc(32),
            zaloTimeoutMs: 5000,
            beszel: { enabled: false }
          },
          store,
          histories: new Map(),
          backupDiskUsagePercent: () => 93,
          appProbe: async (_config, kind, now = new Date()) => ({
            monitor: kind === 'liveness' ? 'app_liveness' : 'app_health',
            level: 'healthy',
            observedAt: now.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          }),
          postgresProbe: async (_config, now = new Date()) => ({
            monitor: 'postgres',
            level: 'healthy',
            observedAt: now.toISOString(),
            latencyMs: 1,
            details: { probeOk: true },
            errorCode: null
          })
        },
        new Date('2026-08-23T01:00:00Z')
      );

      const backup = store.readDashboardOverview().latestByMonitor.backup;
      expect(backup).toMatchObject({
        level: 'healthy',
        errorCode: null,
        details: { localOnly: false, offsiteVerifiedAt: '2026-08-23T00:59:00.000Z' }
      });
      expect(transitions.filter((transition) => transition.monitor === 'backup')).toEqual([]);
      expect(store.readDashboardOverview().openIncidents).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('opens one disk warning only after 30 sustained minutes and recovers after the disk clears', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-backup-warning-sustain-'));
    let diskUsage = 86;
    const { deps, store } = createBackupCycleFixture(directory, () => diskUsage);
    const startedAt = Date.now();
    const backupTransitions = [];
    try {
      for (let cycle = 0; cycle < 125; cycle += 1) {
        const transitions = await runCollectorCycle(deps, new Date(startedAt + cycle * 15_000));
        const current = transitions.filter((transition) => transition.monitor === 'backup');
        if (cycle < 120) expect(current).toEqual([]);
        backupTransitions.push(...current);
      }

      expect(backupTransitions).toHaveLength(1);
      expect(backupTransitions[0]).toMatchObject({
        level: 'warning',
        dedupeKey: 'backup:backup_disk_warning'
      });
      expect(backupTransitions[0].sample.observedAt).toBe(
        new Date(startedAt + 30 * 60_000).toISOString()
      );
      expect(store.readDashboardOverview().openIncidents).toEqual([
        expect.objectContaining({
          monitor: 'backup',
          level: 'warning',
          dedupeKey: 'backup:backup_disk_warning',
          state: 'open'
        })
      ]);

      diskUsage = 79;
      const firstClear = await runCollectorCycle(deps, new Date(startedAt + 125 * 15_000));
      expect(firstClear.filter((transition) => transition.monitor === 'backup')).toEqual([]);
      const recovered = await runCollectorCycle(deps, new Date(startedAt + 126 * 15_000));
      expect(recovered.filter((transition) => transition.monitor === 'backup')).toMatchObject([
        { level: 'warning', transition: 'recovered', dedupeKey: 'backup:backup_disk_warning' }
      ]);
      expect(store.readDashboardOverview().openIncidents).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('opens a disk critical incident only after 30 sustained minutes above 92%', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-backup-critical-sustain-'));
    const { deps, store } = createBackupCycleFixture(directory, () => 93);
    const startedAt = Date.now();
    const backupTransitions = [];
    try {
      for (let cycle = 0; cycle < 125; cycle += 1) {
        const transitions = await runCollectorCycle(deps, new Date(startedAt + cycle * 15_000));
        const current = transitions.filter((transition) => transition.monitor === 'backup');
        if (cycle < 120) expect(current).toEqual([]);
        backupTransitions.push(...current);
      }

      expect(backupTransitions).toHaveLength(1);
      expect(backupTransitions[0]).toMatchObject({
        level: 'critical',
        dedupeKey: 'backup:backup_disk_critical'
      });
      expect(backupTransitions[0].sample.observedAt).toBe(
        new Date(startedAt + 30 * 60_000).toISOString()
      );
      expect(store.readDashboardOverview().openIncidents).toEqual([
        expect.objectContaining({
          monitor: 'backup',
          level: 'critical',
          dedupeKey: 'backup:backup_disk_critical',
          state: 'open'
        })
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not create a disk incident or transition for a five-minute 95% spike', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-backup-short-spike-'));
    let diskUsage = 95;
    const { deps, store } = createBackupCycleFixture(directory, () => diskUsage);
    const startedAt = Date.now();
    const backupTransitions = [];
    try {
      for (let cycle = 0; cycle <= 20; cycle += 1) {
        const transitions = await runCollectorCycle(deps, new Date(startedAt + cycle * 15_000));
        backupTransitions.push(
          ...transitions.filter((transition) => transition.monitor === 'backup')
        );
      }

      diskUsage = 79;
      for (let cycle = 21; cycle < 23; cycle += 1) {
        const transitions = await runCollectorCycle(deps, new Date(startedAt + cycle * 15_000));
        backupTransitions.push(
          ...transitions.filter((transition) => transition.monitor === 'backup')
        );
      }

      expect(backupTransitions).toEqual([]);
      expect(store.readDashboardOverview().openIncidents).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs Beszel at most once per minute and isolates a failed probe from legacy samples', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-beszel-collector-'));
    const pidPath = join(directory, 'app.pid');
    const cronLogPath = join(directory, 'cron.log');
    writeFileSync(pidPath, String(process.pid));
    writeFileSync(cronLogPath, 'ops-cron job=nightly status=success\n');
    writeFileSync(join(directory, 'beszel-password'), 'fixture-password\n');
    const store = createOpsStore(join(directory, 'ops.sqlite'));
    const config = {
      nodeEnv: 'test',
      dbPath: join(directory, 'ops.sqlite'),
      appUrl: 'http://127.0.0.1:3000',
      postgresUrl: 'postgres://test',
      pm2PidPath: pidPath,
      pm2ErrorLogPath: join(directory, 'app-error.log'),
      cronLogPath,
      backupDir: directory,
      zaloBotToken: 'test',
      recipientIds: [],
      zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
      zaloRecipientKey: Buffer.alloc(32),
      zaloTimeoutMs: 5000,
      beszel: {
        enabled: true as const,
        baseUrl: 'http://127.0.0.1:8090' as const,
        username: 'ops-telemetry@thienuy.invalid',
        passwordFile: join(directory, 'beszel-password'),
        systemId: 'abc123def456ghi',
        timeoutMs: 5000
      }
    };
    const beszelProbe = vi.fn(
      async (now: Date): Promise<MonitorSample[]> => [
        {
          monitor: 'beszel',
          level: 'critical',
          observedAt: now.toISOString(),
          latencyMs: null,
          details: { probeOk: false },
          errorCode: 'beszel_timeout'
        }
      ]
    );
    const deps = {
      config,
      store,
      histories: new Map<MonitorName, MonitorSample[]>(),
      beszelProbe,
      appProbe: async (_config: AppProbeConfig, kind: 'liveness' | 'health', now: Date) => ({
        monitor: kind === 'liveness' ? ('app_liveness' as const) : ('app_health' as const),
        level: 'healthy' as const,
        observedAt: now.toISOString(),
        latencyMs: 1,
        details: { probeOk: true },
        errorCode: null
      }),
      postgresProbe: async (_config: { postgresUrl: string }, now = new Date()) => ({
        monitor: 'postgres' as const,
        level: 'healthy' as const,
        observedAt: now.toISOString(),
        latencyMs: 1,
        details: { probeOk: true },
        errorCode: null
      })
    };
    try {
      for (const second of [0, 15, 59, 60])
        await runCollectorCycle(deps, new Date(Date.parse('2026-08-23T00:01:00Z') + second * 1000));
      expect(beszelProbe).toHaveBeenCalledTimes(2);
      const db = store.getDatabaseForBackup();
      expect(
        (
          db
            .prepare("SELECT COUNT(*) as count FROM monitor_samples WHERE monitor = 'beszel'")
            .get() as { count: number }
        ).count
      ).toBe(2);
      expect(store.readDashboardOverview().latestByMonitor.app_liveness?.level).toBe('healthy');
      expect(store.readDashboardOverview().latestByMonitor.postgres?.level).toBe('healthy');
      expect(store.readDashboardOverview().latestByMonitor.cron?.level).toBe('healthy');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('persists the evaluated infrastructure level while retaining raw healthy history', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ops-beszel-effective-'));
    const pidPath = join(directory, 'app.pid');
    const cronLogPath = join(directory, 'cron.log');
    writeFileSync(pidPath, String(process.pid));
    writeFileSync(cronLogPath, '');
    writeFileSync(join(directory, 'beszel-password'), 'fixture-password\n');
    const store = createOpsStore(join(directory, 'ops.sqlite'));
    const history = Array.from(
      { length: 10 },
      (_, index): MonitorSample => ({
        monitor: 'host_resources',
        level: 'healthy',
        observedAt: `2026-08-23T00:0${index}:00.000Z`,
        latencyMs: null,
        details: {
          cpuPercent: 95,
          memoryPercent: 10,
          diskPercent: 10,
          load5: 0.1,
          cpuThreads: 4,
          conditionHealthy: false
        },
        errorCode: null
      })
    );
    const deps = {
      config: {
        nodeEnv: 'test',
        dbPath: join(directory, 'ops.sqlite'),
        appUrl: 'http://127.0.0.1:3000',
        postgresUrl: 'postgres://test',
        pm2PidPath: pidPath,
        pm2ErrorLogPath: join(directory, 'app-error.log'),
        cronLogPath,
        backupDir: directory,
        zaloBotToken: 'test',
        recipientIds: [],
        zaloChatHashSecret: 'test-chat-hash-secret-value-123456',
        zaloRecipientKey: Buffer.alloc(32),
        zaloTimeoutMs: 5000,
        beszel: {
          enabled: true as const,
          baseUrl: 'http://127.0.0.1:8090' as const,
          username: 'ops-telemetry@thienuy.invalid',
          passwordFile: join(directory, 'beszel-password'),
          systemId: 'abc123def456ghi',
          timeoutMs: 5000
        }
      },
      store,
      histories: new Map<MonitorName, MonitorSample[]>([['host_resources', history]]),
      beszelProbe: async (now: Date): Promise<MonitorSample[]> => [
        {
          monitor: 'host_resources',
          level: 'healthy',
          observedAt: now.toISOString(),
          latencyMs: null,
          details: {
            cpuPercent: 95,
            memoryPercent: 10,
            diskPercent: 10,
            load5: 0.1,
            cpuThreads: 4,
            conditionHealthy: false
          },
          errorCode: null
        }
      ],
      appProbe: async (_config: AppProbeConfig, kind: 'liveness' | 'health', now: Date) => ({
        monitor: kind === 'liveness' ? ('app_liveness' as const) : ('app_health' as const),
        level: 'healthy' as const,
        observedAt: now.toISOString(),
        latencyMs: 1,
        details: { probeOk: true },
        errorCode: null
      }),
      postgresProbe: async (_config: { postgresUrl: string }, now = new Date()) => ({
        monitor: 'postgres' as const,
        level: 'healthy' as const,
        observedAt: now.toISOString(),
        latencyMs: 1,
        details: { probeOk: true },
        errorCode: null
      })
    };
    try {
      await runCollectorCycle(deps, new Date('2026-08-23T00:10:00.000Z'));
      expect(store.readDashboardOverview().latestByMonitor.host_resources?.level).toBe('critical');
      expect(deps.histories.get('host_resources')?.at(-1)?.level).toBe('healthy');
      expect(deps.histories.get('host_resources')?.at(-1)?.details.effectiveLevel).toBe('critical');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
