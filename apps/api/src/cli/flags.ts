import { PostgresOpsAuditLedger } from '../modules/audit/postgresAuditLedger.js';
import type { CliIo, OpsCommandHandler } from './ops.js';

/** CONVENTIONS §F — the only flags `edutrack-ops flags set` accepts. */
export const OPS_FEATURE_FLAG_KEYS = [
  'console_read',
  'workflow_write',
  'log_ingest',
  'log_reader',
  'log_export',
  'release_metadata',
  'retention_purge',
  'alert_sender_pg',
  'alert_sender_sqlite_v2',
  'totp',
  'reveal_pii',
  'reveal_variables',
  'config_apply',
  'sql_read_preview',
  'sql_write'
] as const;

export type FlagStore = {
  list(): Promise<Array<{ key: string; enabled: boolean }>>;
  /** One transaction: flag update + audit entry. Returns false when the flag row does not exist. */
  set(key: string, enabled: boolean, reason: string): Promise<boolean>;
};

type Tx = { query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }> };
type TransactionalDatabase = Tx & { transaction: <T>(operation: (database: Tx) => Promise<T>) => Promise<T> };

export function createPostgresFlagStore(input: {
  database: TransactionalDatabase;
  /** Ledger bound to the SAME transaction, so flag + audit commit or roll back together. */
  auditLedger: (tx: Tx) => Pick<PostgresOpsAuditLedger, 'append'>;
}): FlagStore {
  return {
    async list() {
      const { rows } = await input.database.query<{ key: string; enabled: boolean }>(
        'SELECT key, enabled FROM ops_feature_flags ORDER BY key'
      );
      return rows;
    },
    set: (key, enabled, reason) =>
      input.database.transaction(async (tx) => {
        const { rows } = await tx.query<{ key: string }>(
          `UPDATE ops_feature_flags SET enabled = $2, changed_at = now(), changed_by = $3
            WHERE key = $1 RETURNING key`,
          [key, enabled, 'edutrack-ops-cli']
        );
        if (rows.length === 0) return false;
        await input.auditLedger(tx).append({
          actorUserId: null,
          action: 'flags.set',
          subjectType: 'feature-flag',
          subjectId: key,
          metadata: { enabled, reason, source: 'edutrack-ops-cli' }
        });
        return true;
      })
  };
}

function usage(io: CliIo): number {
  io.stderr('usage: edutrack-ops flags list | flags set <key> on|off --reason <text>');
  return 2;
}

export function createFlagsCommand(deps: { store: FlagStore }): (
  args: readonly string[],
  io: CliIo
) => Promise<number> {
  return async (args, io) => {
    const [sub, ...rest] = args;
    if (sub === 'list') {
      for (const flag of await deps.store.list()) io.stdout(`${flag.key} ${flag.enabled ? 'on' : 'off'}`);
      return 0;
    }
    if (sub !== 'set') return usage(io);
    const [key, value] = rest;
    const reasonIndex = rest.indexOf('--reason');
    const reason = reasonIndex >= 0 ? rest[reasonIndex + 1] : undefined;
    if (!key || !(OPS_FEATURE_FLAG_KEYS as readonly string[]).includes(key)) {
      io.stderr(`unknown flag key: ${key ?? ''}`);
      return 2;
    }
    if (value !== 'on' && value !== 'off') return usage(io);
    if (!reason || reason.trim().length < 3 || reason.length > 500) return usage(io);
    if (!(await deps.store.set(key, value === 'on', reason))) {
      io.stderr('flag row not found (is migration 0026 applied?)');
      return 1;
    }
    io.stdout(`${key} ${value}`);
    return 0;
  };
}

export function registerDefaultFlagsCommand(
  register: (name: string, handler: OpsCommandHandler) => void
): void {
  register('flags', async (args, io) => {
    const { buildDefaultFlagStore } = await import('./cliRuntime.js');
    const built = await buildDefaultFlagStore();
    try {
      return await createFlagsCommand({ store: built.store })(args, io);
    } finally {
      await built.close();
    }
  });
}
