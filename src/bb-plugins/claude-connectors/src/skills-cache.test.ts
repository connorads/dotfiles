import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SKILLS_CACHE_MIGRATIONS, SqliteSkillCache } from './skills-cache.ts';

function openCache() {
  const db = new DatabaseSync(':memory:');
  for (const sql of SKILLS_CACHE_MIGRATIONS) db.exec(sql);
  return { db, cache: new SqliteSkillCache(db) };
}

test('SqliteSkillCache stores, updates, isolates by profile, and deletes removed bundles atomically', () => {
  const { db, cache } = openCache();
  try {
    assert.equal(cache.lastSyncedAt('work'), null);
    assert.deepEqual(cache.listSummaries('work'), []);

    const origin = { kind: 'org-plugin' as const, pluginId: 'p1', pluginName: 'acme-eng', marketplace: 'acme/skills', version: '0001' };
    cache.applySync('work', {
      syncedAt: 1_000,
      removeBundleKeys: [],
      upserts: [{
        bundleKey: 'plugin:p1',
        version: '0001',
        skills: [{
          id: 'acme-eng:review',
          name: 'review',
          description: 'Review code carefully.',
          origin,
          files: new Map<string, Uint8Array>([
            ['SKILL.md', Buffer.from('# Review v1')],
            ['references/rules.md', Buffer.from('Rule A')],
          ]),
        }],
      }],
    });

    assert.equal(cache.lastSyncedAt('work'), 1_000);
    assert.equal(cache.lastSyncedAt('other'), null);
    assert.equal(cache.bundleVersions('work').get('plugin:p1'), '0001');
    const summaries = cache.listSummaries('work');
    assert.equal(summaries.length, 1);
    assert.deepEqual(summaries[0]!.files, ['SKILL.md', 'references/rules.md']);
    assert.equal(Buffer.from(cache.readFile('work', 'acme-eng:review', 'SKILL.md')!.content).toString('utf8'), '# Review v1');

    // Update bundle removes old reference file and replaces SKILL.md
    cache.applySync('work', {
      syncedAt: 2_000,
      removeBundleKeys: [],
      upserts: [{
        bundleKey: 'plugin:p1',
        version: '0002',
        skills: [{
          id: 'acme-eng:review',
          name: 'review',
          description: 'Review code v2.',
          origin: { ...origin, version: '0002' },
          files: new Map<string, Uint8Array>([['SKILL.md', Buffer.from('# Review v2')]]),
        }],
      }],
    });
    assert.equal(cache.bundleVersions('work').get('plugin:p1'), '0002');
    assert.equal(cache.readFile('work', 'acme-eng:review', 'references/rules.md'), null);
    assert.equal(Buffer.from(cache.readFile('work', 'acme-eng:review', 'SKILL.md')!.content).toString('utf8'), '# Review v2');

    // Remove bundle deletes skills and files
    cache.applySync('work', { syncedAt: 3_000, removeBundleKeys: ['plugin:p1'], upserts: [] });
    assert.deepEqual(cache.listSummaries('work'), []);
    assert.equal(cache.readFile('work', 'acme-eng:review', 'SKILL.md'), null);
    assert.equal(cache.bundleVersions('work').size, 0);
  } finally {
    db.close();
  }
});
