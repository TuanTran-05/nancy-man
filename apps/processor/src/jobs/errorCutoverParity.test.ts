import { describe, expect, it, vi } from 'vitest';

import type { OpsRuntimeDatabase } from '../../../../packages/db/src/opsSchemaAdmission.js';

import { compareErrorParity, type ErrorWatermark } from './errorCutoverParity.js';

const watermark: ErrorWatermark = {
  epoch: '1',
  envelopesThrough: '2026-11-20T23:59:59.999Z',
  occurrencesThrough: '2026-11-20T23:59:59.999Z',
  capturedAt: '2026-11-21T00:00:00.000Z'
};

function recordingDatabase(failWith?: { code: string }) {
  const statements: string[] = [];
  const query = vi.fn(async (sql: string) => {
    statements.push(sql);
    if (failWith && statements.length > 3) throw Object.assign(new Error('x'), failWith);
    if (sql.includes('ops_schema_generation')) return { rows: [{ epoch: '1' }] };
    return { rows: [{ n: '0' }] };
  });
  const database = {
    query,
    transaction: async (operation: (tx: { query: typeof query }) => Promise<unknown>) =>
      operation({ query })
  } as unknown as OpsRuntimeDatabase;
  return { database, statements };
}

describe('compareErrorParity', () => {
  it('runs in one read-only repeatable-read transaction and writes nothing', async () => {
    const { database, statements } = recordingDatabase();
    await compareErrorParity({ database, watermark, direction: 'legacy-to-daily' });
    expect(statements[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    expect(
      statements.filter((sql) =>
        /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)/iu.test(sql)
      )
    ).toEqual([]);
  });

  it.each([
    ['empty epoch', { ...watermark, epoch: '' }],
    ['non-numeric epoch', { ...watermark, epoch: 'epoch-1' }],
    ['bad envelope watermark', { ...watermark, envelopesThrough: '2026-11-20' }],
    ['bad occurrence watermark', { ...watermark, occurrencesThrough: 'nope' }],
    ['bad capturedAt', { ...watermark, capturedAt: '2026-11-21 00:00:00' }]
  ])('rejects %s before touching the database', async (_name, bad) => {
    const { database, statements } = recordingDatabase();
    await expect(
      compareErrorParity({ database, watermark: bad, direction: 'legacy-to-daily' })
    ).rejects.toThrow('OPS_PARITY_INVALID_INPUT');
    expect(statements).toEqual([]);
  });

  it('rejects a comparison window that starts after the watermark', async () => {
    const { database, statements } = recordingDatabase();
    await expect(
      compareErrorParity({
        database,
        watermark,
        direction: 'legacy-to-daily',
        from: '2026-11-21T00:00:00.000Z'
      })
    ).rejects.toThrow('OPS_PARITY_INVALID_INPUT');
    expect(statements).toEqual([]);
  });

  it('rejects a bad direction, bad from, or an out-of-range timeout', async () => {
    const { database } = recordingDatabase();
    for (const extra of [
      { direction: 'sideways' },
      { from: 'x' },
      { timeoutMs: 0 },
      { timeoutMs: 10_000_000 }
    ]) {
      await expect(
        compareErrorParity({ database, watermark, direction: 'legacy-to-daily', ...extra } as never)
      ).rejects.toThrow('OPS_PARITY_INVALID_INPUT');
    }
  });

  it('maps statement timeout and lock timeout to not-ok, and rethrows anything else', async () => {
    for (const code of ['57014', '55P03']) {
      const { database } = recordingDatabase({ code });
      await expect(
        compareErrorParity({ database, watermark, direction: 'legacy-to-daily' })
      ).resolves.toMatchObject({ ok: false });
    }
    const { database } = recordingDatabase({ code: '42P01' });
    await expect(
      compareErrorParity({ database, watermark, direction: 'legacy-to-daily' })
    ).rejects.toThrow();
  });
});
