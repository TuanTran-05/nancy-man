import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { ReservationStore } from '../runtime/freezeGate.js';
import { runOpsFreezeCli, type OpsFreezeControl } from './opsFreezeCli.js';
import { LockBusyError } from './fileLock.js';
import type { CliIo, OpsCommandHandler } from './ops.js';

export type DrainSnapshot = { state: 'on' | 'off' | 'unknown'; since: string | null; inflight: number };

export type FreezeCliDeps = {
  store: ReservationStore;
  lockPath: string;
  lastOnPath: string;
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** `ops_bridge.read_freeze()` through the verifier DSN. Throws when unreadable. */
  readLive(): Promise<boolean>;
  /** PM-C write capability and the shared nginx edge-fence verification. */
  control: OpsFreezeControl;
  operatorId: string;
  /** ops-web `GET /internal/v1/monitoring/freeze-drain`. Throws when unreachable. */
  readDrain(): Promise<DrainSnapshot>;
  /** Closes a reservation as `operator_reconciled` and writes the audit entry (one transaction). */
  closeReservation(id: string, reason: string): Promise<boolean>;
  withLock<T>(path: string, timeoutMs: number, work: () => Promise<T>): Promise<T>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const STALE_MS = 60_000;

export function createReservationCloser(input: {
  store: ReservationStore;
  audit: (entry: {
    action: string;
    subjectType: string;
    subjectId: string;
    metadata: Record<string, unknown>;
  }) => Promise<void>;
}): FreezeCliDeps['closeReservation'] {
  return async (id, reason) => {
    const closed = await input.store.reconcile(id, 'operator_reconciled');
    if (closed) {
      await input.audit({
        action: 'freeze.reservation.reconciled',
        subjectType: 'privileged-reservation',
        subjectId: id,
        metadata: { reason }
      });
    }
    return closed;
  };
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function validReason(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length >= 3 && value.length <= 500;
}

export function createFreezeCommand(deps: FreezeCliDeps): OpsCommandHandler {
  const usage = (io: CliIo) => {
    io.stderr('usage: edutrack-ops freeze on|off --reason <text> [--lock-timeout <s>]');
    io.stderr('       edutrack-ops freeze status [--live] | wait-drain [--timeout <s>] | reconcile --id <uuid> --reason <text>');
    return 2;
  };

  async function status(args: readonly string[], io: CliIo): Promise<number> {
    if (args.includes('--live')) {
      try {
        io.stdout((await deps.readLive()) ? 'on' : 'off');
        return 0;
      } catch {
        io.stderr('FREEZE_STATE_UNKNOWN');
        return 5;
      }
    }
    const live = await deps.readLive().then(
      (value) => (value ? 'on' : 'off'),
      () => 'unknown'
    );
    const rows = await deps.store.listActive(STALE_MS);
    io.stdout(`freeze=${live}`);
    io.stdout(`active=${rows.length}`);
    for (const row of rows) {
      io.stdout(
        [
          row.id,
          row.kind,
          row.owner,
          `subject=${row.subjectRef ?? '-'}`,
          `started=${row.startedAt.toISOString()}`,
          `heartbeat=${row.heartbeatAt.toISOString()}`,
          ...(row.stale ? ['stale'] : []),
          ...(row.ambiguousAt ? ['ambiguous'] : [])
        ].join(' ')
      );
    }
    return 0;
  }

  async function toggle(enabled: boolean, args: readonly string[], io: CliIo): Promise<number> {
    const reason = option(args, '--reason');
    if (!validReason(reason)) return usage(io);
    const lockSeconds = Number(option(args, '--lock-timeout') ?? '30');
    if (!Number.isFinite(lockSeconds) || lockSeconds < 0) return usage(io);
    try {
      return await deps.withLock(deps.lockPath, lockSeconds * 1000, async () => {
        const mark = deps.now().toISOString(); // BEFORE the update: observation can never precede it
        if (enabled) {
          await mkdir(dirname(deps.lastOnPath), { recursive: true });
          await writeFile(deps.lastOnPath, `${mark}\n`, { mode: 0o644 });
        }
        const code = await runOpsFreezeCli(
          {
            mode: enabled ? 'on' : 'off',
            reason,
            operatorId: deps.operatorId,
            control: deps.control,
            signal: AbortSignal.timeout(30_000)
          },
          io
        );
        if (code === 0 && enabled) io.stdout(`freeze on T=${mark}`);
        return code;
      });
    } catch (error) {
      if (error instanceof LockBusyError) {
        io.stderr('activate.lock is busy (release activation in progress)');
        return 3;
      }
      throw error;
    }
  }

  async function waitDrain(args: readonly string[], io: CliIo): Promise<number> {
    const timeoutSeconds = Number(option(args, '--timeout') ?? '300');
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) return usage(io);
    let markText: string;
    try {
      markText = (await readFile(deps.lastOnPath, 'utf8')).trim();
    } catch {
      io.stderr('freeze-last-on is missing: run `freeze on` first');
      return 1;
    }
    const mark = Date.parse(markText);
    if (Number.isNaN(mark)) {
      io.stderr('freeze-last-on is malformed');
      return 1;
    }
    const deadline = deps.now().getTime() + timeoutSeconds * 1000;
    for (;;) {
      const lastReason = await drainBlocker(mark);
      if (lastReason === '') {
        io.stdout('drained');
        return 0;
      }
      if (deps.now().getTime() >= deadline) {
        io.stderr(`drain timeout: ${lastReason}`);
        return 1;
      }
      await deps.sleep(1_000);
    }
  }

  /** '' when drained, otherwise the first blocking condition. */
  async function drainBlocker(mark: number): Promise<string> {
    try {
      if (!(await deps.readLive())) return 'freeze flag is not on';
    } catch {
      return 'freeze flag unreadable';
    }
    const active = await deps.store.countActive();
    if (active > 0) return `${active} privileged reservations still open`;
    let snapshot: DrainSnapshot;
    try {
      snapshot = await deps.readDrain();
    } catch {
      return 'ops-web freeze-drain unreachable';
    }
    if (snapshot.state !== 'on') return `ops-web state is ${snapshot.state}`;
    // since is taken before the read that first saw this ON period; the mark is taken before the
    // update, so a valid observation satisfies since >= mark and an older period never does.
    if (!snapshot.since || Date.parse(snapshot.since) < mark) return 'ops-web has not observed this freeze yet';
    if (snapshot.inflight !== 0) return `ops-web link writers inflight=${snapshot.inflight}`;
    return '';
  }

  async function reconcile(args: readonly string[], io: CliIo): Promise<number> {
    const id = option(args, '--id');
    const reason = option(args, '--reason');
    if (!id || !UUID.test(id) || !validReason(reason)) return usage(io);
    if (!(await deps.closeReservation(id, reason))) {
      io.stderr('reservation not found or already closed');
      return 1;
    }
    io.stdout(`reconciled ${id}`);
    return 0;
  }

  return async (args, io) => {
    const [sub, ...rest] = args;
    if (sub === 'status') return status(rest, io);
    if (sub === 'on') return toggle(true, rest, io);
    if (sub === 'off') return toggle(false, rest, io);
    if (sub === 'wait-drain') return waitDrain(rest, io);
    if (sub === 'reconcile') return reconcile(rest, io);
    return usage(io);
  };
}

export function registerDefaultFreezeCommand(
  register: (name: string, handler: OpsCommandHandler) => void
): void {
  register('freeze', async (args, io) => {
    const { buildDefaultFreezeDeps } = await import('./cliRuntime.js');
    const built = await buildDefaultFreezeDeps();
    try {
      return await createFreezeCommand(built.deps)(args, io);
    } finally {
      await built.close();
    }
  });
}
