import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  createLocalPrivilegedAuditCheckpointStorage,
  createRclonePrivilegedAuditCheckpointStorage,
  FilePrivilegedAuditCheckpointAdapter,
  type PrivilegedAuditCheckpointFileStorage
} from './privilegedAuditCheckpointStore.js';
import type { PrivilegedAuditBoundaryCheckpoint } from './privilegedAuditRetention.js';

class FakeCheckpointFile implements PrivilegedAuditCheckpointFileStorage {
  value: string | null = null;
  writes: string[] = [];

  async readLatest(): Promise<string | null> {
    return this.value;
  }

  async writeLatestAtomically(contents: string): Promise<void> {
    this.value = contents;
    this.writes.push(contents);
  }
}

const checkpoint: PrivilegedAuditBoundaryCheckpoint = {
  version: 1,
  checkpointId: 'f16f9426-010c-5e06-8459-9fd18c4a442d',
  chain: 'ops_privileged_audit',
  auditSequence: '42',
  eventId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
  occurredAt: '2026-06-12T00:00:00.000Z',
  entryHash: 'a'.repeat(64)
};

async function createFakeRclone(directory: string) {
  const remoteFile = join(directory, 'fake-b2', 'latest.json');
  const invocations = join(directory, 'rclone-argv.jsonl');
  const failUpload = join(directory, 'fail-upload');
  const executable = join(directory, 'rclone-fake');
  const program = `#!/usr/bin/env node
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
const [command, ...args] = process.argv.slice(2);
appendFileSync(${JSON.stringify(invocations)}, JSON.stringify([command, ...args]) + '\\n');
const remoteFile = ${JSON.stringify(remoteFile)};
if (command === 'lsjson') {
  if (!existsSync(remoteFile)) {
    process.stdout.write(JSON.stringify({ Name: 'latest.json', Path: 'latest.json', Size: -1, IsDir: true }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ Name: 'latest.json', Path: 'latest.json', Size: statSync(remoteFile).size, IsDir: false, ID: 'fake-b2-version' }) + '\\n');
  process.exit(0);
}
if (command === 'cat') {
  if (!existsSync(remoteFile)) process.exit(3);
  process.stdout.write(readFileSync(remoteFile));
  process.exit(0);
}
if (command === 'copyto') {
  if (existsSync(${JSON.stringify(failUpload)})) process.exit(17);
  if (!args[0] || !args[1]) process.exit(64);
  mkdirSync(dirname(remoteFile), { recursive: true });
  copyFileSync(args[0], remoteFile);
  process.exit(0);
}
process.exit(64);
`;
  await writeFile(executable, program, { mode: 0o700 });
  await chmod(executable, 0o700);
  return { executable, remoteFile, invocations, failUpload };
}

describe('file adapter for signed U6 checkpoints', () => {
  it('stores checkpoints outside the database and makes an identical retry idempotent', async () => {
    const file = new FakeCheckpointFile();
    const adapter = new FilePrivilegedAuditCheckpointAdapter(file);
    const signed = {
      checkpoint,
      keyId: 'test-ed25519-v1',
      signature: 'c2lnbmF0dXJlLXNpZ25hdHVyZQ=='
    };

    await adapter.writeOutsideDatabase(signed);
    await adapter.writeOutsideDatabase(signed);

    await expect(adapter.readLatestCheckpoint()).resolves.toEqual(signed);
    expect(file.writes).toHaveLength(1);
  });

  it('uploads the atomically written local checkpoint and reads back the matching B2 object', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om37r-b2-checkpoint-'));
    try {
      const fakeRclone = await createFakeRclone(directory);
      const localDirectory = join(directory, 'local checkpoint; stays argv');
      const local = createLocalPrivilegedAuditCheckpointStorage(localDirectory);
      const storage = createRclonePrivilegedAuditCheckpointStorage({
        localStorage: local,
        remoteRoot: 'offsite:edutrack/backups',
        rclonePath: fakeRclone.executable,
        timeoutMs: 5_000
      });
      const adapter = new FilePrivilegedAuditCheckpointAdapter(storage);
      const signed = {
        checkpoint,
        keyId: 'test-ed25519-v1',
        signature: 'c2lnbmF0dXJlLXNpZ25hdHVyZQ=='
      };

      await expect(adapter.readLatestCheckpoint()).resolves.toBeNull();
      await adapter.writeOutsideDatabase(signed);

      const localContents = await readFile(local.filePath, 'utf8');
      await expect(readFile(fakeRclone.remoteFile, 'utf8')).resolves.toBe(localContents);
      await expect(adapter.readLatestCheckpoint()).resolves.toEqual(signed);
      const calls = (await readFile(fakeRclone.invocations, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      expect(calls).toContainEqual([
        'copyto',
        local.filePath,
        'offsite:edutrack/backups/privileged-audit-checkpoints/latest.json'
      ]);
      expect(calls.some((call) => call[0] === 'cat')).toBe(true);

      await writeFile(local.filePath, '{"different":true}\n', { mode: 0o600 });
      await expect(adapter.readLatestCheckpoint()).rejects.toThrow(
        'PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH'
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the local signed file but rejects an upload failure and a local/B2 mismatch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om37r-b2-fail-'));
    try {
      const fakeRclone = await createFakeRclone(directory);
      const local = createLocalPrivilegedAuditCheckpointStorage(join(directory, 'local'));
      const storage = createRclonePrivilegedAuditCheckpointStorage({
        localStorage: local,
        remoteRoot: 'offsite:edutrack/backups',
        rclonePath: fakeRclone.executable,
        timeoutMs: 5_000
      });
      const adapter = new FilePrivilegedAuditCheckpointAdapter(storage);
      const signed = {
        checkpoint,
        keyId: 'test-ed25519-v1',
        signature: 'c2lnbmF0dXJlLXNpZ25hdHVyZQ=='
      };
      await writeFile(fakeRclone.failUpload, 'fail');

      await expect(adapter.writeOutsideDatabase(signed)).rejects.toThrow(
        'PRIVILEGED_AUDIT_RCLONE_FAILED'
      );
      await expect(readFile(local.filePath, 'utf8')).resolves.toContain('test-ed25519-v1');
      await expect(readFile(fakeRclone.remoteFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(adapter.readLatestCheckpoint()).rejects.toThrow(
        'PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH'
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupted checkpoint files and refuses checkpoint regression', async () => {
    const file = new FakeCheckpointFile();
    const adapter = new FilePrivilegedAuditCheckpointAdapter(file);
    const signed = {
      checkpoint,
      keyId: 'test-ed25519-v1',
      signature: 'c2lnbmF0dXJlLXNpZ25hdHVyZQ=='
    };
    await adapter.writeOutsideDatabase(signed);

    await expect(
      adapter.writeOutsideDatabase({
        ...signed,
        checkpoint: { ...checkpoint, auditSequence: '41' }
      })
    ).rejects.toThrow('PRIVILEGED_AUDIT_CHECKPOINT_REGRESSION');

    file.value = '{not-json';
    await expect(adapter.readLatestCheckpoint()).rejects.toThrow(
      'PRIVILEGED_AUDIT_CHECKPOINT_FILE_INVALID'
    );
  });
});
