import {
  newReservationId,
  type FinishReason,
  type ReservationKind,
  type ReservationRow,
  type ReservationStore
} from './freezeGate.js';

/** In-memory ReservationStore for unit tests (same semantics as the PostgreSQL store). */
export function createInMemoryReservationStore(
  options: { now?: () => Date } = {}
): ReservationStore & { rows(): ReservationRow[] } {
  const now = options.now ?? (() => new Date());
  const table = new Map<string, ReservationRow>();
  const open = (row: ReservationRow | undefined) => (row && !row.finishedAt ? row : undefined);
  return {
    rows: () => [...table.values()],
    async insert(kind: ReservationKind, owner: string) {
      if (kind === 'config_apply') {
        const existing = [...table.values()].find(
          (row) => row.kind === kind && row.owner === owner && !row.finishedAt && row.subjectRef !== null
        );
        if (existing) {
          existing.heartbeatAt = now();
          return { id: existing.id, created: false };
        }
      }
      const id = newReservationId();
      table.set(id, {
        id,
        kind,
        owner,
        subjectRef: null,
        startedAt: now(),
        heartbeatAt: now(),
        finishedAt: null,
        finishedReason: null,
        ambiguousAt: null
      });
      return { id, created: true };
    },
    async remove(id) {
      table.delete(id);
    },
    async finish(id: string, reason: FinishReason) {
      const row = open(table.get(id));
      if (!row) return false;
      row.finishedAt = now();
      row.finishedReason = reason;
      return true;
    },
    async reconcile(id: string, reason: FinishReason) {
      return this.finish(id, reason);
    },
    async setSubjectRef(id, subjectRef) {
      const row = open(table.get(id));
      if (row) row.subjectRef = subjectRef;
    },
    async markAmbiguous(id) {
      const row = open(table.get(id));
      if (row) row.ambiguousAt = now();
    },
    async heartbeat(id) {
      const row = open(table.get(id));
      if (row) row.heartbeatAt = now();
    },
    async countActive() {
      return [...table.values()].filter((row) => !row.finishedAt).length;
    },
    async listActive(staleMs: number) {
      const t = now().getTime();
      return [...table.values()]
        .filter((row) => !row.finishedAt)
        .map((row) => ({ ...row, stale: t - row.heartbeatAt.getTime() > staleMs }));
    }
  };
}
