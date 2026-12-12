import { describe, expect, test } from 'vitest';

import {
  createApplyCoordinator,
  ApplyCoordinatorError,
  type ApplyCoordinatorDependencies,
  type StagedChangePayload
} from './applyCoordinator.js';
import type { ApplyState } from './applyStateMachine.js';

const staged: StagedChangePayload = {
  changeId: 'CHG_APPLY_1',
  appId: 'edutrack',
  catalogVersion: '2026-08-31',
  manifestVersion: '2026-08-31',
  changeDigest: `hmac-sha256:v1:${'a'.repeat(64)}`,
  expiresAt: '2026-08-31T14:00:00.000Z',
  sourceIds: ['edutrack.shared_env'],
  actionIds: ['pm2.reload_app'],
  checkIds: ['process.active'],
  items: [
    {
      sourceId: 'edutrack.shared_env',
      name: 'PORT',
      duplicateOrdinal: 0,
      operation: 'set',
      requirement: 'required',
      value: '3001',
      sourceFingerprint: `hmac-sha256:v1:${'b'.repeat(64)}`
    }
  ]
};

function dependencies(overrides: Partial<ApplyCoordinatorDependencies> = {}) {
  const calls: string[] = [];
  const deps: ApplyCoordinatorDependencies = {
    now: () => new Date('2026-08-31T13:10:00.000Z'),
    readStaged: async () => staged,
    captureSnapshot: async () => {
      calls.push('snapshot');
      return {
        sources: [
          {
            sourceId: 'edutrack.shared_env',
            bytes: Buffer.from('PORT=3000\n'),
            metadata: { mode: 0o640, uid: 1, gid: 1 }
          }
        ]
      };
    },
    persistSnapshot: async () => undefined,
    writeSource: async () => calls.push('write'),
    runAction: async () => calls.push('action'),
    runHealth: async () => ({ passed: true }),
    restoreSnapshot: async () => calls.push('restore'),
    persistEvent: async (event) => calls.push(event.state),
    onRollbackFailed: async () => calls.push('blocked'),
    verifyReservation: async () => 'allowed',
    ...overrides
  };
  return { deps, calls };
}

describe('config-agent apply coordinator', () => {
  test('verifies, snapshots, writes, actions, health, and completes in order', async () => {
    const { deps, calls } = dependencies();
    const coordinator = createApplyCoordinator(deps);

    const result = await coordinator.apply({
      changeId: staged.changeId,
      runId: 'RUN_APPLY_1',
      changeDigest: staged.changeDigest
    });

    expect(result).toMatchObject({ state: 'COMPLETED', outcome: 'completed' });
    expect(calls).toEqual([
      'APPLYING',
      'snapshot',
      'SNAPSHOTTED',
      'write',
      'WRITTEN',
      'ACTION_RUNNING',
      'action',
      'HEALTH_CHECKING',
      'COMPLETED'
    ]);
  });

  test('rolls back after a post-write failure and reports rollback failure without values', async () => {
    const { deps, calls } = dependencies({
      runHealth: async () => ({ passed: false, reasonCode: 'READINESS_FAILED' })
    });
    const coordinator = createApplyCoordinator(deps);

    await expect(
      coordinator.apply({
        changeId: staged.changeId,
        runId: 'RUN_APPLY_2',
        changeDigest: staged.changeDigest
      })
    ).resolves.toMatchObject({ state: 'ROLLED_BACK', outcome: 'rolled_back' });
    expect(calls).toContain('restore');

    const failed = dependencies({
      runHealth: async () => ({ passed: false, reasonCode: 'READINESS_FAILED' }),
      restoreSnapshot: async () => {
        throw new Error('restore failed');
      }
    });
    await expect(
      createApplyCoordinator(failed.deps).apply({
        changeId: staged.changeId,
        runId: 'RUN_APPLY_3',
        changeDigest: staged.changeDigest
      })
    ).resolves.toMatchObject({ state: 'ROLLBACK_FAILED', outcome: 'rollback_failed' });
    expect(failed.calls).toContain('blocked');
    expect(JSON.stringify(failed.calls)).not.toContain('3001');
  });

  test('precondition failure before a write closes as a durable no-op rollback', async () => {
    const { deps, calls } = dependencies({
      captureSnapshot: async () => {
        throw new ApplyCoordinatorError('CONFIG_SOURCE_CHANGED');
      }
    });
    await expect(
      createApplyCoordinator(deps).apply({
        changeId: staged.changeId,
        runId: 'RUN_APPLY_4',
        changeDigest: staged.changeDigest
      })
    ).resolves.toMatchObject({ state: 'ROLLED_BACK', outcome: 'rolled_back' });
    expect(calls).not.toContain('restore');
    expect(calls).toContain('ROLLING_BACK');
  });

  test('fails closed before snapshot or config writes when the reservation is unavailable', async () => {
    const { deps, calls } = dependencies({
      verifyReservation: async () => 'unavailable'
    });
    await expect(
      createApplyCoordinator(deps).apply({
        changeId: staged.changeId,
        runId: 'RUN_APPLY_FENCED',
        changeDigest: staged.changeDigest
      })
    ).rejects.toMatchObject({ code: 'APPLY_PRECONDITION_FAILED' });

    expect(calls).not.toContain('snapshot');
    expect(calls).not.toContain('write');
    expect(calls).not.toContain('action');
  });

  test('rejects concurrent distinct runs for the same app before reservation wait or writes', async () => {
    let releaseReservation!: () => void;
    const reservationBarrier = new Promise<void>((resolve) => {
      releaseReservation = resolve;
    });
    let markVerificationStarted!: () => void;
    const verificationStarted = new Promise<void>((resolve) => {
      markVerificationStarted = resolve;
    });
    const verifiedRunIds: string[] = [];
    let applicationLockTail = Promise.resolve();
    const acquireApplicationLock = async () => {
      const previous = applicationLockTail;
      let releaseCurrent!: () => void;
      applicationLockTail = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      });
      await previous;
      return () => releaseCurrent();
    };
    const { deps, calls } = dependencies({
      verifyReservation: async ({ runId }) => {
        verifiedRunIds.push(runId);
        markVerificationStarted();
        await reservationBarrier;
        return 'allowed';
      },
      acquireApplicationLock
    });
    const coordinator = createApplyCoordinator(deps);
    const run = (runId: string) =>
      coordinator.apply({ changeId: staged.changeId, runId, changeDigest: staged.changeDigest });

    const first = run('RUN_APPLY_CONCURRENT_1');
    const second = run('RUN_APPLY_CONCURRENT_2');
    const third = run('RUN_APPLY_CONCURRENT_3');
    const resultsPromise = Promise.allSettled([first, second, third]);
    await verificationStarted;
    releaseReservation();

    const results = await resultsPromise;
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(rejected).toHaveLength(2);
    expect(rejected[0]).toMatchObject({ reason: { code: 'APPLY_ALREADY_RUNNING' } });
    expect(rejected[1]).toMatchObject({ reason: { code: 'APPLY_ALREADY_RUNNING' } });
    expect(new Set(verifiedRunIds)).toEqual(new Set(['RUN_APPLY_CONCURRENT_1']));
    expect(calls.filter((call) => call === 'write')).toHaveLength(1);
    expect(calls.filter((call) => call === 'action')).toHaveLength(1);
  });

  test('restartAfterDispatchDoesNotApplyTwice', async () => {
    const persisted = new Map<string, { state: ApplyState; changeDigest: string; changeId: string }>();
    let publishClaim!: () => void;
    let releaseWrite!: () => void;
    let writes = 0;
    const claimPublished = new Promise<void>((resolve) => { publishClaim = resolve; });
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const initial = dependencies({
      persistEvent: async (event) => {
        persisted.set(event.runId, {
          state: event.state,
          changeDigest: staged.changeDigest,
          changeId: event.changeId
        });
        if (event.state === 'APPLYING') publishClaim();
      },
      writeSource: async () => { writes += 1; await writeGate; }
    });
    const firstCoordinator = createApplyCoordinator(initial.deps);
    const input = {
      changeId: staged.changeId,
      runId: 'RUN_APPLY_RESTART',
      changeDigest: staged.changeDigest
    };
    const firstOperation = firstCoordinator.resume(input);
    await claimPublished;

    const restarted = dependencies({
      persistEvent: async () => undefined
    });
    Object.assign(restarted.deps, {
      findExistingRun: async (runId: string) => {
        const existing = persisted.get(runId);
        return existing ? { changeId: existing.changeId, runId, ...existing } : null;
      }
    });
    const existing = await restarted.deps.findExistingRun!(input.runId);
    await expect(createApplyCoordinator(restarted.deps).apply(input)).rejects.toMatchObject({
      code: 'APPLY_ALREADY_RUNNING'
    });
    expect(existing?.runId).toBe(input.runId);
    expect(existing?.state).toBe('APPLYING');
    expect(restarted.calls.filter((call) => call === 'write')).toHaveLength(0);
    expect(restarted.calls.filter((call) => call === 'action')).toHaveLength(0);
    releaseWrite();
    const first = await firstOperation;
    expect(first.runId).toBe(input.runId);
    expect(writes).toBe(1);
  });

  test('checks the same reservation before rollback side effects', async () => {
    const decisions = ['allowed', 'allowed', 'allowed', 'allowed', 'allowed', 'denied'] as const;
    let index = 0;
    const { deps, calls } = dependencies({
      verifyReservation: async () => decisions[index++] ?? 'unavailable',
      runHealth: async () => ({ passed: false, reasonCode: 'READINESS_FAILED' })
    });

    const result = await createApplyCoordinator(deps).apply({
      changeId: staged.changeId,
      runId: 'RUN_APPLY_ROLLBACK_FENCED',
      changeDigest: staged.changeDigest
    });

    expect(result).toMatchObject({ state: 'ROLLBACK_FAILED', outcome: 'rollback_failed' });
    expect(calls).not.toContain('restore');
  });
});
