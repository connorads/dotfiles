import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeTextFile, extractPluginArchive, extractStandaloneArchive, filterOrgCatalog,
  formatSkillsInstruction, parseOrgPluginRef, parseSkillFrontmatter, parseStandaloneSkillRef,
  resolveBundleFilePath, resolveSkillFilePath, resolveSkillQuery, safeDirSegment,
  summarizePluginBundle, type SkillSummary,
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

test('parseOrgPluginRef parses claude.ai URLs, raw plugin IDs, and names while rejecting unsafe URLs', () => {
  assert.deepEqual(
    parseOrgPluginRef('https://claude.ai/plugins/id/plugin_01ExampleOrgLib000001'),
    { ok: true, ref: { kind: 'id', pluginId: 'plugin_01ExampleOrgLib000001' } },
  );
  assert.deepEqual(
    parseOrgPluginRef('  https://www.claude.ai/plugins/id/plugin_01ExampleOrgLib000001/?tab=skills#top  '),
    { ok: true, ref: { kind: 'id', pluginId: 'plugin_01ExampleOrgLib000001' } },
  );
  assert.deepEqual(
    parseOrgPluginRef('plugin_01ExampleOrgLib000001'),
    { ok: true, ref: { kind: 'id', pluginId: 'plugin_01ExampleOrgLib000001' } },
  );
  assert.deepEqual(
    parseOrgPluginRef('acme-legacy'),
    { ok: true, ref: { kind: 'name', query: 'acme-legacy' } },
  );

  for (const bad of [
    '',
    '   ',
    'http://claude.ai/plugins/id/plugin_01ExampleOrgLib000001',
    'https://evil.example/plugins/id/plugin_01ExampleOrgLib000001',
    'https://claude.ai/plugins/other/plugin_01ExampleOrgLib000001',
    'https://claude.ai/plugins/id/not-a-plugin',
    'https://claude.ai/plugins/id/plugin_01/../secret',
    'ftp://claude.ai/plugins/id/plugin_01ExampleOrgLib000001',
  ]) {
    assert.equal(parseOrgPluginRef(bad).ok, false, `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test('parseStandaloneSkillRef parses skill IDs and names', () => {
  assert.deepEqual(
    parseStandaloneSkillRef('skill_01ExampleSkill0000001'),
    { ok: true, ref: { kind: 'id', skillId: 'skill_01ExampleSkill0000001' } },
  );
  assert.deepEqual(
    parseStandaloneSkillRef('invoice-limit-check'),
    { ok: true, ref: { kind: 'name', query: 'invoice-limit-check' } },
  );
  assert.equal(parseStandaloneSkillRef('   ').ok, false);
});

test('resolveBundleFilePath jails reads to bundle root or skills directory', () => {
  assert.deepEqual(
    resolveBundleFilePath('skills/pr-review', undefined, { jailDir: 'skills', defaultFile: 'SKILL.md' }),
    { bundlePath: 'skills/pr-review/SKILL.md', displayPath: 'SKILL.md' },
  );
  assert.deepEqual(
    resolveBundleFilePath('skills/pr-review', '../standard/references/rules.md', { jailDir: 'skills' }),
    { bundlePath: 'skills/standard/references/rules.md', displayPath: '../standard/references/rules.md' },
  );
  assert.deepEqual(
    resolveBundleFilePath('', '.claude-plugin/plugin.json', { jailDir: '' }),
    { bundlePath: '.claude-plugin/plugin.json', displayPath: '.claude-plugin/plugin.json' },
  );
  assert.deepEqual(
    resolveBundleFilePath('', '.mcp.json', { jailDir: '' }),
    { bundlePath: '.mcp.json', displayPath: '.mcp.json' },
  );

  assert.throws(() => resolveBundleFilePath('skills/pr-review', '../../.mcp.json', { jailDir: 'skills' }));
  assert.throws(() => resolveBundleFilePath('skills/pr-review', '../../hooks/hooks.json', { jailDir: 'skills' }));
  assert.throws(() => resolveBundleFilePath('', '../escape', { jailDir: '' }));
  assert.throws(() => resolveBundleFilePath('', '/etc/passwd', { jailDir: '' }));
  assert.throws(() => resolveBundleFilePath('', 'hooks\\hooks.json', { jailDir: '' }));
  assert.throws(() => resolveBundleFilePath('', 'a\0b', { jailDir: '' }));
  assert.throws(() => resolveBundleFilePath('', '.', { jailDir: '' }));
});

test('extractPluginArchive and summarizePluginBundle handle wrapped skill-less plugins and includeModelDisabled', () => {
  const hookOnlyEntries = new Map<string, Uint8Array>([
    ['wrap-dir/.claude-plugin/plugin.json', Buffer.from(JSON.stringify({ name: 'guardrails', description: 'Org hooks and MCP', version: '1.2.0' }))],
    ['wrap-dir/hooks/hooks.json', Buffer.from('{"hooks":[]}')],
    ['wrap-dir/.mcp.json', Buffer.from('{"mcpServers":{}}')],
    ['wrap-dir/agents/reviewer.md', Buffer.from('# Reviewer agent')],
    ['wrap-dir/commands/check.md', Buffer.from('# Check command')],
  ]);
  const hookBundle = extractPluginArchive(hookOnlyEntries, {
    pluginId: 'plugin_hooks',
    pluginName: 'guardrails',
    marketplace: 'acme/skills',
    version: '0001',
  });
  assert.equal(hookBundle.skills.length, 0);
  assert.ok(hookBundle.bundleFiles.has('.claude-plugin/plugin.json'));
  const summary = summarizePluginBundle(hookBundle);
  assert.deepEqual(summary.manifest, { name: 'guardrails', description: 'Org hooks and MCP', version: '1.2.0' });
  assert.deepEqual(summary.components, {
    agents: ['agents/reviewer.md'],
    commands: ['commands/check.md'],
    hooks: ['hooks/hooks.json'],
    mcpConfigs: ['.mcp.json'],
  });

  const disabledSkillEntries = new Map<string, Uint8Array>([
    ['skills/hidden/SKILL.md', Buffer.from('---\nname: hidden\ndescription: Manual only\ndisable-model-invocation: true\n---\n# Hidden')],
  ]);
  const syncBundle = extractPluginArchive(disabledSkillEntries, {
    pluginId: 'plugin_h',
    pluginName: 'acme',
    marketplace: 'acme/skills',
    version: '0001',
  });
  assert.equal(syncBundle.skills.length, 0);

  const inspectedBundle = extractPluginArchive(
    disabledSkillEntries,
    { pluginId: 'plugin_h', pluginName: 'acme', marketplace: 'acme/skills', version: '0001' },
    { includeModelDisabled: true },
  );
  assert.equal(inspectedBundle.skills.length, 1);
  assert.equal(inspectedBundle.skills[0]!.disableModelInvocation, true);
});

test('filterOrgCatalog applies multi-term case-insensitive filtering across plugins and standalone skills', () => {
  const catalog = {
    plugins: [
      { id: 'plugin_1', name: 'acme-legacy', marketplace: 'acme/skills', description: 'Read-only AWS debugging.' },
      { id: 'plugin_2', name: 'user-alex', marketplace: 'acme/skills', description: 'SQL review and council.' },
    ],
    standaloneSkills: [
      { id: 'skill_1', name: 'invoice-limit-check', description: 'Checks the Acme customer invoice limit.' },
    ],
  };
  const filtered = filterOrgCatalog(catalog, 'ACME aws');
  assert.deepEqual(filtered.plugins.map(p => p.id), ['plugin_1']);
  assert.deepEqual(filtered.standaloneSkills, []);

  const limit = filterOrgCatalog(catalog, 'limit invoice');
  assert.deepEqual(limit.plugins, []);
  assert.deepEqual(limit.standaloneSkills.map(s => s.id), ['skill_1']);
});
