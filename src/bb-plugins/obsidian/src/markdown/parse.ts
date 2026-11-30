import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkFrontmatter from 'remark-frontmatter';
import { parse as parseYaml } from 'yaml';

export interface ParsedFrontmatter {
  title: string | null;
  type: string | null;
  tags: string[];
  aliases: string[];
  dateAdded: string | null;
  properties: Array<{ key: string; value: unknown }>;
}

export interface DocumentHeading {
  depth: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  slug: string;
  line: number;
}

export interface BaseNode {
  type: string;
  position?: {
    start?: { line?: number; column?: number; offset?: number };
    end?: { line?: number; column?: number; offset?: number };
  };
}

export interface ParentNode extends BaseNode {
  children: AstNode[];
}

export interface TextNode extends BaseNode {
  type: 'text';
  value: string;
}

export interface CodeNode extends BaseNode {
  type: 'code';
  lang?: string | null;
  meta?: string | null;
  value: string;
}

export interface InlineCodeNode extends BaseNode {
  type: 'inlineCode';
  value: string;
}

export interface HeadingNode extends ParentNode {
  type: 'heading';
  depth: 1 | 2 | 3 | 4 | 5 | 6;
  slug?: string;
}

export interface LinkNode extends ParentNode {
  type: 'link';
  url: string;
  title?: string | null;
}

export interface ImageNode extends BaseNode {
  type: 'image';
  url: string;
  alt?: string | null;
  title?: string | null;
}

export interface ListNode extends ParentNode {
  type: 'list';
  ordered?: boolean | null;
  start?: number | null;
  spread?: boolean | null;
}

export interface ListItemNode extends ParentNode {
  type: 'listItem';
  checked?: boolean | null;
  spread?: boolean | null;
}

export interface TableNode extends ParentNode {
  type: 'table';
  align?: Array<'left' | 'right' | 'center' | null> | null;
}

export interface ObsidianWikilinkNode extends BaseNode {
  type: 'obsidianWikilink';
  rawTarget: string;
  target: string;
  heading: string | null;
  alias: string | null;
  displayText: string;
}

export interface ObsidianEmbedNode extends BaseNode {
  type: 'obsidianEmbed';
  rawTarget: string;
  target: string;
  heading: string | null;
  alias: string | null;
  width: number | null;
  height: number | null;
}

export interface ObsidianCalloutNode extends ParentNode {
  type: 'obsidianCallout';
  calloutType: string;
  title: string;
  foldable: 'open' | 'closed' | null;
}

export interface ObsidianHighlightNode extends BaseNode {
  type: 'obsidianHighlight';
  value: string;
}

export interface ObsidianTagNode extends BaseNode {
  type: 'obsidianTag';
  tag: string;
}

export interface ObsidianMathNode extends BaseNode {
  type: 'obsidianMath';
  raw: string;
  display: boolean;
}

export type AstNode =
  | ParentNode
  | TextNode
  | CodeNode
  | InlineCodeNode
  | HeadingNode
  | LinkNode
  | ImageNode
  | ListNode
  | ListItemNode
  | TableNode
  | ObsidianWikilinkNode
  | ObsidianEmbedNode
  | ObsidianCalloutNode
  | ObsidianHighlightNode
  | ObsidianTagNode
  | ObsidianMathNode
  | BaseNode;

export interface ParsedDocument {
  root: ParentNode;
  frontmatter: ParsedFrontmatter | null;
  headings: DocumentHeading[];
  wikilinkTargets: string[];
  embedTargets: string[];
}

export interface IndexedLink {
  rawTarget: string;
  target: string;
  heading: string | null;
  alias: string | null;
  isEmbed: boolean;
  lineNum: number;
  snippet: string;
}

export interface IndexedHeading {
  depth: number;
  text: string;
  slug: string;
  lineNum: number;
}

export interface IndexedNoteMeta {
  frontmatter: ParsedFrontmatter | null;
  title: string | null;
  noteType: string | null;
  tags: string[];
  aliases: string[];
  excerpt: string;
  links: IndexedLink[];
  headings: IndexedHeading[];
}

const processor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml'])
  .use(remarkGfm);

export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section';
}

function normalizeStringList(value: unknown, stripHash = false): string[] {
  const items: string[] = [];
  if (typeof value === 'string') {
    for (const part of value.split(/[,\s]+/)) {
      const cleaned = stripHash ? part.trim().replace(/^#/, '') : part.trim();
      if (cleaned) items.push(cleaned);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string' || typeof entry === 'number') {
        const cleaned = stripHash ? String(entry).trim().replace(/^#/, '') : String(entry).trim();
        if (cleaned) items.push(cleaned);
      }
    }
  }
  return [...new Set(items)];
}

export function parseFrontmatterYaml(yamlSource: string): ParsedFrontmatter | null {
  try {
    const parsed = parseYaml(yamlSource);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : null;
    const type = typeof record.type === 'string' && record.type.trim() ? record.type.trim() : null;
    const tags = normalizeStringList(record.tags ?? record.tag, true);
    const aliases = normalizeStringList(record.aliases ?? record.alias, false);
    const rawDate = record.date_added ?? record.date ?? record.created;
    const dateAdded =
      rawDate instanceof Date
        ? rawDate.toISOString().slice(0, 10)
        : typeof rawDate === 'string' && rawDate.trim()
          ? rawDate.trim()
          : typeof rawDate === 'number'
            ? String(rawDate)
            : null;
    const properties = Object.entries(record).map(([key, value]) => ({ key, value }));
    return { title, type, tags, aliases, dateAdded, properties };
  } catch {
    return null;
  }
}

/**
 * Escapes unescaped pipes inside `[[...]]` on GFM table lines so remark-gfm
 * does not split a wikilink alias across table cells.
 */
function protectTableWikilinkPipes(markdown: string): string {
  const lines = markdown.split('\n');
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fenceChar) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar || !line.includes('|') || !line.includes('[[')) continue;

    // Only touch lines that look like GFM table rows (contain at least one `|` outside `[[...]]`).
    let out = '';
    let inCode = false;
    let codeTicks = 0;
    let inWiki = false;
    let cursor = 0;
    while (cursor < line.length) {
      if (!inWiki && line[cursor] === '`') {
        let end = cursor;
        while (end < line.length && line[end] === '`') end += 1;
        const count = end - cursor;
        if (!inCode) {
          inCode = true;
          codeTicks = count;
        } else if (count === codeTicks) {
          inCode = false;
          codeTicks = 0;
        }
        out += line.slice(cursor, end);
        cursor = end;
        continue;
      }
      if (!inCode && !inWiki && line.startsWith('[[', cursor)) {
        inWiki = true;
        out += '[[';
        cursor += 2;
        continue;
      }
      if (inWiki && line.startsWith(']]', cursor)) {
        inWiki = false;
        out += ']]';
        cursor += 2;
        continue;
      }
      if (inWiki && line[cursor] === '|' && line[cursor - 1] !== '\\') {
        out += '\\|';
        cursor += 1;
        continue;
      }
      out += line[cursor]!;
      cursor += 1;
    }
    lines[i] = out;
  }

  return lines.join('\n');
}

function parseWikilinkInner(rawInner: string): {
  rawTarget: string;
  target: string;
  heading: string | null;
  alias: string | null;
} | null {
  const unescaped = rawInner.replace(/\\\|/g, '|');
  const pipeIdx = unescaped.indexOf('|');
  const rawPart = (pipeIdx === -1 ? unescaped : unescaped.slice(0, pipeIdx)).trim();
  const aliasPart = pipeIdx === -1 ? null : unescaped.slice(pipeIdx + 1).trim();
  if (!rawPart) return null;

  const hashIdx = rawPart.indexOf('#');
  const target = (hashIdx === -1 ? rawPart : rawPart.slice(0, hashIdx)).trim();
  const heading = hashIdx === -1 ? null : rawPart.slice(hashIdx + 1).trim() || null;
  if (!target && !heading) return null;

  return {
    rawTarget: rawPart,
    target,
    heading,
    alias: aliasPart && aliasPart.length > 0 ? aliasPart : null,
  };
}

function parseEmbedDimensions(alias: string | null): {
  width: number | null;
  height: number | null;
  cleanAlias: string | null;
} {
  if (!alias) return { width: null, height: null, cleanAlias: null };
  const match = /^(\d{2,4})(?:x(\d{2,4}))?$/i.exec(alias);
  if (!match) return { width: null, height: null, cleanAlias: alias };
  return {
    width: Number(match[1]),
    height: match[2] ? Number(match[2]) : null,
    cleanAlias: null,
  };
}

function defaultDisplayText(target: string, heading: string | null, alias: string | null): string {
  if (alias) return alias;
  if (!target && heading) return heading;
  const cleaned = target.replace(/\.md$/i, '');
  const base = cleaned.split('/').at(-1) ?? cleaned;
  return heading ? `${base} > ${heading}` : base;
}

function nodeToRawText(node: AstNode): string | null {
  if (node.type === 'text') return (node as TextNode).value;
  if (node.type === 'emphasis' || node.type === 'strong') {
    const marker = node.type === 'emphasis' ? '_' : '__';
    const children = (node as ParentNode).children;
    const parts: string[] = [];
    for (const child of children) {
      const text = nodeToRawText(child);
      if (text === null) return null;
      parts.push(text);
    }
    return `${marker}${parts.join('')}${marker}`;
  }
  return null;
}

function tryCoalesceWikilinkSpan(
  children: AstNode[],
  startIndex: number,
  initialValue: string,
): { combined: string; nextIndex: number } | null {
  let combined = initialValue;
  let j = startIndex + 1;
  while (j < children.length) {
    const piece = nodeToRawText(children[j]!);
    if (piece === null) return null;
    combined += piece;
    j += 1;
    if (piece.includes(']]')) {
      return { combined, nextIndex: j };
    }
  }
  return null;
}

/**
 * Re-joins wikilinks/embeds that remark-parse split across `emphasis` nodes
 * because of underscores inside filenames (e.g. `[[foo_bar_baz]]`).
 */
function coalesceSplitWikilinks(children: AstNode[]): AstNode[] {
  const result: AstNode[] = [];
  let i = 0;
  while (i < children.length) {
    const node = children[i]!;
    if (node.type === 'text') {
      const value = (node as TextNode).value;
      const lastOpen = value.lastIndexOf('[[');
      const lastClose = value.lastIndexOf(']]');
      if (lastOpen !== -1 && lastOpen > lastClose) {
        const merged = tryCoalesceWikilinkSpan(children, i, value);
        if (merged) {
          result.push({ type: 'text', value: merged.combined } as TextNode);
          i = merged.nextIndex;
          continue;
        }
      }
    }
    result.push(node);
    i += 1;
  }
  return result;
}

function tokenizeObsidianText(
  value: string,
  wikilinkTargets: Set<string>,
  embedTargets: Set<string>,
): AstNode[] {
  // Strip Obsidian %%...%% comments first.
  const stripped = value.replace(/%%[\s\S]*?%%/g, '');
  if (!stripped) return [];

  const nodes: AstNode[] = [];
  const tokenRe =
    /(!?\[\[[^\]\n]+\]\])|(==[^=\n]+==)|(\$\$[^$\n]+\$\$)|(\$(?!\s)[^$\n]+?(?<!\s)\$)|((?:^|(?<=\s))#[A-Za-z][A-Za-z0-9_/-]*)/g;

  let cursor = 0;
  for (const match of stripped.matchAll(tokenRe)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      nodes.push({ type: 'text', value: stripped.slice(cursor, index) } as TextNode);
    }

    const [full, wikiToken, highlightToken, displayMath, inlineMath, tagToken] = match;

    if (wikiToken) {
      const isEmbed = wikiToken.startsWith('!');
      const inner = wikiToken.slice(isEmbed ? 3 : 2, -2);
      const parsed = parseWikilinkInner(inner);
      if (!parsed) {
        nodes.push({ type: 'text', value: full } as TextNode);
      } else if (isEmbed) {
        const dims = parseEmbedDimensions(parsed.alias);
        if (parsed.target) embedTargets.add(parsed.target);
        nodes.push({
          type: 'obsidianEmbed',
          rawTarget: parsed.rawTarget,
          target: parsed.target,
          heading: parsed.heading,
          alias: dims.cleanAlias,
          width: dims.width,
          height: dims.height,
        } as ObsidianEmbedNode);
      } else {
        if (parsed.target) wikilinkTargets.add(parsed.target);
        nodes.push({
          type: 'obsidianWikilink',
          rawTarget: parsed.rawTarget,
          target: parsed.target,
          heading: parsed.heading,
          alias: parsed.alias,
          displayText: defaultDisplayText(parsed.target, parsed.heading, parsed.alias),
        } as ObsidianWikilinkNode);
      }
    } else if (highlightToken) {
      nodes.push({
        type: 'obsidianHighlight',
        value: highlightToken.slice(2, -2),
      } as ObsidianHighlightNode);
    } else if (displayMath) {
      nodes.push({
        type: 'obsidianMath',
        raw: displayMath,
        display: true,
      } as ObsidianMathNode);
    } else if (inlineMath) {
      nodes.push({
        type: 'obsidianMath',
        raw: inlineMath,
        display: false,
      } as ObsidianMathNode);
    } else if (tagToken) {
      nodes.push({
        type: 'obsidianTag',
        tag: tagToken.slice(1),
      } as ObsidianTagNode);
    }

    cursor = index + full.length;
  }

  if (cursor < stripped.length) {
    nodes.push({ type: 'text', value: stripped.slice(cursor) } as TextNode);
  }

  return nodes;
}

function extractPlainText(node: AstNode): string {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'obsidianHighlight') {
    return (node as TextNode).value;
  }
  if (node.type === 'obsidianWikilink') {
    return (node as ObsidianWikilinkNode).displayText;
  }
  if (node.type === 'obsidianTag') {
    return `#${(node as ObsidianTagNode).tag}`;
  }
  if ('children' in node && Array.isArray((node as ParentNode).children)) {
    return (node as ParentNode).children.map(extractPlainText).join('');
  }
  return '';
}

function tryConvertCallout(blockquote: ParentNode): ObsidianCalloutNode | null {
  const first = blockquote.children[0];
  if (!first || first.type !== 'paragraph') return null;
  const firstPara = first as ParentNode;
  const firstChild = firstPara.children[0];
  if (!firstChild || firstChild.type !== 'text') return null;

  const textVal = (firstChild as TextNode).value;
  const match = /^\[!([a-zA-Z0-9_-]+)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n([\s\S]*))?$/.exec(textVal);
  if (!match) return null;

  const calloutType = match[1]!.toLowerCase();
  const foldMarker = match[2];
  const explicitTitle = match[3]?.trim() ?? '';
  const remainder = match[4] ?? '';

  const foldable: 'open' | 'closed' | null =
    foldMarker === '+' ? 'open' : foldMarker === '-' ? 'closed' : null;
  const title =
    explicitTitle ||
    calloutType.charAt(0).toUpperCase() + calloutType.slice(1).replace(/-/g, ' ');

  const restFirstParaChildren = firstPara.children.slice(1);
  const newBody: AstNode[] = [];

  if (remainder.length > 0 || restFirstParaChildren.length > 0) {
    const bodyParaChildren: AstNode[] = [];
    if (remainder.length > 0) {
      bodyParaChildren.push({ type: 'text', value: remainder } as TextNode);
    } else if (restFirstParaChildren[0]?.type === 'break') {
      restFirstParaChildren.shift();
    }
    bodyParaChildren.push(...restFirstParaChildren);
    if (bodyParaChildren.length > 0) {
      newBody.push({ type: 'paragraph', children: bodyParaChildren } as ParentNode);
    }
  }
  newBody.push(...blockquote.children.slice(1));

  return {
    type: 'obsidianCallout',
    calloutType,
    title,
    foldable,
    children: newBody,
    position: blockquote.position,
  };
}

export function parseObsidianMarkdown(markdown: string): ParsedDocument {
  const protectedMd = protectTableWikilinkPipes(markdown);
  const rawTree = processor.parse(protectedMd) as unknown as ParentNode;

  let frontmatter: ParsedFrontmatter | null = null;
  const headings: DocumentHeading[] = [];
  const slugCounts = new Map<string, number>();
  const wikilinkTargets = new Set<string>();
  const embedTargets = new Set<string>();

  // Strip standalone multi-line %% comment paragraphs cleanly.
  const transformChildren = (parent: ParentNode, skipInline: boolean): void => {
    const coalesced = skipInline ? parent.children : coalesceSplitWikilinks(parent.children);
    const next: AstNode[] = [];

    for (const child of coalesced) {
      if (child.type === 'yaml' && 'value' in child && typeof (child as TextNode).value === 'string') {
        frontmatter = parseFrontmatterYaml((child as TextNode).value);
        continue;
      }

      if (child.type === 'blockquote' && 'children' in child) {
        const callout = tryConvertCallout(child as ParentNode);
        if (callout) {
          transformChildren(callout, false);
          next.push(callout);
          continue;
        }
      }

      if (child.type === 'text' && !skipInline) {
        next.push(...tokenizeObsidianText((child as TextNode).value, wikilinkTargets, embedTargets));
        continue;
      }

      if (child.type === 'paragraph' && 'children' in child) {
        // Handle single-paragraph display math $$...$$ cleanly
        const para = child as ParentNode;
        if (
          para.children.length === 1 &&
          para.children[0]?.type === 'text' &&
          /^\$\$[\s\S]+\$\$$/.test((para.children[0] as TextNode).value.trim())
        ) {
          next.push({
            type: 'obsidianMath',
            raw: (para.children[0] as TextNode).value.trim(),
            display: true,
          } as ObsidianMathNode);
          continue;
        }
      }

      if ('children' in child && Array.isArray((child as ParentNode).children)) {
        const isCodeLike = child.type === 'code' || child.type === 'inlineCode';
        transformChildren(child as ParentNode, skipInline || isCodeLike);

        // Drop paragraphs that became empty after stripping %%comments%%.
        if (child.type === 'paragraph' && (child as ParentNode).children.length === 0) {
          continue;
        }
      }

      if (child.type === 'heading') {
        const h = child as HeadingNode;
        const text = extractPlainText(h).trim();
        const baseSlug = slugifyHeading(text);
        const count = slugCounts.get(baseSlug) ?? 0;
        slugCounts.set(baseSlug, count + 1);
        const slug = count === 0 ? baseSlug : `${baseSlug}-${count}`;
        h.slug = slug;
        headings.push({
          depth: h.depth,
          text,
          slug,
          line: h.position?.start?.line ?? 1,
        });
      }

      next.push(child);
    }

    parent.children = next;
  };

  transformChildren(rawTree, false);

  return {
    root: rawTree,
    frontmatter,
    headings,
    wikilinkTargets: [...wikilinkTargets],
    embedTargets: [...embedTargets],
  };
}

/**
 * Lightweight, fast extractor used by the server SQLite indexer across 11k+ files.
 * Skips full remark AST construction while respecting frontmatter, fenced code blocks,
 * inline code, wikilinks, embeds, inline tags, and headings.
 */
export function extractNoteIndexMeta(markdown: string): IndexedNoteMeta {
  let frontmatter: ParsedFrontmatter | null = null;
  let bodyStartOffset = 0;
  let startLineNum = 1;

  if (markdown.startsWith('---\n') || markdown.startsWith('---\r\n')) {
    const closeMatch = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown.slice(3));
    if (closeMatch && closeMatch.index !== undefined) {
      const yamlEnd = 3 + closeMatch.index;
      frontmatter = parseFrontmatterYaml(markdown.slice(4, yamlEnd));
      bodyStartOffset = yamlEnd + closeMatch[0].length;
      startLineNum = markdown.slice(0, bodyStartOffset).split('\n').length;
    }
  }

  const body = markdown.slice(bodyStartOffset);
  const lines = body.split('\n');
  const links: IndexedLink[] = [];
  const headings: IndexedHeading[] = [];
  const tagSet = new Set<string>(frontmatter?.tags ?? []);
  const slugCounts = new Map<string, number>();

  let firstH1: string | null = null;
  const excerptLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNum = startLineNum + i;

    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fenceChar) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    // Strip inline code spans and %%comments%% before extracting links/tags.
    const cleanLine = line.replace(/`[^`]*`/g, ' ').replace(/%%[^%]*%%/g, '');

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(cleanLine);
    if (headingMatch) {
      const depth = headingMatch[1]!.length;
      const text = headingMatch[2]!.trim();
      if (depth === 1 && !firstH1) firstH1 = text;
      const baseSlug = slugifyHeading(text);
      const count = slugCounts.get(baseSlug) ?? 0;
      slugCounts.set(baseSlug, count + 1);
      headings.push({
        depth,
        text,
        slug: count === 0 ? baseSlug : `${baseSlug}-${count}`,
        lineNum,
      });
    } else if (excerptLines.length < 3) {
      const trimmed = cleanLine.trim();
      if (trimmed && !trimmed.startsWith('![[') && !trimmed.startsWith('---')) {
        excerptLines.push(trimmed);
      }
    }

    // Extract [[wikilinks]] and ![[embeds]]
    for (const match of cleanLine.matchAll(/(!?)\[\[([^\]\n]+)\]\]/g)) {
      const isEmbed = match[1] === '!';
      const parsed = parseWikilinkInner(match[2]!);
      if (!parsed || !parsed.target) continue;
      links.push({
        rawTarget: parsed.rawTarget,
        target: parsed.target,
        heading: parsed.heading,
        alias: parsed.alias,
        isEmbed,
        lineNum,
        snippet: line.trim().slice(0, 220),
      });
    }

    // Extract inline #tags
    for (const tagMatch of cleanLine.matchAll(/(?:^|(?<=\s))#([A-Za-z][A-Za-z0-9_/-]*)/g)) {
      tagSet.add(tagMatch[1]!);
    }
  }

  return {
    frontmatter,
    title: frontmatter?.title ?? firstH1,
    noteType: frontmatter?.type ?? null,
    tags: [...tagSet],
    aliases: frontmatter?.aliases ?? [],
    excerpt: excerptLines.join(' ').slice(0, 280),
    links,
    headings,
  };
}

/**
 * Extracts either the body without frontmatter, or a specific heading section
 * (up to the next heading of equal or higher level), bounded to `maxChars`.
 */
export function extractSectionMarkdown(
  markdown: string,
  headingQuery: string | null | undefined,
  maxChars: number,
): { markdown: string; truncated: boolean } {
  let body = markdown;
  if (body.startsWith('---\n') || body.startsWith('---\r\n')) {
    const closeMatch = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(body.slice(3));
    if (closeMatch && closeMatch.index !== undefined) {
      body = body.slice(3 + closeMatch.index + closeMatch[0].length);
    }
  }

  if (headingQuery && headingQuery.trim()) {
    const wantedSlug = slugifyHeading(headingQuery);
    const wantedLower = headingQuery.trim().toLowerCase();
    const lines = body.split('\n');
    let startIdx = -1;
    let startDepth = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(lines[i]!);
      if (!m) continue;
      const depth = m[1]!.length;
      const text = m[2]!.trim();
      if (startIdx === -1) {
        if (text.toLowerCase() === wantedLower || slugifyHeading(text) === wantedSlug) {
          startIdx = i;
          startDepth = depth;
        }
      } else if (depth <= startDepth) {
        body = lines.slice(startIdx, i).join('\n');
        startIdx = -2;
        break;
      }
    }
    if (startIdx >= 0) {
      body = lines.slice(startIdx).join('\n');
    }
  }

  const trimmed = body.trim();
  if (trimmed.length <= maxChars) {
    return { markdown: trimmed, truncated: false };
  }
  return { markdown: `${trimmed.slice(0, maxChars).trimEnd()}\n\n…`, truncated: true };
}
