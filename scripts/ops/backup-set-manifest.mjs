import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// Builds the OM-02 Step 7 backup-set manifest (ops-merge P0-backup-set.json).
// It only hashes the artifacts it is pointed at and lists the object store; it never opens
// credential files or environment values, and it never connects to a database: the migration
// ledger is supplied by the operator as JSON from a read-only SELECT right after the dump.

const MAX_ARTIFACT_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_CURRENT_DIR = '/srv/edutrack-ops/current';
const KEY_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;

function fail(code) {
  throw new Error(code);
}

const compareBytes = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function sha256OfFile(path) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolveHash(hash.digest('hex')));
  });
}

async function describeArtifact(path) {
  if (typeof path !== 'string' || path === '') fail('OPS_BACKUP_SET_ARTIFACT_INVALID');
  const info = await stat(path).catch(() => fail('OPS_BACKUP_SET_ARTIFACT_INVALID'));
  if (!info.isFile()) fail('OPS_BACKUP_SET_ARTIFACT_INVALID');
  return { artifact: path, sha256: await sha256OfFile(path), mtimeMs: info.mtimeMs };
}

async function readReleaseId(currentDir) {
  // Public release metadata written by prepare-release; contains no secrets.
  const source = JSON.parse(await readFile(join(currentDir, '.release-source.json'), 'utf8'));
  if (typeof source?.gitSha !== 'string' || !/^[0-9a-f]{40}$/u.test(source.gitSha))
    fail('OPS_BACKUP_SET_RELEASE_INVALID');
  return source.gitSha;
}

function normalizeLedger(ledger) {
  if (!Array.isArray(ledger) || ledger.length === 0) fail('OPS_BACKUP_SET_LEDGER_INVALID');
  const seen = new Set();
  const rows = ledger.map((row) => {
    if (
      !row ||
      typeof row.migration_id !== 'string' ||
      row.migration_id === '' ||
      typeof row.checksum !== 'string' ||
      row.checksum === '' ||
      seen.has(row.migration_id)
    )
      fail('OPS_BACKUP_SET_LEDGER_INVALID');
    seen.add(row.migration_id);
    return { migration_id: row.migration_id, checksum: row.checksum };
  });
  return rows.sort((a, b) => compareBytes(a.migration_id, b.migration_id));
}

function normalizeKeys(keys) {
  if (!Array.isArray(keys)) fail('OPS_BACKUP_SET_KEY_NAME_INVALID');
  for (const key of keys) {
    if (typeof key !== 'string' || !KEY_NAME_PATTERN.test(key))
      fail('OPS_BACKUP_SET_KEY_NAME_INVALID');
  }
  return [...new Set(keys)].sort(compareBytes);
}

async function listObjectStore(root) {
  const files = [];
  async function walk(directory, prefix) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(directory, entry.name), relative);
      else if (entry.isFile()) files.push(relative);
      // Symlinks and special files are not part of the object-store count.
    }
  }
  const info = await lstat(root).catch(() => fail('OPS_BACKUP_SET_OBJECT_STORE_INVALID'));
  if (!info.isDirectory()) fail('OPS_BACKUP_SET_OBJECT_STORE_INVALID');
  await walk(root, '');
  files.sort(compareBytes);
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file}\n`);
  return { count: files.length, sha256OfSortedList: hash.digest('hex') };
}

export async function buildBackupSetManifest(options) {
  const {
    currentDir = DEFAULT_CURRENT_DIR,
    pgArtifact,
    sqliteArtifact,
    objectStoreDir,
    ledger,
    keys = [],
    now = () => new Date(),
    setId = randomUUID()
  } = options;
  const normalizedLedger = normalizeLedger(ledger);
  const normalizedKeys = normalizeKeys(keys);
  const pg = await describeArtifact(pgArtifact);
  const sqlite = await describeArtifact(sqliteArtifact);
  if (Math.abs(pg.mtimeMs - sqlite.mtimeMs) > MAX_ARTIFACT_SKEW_MS)
    fail('OPS_BACKUP_SET_ARTIFACTS_TOO_FAR_APART');
  return {
    setId,
    createdAt: now().toISOString(),
    releaseId: await readReleaseId(currentDir),
    pg: { artifact: pg.artifact, sha256: pg.sha256, ledger: normalizedLedger },
    sqlite: { artifact: sqlite.artifact, sha256: sqlite.sha256 },
    objectStore: await listObjectStore(objectStoreDir),
    keys: normalizedKeys
  };
}

function parseArgs(argv) {
  const values = { key: [] };
  const flags = new Set([
    'current',
    'pg',
    'sqlite',
    'object-store',
    'ledger-json',
    'out',
    'set-id'
  ]);
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]?.replace(/^--/u, '');
    const value = argv[index + 1];
    if (!argv[index]?.startsWith('--') || value === undefined) fail('OPS_BACKUP_SET_USAGE');
    if (name === 'key') values.key.push(value);
    else if (flags.has(name)) values[name] = value;
    else fail('OPS_BACKUP_SET_USAGE');
  }
  for (const required of ['pg', 'sqlite', 'object-store', 'ledger-json'])
    if (!values[required]) fail('OPS_BACKUP_SET_USAGE');
  return values;
}

export async function runBackupSetManifest(argv, overrides = {}) {
  const args = parseArgs(argv);
  const ledger = JSON.parse(await readFile(args['ledger-json'], 'utf8'));
  const manifest = await buildBackupSetManifest({
    currentDir: args.current ?? DEFAULT_CURRENT_DIR,
    pgArtifact: args.pg,
    sqliteArtifact: args.sqlite,
    objectStoreDir: args['object-store'],
    ledger,
    keys: args.key,
    ...(args['set-id'] ? { setId: args['set-id'] } : {}),
    ...overrides
  });
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  if (!args.out) {
    process.stdout.write(text);
    return manifest;
  }
  await writeFile(resolve(args.out), text, { flag: 'wx', mode: 0o640 }).catch((error) => {
    if (error?.code === 'EEXIST') fail('OPS_BACKUP_SET_OUTPUT_EXISTS');
    throw error;
  });
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBackupSetManifest(process.argv.slice(2)).catch((error) => {
    const code =
      error instanceof Error && /^OPS_BACKUP_SET_[A-Z_]+$/u.test(error.message)
        ? error.message
        : 'OPS_BACKUP_SET_INTERNAL_ERROR';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  });
}
