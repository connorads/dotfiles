import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SKILLS_CACHE_MIGRATIONS, SqliteSkillCache } from './skills-cache.ts';

function openCache() {
  const db = new DatabaseSync(':memory:');
  for (const sql of SKILLS_CACHE_MIGRATIONS) db.exec(sql);
  const root = mkdtempSync(join(tmpdir(), 'bb-skills-cache-test-'));
  return {
    db,
    root,
    cache: new SqliteSkillCache(db, root),
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('SqliteSkillCache materialises bundles on disk, updates atomically, cleans removed bundles, and detects wiped dirs', () => {
  const { cache, root, close } = openCache();
  try {
    assert.equal(cache.lastSyncedAt('work'), null);
    assert.deepEqual(cache.listSummaries('work'), []);

    const origin = { kind: 'org-plugin' as const, pluginId: 'p1', pluginName: 'acme-eng', marketplace: 'acme/skills', version: '0001' };
    cache.applySync('work', {
      syncedAt: 1_000,
      removeBundleKeys: [],
      upserts: [{
        bundleKey: 'plugin:p1',
        kind: 'org-plugin',
        dirName: 'acme-eng',
        version: '0001',
        bundleFiles: new Map<string, Uint8Array>([
          ['skills/review/SKILL.md', Buffer.from('# Review v1')],
          ['skills/review/references/rules.md', Buffer.from('Rule A')],
          ['skills/standard/SKILL.md', Buffer.from('# Standard')],
        ]),
        skills: [{
          id: 'acme-eng:review',
          name: 'review',
          description: 'Review code carefully.',
          origin,
          skillRelDir: 'skills/review',
          files: [
            { relPath: 'SKILL.md', size: 11 },
            { relPath: 'references/rules.md', size: 6 },
          ],
        }],
      }],
    });

    assert.equal(cache.lastSyncedAt('work'), 1_000);
    assert.equal(cache.lastSyncedAt('other'), null);
    assert.equal(cache.bundleVersions('work').get('plugin:p1'), '0001');

    const summaries = cache.listSummaries('work');
    assert.equal(summaries.length, 1);
    const skillDir = summaries[0]!.skillDir;
    assert.equal(skillDir, join(root, 'work', 'plugins', 'acme-eng', 'skills', 'review'));
    assert.ok(existsSync(join(skillDir, 'SKILL.md')));
    assert.equal(
      Buffer.from(cache.readFile(join(skillDir, 'SKILL.md'), skillDir)!.content).toString('utf8'),
      '# Review v1',
    );
    // Sibling skill readable when jailRoot is the plugin's skills dir:
    const siblingPath = join(root, 'work', 'plugins', 'acme-eng', 'skills', 'standard', 'SKILL.md');
    const pluginSkillsJail = join(root, 'work', 'plugins', 'acme-eng', 'skills');
    assert.equal(
      Buffer.from(cache.readFile(siblingPath, pluginSkillsJail)!.content).toString('utf8'),
      '# Standard',
    );

    // Update bundle removes old reference file and replaces SKILL.md on disk
    cache.applySync('work', {
      syncedAt: 2_000,
      removeBundleKeys: [],
      upserts: [{
        bundleKey: 'plugin:p1',
        kind: 'org-plugin',
        dirName: 'acme-eng',
        version: '0002',
        bundleFiles: new Map<string, Uint8Array>([['skills/review/SKILL.md', Buffer.from('# Review v2')]]),
        skills: [{
          id: 'acme-eng:review',
          name: 'review',
          description: 'Review code v2.',
          origin: { ...origin, version: '0002' },
          skillRelDir: 'skills/review',
          files: [{ relPath: 'SKILL.md', size: 11 }],
        }],
      }],
    });
    assert.equal(cache.bundleVersions('work').get('plugin:p1'), '0002');
    assert.equal(existsSync(join(skillDir, 'references', 'rules.md')), false);
    assert.equal(
      Buffer.from(cache.readFile(join(skillDir, 'SKILL.md'), skillDir)!.content).toString('utf8'),
      '# Review v2',
    );

    // If the on-disk cache dir is wiped externally, lastSyncedAt and bundleVersions detect it
    rmSync(join(root, 'work', 'plugins', 'acme-eng'), { recursive: true, force: true });
    assert.equal(cache.lastSyncedAt('work'), null);
    assert.equal(cache.bundleVersions('work').size, 0);

    // Remove bundle deletes metadata cleanly
    cache.applySync('work', { syncedAt: 3_000, removeBundleKeys: ['plugin:p1'], upserts: [] });
    assert.deepEqual(cache.listSummaries('work'), []);
    assert.equal(cache.bundleVersions('work').size, 0);
  } finally {
    close();
  }
});
