import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, parse, resolve, sep } from 'node:path';

import type {
  PrivilegedAuditBoundaryCheckpoint,
  PrivilegedAuditRetentionPorts
} from './privilegedAuditRetention.js';

export type SignedPrivilegedAuditCheckpoint = Readonly<{
  checkpoint: PrivilegedAuditBoundaryCheckpoint;
  keyId: string;
  signature: string;
}>;

export type PrivilegedAuditCheckpointFileStorage = Readonly<{
  readLatest: () => Promise<string | null>;
  writeLatestAtomically: (contents: string) => Promise<void>;
}>;

export type LocalPrivilegedAuditCheckpointFileStorage = PrivilegedAuditCheckpointFileStorage &
  Readonly<{ filePath: string }>;

export type PrivilegedAuditCheckpointSigner = Pick<
  PrivilegedAuditRetentionPorts,
  'sign' | 'verify'
>;

const KEY_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const SIGNATURE = /^[A-Za-z0-9_+/=-]{16,2048}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function fail(): never {
  throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_INVALID');
}

function parseSignedCheckpoint(contents: string): SignedPrivilegedAuditCheckpoint {
  try {
    const value: unknown = JSON.parse(contents);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
    const record = value as Record<string, unknown>;
    const checkpoint = record.checkpoint as Record<string, unknown> | undefined;
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) return fail();
    if (
      Object.keys(record).sort().join(',') !== 'checkpoint,keyId,signature' ||
      Object.keys(checkpoint).sort().join(',') !==
        'auditSequence,chain,checkpointId,entryHash,eventId,occurredAt,version' ||
      checkpoint.version !== 1 ||
      checkpoint.chain !== 'ops_privileged_audit' ||
      typeof checkpoint.checkpointId !== 'string' ||
      !UUID.test(checkpoint.checkpointId) ||
      typeof checkpoint.eventId !== 'string' ||
      !UUID.test(checkpoint.eventId) ||
      typeof checkpoint.auditSequence !== 'string' ||
      !/^[1-9][0-9]{0,19}$/u.test(checkpoint.auditSequence) ||
      typeof checkpoint.occurredAt !== 'string' ||
      !Number.isFinite(Date.parse(checkpoint.occurredAt)) ||
      new Date(checkpoint.occurredAt).toISOString() !== checkpoint.occurredAt ||
      typeof checkpoint.entryHash !== 'string' ||
      !DIGEST.test(checkpoint.entryHash) ||
      typeof record.keyId !== 'string' ||
      !KEY_ID.test(record.keyId) ||
      typeof record.signature !== 'string' ||
      !SIGNATURE.test(record.signature)
    ) {
      return fail();
    }
    return {
      checkpoint: checkpoint as unknown as PrivilegedAuditBoundaryCheckpoint,
      keyId: record.keyId,
      signature: record.signature
    };
  } catch {
    return fail();
  }
}

function validateCheckpointWrite(value: SignedPrivilegedAuditCheckpoint): void {
  if (!value || typeof value !== 'object') fail();
  const parsed = parseSignedCheckpoint(JSON.stringify(value));
  if (parsed.checkpoint.auditSequence !== value.checkpoint.auditSequence) fail();
}

export class FilePrivilegedAuditCheckpointAdapter {
  constructor(private readonly storage: PrivilegedAuditCheckpointFileStorage) {}

  async readLatestCheckpoint(): Promise<SignedPrivilegedAuditCheckpoint | null> {
    const contents = await this.storage.readLatest();
    return contents === null ? null : parseSignedCheckpoint(contents);
  }

  async writeOutsideDatabase(value: SignedPrivilegedAuditCheckpoint): Promise<void> {
    validateCheckpointWrite(value);
    const current = await this.readLatestCheckpoint();
    if (current) {
      const currentSequence = BigInt(current.checkpoint.auditSequence);
      const nextSequence = BigInt(value.checkpoint.auditSequence);
      if (nextSequence < currentSequence) {
        throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REGRESSION');
      }
      if (nextSequence === currentSequence) {
        if (JSON.stringify(current) !== JSON.stringify(value)) {
          throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_CONFLICT');
        }
        return;
      }
    }
    await this.storage.writeLatestAtomically(`${JSON.stringify(value)}\n`);
  }

  ports(signer: PrivilegedAuditCheckpointSigner): PrivilegedAuditRetentionPorts {
    return {
      sign: signer.sign,
      verify: signer.verify,
      readLatestCheckpoint: () => this.readLatestCheckpoint(),
      writeOutsideDatabase: (value) => this.writeOutsideDatabase(value)
    };
  }
}

const RCLONE_OUTPUT_MAX_BYTES = 16_384;
const RCLONE_DEFAULT_TIMEOUT_MS = 30_000;
const CHECKPOINT_REMOTE_PREFIX = 'privileged-audit-checkpoints';

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint < 0x20 || codePoint === 0x7f;
  });
}

function safeRemoteRoot(value: string): string {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127}):(.+)$/u.exec(value.trim());
  const remotePath = match?.[2]?.replace(/\/+$/u, '');
  if (
    !match ||
    !remotePath ||
    remotePath.startsWith('/') ||
    remotePath.includes('\\') ||
    hasControlCharacters(remotePath) ||
    ['*', '?', '[', ']'].some((character) => remotePath.includes(character)) ||
    remotePath.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
  }
  return `${match[1]}:${remotePath}`;
}

function runRclone(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  maxOutputBytes = RCLONE_OUTPUT_MAX_BYTES
): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [...args], {
        shell: false,
        windowsHide: true,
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

export function createRclonePrivilegedAuditCheckpointStorage(input: {
  localStorage: LocalPrivilegedAuditCheckpointFileStorage;
  remoteRoot: string;
  rclonePath?: string;
  timeoutMs?: number;
}): PrivilegedAuditCheckpointFileStorage {
  if (!isAbsolute(input.localStorage.filePath) || normalize(input.localStorage.filePath) !== input.localStorage.filePath) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_PATH_INVALID');
  }
  const remoteRoot = safeRemoteRoot(input.remoteRoot);
  const rclonePath = input.rclonePath?.trim() || 'rclone';
  const timeoutMs = input.timeoutMs ?? RCLONE_DEFAULT_TIMEOUT_MS;
  if (
    !rclonePath ||
    hasControlCharacters(rclonePath) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 10 * 60_000
  ) {
    throw new Error('PRIVILEGED_AUDIT_RCLONE_CONFIG_INVALID');
  }
  const remotePath = `${remoteRoot}/${CHECKPOINT_REMOTE_PREFIX}/latest.json`;

  const readRemoteLatest = async (): Promise<string | null> => {
    const statContents = await runRclone(
      rclonePath,
      ['lsjson', '--stat', remotePath],
      timeoutMs
    );
    let stat: unknown;
    try {
      stat = JSON.parse(statContents.toString('utf8')) as unknown;
    } catch {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
    }
    if (Array.isArray(stat) && stat.length === 0) return null;
    if (!stat || typeof stat !== 'object' || Array.isArray(stat)) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
    }
    const record = stat as Record<string, unknown>;
    if (record.IsDir === true && !record.ID) return null;
    if (
      record.IsDir !== false ||
      !Number.isSafeInteger(record.Size) ||
      (record.Size as number) < 0
    ) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
    }
    if ((record.Size as number) > RCLONE_OUTPUT_MAX_BYTES) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_OVERSIZE');
    }
    const contents = await runRclone(rclonePath, ['cat', remotePath], timeoutMs);
    if (contents.byteLength !== record.Size) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_MISMATCH');
    }
    const decoded = contents.toString('utf8');
    if (!Buffer.from(decoded, 'utf8').equals(contents)) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_MISMATCH');
    }
    return decoded;
  };

  return {
    readLatest: async () => {
      const remoteContents = await readRemoteLatest();
      const localContents = await input.localStorage.readLatest();
      if (remoteContents === null && localContents === null) return null;
      if (remoteContents === null || localContents === null || remoteContents !== localContents) {
        throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH');
      }
      return remoteContents;
    },
    writeLatestAtomically: async (contents) => {
      await input.localStorage.writeLatestAtomically(contents);
      await runRclone(rclonePath, ['copyto', input.localStorage.filePath, remotePath], timeoutMs, 0);
      const remoteContents = await readRemoteLatest();
      const localContents = await input.localStorage.readLatest();
      if (remoteContents !== contents || localContents !== contents) {
        throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH');
      }
    }
  };
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function effectiveUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_OWNER_UNAVAILABLE');
  return uid;
}

async function ensureSafeDirectory(directory: string): Promise<void> {
  if (!isAbsolute(directory) || normalize(directory) !== directory || directory === '/') {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID');
  }
  const absolute = resolve(directory);
  const uid = effectiveUid();
  const root = parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    const details = await lstat(current);
    if (!details.isDirectory() || details.isSymbolicLink()) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_UNSAFE');
    }
  }
  const details = await lstat(absolute);
  if (
    details.uid !== uid ||
    (details.mode & 0o7777) !== 0o700
  ) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_UNSAFE');
  }
}

async function readLocalCheckpoint(path: string): Promise<string | null> {
  try {
    const uid = effectiveUid();
    const details = await lstat(path);
    if (
      !details.isFile() ||
      details.isSymbolicLink() ||
      details.nlink !== 1 ||
      details.uid !== uid ||
      (details.mode & 0o7777) !== 0o600
    ) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_UNSAFE');
    }
    if (details.size > 16_384) throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_OVERSIZE');
    return await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function writeLocalCheckpoint(path: string, directory: string, contents: string): Promise<void> {
  await ensureSafeDirectory(directory);
  const temporary = join(directory, `.latest-${process.pid}-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    const directoryHandle = await open(directory, constants.O_RDONLY);
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch((cleanupError) => {
      if (errorCode(cleanupError) !== 'ENOENT') throw cleanupError;
    });
    throw error;
  }
}

/** A local file adapter; production may replace this backend with offsite object storage. */
export function createLocalPrivilegedAuditCheckpointStorage(
  directory: string
): LocalPrivilegedAuditCheckpointFileStorage {
  if (!isAbsolute(directory) || normalize(directory) !== directory || directory === '/') {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID');
  }
  const root = resolve(directory);
  const path = join(root, 'latest.json');
  return {
    filePath: path,
    readLatest: () => readLocalCheckpoint(path),
    writeLatestAtomically: (contents) => writeLocalCheckpoint(path, dirname(path), contents)
  };
}
