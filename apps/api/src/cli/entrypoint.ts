import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Match Node's canonical module URL even when argv names the active-release symlink. */
export function isDirectEntrypoint(moduleUrl: string, argvPath: string | undefined): boolean {
  if (!argvPath) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(argvPath)).href;
  } catch {
    return false;
  }
}
