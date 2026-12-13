import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';

import {
  parseSignedPrivilegedAuditCheckpoint,
  privilegedAuditCheckpointObjectKey,
  readPrivilegedAuditCheckpointReceipt,
  readPrivilegedAuditCheckpointSpool,
  writePrivilegedAuditCheckpointReceipt
} from './privilegedAuditCheckpointStore.js';

const RCLONE_OUTPUT_MAX_BYTES = 16_384;
const RCLONE_DEFAULT_TIMEOUT_MS = 30_000;

function fail(code: string): never {
  throw new Error(code);
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint < 0x20 || codePoint === 0x7f;
  });
}

function runRclone(
  executable: string,
  args: readonly string[],
  configPath: string,
  timeoutMs: number,
  maxOutputBytes = RCLONE_OUTPUT_MAX_BYTES
): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [...args], {
        shell: false,
        windowsHide: true,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: '/tmp',
          RCLONE_CONFIG: configPath
        },
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch {
      rejectPromise(new Error('PRIVILEGED_AUDIT_RCLONE_FAILED'));
      return;
    }

    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let outputTooLarge = false;
    let timedOut = false;
    let settled = false;
    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maxOutputBytes) {
        outputTooLarge = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.once('error', () => finishError(new Error('PRIVILEGED_AUDIT_RCLONE_FAILED')));
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(new Error('PRIVILEGED_AUDIT_RCLONE_TIMEOUT'));
      } else if (outputTooLarge) {
        rejectPromise(new Error('PRIVILEGED_AUDIT_RCLONE_OUTPUT_OVERSIZE'));
      } else if (code !== 0) {
        rejectPromise(new Error('PRIVILEGED_AUDIT_RCLONE_FAILED'));
      } else {
        resolvePromise(Buffer.concat(chunks, outputBytes));
      }
    });
  });
}

export type PrivilegedAuditCheckpointUploadResult = Readonly<{
  status: 'empty' | 'uploaded' | 'already_uploaded';
  checkpointId: string | null;
  sha256: string | null;
  objectKey: string;
}>;

export function createRclonePrivilegedAuditCheckpointUploader(input: {
  spoolFilePath: string;
  receiptDirectory: string;
  remoteRoot: string;
  rcloneConfigPath: string;
  rclonePath?: string;
  timeoutMs?: number;
  now?: () => Date;
}): { uploadLatestCheckpoint: () => Promise<PrivilegedAuditCheckpointUploadResult> } {
  if (
    !isAbsolute(input.spoolFilePath) ||
    normalize(input.spoolFilePath) !== input.spoolFilePath ||
    !isAbsolute(input.rcloneConfigPath) ||
    normalize(input.rcloneConfigPath) !== input.rcloneConfigPath
  ) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_PATH_INVALID');
  }
  const remotePath = privilegedAuditCheckpointObjectKey(input.remoteRoot);
  const rclonePath = input.rclonePath?.trim() || 'rclone';
  const timeoutMs = input.timeoutMs ?? RCLONE_DEFAULT_TIMEOUT_MS;
  const now = input.now ?? (() => new Date());
  if (
    !rclonePath ||
    hasControlCharacters(rclonePath) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 10 * 60_000
  ) {
    throw new Error('PRIVILEGED_AUDIT_RCLONE_CONFIG_INVALID');
  }

  const readRemoteLatest = async (): Promise<Buffer | null> => {
    const statContents = await runRclone(
      rclonePath,
      ['lsjson', '--stat', remotePath],
      input.rcloneConfigPath,
      timeoutMs
    );
    let stat: unknown;
    try {
      stat = JSON.parse(statContents.toString('utf8')) as unknown;
    } catch {
      fail('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
    }
    if (Array.isArray(stat) && stat.length === 0) return null;
    if (!stat || typeof stat !== 'object' || Array.isArray(stat)) {
      fail('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
    }
    const record = stat as Record<string, unknown>;
    if (record.IsDir === true && !record.ID) return null;
    if (
      record.IsDir !== false ||
      !Number.isSafeInteger(record.Size) ||
      (record.Size as number) < 0
    ) {
      fail('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
    }
    if ((record.Size as number) > RCLONE_OUTPUT_MAX_BYTES) {
      fail('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_OVERSIZE');
    }
    const contents = await runRclone(
      rclonePath,
      ['cat', remotePath],
      input.rcloneConfigPath,
      timeoutMs
    );
    if (contents.byteLength !== record.Size) {
      fail('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_MISMATCH');
    }
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(contents);
      if (!Buffer.from(decoded, 'utf8').equals(contents)) {
        fail('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_MISMATCH');
      }
    } catch {
      fail('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_MISMATCH');
    }
    return contents;
  };

  return {
    uploadLatestCheckpoint: async () => {
      const contents = await readPrivilegedAuditCheckpointSpool(input.spoolFilePath);
      if (contents === null) {
        return { status: 'empty', checkpointId: null, sha256: null, objectKey: remotePath };
      }
      const signed = parseSignedPrivilegedAuditCheckpoint(contents);
      const bytes = Buffer.from(contents, 'utf8');
      const digest = createHash('sha256').update(bytes).digest('hex');
      const latest = await readRemoteLatest();
      let status: 'uploaded' | 'already_uploaded' = 'already_uploaded';
      if (!latest?.equals(bytes)) {
        const previousReceipt = await readPrivilegedAuditCheckpointReceipt(input.receiptDirectory);
        let previousObjectIsReceipted = false;
        if (latest && previousReceipt) {
          try {
            const previous = parseSignedPrivilegedAuditCheckpoint(
              new TextDecoder('utf-8', { fatal: true }).decode(latest)
            );
            previousObjectIsReceipted =
              previousReceipt.checkpointId === previous.checkpoint.checkpointId &&
              previousReceipt.sha256 === createHash('sha256').update(latest).digest('hex') &&
              previousReceipt.objectKey === remotePath;
          } catch {
            previousObjectIsReceipted = false;
          }
        }
        if ((latest && !previousObjectIsReceipted) || (!latest && previousReceipt)) {
          fail('PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH');
        }
        await runRclone(
          rclonePath,
          ['copyto', input.spoolFilePath, remotePath],
          input.rcloneConfigPath,
          timeoutMs,
          0
        );
        status = 'uploaded';
      }
      const readback = await readRemoteLatest();
      if (!readback?.equals(bytes)) {
        fail('PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH');
      }
      const uploadedAt = now();
      if (!Number.isFinite(uploadedAt.getTime())) {
        fail('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_INVALID');
      }
      await writePrivilegedAuditCheckpointReceipt(input.receiptDirectory, {
        checkpointId: signed.checkpoint.checkpointId,
        sha256: digest,
        objectKey: remotePath,
        uploadedAt: uploadedAt.toISOString()
      });
      return {
        status,
        checkpointId: signed.checkpoint.checkpointId,
        sha256: digest,
        objectKey: remotePath
      };
    }
  };
}
