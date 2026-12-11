import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildBackupSetManifest, runBackupSetManifest } from './backup-set-manifest.mjs';

const directories: string[] = [];
const SECRET = 'SUPER-SECRET-VALUE-do-not-leak';

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function fixture(options: { sqliteOffsetSeconds?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ops-backup-set-'));
  directories.push(root);
  const current = join(root, 'current');
  mkdirSync(current);
  writeFileSync(
    join(current, '.release-source.json'),
    JSON.stringify({
      gitSha: 'a'.repeat(40),
      treeSha: 'b'.repeat(40),
      manifestDigest: 'c'.repeat(64)
    })
  );
  // A secret-bearing file next to the artifacts must never be opened.
  writeFileSync(join(root, '.env'), `OPS_SECRET=${SECRET}\n`);
  const pg = join(root, 'pg.dump');
  const sqlite = join(root, 'ops.sqlite.bak');
  writeFileSync(pg, 'pg-dump-bytes');
  writeFileSync(sqlite, 'sqlite-bytes');
  const base = new Date('2026-12-09T10:00:00Z');
  utimesSync(pg, base, base);
  const sqliteTime = new Date(base.getTime() + (options.sqliteOffsetSeconds ?? 30) * 1000);
  utimesSync(sqlite, sqliteTime, sqliteTime);
  const objectStore = join(root, 'object-store');
  mkdirSync(join(objectStore, 'sub'), { recursive: true });
  writeFileSync(join(objectStore, 'b.map'), 'b');
  writeFileSync(join(objectStore, 'a.map'), 'a');
  writeFileSync(join(objectStore, 'sub', 'c.map'), 'c');
  return { root, current, pg, sqlite, objectStore };
}

function input(f: ReturnType<typeof fixture>, overrides: Record<string, unknown> = {}) {
  return {
    currentDir: f.current,
    pgArtifact: f.pg,
    sqliteArtifact: f.sqlite,
    objectStoreDir: f.objectStore,
    ledger: [
      { migration_id: '0002_b', checksum: 'bb' },
      { migration_id: '0001_a', checksum: 'aa' },
      { migration_id: '0010_c', checksum: 'cc' }
    ],
    keys: ['OPS_TOTP_KEY', 'OPS_ZALO_TOKEN'],
    now: () => new Date('2026-12-09T10:05:00Z'),
    setId: 'set-1',
    ...overrides
  };
}

describe('backup-set-manifest', () => {
  it('builds the manifest with hashes, release id and object store digest', async () => {
    const f = fixture();
    const manifest = await buildBackupSetManifest(input(f));
    expect(manifest).toEqual({
      setId: 'set-1',
      createdAt: '2026-12-09T10:05:00.000Z',
      releaseId: 'a'.repeat(40),
      pg: {
        artifact: f.pg,
        sha256: sha('pg-dump-bytes'),
        ledger: [
          { migration_id: '0001_a', checksum: 'aa' },
          { migration_id: '0002_b', checksum: 'bb' },
          { migration_id: '0010_c', checksum: 'cc' }
        ]
      },
      sqlite: { artifact: f.sqlite, sha256: sha('sqlite-bytes') },
      objectStore: { count: 3, sha256OfSortedList: sha('a.map\nb.map\nsub/c.map\n') },
      keys: ['OPS_TOTP_KEY', 'OPS_ZALO_TOKEN']
    });
  });

  it('set rejects artifacts more than 5 minutes apart', async () => {
    const f = fixture({ sqliteOffsetSeconds: 301 });
    await expect(buildBackupSetManifest(input(f))).rejects.toThrow(
      'OPS_BACKUP_SET_ARTIFACTS_TOO_FAR_APART'
    );
    const ok = fixture({ sqliteOffsetSeconds: 300 });
    await expect(buildBackupSetManifest(input(ok))).resolves.toBeDefined();
  });

  it('never reads secret values', async () => {
    const f = fixture();
    process.env.OPS_TOTP_KEY = SECRET;
    try {
      const manifest = await buildBackupSetManifest(input(f));
      expect(JSON.stringify(manifest)).not.toContain(SECRET);
    } finally {
      delete process.env.OPS_TOTP_KEY;
    }
    // Keys are reference names only: anything shaped like NAME=value or a path is refused.
    for (const bad of [
      `OPS_TOTP_KEY=${SECRET}`,
      '/srv/edutrack-ops/shared/.env',
      'has space',
      ''
    ]) {
      await expect(buildBackupSetManifest(input(f, { keys: [bad] }))).rejects.toThrow(
        'OPS_BACKUP_SET_KEY_NAME_INVALID'
      );
    }
    // The script source has no route to env values or env files.
    const source = readFileSync(new URL('./backup-set-manifest.mjs', import.meta.url), 'utf8');
    expect(source).not.toMatch(/process\.env|\.env\b|dotenv|readdir\(.*shared/u);
  });

  it('ledger sorted and complete', async () => {
    const f = fixture();
    const manifest = await buildBackupSetManifest(input(f));
    const ids = manifest.pg.ledger.map((row: { migration_id: string }) => row.migration_id);
    expect(ids).toEqual([...ids].sort());
    for (const ledger of [
      [],
      [{ migration_id: '0001_a' }],
      [{ migration_id: '0001_a', checksum: '' }],
      [
        { migration_id: '0001_a', checksum: 'aa' },
        { migration_id: '0001_a', checksum: 'aa' }
      ],
      'not-an-array'
    ]) {
      await expect(buildBackupSetManifest(input(f, { ledger }))).rejects.toThrow(
        'OPS_BACKUP_SET_LEDGER_INVALID'
      );
    }
  });

  it('CLI writes the manifest from a ledger file and refuses to overwrite', async () => {
    const f = fixture();
    const ledgerPath = join(f.root, 'ledger.json');
    writeFileSync(ledgerPath, JSON.stringify([{ migration_id: '0001_a', checksum: 'aa' }]));
    const out = join(f.root, 'P0-backup-set.json');
    const argv = [
      '--current',
      f.current,
      '--pg',
      f.pg,
      '--sqlite',
      f.sqlite,
      '--object-store',
      f.objectStore,
      '--ledger-json',
      ledgerPath,
      '--key',
      'OPS_TOTP_KEY',
      '--out',
      out
    ];
    await runBackupSetManifest(argv, { now: () => new Date('2026-12-09T10:05:00Z') });
    const written = JSON.parse(readFileSync(out, 'utf8'));
    expect(written.pg.ledger).toEqual([{ migration_id: '0001_a', checksum: 'aa' }]);
    expect(written.keys).toEqual(['OPS_TOTP_KEY']);
    await expect(runBackupSetManifest(argv)).rejects.toThrow('OPS_BACKUP_SET_OUTPUT_EXISTS');
  });

  it('writes a read-only success marker with verified artifact hashes and mtimes', async () => {
    const f = fixture();
    chmodSync(f.root, 0o2710);
    const ledgerPath = join(f.root, 'ledger.json');
    writeFileSync(ledgerPath, JSON.stringify([{ migration_id: '0001_a', checksum: 'aa' }]));
    const out = join(f.root, 'P0-backup-set.json');
    const marker = join(f.root, 'last-success');
    const argv = [
      '--current',
      f.current,
      '--pg',
      f.pg,
      '--sqlite',
      f.sqlite,
      '--object-store',
      f.objectStore,
      '--ledger-json',
      ledgerPath,
      '--out',
      out,
      '--set-id',
      'set-1',
      '--success-marker',
      marker,
      '--verified'
    ];

    await runBackupSetManifest(argv, { now: () => new Date('2026-12-09T10:05:00Z') });

    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({
      version: 1,
      setId: 'set-1',
      completedAt: '2026-12-09T10:05:00.000Z',
      completedMtimeMs: Date.parse('2026-12-09T10:05:00.000Z'),
      ownerUid: process.getuid?.() ?? 0,
      verified: true,
      pg: { sha256: sha('pg-dump-bytes'), mtimeMs: statSync(f.pg).mtimeMs },
      sqlite: { sha256: sha('sqlite-bytes'), mtimeMs: statSync(f.sqlite).mtimeMs }
    });
    expect(statSync(marker).mode & 0o777).toBe(0o440);
    expect(statSync(marker).uid).toBe(process.getuid?.() ?? 0);
    expect(statSync(marker).gid).toBe(statSync(f.root).gid);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it('refuses to create the retention marker without the private setgid reader directory', async () => {
    const f = fixture();
    const ledgerPath = join(f.root, 'ledger.json');
    writeFileSync(ledgerPath, JSON.stringify([{ migration_id: '0001_a', checksum: 'aa' }]));
    const out = join(f.root, 'P0-backup-set.json');
    const argv = [
      '--current',
      f.current,
      '--pg',
      f.pg,
      '--sqlite',
      f.sqlite,
      '--object-store',
      f.objectStore,
      '--ledger-json',
      ledgerPath,
      '--out',
      out,
      '--success-marker',
      join(f.root, 'last-success'),
      '--verified'
    ];

    await expect(
      runBackupSetManifest(argv, { now: () => new Date('2026-12-09T10:05:00Z') })
    ).rejects.toThrow('OPS_BACKUP_SET_MARKER_DIRECTORY_UNSAFE');
  });
});
