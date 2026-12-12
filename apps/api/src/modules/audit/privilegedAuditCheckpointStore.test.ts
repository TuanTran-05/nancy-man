import { describe, expect, it } from 'vitest';

import {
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
});
