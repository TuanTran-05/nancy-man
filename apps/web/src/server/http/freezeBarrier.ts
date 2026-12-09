import { readFile, stat } from 'node:fs/promises';

/**
 * OM-19b: ops-web writes SQLite directly (Zalo link completion) and has no DB verifier DSN, so it
 * follows the state file the API rewrites every second: `on <sinceIso>` | `off` | `unknown`
 * (absent / malformed / older than 5 s => unknown => treated as frozen).
 */
export type FreezeStateSnapshot = { state: 'on' | 'off' | 'unknown'; since: string | null };
export type DrainSnapshot = FreezeStateSnapshot & { inflight: number };

const UNKNOWN: FreezeStateSnapshot = { state: 'unknown', since: null };

export function createLinkWriteBarrier(input: { readState: () => Promise<FreezeStateSnapshot> }): {
  run<T>(work: () => T): Promise<T | 'frozen'>;
  drainSnapshot(): Promise<DrainSnapshot>;
} {
  let inflight = 0;
  const readState = async (): Promise<FreezeStateSnapshot> => {
    try {
      return await input.readState();
    } catch {
      return UNKNOWN;
    }
  };
  return {
    async run<T>(work: () => T): Promise<T | 'frozen'> {
      inflight += 1; // counted BEFORE reading the state, so a drain that sees 0 after reading "on" is safe
      try {
        const snapshot = await readState();
        if (snapshot.state !== 'off') return 'frozen';
        return work();
      } finally {
        inflight -= 1;
      }
    },
    async drainSnapshot(): Promise<DrainSnapshot> {
      const snapshot = await readState(); // fresh read, independent of webhook traffic
      return { ...snapshot, inflight }; // inflight is sampled AFTER the read
    }
  };
}

export function createFreezeStateFileReader(input: {
  path: string;
  maxAgeMs?: number;
  now?: () => number;
}): () => Promise<FreezeStateSnapshot> {
  const maxAgeMs = input.maxAgeMs ?? 5_000;
  const now = input.now ?? Date.now;
  return async () => {
    try {
      const info = await stat(input.path);
      if (now() - info.mtimeMs > maxAgeMs) return UNKNOWN;
      const text = (await readFile(input.path, 'utf8')).trim();
      if (text === 'off') return { state: 'off', since: null };
      if (text === 'unknown') return UNKNOWN;
      const match = /^on (\S+)$/u.exec(text);
      if (match && !Number.isNaN(Date.parse(match[1]!))) return { state: 'on', since: match[1]! };
      return UNKNOWN;
    } catch {
      return UNKNOWN;
    }
  };
}
