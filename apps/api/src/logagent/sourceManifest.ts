import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';

import { z } from 'zod';

import type { LogRedactionPolicy } from './redact.js';

/**
 * One log source the host writer may read. Paths and units come only from the root-owned manifest,
 * never from a client or from the receiver.
 */
export type SourceSpec = {
  id: string;
  mode: 'redacted' | 'auth_counts';
  /** Receiver-side policy for this source (OM-21b reads the same manifest); defaults to `standard`. */
  redaction?: LogRedactionPolicy;
} & (
  | { kind: 'file'; path: string; rotationDir: string; rotationPrefix: string; ownerUid: number }
  | { kind: 'journal'; units: readonly string[]; includeKernel: boolean }
);

const sourceId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u);
const absolutePath = z
  .string()
  .max(1024)
  .refine(
    (value) =>
      isAbsolute(value) &&
      !value.includes('\0') &&
      normalize(value) === value &&
      !value.split('/').includes('..'),
    'absolute normalised path required'
  );
const unitName = z
  .string()
  .regex(/^[A-Za-z0-9:_.@-]{1,200}\.(service|socket|timer|mount|target)$/u);

const common = {
  id: sourceId,
  mode: z.enum(['redacted', 'auth_counts']),
  redaction: z.enum(['standard', 'strict']).optional()
};

const sourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...common,
      kind: z.literal('file'),
      path: absolutePath,
      rotationDir: absolutePath,
      rotationPrefix: z
        .string()
        .min(1)
        .max(255)
        .regex(/^[^/\0]+$/u),
      ownerUid: z.number().int().min(0)
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal('journal'),
      units: z.array(unitName).max(64),
      includeKernel: z.boolean()
    })
    .strict()
]);

const manifestSchema = z.object({ sources: z.array(sourceSchema).min(1).max(64) }).strict();

export type ManifestFileStat = { uid: number; mode: number; isFile: boolean };

export class SourceManifestError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'SourceManifestError';
  }
}

/**
 * Loads the manifest only when the file is a regular file owned by root and not writable by group or
 * others; anything else (or any schema/duplicate problem) throws so the writer never runs with a
 * source list somebody else could have edited.
 */
export function loadSourceManifest(
  path: string,
  io: {
    stat?: (path: string) => ManifestFileStat;
    read?: (path: string) => string;
  } = {}
): readonly SourceSpec[] {
  const stat =
    io.stat ??
    ((target: string): ManifestFileStat => {
      const value = statSync(target);
      return { uid: value.uid, mode: value.mode, isFile: value.isFile() };
    });
  const read = io.read ?? ((target: string) => readFileSync(target, 'utf8'));
  const info = stat(path);
  if (!info.isFile) throw new SourceManifestError('SOURCE_MANIFEST_NOT_A_FILE');
  if (info.uid !== 0) throw new SourceManifestError('SOURCE_MANIFEST_NOT_ROOT_OWNED');
  if ((info.mode & 0o022) !== 0) throw new SourceManifestError('SOURCE_MANIFEST_WRITABLE');
  let parsed: unknown;
  try {
    parsed = JSON.parse(read(path));
  } catch {
    throw new SourceManifestError('SOURCE_MANIFEST_INVALID');
  }
  const result = manifestSchema.safeParse(parsed);
  if (!result.success) throw new SourceManifestError('SOURCE_MANIFEST_INVALID');
  const ids = new Set<string>();
  for (const source of result.data.sources) {
    if (ids.has(source.id)) throw new SourceManifestError('SOURCE_MANIFEST_DUPLICATE_ID');
    ids.add(source.id);
  }
  return result.data.sources as readonly SourceSpec[];
}
