import type { CliIo } from './ops.js';

export type FreezeReleaseCandidate = Readonly<{ kind: 'active-release' }>;

export type OpsFreezeControl = Readonly<{
  set: (enabled: boolean, reason: string, actor: string) => Promise<void>;
  read: () => Promise<{
    enabled: boolean;
    activeReservations: number;
    fenceVerified: boolean;
  }>;
  preflight: (
    candidate: FreezeReleaseCandidate
  ) => Promise<{ allowed: boolean; reason?: string }>;
}>;

export type RunOpsFreezeCliInput = Readonly<{
  mode: 'on' | 'off';
  reason: string;
  operatorId: string;
  control: OpsFreezeControl;
  signal: AbortSignal;
}>;

const ACTIVE_RELEASE: FreezeReleaseCandidate = Object.freeze({ kind: 'active-release' });

function validReason(reason: string): boolean {
  return reason.trim().length >= 3 && reason.length <= 500;
}

function validActor(actor: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,79}$/u.test(actor);
}

function report(io: CliIo, message: string, code: number): number {
  io.stderr(message);
  return code;
}

export async function runOpsFreezeCli(input: RunOpsFreezeCliInput, io: CliIo): Promise<number> {
  if (!validReason(input.reason) || !validActor(input.operatorId)) {
    return report(io, 'invalid freeze reason or operator', 2);
  }
  if (input.signal.aborted) return report(io, 'freeze operation cancelled', 1);

  let preflight: Awaited<ReturnType<OpsFreezeControl['preflight']>>;
  try {
    preflight = await input.control.preflight(ACTIVE_RELEASE);
  } catch {
    return report(io, 'FREEZE_PREFLIGHT_UNKNOWN', 4);
  }
  if (!preflight.allowed) return report(io, preflight.reason || 'FREEZE_PREFLIGHT_REJECTED', 4);

  if (input.mode === 'off') {
    let state: Awaited<ReturnType<OpsFreezeControl['read']>>;
    try {
      state = await input.control.read();
    } catch {
      return report(io, 'FREEZE_STATE_UNKNOWN', 5);
    }
    if (!state.fenceVerified) return report(io, 'FREEZE_FENCE_MISSING', 3);
    if (state.activeReservations > 0) {
      return report(io, `${state.activeReservations} privileged reservations still open`, 1);
    }
  }

  try {
    await input.control.set(input.mode === 'on', input.reason.trim(), input.operatorId);
  } catch {
    // The flag may have changed even though the client lost the response. Keep the edge fence
    // fail-closed and never print a success line for an ambiguous write.
    return report(io, 'FREEZE_STATE_UNKNOWN', 5);
  }

  let state: Awaited<ReturnType<OpsFreezeControl['read']>>;
  try {
    state = await input.control.read();
  } catch {
    return report(io, 'FREEZE_STATE_UNKNOWN', 5);
  }
  if (!state.fenceVerified) return report(io, 'FREEZE_FENCE_MISSING', 3);
  if (state.enabled !== (input.mode === 'on')) return report(io, 'FREEZE_STATE_UNCONFIRMED', 5);

  if (input.mode === 'on') {
    io.stdout(`activeReservations=${state.activeReservations}`);
    return 0;
  }
  io.stdout('freeze off');
  return 0;
}

/** Checks the exact vps/man proxy blocks without logging or loading a production config here. */
export function verifyFreezeFenceConfig(config: string): boolean {
  const source = config.replace(/#[^\n]*/gu, '');
  const blocks: Array<{ names: string[]; proxy: boolean; include: boolean }> = [];
  const serverStart = /\bserver\s*\{/gu;
  while (serverStart.exec(source)) {
    let depth = 1;
    let end = serverStart.lastIndex;
    while (end < source.length && depth > 0) {
      const char = source[end++];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
    }
    if (depth !== 0) return false;
    const body = source.slice(serverStart.lastIndex, end - 1);
    const names = [...body.matchAll(/\bserver_name\s+([^;]+);/gu)].flatMap((entry) =>
      entry[1]!.trim().split(/\s+/u)
    );
    blocks.push({
      names,
      proxy: /\bproxy_pass\s+/u.test(body),
      include: /\binclude\s+\/etc\/nginx\/edutrack-freeze\.d\/\*\.conf\s*;/u.test(body)
    });
    serverStart.lastIndex = end;
  }

  const protectedBlocks = blocks.filter(
    (block) => block.proxy && block.names.some((name) => name === 'man.thienuy.edu.vn' || name === 'vps.thienuy.edu.vn')
  );
  return (
    protectedBlocks.some((block) => block.names.includes('vps.thienuy.edu.vn')) &&
    protectedBlocks.every((block) => block.include)
  );
}
