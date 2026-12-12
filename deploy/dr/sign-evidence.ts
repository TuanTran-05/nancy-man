import { createHash } from 'node:crypto';

import type { DrillEvidence, UnsignedDrillEvidence } from './drill-scenarios.js';
import {
  signCanonicalEvidence,
  verifyCanonicalEvidence,
  type EvidenceSigningKey
} from '../../packages/security/src/audit/evidenceSignature.js';

type SigningKey = EvidenceSigningKey;

export function canonicalizeDrillEvidence(evidence: UnsignedDrillEvidence): string {
  return JSON.stringify({
    scenario: evidence.scenario,
    declaredAt: evidence.declaredAt,
    recoveryTarget: {
      timestamp: evidence.recoveryTarget.timestamp,
      walLsn: evidence.recoveryTarget.walLsn
    },
    lastRecoverableCommitAt: evidence.lastRecoverableCommitAt,
    readyAt: evidence.readyAt,
    measuredRpoSeconds: evidence.measuredRpoSeconds,
    measuredRtoSeconds: evidence.measuredRtoSeconds,
    sourceSystemId: evidence.sourceSystemId,
    targetSystemId: evidence.targetSystemId,
    verificationPassed: evidence.verificationPassed,
    operatorId: evidence.operatorId,
    toolReleaseSha: evidence.toolReleaseSha
  });
}

export function drillEvidenceSha256(evidence: UnsignedDrillEvidence): string {
  return createHash('sha256')
    .update(canonicalizeDrillEvidence(evidence), 'utf8')
    .digest('hex');
}

export function signDrillEvidence(
  evidence: UnsignedDrillEvidence,
  privateKey: SigningKey
): DrillEvidence {
  const signature = signCanonicalEvidence(canonicalizeDrillEvidence(evidence), privateKey);
  return Object.freeze({ ...evidence, ...signature });
}

export function verifyDrillEvidence(evidence: DrillEvidence, publicKey: SigningKey): boolean {
  const { evidenceSha256, signature, ...unsigned } = evidence;
  return verifyCanonicalEvidence({
    canonicalPayload: canonicalizeDrillEvidence(unsigned),
    evidenceSha256,
    signature,
    publicKey
  });
}
