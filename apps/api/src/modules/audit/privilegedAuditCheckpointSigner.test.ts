import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { signCanonicalEvidence, verifyCanonicalEvidence } from '../../../../../packages/security/src/audit/evidenceSignature.js';
import { createPrivilegedAuditCheckpointSigner } from './privilegedAuditCheckpointSigner.js';

describe('U6 checkpoint signer', () => {
  it('uses the existing Ed25519-over-SHA256 evidence format and fails closed on key mismatch', async () => {
    const keys = generateKeyPairSync('ed25519');
    const privateKeyPem = keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const signer = createPrivilegedAuditCheckpointSigner({
      keyId: 'ops-u6-test-key-v1',
      privateKeyPem
    });
    const payload = '{"checkpoint":"fixture"}';
    const signature = await signer.sign(payload);
    const generic = signCanonicalEvidence(payload, keys.privateKey);

    expect(signature.signature).toBe(generic.signature);
    await expect(
      signer.verify({ canonicalPayload: payload, ...signature })
    ).resolves.toBe(true);
    await expect(
      signer.verify({ canonicalPayload: `${payload} `, ...signature })
    ).resolves.toBe(false);
    await expect(
      signer.verify({ canonicalPayload: payload, ...signature, keyId: 'other-key-v1' })
    ).resolves.toBe(false);
    expect(
      verifyCanonicalEvidence({
        canonicalPayload: payload,
        evidenceSha256: generic.evidenceSha256,
        signature: generic.signature,
        publicKey: keys.publicKey
      })
    ).toBe(true);
  });

  it('rejects invalid key identifiers and malformed private keys', () => {
    expect(() =>
      createPrivilegedAuditCheckpointSigner({ keyId: 'bad key', privateKeyPem: 'invalid' })
    ).toThrow('PRIVILEGED_AUDIT_SIGNER_KEY_ID_INVALID');
    expect(() =>
      createPrivilegedAuditCheckpointSigner({ keyId: 'ops-u6-test-key-v1', privateKeyPem: 'invalid' })
    ).toThrow('PRIVILEGED_AUDIT_SIGNER_KEY_INVALID');
  });
});
