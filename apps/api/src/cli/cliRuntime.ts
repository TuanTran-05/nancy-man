import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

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
import { withFlock } from './fileLock.js';
import { createReservationCloser, type DrainSnapshot, type FreezeCliDeps } from './freeze.js';
import { createPostgresFlagStore, type FlagStore } from './flags.js';
import { STATUS_POOL_OPTIONS, type StatusRuntime } from './opsStatus.js';

/**
 * Default dependencies for the host CLI (`sudo -u edutrack-ops-api edutrack-ops ...`). It reads the
 * same credential references as the API (env + secret directory); no secret appears in argv.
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

export async function buildDefaultFreezeDeps(): Promise<{ deps: FreezeCliDeps; close(): Promise<void> }> {
  const { config, resolver, pool, database } = await openOpsDatabase();
  const store = createPostgresReservationStore(database);
  const verifierReference = readFreezeVerifierReference(process.env);
  const verifierUrl = verifierReference ? await resolver.resolve(verifierReference) : null;
  const verifierPool = verifierUrl ? createVerifierPool(verifierUrl) : null;
  const hmac = await resolver.resolve(config.legacyMonitoringHmacReference);
  const monitoring = hmac ? new MonitoringClientV2({ secret: hmac }) : null;
  const runDirectory = freezeRunDirectory(process.env);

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
    setFreeze: async ({ enabled, reason, actor, databaseUrlFile }) => {
      if (!databaseUrlFile) throw new Error('--database-url-file is required');
      const dsn = (await readFile(databaseUrlFile, 'utf8')).trim();
      const client = new Client({ connectionString: dsn, connectionTimeoutMillis: 5_000 });
      await client.connect();
      try {
        const result = await client.query(
          `UPDATE system_write_freeze
              SET enabled = $1, reason = $2, changed_at = now(), changed_by = $3
            WHERE singleton`,
          [enabled, reason, actor]
        );
        if (result.rowCount !== 1) throw new Error('system_write_freeze row is missing');
      } finally {
        await client.end();
      }
    },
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
    close: () => pool.end()
  };
}
