type Database = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

/** Registers or refreshes a vps staff identity (FK target of every dual-principal actor column). */
export async function upsertPlatformStaffIdentity(
  database: Database,
  authUid: string,
  displayName: string | null
): Promise<void> {
  if (authUid.length < 1 || authUid.length > 255) {
    throw new Error('PLATFORM_STAFF_AUTH_UID_INVALID');
  }
  await database.query(
    `INSERT INTO platform_staff_identities (auth_uid, display_name)
     VALUES ($1, $2)
     ON CONFLICT (auth_uid) DO UPDATE
       SET display_name = COALESCE(EXCLUDED.display_name, platform_staff_identities.display_name),
           last_seen_at = now()`,
    [authUid, displayName]
  );
}
