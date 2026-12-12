import { describe, expect, it, vi } from 'vitest';
import {
  createTotpQrRenderer,
  registerDefaultPlatformTotpCommands,
  runPlatformTotpCli,
  type PlatformTotpService,
  type TotpTerminalIo
} from './platformTotpCli.js';

const pending = { pendingId: 'pending-1', otpauthUri: 'otpauth://totp/private-seed', expiresAt: new Date('2026-08-22T03:24:00.000Z') };
function fixture(isTty = true) {
  const output: string[] = [];
  const io: TotpTerminalIo = {
    isTty,
    showQr: vi.fn(async () => undefined),
    readCode: vi.fn(async () => '012345'),
    writeStatus: (code) => output.push(code)
  };
  const directory = { verifyAdminByAuthUid: vi.fn(async () => ({ active: true, isAdmin: true })) };
  const service: PlatformTotpService = {
    beginEnrollment: vi.fn(async () => pending),
    confirmEnrollment: vi.fn(async () => ({ factorGeneration: 3 }))
  };
  return { io, directory, service, output };
}

describe('Platform TOTP host CLI', () => {
  it('registers a dedicated rotate command', () => {
    const names: string[] = [];
    registerDefaultPlatformTotpCommands((name) => names.push(name));
    expect(names).toEqual(['totp-enroll', 'totp-reset', 'totp-rotate']);
  });

  it('refuses a non-TTY before starting enrollment or displaying the QR', async () => {
    const f = fixture(false);
    await expect(runPlatformTotpCli({ mode: 'enroll', authUid: 'platform-admin-1', ...f })).resolves.toBe(2);
    expect(f.service.beginEnrollment).not.toHaveBeenCalled();
    expect(f.io.showQr).not.toHaveBeenCalled();
    expect(f.output).toEqual([]);
  });

  it('checks current admin, renders the QR only through the terminal, and prints a safe status', async () => {
    const f = fixture();
    await expect(runPlatformTotpCli({ mode: 'enroll', authUid: 'platform-admin-1', ...f })).resolves.toBe(0);
    expect(f.directory.verifyAdminByAuthUid).toHaveBeenCalledWith('platform-admin-1');
    expect(f.service.beginEnrollment).toHaveBeenCalledWith(expect.objectContaining({
      authUid: 'platform-admin-1',
      mode: 'enroll',
      actor: expect.objectContaining({
        kind: 'ops_user',
        userId: `host-uid-${process.getuid()}`,
        sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/u)
      }),
      actorDisplay: `Host UID ${process.getuid()}`
    }));
    expect(f.io.showQr).toHaveBeenCalledWith(pending.otpauthUri);
    expect(f.service.confirmEnrollment).toHaveBeenCalledWith(expect.objectContaining({ pendingId: 'pending-1', authUid: 'platform-admin-1', code: '012345' }));
    expect(f.output).toEqual(['TOTP_ENROLLED']);
    expect(f.output.join(' ')).not.toContain('private-seed');
  });

  it('allows Google-only reset without asking for a password and keeps reset output secret-free', async () => {
    const f = fixture();
    await expect(runPlatformTotpCli({ mode: 'reset', authUid: 'platform-admin-1', ...f })).resolves.toBe(0);
    expect(f.service.beginEnrollment).toHaveBeenCalledWith(expect.objectContaining({ mode: 'reset' }));
    expect(f.io.readCode).toHaveBeenCalledTimes(1);
    expect(f.output).toEqual(['TOTP_ENROLLED']);
  });

  it('shows the new QR and reports rotation separately after a pending web request', async () => {
    const f = fixture();
    await expect(runPlatformTotpCli({ mode: 'rotate', authUid: 'platform-admin-1', ...f })).resolves.toBe(0);
    expect(f.service.beginEnrollment).toHaveBeenCalledWith(expect.objectContaining({ mode: 'rotate' }));
    expect(f.io.showQr).toHaveBeenCalledWith(pending.otpauthUri);
    expect(f.output).toEqual(['TOTP_ROTATED']);
  });


  it('sends the otpauth URI only to qrencode stdin, never to process arguments', async () => {
    const uri = 'otpauth://totp/EduTrack?secret=private-seed';
    let processArgs: string[] = [];
    let standardInput = '';
    let close: ((code: number | null) => void) | undefined;
    const renderer = createTotpQrRenderer(((command, args) => {
      expect(command).toBe('qrencode');
      processArgs = args;
      return {
        stdin: { end: (value) => { standardInput = value; close?.(0); } },
        once: (event, listener) => {
          if (event === 'close') close = listener;
          return undefined;
        }
      };
    }) as never);
    await renderer(uri);
    expect(processArgs).toEqual(['-t', 'ANSIUTF8']);
    expect(processArgs.join(' ')).not.toContain('private-seed');
    expect(standardInput).toBe(`${uri}\n`);
  });

  it('does not start when the Platform account is inactive or no longer admin', async () => {
    const f = fixture();
    f.directory.verifyAdminByAuthUid.mockResolvedValue({ active: true, isAdmin: false });
    await expect(runPlatformTotpCli({ mode: 'reset', authUid: 'platform-admin-1', ...f })).resolves.toBe(1);
    expect(f.service.beginEnrollment).not.toHaveBeenCalled();
    expect(f.io.showQr).not.toHaveBeenCalled();
    expect(f.output).toEqual(['PLATFORM_ADMIN_REQUIRED']);
  });
});
