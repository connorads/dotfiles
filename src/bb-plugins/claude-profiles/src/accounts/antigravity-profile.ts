import { mkdir, lstat, stat, chmod, writeFile, utimes, readdir, symlink, unlink, readlink } from 'node:fs/promises';
import { join } from 'node:path';

// Isolation relies on undocumented agy storage behaviour, so only a release checked
// by hand may launch. mise tracks agy latest, so a new release stops isolated
// launches until it is re-verified.
export const verifiedAgyVersion = '1.5.30';
export function agyVersionProblem(installed: string, pinned: string) {
  if (installed === verifiedAgyVersion) return undefined;
  if (pinned === verifiedAgyVersion)
    return `agy ${installed} replaced the pinned ${pinned} binary. Reinstall it with: mise install --force --locked agy`;
  return `Isolated authentication needs verification with agy ${installed}. Tested version: ${verifiedAgyVersion}. `
    + `Run ~/src/bb-plugins/claude-profiles/bin/agy-isolation-check ${installed}, then follow the claude-profiles README.`;
}
const accountName = /^[a-z][a-z0-9-]{0,31}$/u;
export const antigravityProfilesRoot = (home: string) => join(home, '.local/share/agy-profiles');
export function antigravityProfilePath(home: string, id: string, root = antigravityProfilesRoot(home)) {
  if (!accountName.test(id) || id === 'default') throw new Error('Use a lowercase account name other than default.');
  return join(root, id);
}
async function directory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Account directories must be real directories.');
}
async function statOrNull(path: string) {
  try { return await stat(path); } catch { return null; }
}
async function lstatOrNull(path: string) {
  try { return await lstat(path); } catch { return null; }
}
async function linkManaged(source: string, target: string) {
  const existing = await lstatOrNull(target);
  if (existing) {
    if (!existing.isSymbolicLink()) return;
    if (await readlink(target) === source) return;
    await unlink(target);
  }
  await symlink(source, target);
}
const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function materialiseAntigravityConfig(home: string, profileHome: string) {
  const configDir = join(profileHome, '.gemini/config');
  await mkdir(configDir, { recursive: true, mode: 0o700 });

  const agentsFile = join(home, '.agents/AGENTS.md');
  if ((await statOrNull(agentsFile))?.isFile())
    await linkManaged(agentsFile, join(configDir, 'AGENTS.md'));

  const sourceSkills = join(home, '.agents/skills');
  if ((await statOrNull(sourceSkills))?.isDirectory()) {
    const targetSkills = join(configDir, 'skills');
    await mkdir(targetSkills, { recursive: true, mode: 0o700 });
    const liveSkills = new Set<string>();
    for (const name of await readdir(sourceSkills)) {
      if (name.startsWith('.')) continue;
      const source = join(sourceSkills, name);
      if (!(await statOrNull(source))?.isDirectory()) continue;
      liveSkills.add(name);
      await linkManaged(source, join(targetSkills, name));
    }
    for (const name of await readdir(targetSkills)) {
      if (liveSkills.has(name)) continue;
      const target = join(targetSkills, name);
      if (!(await lstatOrNull(target))?.isSymbolicLink()) continue;
      const dest = await readlink(target);
      if (dest.startsWith(`${sourceSkills}/`)) await unlink(target);
    }
  }

  const guardLauncher = join(home, '.local/bin/agent-guard');
  if ((await statOrNull(guardLauncher))?.isFile()) {
    const hooks = {
      'safety-guards': {
        PreToolUse: [
          {
            matcher: 'run_command|read_file|write_file|edit_file',
            hooks: [
              {
                type: 'command',
                command: `HOME=${shQuote(home)} ${shQuote(guardLauncher)} antigravity`,
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    await writeFile(join(configDir, 'hooks.json'), `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
  }
}

export async function prepareAntigravityProfile(home: string, id: string, root = antigravityProfilesRoot(home)) {
  const profile = antigravityProfilePath(home, id, root);
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await directory(profile);
  await chmod(profile, 0o700);
  const cache = join(profile, 'home/.gemini/antigravity-cli/cache');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const profileHome = join(profile, 'home');
  await directory(profileHome);
  const marker = join(cache, 'antigravity-keyring-unavailable');
  await writeFile(marker, 'file-session\n', { mode: 0o600 });
  // The native fallback expires its negative Keychain cache by modification time.
  const future = new Date(Date.now() + 10 * 365 * 86400_000);
  await utimes(marker, future, future);
  await materialiseAntigravityConfig(home, profileHome);
  return profile;
}

export async function antigravityLaunch(home: string, id: string, executable: string, root = antigravityProfilesRoot(home)) {
  const profile = antigravityProfilePath(home, id, root);
  try { await directory(profile); await directory(join(profile, 'home')); }
  catch { throw new Error(`Create this profile first: agy-profile create ${id}`); }
  await prepareAntigravityProfile(home, id, root);
  const others = (await readdir(root)).filter(name => name !== id).map(name => join(root, name));
  const blocked = [join(home, 'Library/Keychains'), '/Library/Keychains', join(home, '.gemini'), ...others];
  const policy = join(profile, 'keychain-block.sb');
  await writeFile(policy, `(version 1)\n(allow default)\n`
    + `(deny process-exec (literal "/usr/bin/security"))\n`
    + `(deny file-read* file-write* ${blocked.map(path => `(subpath ${JSON.stringify(path)})`).join(' ')})\n`
    + `(deny mach-lookup (global-name "com.apple.securityd"))\n`, { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(profile, 'home'), WSL_INTEROP: '1', AGY_SWAP_SKIP_SYNC: '1' };
  for (const key of ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'])
    delete env[key];
  return { command: '/usr/bin/sandbox-exec', args: ['-f', policy, executable], env };
}
