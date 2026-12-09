import { describe, expect, it } from 'vitest';

import { upsertPlatformStaffIdentity } from './platformStaffIdentity.js';

describe('upsertPlatformStaffIdentity', () => {
  it('upserts by auth_uid and only refreshes last_seen_at/display_name on conflict', async () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    await upsertPlatformStaffIdentity(
      {
        query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
          calls.push({ sql, parameters });
          return { rows: [] as T[] };
        }
      },
      'uid_abc',
      'Nguyen A'
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain('INSERT INTO platform_staff_identities');
    expect(calls[0]!.sql).toContain('ON CONFLICT (auth_uid) DO UPDATE');
    expect(calls[0]!.sql).toContain('last_seen_at = now()');
    expect(calls[0]!.parameters).toEqual(['uid_abc', 'Nguyen A']);
  });

  it('rejects an empty auth uid', async () => {
    await expect(
      upsertPlatformStaffIdentity({ query: async () => ({ rows: [] }) }, '', 'x')
    ).rejects.toThrow('PLATFORM_STAFF_AUTH_UID_INVALID');
  });
});
