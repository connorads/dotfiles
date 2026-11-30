import { describe, expect, it } from 'vitest';
import {
  extractNoteIndexMeta,
  extractSectionMarkdown,
  parseObsidianMarkdown,
  slugifyHeading,
  type AstNode,
  type ObsidianCalloutNode,
  type ObsidianEmbedNode,
  type ObsidianWikilinkNode,
  type ParentNode,
} from './parse.ts';

function collectByType<T extends AstNode>(root: ParentNode, type: string): T[] {
  const out: T[] = [];
  const walk = (node: AstNode) => {
    if (node.type === type) out.push(node as T);
    if ('children' in node && Array.isArray((node as ParentNode).children)) {
      for (const child of (node as ParentNode).children) walk(child);
    }
  };
  walk(root);
  return out;
}

describe('parseObsidianMarkdown', () => {
  it('parses YAML frontmatter cleanly and removes it from body AST', () => {
    const md = `---
title: "The 3D assetization gap"
type: synthesis
tags:
  - 3d-generation
  - game-development
aliases:
  - Assetization Gap
date_added: 2026-09-10
---

# Heading

Body with [[sources/survey|Survey]].
`;
    const doc = parseObsidianMarkdown(md);
    expect(doc.frontmatter?.title).toBe('The 3D assetization gap');
    expect(doc.frontmatter?.type).toBe('synthesis');
    expect(doc.frontmatter?.tags).toEqual(['3d-generation', 'game-development']);
    expect(doc.frontmatter?.aliases).toEqual(['Assetization Gap']);
    expect(doc.frontmatter?.dateAdded).toBe('2026-09-10');
    expect(collectByType(doc.root, 'yaml')).toHaveLength(0);
    expect(doc.wikilinkTargets).toEqual(['sources/survey']);
  });

  it('preserves wikilinks with underscores (no accidental emphasis split)', () => {
    const doc = parseObsidianMarkdown('See [[notes/my_cool_note_name]] and [[a_b_c|Display]].');
    const links = collectByType<ObsidianWikilinkNode>(doc.root, 'obsidianWikilink');
    expect(links).toHaveLength(2);
    expect(links[0]!.target).toBe('notes/my_cool_note_name');
    expect(links[1]!.target).toBe('a_b_c');
    expect(links[1]!.alias).toBe('Display');
  });

  it('preserves wikilink aliases inside GFM tables', () => {
    const md = `| Topic | Source |
| --- | --- |
| Render | [[sources/my-source|My Source]] |
| Second | [[notes/other#Part 1|Part One]] |`;
    const doc = parseObsidianMarkdown(md);
    const links = collectByType<ObsidianWikilinkNode>(doc.root, 'obsidianWikilink');
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ target: 'sources/my-source', displayText: 'My Source' });
    expect(links[1]).toMatchObject({
      target: 'notes/other',
      heading: 'Part 1',
      displayText: 'Part One',
    });
  });

  it('parses embeds with dimensions and note transclusions', () => {
    const md = '![[sources/assets/hero.webp|400x300]]\n\n![[notes/summary#Key Points]]';
    const doc = parseObsidianMarkdown(md);
    const embeds = collectByType<ObsidianEmbedNode>(doc.root, 'obsidianEmbed');
    expect(embeds).toHaveLength(2);
    expect(embeds[0]).toMatchObject({
      target: 'sources/assets/hero.webp',
      width: 400,
      height: 300,
      alias: null,
    });
    expect(embeds[1]).toMatchObject({
      target: 'notes/summary',
      heading: 'Key Points',
      width: null,
      height: null,
    });
  });

  it('parses Obsidian callouts with fold markers and custom titles', () => {
    const md = `> [!warning]- Careful here
> First line with [[notes/a]].
>
> Second paragraph.`;
    const doc = parseObsidianMarkdown(md);
    const callouts = collectByType<ObsidianCalloutNode>(doc.root, 'obsidianCallout');
    expect(callouts).toHaveLength(1);
    expect(callouts[0]).toMatchObject({
      calloutType: 'warning',
      title: 'Careful here',
      foldable: 'closed',
    });
    expect(collectByType(callouts[0]!, 'obsidianWikilink')).toHaveLength(1);
  });

  it('strips %%comments%% and parses ==highlights== and #tags outside code', () => {
    const md = 'Visible ==marked== %%hidden comment%% #ai/agents and `[[not-a-link]]` and #123';
    const doc = parseObsidianMarkdown(md);
    expect(collectByType(doc.root, 'obsidianHighlight')).toHaveLength(1);
    expect(collectByType(doc.root, 'obsidianTag')).toEqual([
      expect.objectContaining({ tag: 'ai/agents' }),
    ]);
    expect(collectByType(doc.root, 'obsidianWikilink')).toHaveLength(0);
    expect(JSON.stringify(doc.root)).not.toContain('hidden comment');
  });

  it('deduplicates heading slugs deterministically', () => {
    const doc = parseObsidianMarkdown('# Overview\n## Overview\n## Overview');
    expect(doc.headings.map((h) => h.slug)).toEqual(['overview', 'overview-1', 'overview-2']);
    expect(slugifyHeading('The 3D assetization gap!')).toBe('the-3d-assetization-gap');
  });
});

describe('extractNoteIndexMeta & extractSectionMarkdown', () => {
  it('ignores links inside fenced and inline code', () => {
    const md = `---
title: Test
type: entity
tags: [tooling]
---
# Test

Real [[notes/real-target|Real]].
\`[[inline-code]]\`
\`\`\`md
[[fenced-code]]
\`\`\`
`;
    const meta = extractNoteIndexMeta(md);
    expect(meta.title).toBe('Test');
    expect(meta.noteType).toBe('entity');
    expect(meta.links.map((l) => l.target)).toEqual(['notes/real-target']);
  });

  it('extracts a specific heading section cleanly', () => {
    const md = `---\ntitle: X\n---\n# Top\n\nIntro\n\n## Details\n\nLine A\n\n### Sub\n\nLine B\n\n## Next\n\nIgnored`;
    const section = extractSectionMarkdown(md, 'Details', 2000);
    expect(section.markdown).toContain('Line A');
    expect(section.markdown).toContain('Line B');
    expect(section.markdown).not.toContain('Ignored');
  });
});
