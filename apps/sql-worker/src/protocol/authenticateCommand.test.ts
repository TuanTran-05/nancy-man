import { describe, expect, it } from 'vitest';
import { authenticateWorkerCommand, parseWorkerCommand, signWorkerCommand } from './authenticateCommand.js';
describe('authenticateWorkerCommand', () => {
  it('rejects tamper, expiry and nonce replay', async () => {
    const base = {
      protocolVersion: 1 as const,
      commandId: 'cmd',
      issuedAt: '2026-08-22T03:14:00.000Z',
      nonce: 'nonce',
      actor: { userId: 'u', sessionId: 's', role: 'ops_maintainer' as const },
      kind: 'sql.classify' as const,
      payload: { sql: 'select 1' }
    };
    const command = { ...base, signature: signWorkerCommand(base, 'secret') };
    let used = false;
    expect(
      await authenticateWorkerCommand({
        command,
        secret: 'secret',
        now: new Date(base.issuedAt),
        consumeNonce: async () => {
          if (used) return false;
          used = true;
          return true;
        }
      })
    ).toBe(true);
    expect(
      await authenticateWorkerCommand({
        command,
        secret: 'secret',
        now: new Date(base.issuedAt),
        consumeNonce: async () => false
      })
    ).toBe(false);
    expect(
      await authenticateWorkerCommand({
        command: { ...command, payload: {} },
        secret: 'secret',
        now: new Date(base.issuedAt),
        consumeNonce: async () => true
      })
    ).toBe(false);
  });

  it('permits a viewer only for a signed schema-read command', async () => {
    const base = {
      protocolVersion: 1 as const,
      commandId: 'cmd-schema',
      issuedAt: '2026-08-22T03:14:00.000Z',
      nonce: 'viewer-nonce',
      actor: { userId: 'viewer', sessionId: 'session', role: 'ops_viewer' as const },
      kind: 'schema.read' as const,
      payload: {}
    };
    const command = { ...base, signature: signWorkerCommand(base, 'secret') };
    expect(
      await authenticateWorkerCommand({
        command,
        secret: 'secret',
        now: new Date(base.issuedAt),
        consumeNonce: async () => true
      })
    ).toBe(true);
    const classify = { ...base, kind: 'sql.classify' as const };
    const signedClassify = { ...classify, signature: signWorkerCommand(classify, 'secret') };
    expect(
      await authenticateWorkerCommand({
        command: signedClassify,
        secret: 'secret',
        now: new Date(base.issuedAt),
        consumeNonce: async () => true
      })
    ).toBe(false);

    const targets = { ...base, kind: 'database.targets' as const, nonce: 'viewer-targets' };
    const signedTargets = { ...targets, signature: signWorkerCommand(targets, 'secret') };
    expect(
      await authenticateWorkerCommand({
        command: signedTargets,
        secret: 'secret',
        now: new Date(base.issuedAt),
        consumeNonce: async () => true
      })
    ).toBe(true);
  });

  it('validates and authenticates a complete Platform v2 actor, target, capability and payload', async () => {
    const base = {
      protocolVersion: 2 as const,
      commandId: '00000000-0000-4000-8000-000000000001',
      issuedAt: '2026-08-22T03:14:00.000Z',
      nonce: '00000000-0000-4000-8000-000000000002',
      actor: {
        kind: 'platform_staff' as const,
        authUid: 'staff-1',
        sessionRef: 'a'.repeat(64),
        capability: 'database_pii' as const,
        targetId: 'edutrack_production' as const
      },
      kind: 'database.rows' as const,
      payload: {
        targetId: 'edutrack_production', schema: 'public', relation: 'explorer_rows',
        pageSize: 25 as const, filters: [], piiMode: 'revealed' as const
      }
    };
    const command = { ...base, signature: signWorkerCommand(base, 'secret') };
    const parsed = parseWorkerCommand(command);
    expect(parsed?.protocolVersion).toBe(2);
    expect(await authenticateWorkerCommand({
      command: parsed!, secret: 'secret', now: new Date(base.issuedAt), consumeNonce: async () => true
    })).toBe(true);
    expect(parseWorkerCommand({ ...command, actor: { ...command.actor, targetId: 'ops' } })).toBeNull();
    expect(parseWorkerCommand({ ...command, payload: { ...command.payload, extra: true } })).toBeNull();
    expect(parseWorkerCommand({ ...command, actor: { ...command.actor, capability: 'database_read' } })).toBeNull();
  });
});
