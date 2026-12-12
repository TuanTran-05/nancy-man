import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { Pool } from 'pg';

import {
  createWriteAdmission,
  reconcileTerminalRuns,
  recoverOwnedStaleReservations,
  recoverUnclaimedPlatformConfigReservations,
  startFreezeStateWriter,
  type ReadGate,
  type ReservationStore,
  type WriteAdmission
} from './freezeGate.js';
import { createPostgresReservationStore, createRunTerminalChecker } from './postgresReservationStore.js';

type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

const credentialReference = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;

/**
 * Optional env `OPS_FREEZE_VERIFIER_URL_REFERENCE` = credential reference of the DSN that can run
 * `ops_bridge.read_freeze()` (role ops_broker_verifier). Absent => the legacy writers keep their
 * pre-OM-19b behaviour (no gate); the release manifest requires it from the OM-19b floor on.
 */
export function readFreezeVerifierReference(
  environment: Readonly<Record<string, string | undefined>>
): string | null {
  const value = environment.OPS_FREEZE_VERIFIER_URL_REFERENCE?.trim();
  if (!value) return null;
  if (!credentialReference.test(value)) {
    throw new Error('OPS_FREEZE_VERIFIER_URL_REFERENCE must be a credential reference');
  }
  return value;
}

export function freezeRunDirectory(environment: Readonly<Record<string, string | undefined>>): string {
  return environment.OPS_RUN_DIRECTORY?.trim() || '/run/edutrack-ops';
}

/** `ops_bridge.read_freeze()` through the verifier pool. Fast timeouts: unreadable => frozen. */
export function createVerifierReadGate(pool: Pick<Pool, 'query'>): ReadGate {
  return async () => {
    const { rows } = await pool.query<{ freeze: boolean }>('SELECT ops_bridge.read_freeze() AS freeze');
    if (rows.length !== 1 || typeof rows[0]?.freeze !== 'boolean') throw new Error('FREEZE_STATE_UNKNOWN');
    return { freeze: rows[0].freeze };
  };
}

export function createVerifierPool(databaseUrl: string): Pool {
  if (!databaseUrl.startsWith('postgres://') && !databaseUrl.startsWith('postgresql://')) {
    throw new Error('Freeze verifier URL must use PostgreSQL');
  }
  return new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
    idleTimeoutMillis: 30_000
  });
}

async function writeStateFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${content}\n`, { mode: 0o644 });
  await rename(temporary, path); // readers never see a half-written file
}

export type FreezeRuntime = {
  admission: WriteAdmission;
  store: ReservationStore;
  start(): Promise<void>;
  stop(): Promise<void>;
};

/** API-side wiring: admission for legacy writers, state-file writer (1 s), terminal-run reconciler (5 s). */
export function createFreezeRuntime(input: {
  database: QueryDatabase;
  verifierPool: Pick<Pool, 'query' | 'end'>;
  stateFilePath: string;
  reconcileIntervalMs?: number;
}): FreezeRuntime {
  const readGate = createVerifierReadGate(input.verifierPool);
  const store = createPostgresReservationStore(input.database);
  const { withWriteAdmission } = createWriteAdmission({ readGate, store });
  const isTerminal = createRunTerminalChecker(input.database);
  let writer: ReturnType<typeof startFreezeStateWriter> | undefined;
  let reconciler: ReturnType<typeof setInterval> | undefined;
  return {
    admission: withWriteAdmission,
    store,
    async start() {
      await recoverOwnedStaleReservations(store, { ownerPrefix: 'legacy:', staleMs: 60_000 });
      await recoverUnclaimedPlatformConfigReservations(store, { staleMs: 60_000 });
      writer = startFreezeStateWriter({
        readGate,
        write: (content) => writeStateFile(input.stateFilePath, content)
      });
      void writer.tick();
      reconciler = setInterval(() => {
        void (async () => {
          await recoverUnclaimedPlatformConfigReservations(store, { staleMs: 60_000 });
          // keep heartbeats of long-running apply reservations fresh while this daemon watches them
          for (const row of await store.listActive(60_000)) {
            if (!row.ambiguousAt && row.subjectRef) await store.heartbeat(row.id);
          }
          await reconcileTerminalRuns(store, isTerminal);
        })().catch(() => undefined);
      }, input.reconcileIntervalMs ?? 5_000);
      reconciler.unref?.();
    },
    async stop() {
      writer?.stop();
      if (reconciler) clearInterval(reconciler);
      await input.verifierPool.end();
    }
  };
}
