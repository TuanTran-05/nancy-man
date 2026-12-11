import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { OpsRuntimeDatabase } from '../../../../packages/db/src/opsSchemaAdmission.js';
import { readBackupSuccessMarker, runDailyErrorRetention } from './dailyErrorRetention.js';

const directories: string[] = [];
const now = new Date('2026-12-11T04:30:00.000Z');

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

function writeMarker(overrides: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ops-retention-marker-'));
  directories.push(directory);
  chmodSync(directory, 0o2710);
  const markerPath = join(directory, 'last-success');
  writeFileSync(
    markerPath,
    JSON.stringify({
      version: 1,
      setId: 'verified-nightly-set',
      verified: true,
      completedAt: now.toISOString(),
      completedMtimeMs: now.getTime(),
      ownerUid: process.getuid?.() ?? 1000,
      pg: { sha256: 'a'.repeat(64), mtimeMs: now.getTime() - 1_000 },
      sqlite: { sha256: 'b'.repeat(64), mtimeMs: now.getTime() - 2_000 },
      ...overrides
    }),
    { mode: 0o440 }
  );
  chmodSync(markerPath, 0o440);
  return markerPath;
}

function fakeDatabase(dryRun = true) {
  const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const database: OpsRuntimeDatabase = {
    query: async () => ({ rows: [] }),
    transaction: async (operation) =>
      operation({
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          calls.push({ sql, parameters });
          return {
            rows: [
              {
                partitions: ['error_events_v2_20261110'],
                blocking_claims: '1',
                closed_issues_tombstoned: '0',
                provenance_minute_candidates: '0',
                provenance_minute_deleted: '0',
                request_minute_candidates: '0',
                request_minute_deleted: '0',
                dry_run: dryRun
              } as T
            ]
          };
        }
      })
  };
  return { calls, database };
}

describe('daily error retention', () => {
  it('keeps apply dry when the verified backup marker is missing or stale', async () => {
    const missing = fakeDatabase(false);
    const missingResult = await runDailyErrorRetention({
      mode: 'apply',
      now,
      quota: { lowWarningDays: 1 },
      database: missing.database,
      backupMarkerPath: join(tmpdir(), 'ops-retention-no-such-marker')
    });
    expect(missing.calls[0]?.parameters).toEqual([now, '2026-11-11T04:30:00.000Z', false]);
    expect(missingResult).toMatchObject({ blockingClaims: 1, dryRun: true });

    const staleAt = '2026-12-09T04:00:00.000Z';
    const stalePath = writeMarker({
      completedAt: staleAt,
      completedMtimeMs: Date.parse(staleAt)
    });
    const stale = fakeDatabase(false);
    await runDailyErrorRetention({
      mode: 'apply',
      now,
      quota: { lowWarningDays: 1 },
      database: stale.database,
      backupMarkerPath: stalePath
    });
    expect(stale.calls[0]?.parameters[2]).toBe(false);

    const unverified = await readBackupSuccessMarker(writeMarker({ verified: false }), now);
    expect(unverified).toBeNull();
    const wrongOwner = await readBackupSuccessMarker(
      writeMarker({ ownerUid: (process.getuid?.() ?? 1000) + 1 }),
      now
    );
    expect(wrongOwner).toBeNull();
  });

  it('requests apply after a fresh verified backup while a nonterminal claim still blocks it', async () => {
    const markerPath = writeMarker();
    const marker = await readBackupSuccessMarker(markerPath, now);
    expect(marker?.verified).toBe(true);

    const fixture = fakeDatabase(true);
    const result = await runDailyErrorRetention({
      mode: 'apply',
      now,
      quota: { lowWarningDays: 7 },
      database: fixture.database,
      backupMarkerPath: markerPath
    });

    expect(fixture.calls[0]?.parameters).toEqual([now, '2026-11-11T04:30:00.000Z', true]);
    expect(result).toMatchObject({
      partitions: ['error_events_v2_20261110'],
      blockingClaims: 1,
      dryRun: true
    });
  });

  it('keeps explicit dry-run from depending on the backup marker', async () => {
    const fixture = fakeDatabase(true);
    const result = await runDailyErrorRetention({
      mode: 'dry-run',
      now,
      quota: { lowWarningDays: 1 },
      database: fixture.database
    });
    expect(fixture.calls[0]?.parameters[2]).toBe(false);
    expect(result.dryRun).toBe(true);
  });

  it('rejects a backup marker outside the retention service group', async () => {
    const markerPath = writeMarker();
    const serviceGroup = process.getgid?.() ?? 0;
    await expect(readBackupSuccessMarker(markerPath, now, serviceGroup)).resolves.not.toBeNull();
    await expect(readBackupSuccessMarker(markerPath, now, serviceGroup + 1)).resolves.toBeNull();
  });
});
