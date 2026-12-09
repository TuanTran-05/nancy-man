import { randomUUID } from 'node:crypto';

import type { OpsPrincipalRef } from '../../../../../packages/contracts/src/opsPrincipal.js';

type Database = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};
type Status = 'acknowledged' | 'investigating' | 'resolved' | 'ignored';

/** man keeps passing `actorUserId`; vps (and new man callers) pass an `actor` principal. */
type ActorInput = { actorUserId: string } | { actor: OpsPrincipalRef };

type ActorColumns = {
  userId: string | null;
  kind: 'ops_user' | 'platform_staff';
  platformUid: string | null;
  sessionRef: string | null;
};

function actorColumns(input: ActorInput): ActorColumns {
  if ('actor' in input) {
    return input.actor.kind === 'platform_staff'
      ? {
          userId: null,
          kind: 'platform_staff',
          platformUid: input.actor.authUid,
          sessionRef: input.actor.sessionRef
        }
      : { userId: input.actor.userId, kind: 'ops_user', platformUid: null, sessionRef: null };
  }
  return { userId: input.actorUserId, kind: 'ops_user', platformUid: null, sessionRef: null };
}

export class PostgresIssueWorkflow {
  constructor(private readonly database: Database) {}

  async transition(input: { issueId: string; status: Status } & ActorInput): Promise<boolean> {
    const actor = actorColumns(input);
    const { rows } = await this.database.query<{ id: string }>(
      `WITH changed AS (
         UPDATE error_issues SET status = $3,
           acknowledged_at = CASE WHEN $3 = 'acknowledged' THEN now() ELSE acknowledged_at END,
           resolved_at = CASE WHEN $3 = 'resolved' THEN now() ELSE resolved_at END,
           ignored_at = CASE WHEN $3 = 'ignored' THEN now() ELSE ignored_at END
         WHERE id = $1 RETURNING id
       ) INSERT INTO error_issue_activity (
         id, issue_id, actor_user_id, actor_kind, actor_platform_uid, actor_session_ref,
         activity_type, occurred_at
       ) SELECT $4, id, $2, $5, $6, $7, $3, now() FROM changed RETURNING issue_id AS id`,
      [
        input.issueId,
        actor.userId,
        input.status,
        randomUUID(),
        actor.kind,
        actor.platformUid,
        actor.sessionRef
      ]
    );
    return rows.length === 1;
  }

  async assign(
    input: { issueId: string } & ActorInput &
      ({ assignedUserId: string | null } | { assignee: OpsPrincipalRef | null })
  ): Promise<boolean> {
    const actor = actorColumns(input);
    const activityId = randomUUID();
    const assignee: OpsPrincipalRef | null =
      'assignee' in input
        ? input.assignee
        : input.assignedUserId === null
          ? null
          : { kind: 'ops_user', userId: input.assignedUserId, sessionId: '' };
    const actorParameters = [actor.userId, actor.kind, actor.platformUid, actor.sessionRef];

    if (assignee === null) {
      const { rows } = await this.database.query<{ id: string }>(
        `WITH changed AS (
           UPDATE error_issues SET assigned_user_id = NULL, assigned_kind = 'ops_user',
             assigned_platform_uid = NULL, assigned_session_ref = NULL
           WHERE id = $1 AND (assigned_user_id IS NOT NULL OR assigned_platform_uid IS NOT NULL)
           RETURNING id
         ) INSERT INTO error_issue_activity (
           id, issue_id, actor_user_id, actor_kind, actor_platform_uid, actor_session_ref,
           activity_type, occurred_at
         ) SELECT $2, id, $3, $4, $5, $6, 'unassigned', now() FROM changed RETURNING issue_id AS id`,
        [input.issueId, activityId, ...actorParameters]
      );
      return rows.length === 1;
    }

    if (assignee.kind === 'platform_staff') {
      const { rows } = await this.database.query<{ id: string }>(
        `WITH active_assignee AS (
           SELECT identity.auth_uid FROM platform_staff_identities AS identity
           WHERE identity.auth_uid = $3
         ), changed AS (
           UPDATE error_issues SET assigned_user_id = NULL, assigned_kind = 'platform_staff',
             assigned_platform_uid = $3, assigned_session_ref = $4
           WHERE id = $1 AND EXISTS (SELECT 1 FROM active_assignee)
           RETURNING id
         ) INSERT INTO error_issue_activity (
           id, issue_id, actor_user_id, actor_kind, actor_platform_uid, actor_session_ref,
           activity_type, occurred_at, metadata
         ) SELECT $2, id, $5, $6, $7, $8, 'assigned', now(),
                  jsonb_build_object('assignedKind', 'platform_staff', 'assignedPlatformUid', $3::text)
           FROM changed RETURNING issue_id AS id`,
        [input.issueId, activityId, assignee.authUid, assignee.sessionRef, ...actorParameters]
      );
      return rows.length === 1;
    }

    const { rows } = await this.database.query<{ id: string }>(
      `WITH active_assignee AS (
         SELECT user_record.id
         FROM ops_users AS user_record
         WHERE user_record.id = $3 AND user_record.status = 'active'
       ), changed AS (
         UPDATE error_issues SET assigned_user_id = $3, assigned_kind = 'ops_user',
           assigned_platform_uid = NULL, assigned_session_ref = NULL
         WHERE id = $1 AND EXISTS (SELECT 1 FROM active_assignee)
         RETURNING id
       ) INSERT INTO error_issue_activity (
         id, issue_id, actor_user_id, actor_kind, actor_platform_uid, actor_session_ref,
         activity_type, occurred_at, metadata
       ) SELECT $2, id, $4, $5, $6, $7, 'assigned', now(), jsonb_build_object('assignedUserId', $3::text)
         FROM changed RETURNING issue_id AS id`,
      [input.issueId, activityId, assignee.userId, ...actorParameters]
    );
    return rows.length === 1;
  }

  async comment(input: { issueId: string; comment: string } & ActorInput): Promise<boolean> {
    const comment = input.comment.trim();
    if (comment.length < 1 || comment.length > 2_000) return false;
    const actor = actorColumns(input);
    const { rows } = await this.database.query<{ id: string }>(
      `WITH existing_issue AS (
         SELECT id FROM error_issues WHERE id = $1
       ) INSERT INTO error_issue_activity (
         id, issue_id, actor_user_id, actor_kind, actor_platform_uid, actor_session_ref,
         activity_type, occurred_at, comment
       ) SELECT $3, id, $2, $5, $6, $7, 'commented', now(), $4 FROM existing_issue RETURNING issue_id AS id`,
      [
        input.issueId,
        actor.userId,
        randomUUID(),
        comment,
        actor.kind,
        actor.platformUid,
        actor.sessionRef
      ]
    );
    return rows.length === 1;
  }
}
