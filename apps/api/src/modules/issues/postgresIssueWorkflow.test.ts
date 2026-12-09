import { describe, expect, it } from 'vitest';
import { PostgresIssueWorkflow } from './postgresIssueWorkflow.js';
describe('PostgresIssueWorkflow', () => {
  it('updates status and appends immutable activity atomically', async () => {
    const queries: string[] = [];
    const workflow = new PostgresIssueWorkflow({
      query: async <T>(sql: string) => {
        queries.push(sql);
        return { rows: [{ id: 'issue' }] as T[] };
      }
    });
    await expect(
      workflow.transition({ issueId: 'issue', actorUserId: 'actor', status: 'resolved' })
    ).resolves.toBe(true);
    expect(queries[0]).toContain('WITH changed');
    expect(queries[0]).toContain('error_issue_activity');
  });

  it('assigns an active operator and appends an assignment activity in one statement', async () => {
    const queries: string[] = [];
    const workflow = new PostgresIssueWorkflow({
      query: async <T>(sql: string) => {
        queries.push(sql);
        return { rows: [{ id: 'issue' }] as T[] };
      }
    });

    await expect(
      workflow.assign({ issueId: 'issue', actorUserId: 'actor', assignedUserId: 'maintainer' })
    ).resolves.toBe(true);
    expect(queries[0]).toContain("user_record.status = 'active'");
    expect(queries[0]).toContain("'assigned'");
    expect(queries[0]).toContain('error_issue_activity');
  });

  it('adds a bounded investigation comment as append-only issue activity', async () => {
    const queries: string[] = [];
    const workflow = new PostgresIssueWorkflow({
      query: async <T>(sql: string) => {
        queries.push(sql);
        return { rows: [{ id: 'issue' }] as T[] };
      }
    });

    await expect(
      workflow.comment({
        issueId: 'issue',
        actorUserId: 'actor',
        comment: 'Reproduced on release 123.'
      })
    ).resolves.toBe(true);
    expect(queries[0]).toContain("'commented'");
    expect(queries[0]).toContain('error_issue_activity');
  });
});

describe('PostgresIssueWorkflow dual principal (OM-13)', () => {
  const staff = { kind: 'platform_staff', authUid: 'uid_abc', sessionRef: 's'.repeat(64) } as const;
  const capture = () => {
    const calls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const workflow = new PostgresIssueWorkflow({
      query: async <T>(sql: string, parameters: readonly unknown[] = []) => {
        calls.push({ sql, parameters });
        return { rows: [{ id: 'issue' }] as T[] };
      }
    });
    return { calls, workflow };
  };

  it('transition by platform_staff writes actor_platform_uid and session_ref', async () => {
    const { calls, workflow } = capture();
    await expect(
      workflow.transition({ issueId: 'issue', actor: staff, status: 'resolved' })
    ).resolves.toBe(true);
    expect(calls[0]!.sql).toContain('actor_kind');
    expect(calls[0]!.sql).toContain('actor_platform_uid');
    expect(calls[0]!.sql).toContain('actor_session_ref');
    expect(calls[0]!.parameters).toEqual(
      expect.arrayContaining(['platform_staff', 'uid_abc', 's'.repeat(64)])
    );
  });

  it('transition by an ops_user principal writes actor_user_id with kind ops_user and no session ref', async () => {
    const { calls, workflow } = capture();
    await workflow.transition({
      issueId: 'issue',
      actor: { kind: 'ops_user', userId: 'user-1', sessionId: 'sess-1' },
      status: 'acknowledged'
    });
    expect(calls[0]!.parameters).toEqual(expect.arrayContaining(['user-1', 'ops_user']));
    expect(calls[0]!.parameters).not.toContain('sess-1');
  });

  it('keeps the legacy actorUserId overload writing an ops_user row', async () => {
    const { calls, workflow } = capture();
    await workflow.transition({ issueId: 'issue', actorUserId: 'user-1', status: 'resolved' });
    expect(calls[0]!.parameters).toEqual(expect.arrayContaining(['user-1', 'ops_user']));
  });

  it('comment by platform_staff records the platform principal', async () => {
    const { calls, workflow } = capture();
    await expect(
      workflow.comment({ issueId: 'issue', actor: staff, comment: 'seen' })
    ).resolves.toBe(true);
    expect(calls[0]!.parameters).toEqual(expect.arrayContaining(['platform_staff', 'uid_abc']));
  });

  it('assign accepts a platform_staff assignee checked against platform_staff_identities', async () => {
    const { calls, workflow } = capture();
    await expect(
      workflow.assign({ issueId: 'issue', actor: staff, assignee: staff })
    ).resolves.toBe(true);
    expect(calls[0]!.sql).toContain('platform_staff_identities');
    expect(calls[0]!.sql).toContain('assigned_platform_uid');
    expect(calls[0]!.sql).toContain('assigned_kind');
  });

  it('assign(null) unassigns and resets the assignee principal to ops_user/NULL', async () => {
    const { calls, workflow } = capture();
    await workflow.assign({ issueId: 'issue', actor: staff, assignee: null });
    expect(calls[0]!.sql).toContain("assigned_kind = 'ops_user'");
    expect(calls[0]!.sql).toContain('assigned_platform_uid = NULL');
    expect(calls[0]!.sql).toContain("'unassigned'");
  });

  it('legacy assign overload still checks ops_users', async () => {
    const { calls, workflow } = capture();
    await workflow.assign({ issueId: 'issue', actorUserId: 'a', assignedUserId: 'm' });
    expect(calls[0]!.sql).toContain("user_record.status = 'active'");
  });
});
