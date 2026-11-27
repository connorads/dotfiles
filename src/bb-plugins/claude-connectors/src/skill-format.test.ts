import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeTextFile, extractPluginSkills, extractStandaloneSkill, formatSkillsInstruction,
  normaliseSkillFilePath, parseSkillFrontmatter, resolveSkillQuery, type SkillSummary,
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

test('extractPluginSkills finds skills with sibling references and skips disabled skills', () => {
  const entries = new Map<string, Uint8Array>([
    ['README.md', Buffer.from('plugin readme')],
    ['skills/pr-review/SKILL.md', Buffer.from('---\nname: pr-review\ndescription: Review PRs carefully.\n---\n# Body')],
    ['skills/pr-review/references/checklist.md', Buffer.from('- check tests')],
    ['skills/hidden/SKILL.md', Buffer.from('---\nname: hidden\ndescription: Hidden\ndisable-model-invocation: true\n---\n')],
  ]);
  const skills = extractPluginSkills(entries, {
    pluginId: 'plugin_01',
    pluginName: 'acme-eng',
    marketplace: 'acme/skills',
    version: '0005',
  });
  assert.equal(skills.length, 1);
  assert.equal(skills[0]!.id, 'acme-eng:pr-review');
  assert.equal(skills[0]!.description, 'Review PRs carefully.');
  assert.deepEqual([...skills[0]!.files.keys()].sort(), ['SKILL.md', 'references/checklist.md']);
});

test('extractStandaloneSkill handles wrapped folder and falls back to API metadata', () => {
  const entries = new Map<string, Uint8Array>([
    ['weekly-brief/SKILL.md', Buffer.from('# Brief without frontmatter')],
    ['weekly-brief/templates/out.md', Buffer.from('template')],
  ]);
  const skill = extractStandaloneSkill(entries, {
    skillId: 'skill_01',
    name: 'weekly-brief',
    description: 'Draft a weekly team update.',
    updatedAt: '2026-10-01T00:00:00Z',
  });
  assert.ok(skill);
  assert.equal(skill.id, 'weekly-brief');
  assert.equal(skill.description, 'Draft a weekly team update.');
  assert.deepEqual([...skill.files.keys()].sort(), ['SKILL.md', 'templates/out.md']);
});

test('normaliseSkillFilePath defaults to SKILL.md and rejects escape attempts', () => {
  assert.equal(normaliseSkillFilePath(), 'SKILL.md');
  assert.equal(normaliseSkillFilePath('./references/rules.md'), 'references/rules.md');
  assert.throws(() => normaliseSkillFilePath('../secret.txt'));
  assert.throws(() => normaliseSkillFilePath('/etc/passwd'));
  assert.throws(() => normaliseSkillFilePath('references\\rules.md'));
  assert.throws(() => normaliseSkillFilePath('a\0b'));
});

test('resolveSkillQuery matches exact id, unique short name, and flags ambiguity', () => {
  const origin = { kind: 'org-plugin' as const, pluginId: 'p1', pluginName: 'acme', marketplace: 'acme/skills', version: '1' };
  const skills: SkillSummary[] = [
    { id: 'acme-eng:review', name: 'review', description: 'Code review', origin, files: ['SKILL.md'] },
    { id: 'acme-brand:review', name: 'review', description: 'Copy review', origin, files: ['SKILL.md'] },
    { id: 'acme-data:metrics', name: 'metrics', description: 'Metrics catalogue', origin, files: ['SKILL.md'] },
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

test('formatSkillsInstruction keeps full descriptions and notes truncation when over budget', () => {
  const origin = { kind: 'custom-skill' as const, skillId: 's1', updatedAt: '2026-10-01' };
  const skills: SkillSummary[] = [
    { id: 'alpha', name: 'alpha', description: 'First full description that stays intact.', origin, files: ['SKILL.md'] },
    { id: 'beta', name: 'beta', description: 'B'.repeat(200), origin, files: ['SKILL.md'] },
  ];
  const full = formatSkillsInstruction('work', skills);
  assert.match(full, /- alpha: First full description that stays intact\./);
  assert.match(full, /- beta: B{200}/);

  const bounded = formatSkillsInstruction('work', skills, 520);
  assert.match(bounded, /- alpha:/);
  assert.match(bounded, /1 more skills omitted/);
});
