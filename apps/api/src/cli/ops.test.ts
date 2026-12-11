import { describe, expect, it } from 'vitest';

import { PostgresOpsAuditLedger } from '../modules/audit/postgresAuditLedger.js';
import { createFlagsCommand, OPS_FEATURE_FLAG_KEYS, createPostgresFlagStore } from './flags.js';
import { registerOpsCommand, runOpsCli } from './ops.js';

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) }
  };
}

describe('runOpsCli', () => {
  it('unknown command exits 2', async () => {
    const c = io();
    expect(await runOpsCli(['nope'], c.io)).toBe(2);
    expect(c.err.join('\n')).toContain('unknown command');
    expect(await runOpsCli([], c.io)).toBe(2);
  });

  it('registers the OM-2B status command by default and lists it in the usage', async () => {
    const c = io();
    expect(await runOpsCli(['nope'], c.io)).toBe(2);
    expect(c.err.join('\n')).toMatch(/usage: edutrack-ops <[^>]*\bstatus\b/u);
    const help = io();
    expect(await runOpsCli(['status', '--help'], help.io)).toBe(0);
  });

  it('dispatches registered commands with the remaining args (freeze status)', async () => {
    const seen: string[][] = [];
    registerOpsCommand('freeze', async (args) => {
      seen.push([...args]);
      return 0;
    });
    const c = io();
    expect(await runOpsCli(['freeze', 'status', '--live'], c.io)).toBe(0);
    expect(seen).toEqual([['status', '--live']]);
  });

  it('a throwing handler exits 1 without leaking the stack', async () => {
    registerOpsCommand('boom', async () => {
      throw new Error('secret detail');
    });
    const c = io();
    expect(await runOpsCli(['boom'], c.io)).toBe(1);
    expect(c.err.join('\n')).not.toContain('secret detail');
  });
});

describe('flags', () => {
  it('has the 15 registered keys', () => {
    expect(OPS_FEATURE_FLAG_KEYS).toHaveLength(15);
    expect(OPS_FEATURE_FLAG_KEYS).toContain('workflow_write');
  });

  it('flags set unknown key exits 2 and touches nothing', async () => {
    let touched = false;
    const run = createFlagsCommand({
      store: {
        list: async () => [],
        set: async () => {
          touched = true;
          return true;
        }
      }
    });
    const c = io();
    expect(await run(['set', 'not_a_flag', 'on', '--reason', 'canary'], c.io)).toBe(2);
    expect(await run(['set', 'workflow_write', 'maybe', '--reason', 'canary'], c.io)).toBe(2);
    expect(await run(['set', 'workflow_write', 'on'], c.io)).toBe(2);
    expect(touched).toBe(false);
  });

  it('flags list prints key and state', async () => {
    const run = createFlagsCommand({
      store: { list: async () => [{ key: 'console_read', enabled: true }], set: async () => true }
    });
    const c = io();
    expect(await run(['list'], c.io)).toBe(0);
    expect(c.out).toEqual(['console_read on']);
  });

  it('flags set writes flag and audit in one tx', async () => {
    const calls: Array<{ tx: number; sql: string; params: readonly unknown[] }> = [];
    let txCount = 0;
    const database = {
      query: async () => {
        throw new Error('outside tx');
      },
      transaction: async <T>(
        op: (db: {
          query: <R>(sql: string, p?: readonly unknown[]) => Promise<{ rows: R[] }>;
        }) => Promise<T>
      ) => {
        txCount += 1;
        const tx = txCount;
        return op({
          query: async <R>(sql: string, params: readonly unknown[] = []) => {
            calls.push({ tx, sql, params });
            if (/UPDATE ops_feature_flags/u.test(sql))
              return { rows: [{ key: 'workflow_write' }] as R[] };
            return { rows: [] as R[] };
          }
        });
      }
    };
    const store = createPostgresFlagStore({
      database,
      auditLedger: (tx) => new PostgresOpsAuditLedger({ database: { transaction: (op) => op(tx) } })
    });
    const run = createFlagsCommand({ store });
    const c = io();
    expect(await run(['set', 'workflow_write', 'on', '--reason', 'canary'], c.io)).toBe(0);
    expect(txCount).toBe(1);
    expect(calls.every((call) => call.tx === 1)).toBe(true);
    expect(calls.some((call) => /UPDATE ops_feature_flags/u.test(call.sql))).toBe(true);
    const insert = calls.find((call) => /INSERT INTO ops_audit_entries/u.test(call.sql));
    expect(insert).toBeTruthy();
    expect(insert!.params).toContain('flags.set');
    expect(JSON.stringify(insert!.params)).toContain('canary');
  });

  it('a flag row that does not exist (migration 0026 missing) exits 1', async () => {
    const database = {
      query: async () => ({ rows: [] }),
      transaction: async <T>(op: (db: { query: <R>() => Promise<{ rows: R[] }> }) => Promise<T>) =>
        op({ query: async <R>() => ({ rows: [] as R[] }) })
    };
    const run = createFlagsCommand({
      store: createPostgresFlagStore({
        database: database as never,
        auditLedger: (tx) =>
          new PostgresOpsAuditLedger({ database: { transaction: (op) => op(tx as never) } })
      })
    });
    const c = io();
    expect(await run(['set', 'workflow_write', 'on', '--reason', 'canary'], c.io)).toBe(1);
  });
});
