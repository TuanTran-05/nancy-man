import { randomUUID } from 'node:crypto';

/**
 * OM-19b: DB write-freeze gate + durable privileged-writer reservations.
 *
 * Authoritative freeze flag = `system_write_freeze` in the business DB, read through
 * `ops_bridge.read_freeze()` (verifier DSN). Reservations live in the Ops DB. There is no lock
 * shared by the two DBs, so admission uses the barrier:
 *   (1) live read -> (2) INSERT reservation (committed) -> (3) live re-read; frozen at (3) => delete + 503.
 * A writer that passes (3) has a committed reservation before the flag flipped, so `wait-drain`
 * (which waits for zero open reservations after setting the flag) always sees it.
 */

export class FreezeError extends Error {
  readonly status = 503;
  readonly code = 'GLOBAL_WRITE_FREEZE';
  constructor() {
    super('GLOBAL_WRITE_FREEZE');
    this.name = 'FreezeError';
  }
}

export function isFreezeError(error: unknown): error is FreezeError {
  return error instanceof FreezeError;
}

export type ReadGate = () => Promise<{ freeze: boolean }>;

export function createFreezeGate(input: {
  readGate: ReadGate;
  ttlMs?: number;
  now?: () => number;
}): { assertWritable(): Promise<void>; isFrozen(): Promise<boolean> } {
  const ttlMs = input.ttlMs ?? 2_000;
  const now = input.now ?? Date.now;
  let cached: { at: number; frozen: boolean } | null = null;
  async function isFrozen(): Promise<boolean> {
    const current = now();
    if (cached && current - cached.at < ttlMs && current >= cached.at) return cached.frozen;
    let frozen: boolean;
    try {
      frozen = (await input.readGate()).freeze !== false;
    } catch {
      frozen = true; // unreadable => frozen
    }
    cached = { at: current, frozen };
    return frozen;
  }
  return {
    isFrozen,
    async assertWritable() {
      if (await isFrozen()) throw new FreezeError();
    }
  };
}

export type ReservationKind = 'config_apply' | 'sql_mutation' | 'workflow';
export type FinishReason =
  | 'completed'
  | 'dispatch_failed'
  | 'run_terminal'
  | 'owner_restarted'
  | 'operator_reconciled';

export type ReservationRow = {
  id: string;
  kind: ReservationKind;
  owner: string;
  subjectRef: string | null;
  startedAt: Date;
  heartbeatAt: Date;
  finishedAt: Date | null;
  finishedReason: FinishReason | null;
  ambiguousAt: Date | null;
};

export interface ReservationStore {
  insert(kind: ReservationKind, owner: string): Promise<{ id: string; created?: boolean }>;
  remove(id: string): Promise<void>;
  finish(id: string, reason: FinishReason): Promise<boolean>;
  reconcile(id: string, reason: FinishReason): Promise<boolean>;
  setSubjectRef(id: string, subjectRef: string): Promise<void>;
  markAmbiguous(id: string): Promise<void>;
  heartbeat(id: string): Promise<void>;
  countActive(): Promise<number>;
  listActive(staleMs: number): Promise<Array<ReservationRow & { stale: boolean }>>;
}

const NOT_SENT = Symbol.for('edutrack.ops.dispatchNotSent');

/** Marks an error as "proven not sent": connect failed before any byte reached the agent/worker. */
export function markDispatchNotSent<E extends Error>(error: E): E {
  (error as E & { [NOT_SENT]?: true })[NOT_SENT] = true;
  return error;
}
export function isDispatchNotSent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as Record<symbol, unknown>)[NOT_SENT]);
}

export type AdmissionContext = { setSubjectRef(subjectRef: string): Promise<void> };
export type WriteAdmissionInput<T> = {
  kind: ReservationKind;
  owner: string;
  holdUntil?: 'work' | 'reconciled';
  work: (reservationId: string, context: AdmissionContext) => Promise<T>;
};
export type WriteAdmission = <T>(input: WriteAdmissionInput<T>) => Promise<T>;

/** Runs `work` through the admission when one is installed (tests of unrelated routes omit it). */
export function admitWrite<T>(
  admission: WriteAdmission | undefined,
  input: WriteAdmissionInput<T>
): Promise<T> {
  return admission ? admission(input) : input.work('', { setSubjectRef: async () => undefined });
}

async function liveFrozen(readGate: ReadGate): Promise<boolean> {
  try {
    return (await readGate()).freeze !== false;
  } catch {
    return true;
  }
}

export function createWriteAdmission(input: {
  readGate: ReadGate;
  store: ReservationStore;
  heartbeatMs?: number;
  hooks?: { afterInsert?: () => Promise<void> };
}): {
  withWriteAdmission: WriteAdmission;
  reservePrivileged(
    kind: ReservationKind,
    owner: string
  ): Promise<{ id: string; release(): Promise<void> }>;
  countActivePrivileged(): Promise<number>;
} {
  const { store, readGate } = input;
  const heartbeatMs = input.heartbeatMs ?? 15_000;

  async function reservePrivileged(kind: ReservationKind, owner: string) {
    if (await liveFrozen(readGate)) throw new FreezeError(); // (1) uncached read
    const { id, created } = await store.insert(kind, owner); // (2) committed insert
    try {
      await input.hooks?.afterInsert?.();
      if (await liveFrozen(readGate)) throw new FreezeError(); // (3) uncached re-read
    } catch (error) {
      if (created !== false) await store.remove(id).catch(() => undefined);
      throw error;
    }
    return { id, release: async () => void (await store.finish(id, 'completed')) };
  }

  const withWriteAdmission: WriteAdmission = async (admission) => {
    const hold = admission.holdUntil ?? 'work';
    const reservation = await reservePrivileged(admission.kind, admission.owner);
    const timer =
      heartbeatMs > 0
        ? setInterval(() => void store.heartbeat(reservation.id).catch(() => undefined), heartbeatMs)
        : undefined;
    timer?.unref?.();
    try {
      const result = await admission.work(reservation.id, {
        setSubjectRef: (subjectRef) => store.setSubjectRef(reservation.id, subjectRef)
      });
      if (hold === 'work') await reservation.release();
      return result;
    } catch (error) {
      if (hold === 'work') {
        await store.finish(reservation.id, 'completed').catch(() => undefined);
      } else if (isDispatchNotSent(error)) {
        await store.finish(reservation.id, 'dispatch_failed').catch(() => undefined);
      } else {
        // may have reached the agent/worker: stays open, closed only by `freeze reconcile`
        await store.markAmbiguous(reservation.id).catch(() => undefined);
      }
      throw error;
    } finally {
      if (timer) clearInterval(timer);
    }
  };

  return {
    withWriteAdmission,
    reservePrivileged,
    countActivePrivileged: () => store.countActive()
  };
}

/** Closes open, non-ambiguous reservations whose run/execution reached a terminal state. */
export async function reconcileTerminalRuns(
  store: ReservationStore,
  isTerminal: (row: ReservationRow) => Promise<boolean>
): Promise<number> {
  let closed = 0;
  for (const row of await store.listActive(Number.MAX_SAFE_INTEGER)) {
    if (row.ambiguousAt || !row.subjectRef) continue;
    if (!(await isTerminal(row))) continue;
    if (await store.finish(row.id, 'run_terminal')) closed += 1;
  }
  return closed;
}

/**
 * Startup recovery by the owning daemon: a stale short `workflow` write of this daemon is a DB
 * transaction tied to a connection that died with the process, so it cannot still be running.
 * Apply/mutation reservations are never closed here (agent/worker may still hold the run).
 */
export async function recoverOwnedStaleReservations(
  store: ReservationStore,
  input: { ownerPrefix: string; staleMs: number }
): Promise<number> {
  let closed = 0;
  for (const row of await store.listActive(input.staleMs)) {
    if (!row.stale || row.kind !== 'workflow' || !row.owner.startsWith(input.ownerPrefix)) continue;
    if (await store.finish(row.id, 'owner_restarted')) closed += 1;
  }
  return closed;
}

/**
 * A Platform config reservation without a run reference never reached the Agent: OM-33 commits
 * the operation and subject_ref together before its first IPC write. Close only stale, unambiguous
 * rows from that exact owner namespace; linked or ambiguous runs remain fenced for reconciliation.
 */
export async function recoverUnclaimedPlatformConfigReservations(
  store: ReservationStore,
  input: { staleMs: number }
): Promise<number> {
  let closed = 0;
  for (const row of await store.listActive(input.staleMs)) {
    if (
      !row.stale || row.kind !== 'config_apply' ||
      !row.owner.startsWith('platform:config-apply:') || row.subjectRef !== null || row.ambiguousAt
    ) continue;
    if (await store.finish(row.id, 'dispatch_failed')) closed += 1;
  }
  return closed;
}

export type FreezeStateText = 'off' | 'unknown' | `on ${string}`;

/**
 * Writes `/run/edutrack-ops/freeze-state` content: `on <sinceIso>` | `off` | `unknown`.
 * `since` is the time just BEFORE the read that first returned true in this ON period.
 */
export function startFreezeStateWriter(input: {
  readGate: ReadGate;
  write: (content: FreezeStateText) => Promise<void>;
  now?: () => Date;
  intervalMs?: number;
}): { tick(): Promise<FreezeStateText>; stop(): void } {
  const now = input.now ?? (() => new Date());
  let since: string | null = null;
  async function tick(): Promise<FreezeStateText> {
    const readStarted = now().toISOString();
    let content: FreezeStateText;
    try {
      const { freeze } = await input.readGate();
      if (freeze) {
        since ??= readStarted;
        content = `on ${since}`;
      } else {
        since = null;
        content = 'off';
      }
    } catch {
      since = null;
      content = 'unknown';
    }
    await input.write(content).catch(() => undefined);
    return content;
  }
  const intervalMs = input.intervalMs ?? 1_000;
  const timer = intervalMs > 0 ? setInterval(() => void tick(), intervalMs) : undefined;
  timer?.unref?.();
  return { tick, stop: () => timer && clearInterval(timer) };
}

export function newReservationId(): string {
  return randomUUID();
}
