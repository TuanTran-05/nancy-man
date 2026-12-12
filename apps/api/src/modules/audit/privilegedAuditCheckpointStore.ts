import { constants } from 'node:fs';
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
): PrivilegedAuditCheckpointFileStorage {
  if (!isAbsolute(directory) || normalize(directory) !== directory || directory === '/') {
    throw new Error('PRIVILEGED_AUDIT_CHECKPOINT_DIRECTORY_INVALID');
  }
  const root = resolve(directory);
  const path = join(root, 'latest.json');
  return {
    readLatest: () => readLocalCheckpoint(path),
    writeLatestAtomically: (contents) => writeLocalCheckpoint(path, dirname(path), contents)
  };
}
