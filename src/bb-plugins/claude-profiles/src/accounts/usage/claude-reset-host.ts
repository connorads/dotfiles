import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { claudeResetChecksSchema, claudeResetStateSchema } from './claude-reset.ts';

const cli = () => join(homedir(), 'src/bb-plugins/claude-profiles/bin/claude-reset');

/** The command owns the login token. This adapter passes only profile names and reads only its report. */
function run(args: string[], timeout: number, signal: AbortSignal): Promise<unknown> {
  const home = homedir();
  const path = [join(home, '.local/bin'), join(home, '.local/share/mise/shims'), join(home, '.nix-profile/bin'),
    `/etc/profiles/per-user/${basename(home)}/bin`, '/run/current-system/sw/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':');
  return new Promise((resolve, reject) => {
    execFile(cli(), args, { signal, cwd: home, timeout, maxBuffer: 64 * 1024, env: { ...process.env, PATH: path } }, (error, stdout, stderr) => {
      // The command prints one safe sentence when it refuses.
      if (error) reject(new Error(error.code === 1 && stderr.trim() ? stderr.trim() : 'Could not run claude-reset on this machine.'));
      else resolve(JSON.parse(stdout));
    });
  });
}

export async function setClaudeReset(command: 'status' | 'on' | 'off', profileId: string, signal: AbortSignal) {
  return claudeResetStateSchema.parse(await run([command, '--profile', profileId], 80_000, signal));
}

export async function checkClaudeResets(signal: AbortSignal) {
  // A machine without the command cannot have auto-reset on.
  if (!existsSync(cli())) return [];
  return claudeResetChecksSchema.parse(await run(['check'], 110_000, signal));
}
