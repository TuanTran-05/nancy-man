import type { OpsPrincipalRef } from './opsPrincipal.js';

export type GrantCapability =
  | 'variables_reveal'
  | 'variables_apply'
  | 'database_pii'
  | 'sql_read_preview'
  | 'sql_write';

export type GrantSubject = {
  capability: GrantCapability;
  targetKey: string;
  subjectDigest: string;
};

export type GrantView = {
  grantId: string;
  expiresAt: string;
  subject: GrantSubject;
  reusable: boolean;
};

export type StaffOpsContext = {
  principal: Extract<OpsPrincipalRef, { kind: 'platform_staff' }>;
  sid: string;
  deadline: Date;
  maintenanceGeneration: bigint;
  requestId: string;
};
