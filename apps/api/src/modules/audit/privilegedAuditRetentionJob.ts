import type { TransactionalQueryDatabase } from '../../runtime/poolDatabase.js';
import { sixMonthsUtcBefore } from './privilegedOperationService.js';
import {
  prunePrivilegedAudit,
  type PrivilegedAuditRetentionPorts
} from './privilegedAuditRetention.js';

export type PrivilegedAuditRetentionMode = 'dry-run' | 'apply';

export type PrivilegedAuditRetentionJobResult = {
  status: 'disabled' | 'dry-run' | 'applied';
  cutoff: string;
  prunedEntries: number;
  checkpointId: string | null;
};

/** The dark feature flag is checked before loading signing credentials or opening the purge path. */
export async function runPrivilegedAuditRetentionJob(input: {
  database: TransactionalQueryDatabase;
  now: Date;
  mode: PrivilegedAuditRetentionMode;
  resolvePorts: () => Promise<PrivilegedAuditRetentionPorts>;
}): Promise<PrivilegedAuditRetentionJobResult> {
  if (!Number.isFinite(input.now.getTime())) throw new Error('PRIVILEGED_TIME_INVALID');
  if (input.mode !== 'dry-run' && input.mode !== 'apply') {
    throw new Error('PRIVILEGED_RETENTION_MODE_INVALID');
  }
  const cutoff = sixMonthsUtcBefore(input.now).toISOString();
  const { rows } = await input.database.query<{ enabled: boolean }>(
    'SELECT enabled FROM ops_feature_flags WHERE key = $1',
    ['retention_purge']
  );
  if (rows[0]?.enabled !== true) {
    return { status: 'disabled', cutoff, prunedEntries: 0, checkpointId: null };
  }
  if (input.mode === 'dry-run') {
    return { status: 'dry-run', cutoff, prunedEntries: 0, checkpointId: null };
  }

  const ports = await input.resolvePorts();
  const result = await prunePrivilegedAudit({
    database: input.database,
    now: input.now,
    ports
  });
  return { status: 'applied', ...result };
}
