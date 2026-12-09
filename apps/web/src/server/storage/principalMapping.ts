import type Database from 'better-sqlite3';

type SqliteDatabase = InstanceType<typeof Database>;

export interface PrincipalMappingRecord {
  legacyPrincipalId: string;
  platformAuthUid: string;
  approvedBy: string | null;
  approvedAt: string | null;
}

export type PrincipalMappingUpsertResult = { outcome: 'created' | 'unchanged' | 'conflict' };

export const PLATFORM_STAFF_PREFIX = 'platform_staff:';

/** The `platform_staff:<authUid>` account key used for staff rows in SQLite, or null for any other id. */
export function platformAuthUidOf(principalId: string): string | null {
  return principalId.startsWith(PLATFORM_STAFF_PREFIX)
    ? principalId.slice(PLATFORM_STAFF_PREFIX.length)
    : null;
}

export function getPrincipalMapping(
  db: SqliteDatabase,
  legacyPrincipalId: string
): PrincipalMappingRecord | undefined {
  const row = db
    .prepare(
      'SELECT legacy_principal_id, platform_auth_uid, approved_by, approved_at FROM principal_mapping WHERE legacy_principal_id = ?'
    )
    .get(legacyPrincipalId) as
    | {
        legacy_principal_id: string;
        platform_auth_uid: string;
        approved_by: string | null;
        approved_at: string | null;
      }
    | undefined;
  return row
    ? {
        legacyPrincipalId: row.legacy_principal_id,
        platformAuthUid: row.platform_auth_uid,
        approvedBy: row.approved_by,
        approvedAt: row.approved_at
      }
    : undefined;
}

/**
 * Insert-only: an existing pairing is never rewritten (a different auth uid for the same legacy id,
 * or an auth uid already paired with another legacy id, is a `conflict` to be resolved by a human).
 */
export function upsertPrincipalMapping(
  db: SqliteDatabase,
  input: PrincipalMappingRecord
): PrincipalMappingUpsertResult {
  return db
    .transaction((): PrincipalMappingUpsertResult => {
      const existing = getPrincipalMapping(db, input.legacyPrincipalId);
      if (existing)
        return {
          outcome: existing.platformAuthUid === input.platformAuthUid ? 'unchanged' : 'conflict'
        };
      const taken = db
        .prepare('SELECT 1 FROM principal_mapping WHERE platform_auth_uid = ?')
        .get(input.platformAuthUid);
      if (taken) return { outcome: 'conflict' };
      db.prepare(
        'INSERT INTO principal_mapping (legacy_principal_id, platform_auth_uid, approved_by, approved_at) VALUES (?, ?, ?, ?)'
      ).run(input.legacyPrincipalId, input.platformAuthUid, input.approvedBy, input.approvedAt);
      return { outcome: 'created' };
    })
    .immediate();
}
