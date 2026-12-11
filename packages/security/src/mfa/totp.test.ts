import { TOTP } from 'otpauth';
import { describe, expect, it } from 'vitest';

import {
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  matchTotpTimeStep,
  verifyTotp
} from './totp.js';

const key = Buffer.alloc(32, 7);
const timestamp = Date.parse('2026-08-22T03:14:00.000Z');

describe('TOTP MFA', () => {
  it('encrypts the secret before storage and accepts only the current plus or minus one time step', () => {
    const secret = generateTotpSecret();
    const encrypted = encryptTotpSecret(secret, key);
    const token = new TOTP({ secret }).generate({ timestamp });

    expect(encrypted).not.toContain(secret);
    expect(decryptTotpSecret(encrypted, key)).toBe(secret);
    expect(verifyTotp({ encryptedSecret: encrypted, encryptionKey: key, token, timestamp })).toBe(
      true
    );

    const priorToken = new TOTP({ secret }).generate({ timestamp: timestamp - 30_000 });
    expect(
      verifyTotp({ encryptedSecret: encrypted, encryptionKey: key, token: priorToken, timestamp })
    ).toBe(true);

    const staleToken = new TOTP({ secret }).generate({ timestamp: timestamp - 60_000 });
    expect(
      verifyTotp({ encryptedSecret: encrypted, encryptionKey: key, token: staleToken, timestamp })
    ).toBe(false);
  });

  it('returns the exact matched time step for replay fencing', () => {
    const secret = generateTotpSecret();
    const encryptedSecret = encryptTotpSecret(secret, key);
    const currentStep = Math.floor(timestamp / 30_000);
    const currentToken = new TOTP({ secret }).generate({ timestamp });
    const previousToken = new TOTP({ secret }).generate({ timestamp: timestamp - 30_000 });
    const staleToken = new TOTP({ secret }).generate({ timestamp: timestamp - 60_000 });

    expect(
      matchTotpTimeStep({ encryptedSecret, encryptionKey: key, token: currentToken, now: new Date(timestamp) })
    ).toBe(currentStep);
    expect(
      matchTotpTimeStep({ encryptedSecret, encryptionKey: key, token: previousToken, now: new Date(timestamp) })
    ).toBe(currentStep - 1);
    expect(
      matchTotpTimeStep({ encryptedSecret, encryptionKey: key, token: staleToken, now: new Date(timestamp) })
    ).toBeNull();
  });
});
