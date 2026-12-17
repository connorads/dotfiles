import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityLaunch, prepareAntigravityProfile, verifiedAgyVersion } from './antigravity-profile.ts';

// Stand-in isolation check for a new agy release. It runs the real launcher
// sandbox against a throwaway profile root, so it needs no sign-in and never
// touches a real isolated profile.
async function logsUnder(dir: string): Promise<string> {
  let text = '';
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith('.log'))
      text += await readFile(join(entry.parentPath, entry.name), 'utf8');
  }
  return text;
}

try {
  if (process.platform !== 'darwin') throw new Error('Isolated Antigravity profiles are verified on macOS only.');
  const home = homedir();
  const version = process.argv[2]
    ?? execFileSync('mise', ['-C', home, 'current', 'agy'], { encoding: 'utf8', timeout: 10_000 }).trim();
  let installDir: string;
  try {
    installDir = execFileSync('mise', ['-C', home, 'where', `agy@${version}`], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error(`agy ${version} is not installed. Install it first: mise install agy@${version}`);
  }
  const executable = join(installDir, 'agy');
  const root = await mkdtemp(join(tmpdir(), 'agy-isolation-check-'));
  const id = 'isolation-check';
  const profile = await prepareAntigravityProfile(home, id, root);
  const launch = await antigravityLaunch(home, id, executable, root);
  const run = spawnSync(launch.command, [...launch.args, 'models'], {
    env: { ...launch.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', BROWSER: '/usr/bin/false' },
    cwd: root, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = await logsUnder(join(profile, 'home/.gemini/antigravity-cli'));
  const checks = [
    { name: 'sees no existing login', ok: run.status !== 0 && /sign in/iu.test(run.stderr) },
    { name: 'cannot reach the Keychain', ok: /OS credential manager unavailable/u.test(logs) },
    { name: 'stores secrets inside the profile', ok: logs.includes(`Using file-based secret storage at ${profile}/`) },
  ];
  console.log(`agy ${version} isolation stand-in (verified: ${verifiedAgyVersion})`);
  for (const check of checks) console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.name}`);
  if (/WSL environment detected/u.test(logs)) console.log('INFO  WSL_INTEROP still selects file token storage');
  console.log(`Profile root: ${root}`);
  if (checks.every(check => check.ok)) {
    console.log('Next: set verifiedAgyVersion, then run the live checks in the README.');
  } else {
    console.log(`agy exit ${run.status}: ${run.stderr.trim().slice(0, 400)}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Isolation check failed.');
  process.exitCode = 1;
}
