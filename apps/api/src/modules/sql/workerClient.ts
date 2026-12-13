import { captureOpsException } from '../../telemetry/runtimeTelemetry.js';

import { createHmac, randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import type {
  PlatformWorkerCommand,
  WorkerCommandV1,
  WorkerResponseV1,
  WorkerResponseV2,
  WorkerCommand,
  WorkerResponse
} from '../../../../../packages/contracts/src/workerProtocol.js';

export const SQL_WORKER_COMMAND_TIMEOUT_MS = 25_000;

export class SqlWorkerClientError extends Error {
  constructor(readonly code: 'SQL_WORKER_UNAVAILABLE' | 'SQL_WORKER_TIMEOUT' | 'SQL_WORKER_PROTOCOL_ERROR') {
    super(code);
    this.name = 'SqlWorkerClientError';
  }
}

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}
type UnsignedCommand = Omit<WorkerCommandV1, 'signature'> | Omit<PlatformWorkerCommand, 'signature'>;

function sign(command: UnsignedCommand, secret: string): string {
  return createHmac('sha256', secret).update(JSON.stringify(command), 'utf8').digest('hex');
}
export class SqlWorkerClient {
  constructor(private readonly input: { socketPath: string; secret: string }) {}
  async command(
    input: Omit<WorkerCommandV1, 'protocolVersion' | 'commandId' | 'issuedAt' | 'nonce' | 'signature'>
  ): Promise<WorkerResponseV1> {
    const unsigned = {
      ...input,
      protocolVersion: 1 as const,
      commandId: randomUUID(),
      issuedAt: new Date().toISOString(),
      nonce: randomUUID()
    };
    const command: WorkerCommandV1 = { ...unsigned, signature: sign(unsigned, this.input.secret) };
    return this.send(command, 1);
  }

  async platformCommand(
    input: Omit<PlatformWorkerCommand, 'protocolVersion' | 'commandId' | 'issuedAt' | 'nonce' | 'signature'>
  ): Promise<WorkerResponseV2> {
    const unsigned = {
      ...input,
      protocolVersion: 2 as const,
      commandId: randomUUID(),
      issuedAt: new Date().toISOString(),
      nonce: randomUUID()
    };
    const command: PlatformWorkerCommand = {
      ...unsigned,
      signature: sign(unsigned, this.input.secret)
    };
    return this.send(command, 2);
  }

  private send(command: WorkerCommandV1, expectedVersion: 1): Promise<WorkerResponseV1>;
  private send(command: PlatformWorkerCommand, expectedVersion: 2): Promise<WorkerResponseV2>;
  private send(command: WorkerCommand, expectedVersion: 1 | 2): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(this.input.socketPath);
      let buffer = Buffer.alloc(0);
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new SqlWorkerClientError('SQL_WORKER_TIMEOUT'));
      }, SQL_WORKER_COMMAND_TIMEOUT_MS);
      socket.on('connect', () => socket.write(frame(command)));
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (length > 1_048_576 || buffer.length < length + 4) return;
        clearTimeout(timeout);
        socket.end();
        try {
          const response = JSON.parse(
            buffer.subarray(4, length + 4).toString('utf8')
          ) as WorkerResponse;
          if (response.commandId !== command.commandId || response.protocolVersion !== expectedVersion)
            throw new SqlWorkerClientError('SQL_WORKER_PROTOCOL_ERROR');
          resolve(response);
        } catch {
          const error = new SqlWorkerClientError('SQL_WORKER_PROTOCOL_ERROR');
          captureOpsException(error, {
            code: error.code,
            errorMode: 'code-only',
            source: 'api',
            status: 503
          });
          reject(error);
        }
      });
      socket.on('error', () => {
        clearTimeout(timeout);
        reject(new SqlWorkerClientError('SQL_WORKER_UNAVAILABLE'));
      });
    });
  }
}
