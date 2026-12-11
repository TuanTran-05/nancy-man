import { lstat, readFile } from 'node:fs/promises';
import process from 'node:process';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { getOpsPool } from '../../../../packages/db/src/client.js';
import type { OpsRuntimeDatabase } from '../../../../packages/db/src/opsSchemaAdmission.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import { FileSecretResolver } from '../../../api/src/runtime/fileSecretResolver.js';
import { errorReadCutoff } from './retention.js';

// OM-21's shared quota contract is not present on the OM-27d base. Retention only accepts this
// policy field structurally; its fixed error cutoff never changes with the low-warning window.
export type LogQuota = { lowWarningDays: number };

export type BackupSuccessMarker = {
  version: 1;
  setId: string;
  completedAt: string;
  completedMtimeMs: number;
  ownerUid: number;
  verified: true;
  pg: { sha256: string; mtimeMs: number };
  sqlite: { sha256: string; mtimeMs: number };
};

const DEFAULT_BACKUP_MARKER_PATH = '/var/lib/edutrack-ops/backup/last-success';
const BACKUP_FRESH_MS = 36 * 60 * 60 * 1_000;
const CLOCK_SKEW_MS = 5 * 60 * 1_000;
const SHA256 = /^[a-f0-9]{64}$/u;

function validArtifact(value: unknown): value is { sha256: string; mtimeMs: number } {
  if (!value || typeof value !== 'object') return false;
  const artifact = value as Record<string, unknown>;
  return (
    typeof artifact.sha256 === 'string' &&
    SHA256.test(artifact.sha256) &&
    typeof artifact.mtimeMs === 'number' &&
    Number.isFinite(artifact.mtimeMs) &&
    artifact.mtimeMs > 0
  );
}

export async function readBackupSuccessMarker(
  markerPath = DEFAULT_BACKUP_MARKER_PATH,
  now = new Date(),
  expectedGroupId = process.getgid?.() ?? 0
): Promise<BackupSuccessMarker | null> {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  const directoryInfo = await lstat(dirname(resolve(markerPath))).catch(() => null);
  const info = await lstat(markerPath).catch(() => null);
  if (
    !directoryInfo ||
    !directoryInfo.isDirectory() ||
    directoryInfo.isSymbolicLink() ||
    (directoryInfo.mode & 0o7777) !== 0o2710 ||
    directoryInfo.gid !== expectedGroupId ||
    !info ||
    !info.isFile() ||
    info.isSymbolicLink() ||
    (info.mode & 0o7777) !== 0o440 ||
    info.gid !== expectedGroupId ||
    info.uid !== directoryInfo.uid
  )
    return null;
  let value: unknown;
  try {
    value = JSON.parse(await readFile(markerPath, 'utf8'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const marker = value as Record<string, unknown>;
  const completedMs = Date.parse(String(marker.completedAt ?? ''));
  if (
    marker.version !== 1 ||
    marker.verified !== true ||
    typeof marker.setId !== 'string' ||
    marker.setId.length < 1 ||
    !Number.isSafeInteger(marker.ownerUid) ||
    Number(marker.ownerUid) < 0 ||
    Number(marker.ownerUid) !== info.uid ||
    typeof marker.completedMtimeMs !== 'number' ||
    !Number.isFinite(marker.completedMtimeMs) ||
    !Number.isFinite(completedMs) ||
    Math.abs(marker.completedMtimeMs - completedMs) > 1 ||
    now.getTime() - completedMs > BACKUP_FRESH_MS ||
    completedMs - now.getTime() > CLOCK_SKEW_MS ||
    !validArtifact(marker.pg) ||
    !validArtifact(marker.sqlite)
  ) {
    return null;
  }
  return marker as BackupSuccessMarker;
}

export async function runDailyErrorRetention(input: {
  mode: 'dry-run' | 'apply';
  now: Date;
  quota: LogQuota;
  database: OpsRuntimeDatabase;
  /** Test seam for a fixture marker. Production always uses the backup-owned fixed path. */
  backupMarkerPath?: string;
}): Promise<{
  partitions: string[];
  blockingClaims: number;
  closedIssuesTombstoned: number;
  provenanceMinuteCandidates: number;
  provenanceMinuteDeleted: number;
  requestMinuteCandidates: number;
  requestMinuteDeleted: number;
  dryRun: boolean;
}> {
  if (!(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) {
    throw new Error('Invalid retention timestamp');
  }
  if (!Number.isFinite(input.quota.lowWarningDays) || input.quota.lowWarningDays < 1) {
    throw new Error('Invalid log quota');
  }

  const cutoff = errorReadCutoff(input.now);
  const backupMarker =
    input.mode === 'apply'
      ? await readBackupSuccessMarker(input.backupMarkerPath, input.now)
      : null;
  const requestApply = input.mode === 'apply' && backupMarker !== null;
  const result = await input.database.transaction((transaction) =>
    transaction.query<{
      partitions: string[] | null;
      blocking_claims: string | number;
      closed_issues_tombstoned: string | number;
      provenance_minute_candidates: string | number;
      provenance_minute_deleted: string | number;
      request_minute_candidates: string | number;
      request_minute_deleted: string | number;
      dry_run: boolean;
    }>('SELECT * FROM run_daily_error_retention($1::timestamptz, $2::timestamptz, $3::boolean)', [
      input.now,
      cutoff,
      requestApply
    ])
  );
  const row = result.rows[0];
  if (!row) throw new Error('OPS_RETENTION_RESULT_UNAVAILABLE');
  return {
    partitions: Array.isArray(row.partitions) ? row.partitions : [],
    blockingClaims: Number(row.blocking_claims),
    closedIssuesTombstoned: Number(row.closed_issues_tombstoned),
    provenanceMinuteCandidates: Number(row.provenance_minute_candidates),
    provenanceMinuteDeleted: Number(row.provenance_minute_deleted),
    requestMinuteCandidates: Number(row.request_minute_candidates),
    requestMinuteDeleted: Number(row.request_minute_deleted),
    dryRun: Boolean(row.dry_run) || !requestApply
  };
}

function parseMode(argv: readonly string[]): 'dry-run' | 'apply' {
  if (argv.length === 0) return 'apply';
  if (argv.length === 1 && argv[0] === '--dry-run') return 'dry-run';
  if (argv.length === 1 && argv[0] === '--apply') return 'apply';
  throw new Error('OPS_RETENTION_USAGE');
}

async function runCli(argv: readonly string[], environment: NodeJS.ProcessEnv) {
  const mode = parseMode(argv);
  const secretDirectory = environment.OPS_SECRET_DIRECTORY;
  const credentialReference = environment.OPS_DATABASE_URL_REFERENCE;
  if (
    !secretDirectory ||
    !credentialReference ||
    !/^[A-Za-z0-9_.-]{1,128}$/u.test(credentialReference)
  ) {
    throw new Error('OPS_RETENTION_CREDENTIAL_REFERENCE_INVALID');
  }
  const resolver = new FileSecretResolver(resolve(secretDirectory));
  const databaseUrl = await resolver.resolve(credentialReference);
  if (!databaseUrl) throw new Error('OPS_RETENTION_CREDENTIAL_UNAVAILABLE');

  const pool = getOpsPool(databaseUrl);
  try {
    const configuredWarningDays = environment.OPS_LOG_LOW_WARNING_DAYS;
    const lowWarningDays = configuredWarningDays === undefined ? 30 : Number(configuredWarningDays);
    const now = new Date();
    const result = await runDailyErrorRetention({
      mode,
      now,
      quota: { lowWarningDays },
      database: createPoolDatabase(pool)
    });
    process.stdout.write(
      `${JSON.stringify({
        status: mode === 'dry-run' ? 'dry-run' : result.dryRun ? 'degraded' : 'applied',
        cutoff: errorReadCutoff(now),
        ...result
      })}\n`
    );
  } finally {
    await pool.end();
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  void runCli(process.argv.slice(2), process.env).catch((error) => {
    const code =
      error instanceof Error && /^OPS_RETENTION_[A-Z_]+$/u.test(error.message)
        ? error.message
        : 'OPS_RETENTION_INTERNAL_ERROR';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  });
}
