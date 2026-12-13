import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';

import type {
  PrivilegedAuditBoundaryCheckpoint,
  PrivilegedAuditRetentionPorts
} from './privilegedAuditRetention.js';

export type SignedPrivilegedAuditCheckpoint = Readonly<{
  checkpoint: PrivilegedAuditBoundaryCheckpoint;
  keyId: string;
  signature: string;
}>;

export type PrivilegedAuditCheckpointUploadReceipt = Readonly<{
  checkpointId: string;
  sha256: string;
  objectKey: string;
  uploadedAt: string;
}>;

export type PrivilegedAuditCheckpointFileStorage = Readonly<{
  readLatest: () => Promise<string | null>;
  writeLatestAtomically: (contents: string) => Promise<void>;
}>;

export type LocalPrivilegedAuditCheckpointFileStorage = PrivilegedAuditCheckpointFileStorage &
  Readonly<{ filePath: string; receiptFilePath: string }>;

export type PrivilegedAuditCheckpointSigner = Pick<
  PrivilegedAuditRetentionPorts,
  'sign' | 'verify'
>;

const KEY_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const SIGNATURE = /^[A-Za-z0-9_+/=-]{16,2048}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const RECEIPT_KEYS = 'checkpointId,objectKey,sha256,uploadedAt';
const SHARED_DIRECTORY_MODE = 0o2750;
const SHARED_FILE_MODE = 0o640;
const MAX_CHECKPOINT_BYTES = 16_384;
const MAX_RECEIPT_BYTES = 4_096;
const RECEIPT_WAIT_TIMEOUT_MS = 2 * 60_000;
const RECEIPT_POLL_INTERVAL_MS = 100;

function fail(code = 'PRIVILEGED_AUDIT_CHECKPOINT_FILE_INVALID'): never {
  throw new Error(code);
}

export function parseSignedPrivilegedAuditCheckpoint(
  contents: string
): SignedPrivilegedAuditCheckpoint {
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
  const parsed = parseSignedPrivilegedAuditCheckpoint(JSON.stringify(value));
  if (parsed.checkpoint.auditSequence !== value.checkpoint.auditSequence) fail();
}

export class FilePrivilegedAuditCheckpointAdapter {
  constructor(private readonly storage: PrivilegedAuditCheckpointFileStorage) {}

  async readLatestCheckpoint(): Promise<SignedPrivilegedAuditCheckpoint | null> {
    const contents = await this.storage.readLatest();
    return contents === null ? null : parseSignedPrivilegedAuditCheckpoint(contents);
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

function safeRemoteRoot(value: string): string {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127}):(.+)$/u.exec(value.trim());
  const remotePath = match?.[2]?.replace(/\/+$/u, '');
  if (
    !match ||
    !remotePath ||
    remotePath.startsWith('/') ||
    remotePath.includes('\\') ||
    Array.from(remotePath).some((character) => {
      const codePoint = character.codePointAt(0)!;
      return codePoint < 0x20 || codePoint === 0x7f;
    }) ||
    ['*', '?', '[', ']'].some((character) => remotePath.includes(character)) ||
    remotePath.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_INVALID');
  }
  return `${match[1]}:${remotePath}`;
}

export function privilegedAuditCheckpointObjectKey(remoteRoot: string): string {
  return `${safeRemoteRoot(remoteRoot)}/privileged-audit-checkpoints/latest.json`;
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function effectiveUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_OWNER_UNAVAILABLE');
  return uid;
}

function effectiveGroups(): Set<number> {
  const groups = new Set(process.getgroups?.() ?? []);
  const primary = process.getgid?.();
  if (primary !== undefined) groups.add(primary);
  return groups;
}

function assertAbsolutePath(value: string, code: string): string {
  if (!isAbsolute(value) || normalize(value) !== value || value === '/') {
    throw new Error(code);
  }
  return resolve(value);
}

async function assertSharedDirectory(
  directory: string,
  ownerUid?: number
): Promise<Awaited<ReturnType<typeof lstat>>> {
  const absolute = assertAbsolutePath(directory, 'PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID');
  const details = await lstat(absolute);
  if (
    !details.isDirectory() ||
    details.isSymbolicLink() ||
    (ownerUid !== undefined && details.uid !== ownerUid) ||
    (details.mode & 0o7777) !== SHARED_DIRECTORY_MODE ||
    !effectiveGroups().has(details.gid)
  ) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_UNSAFE');
  }
  return details;
}

async function readCheckpointFile(
  path: string,
  directory: string,
  maximumBytes: number,
  expectedOwnerUid?: number
): Promise<{ contents: string; ownerUid: number; groupGid: number } | null> {
  const directoryDetails = await assertSharedDirectory(directory, expectedOwnerUid);
  try {
    const details = await lstat(path);
    if (
      !details.isFile() ||
      details.isSymbolicLink() ||
      details.nlink !== 1 ||
      details.gid !== directoryDetails.gid ||
      (expectedOwnerUid !== undefined && details.uid !== expectedOwnerUid) ||
      (details.mode & 0o7777) !== SHARED_FILE_MODE
    ) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_UNSAFE');
    }
    if (details.size > maximumBytes) throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_OVERSIZE');
    const bytes = await readFile(path);
    const contents = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { contents, ownerUid: details.uid, groupGid: details.gid };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    if (error instanceof TypeError) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_INVALID', { cause: error });
    }
    throw error;
  }
}

async function writeSharedFileAtomically(
  path: string,
  directory: string,
  contents: string,
  maximumBytes: number
): Promise<void> {
  const uid = effectiveUid();
  const absoluteDirectory = assertAbsolutePath(
    directory,
    'PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID'
  );
  if (dirname(path) !== absoluteDirectory) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_PATH_INVALID');
  }
  const directoryDetails = await assertSharedDirectory(absoluteDirectory, uid);
  const bytes = Buffer.from(contents, 'utf8');
  if (bytes.byteLength > maximumBytes) throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_OVERSIZE');
  const temporary = join(absoluteDirectory, `.checkpoint-${process.pid}-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.chmod(SHARED_FILE_MODE);
    await handle.sync();
    const details = await handle.stat();
    if (
      details.uid !== uid ||
      details.gid !== directoryDetails.gid ||
      (details.mode & 0o7777) !== SHARED_FILE_MODE ||
      details.nlink !== 1
    ) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_UNSAFE');
    }
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    const directoryHandle = await open(absoluteDirectory, constants.O_RDONLY);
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

function parseReceipt(contents: string): PrivilegedAuditCheckpointUploadReceipt {
  try {
    const value: unknown = JSON.parse(contents);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).sort().join(',') !== RECEIPT_KEYS ||
      typeof record.checkpointId !== 'string' ||
      !UUID.test(record.checkpointId) ||
      typeof record.sha256 !== 'string' ||
      !DIGEST.test(record.sha256) ||
      typeof record.objectKey !== 'string' ||
      record.objectKey.length > 512 ||
      Array.from(record.objectKey).some((character) => {
        const codePoint = character.codePointAt(0)!;
        return codePoint < 0x20 || codePoint === 0x7f;
      }) ||
      typeof record.uploadedAt !== 'string' ||
      !Number.isFinite(Date.parse(record.uploadedAt)) ||
      new Date(record.uploadedAt).toISOString() !== record.uploadedAt
    ) {
      return fail('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_INVALID');
    }
    return record as unknown as PrivilegedAuditCheckpointUploadReceipt;
  } catch {
    return fail('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_INVALID');
  }
}

function sha256(contents: string): string {
  return createHash('sha256').update(Buffer.from(contents, 'utf8')).digest('hex');
}

export function createLocalPrivilegedAuditCheckpointStorage(input: {
  spoolDirectory: string;
  receiptDirectory: string;
  remoteRoot: string;
  receiptWaitTimeoutMs?: number;
  receiptPollIntervalMs?: number;
}): LocalPrivilegedAuditCheckpointFileStorage {
  const spoolDirectory = assertAbsolutePath(
    input.spoolDirectory,
    'PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID'
  );
  const receiptDirectory = assertAbsolutePath(
    input.receiptDirectory,
    'PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID'
  );
  if (spoolDirectory === receiptDirectory) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID');
  }
  const expectedObjectKey = privilegedAuditCheckpointObjectKey(input.remoteRoot);
  const waitTimeoutMs = input.receiptWaitTimeoutMs ?? RECEIPT_WAIT_TIMEOUT_MS;
  const pollIntervalMs = input.receiptPollIntervalMs ?? RECEIPT_POLL_INTERVAL_MS;
  if (
    !Number.isSafeInteger(waitTimeoutMs) ||
    waitTimeoutMs < 1 ||
    waitTimeoutMs > 8 * 60_000 ||
    !Number.isSafeInteger(pollIntervalMs) ||
    pollIntervalMs < 1 ||
    pollIntervalMs > 10_000
  ) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_CONFIG_INVALID');
  }
  const filePath = join(spoolDirectory, 'latest.json');
  const receiptFilePath = join(receiptDirectory, 'latest.json');

  const readLatest = async (): Promise<string | null> => {
    const local = await readCheckpointFile(
      filePath,
      spoolDirectory,
      MAX_CHECKPOINT_BYTES,
      effectiveUid()
    );
    const receiptFile = await readCheckpointFile(
      receiptFilePath,
      receiptDirectory,
      MAX_RECEIPT_BYTES
    );
    if (!local && !receiptFile) return null;
    if (!local || !receiptFile) {
      if (!local) throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISMATCH');
      return null;
    }
    const signed = parseSignedPrivilegedAuditCheckpoint(local.contents);
    const receipt = parseReceipt(receiptFile.contents);
    if (receipt.checkpointId !== signed.checkpoint.checkpointId) return null;
    if (
      receipt.sha256 !== sha256(local.contents) ||
      receipt.objectKey !== expectedObjectKey
    ) {
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISMATCH');
    }
    return local.contents;
  };

  return {
    filePath,
    receiptFilePath,
    readLatest,
    writeLatestAtomically: async (contents) => {
      parseSignedPrivilegedAuditCheckpoint(contents);
      await writeSharedFileAtomically(filePath, spoolDirectory, contents, MAX_CHECKPOINT_BYTES);
      const startedAt = Date.now();
      while (Date.now() - startedAt < waitTimeoutMs) {
        if ((await readLatest()) === contents) return;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, pollIntervalMs));
      }
      throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISSING');
    }
  };
}

/** Provision the spool and receipt directories with tmpfiles before starting retention. */
export const PRIVILEGED_AUDIT_CHECKPOINT_SHARED_DIRECTORY_MODE = SHARED_DIRECTORY_MODE;
export const PRIVILEGED_AUDIT_CHECKPOINT_SHARED_FILE_MODE = SHARED_FILE_MODE;

/** Read and validate the signed spool file from the separate uploader identity. */
export async function readPrivilegedAuditCheckpointSpool(
  filePath: string
): Promise<string | null> {
  const absolutePath = assertAbsolutePath(filePath, 'PRIVILEGED_AUDIT_CHECKPOINT_FILE_PATH_INVALID');
  const directory = dirname(absolutePath);
  const contents = await readCheckpointFile(absolutePath, directory, MAX_CHECKPOINT_BYTES);
  if (!contents) return null;
  const text = contents.contents;
  if (!Buffer.from(text, 'utf8').equals(await readFile(absolutePath))) {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_FILE_INVALID');
  }
  parseSignedPrivilegedAuditCheckpoint(text);
  return text;
}

/** Read the last receipt so the isolated uploader can verify the object it is replacing. */
export async function readPrivilegedAuditCheckpointReceipt(
  receiptDirectory: string
): Promise<PrivilegedAuditCheckpointUploadReceipt | null> {
  const directory = assertAbsolutePath(
    receiptDirectory,
    'PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID'
  );
  const contents = await readCheckpointFile(
    join(directory, 'latest.json'),
    directory,
    MAX_RECEIPT_BYTES
  );
  return contents ? parseReceipt(contents.contents) : null;
}

/** Atomically create the receipt as the uploader identity in the receipt-only writable directory. */
export async function writePrivilegedAuditCheckpointReceipt(
  receiptDirectory: string,
  receipt: PrivilegedAuditCheckpointUploadReceipt
): Promise<void> {
  const directory = assertAbsolutePath(
    receiptDirectory,
    'PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID'
  );
  const path = join(directory, 'latest.json');
  const contents = `${JSON.stringify(receipt)}\n`;
  parseReceipt(contents);
  await writeSharedFileAtomically(path, directory, contents, MAX_RECEIPT_BYTES);
}
