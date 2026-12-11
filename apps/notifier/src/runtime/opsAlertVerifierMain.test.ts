import { describe, expect, it } from 'vitest';

import { readSystemdVerifierListenFd } from './opsAlertVerifierMain.js';

describe('alert verifier socket activation', () => {
  it('accepts only the named systemd listener passed to this process', () => {
    expect(
      readSystemdVerifierListenFd(
        {
          LISTEN_PID: '4242',
          LISTEN_FDS: '1',
          LISTEN_FDNAMES: 'alert-recipient-verifier'
        },
        4242
      )
    ).toBe(3);
  });

  it('fails closed when the socket unit did not pass exactly the verifier listener', () => {
    for (const environment of [
      {},
      {
        LISTEN_PID: '4241',
        LISTEN_FDS: '1',
        LISTEN_FDNAMES: 'alert-recipient-verifier'
      },
      {
        LISTEN_PID: '4242',
        LISTEN_FDS: '2',
        LISTEN_FDNAMES: 'alert-recipient-verifier'
      },
      { LISTEN_PID: '4242', LISTEN_FDS: '1', LISTEN_FDNAMES: 'wrong-socket' }
    ]) {
      expect(() => readSystemdVerifierListenFd(environment, 4242)).toThrow(
        'NOTIFIER_ALERT_VERIFIER_SOCKET_UNAVAILABLE'
      );
    }
  });
});
