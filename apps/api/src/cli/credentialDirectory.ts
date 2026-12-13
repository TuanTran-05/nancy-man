import { isAbsolute } from 'node:path';

export class OpsCredentialDirectoryError extends Error {
  readonly code: string;

  constructor(code: 'OPS_CREDENTIALS_DIRECTORY_REQUIRED' | 'OPS_CREDENTIALS_DIRECTORY_NOT_ABSOLUTE') {
    super(code);
    this.name = 'OpsCredentialDirectoryError';
    this.code = code;
  }
}

/** systemd sets CREDENTIALS_DIRECTORY on transient services that use LoadCredential=. */
export function configureOpsSecretDirectory(
  environment: NodeJS.ProcessEnv = process.env
): string {
  const credentialsDirectory = environment.CREDENTIALS_DIRECTORY?.trim();
  if (!credentialsDirectory) {
    throw new OpsCredentialDirectoryError('OPS_CREDENTIALS_DIRECTORY_REQUIRED');
  }
  if (!isAbsolute(credentialsDirectory) || credentialsDirectory === '/') {
    throw new OpsCredentialDirectoryError('OPS_CREDENTIALS_DIRECTORY_NOT_ABSOLUTE');
  }
  environment.OPS_SECRET_DIRECTORY = credentialsDirectory;
  return credentialsDirectory;
}
