import { join } from 'node:path';

export const DEFAULT_PROFILE = 'default';

/**
 * Where a Claude profile's config, state and credentials live.
 * - `default`: Claude Code's native account (`CLAUDE_CONFIG_DIR` unset, un-suffixed Keychain
 *   service, `<homeDir>/.claude.json`, synced bundles under `<stateDir>`).
 * - `named`: An isolated `CLAUDE_CONFIG_DIR` under `<profilesRoot>/<name>` with a hash-suffixed
 *   Keychain service.
 */
export type ProfileLocation =
  | { readonly kind: 'default'; readonly homeDir: string; readonly stateDir: string }
  | { readonly kind: 'named'; readonly configDir: string };

export function resolveProfileLocation(
  profile: string,
  roots: { readonly profilesRoot: string; readonly homeDir: string },
): ProfileLocation {
  if (profile === DEFAULT_PROFILE) {
    return { kind: 'default', homeDir: roots.homeDir, stateDir: join(roots.homeDir, '.claude') };
  }
  return { kind: 'named', configDir: join(roots.profilesRoot, profile) };
}

/** Applies a profile's `CLAUDE_CONFIG_DIR` policy to a child process environment. */
export function applyProfileEnv(env: NodeJS.ProcessEnv, location: ProfileLocation): NodeJS.ProcessEnv {
  if (location.kind === 'named') {
    env.CLAUDE_CONFIG_DIR = location.configDir;
  } else {
    delete env.CLAUDE_CONFIG_DIR;
  }
  return env;
}
