import { describe, expect, it, vi } from 'vitest';

import { createStaffSessionVerifier } from './staffSessionVerifier.js';

describe('createStaffSessionVerifier (unit)', () => {
  it('maps the ops_bridge.verify_staff_session row', async () => {
    const deadline = new Date('2026-12-10T00:00:00Z');
    const query = vi.fn(async () => ({
      rows: [{ active: true, is_admin: true, deadline, must_change_password: false }]
    }));
    const verifier = createStaffSessionVerifier({ pool: { query } });
    expect(await verifier.verify('sess_1', 'uid_abc')).toEqual({
      active: true, isAdmin: true, deadline, mustChangePassword: false
    });
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/ops_bridge\.verify_staff_session\(\$1, \$2\)/u);
    expect(params).toEqual(['sess_1', 'uid_abc']);
  });

  it('returns null when the function returns no row', async () => {
    const verifier = createStaffSessionVerifier({ pool: { query: async () => ({ rows: [] }) } });
    expect(await verifier.verify('s', 'u')).toBeNull();
  });

  it('treats an unexpected shape as an error (fail closed => 503 upstream)', async () => {
    const verifier = createStaffSessionVerifier({
      pool: { query: async () => ({ rows: [{ active: 'yes', is_admin: true, deadline: null, must_change_password: false }] }) }
    });
    await expect(verifier.verify('s', 'u')).rejects.toThrow();
  });

  it('maps ops_bridge.read_system_gate and converts generation to bigint', async () => {
    const query = vi.fn(async () => ({
      rows: [{ freeze: false, maintenance_on: true, maintenance_generation: '5', session_pass_valid: true }]
    }));
    const verifier = createStaffSessionVerifier({ pool: { query } });
    expect(await verifier.readSystemGate('sess_1')).toEqual({
      freeze: false, maintenance_on: true, maintenance_generation: 5n, session_pass_valid: true
    });
    expect((query.mock.calls[0] as unknown as [string])[0]).toMatch(/ops_bridge\.read_system_gate\(\$1\)/u);
  });

  it('read_system_gate with no row fails closed (throws)', async () => {
    const verifier = createStaffSessionVerifier({ pool: { query: async () => ({ rows: [] }) } });
    await expect(verifier.readSystemGate('s')).rejects.toThrow();
  });
});
