import { pathToFileURL } from 'node:url';

import { createRclonePrivilegedAuditCheckpointUploader } from '../../../api/src/modules/audit/privilegedAuditCheckpointUpload.js';

type Environment = NodeJS.ProcessEnv;
type CliIo = { stdout: (line: string) => void; stderr: (line: string) => void };

export async function runPrivilegedAuditCheckpointUploadCli(
  argv: readonly string[],
  environment: Environment = process.env,
  io: CliIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  }
): Promise<number> {
  if (argv.length > 0) {
    io.stderr('OPS_U6_CHECKPOINT_UPLOAD_USAGE');
    return 2;
  }
  const spoolDirectory = environment.OPS_U6_CHECKPOINT_SPOOL_DIRECTORY?.trim();
  const spoolFilePath = environment.OPS_U6_CHECKPOINT_SPOOL_FILE?.trim();
  const receiptDirectory = environment.OPS_U6_CHECKPOINT_RECEIPT_DIRECTORY?.trim();
  const remoteRoot = environment.POSTGRES_BACKUP_RCLONE_REMOTE?.trim();
  const rcloneConfigPath = environment.RCLONE_CONFIG?.trim();
  if (!spoolDirectory || !spoolFilePath || !receiptDirectory || !remoteRoot || !rcloneConfigPath) {
    io.stderr('OPS_U6_CHECKPOINT_UPLOAD_CONFIG_INVALID');
    return 1;
  }
  if (!spoolFilePath.startsWith(`${spoolDirectory.replace(/\/+$/u, '')}/`)) {
    io.stderr('OPS_U6_CHECKPOINT_UPLOAD_CONFIG_INVALID');
    return 1;
  }
  try {
    const uploader = createRclonePrivilegedAuditCheckpointUploader({
      spoolFilePath,
      receiptDirectory,
      remoteRoot,
      rcloneConfigPath
    });
    io.stdout(JSON.stringify(await uploader.uploadLatestCheckpoint()));
    return 0;
  } catch {
    io.stderr('OPS_U6_CHECKPOINT_UPLOAD_FAILED');
    return 1;
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  void runPrivilegedAuditCheckpointUploadCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch(() => {
    process.stderr.write('OPS_U6_CHECKPOINT_UPLOAD_FAILED\n');
    process.exitCode = 1;
  });
}
