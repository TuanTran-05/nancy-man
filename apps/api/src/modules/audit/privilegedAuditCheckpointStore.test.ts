import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  createLocalPrivilegedAuditCheckpointStorage,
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

  it('waits for a matching offsite receipt before exposing the signed spool checkpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om37r-b2-receipt-'));
    const spoolDirectory = join(directory, 'spool');
    const receiptDirectory = join(directory, 'receipt');
    await Promise.all([
      mkdir(spoolDirectory, { mode: 0o2750 }),
      mkdir(receiptDirectory, { mode: 0o2750 })
    ]);
    await Promise.all([chmod(spoolDirectory, 0o2750), chmod(receiptDirectory, 0o2750)]);
    try {
      const storage = createLocalPrivilegedAuditCheckpointStorage({
        spoolDirectory,
        receiptDirectory,
        remoteRoot: 'offsite:edutrack/backups',
        receiptWaitTimeoutMs: 2_000,
        receiptPollIntervalMs: 5
      });
      const adapter = new FilePrivilegedAuditCheckpointAdapter(storage);
      const signed = {
        checkpoint,
        keyId: 'test-ed25519-v1',
        signature: 'c2lnbmF0dXJlLXNpZ25hdHVyZQ=='
      };
      const fakeUploader = (async () => {
        while (true) {
          try {
            const contents = await readFile(storage.filePath);
            await writeFile(
              storage.receiptFilePath,
              `${JSON.stringify({
                checkpointId: checkpoint.checkpointId,
                sha256: createHash('sha256').update(contents).digest('hex'),
                objectKey:
                  'offsite:edutrack/backups/privileged-audit-checkpoints/latest.json',
                uploadedAt: '2026-12-12T00:00:00.000Z'
              })}\n`,
              { mode: 0o640 }
            );
            await chmod(storage.receiptFilePath, 0o640);
            return;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
      })();

      await adapter.writeOutsideDatabase(signed);
      await fakeUploader;

      await expect(adapter.readLatestCheckpoint()).resolves.toEqual(signed);
      await expect(readFile(storage.filePath, 'utf8')).resolves.toBe(
        `${JSON.stringify(signed)}\n`
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a missing or hash-mismatched receipt before a checkpoint is accepted', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om37r-b2-receipt-reject-'));
    const spoolDirectory = join(directory, 'spool');
    const receiptDirectory = join(directory, 'receipt');
    await Promise.all([
      mkdir(spoolDirectory, { mode: 0o2750 }),
      mkdir(receiptDirectory, { mode: 0o2750 })
    ]);
    await Promise.all([chmod(spoolDirectory, 0o2750), chmod(receiptDirectory, 0o2750)]);
    try {
      const storage = createLocalPrivilegedAuditCheckpointStorage({
        spoolDirectory,
        receiptDirectory,
        remoteRoot: 'offsite:edutrack/backups',
        receiptWaitTimeoutMs: 25,
        receiptPollIntervalMs: 5
      });
      const adapter = new FilePrivilegedAuditCheckpointAdapter(storage);
      const signed = {
        checkpoint,
        keyId: 'test-ed25519-v1',
        signature: 'c2lnbmF0dXJlLXNpZ25hdHVyZQ=='
      };

      await expect(adapter.writeOutsideDatabase(signed)).rejects.toThrow(
        'PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISSING'
      );
      const contents = `${JSON.stringify(signed)}\n`;
      await writeFile(storage.receiptFilePath, `${JSON.stringify({
        checkpointId: checkpoint.checkpointId,
        sha256: '0'.repeat(64),
        objectKey: 'offsite:edutrack/backups/privileged-audit-checkpoints/latest.json',
        uploadedAt: '2026-12-12T00:00:00.000Z'
      })}\n`, { mode: 0o640 });
      await chmod(storage.receiptFilePath, 0o640);
      await expect(adapter.readLatestCheckpoint()).rejects.toThrow(
        'PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISMATCH'
      );
      await expect(readFile(storage.filePath, 'utf8')).resolves.toBe(contents);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
