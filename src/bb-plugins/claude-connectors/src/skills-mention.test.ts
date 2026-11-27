import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SkillSummary } from './skill-format.ts';
import {
  decodeSkillMentionId, encodeSkillMentionId, formatResolvedSkillMention, searchSkillMentions,
} from './skills-mention.ts';

const origin = {
  kind: 'org-plugin' as const,
  pluginId: 'plug_1',
  pluginName: 'acme-eng',
  marketplace: 'acme/skills',
  version: '0001',
};

const sampleSkills: SkillSummary[] = [
  { id: 'acme-eng:engineering-standard', name: 'engineering-standard', description: 'House rules for code design and testing.', origin, skillDir: '/cache/work/plugins/acme-eng/skills/engineering-standard', files: ['SKILL.md'] },
  { id: 'acme-eng:pr-create', name: 'pr-create', description: 'Draft pull request descriptions with evidence.', origin, skillDir: '/cache/work/plugins/acme-eng/skills/pr-create', files: ['SKILL.md', 'references/shape.md'] },
  { id: 'acme-eng:pr-review', name: 'pr-review', description: 'Pre-review diffs against engineering rules.', origin, skillDir: '/cache/work/plugins/acme-eng/skills/pr-review', files: ['SKILL.md', 'references/checklist.md'] },
  { id: 'acme-data:snowflake', name: 'snowflake', description: 'Run read-only warehouse analytics queries.', origin: { ...origin, pluginName: 'acme-data' }, skillDir: '/cache/work/plugins/acme-data/skills/snowflake', files: ['SKILL.md'] },
];

test('encodeSkillMentionId and decodeSkillMentionId round-trip cleanly and reject bad ids', () => {
  const id = encodeSkillMentionId({ profile: 'work', skillId: 'acme-eng:pr-review' });
  assert.equal(id, 'work|acme-eng:pr-review');
  assert.deepEqual(decodeSkillMentionId(id), { profile: 'work', skillId: 'acme-eng:pr-review' });
  assert.equal(decodeSkillMentionId('no-separator'), null);
  assert.equal(decodeSkillMentionId('|missing-profile'), null);
  assert.equal(decodeSkillMentionId('off|acme-eng:pr-review'), null);
  assert.throws(() => encodeSkillMentionId({ profile: 'bad/name', skillId: 'x' }));
});

test('searchSkillMentions ranks exact and prefix matches ahead of description matches and ignores noise', () => {
  const prMatches = searchSkillMentions('work', sampleSkills, 'pr-');
  assert.deepEqual(prMatches.map(m => m.title), ['acme-eng:pr-create', 'acme-eng:pr-review']);
  assert.equal(prMatches[0]!.icon, 'Layers');
  assert.equal(prMatches[0]!.id, 'work|acme-eng:pr-create');

  const exact = searchSkillMentions('work', sampleSkills, 'pr-review');
  assert.equal(exact[0]!.title, 'acme-eng:pr-review');

  const descMatch = searchSkillMentions('work', sampleSkills, 'warehouse');
  assert.deepEqual(descMatch.map(m => m.title), ['acme-data:snowflake']);

  // Common shell/currency tokens after `$` should not falsely trigger.
  assert.deepEqual(searchSkillMentions('work', sampleSkills, '50'), []);
  assert.deepEqual(searchSkillMentions('work', sampleSkills, 'HOME'), []);
});

test('formatResolvedSkillMention includes SKILL.md body, skill directory, bundled reference hints, and respects truncation', () => {
  const full = formatResolvedSkillMention({
    profile: 'work',
    skill: 'acme-eng:pr-review',
    skillDir: '/cache/work/plugins/acme-eng/skills/pr-review',
    file: 'SKILL.md',
    content: '# PR Review\nCheck invariants.',
    size: 29,
    files: ['SKILL.md', 'references/checklist.md'],
  });
  assert.match(full, /Organisation skill "acme-eng:pr-review" from the "work" Claude profile/);
  assert.match(full, /Skill directory on disk: \/cache\/work\/plugins\/acme-eng\/skills\/pr-review/);
  assert.match(full, /Bundled files \(1\): references\/checklist\.md/);
  assert.match(full, /# PR Review/);

  const truncated = formatResolvedSkillMention({
    profile: 'work',
    skill: 'acme-eng:pr-review',
    skillDir: '/cache/work/plugins/acme-eng/skills/pr-review',
    file: 'SKILL.md',
    content: 'A'.repeat(200),
    size: 200,
    files: ['SKILL.md'],
  }, 50);
  assert.match(truncated, /Truncated at 50 characters/);
});
