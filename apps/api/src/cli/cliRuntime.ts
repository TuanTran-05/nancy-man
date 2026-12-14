import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { Client } from 'pg';

import { getOpsPool } from '../../../../packages/db/src/client.js';
import { PostgresOpsAuditLedger } from '../modules/audit/postgresAuditLedger.js';
import { MonitoringClientV2 } from '../modules/monitoring/legacyMonitoringClient.js';
import { FileSecretResolver } from '../runtime/fileSecretResolver.js';
import {
  createVerifierPool,
  createVerifierReadGate,
  freezeRunDirectory,
  readFreezeVerifierReference
} from '../runtime/freezeRuntime.js';
import { createPostgresReservationStore } from '../runtime/postgresReservationStore.js';
import { createPoolDatabase } from '../runtime/poolDatabase.js';
import { readOpsRuntimeConfig } from '../runtime/runtimeConfig.js';
import type { OpsFreezeControl } from './opsFreezeCli.js';
import { withFlock } from './fileLock.js';
import { createReservationCloser, type DrainSnapshot, type FreezeCliDeps } from './freeze.js';
import { createPostgresFlagStore, type FlagStore } from './flags.js';
import { STATUS_POOL_OPTIONS, type StatusRuntime } from './opsStatus.js';

/**
 * Default dependencies for the host CLI's transient systemd service. It reads the same credential
 * references as the API (environment file + private credential directory); no secret appears in argv.
 */
async function openOpsDatabase(poolOptions: Parameters<typeof getOpsPool>[1] = { max: 2 }) {
  const config = readOpsRuntimeConfig(process.env);
  const resolver = new FileSecretResolver(config.secretDirectory);
  const databaseUrl = await resolver.resolve(config.databaseUrlReference);
  if (!databaseUrl) throw new Error('Ops database credential is unavailable');
  const pool = getOpsPool(databaseUrl, poolOptions);
  return { config, resolver, pool, database: createPoolDatabase(pool) };
}

const AUDIT_SOURCE = 'edutrack-ops-cli';
const FREEZE_OPERATOR_REFERENCE = 'OPS_FREEZE_OPERATOR_URL_REFERENCE';
const FREEZE_EDGE_FILE = 'freeze-edge';
const FREEZE_FENCE_VERIFIED_FILE = 'freeze-fence-verified';
const NGINX_FREEZE_GUARD = '/etc/nginx/edutrack-freeze.d/00-global-freeze.conf';
const CREDENTIAL_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u;

async function writeFreezeEdgeMarker(path: string, enabled: boolean): Promise<void> {
  if (enabled) {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `on ${new Date().toISOString()}\n`, { mode: 0o644, flag: 'wx' });
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    return;
  }

  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('FREEZE_EDGE_FILE_INVALID');
    await unlink(path);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

async function activeReleaseFromCli(): Promise<{
  root: string;
  sha: string;
  topology: { freezeFloor?: unknown; units?: unknown };
}> {
  const invoked = process.argv[1];
  if (!invoked) throw new Error('FREEZE_RELEASE_UNKNOWN');
  const realCli = await realpath(invoked);
  const root = resolve(dirname(realCli), '../../../..');
  const sha = basename(root);
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error('FREEZE_RELEASE_UNKNOWN');
  const marker = await lstat(join(root, '.release-source.json'));
  const topologyPath = join(root, 'deploy/ops/release-topology.json');
  const topologyStat = await lstat(topologyPath);
  if (!marker.isFile() || marker.isSymbolicLink() || !topologyStat.isFile() || topologyStat.isSymbolicLink()) {
    throw new Error('FREEZE_RELEASE_UNKNOWN');
  }
  const topology = JSON.parse(await readFile(topologyPath, 'utf8')) as {
    freezeFloor?: unknown;
    units?: unknown;
  };
  return { root, sha, topology };
}

async function freezeFenceVerified(runDirectory: string): Promise<boolean> {
  try {
    const active = await activeReleaseFromCli();
    const [verified, expected, installed, directoryStat, guardStat] = await Promise.all([
      readFile(join(runDirectory, FREEZE_FENCE_VERIFIED_FILE), 'utf8'),
      readFile(join(active.root, 'deploy/ops/nginx/freeze-guard.conf'), 'utf8'),
      readFile(NGINX_FREEZE_GUARD, 'utf8'),
      lstat('/etc/nginx/edutrack-freeze.d'),
      lstat(NGINX_FREEZE_GUARD)
    ]);
    return (
      verified.trim() === `freeze-fence-v1 ${active.sha}` &&
      directoryStat.isDirectory() &&
      !directoryStat.isSymbolicLink() &&
      guardStat.isFile() &&
      !guardStat.isSymbolicLink() &&
      expected === installed
    );
  } catch {
    return false;
  }
}

function releaseSupportsFreeze(topology: { freezeFloor?: unknown; units?: unknown }): boolean {
  return (
    topology.freezeFloor === true &&
    Array.isArray(topology.units) &&
    topology.units.includes('edutrack-ops-api.service') &&
    topology.units.includes('edutrack-ops-notifier.service')
  );
}

export async function buildDefaultFreezeDeps(): Promise<{ deps: FreezeCliDeps; close(): Promise<void> }> {
  const { config, resolver, pool, database } = await openOpsDatabase();
  const store = createPostgresReservationStore(database);
  const verifierReference = readFreezeVerifierReference(process.env);
  const verifierUrl = verifierReference ? await resolver.resolve(verifierReference) : null;
  const verifierPool = verifierUrl ? createVerifierPool(verifierUrl) : null;
  const hmac = await resolver.resolve(config.legacyMonitoringHmacReference);
  const monitoring = hmac ? new MonitoringClientV2({ secret: hmac }) : null;
  const runDirectory = freezeRunDirectory(process.env);
  const operatorId = process.env.SUDO_USER && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,79}$/u.test(process.env.SUDO_USER)
    ? process.env.SUDO_USER
    : 'edutrack-ops-cli';

  const control: OpsFreezeControl = {
    set: async (enabled, reason, actor) => {
      const edgeFile = join(runDirectory, FREEZE_EDGE_FILE);
      if (enabled) await writeFreezeEdgeMarker(edgeFile, true);
      const reference = process.env[FREEZE_OPERATOR_REFERENCE]?.trim();
      if (!reference || !CREDENTIAL_REFERENCE.test(reference)) {
        throw new Error('FREEZE_OPERATOR_CREDENTIAL_UNAVAILABLE');
      }
      const databaseUrl = await resolver.resolve(reference);
      if (!databaseUrl) throw new Error('FREEZE_OPERATOR_CREDENTIAL_UNAVAILABLE');
      const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
      await client.connect();
      try {
        const result = await client.query(
          'SELECT ops_bridge.set_system_freeze($1::boolean, $2::text, $3::text)',
          [enabled, reason, actor]
        );
        if (result.rowCount !== 1) throw new Error('FREEZE_STATE_UNCONFIRMED');
      } finally {
        await client.end();
      }
      if (!enabled) await writeFreezeEdgeMarker(edgeFile, false);
    },
    read: async () => ({
      enabled: await (async () => {
        if (!verifierPool) throw new Error('FREEZE_STATE_UNKNOWN');
        return (await createVerifierReadGate(verifierPool)()).freeze;
      })(),
      activeReservations: await store.countActive(),
      fenceVerified: await freezeFenceVerified(runDirectory)
    }),
    preflight: async (candidate) => {
      if (candidate.kind !== 'active-release') return { allowed: false, reason: 'FREEZE_CANDIDATE_INVALID' };
      let active: Awaited<ReturnType<typeof activeReleaseFromCli>>;
      try {
        active = await activeReleaseFromCli();
      } catch {
        return { allowed: false, reason: 'FREEZE_RELEASE_UNKNOWN' };
      }
      if (!releaseSupportsFreeze(active.topology)) {
        return { allowed: false, reason: 'FREEZE_COMPATIBILITY_FLOOR' };
      }
      if (!(await freezeFenceVerified(runDirectory))) {
        return { allowed: false, reason: 'FREEZE_FENCE_MISSING' };
      }
      return { allowed: true };
    }
  };

  const deps: FreezeCliDeps = {
    store,
    lockPath: join(runDirectory, 'activate.lock'),
    lastOnPath: join(runDirectory, 'freeze-last-on'),
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    readLive: async () => {
      if (!verifierPool) throw new Error('FREEZE_STATE_UNKNOWN');
      return (await createVerifierReadGate(verifierPool)()).freeze;
    },
    control,
    operatorId,
    readDrain: async () => {
      if (!monitoring) throw new Error('legacy monitoring credential is unavailable');
      const body = (await monitoring.getFreezeDrain({ kind: 'ops_user', userId: 'edutrack-ops-cli', sessionId: 'cli' })) as Partial<DrainSnapshot>;
      if (
        (body.state !== 'on' && body.state !== 'off' && body.state !== 'unknown') ||
        typeof body.inflight !== 'number' ||
        (body.since !== null && typeof body.since !== 'string')
      ) {
        throw new Error('freeze-drain response is malformed');
      }
      return { state: body.state, since: body.since, inflight: body.inflight };
    },
    // Reservation close + audit entry commit together (the ledger runs inside the same transaction).
    closeReservation: (id, reason) =>
      database.transaction(async (tx) => {
        const closed = await createReservationCloser({
          store: createPostgresReservationStore(tx),
          audit: async (entry) => {
            await new PostgresOpsAuditLedger({ database: { transaction: (operation) => operation(tx) } }).append({
              actorUserId: null,
              action: entry.action,
              subjectType: entry.subjectType,
              subjectId: entry.subjectId,
              metadata: { ...entry.metadata, source: AUDIT_SOURCE }
            });
          }
        })(id, reason);
        return closed;
      }),
    withLock: withFlock
  };
  return {
    deps,
    close: async () => {
      await verifierPool?.end();
      await pool.end();
    }
  };
}

export async function buildDefaultFlagStore(): Promise<{ store: FlagStore; close(): Promise<void> }> {
  const { pool, database } = await openOpsDatabase();
  return {
    store: createPostgresFlagStore({
      database,
      auditLedger: (tx) => new PostgresOpsAuditLedger({ database: { transaction: (operation) => operation(tx) } })
    }),
    close: () => pool.end()
  };
}

/** OM-2B: private read access for `edutrack-ops status` (Ops PG + loopback ops-web monitor). */
export async function buildDefaultStatusRuntime(): Promise<StatusRuntime> {
  const { config, resolver, pool, database } = await openOpsDatabase({ ...STATUS_POOL_OPTIONS });
  const monitorHmac = (await resolver.resolve(config.legacyMonitoringHmacReference)) ?? null;
  return {
    database,
    monitorHmac,
    monitorOrigin: process.env.OPS_MONITOR_ORIGIN?.trim() || 'http://127.0.0.1:3101',
    environment: process.env,
    close: () => pool.end()
  };
}
