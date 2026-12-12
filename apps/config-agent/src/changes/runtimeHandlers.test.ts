import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createEnvelopeKey } from '../crypto/encryptedEnvelope.js';
import { createFingerprintKey, fingerprintSource } from '../inventory/fingerprint.js';
import { DraftStore } from './draftStore.js';
import { SnapshotStore } from './snapshotStore.js';
import { createRuntimeMutationHandlers, serializeBuildEnvironment } from './runtimeHandlers.js';

const stagingKey = createEnvelopeKey({
  purpose: 'staging',
  keyId: 'staging-v1',
  keyVersion: 'v1',
  bytes: Buffer.alloc(32, 0x31)
});
const snapshotKey = createEnvelopeKey({
  purpose: 'snapshot',
  keyId: 'snapshot-v1',
  keyVersion: 'v1',
  bytes: Buffer.alloc(32, 0x32)
});
const fingerprintKey = createFingerprintKey('runtime-recovery-fingerprint', 'v1');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('build environment serialization', () => {
  it('serializes a deterministic, line-oriented environment', () => {
    expect(
      serializeBuildEnvironment({ Z_LAST: 'last', A_FIRST: 'first', NODE_ENV: 'production' })
    ).toBe('A_FIRST=first\nNODE_ENV=production\nZ_LAST=last\n');
  });

  it.each([
    ['a lower-case name', { invalid_name: 'value' }],
    ['a newline in a value', { SAFE_NAME: 'before\nafter' }],
    ['a NUL in a value', { SAFE_NAME: 'before\u0000after' }]
  ])('rejects %s', (_label, environment) => {
    expect(() => serializeBuildEnvironment(environment)).toThrow('BUILD_ENVIRONMENT_INVALID');
  });
});

describe('config-agent runtime recovery', () => {
  it('restores the same-run snapshot for SNAPSHOTTED with hasWrites false', async () => {
    const root = mkdtempSync(join(tmpdir(), 'edutrack-config-agent-recovery-'));
    roots.push(root);
    const stateDirectory = join(root, 'state');
    const locksDirectory = join(stateDirectory, 'locks');
    const sourcePath = join(root, 'shared.env');
    const changeId = 'CHG_RECOVERY_SNAPSHOT_1';
    const runId = 'RUN_RECOVERY_SNAPSHOT_1';
    const sourceId = 'edutrack.shared_env';
    const catalogVersion = '2026-08-31';
    const manifestVersion = '2026-08-31';
    const beforeBytes = Buffer.from('PORT=3000\n');
    const afterBytes = Buffer.from('PORT=3001\n');
    writeFileSync(sourcePath, afterBytes, { mode: 0o600 });
    const sourceStat = statSync(sourcePath);
    const source = {
      id: sourceId,
      appId: 'edutrack',
      pathLabel: 'isolated recovery source',
      adapterId: 'node_env_file',
      mutability: 'catalog_controlled',
      locator: { kind: 'file', path: sourcePath },
      owner: 'deploy',
      group: 'deploy',
      mode: '0600',
      maximumBytes: 1024,
      precedenceRank: 0
    };
    const catalog = {
      catalogVersion,
      apps: [{ id: 'edutrack' }],
      entries: [],
      validators: [],
      consumers: [],
      precedences: []
    };
    const manifest = {
      manifestVersion,
      catalogVersion,
      catalogDigest: `sha256:${'a'.repeat(64)}`,
      readOnly: true,
      apps: [{ id: 'edutrack', displayName: 'EduTrack', sourceIds: [sourceId] }],
      sources: [source],
      actions: [],
      checks: [{ id: 'process.active', timeoutMs: 1_000 }]
    };
    const stagedChange = {
      changeId,
      appId: 'edutrack',
      catalogVersion,
      manifestVersion,
      changeDigest: `hmac-sha256:v1:${'b'.repeat(64)}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      sourceIds: [sourceId],
      actionIds: [],
      checkIds: ['process.active'],
      items: [
        {
          sourceId,
          name: 'PORT',
          duplicateOrdinal: 0,
          operation: 'set',
          requirement: 'required',
          value: '3001',
          sourceFingerprint: fingerprintSource(fingerprintKey, sourceId, beforeBytes)
        }
      ]
    };
    const draftStore = new DraftStore({
      stateDirectory,
      stagingKey,
      stagedTtlMs: 60_000
    });
    await draftStore.saveStaged({
      changeId,
      appId: 'edutrack',
      catalogVersion,
      manifestVersion,
      value: stagedChange
    });
    const snapshotStore = new SnapshotStore({ stateDirectory, snapshotKey });
    await snapshotStore.createSnapshot({
      snapshotId: `SNAP_${runId}`,
      changeId,
      appId: 'edutrack',
      catalogVersion,
      manifestVersion,
      value: {
        sources: [
          {
            sourceId,
            bytes: beforeBytes,
            metadata: {
              uid: sourceStat.uid,
              gid: sourceStat.gid,
              mode: sourceStat.mode & 0o777
            }
          }
        ]
      }
    });
    mkdirSync(locksDirectory, { recursive: true });
    const journalPath = join(locksDirectory, 'apply-journal.json');
    writeFileSync(
      journalPath,
      `${JSON.stringify([
        {
          changeId,
          runId,
          appId: 'edutrack',
          state: 'SNAPSHOTTED',
          hasWrites: false,
          sequence: 2,
          changeDigest: stagedChange.changeDigest
        }
      ])}\n`
    );

    const executorCalls: Array<{ executable: string; args: readonly string[] }> = [];
    const handlers = createRuntimeMutationHandlers({
      config: {
        stateDirectory,
        locksDirectory,
        draftTtlMs: 60_000,
        stagedTtlMs: 60_000,
        snapshotRetentionMs: 24 * 60 * 60 * 1_000
      } as never,
      loaded: { catalog, manifest, catalogDigest: manifest.catalogDigest } as never,
      fingerprintKey,
      stagingKey,
      snapshotKey,
      executor: async (spec) => {
        executorCalls.push({ executable: spec.executable, args: spec.args });
        return {
          exitCode: 0,
          signal: null,
          stdoutBytes: 0,
          stderrBytes: 0,
          timedOut: false
        };
      },
      verifyReservation: async () => 'allowed'
    });

    await handlers.ready?.();

    expect(readFileSync(sourcePath)).toEqual(beforeBytes);
    expect(JSON.parse(readFileSync(journalPath, 'utf8'))).toEqual([
      expect.objectContaining({
        changeId,
        runId,
        state: 'ROLLED_BACK',
        hasWrites: true
      })
    ]);
    expect(executorCalls).toEqual([
      {
        executable: '/usr/bin/systemctl',
        args: ['is-active', '--quiet', 'edutrack-ops-api.service']
      }
    ]);
  });
});
