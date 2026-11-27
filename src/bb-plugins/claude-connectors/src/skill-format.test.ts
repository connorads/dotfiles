import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeTextFile, extractPluginArchive, extractStandaloneArchive, formatSkillsInstruction,
  parseSkillFrontmatter, resolveSkillFilePath, resolveSkillQuery, safeDirSegment, type SkillSummary,
} from './skill-format.ts';

test('parseSkillFrontmatter parses single-line, quoted, folded, literal, and disable flags', () => {
  const folded = [
    '---',
    'name: "code-review"',
    'description: >',
    '  Review pull requests against',
    '  house engineering standards.',
    'disable-model-invocation: false',
    '---',
    '# Body',
  ].join('\n');
  assert.deepEqual(parseSkillFrontmatter(folded), {
    name: 'code-review',
    description: 'Review pull requests against house engineering standards.',
    disableModelInvocation: false,
  });

  const disabled = '---\nname: secret-helper\ndescription: Internal\ndisable-model-invocation: true\n---\n';
  assert.equal(parseSkillFrontmatter(disabled).disableModelInvocation, true);

  const literal = '---\nname: guide\ndescription: |\n  Line one\n  Line two\n---\n';
  assert.equal(parseSkillFrontmatter(literal).description, 'Line one\n  Line two');
});

test('extractPluginArchive preserves full bundle files, strips single wrapper, and skips disabled skills', () => {
  const entries = new Map<string, Uint8Array>([
    ['wrap/README.md', Buffer.from('plugin readme')],
    ['wrap/skills/pr-review/SKILL.md', Buffer.from('---\nname: pr-review\ndescription: Review PRs carefully.\n---\n# Body')],
    ['wrap/skills/pr-review/references/checklist.md', Buffer.from('- check tests')],
    ['wrap/skills/hidden/SKILL.md', Buffer.from('---\nname: hidden\ndescription: Hidden\ndisable-model-invocation: true\n---\n')],
  ]);
  const bundle = extractPluginArchive(entries, {
    pluginId: 'plugin_01',
    pluginName: 'acme-eng',
    marketplace: 'acme/skills',
    version: '0005',
  });
  assert.equal(bundle.skills.length, 1);
  assert.equal(bundle.skills[0]!.id, 'acme-eng:pr-review');
  assert.equal(bundle.skills[0]!.skillRelDir, 'skills/pr-review');
  assert.deepEqual(bundle.skills[0]!.files.map(f => f.relPath), ['SKILL.md', 'references/checklist.md']);
  assert.ok(bundle.bundleFiles.has('README.md'));
  assert.ok(bundle.bundleFiles.has('skills/pr-review/SKILL.md'));
});

test('extractStandaloneArchive strips wrapper folder and falls back to API metadata', () => {
  const entries = new Map<string, Uint8Array>([
    ['weekly-brief/SKILL.md', Buffer.from('# Brief without frontmatter')],
    ['weekly-brief/templates/out.md', Buffer.from('template')],
  ]);
  const bundle = extractStandaloneArchive(entries, {
    skillId: 'skill_01',
    name: 'weekly-brief',
    description: 'Draft a weekly team update.',
    updatedAt: '2026-10-01T00:00:00Z',
  });
  assert.equal(bundle.skills.length, 1);
  assert.equal(bundle.skills[0]!.id, 'weekly-brief');
  assert.equal(bundle.skills[0]!.skillRelDir, '.');
  assert.equal(bundle.skills[0]!.description, 'Draft a weekly team update.');
  assert.deepEqual(bundle.skills[0]!.files.map(f => f.relPath), ['SKILL.md', 'templates/out.md']);
  assert.ok(bundle.bundleFiles.has('SKILL.md'));
  assert.ok(bundle.bundleFiles.has('templates/out.md'));
});

test('resolveSkillFilePath supports sibling traversal within plugin jail and rejects escapes', () => {
  const pluginSkillsRoot = '/cache/work/plugins/acme-eng/skills';
  const skillDir = `${pluginSkillsRoot}/pr-review`;

  assert.equal(resolveSkillFilePath(skillDir).absolutePath, `${skillDir}/SKILL.md`);
  assert.equal(
    resolveSkillFilePath(skillDir, './references/rules.md').absolutePath,
    `${skillDir}/references/rules.md`,
  );
  // Sibling skill allowed when jailRoot is the plugin's skills dir:
  assert.equal(
    resolveSkillFilePath(skillDir, '../engineering-standard/references/contracts.md', { jailRoot: pluginSkillsRoot }).absolutePath,
    `${pluginSkillsRoot}/engineering-standard/references/contracts.md`,
  );
  // Escape above plugin skills dir refused:
  assert.throws(() => resolveSkillFilePath(skillDir, '../../README.md', { jailRoot: pluginSkillsRoot }));
  // Standalone skill (default jailRoot = skillDir) refuses any ../:
  assert.throws(() => resolveSkillFilePath(skillDir, '../other/SKILL.md'));
  assert.throws(() => resolveSkillFilePath(skillDir, '/etc/passwd'));
  assert.throws(() => resolveSkillFilePath(skillDir, 'references\\rules.md'));
  assert.throws(() => resolveSkillFilePath(skillDir, 'a\0b'));
});

test('safeDirSegment sanitises unsafe characters and dot segments', () => {
  assert.equal(safeDirSegment('acme-eng', 'fallback'), 'acme-eng');
  assert.equal(safeDirSegment('../bad/name', 'fallback'), '-bad-name');
  assert.equal(safeDirSegment('...', 'fallback'), 'fallback');
});

test('resolveSkillQuery matches exact id, unique short name, and flags ambiguity', () => {
  const origin = { kind: 'org-plugin' as const, pluginId: 'p1', pluginName: 'acme', marketplace: 'acme/skills', version: '1' };
  const skills: SkillSummary[] = [
    { id: 'acme-eng:review', name: 'review', description: 'Code review', origin, skillDir: '/cache/a', files: ['SKILL.md'] },
    { id: 'acme-brand:review', name: 'review', description: 'Copy review', origin, skillDir: '/cache/b', files: ['SKILL.md'] },
    { id: 'acme-data:metrics', name: 'metrics', description: 'Metrics catalogue', origin, skillDir: '/cache/c', files: ['SKILL.md'] },
  ];
  assert.deepEqual(resolveSkillQuery(skills, 'ACME-ENG:REVIEW'), { ok: true, skill: skills[0]! });
  assert.deepEqual(resolveSkillQuery(skills, 'metrics'), { ok: true, skill: skills[2]! });
  assert.deepEqual(resolveSkillQuery(skills, 'review'), {
    ok: false,
    reason: 'ambiguous',
    matches: ['acme-eng:review', 'acme-brand:review'],
  });
  assert.deepEqual(resolveSkillQuery(skills, 'missing'), { ok: false, reason: 'not-found' });
});

test('decodeTextFile decodes UTF-8 and returns null for binary payloads', () => {
  assert.equal(decodeTextFile(Buffer.from('Hello café')), 'Hello café');
  assert.equal(decodeTextFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), null);
});

test('formatSkillsInstruction keeps full descriptions, includes SKILL.md paths, and notes truncation', () => {
  const origin = { kind: 'custom-skill' as const, skillId: 's1', updatedAt: '2026-10-01' };
  const skills: SkillSummary[] = [
    { id: 'alpha', name: 'alpha', description: 'First full description that stays intact.', origin, skillDir: '/cache/work/skills/alpha', files: ['SKILL.md'] },
    { id: 'beta', name: 'beta', description: 'B'.repeat(200), origin, skillDir: '/cache/work/skills/beta', files: ['SKILL.md'] },
  ];
  const full = formatSkillsInstruction('work', skills);
  assert.match(full, /- alpha: First full description that stays intact\. \(SKILL\.md: \/cache\/work\/skills\/alpha\/SKILL\.md\)/);
  assert.match(full, /- beta: B{200}/);

  const bounded = formatSkillsInstruction('work', skills, 640);
  assert.match(bounded, /- alpha:/);
  assert.match(bounded, /1 more skills omitted/);
});
