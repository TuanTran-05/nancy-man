import type { FlagReader } from './brokerDependencies.js';

type Database = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

/** Reads the OM-13 ops_feature_flags table on every call (no cache: a flag flip takes effect at once). */
export function createPostgresFlagReader(database: Database): FlagReader {
  return {
    async read() {
      const { rows } = await database.query<{ key: string; enabled: boolean }>(
        'SELECT key, enabled FROM ops_feature_flags'
      );
      return Object.fromEntries(rows.map((row) => [row.key, row.enabled === true]));
    }
  };
}
