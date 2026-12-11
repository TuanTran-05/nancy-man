import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { configApplyRunId } from '../modules/variables/configChangeService.js';
import { createConfigApplyReservationVerifier } from '../../../config-agent/src/changes/reservationVerifierClient.js';
import { createSqlMutationReservationVerifier } from '../../../sql-worker/src/runtime/reservationVerifierClient.js';
import { startReservationVerifierServer } from './reservationVerifierServer.js';

const secret = 'test-only-existing-protocol-key';
const roots: string[] = [];

async function request(socketPath: string, input: Record<string, unknown>) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let data = '';
    socket.setTimeout(2_000, () => socket.destroy(new Error('test socket timeout')));
    socket.once('connect', () => socket.end(`${JSON.stringify(input)}\n`));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline < 0) return;
      socket.destroy();
      try {
        resolve(JSON.parse(data.slice(0, newline)) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    socket.once('error', reject);
  });
}

function signedRequest(fields: Record<string, unknown>) {
  return {
    ...fields,
    signature: createHmac('sha256', secret).update(JSON.stringify(fields), 'utf8').digest('hex')
  };
}

function verifyResponse(response: Record<string, unknown>) {
  const { signature, ...unsigned } = response;
  return (
    typeof signature === 'string' &&
    signature === createHmac('sha256', secret).update(JSON.stringify(unsigned), 'utf8').digest('hex')
  );
}

async function fixture(query: (sql: string, parameters: readonly unknown[]) => Promise<{ rows: unknown[] }>) {
  const root = await mkdtemp(join(tmpdir(), 'ops-reservation-verifier-'));
  roots.push(root);
  const server = await startReservationVerifierServer({
    socketPath: join(root, 'verifier.sock'),
    secret,
    database: { query },
    now: () => new Date('2026-12-12T01:00:00.000Z')
  });
  return { root, server };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Ops reservation verifier IPC', () => {
  test('allows only a matching open config apply reservation and signs the answer', async () => {
    const query = vi.fn(async () => ({ rows: [{ id: randomUUID() }] }));
    const { root, server } = await fixture(query);
    const requestId = randomUUID();
    const fields = {
      protocolVersion: 1,
      requestId,
      nonce: randomUUID(),
      issuedAt: '2026-12-12T01:00:00.000Z',
      kind: 'config_apply',
      changeId: 'CHG_APPLY_1',
      runId: 'RUN_APPLY_1'
    };

    try {
      const response = await request(join(root, 'verifier.sock'), signedRequest(fields));
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('finished_at IS NULL'),
        ['config_apply', configApplyRunId('CHG_APPLY_1', 'RUN_APPLY_1')]
      );
      expect(response).toMatchObject({ requestId, decision: 'allowed' });
      expect(verifyResponse(response)).toBe(true);
    } finally {
      await server.close();
    }
  });

  test('denies missing rows and fails closed when the reservation table cannot be read', async () => {
    const missing = await fixture(async () => ({ rows: [] }));
    try {
      const fields = {
        protocolVersion: 1,
        requestId: randomUUID(),
        nonce: randomUUID(),
        issuedAt: '2026-12-12T01:00:00.000Z',
        kind: 'sql_mutation',
        executionId: 'f16f9426-010c-4e06-a459-9fd18c4a442d'
      };
      await expect(request(join(missing.root, 'verifier.sock'), signedRequest(fields))).resolves.toMatchObject({
        decision: 'denied'
      });
    } finally {
      await missing.server.close();
    }

    const unavailable = await fixture(async () => {
      throw new Error('test database unavailable');
    });
    try {
      const fields = {
        protocolVersion: 1,
        requestId: randomUUID(),
        nonce: randomUUID(),
        issuedAt: '2026-12-12T01:00:00.000Z',
        kind: 'sql_mutation',
        executionId: 'f16f9426-010c-4e06-a459-9fd18c4a442d'
      };
      const response = await request(join(unavailable.root, 'verifier.sock'), signedRequest(fields));
      expect(response).toMatchObject({ decision: 'unavailable' });
      expect(verifyResponse(response)).toBe(true);
    } finally {
      await unavailable.server.close();
    }
  });

  test('authenticates both existing runtime clients and returns unavailable when the socket is down', async () => {
    const query = vi.fn(async () => ({ rows: [{ id: randomUUID() }] }));
    const { root, server } = await fixture(query);
    try {
      const configVerifier = createConfigApplyReservationVerifier({
        socketPath: join(root, 'verifier.sock'),
        secret,
        now: () => new Date('2026-12-12T01:00:00.000Z')
      });
      const sqlVerifier = createSqlMutationReservationVerifier({
        socketPath: join(root, 'verifier.sock'),
        secret,
        now: () => new Date('2026-12-12T01:00:00.000Z')
      });

      await expect(
        configVerifier({ changeId: 'CHG_APPLY_2', runId: 'RUN_APPLY_2' })
      ).resolves.toBe('allowed');
      await expect(sqlVerifier('f16f9426-010c-4e06-a459-9fd18c4a442d')).resolves.toBe('allowed');
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }

    const unavailableConfigVerifier = createConfigApplyReservationVerifier({
      socketPath: join(root, 'closed.sock'),
      secret,
      timeoutMs: 100
    });
    const unavailableSqlVerifier = createSqlMutationReservationVerifier({
      socketPath: join(root, 'closed.sock'),
      secret,
      timeoutMs: 100
    });
    await expect(
      unavailableConfigVerifier({ changeId: 'CHG_APPLY_3', runId: 'RUN_APPLY_3' })
    ).resolves.toBe('unavailable');
    await expect(
      unavailableSqlVerifier('f16f9426-010c-4e06-a459-9fd18c4a442d')
    ).resolves.toBe('unavailable');
  });
});
