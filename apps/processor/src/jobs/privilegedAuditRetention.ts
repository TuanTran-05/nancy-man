import { pathToFileURL } from 'node:url';

import { getOpsPool } from '../../../../packages/db/src/client.js';
import { createPrivilegedAuditCheckpointSigner } from '../../../api/src/modules/audit/privilegedAuditCheckpointSigner.js';
import {
  createLocalPrivilegedAuditCheckpointStorage,
  createRclonePrivilegedAuditCheckpointStorage,
  FilePrivilegedAuditCheckpointAdapter
} from '../../../api/src/modules/audit/privilegedAuditCheckpointStore.js';
import { runPrivilegedAuditRetentionJob } from '../../../api/src/modules/audit/privilegedAuditRetentionJob.js';
import { createPoolDatabase } from '../../../api/src/runtime/poolDatabase.js';
import { FileSecretResolver } from '../../../api/src/runtime/fileSecretResolver.js';

const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u;

type Environment = NodeJS.ProcessEnv;
type CliIo = { stdout: (line: string) => void; stderr: (line: string) => void };

function parseMode(argv: readonly string[]): 'dry-run' | 'apply' {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === '--dry-run')) return 'dry-run';
  if (argv.length === 1 && argv[0] === '--apply') return 'apply';
  throw new Error('OPS_U6_RETENTION_USAGE');
}

function requiredReference(environment: Environment, key: string): string {
  const value = environment[key]?.trim();
  if (!value || !REFERENCE.test(value)) throw new Error('OPS_U6_RETENTION_CONFIG_INVALID');
  return value;
}

async function resolvePorts(environment: Environment) {
  const secretDirectory = environment.OPS_SECRET_DIRECTORY?.trim();
  if (!secretDirectory) throw new Error('OPS_U6_RETENTION_CONFIG_INVALID');
  const keyReference = requiredReference(environment, 'OPS_U6_CHECKPOINT_KEY_REFERENCE');
  const keyId = requiredReference(environment, 'OPS_U6_CHECKPOINT_KEY_ID');
  const checkpointDirectory = environment.OPS_U6_CHECKPOINT_DIRECTORY?.trim();
  const offsiteRemoteRoot = environment.POSTGRES_BACKUP_RCLONE_REMOTE?.trim();
  if (!checkpointDirectory || !offsiteRemoteRoot) {
    throw new Error('OPS_U6_RETENTION_CONFIG_INVALID');
  }
  const localStorage = createLocalPrivilegedAuditCheckpointStorage(checkpointDirectory);
  const checkpointStorage = createRclonePrivilegedAuditCheckpointStorage({
    localStorage,
    remoteRoot: offsiteRemoteRoot
  });
  const resolver = new FileSecretResolver(secretDirectory);
  const privateKeyPem = await resolver.resolve(keyReference);
  if (!privateKeyPem) throw new Error('OPS_U6_RETENTION_SIGNER_UNAVAILABLE');
  const signer = createPrivilegedAuditCheckpointSigner({ keyId, privateKeyPem });
  const store = new FilePrivilegedAuditCheckpointAdapter(checkpointStorage);
  return store.ports(signer);
}

export async function runPrivilegedAuditRetentionCli(
  argv: readonly string[],
  environment: Environment = process.env,
  io: CliIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  }
): Promise<number> {
  let mode: 'dry-run' | 'apply';
  try {
    mode = parseMode(argv);
  } catch {
    io.stderr('OPS_U6_RETENTION_USAGE');
    return 2;
  }

  const secretDirectory = environment.OPS_SECRET_DIRECTORY?.trim();
  const databaseReference = environment.OPS_DATABASE_URL_REFERENCE?.trim();
  if (!secretDirectory || !databaseReference || !REFERENCE.test(databaseReference)) {
    io.stderr('OPS_U6_RETENTION_CONFIG_INVALID');
    return 1;
  }
  let databaseUrl: string | null;
  try {
    databaseUrl = await new FileSecretResolver(secretDirectory).resolve(databaseReference);
  } catch {
    io.stderr('OPS_U6_RETENTION_DATABASE_CREDENTIAL_UNAVAILABLE');
    return 1;
  }
  if (!databaseUrl) {
    io.stderr('OPS_U6_RETENTION_DATABASE_CREDENTIAL_UNAVAILABLE');
    return 1;
  }

  const pool = getOpsPool(databaseUrl);
  try {
    const result = await runPrivilegedAuditRetentionJob({
      database: createPoolDatabase(pool),
      now: new Date(),
      mode,
      resolvePorts: () => resolvePorts(environment)
    });
    io.stdout(JSON.stringify(result));
    return 0;
  } catch {
    io.stderr('OPS_U6_RETENTION_FAILED');
    return 1;
  } finally {
    await pool.end();
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  void runPrivilegedAuditRetentionCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch(() => {
    process.stderr.write('OPS_U6_RETENTION_FAILED\n');
    process.exitCode = 1;
  });
}
