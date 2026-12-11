import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';

import {
  signReservationVerifierMessage,
  verifyReservationVerifierMessage,
  type ReservationVerifierDecision,
  type ReservationVerifierUnsignedRequest
} from '../../../../packages/security/src/reservationVerifierProtocol.js';

const MAX_RESPONSE_BYTES = 8_192;

export function createConfigApplyReservationVerifier(input: {
  socketPath: string;
  secret: string | Uint8Array;
  timeoutMs?: number;
  now?: () => Date;
}): (reservation: { changeId: string; runId: string }) => Promise<ReservationVerifierDecision> {
  const timeoutMs = input.timeoutMs ?? 1_500;
  return async ({ changeId, runId }) => {
    const unsigned: ReservationVerifierUnsignedRequest = {
      protocolVersion: 1,
      requestId: randomUUID(),
      nonce: randomUUID(),
      issuedAt: (input.now ?? (() => new Date()))().toISOString(),
      kind: 'config_apply',
      changeId,
      runId
    };
    const request = signReservationVerifierMessage(
      unsigned as unknown as Record<string, unknown>,
      input.secret
    );
    return new Promise((resolveDecision) => {
      const socket = createConnection(input.socketPath);
      let settled = false;
      let response = '';
      const finish = (decision: ReservationVerifierDecision): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolveDecision(decision);
      };
      const timer = setTimeout(() => finish('unavailable'), timeoutMs);
      timer.unref?.();
      socket.once('connect', () => socket.end(`${JSON.stringify(request)}\n`));
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        response += chunk;
        if (Buffer.byteLength(response, 'utf8') > MAX_RESPONSE_BYTES) return finish('unavailable');
        const newline = response.indexOf('\n');
        if (newline < 0) return;
        try {
          const parsed = JSON.parse(response.slice(0, newline)) as unknown;
          if (
            !verifyReservationVerifierMessage(parsed, input.secret) ||
            parsed.protocolVersion !== 1 ||
            parsed.requestId !== unsigned.requestId ||
            !['allowed', 'denied', 'unavailable'].includes(String(parsed.decision))
          ) {
            return finish('unavailable');
          }
          finish(parsed.decision as ReservationVerifierDecision);
        } catch {
          finish('unavailable');
        }
      });
      socket.once('error', () => finish('unavailable'));
      socket.once('end', () => finish('unavailable'));
      socket.once('close', () => finish('unavailable'));
    });
  };
}
