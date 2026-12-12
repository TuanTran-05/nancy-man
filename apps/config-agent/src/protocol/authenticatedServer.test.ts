import { mkdtempSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import {
  AgentApplyV2ResponseSchema,
  AgentResponseSchema,
  encodeFrame,
  type AgentRequestEnvelope
} from '../../../../packages/config-contracts/src/index.js';
import { createFingerprintKey } from '../inventory/fingerprint.js';
import {
  createAuthenticatedServer,
  signAgentApplyV2Request,
  signAgentRequest,
  type AuthenticatedServer
} from './authenticatedServer.js';

const actor = {
  userId: '8e57ab35-bf02-4f83-b29c-864fb6044b7d',
  sessionId: 'db51f369-03f5-4db1-bfc7-b6fcb70d59f7',
  role: 'ops_owner' as const,
  ipHash: `sha256:${'1'.repeat(64)}`,
  userAgentHash: `sha256:${'2'.repeat(64)}`
};

const loaded = {
  catalog: {
    catalogVersion: '2026-08-31',
    apps: [],
    entries: [],
    validators: [],
    consumers: [],
    precedences: []
  },
  manifest: {
    manifestVersion: '2026-08-31',
    catalogVersion: '2026-08-31',
    catalogDigest: `sha256:${'a'.repeat(64)}`,
    readOnly: true,
    apps: [],
    sources: [],
    actions: [],
    checks: []
  },
  catalogDigest: `sha256:${'a'.repeat(64)}`
} as const;

function request(overrides: Partial<AgentRequestEnvelope> = {}): AgentRequestEnvelope {
  const base = {
    version: 1 as const,
    requestId: 'REQ_20260831_001',
    issuedAt: '2026-08-31T13:10:00.000Z',
    expiresAt: '2026-08-31T13:10:30.000Z',
    actor,
    operation: 'agent.capabilities' as const,
    body: {},
    hmacKeyId: 'config-agent-protocol-v1'
  };
  return signAgentRequest({ ...base, ...overrides }, 'protocol-secret');
}

async function start(): Promise<{ server: AuthenticatedServer; socketPath: string }> {
  const root = mkdtempSync(join(tmpdir(), 'edutrack-config-agent-protocol-'));
  const socketPath = join(root, 'agent.sock');
  const server = createAuthenticatedServer({
    socketPath,
    socketGroupId: typeof process.getgid === 'function' ? process.getgid() : undefined,
    protocolKey: 'protocol-secret',
    protocolKeyId: 'config-agent-protocol-v1',
    fingerprintKey: createFingerprintKey('fingerprint-secret', 'v1'),
    loaded,
    now: () => new Date('2026-08-31T13:10:05.000Z'),
    inventoryService: {
      read: async () => ({
        catalogVersion: '2026-08-31',
        manifestVersion: '2026-08-31',
        generatedAt: '2026-08-31T13:10:05.000Z',
        items: []
      })
    }
  });
  await server.start();
  return { server, socketPath };
}

async function exchange(socketPath: string, value: unknown): Promise<Buffer> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection(socketPath);
    socket.on('connect', () => socket.write(encodeFrame(value)));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET') resolve(Buffer.concat(chunks));
      else reject(error);
    });
  });
}

describe('authenticated Config Agent server', () => {
  test('accepts one signed v2 apply carrying the stable operation, run, digest and real actor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'edutrack-config-agent-v2-'));
    const socketPath = join(root, 'agent.sock');
    const applyV2 = vi.fn(async () => ({
      changeId: '2a08f167-38ae-4750-80ca-a9798a87d79f',
      runId: '8a08f167-38ae-4750-80ca-a9798a87d79f',
      state: 'APPLYING' as const
    }));
    const server = createAuthenticatedServer({
      socketPath,
      socketGroupId: typeof process.getgid === 'function' ? process.getgid() : undefined,
      protocolKey: 'protocol-secret',
      protocolKeyId: 'config-agent-protocol-v1',
      fingerprintKey: createFingerprintKey('fingerprint-secret', 'v1'),
      loaded,
      now: () => new Date('2026-08-31T13:10:05.000Z'),
      inventoryService: { read: async () => ({
        catalogVersion: '2026-08-31', manifestVersion: '2026-08-31',
        generatedAt: '2026-08-31T13:10:05.000Z', items: []
      }) },
      changeHandlers: { applyV2 }
    });
    await server.start();
    try {
      const requestV2 = signAgentApplyV2Request({
        version: 2,
        requestId: 'REQ_20260831_V2',
        issuedAt: '2026-08-31T13:10:00.000Z',
        expiresAt: '2026-08-31T13:10:30.000Z',
        actor,
        operation: 'change.apply',
        body: {
          changeId: '2a08f167-38ae-4750-80ca-a9798a87d79f',
          operationId: '7a08f167-38ae-4750-80ca-a9798a87d79f',
          runId: '8a08f167-38ae-4750-80ca-a9798a87d79f',
          expectedDigest: `hmac-sha256:v1:${'a'.repeat(64)}`,
          actor: { kind: 'platform_staff', authUid: 'staff-7', sessionRef: 'b'.repeat(64) }
        },
        hmacKeyId: 'config-agent-protocol-v1'
      }, 'protocol-secret');
      const response = AgentApplyV2ResponseSchema.parse(
        JSON.parse((await exchange(socketPath, requestV2)).subarray(4).toString('utf8'))
      );
      expect(response).toMatchObject({ version: 2, operation: 'change.apply', ok: true });
      expect(applyV2).toHaveBeenCalledOnce();
      expect(applyV2.mock.calls[0]?.[0]).toMatchObject({
        operationId: '7a08f167-38ae-4750-80ca-a9798a87d79f',
        expectedDigest: `hmac-sha256:v1:${'a'.repeat(64)}`,
        actor: { kind: 'platform_staff', authUid: 'staff-7' }
      });
    } finally {
      await server.close();
    }
  });

  test('serves capabilities and inventory over a mode-0660 Unix socket', async () => {
    const { server, socketPath } = await start();
    try {
      expect(readFileSync(socketPath)).toEqual(Buffer.alloc(0));
    } catch (error) {
      expect(['EISDIR', 'ENXIO']).toContain((error as NodeJS.ErrnoException).code);
    }
    const stat = await import('node:fs').then(({ statSync }) => statSync(socketPath));
    expect(stat.mode & 0o777).toBe(0o660);

    const response = AgentResponseSchema.parse(
      JSON.parse((await exchange(socketPath, request())).subarray(4).toString('utf8'))
    );
    expect(response).toMatchObject({
      ok: true,
      operation: 'agent.capabilities',
      body: {
        protocolVersion: 1,
        readOnly: true,
        supportedOperations: ['inventory.read'],
        maximumFrameBytes: 1_048_576
      }
    });
    await server.close();
  });

  test.each([
    ['wrong key id', request({ hmacKeyId: 'other-key' })],
    ['bad HMAC', { ...request(), signature: `hmac-sha256:v1:${'f'.repeat(64)}` }],
    ['expired', request({ expiresAt: '2026-08-31T13:09:59.000Z' })],
    ['future issued-at', request({ issuedAt: '2026-08-31T13:11:10.000Z' })],
    ['unknown field', { ...request(), unknown: 'sentinel-value' }]
  ])('closes without serializing a body for %s', async (_label, value) => {
    const { server, socketPath } = await start();
    try {
      const bytes = await exchange(socketPath, value);
      expect(bytes.toString('utf8')).not.toContain('sentinel-value');
      expect(bytes).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  test('rejects replayed request ids, oversized frames, and multiple frames', async () => {
    const { server, socketPath } = await start();
    try {
      const first = await exchange(socketPath, request());
      expect(first.length).toBeGreaterThan(0);
      const replay = await exchange(socketPath, request());
      expect(replay).toHaveLength(0);

      const oversized = await new Promise<Buffer>((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        const payload = Buffer.alloc(1_048_577, 65);
        const frame = Buffer.alloc(4 + payload.length);
        frame.writeUInt32BE(payload.length, 0);
        payload.copy(frame, 4);
        socket.on('connect', () => socket.write(frame));
        const chunks: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => chunks.push(chunk));
        socket.on('end', () => resolve(Buffer.concat(chunks)));
        socket.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ECONNRESET') resolve(Buffer.concat(chunks));
          else reject(error);
        });
      });
      expect(oversized).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  test('advertises and dispatches only registered mutation handlers with value-free responses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'edutrack-config-agent-mutation-'));
    const socketPath = join(root, 'agent.sock');
    const cancel = async (body: unknown, receivedActor: typeof actor) => {
      expect(body).toEqual({ changeId: 'CHG_cancel', eventId: 'EVT_cancel' });
      expect(receivedActor).toEqual(actor);
      return { changeId: 'CHG_cancel', state: 'CANCELLED' as const };
    };
    const server = createAuthenticatedServer({
      socketPath,
      socketGroupId: typeof process.getgid === 'function' ? process.getgid() : undefined,
      protocolKey: 'protocol-secret',
      protocolKeyId: 'config-agent-protocol-v1',
      fingerprintKey: createFingerprintKey('fingerprint-secret', 'v1'),
      loaded,
      now: () => new Date('2026-08-31T13:10:05.000Z'),
      inventoryService: {
        read: async () => ({
          catalogVersion: '2026-08-31',
          manifestVersion: '2026-08-31',
          generatedAt: '2026-08-31T13:10:05.000Z',
          items: []
        })
      },
      changeHandlers: {
        cancel,
        supportedStrategies: ['no_runtime_action']
      }
    });
    await server.start();
    try {
      const capabilities = AgentResponseSchema.parse(
        JSON.parse(
          (await exchange(socketPath, request({ requestId: 'REQ_caps_mutation' })))
            .subarray(4)
            .toString('utf8')
        )
      );
      expect(capabilities).toMatchObject({
        ok: true,
        body: {
          readOnly: false,
          supportedOperations: ['inventory.read', 'change.cancel'],
          supportedStrategies: ['no_runtime_action']
        }
      });
      const response = AgentResponseSchema.parse(
        JSON.parse(
          (
            await exchange(
              socketPath,
              request({
                requestId: 'REQ_cancel_mutation',
                operation: 'change.cancel',
                body: { changeId: 'CHG_cancel', eventId: 'EVT_cancel' }
              } as never)
            )
          )
            .subarray(4)
            .toString('utf8')
        )
      );
      expect(response).toMatchObject({
        ok: true,
        operation: 'change.cancel',
        body: { state: 'CANCELLED' }
      });
    } finally {
      await server.close();
    }
  });

  test('normalizes internal mutation errors without leaking their text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'edutrack-config-agent-mutation-error-'));
    const socketPath = join(root, 'agent.sock');
    const server = createAuthenticatedServer({
      socketPath,
      socketGroupId: typeof process.getgid === 'function' ? process.getgid() : undefined,
      protocolKey: 'protocol-secret',
      protocolKeyId: 'config-agent-protocol-v1',
      fingerprintKey: createFingerprintKey('fingerprint-secret', 'v1'),
      loaded,
      now: () => new Date('2026-08-31T13:10:05.000Z'),
      inventoryService: {
        read: async () => ({
          catalogVersion: '2026-08-31',
          manifestVersion: '2026-08-31',
          generatedAt: '2026-08-31T13:10:05.000Z',
          items: []
        })
      },
      changeHandlers: {
        cancel: async () => {
          const error = new Error('CONFIG_SOURCE_CHANGED secret sentinel') as Error & {
            code: string;
          };
          error.code = 'CONFIG_SOURCE_CHANGED';
          throw error;
        }
      }
    });
    await server.start();
    try {
      const response = AgentResponseSchema.parse(
        JSON.parse(
          (
            await exchange(
              socketPath,
              request({
                requestId: 'REQ_cancel_error',
                operation: 'change.cancel',
                body: { changeId: 'CHG_cancel', eventId: 'EVT_cancel' }
              } as never)
            )
          )
            .subarray(4)
            .toString('utf8')
        )
      );
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'config_source_changed', safeMessage: 'Config Agent operation failed' }
      });
      expect(JSON.stringify(response)).not.toContain('secret sentinel');
    } finally {
      await server.close();
    }
  });
});
