const partitionPattern = /^(error_events|ingest_envelopes)_(\d{4})(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1_000;

export function errorReadCutoff(now: Date): string {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('Invalid retention timestamp');
  }
  return new Date(now.getTime() - 30 * DAY_MS).toISOString();
}

function partitionEnd(value: string): Date | null {
  const match = partitionPattern.exec(value);
  if (!match) return null;
  const year = Number(match[2]);
  const month = Number(match[3]);
  if (month < 1 || month > 12) return null;
  return new Date(Date.UTC(year, month, 1));
}

export function planEventPartitionRetention(input: { now: Date; partitions: readonly string[] }): {
  drop: string[];
  keep: string[];
} {
  const cutoff = input.now.getTime() - 30 * DAY_MS;
  const drop: string[] = [];
  const keep: string[] = [];
  for (const partition of input.partitions) {
    const end = partitionEnd(partition);
    if (end && end.getTime() <= cutoff) {
      drop.push(partition);
    } else {
      keep.push(partition);
    }
  }
  return { drop: drop.sort(), keep: keep.sort() };
}
