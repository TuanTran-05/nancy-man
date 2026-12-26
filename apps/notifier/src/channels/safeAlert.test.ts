import { describe, expect, it } from 'vitest';

import { formatSafeAlert } from './safeAlert.js';

const alert = {
  severity: 'critical' as const,
  issueId: 'ISS_01K3ZABCDEF0123456789ABCDE',
  title: 'DATABASE_UNAVAILABLE',
  service: 'edutrack-api',
  release: 'unknown',
  occurrenceCount: 1,
  firstSeenAt: new Date('2026-08-22T08:00:00.000Z'),
  lastSeenAt: new Date('2026-08-22T08:02:00.000Z'),
  issueUrl: ''
};

describe('alert link after man is retired', () => {
  it('keeps the issue id and error code and prints no link when there is none', () => {
    const { text } = formatSafeAlert(alert);
    expect(text).toContain(alert.issueId);
    expect(text).toContain('DATABASE_UNAVAILABLE');
    expect(text).not.toContain('Open:');
  });

  it('drops a man link stored by an earlier release', () => {
    const { text } = formatSafeAlert({
      ...alert,
      issueUrl: `https://man.thienuy.edu.vn/issues/${alert.issueId}`
    });
    expect(text).not.toContain('man.thienuy');
    expect(text).not.toContain('Open:');
  });

  it('keeps a link that still works', () => {
    const issueUrl = 'https://vps.thienuy.edu.vn/admin/system/audit';
    expect(formatSafeAlert({ ...alert, issueUrl }).text).toContain(`Open: ${issueUrl}`);
  });
});
