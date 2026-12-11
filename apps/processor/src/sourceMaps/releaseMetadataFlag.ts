type QueryDatabase = {
  queryWithSignal: <T>(
    sql: string,
    parameters: readonly unknown[],
    signal: AbortSignal
  ) => Promise<{ rows: T[] }>;
};

/** No cache: turning release_metadata off prevents the next occurrence from reading a map. */
export function createReleaseMetadataFlagReader(database: QueryDatabase) {
  return async (signal: AbortSignal): Promise<boolean> => {
    const { rows } = await database.queryWithSignal<{ enabled: boolean }>(
      'SELECT enabled FROM ops_feature_flags WHERE key = $1',
      ['release_metadata'],
      signal
    );
    return rows[0]?.enabled === true;
  };
}
