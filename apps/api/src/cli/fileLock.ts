import { spawn } from 'node:child_process';

export class LockBusyError extends Error {
  constructor(path: string) {
    super(`LOCK_BUSY:${path}`);
    this.name = 'LockBusyError';
  }
}

/**
 * Holds an exclusive `flock(1)` lock on `path` while `work` runs. Shares the lock with
 * activate-release.sh (`flock /run/edutrack-ops/activate.lock`). Throws LockBusyError on timeout.
 */
export async function withFlock<T>(path: string, timeoutMs: number, work: () => Promise<T>): Promise<T> {
  const seconds = Math.max(timeoutMs, 0) / 1000;
  const child = spawn('flock', ['-x', '-w', String(seconds), path, 'sh', '-c', 'echo locked; cat >/dev/null'], {
    stdio: ['pipe', 'pipe', 'ignore']
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('locked')) resolve();
    });
    child.once('error', reject);
    void exited.then((code) => {
      if (!buffer.includes('locked')) reject(code === 1 ? new LockBusyError(path) : new Error('FLOCK_FAILED'));
    });
  });
  try {
    return await work();
  } finally {
    child.stdin.end();
    await exited;
  }
}
