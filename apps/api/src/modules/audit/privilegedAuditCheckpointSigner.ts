import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';

import {
  signCanonicalEvidence,
  verifyCanonicalEvidence
} from '../../../../../packages/security/src/audit/evidenceSignature.js';
import type { PrivilegedAuditRetentionPorts } from './privilegedAuditRetention.js';

const KEY_ID = /^[A-Za-z0-9._:-]{1,128}$/u;

/** Uses the same Ed25519-over-SHA256 signing format as deploy/dr/sign-evidence.ts. */
export function createPrivilegedAuditCheckpointSigner(input: {
  keyId: string;
  privateKeyPem: string | Buffer;
}): Pick<PrivilegedAuditRetentionPorts, 'sign' | 'verify'> {
  if (!KEY_ID.test(input.keyId)) throw new Error('PRIVILEGED_AUDIT_SIGNER_KEY_ID_INVALID');
  let privateKey;
  try {
    privateKey = createPrivateKey(input.privateKeyPem);
  } catch {
    throw new Error('PRIVILEGED_AUDIT_SIGNER_KEY_INVALID');
  }
  const publicKey = createPublicKey(privateKey);
  return {
    sign: async (canonicalPayload) => ({
      keyId: input.keyId,
      signature: signCanonicalEvidence(canonicalPayload, privateKey).signature
    }),
    verify: async ({ canonicalPayload, keyId, signature }) => {
      if (keyId !== input.keyId) return false;
      const evidenceSha256 = createHash('sha256')
        .update(canonicalPayload, 'utf8')
        .digest('hex');
      return verifyCanonicalEvidence({
        canonicalPayload,
        evidenceSha256,
        signature,
        publicKey
      });
    }
  };
}
