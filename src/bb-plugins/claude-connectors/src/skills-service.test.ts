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
  plugins?: Record<string, unknown>[];
  skills?: Record<string, unknown>[];
  zips?: Record<string, Uint8Array>;
  fail401Once?: boolean;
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

  const fetchFn = (async (url: string | URL) => {
    const path = String(url).replace(/^https:\/\/[^/]+/, '');
    requests.push(path);
    if (remaining401 > 0) {
      remaining401--;
      return new Response('unauthorized', { status: 401 });
    }
    if (path.endsWith('/marketplaces')) {
      return Response.json({
        marketplaces: [
          { id: 'mkt_1', name: 'acme/skills', scope: 'org' },
          { id: 'mkt_2', name: 'anthropic-catalog', scope: 'default' },
        ],
      });
    }
    if (path.includes('/plugins/list-plugins')) {
      return Response.json({ plugins: opts.plugins ?? [], has_more: false });
    }
    if (path.includes('/skills/list-skills')) {
      return Response.json({ skills: opts.skills ?? [] });
    }
    for (const [key, bytes] of Object.entries(opts.zips ?? {})) {
      if (path.includes(key)) {
        return new Response(Buffer.from(bytes), { status: 200, headers: { 'Content-Type': 'application/zip' } });
      }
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
