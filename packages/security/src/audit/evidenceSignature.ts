import { createHash, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto';

export type EvidenceSigningKey = KeyObject | string | Buffer;

export type SignedCanonicalEvidence = Readonly<{
  evidenceSha256: string;
  signature: string;
}>;

export function signCanonicalEvidence(
  canonicalPayload: string,
  privateKey: EvidenceSigningKey
): SignedCanonicalEvidence {
  const evidenceSha256 = createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
  const signature = sign(null, Buffer.from(evidenceSha256, 'utf8'), privateKey).toString('base64');
  return { evidenceSha256, signature };
}

export function verifyCanonicalEvidence(input: {
  canonicalPayload: string;
  evidenceSha256: string;
  signature: string;
  publicKey: EvidenceSigningKey;
}): boolean {
  const expectedHash = createHash('sha256').update(input.canonicalPayload, 'utf8').digest('hex');
  const expectedHashBuffer = Buffer.from(expectedHash, 'utf8');
  const actualHashBuffer = Buffer.from(input.evidenceSha256, 'utf8');
  if (
    expectedHashBuffer.length !== actualHashBuffer.length ||
    !timingSafeEqual(expectedHashBuffer, actualHashBuffer)
  ) {
    return false;
  }
  try {
    return verify(
      null,
      expectedHashBuffer,
      input.publicKey,
      Buffer.from(input.signature, 'base64')
    );
  } catch {
    return false;
  }
}
