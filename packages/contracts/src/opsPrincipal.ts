/** Principal namespace for actors: a man (ops) account or a vps (Platform) staff session. */
export type OpsPrincipalRef =
  | { kind: 'platform_staff'; authUid: string; sessionRef: string }
  | { kind: 'ops_user'; userId: string; sessionId: string };
