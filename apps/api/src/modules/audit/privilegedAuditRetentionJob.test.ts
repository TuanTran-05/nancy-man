import { describe, expect, it, vi } from 'vitest';

import { runPrivilegedAuditRetentionJob } from './privilegedAuditRetentionJob.js';
import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';

function database(flagEnabled: boolean) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('ops_feature_flags')) return { rows: [{ enabled: flagEnabled }] };
    throw new Error(`Unexpected query: ${sql}`);
  });
  return { db: { query } as unknown as TransactionalQueryDatabase, query };
}

describe('U6 privileged audit retention job gate', () => {
  it('does not resolve checkpoint credentials or prune while retention_purge is OFF', async () => {
    const { db, query } = database(false);
    const resolvePorts = vi.fn(async () => {
      throw new Error('signer must not be loaded while purge is disabled');
    });

    await expect(
      runPrivilegedAuditRetentionJob({
        database: db,
        now: new Date('2026-12-12T00:00:00.000Z'),
        mode: 'apply',
        resolvePorts
      })
    ).resolves.toMatchObject({ status: 'disabled', prunedEntries: 0 });
    expect(resolvePorts).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('ops_feature_flags'), [
      'retention_purge'
    ]);
  });

  it('keeps an enabled flag in dry-run mode from opening signer ports', async () => {
    const { db } = database(true);
    const resolvePorts = vi.fn();

    await expect(
      runPrivilegedAuditRetentionJob({
        database: db,
        now: new Date('2026-12-12T00:00:00.000Z'),
        mode: 'dry-run',
        resolvePorts
      })
    ).resolves.toMatchObject({ status: 'dry-run', prunedEntries: 0 });
    expect(resolvePorts).not.toHaveBeenCalled();
  });
});
