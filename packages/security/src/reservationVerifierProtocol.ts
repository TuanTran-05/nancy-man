import { createHmac, timingSafeEqual } from 'node:crypto';

export type ReservationVerifierDecision = 'allowed' | 'denied' | 'unavailable';

export type ReservationVerifierUnsignedRequest = Readonly<{
  protocolVersion: 1;
  requestId: string;
  nonce: string;
  issuedAt: string;
  kind: 'config_apply';
  changeId: string;
  runId: string;
}> | Readonly<{
  protocolVersion: 1;
  requestId: string;
  nonce: string;
  issuedAt: string;
  kind: 'sql_mutation';
  executionId: string;
}>;

export type ReservationVerifierRequest = ReservationVerifierUnsignedRequest &
  Readonly<{ signature: string }>;

export type ReservationVerifierUnsignedResponse = Readonly<{
  protocolVersion: 1;
  requestId: string;
  decision: ReservationVerifierDecision;
}>;

export type ReservationVerifierResponse = ReservationVerifierUnsignedResponse &
  Readonly<{ signature: string }>;

export function signReservationVerifierMessage<T extends Record<string, unknown>>(
  unsigned: T,
  secret: string | Uint8Array
): T & { signature: string } {
  return {
    ...unsigned,
    signature: createHmac('sha256', secret).update(JSON.stringify(unsigned), 'utf8').digest('hex')
  };
}

export function verifyReservationVerifierMessage(
  value: unknown,
  secret: string | Uint8Array
): value is Record<string, unknown> & { signature: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.signature !== 'string' || !/^[a-f0-9]{64}$/u.test(record.signature)) return false;
  const { signature, ...unsigned } = record;
  const expected = Buffer.from(
    createHmac('sha256', secret).update(JSON.stringify(unsigned), 'utf8').digest('hex'),
    'utf8'
  );
  const actual = Buffer.from(signature, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
