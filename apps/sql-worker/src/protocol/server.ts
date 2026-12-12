import { captureOpsException } from '../telemetry/runtimeTelemetry.js';

import { createServer } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import type {
  WorkerCommand,
  WorkerResponse
} from '../../../../packages/contracts/src/workerProtocol.js';
import { authenticateWorkerCommand, parseWorkerCommand } from './authenticateCommand.js';
import { encodeFrame, FrameDecoder } from './framing.js';

const SQL_WORKER_COMMAND_TIMEOUT_MS = 25_000;

async function removeStaleSocket(path: string): Promise<void> {
  try {
    const details = await lstat(path);
    if (!details.isSocket()) {
      throw new Error('Worker socket path exists and is not a socket');
    }
    await unlink(path);
  } catch (error) {
    captureOpsException(error, {
      code: 'UNHANDLED_OPS_EXCEPTION',
      source: 'document_store',
      status: 500
    });
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function commandFailure(commandId: string, version: 1 | 2, error: unknown): WorkerResponse {
  const code =
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z][A-Z0-9_]{2,79}$/.test(error.code)
      ? error.code
      : 'WORKER_COMMAND_FAILED';
  return {
    protocolVersion: version,
    commandId,
    ok: false,
    error: { code, safeMessage: 'Command could not be processed' }
  };
}

function protocolVersion(command: WorkerCommand): 1 | 2 {
  return command.protocolVersion;
}

export async function startWorkerProtocolServer(input: {
  path: string;
  secret: string;
  consumeNonce: (nonce: string) => Promise<boolean>;
  handle: (command: WorkerCommand) => Promise<unknown>;
}) {
  await removeStaleSocket(input.path);
  const server = createServer((socket) => {
    const decoder = new FrameDecoder();
    socket.setTimeout(SQL_WORKER_COMMAND_TIMEOUT_MS, () => socket.destroy());
    socket.on('data', async (chunk: Buffer) => {
      try {
        for (const value of decoder.push(chunk)) {
          const command = parseWorkerCommand(value);
          const valid = command ? await authenticateWorkerCommand({
            command,
            secret: input.secret,
            consumeNonce: (nonce) => input.consumeNonce(`sql-worker:${nonce}`)
          }) : false;
          let response: WorkerResponse;
          if (!command || !valid) {
            response = {
              protocolVersion: command ? protocolVersion(command) : 1,
              commandId: command?.commandId ?? 'unknown',
              ok: false,
              error: { code: 'WORKER_COMMAND_DENIED', safeMessage: 'Command denied' }
            };
          } else {
            try {
              response = {
                protocolVersion: protocolVersion(command),
                commandId: command.commandId,
                ok: true,
                result: await input.handle(command)
              };
            } catch (error) {
              captureOpsException(error, {
                code: 'UNHANDLED_OPS_EXCEPTION',
                source: 'job',
                status: 500,
                errorMode: 'code-only'
              });
              response = commandFailure(command.commandId, protocolVersion(command), error);
            }
          }
          socket.write(encodeFrame(response));
        }
      } catch (error) {
        captureOpsException(error, {
          code: 'UNHANDLED_OPS_EXCEPTION',
          source: 'database',
          status: 500
        });
        socket.write(
          encodeFrame({
            protocolVersion: 1,
            commandId: 'unknown',
            ok: false,
            error: { code: 'WORKER_PROTOCOL_ERROR', safeMessage: 'Invalid worker protocol message' }
          } satisfies WorkerResponse)
        );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(input.path, () => resolve());
  });
  await chmod(input.path, 0o660);
  return {
    close: async () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  };
}
