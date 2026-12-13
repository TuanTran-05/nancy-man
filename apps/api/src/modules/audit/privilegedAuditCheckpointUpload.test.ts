import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createRclonePrivilegedAuditCheckpointUploader } from './privilegedAuditCheckpointUpload.js';

const checkpoint = {
  version: 1,
  checkpointId: 'f16f9426-010c-5e06-8459-9fd18c4a442d',
  chain: 'ops_privileged_audit' as const,
  auditSequence: '42',
  eventId: 'f16f9426-010c-4e06-a459-9fd18c4a442d',
  occurredAt: '2026-06-12T00:00:00.000Z',
  entryHash: 'a'.repeat(64)
};

describe('isolated U6 checkpoint uploader', () => {
  it('uploads, reads back, hashes, and receipts the spool without inheriting signer credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'om37r-b2-upload-'));
    const spoolDirectory = join(directory, 'spool');
    const receiptDirectory = join(directory, 'receipt');
    const remoteFile = join(directory, 'fake-b2', 'latest.json');
    const invocations = join(directory, 'rclone-invocations.jsonl');
    const configPath = join(directory, 'rclone.conf');
    const executable = join(directory, 'rclone-fake');
    const signerSecretDirectory = join(directory, 'signer-credentials');
    const spoolFilePath = join(spoolDirectory, 'latest.json');
    await Promise.all([
      mkdir(spoolDirectory, { mode: 0o2750 }),
      mkdir(receiptDirectory, { mode: 0o2750 }),
      mkdir(signerSecretDirectory, { mode: 0o700 })
    ]);
    await Promise.all([chmod(spoolDirectory, 0o2750), chmod(receiptDirectory, 0o2750)]);
    await writeFile(join(signerSecretDirectory, 'ops-u6-checkpoint-signing-key'), 'synthetic-key', {
      mode: 0o600
    });
    await writeFile(configPath, '[offsite]\ntype = b2\n', { mode: 0o600 });
    const signed = {
      checkpoint,
      keyId: 'test-ed25519-v1',
      signature: 'c2lnbmF0dXJlLXNpZ25hdHVyZQ=='
    };
    const contents = `${JSON.stringify(signed)}\n`;
    await writeFile(spoolFilePath, contents, { mode: 0o640 });
    await chmod(spoolFilePath, 0o640);
    const program = [
      '#!/usr/bin/env node',
      'import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";',
      'import { dirname } from "node:path";',
      'const [command, ...args] = process.argv.slice(2);',
      'appendFileSync(__INVOCATIONS__, JSON.stringify({ args: [command, ...args], config: process.env.RCLONE_CONFIG, environmentKeys: Object.keys(process.env).sort(), signerDirectory: process.env.OPS_SECRET_DIRECTORY ?? null, signerCredentialDirectory: process.env.CREDENTIALS_DIRECTORY ?? null, signerKey: process.env.OPS_U6_CHECKPOINT_KEY_REFERENCE ?? null, databaseUrl: process.env.DATABASE_URL ?? null }) + "\\n");',
      'const remoteFile = __REMOTE_FILE__;',
      'if (command === "lsjson") { if (!existsSync(remoteFile)) { process.stdout.write(JSON.stringify({ Name: "latest.json", Path: "latest.json", Size: -1, IsDir: true }) + "\\n"); process.exit(0); } process.stdout.write(JSON.stringify({ Name: "latest.json", Path: "latest.json", Size: statSync(remoteFile).size, IsDir: false, ID: "fake-version" }) + "\\n"); process.exit(0); }',
      'if (command === "cat") { if (!existsSync(remoteFile)) process.exit(3); process.stdout.write(readFileSync(remoteFile)); process.exit(0); }',
      'if (command === "copyto") { if (!args[0] || !args[1]) process.exit(64); mkdirSync(dirname(remoteFile), { recursive: true }); copyFileSync(args[0], remoteFile); process.exit(0); }',
      'process.exit(64);'
    ]
      .join('\n')
      .replace('__INVOCATIONS__', JSON.stringify(invocations))
      .replace('__REMOTE_FILE__', JSON.stringify(remoteFile));
    await writeFile(executable, program, { mode: 0o700 });
    await chmod(executable, 0o700);
    const previous = {
      secretDirectory: process.env.OPS_SECRET_DIRECTORY,
      signerKey: process.env.OPS_U6_CHECKPOINT_KEY_REFERENCE,
      databaseUrl: process.env.DATABASE_URL
    };
    process.env.OPS_SECRET_DIRECTORY = signerSecretDirectory;
    process.env.OPS_U6_CHECKPOINT_KEY_REFERENCE = 'synthetic-signing-key';
    process.env.DATABASE_URL = 'postgres://synthetic.invalid/never-used';
    try {
      const uploader = createRclonePrivilegedAuditCheckpointUploader({
        spoolFilePath,
        receiptDirectory,
        remoteRoot: 'offsite:edutrack/backups',
        rcloneConfigPath: configPath,
        rclonePath: executable,
        timeoutMs: 5_000,
        now: () => new Date('2026-12-12T01:02:03.000Z')
      });

      await expect(uploader.uploadLatestCheckpoint()).resolves.toMatchObject({
        status: 'uploaded',
        checkpointId: checkpoint.checkpointId
      });

      const receipt = JSON.parse(await readFile(join(receiptDirectory, 'latest.json'), 'utf8'));
      expect(receipt).toEqual({
        checkpointId: checkpoint.checkpointId,
        sha256: createHash('sha256').update(contents).digest('hex'),
        objectKey: 'offsite:edutrack/backups/privileged-audit-checkpoints/latest.json',
        uploadedAt: '2026-12-12T01:02:03.000Z'
      });
      await expect(readFile(remoteFile, 'utf8')).resolves.toBe(contents);
      const calls = (await readFile(invocations, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.config === configPath)).toBe(true);
      expect(
        calls.every(
          (call) => (call.environmentKeys as string[]).join(',') === 'HOME,PATH,RCLONE_CONFIG'
        )
      ).toBe(true);
      expect(calls.every((call) => call.signerDirectory === null)).toBe(true);
      expect(calls.every((call) => call.signerCredentialDirectory === null)).toBe(true);
      expect(calls.every((call) => call.signerKey === null)).toBe(true);
      expect(calls.every((call) => call.databaseUrl === null)).toBe(true);

      await expect(uploader.uploadLatestCheckpoint()).resolves.toMatchObject({
        status: 'already_uploaded',
        checkpointId: checkpoint.checkpointId
      });

      const nextCheckpoint = {
        ...checkpoint,
        checkpointId: 'a16f9426-010c-5e06-8459-9fd18c4a442d',
        auditSequence: '43',
        eventId: 'a16f9426-010c-4e06-a459-9fd18c4a442d',
        entryHash: 'b'.repeat(64)
      };
      const nextContents = `${JSON.stringify({ ...signed, checkpoint: nextCheckpoint })}\n`;
      await writeFile(spoolFilePath, nextContents, { mode: 0o640 });
      await chmod(spoolFilePath, 0o640);
      await expect(uploader.uploadLatestCheckpoint()).resolves.toMatchObject({
        status: 'uploaded',
        checkpointId: nextCheckpoint.checkpointId
      });
      await expect(readFile(remoteFile, 'utf8')).resolves.toBe(nextContents);

      const unreceiptedContents = `${JSON.stringify({
        ...signed,
        checkpoint: { ...nextCheckpoint, auditSequence: '44', entryHash: 'c'.repeat(64) }
      })}\n`;
      await writeFile(remoteFile, unreceiptedContents, { mode: 0o600 });
      await expect(uploader.uploadLatestCheckpoint()).rejects.toThrow(
        'PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH'
      );
      await expect(readFile(remoteFile, 'utf8')).resolves.toBe(unreceiptedContents);
    } finally {
      if (previous.secretDirectory === undefined) delete process.env.OPS_SECRET_DIRECTORY;
      else process.env.OPS_SECRET_DIRECTORY = previous.secretDirectory;
      if (previous.signerKey === undefined) delete process.env.OPS_U6_CHECKPOINT_KEY_REFERENCE;
      else process.env.OPS_U6_CHECKPOINT_KEY_REFERENCE = previous.signerKey;
      if (previous.databaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous.databaseUrl;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
