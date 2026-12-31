import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { resolveProfileLocation } from './profile.ts';
import { UserFacingError } from './service.ts';
import { SKILLS_CACHE_MIGRATIONS, SqliteSkillCache } from './skills-cache.ts';
import { readProfileOrgUuid, SkillsService } from './skills-service.ts';
import { buildTestZip } from './test-zip.ts';

function makeHarness(opts: {
  scopes?: string[];
  marketplaces?: Record<string, unknown>[];
  plugins?: Record<string, unknown>[];
  marketplacePlugins?: Record<string, { plugins: Record<string, unknown>[]; next_cursor?: string | null }[]>;
  pluginDetails?: Record<string, Record<string, unknown>>;
  skills?: Record<string, unknown>[];
  skillSearchResults?: Record<string, unknown>[];
  zips?: Record<string, Uint8Array>;
  zipErrors?: Record<string, number>;
  fail401Once?: boolean;
  catalogTtlMs?: number;
  inspectTtlMs?: number;
  inspectMaxEntries?: number;
  inspectMaxBytes?: number;
} = {}) {
  const db = new DatabaseSync(':memory:');
  for (const sql of SKILLS_CACHE_MIGRATIONS) db.exec(sql);
  const cacheRoot = mkdtempSync(join(tmpdir(), 'bb-skills-svc-test-'));
  const cache = new SqliteSkillCache(db, cacheRoot);
  let nowMs = 1_000_000;
  let remaining401 = opts.fail401Once ? 1 : 0;
  const requests: string[] = [];

  const scopes = opts.scopes ?? ['user:mcp_servers', 'user:plugins'];
  let tokenVersion = 1;

  const marketplaces = opts.marketplaces ?? [
    { id: 'mkt_1', name: 'acme/skills', scope: 'org', is_org_native: false },
    { id: 'mkt_lib', name: 'Organization library', scope: 'org', is_org_native: true },
    { id: 'mkt_2', name: 'anthropic-catalog', scope: 'default', is_org_native: false },
  ];

  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    const parsedUrl = new URL(String(url));
    const path = `${parsedUrl.pathname}${parsedUrl.search}`;
    requests.push(`${init?.method ?? 'GET'} ${path}`);
    if (remaining401 > 0) {
      remaining401--;
      return new Response('unauthorized', { status: 401 });
    }
    if (parsedUrl.pathname.endsWith('/marketplaces')) {
      return Response.json({ marketplaces });
    }
    const mktPluginsMatch = parsedUrl.pathname.match(/\/marketplaces\/([^/]+)\/plugins$/);
    if (mktPluginsMatch) {
      const mktId = decodeURIComponent(mktPluginsMatch[1]!);
      const pages = opts.marketplacePlugins?.[mktId] ?? [{ plugins: [] }];
      const cursor = parsedUrl.searchParams.get('cursor');
      const pageIdx = cursor ? Number(cursor.replace(/^page_/, '')) : 0;
      const page = pages[pageIdx] ?? { plugins: [] };
      return Response.json(page);
    }
    if (parsedUrl.pathname.endsWith('/plugins/list-plugins')) {
      return Response.json({ plugins: opts.plugins ?? [], has_more: false });
    }
    if (parsedUrl.pathname.endsWith('/skills/list-skills')) {
      return Response.json({ skills: opts.skills ?? [] });
    }
    if (parsedUrl.pathname.endsWith('/skills/search') && init?.method === 'POST') {
      return Response.json({ results: opts.skillSearchResults ?? [] });
    }
    for (const [key, status] of Object.entries(opts.zipErrors ?? {})) {
      if (parsedUrl.pathname.includes(key)) {
        return new Response('error', { status });
      }
    }
    for (const [key, bytes] of Object.entries(opts.zips ?? {})) {
      if (parsedUrl.pathname.includes(key)) {
        return new Response(Buffer.from(bytes), { status: 200, headers: { 'Content-Type': 'application/zip' } });
      }
    }
    const detailMatch = parsedUrl.pathname.match(/\/plugins\/(plugin_[^/]+)$/);
    if (detailMatch) {
      const detail = opts.pluginDetails?.[detailMatch[1]!];
      if (detail) return Response.json(detail);
      return Response.json({ type: 'error', error: { type: 'not_found_error', message: 'Plugin not found.' } }, { status: 404 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const tokenInfo = async (_profile: string, force = false) => {
    if (force) tokenVersion++;
    return { accessToken: `tok-${tokenVersion}`, expiresAt: nowMs + 3_600_000, scopes };
  };

  const service = new SkillsService({
    tokenInfo,
    authed: async (profile, run) => {
      try { return await run(); } catch (error) {
        if (error instanceof Error && 'status' in error && (error as { status: number }).status === 401) {
          await tokenInfo(profile, true);
          return run();
        }
        throw error;
      }
    },
    readOrgUuid: async () => '11111111-2222-3333-4444-555555555555',
    fetch: fetchFn,
    cache,
    now: () => nowMs,
    catalogTtlMs: opts.catalogTtlMs,
    inspectTtlMs: opts.inspectTtlMs,
    inspectMaxEntries: opts.inspectMaxEntries,
    inspectMaxBytes: opts.inspectMaxBytes,
  });

  return {
    service,
    cacheRoot,
    requests,
    advance: (ms: number) => { nowMs += ms; },
    close: () => {
      db.close();
      rmSync(cacheRoot, { recursive: true, force: true });
    },
  };
}

test('sync materialises org plugins and custom skills on disk, resolves ../sibling reads, and avoids redownloading unchanged versions', async () => {
  const pluginZip = buildTestZip([
    { name: 'skills/pr-review/SKILL.md', data: '---\nname: pr-review\ndescription: Check house rules.\n---\n# Review\nSee ../standard/references/rules.md' },
    { name: 'skills/pr-review/references/output.md', data: 'Output shape' },
    { name: 'skills/standard/SKILL.md', data: '---\nname: standard\ndescription: House standard.\n---\n# Standard' },
    { name: 'skills/standard/references/rules.md', data: 'Rule 1: test public APIs.' },
  ]);
  const customZip = buildTestZip([
    { name: 'standup/SKILL.md', data: '---\nname: standup\ndescription: Summarise standup.\n---\n# Standup' },
  ]);

  const plugins = [
    { id: 'plug_org', name: 'acme-eng', version: '0003', marketplace_name: 'acme/skills', marketplace_kind: 'org_marketplace', enabled: true },
    { id: 'plug_cat', name: 'generic-tool', version: '0001', marketplace_name: 'anthropic-catalog', marketplace_kind: 'anthropic_catalog', enabled: true },
  ];
  const skills = [
    { id: 'skill_custom', name: 'standup', description: 'API desc', source: 'plugin', enabled: true, updated_at: '2026-10-01T00:00:00Z' },
    { id: 'skill_disabled', name: 'old-draft', description: 'Disabled', source: 'plugin', enabled: false, updated_at: '2026-10-01T00:00:00Z' },
    { id: 'pdf', name: 'pdf', description: 'PDFs', source: 'anthropic', enabled: true, updated_at: '2026-10-01T00:00:00Z' },
  ];

  const h = makeHarness({
    plugins,
    skills,
    zips: { '/plugins/plug_org/download': pluginZip, '/skills/skill_custom/download': customZip },
  });
  try {
    const listed = await h.service.list('work');
    assert.deepEqual(listed.skills.map(s => s.id), ['acme-eng:pr-review', 'acme-eng:standard', 'standup']);
    assert.equal(listed.syncedAt, 1_000_000);

    // Real files exist on disk in the exact plugin layout
    const reviewSkill = listed.skills.find(s => s.id === 'acme-eng:pr-review')!;
    assert.ok(existsSync(join(reviewSkill.skillDir, 'SKILL.md')));
    assert.ok(existsSync(join(reviewSkill.skillDir, '..', 'standard', 'references', 'rules.md')));

    // Reading SKILL.md returns text, skillDir, and sibling files; reading ../sibling works; escaping plugin jail is refused.
    const md = await h.service.read('work', 'pr-review');
    assert.equal(md.skill, 'acme-eng:pr-review');
    assert.equal(md.skillDir, reviewSkill.skillDir);
    assert.deepEqual(md.files, ['SKILL.md', 'references/output.md']);

    const siblingRef = await h.service.read('work', 'acme-eng:pr-review', '../standard/references/rules.md');
    assert.equal(siblingRef.content, 'Rule 1: test public APIs.');
    await assert.rejects(h.service.read('work', 'acme-eng:pr-review', '../../escape.md'), UserFacingError);
    await assert.rejects(h.service.read('work', 'standup', '../acme-eng/SKILL.md'), UserFacingError);

    // Advance past TTL: list endpoints run again, but unchanged zips are NOT re-downloaded.
    h.requests.length = 0;
    h.advance(11 * 60_000);
    await h.service.sync('work');
    assert.equal(h.requests.filter(r => r.includes('/download')).length, 0);

    // Remove custom skill upstream: next forced sync removes it from cache and disk.
    const standupDir = listed.skills.find(s => s.id === 'standup')!.skillDir;
    assert.ok(existsSync(standupDir));
    skills.shift();
    await h.service.sync('work', { force: true });
    assert.deepEqual(h.service.cachedSummaries('work').map(s => s.id), ['acme-eng:pr-review', 'acme-eng:standard']);
    assert.equal(existsSync(standupDir), false);
  } finally {
    h.close();
  }
});

test('sync refuses profiles lacking user:plugins scope and retries once on 401', async () => {
  const noScope = makeHarness({ scopes: ['user:mcp_servers'] });
  try {
    await assert.rejects(noScope.service.sync('work'), (e: unknown) =>
      e instanceof UserFacingError && /user:plugins/.test(e.message));
  } finally {
    noScope.close();
  }

  const retry = makeHarness({ fail401Once: true, plugins: [], skills: [] });
  try {
    const res = await retry.service.list('work');
    assert.deepEqual(res.skills, []);
    assert.ok(retry.requests.filter(r => r.endsWith('/marketplaces')).length >= 2);
  } finally {
    retry.close();
  }
});

test('readProfileOrgUuid reads ~/.claude.json and ~/.claude synced buckets for default, and configDir for named profiles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bb-org-uuid-test-'));
  try {
    const homeDir = join(root, 'home');
    const profilesRoot = join(root, 'profiles');
    const defaultStateDir = join(homeDir, '.claude');
    const namedDir = join(profilesRoot, 'work');
    mkdirSync(defaultStateDir, { recursive: true });
    mkdirSync(namedDir, { recursive: true });

    // Default reads <homeDir>/.claude.json even when a stale <homeDir>/.claude/.claude.json exists.
    writeFileSync(join(defaultStateDir, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'stale-org' } }));
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'live-default-org' } }));
    assert.equal(
      await readProfileOrgUuid(resolveProfileLocation('default', { profilesRoot, homeDir })),
      'live-default-org',
    );

    // When <homeDir>/.claude.json has no org UUID, default falls back to <homeDir>/.claude/skills/synced.
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({}));
    mkdirSync(join(defaultStateDir, 'skills', 'synced', 'fallback-default-org_acct'), { recursive: true });
    assert.equal(
      await readProfileOrgUuid(resolveProfileLocation('default', { profilesRoot, homeDir })),
      'fallback-default-org',
    );

    // Named profile reads <configDir>/.claude.json and falls back to <configDir>/plugins/synced.
    writeFileSync(join(namedDir, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'named-org' } }));
    assert.equal(
      await readProfileOrgUuid(resolveProfileLocation('work', { profilesRoot, homeDir })),
      'named-org',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('discoverOrgCatalog merges enabled + unenabled org marketplace plugins (with cursor pagination) and /skills/search without touching synced cache', async () => {
  const h = makeHarness({
    plugins: [
      { id: 'plugin_enabled', name: 'acme-eng', version: '0003', marketplace_name: 'acme/skills', marketplace_kind: 'org_marketplace', enabled: true, description: 'Engineering skills' },
      { id: 'plugin_public', name: 'public-tool', version: '0001', marketplace_name: 'anthropic-catalog', marketplace_kind: 'other_catalog', enabled: true },
    ],
    marketplacePlugins: {
      mkt_1: [
        {
          plugins: [{ id: 'plugin_enabled', name: 'acme-eng', version: '0003', description: 'Engineering skills' }],
          next_cursor: 'page_1',
        },
        {
          plugins: [{ id: 'plugin_unenabled', name: 'acme-legacy', version: '0004', description: 'Legacy AWS tools' }],
          next_cursor: null,
        },
      ],
      mkt_lib: [{ plugins: [] }],
    },
    skills: [
      { id: 'skill_enabled', name: 'standup', description: 'Standup note', source: 'plugin', enabled: true, updated_at: '2026-10-01T00:00:00Z' },
      { id: 'pdf', name: 'pdf', description: 'PDF built-in', source: 'anthropic', enabled: true, updated_at: '2026-10-01T00:00:00Z' },
    ],
    skillSearchResults: [
      { id: 'skill_orglib', name: 'invoice-limit', description: 'Invoice limit rule', source: 'plugin', enabled: false, updated_at: '2026-10-15T00:00:00Z', backing_plugin_id: 'plugin_orglib' },
      { id: 'docs', name: 'docs', description: 'Anthropic built-in', source: 'anthropic-example', enabled: true },
    ],
  });
  try {
    const all = await h.service.discoverOrgCatalog('work');
    assert.deepEqual(
      all.plugins.map(p => ({ id: p.id, enabled: p.enabled })),
      [
        { id: 'plugin_enabled', enabled: true },
        { id: 'plugin_unenabled', enabled: false },
      ],
    );
    assert.deepEqual(all.standaloneSkills.map(s => s.id), ['skill_enabled']);
    assert.equal(h.requests.filter(r => r.includes('/download')).length, 0);
    assert.deepEqual(h.service.cachedSummaries('work'), []);
    assert.equal(h.service.lastSyncedAt('work'), null);
    assert.equal(existsSync(join(h.cacheRoot, 'work')), false);

    // Querying merges /skills/search (excluding anthropic-example) while using catalog cache within TTL
    h.requests.length = 0;
    const queried = await h.service.discoverOrgCatalog('work', { query: 'limit' });
    assert.deepEqual(queried.plugins, []);
    assert.deepEqual(queried.standaloneSkills.map(s => ({ id: s.id, backing: s.backingPluginId, enabled: s.enabled })), [
      { id: 'skill_orglib', backing: 'plugin_orglib', enabled: false },
    ]);
    assert.equal(h.requests.filter(r => r.includes('/marketplaces')).length, 0);

    // Forced refresh re-fetches marketplaces
    await h.service.discoverOrgCatalog('work', { refresh: true });
    assert.ok(h.requests.some(r => r.endsWith('/marketplaces')));
  } finally {
    h.close();
  }
});

test('inspectOrgPlugin and readOrgPluginFile support URL, raw ID, org_library detail lookup, name, hooks-only plugins, path-jailing, and cache isolation', async () => {
  const orgLibZip = buildTestZip([
    { name: '.claude-plugin/plugin.json', data: JSON.stringify({ name: 'invoice-limit-check', description: 'Invoice cap rule.' }) },
    { name: 'skills/invoice-limit-check/SKILL.md', data: '---\nname: invoice-limit-check\ndescription: Invoice cap rule.\n---\n# Invoice Limit\nRule body.' },
  ]);
  const multiZip = buildTestZip([
    { name: 'wrap/.claude-plugin/plugin.json', data: JSON.stringify({ name: 'acme-hooks', description: 'Hooks and skills' }) },
    { name: 'wrap/hooks/hooks.json', data: '{"hooks":[{"event":"PreToolUse"}]}' },
    { name: 'wrap/.mcp.json', data: '{"mcpServers":{"demo":{"type":"http"}}}' },
    { name: 'wrap/agents/reviewer.md', data: '# Reviewer' },
    { name: 'wrap/skills/a/SKILL.md', data: '---\nname: a\ndescription: Skill A\n---\n# A' },
    { name: 'wrap/skills/b/SKILL.md', data: '---\nname: b\ndescription: Skill B\ndisable-model-invocation: true\n---\n# B' },
    { name: 'wrap/skills/b/references/ref.md', data: 'Sibling ref content' },
  ]);

  const h = makeHarness({
    marketplacePlugins: {
      mkt_1: [{ plugins: [{ id: 'plugin_multi', name: 'acme-hooks', version: '0002', description: 'Hooks plugin' }] }],
      mkt_lib: [{ plugins: [] }],
    },
    pluginDetails: {
      plugin_01ExampleOrgLib000001: {
        id: 'plugin_01ExampleOrgLib000001',
        name: 'invoice-limit-check',
        description: 'Invoice cap rule.',
        version: '0003',
        enabled: false,
        marketplace_id: 'mkt_lib',
        marketplace_name: 'Organization library',
        marketplace_kind: 'org_library',
        presents_as: 'skill',
      },
      plugin_public_dir: {
        id: 'plugin_public_dir',
        name: 'public-community-plugin',
        version: '0001',
        enabled: false,
        marketplace_id: 'mkt_2',
        marketplace_name: 'anthropic-catalog',
        marketplace_kind: 'other_catalog',
      },
    },
    skillSearchResults: [
      { id: 'skill_orglib', name: 'invoice-limit-check', description: 'Invoice cap rule.', source: 'plugin', enabled: false, backing_plugin_id: 'plugin_01ExampleOrgLib000001' },
    ],
    zips: {
      '/plugins/plugin_01ExampleOrgLib000001/download': orgLibZip,
      '/plugins/plugin_multi/download': multiZip,
      '/plugins/plugin_public_dir/download': multiZip,
    },
  });
  try {
    // Inspect org_library plugin via full claude.ai URL
    const byUrl = await h.service.inspectOrgPlugin('work', 'https://claude.ai/plugins/id/plugin_01ExampleOrgLib000001');
    assert.equal(byUrl.plugin.id, 'plugin_01ExampleOrgLib000001');
    assert.equal(byUrl.plugin.marketplaceKind, 'org_library');
    assert.equal(byUrl.plugin.presentsAs, 'skill');
    assert.equal(byUrl.plugin.enabled, false);
    assert.deepEqual(byUrl.plugin.files, ['.claude-plugin/plugin.json', 'skills/invoice-limit-check/SKILL.md']);

    // Inspect same org_library plugin by name (resolves via /skills/search backing_plugin_id + cached download)
    const downloadsBeforeName = h.requests.filter(r => r.includes('/download')).length;
    const byName = await h.service.inspectOrgPlugin('work', 'invoice-limit-check');
    assert.equal(byName.plugin.id, 'plugin_01ExampleOrgLib000001');
    assert.equal(h.requests.filter(r => r.includes('/download')).length, downloadsBeforeName);

    // Reject public other_catalog plugin ID BEFORE issuing any /download request
    h.requests.length = 0;
    await assert.rejects(
      h.service.inspectOrgPlugin('work', 'plugin_public_dir'),
      UserFacingError,
    );
    assert.equal(h.requests.filter(r => r.includes('/download')).length, 0);

    // Inspect multi-component plugin (with disable-model-invocation skill exposed on demand)
    const multi = await h.service.inspectOrgPlugin('work', 'acme-hooks');
    assert.deepEqual(multi.plugin.components, {
      agents: ['agents/reviewer.md'],
      commands: [],
      hooks: ['hooks/hooks.json'],
      mcpConfigs: ['.mcp.json'],
    });
    assert.deepEqual(
      multi.plugin.skills.map(s => ({ id: s.id, disabled: s.disableModelInvocation })),
      [
        { id: 'acme-hooks:a', disabled: false },
        { id: 'acme-hooks:b', disabled: true },
      ],
    );

    // Read bundle-root non-skill files & skill sibling references; reject escapes
    const hooksJson = await h.service.readOrgPluginFile('work', 'acme-hooks', { file: 'hooks/hooks.json' });
    assert.equal(hooksJson.content, '{"hooks":[{"event":"PreToolUse"}]}');
    const mcpJson = await h.service.readOrgPluginFile('work', 'acme-hooks', { file: '.mcp.json' });
    assert.equal(mcpJson.content, '{"mcpServers":{"demo":{"type":"http"}}}');
    const sibling = await h.service.readOrgPluginFile('work', 'acme-hooks', { skill: 'a', file: '../b/references/ref.md' });
    assert.equal(sibling.content, 'Sibling ref content');

    await assert.rejects(
      h.service.readOrgPluginFile('work', 'acme-hooks', { skill: 'a', file: '../../.mcp.json' }),
      UserFacingError,
    );
    await assert.rejects(
      h.service.readOrgPluginFile('work', 'acme-hooks', { file: '../escape' }),
      UserFacingError,
    );

    // Strict isolation: synced cache, disk dir, and default service.read() never see unenabled plugins
    assert.deepEqual(h.service.cachedSummaries('work'), []);
    assert.equal(existsSync(join(h.cacheRoot, 'work')), false);
    await assert.rejects(h.service.read('work', 'invoice-limit-check'), UserFacingError);
    await assert.rejects(h.service.read('work', 'acme-hooks:a'), UserFacingError);
  } finally {
    h.close();
  }
});

test('inspectOrgPlugin flags ambiguous names across marketplaces, surfaces HTTP download errors, and evicts LRU entries under byte/entry caps', async () => {
  const zipA = buildTestZip([{ name: 'README.md', data: 'A'.repeat(400) }]);
  const zipB = buildTestZip([{ name: 'README.md', data: 'B'.repeat(400) }]);
  const h = makeHarness({
    marketplaces: [
      { id: 'mkt_1', name: 'acme/alpha', scope: 'org', is_org_native: false },
      { id: 'mkt_2', name: 'acme/beta', scope: 'org', is_org_native: false },
    ],
    marketplacePlugins: {
      mkt_1: [{ plugins: [
        { id: 'plugin_dup1', name: 'shared', version: '0001' },
        { id: 'plugin_a', name: 'alpha-only', version: '0001' },
        { id: 'plugin_err', name: 'blocked', version: '0001' },
      ] }],
      mkt_2: [{ plugins: [
        { id: 'plugin_dup2', name: 'shared', version: '0001' },
        { id: 'plugin_b', name: 'beta-only', version: '0001' },
      ] }],
    },
    zips: {
      '/plugins/plugin_a/download': zipA,
      '/plugins/plugin_b/download': zipB,
    },
    zipErrors: {
      '/plugins/plugin_err/download': 403,
    },
    inspectMaxEntries: 1,
    inspectMaxBytes: 500,
  });
  try {
    await assert.rejects(
      h.service.inspectOrgPlugin('work', 'shared'),
      (e: unknown) => e instanceof UserFacingError && /plugin_dup1/.test(e.message) && /plugin_dup2/.test(e.message),
    );
    await assert.rejects(
      h.service.inspectOrgPlugin('work', 'blocked'),
      (e: unknown) => e instanceof UserFacingError && /HTTP 403/.test(e.message),
    );

    // LRU cap of 1 entry: inspecting A, then B evicts A, so inspecting A again triggers a second download.
    await h.service.inspectOrgPlugin('work', 'alpha-only');
    await h.service.inspectOrgPlugin('work', 'beta-only');
    assert.equal(h.requests.filter(r => r.includes('/plugins/plugin_a/download')).length, 1);
    await h.service.inspectOrgPlugin('work', 'alpha-only');
    assert.equal(h.requests.filter(r => r.includes('/plugins/plugin_a/download')).length, 2);
  } finally {
    h.close();
  }
});

test('inspectStandaloneOrgSkill and readStandaloneOrgSkillFile inspect unenabled skills without touching synced cache', async () => {
  const skillZip = buildTestZip([
    { name: 'lim/SKILL.md', data: '---\nname: invoice-limit\ndescription: Hidden draft\ndisable-model-invocation: true\n---\n# Body' },
    { name: 'lim/notes.md', data: 'Extra note' },
  ]);
  const h = makeHarness({
    skills: [
      { id: 'pdf', name: 'pdf', description: 'Built-in', source: 'anthropic', enabled: true },
    ],
    skillSearchResults: [
      { id: 'skill_01lim', name: 'invoice-limit', description: 'Limit rule', source: 'plugin', enabled: false, updated_at: '2026-10-15T00:00:00Z' },
    ],
    zips: { '/skills/skill_01lim/download': skillZip },
  });
  try {
    const inspected = await h.service.inspectStandaloneOrgSkill('work', 'invoice-limit');
    assert.equal(inspected.skill.id, 'skill_01lim');
    assert.equal(inspected.skill.enabled, false);
    assert.equal(inspected.skill.disableModelInvocation, true);
    assert.deepEqual(inspected.skill.files, ['SKILL.md', 'notes.md']);

    const note = await h.service.readStandaloneOrgSkillFile('work', 'skill_01lim', 'notes.md');
    assert.equal(note.content, 'Extra note');
    await assert.rejects(h.service.readStandaloneOrgSkillFile('work', 'skill_01lim', '../escape'), UserFacingError);
    await assert.rejects(h.service.inspectStandaloneOrgSkill('work', 'pdf'), UserFacingError);
    assert.deepEqual(h.service.cachedSummaries('work'), []);
  } finally {
    h.close();
  }
});

test('org_library inspect + read caches GET /plugins/:id without busting catalog, exposes disableModelInvocation, and handles non-org backingPluginId', async () => {
  const orgLibZip = buildTestZip([
    { name: '.claude-plugin/plugin.json', data: JSON.stringify({ name: 'invoice-limit', description: 'Rule.' }) },
    { name: 'skills/invoice-limit/SKILL.md', data: '---\nname: invoice-limit\ndescription: Rule.\ndisable-model-invocation: true\n---\n# Body' },
  ]);
  const h = makeHarness({
    marketplacePlugins: {
      mkt_1: [{ plugins: [] }],
      mkt_lib: [{ plugins: [] }],
    },
    pluginDetails: {
      plugin_orglib: {
        id: 'plugin_orglib',
        name: 'invoice-limit',
        description: 'Rule.',
        version: '0003',
        enabled: false,
        marketplace_id: 'mkt_lib',
        marketplace_name: 'Organization library',
        marketplace_kind: 'org_library',
        presents_as: 'skill',
      },
    },
    skillSearchResults: [
      { id: 'skill_copy', name: 'old-copywriting', description: 'Legacy org skill', source: 'plugin', shared_via: 'organization', enabled: false, backing_plugin_id: 'plugin_missing' },
    ],
    zips: { '/plugins/plugin_orglib/download': orgLibZip },
  });
  try {
    await h.service.inspectOrgPlugin('work', 'plugin_orglib');
    h.requests.length = 0;

    // Second call (read) hits both detailById and inspectCache: zero HTTP calls.
    const read = await h.service.readOrgPluginFile('work', 'plugin_orglib', { skill: 'invoice-limit' });
    assert.equal(read.disableModelInvocation, true);
    assert.equal(h.requests.length, 0);

    // Inspecting a standalone org skill whose backingPluginId 404s gives standalone guidance.
    await assert.rejects(
      h.service.inspectOrgPlugin('work', 'old-copywriting'),
      (e: unknown) => e instanceof UserFacingError && /standalone organisation skill/.test(e.message) && /--standalone/.test(e.message),
    );
  } finally {
    h.close();
  }
});

test('multi-term discoverOrgCatalog applies AND filtering to OR-matching /skills/search results and excludes personal uploads', async () => {
  const h = makeHarness({
    marketplacePlugins: {
      mkt_1: [{ plugins: [{ id: 'plugin_aws', name: 'acme-legacy', version: '0004', description: 'Acme AWS helpers' }] }],
      mkt_lib: [{ plugins: [] }],
    },
    skillSearchResults: [
      { id: 'skill_only_acme', name: 'acme-copy', description: 'Acme copywriting', source: 'plugin', shared_via: 'organization', enabled: false },
      { id: 'skill_both', name: 'acme-aws-guide', description: 'Acme AWS guide', source: 'plugin', shared_via: 'organization', enabled: false },
      { id: 'skill_personal', name: 'acme-aws-personal', description: 'Acme AWS personal upload', source: 'plugin', shared_via: 'user', enabled: false },
    ],
  });
  try {
    const res = await h.service.discoverOrgCatalog('work', { query: 'acme aws' });
    assert.deepEqual(res.plugins.map(p => p.id), ['plugin_aws']);
    assert.deepEqual(res.standaloneSkills.map(s => s.id), ['skill_both']);
  } finally {
    h.close();
  }
});

test('standalone skill_... ID fails with clear guidance on cold cache, succeeds on --refresh after warm lookup, and isolates caller aborts', async () => {
  const skillZip = buildTestZip([
    { name: 'SKILL.md', data: '---\nname: invoice-limit\ndescription: Rule\n---\n# Rule' },
  ]);
  const h = makeHarness({
    skillSearchResults: [
      { id: 'skill_01lim', name: 'invoice-limit', description: 'Rule', source: 'plugin', shared_via: 'organization', enabled: false, updated_at: '2026-10-15T00:00:00Z' },
    ],
    zips: { '/skills/skill_01lim/download': skillZip },
  });
  try {
    // Cold-cache raw ID when /skills/search only matches name (mock returns results for any query, so test a miss id)
    await assert.rejects(
      h.service.inspectStandaloneOrgSkill('work', 'skill_01unknown'),
      (e: unknown) => e instanceof UserFacingError && /Search by skill name first/.test(e.message),
    );

    // Warm by name, then refresh by raw ID succeeds via remembered name.
    await h.service.inspectStandaloneOrgSkill('work', 'invoice-limit');
    const refreshed = await h.service.inspectStandaloneOrgSkill('work', 'skill_01lim', { refresh: true });
    assert.equal(refreshed.skill.id, 'skill_01lim');

    // Aborting caller A during concurrent single-flight catalog fetch does not abort caller B.
    const ac = new AbortController();
    const pA = h.service.discoverOrgCatalog('work', { refresh: true, signal: ac.signal });
    const pB = h.service.discoverOrgCatalog('work', { refresh: true });
    ac.abort();
    await assert.rejects(pA, (e: unknown) => e instanceof Error && e.name === 'AbortError');
    const resB = await pB;
    assert.equal(resB.profile, 'work');
  } finally {
    h.close();
  }
});
