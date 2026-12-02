import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, lstat, readFile, readlink, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareAntigravityProfile, antigravityLaunch, agyVersionProblem, verifiedAgyVersion } from './antigravity-profile.ts';

test('an isolated launch refuses absent profiles instead of using the default login', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agy-account-'));
  await assert.rejects(antigravityLaunch(home, 'secondary', '/bin/agy'), /Create this profile/);
});
test('profile creation is private and the launcher preserves workspace and excludes default credentials', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agy-account-'));
  const profile = await prepareAntigravityProfile(home, 'secondary');
  assert.equal((await lstat(profile)).mode & 0o777, 0o700);
  const launch = await antigravityLaunch(home, 'secondary', '/bin/agy');
  assert.equal(launch.env.HOME, join(profile, 'home'));
  assert.equal(launch.env.WSL_INTEROP, '1');
  assert.equal(launch.env.GOOGLE_API_KEY, undefined);
  assert.equal(launch.command, '/usr/bin/sandbox-exec');
  const policy = await readFile(launch.args[1]!, 'utf8');
  assert.match(policy, /com\.apple\.securityd/);
  assert.match(policy, /\/usr\/bin\/security/);
  assert.ok(policy.includes(join(home, '.gemini')));
  assert.equal(launch.args.at(-1), '/bin/agy');
});
test('prepareAntigravityProfile materialises AGENTS.md, skills and guard hooks from canonical sources', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agy-account-'));
  await mkdir(join(home, '.agents/skills/architecture'), { recursive: true });
  await mkdir(join(home, 'skills/verification'), { recursive: true });
  await symlink(join(home, 'skills/verification'), join(home, '.agents/skills/verification'));
  await mkdir(join(home, '.agents/skills/.system'), { recursive: true });
  await writeFile(join(home, '.agents/AGENTS.md'), '# Global rules\n');
  await mkdir(join(home, '.claude/hooks'), { recursive: true });
  await writeFile(join(home, '.claude/hooks/guard-antigravity.py'), '# guard\n');

  const profile = await prepareAntigravityProfile(home, 'secondary');
  const configDir = join(profile, 'home/.gemini/config');

  assert.equal(await readlink(join(configDir, 'AGENTS.md')), join(home, '.agents/AGENTS.md'));
  assert.equal(await readlink(join(configDir, 'skills/architecture')), join(home, '.agents/skills/architecture'));
  assert.equal(await readlink(join(configDir, 'skills/verification')), join(home, '.agents/skills/verification'));
  await assert.rejects(lstat(join(configDir, 'skills/.system')));

  const hooks = JSON.parse(await readFile(join(configDir, 'hooks.json'), 'utf8'));
  const cmd = hooks['safety-guards'].PreToolUse[0].hooks[0].command;
  assert.equal(cmd, `HOME='${home}' python3 '${join(home, '.claude/hooks/guard-antigravity.py')}'`);

  // Profile-owned real dirs survive re-prepare; removed canonical skills are pruned.
  await mkdir(join(configDir, 'skills/profile-local'), { recursive: true });
  await rm(join(home, '.agents/skills/architecture'), { recursive: true });
  await prepareAntigravityProfile(home, 'secondary');

  assert.equal((await lstat(join(configDir, 'skills/profile-local'))).isDirectory(), true);
  await assert.rejects(lstat(join(configDir, 'skills/architecture')));
  assert.equal(await readlink(join(configDir, 'skills/verification')), join(home, '.agents/skills/verification'));
});
test('prepareAntigravityProfile skips optional rules, skills and hooks when canonical sources are absent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agy-account-'));
  const profile = await prepareAntigravityProfile(home, 'secondary');
  const configDir = join(profile, 'home/.gemini/config');
  await assert.rejects(lstat(join(configDir, 'AGENTS.md')));
  await assert.rejects(lstat(join(configDir, 'hooks.json')));
});
test('account names cannot escape their root or impersonate Default', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agy-account-'));
  for (const id of ['../other', 'default', 'UPPER', '', 'a/b'])
    await assert.rejects(prepareAntigravityProfile(home, id));
});
test('only the verified agy release launches an isolated account', () => {
  assert.equal(agyVersionProblem(verifiedAgyVersion, verifiedAgyVersion), undefined);
});
test('a binary that drifted from a verified pin names the reinstall', () => {
  assert.match(agyVersionProblem('9.9.9', verifiedAgyVersion)!, /mise install --force --locked agy/);
});
test('a pin moved past the verified release asks for isolation checks', () => {
  assert.match(agyVersionProblem('9.9.9', '9.9.9')!, new RegExp(`needs verification with agy 9\\.9\\.9\\. Tested version: ${verifiedAgyVersion.replaceAll('.', '\\.')}`));
});
