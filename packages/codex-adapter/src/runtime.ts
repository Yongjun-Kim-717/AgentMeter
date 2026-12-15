import { AppServerClient } from './client.ts';
import type { ClientOptions } from './client.ts';
import { findCodex, requireSupportedVersion } from './discovery.ts';

/** Prefer the documented native backend without changing persisted settings or permissions. */
export function appServerArgs(platform: NodeJS.Platform = process.platform): string[] {
  return [...(platform === 'win32' ? ['-c', 'features.prefer_mxc=true'] : []), 'app-server', '--listen', 'stdio://'];
}

export function createCodexClient(options: Omit<ClientOptions, 'command' | 'args'> = {}): AppServerClient {
  const binary = findCodex();
  requireSupportedVersion(binary);
  return new AppServerClient({ ...options, command: binary, args: appServerArgs() });
}
