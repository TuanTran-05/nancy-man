import { chmod, lstat, unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { isAbsolute, normalize } from 'node:path';

import {
  signReservationVerifierMessage,
  verifyReservationVerifierMessage,
  type ReservationVerifierDecision,
  type ReservationVerifierRequest
} from '../../../../packages/security/src/reservationVerifierProtocol.js';
import { configApplyRunId } from '../modules/variables/configChangeService.js';

type QueryDatabase = Readonly<{
  query: (sql: string, parameters: readonly unknown[]) => Promise<{ rows: readonly unknown[] }>;
}>;

const MAX_REQUEST_BYTES = 8_192;
const REQUEST_TTL_MS = 30_000;
const MAX_REMEMBERED_NONCES = 8_192;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function parseRequest(value: unknown, secret: string | Uint8Array, now: Date): ReservationVerifierRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as Record<string, unknown>;
  if (
    request.protocolVersion !== 1 ||
    typeof request.requestId !== 'string' ||
    !UUID.test(request.requestId) ||
    typeof request.nonce !== 'string' ||
    !UUID.test(request.nonce) ||
    typeof request.issuedAt !== 'string' ||
    !Number.isFinite(Date.parse(request.issuedAt)) ||
    Math.abs(now.getTime() - Date.parse(request.issuedAt)) > REQUEST_TTL_MS ||
    !verifyReservationVerifierMessage(request, secret)
  ) {
    return null;
  }
  if (
    request.kind === 'config_apply' &&
    exactKeys(request, [
      'protocolVersion',
      'requestId',
      'nonce',
      'issuedAt',
      'kind',
      'changeId',
      'runId',
      'signature'
    ]) &&
    typeof request.changeId === 'string' &&
    SAFE_ID.test(request.changeId) &&
    typeof request.runId === 'string' &&
    SAFE_ID.test(request.runId)
  ) {
    return request as ReservationVerifierRequest;
  }
  if (
    request.kind === 'sql_mutation' &&
    exactKeys(request, [
      'protocolVersion',
      'requestId',
      'nonce',
      'issuedAt',
      'kind',
      'executionId',
      'signature'
    ]) &&
    typeof request.executionId === 'string' &&
    UUID.test(request.executionId)
  ) {
    return request as ReservationVerifierRequest;
  }
  return null;
}

function queryIdentity(request: ReservationVerifierRequest): readonly [string, string] {
  if (request.kind === 'config_apply') {
    return ['config_apply', configApplyRunId(request.changeId, request.runId)];
  }
  return ['sql_mutation', request.executionId];
}

export type ReservationVerifierServer = Readonly<{
  socketPath: string;
  close(): Promise<void>;
}>;

/** Binds one authenticated read-only reservation check to an existing Ops API database pool. */
export async function startReservationVerifierServer(input: {
  socketPath: string;
  secret: string | Uint8Array;
  database: QueryDatabase;
  now?: () => Date;
}): Promise<ReservationVerifierServer> {
  if (
    !isAbsolute(input.socketPath) ||
    input.socketPath === '/' ||
    input.socketPath.includes('\u0000') ||
    normalize(input.socketPath) !== input.socketPath ||
    !input.socketPath.endsWith('.sock')
  ) {
    throw new Error('RESERVATION_VERIFIER_SOCKET_PATH_INVALID');
  }
  try {
    await lstat(input.socketPath);
    throw new Error('RESERVATION_VERIFIER_SOCKET_PATH_EXISTS');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const now = input.now ?? (() => new Date());
  const nonces = new Map<string, number>();
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(2_000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let handled = false;
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk: Buffer) => {
      if (handled) return socket.destroy();
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_REQUEST_BYTES) return socket.destroy();
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return;
      handled = true;
      const trailing = buffer.subarray(newline + 1);
      if (trailing.some((byte) => byte !== 0x0d && byte !== 0x20 && byte !== 0x09)) {
        return socket.destroy();
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.subarray(0, newline).toString('utf8')) as unknown;
      } catch {
        return socket.destroy();
      }
      const request = parseRequest(parsed, input.secret, now());
      if (!request) return socket.destroy();
      const timestamp = now().getTime();
      for (const [nonce, expiry] of nonces) if (expiry <= timestamp) nonces.delete(nonce);
      if (nonces.has(request.nonce) || nonces.size >= MAX_REMEMBERED_NONCES) {
        return socket.destroy();
      }
      nonces.set(request.nonce, timestamp + REQUEST_TTL_MS);
      void (async () => {
        let decision: ReservationVerifierDecision;
        try {
          const [kind, subjectRef] = queryIdentity(request);
          const result = await input.database.query(
            `SELECT 1 FROM ops_privileged_reservations
              WHERE kind = $1 AND subject_ref = $2 AND finished_at IS NULL
              LIMIT 1`,
            [kind, subjectRef]
          );
          decision = result.rows.length > 0 ? 'allowed' : 'denied';
        } catch {
          decision = 'unavailable';
        }
        if (socket.destroyed || !socket.writable) return;
        const unsigned = {
          protocolVersion: 1 as const,
          requestId: request.requestId,
          decision
        };
        socket.end(`${JSON.stringify(signReservationVerifierMessage(unsigned, input.secret))}\n`);
      })().catch(() => socket.destroy());
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(input.socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    await chmod(input.socketPath, 0o660);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(input.socketPath).catch(() => undefined);
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    socketPath: input.socketPath,
    close() {
      closing ??= (async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        );
        await unlink(input.socketPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      })();
      return closing;
    }
  };
}

