export type SqlWorkerActor = {
  userId: string;
  sessionId: string;
  role: 'ops_viewer' | 'ops_maintainer' | 'ops_owner';
};

export type PlatformSqlWorkerActor = {
  kind: 'platform_staff';
  authUid: string;
  sessionRef: string;
  capability: 'database_read' | 'database_pii' | 'sql_read_preview';
  targetId?: 'edutrack_production' | 'ops';
};

export type WorkerCommandV1 = {
  protocolVersion: 1;
  commandId: string;
  issuedAt: string;
  nonce: string;
  actor: SqlWorkerActor;
  kind:
    | 'schema.read'
    | 'sql.classify'
    | 'sql.classifyMutation'
    | 'sql.previewRead'
    | 'sql.previewMutation'
    | 'sql.cancel'
    | 'database.targets'
    | 'database.schema'
    | 'database.rows'
    | 'database.relatedRows';
  payload: unknown;
  signature: string;
};
export type PlatformWorkerCommand = {
  protocolVersion: 2;
  commandId: string;
  issuedAt: string;
  nonce: string;
  actor: PlatformSqlWorkerActor;
  kind: 'database.targets' | 'database.schema' | 'database.rows' | 'database.relatedRows' | 'sql.previewRead';
  payload: unknown;
  signature: string;
};

export type WorkerCommand = WorkerCommandV1 | PlatformWorkerCommand;

export type WorkerResponseV1 =
  | { protocolVersion: 1; commandId: string; ok: true; result: unknown }
  | {
      protocolVersion: 1;
      commandId: string;
      ok: false;
      error: { code: string; safeMessage: string; eventId?: string };
    };

export type WorkerResponseV2 =
  | { protocolVersion: 2; commandId: string; ok: true; result: unknown }
  | {
      protocolVersion: 2;
      commandId: string;
      ok: false;
      error: { code: string; safeMessage: string; eventId?: string };
    };

export type WorkerResponse = WorkerResponseV1 | WorkerResponseV2;
