import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findVaultRoot, VAULT_INDEX_MIGRATIONS, VaultIndexManager, type SqliteDb } from './index.ts';

const tempDirs: string[] = [];

async function makeTempVault(): Promise<{ root: string; db: DatabaseSync; manager: VaultIndexManager }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'obsidian-vault-test-'));
  tempDirs.push(root);
  await mkdir(path.join(root, '.obsidian'), { recursive: true });
  await mkdir(path.join(root, 'notes'), { recursive: true });
  await mkdir(path.join(root, 'sources', 'assets'), { recursive: true });
  await mkdir(path.join(root, 'dup-a'), { recursive: true });
  await mkdir(path.join(root, 'dup-b'), { recursive: true });

  await writeFile(
    path.join(root, 'notes', 'alpha.md'),
    `---
title: Alpha Synthesis
type: synthesis
tags: [architecture, graphs]
aliases: [AlphaAlias]
---
# Alpha Synthesis

Connects to [[sources/beta|Beta Source]], bare [[gamma]], alias [[DeltaAlias]], [[shared]], and [[missing-note]].
Embed: ![[sources/assets/hero.webp|400]]
`,
  );
  await writeFile(
    path.join(root, 'sources', 'beta.md'),
    `---
title: Beta Source
type: source
tags: [graphs]
---
# Beta Source

Points back to [[notes/alpha]].
`,
  );
  await writeFile(
    path.join(root, 'notes', 'gamma.md'),
    `---
title: Gamma Entity
type: entity
aliases: [DeltaAlias]
---
# Gamma Entity

Mentions [[AlphaAlias]].
`,
  );
  await writeFile(path.join(root, 'dup-a', 'shared.md'), '# Shared A\n');
  await writeFile(path.join(root, 'dup-b', 'shared.md'), '# Shared B\n');
  await writeFile(path.join(root, 'sources', 'assets', 'hero.webp'), 'fake-webp');

  const db = new DatabaseSync(':memory:');
  for (const sql of VAULT_INDEX_MIGRATIONS) db.exec(sql);
  const manager = new VaultIndexManager(db as unknown as SqliteDb);
  return { root, db, manager };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('VaultIndexManager', () => {
  it('detects vault root by walking up to .obsidian/', async () => {
    const { root, manager, db } = await makeTempVault();
    try {
      expect(await findVaultRoot(path.join(root, 'notes', 'alpha.md'))).toBe(root);
      expect(await findVaultRoot(path.join(root, 'sources', 'assets'))).toBe(root);
    } finally {
      manager.dispose();
      db.close();
    }
  });

  it('resolves path, bare stem, alias, ambiguous, missing, and asset targets', async () => {
    const { root, manager, db } = await makeTempVault();
    try {
      const res = await manager.resolveTargets(root, 'notes/alpha.md', [
        'sources/beta',
        'gamma',
        'DeltaAlias',
        'shared',
        'missing-note',
        'sources/assets/hero.webp',
      ]);

      expect(res['sources/beta']).toMatchObject({ status: 'resolved', resolvedPath: 'sources/beta.md', kind: 'note' });
      expect(res['gamma']).toMatchObject({ status: 'resolved', resolvedPath: 'notes/gamma.md', kind: 'note' });
      expect(res['DeltaAlias']).toMatchObject({ status: 'resolved', resolvedPath: 'notes/gamma.md', kind: 'note' });
      expect(res['shared']).toMatchObject({ status: 'ambiguous' });
      expect(res['shared']!.candidates).toHaveLength(2);
      expect(res['missing-note']).toMatchObject({ status: 'missing' });
      expect(res['sources/assets/hero.webp']).toMatchObject({
        status: 'resolved',
        resolvedPath: 'sources/assets/hero.webp',
        kind: 'asset',
      });
    } finally {
      manager.dispose();
      db.close();
    }
  });

  it('computes backlinks, local graph, search, and full vault graph', async () => {
    const { root, manager, db } = await makeTempVault();
    try {
      const backlinks = await manager.getBacklinks(root, 'notes/alpha.md');
      expect(backlinks.map((b) => b.srcPath).sort()).toEqual(['notes/gamma.md', 'sources/beta.md']);

      const local = await manager.getLocalGraph(root, 'notes/alpha.md', 1);
      expect(local.nodes.some((n) => n.id === 'notes/alpha.md' && n.hop === 0)).toBe(true);
      expect(local.nodes.some((n) => n.id === 'sources/beta.md' && n.hop === 1)).toBe(true);
      expect(local.nodes.some((n) => n.id === 'missing:missing-note' && !n.exists)).toBe(true);

      const search = await manager.searchNotes(root, 'Alpha');
      expect(search.hits[0]?.relPath).toBe('notes/alpha.md');

      const notesGraph = await manager.getVaultGraph(root, 'host-1', { mode: 'notes' });
      expect(notesGraph.nodes.map((n) => n.id).sort()).toEqual(['notes/alpha.md', 'notes/gamma.md']);
      expect(notesGraph.typeCounts).toMatchObject({ synthesis: 1, entity: 1, source: 1 });

      const linkedGraph = await manager.getVaultGraph(root, 'host-1', { mode: 'linked' });
      expect(linkedGraph.nodes.map((n) => n.id).sort()).toEqual([
        'notes/alpha.md',
        'notes/gamma.md',
        'sources/beta.md',
      ]);
    } finally {
      manager.dispose();
      db.close();
    }
  });
});
