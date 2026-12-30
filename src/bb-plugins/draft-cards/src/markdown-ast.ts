import type {
  BlockNode,
  HeadingLevel,
  InlineNode,
  ListItemNode,
  ParseMode,
  SafeUrl,
} from './types.ts';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const MAX_BLOCKQUOTE_DEPTH = 16;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeUrl(raw: string): SafeUrl | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export interface BacktickSearchOptions {
  readonly allowNewlines?: boolean;
  readonly allowLonger?: boolean;
}

export function findClosingBacktickRun(
  text: string,
  from: number,
  tickLen: number,
  options: BacktickSearchOptions = {},
): { readonly start: number; readonly end: number } | null {
  const { allowNewlines = false, allowLonger = false } = options;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (!allowNewlines && ch === '\n') {
      return null;
    }
    if (ch === '`') {
      let runEnd = i;
      while (text[runEnd] === '`') {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      if (allowLonger ? runLen >= tickLen : runLen === tickLen) {
        return { start: i, end: runEnd };
      }
      i = runEnd - 1;
    }
  }
  return null;
}

function isWordBoundaryBefore(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1] ?? '';
  return /[\s([{"'—–-]/.test(prev);
}

function isAlnum(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9]/.test(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

function findClosingDelimiter(
  text: string,
  from: number,
  delimiter: string,
  requireNonWordAfter: boolean,
): number {
  const dLen = delimiter.length;
  for (let i = from; i <= text.length - dLen; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text.startsWith(delimiter, i)) {
      let runEnd = i + dLen;
      while (text[runEnd] === delimiter[0]) {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      // A `**` inside single-delimiter text belongs to nested bold.
      if (dLen === 1 && runLen === 2) {
        i += 1;
        continue;
      }
      // A run of three closes nested emphasis first, as in `***both***`.
      const close = runLen === 3 ? runEnd - dLen : i;
      // Do not close with whitespace right before the closing delimiter.
      if (i > from && !isWhitespace(text[i - 1])) {
        if (requireNonWordAfter && isAlnum(text[close + dLen])) {
          continue;
        }
        return close;
      }
    }
  }
  return -1;
}

export function parseMarkdownLinkAt(
  text: string,
  start: number,
): { readonly label: string; readonly rawUrl: string; readonly end: number } | null {
  if (text[start] !== '[') return null;

  let bracketDepth = 0;
  let closeBracket = -1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        closeBracket = i;
        break;
      }
    }
  }
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return null;

  let parenDepth = 0;
  let closeParen = -1;
  for (let i = closeBracket + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = i;
        break;
      }
    } else if (ch === '\n') {
      return null;
    }
  }
  if (closeParen === -1) return null;

  const label = text.slice(start + 1, closeBracket);
  let rawUrl = text.slice(closeBracket + 2, closeParen).trim();
  // Strip optional surrounding angle brackets `<https://example.com>`
  if (rawUrl.startsWith('<') && rawUrl.endsWith('>')) {
    rawUrl = rawUrl.slice(1, -1).trim();
  }
  // Drop optional Markdown title after whitespace (`url "title"`)
  const titleSplit = /\s+["']/.exec(rawUrl);
  if (titleSplit && titleSplit.index > 0) {
    rawUrl = rawUrl.slice(0, titleSplit.index).trim();
  }

  rawUrl = rawUrl.replace(/\\([!-/:-@[-`{-~])/g, '$1');

  return { label, rawUrl, end: closeParen + 1 };
}

function parseSlackAngleLinkAt(
  text: string,
  start: number,
): { readonly rawUrl: string; readonly label: string | null; readonly end: number } | null {
  if (text[start] !== '<') return null;
  const close = text.indexOf('>', start + 1);
  if (close === -1) return null;
  const inner = text.slice(start + 1, close);
  if (inner.includes('\n') || inner.includes('<')) return null;

  const pipeIdx = inner.indexOf('|');
  const rawUrl = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
  const label = pipeIdx === -1 ? null : inner.slice(pipeIdx + 1);

  // Only treat angle brackets as Slack links when the target looks like a URI scheme
  // so raw HTML tags like <b> or <script> stay literal text.
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
    return null;
  }

  return { rawUrl, label, end: close + 1 };
}

function trimTrailingUrlPunctuation(raw: string): string {
  let result = raw;
  while (result.length > 0) {
    const last = result[result.length - 1];
    if (
      last === '.' ||
      last === ',' ||
      last === ';' ||
      last === ':' ||
      last === '!' ||
      last === '?' ||
      last === "'"
    ) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ')' || last === ']' || last === '}') {
      const openCh = last === ')' ? '(' : last === ']' ? '[' : '{';
      let opens = 0;
      let closes = 0;
      for (const ch of result) {
        if (ch === openCh) opens += 1;
        else if (ch === last) closes += 1;
      }
      if (closes > opens) {
        result = result.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return result;
}

function pushText(nodes: InlineNode[], value: string): void {
  if (value.length === 0) return;
  const prev = nodes[nodes.length - 1];
  if (prev && prev.type === 'text') {
    nodes[nodes.length - 1] = { type: 'text', value: prev.value + value };
  } else {
    nodes.push({ type: 'text', value });
  }
}

interface SanitizedLinkInput {
  readonly rawUrl: string;
  readonly label: string | null;
  readonly emptyLabelFallback: (safeHref: SafeUrl) => string;
}

function pushSanitizedLink(
  nodes: InlineNode[],
  link: SanitizedLinkInput,
  mode: ParseMode,
): void {
  const safeHref = sanitizeUrl(link.rawUrl);
  if (safeHref) {
    const labelNodes: readonly InlineNode[] =
      link.label !== null && link.label.length > 0
        ? parseInlines(link.label, mode, false)
        : [{ type: 'text', value: link.emptyLabelFallback(safeHref) }];
    nodes.push({ type: 'link', label: labelNodes, href: safeHref });
  } else {
    pushText(nodes, link.label !== null && link.label.length > 0 ? link.label : link.rawUrl);
  }
}

export function parseInlines(
  text: string,
  mode: ParseMode = 'markdown',
  allowLinks = true,
): readonly InlineNode[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const nodes: InlineNode[] = [];
  let i = 0;

  const tryDelimited = (
    delimiter: string,
    nodeType: 'strong' | 'em' | 'strike',
    requireWordBoundary: boolean,
  ): boolean => {
    const dLen = delimiter.length;
    if (!normalized.startsWith(delimiter, i)) return false;
    if (dLen === 1 && normalized[i + 1] === delimiter) return false;
    if (isWhitespace(normalized[i + dLen])) return false;
    if (requireWordBoundary && isAlnum(normalized[i - 1])) return false;
    const close = findClosingDelimiter(normalized, i + dLen, delimiter, requireWordBoundary);
    if (close === -1) return false;
    nodes.push({
      type: nodeType,
      children: parseInlines(normalized.slice(i + dLen, close), mode, allowLinks),
    });
    i = close + dLen;
    return true;
  };

  while (i < normalized.length) {
    const ch = normalized[i] ?? '';

    if (ch === '\n') {
      nodes.push({ type: 'break' });
      i += 1;
      continue;
    }

    // Backslash escape for formatting characters in markdown/slack/whatsapp modes.
    if (ch === '\\' && mode !== 'linkedin' && i + 1 < normalized.length) {
      const next = normalized[i + 1] ?? '';
      if (/[\\*_~`[\]()<>#]/.test(next)) {
        pushText(nodes, next);
        i += 2;
        continue;
      }
    }

    // Inline code span with CommonMark backtick-run matching.
    if (ch === '`' && mode !== 'linkedin') {
      let openEnd = i;
      while (normalized[openEnd] === '`') {
        openEnd += 1;
      }
      const openLen = openEnd - i;
      const close = findClosingBacktickRun(normalized, openEnd, openLen);
      if (close && close.start > openEnd) {
        let codeContent = normalized.slice(openEnd, close.start);
        if (
          codeContent.length >= 2 &&
          codeContent.startsWith(' ') &&
          codeContent.endsWith(' ') &&
          codeContent.trim().length > 0
        ) {
          codeContent = codeContent.slice(1, -1);
        }
        nodes.push({ type: 'code', value: codeContent });
        i = close.end;
        continue;
      }
      pushText(nodes, normalized.slice(i, openEnd));
      i = openEnd;
      continue;
    }

    // Slack angle links: <https://...|label> or <https://...>
    if (ch === '<' && mode === 'slack' && allowLinks) {
      const parsed = parseSlackAngleLinkAt(normalized, i);
      if (parsed) {
        pushSanitizedLink(
          nodes,
          { rawUrl: parsed.rawUrl, label: parsed.label, emptyLabelFallback: () => parsed.rawUrl },
          mode,
        );
        i = parsed.end;
        continue;
      }
    }

    // Markdown links: [label](url)
    if (ch === '[' && (mode === 'markdown' || mode === 'slack') && allowLinks) {
      const parsed = parseMarkdownLinkAt(normalized, i);
      if (parsed) {
        pushSanitizedLink(
          nodes,
          { rawUrl: parsed.rawUrl, label: parsed.label, emptyLabelFallback: safeHref => safeHref },
          mode,
        );
        i = parsed.end;
        continue;
      }
    }

    // Bare HTTP(S) autolinks in all modes.
    if (
      allowLinks &&
      (normalized.startsWith('https://', i) || normalized.startsWith('http://', i)) &&
      isWordBoundaryBefore(normalized, i)
    ) {
      const rest = normalized.slice(i);
      const urlMatch = /^https?:\/\/[^\s<>"]+/.exec(rest);
      if (urlMatch) {
        const candidate = trimTrailingUrlPunctuation(urlMatch[0]);
        const safeHref = sanitizeUrl(candidate);
        if (safeHref) {
          nodes.push({
            type: 'link',
            label: [{ type: 'text', value: candidate }],
            href: safeHref,
          });
          i += candidate.length;
          continue;
        }
      }
    }

    // Delimited emphasis / strong / strikethrough.
    if (mode !== 'linkedin') {
      const strongSingle = mode === 'slack' || mode === 'whatsapp';
      if (
        tryDelimited('**', 'strong', false) ||
        tryDelimited('~~', 'strike', false) ||
        tryDelimited('*', strongSingle ? 'strong' : 'em', strongSingle) ||
        (strongSingle && tryDelimited('~', 'strike', true)) ||
        tryDelimited('_', 'em', true)
      ) {
        continue;
      }
    }

    // @mention (avoiding email addresses because email local-part char before `@` fails boundary check).
    if (ch === '@' && mode !== 'whatsapp' && isWordBoundaryBefore(normalized, i)) {
      const rest = normalized.slice(i);
      const match = /^@[a-zA-Z0-9][a-zA-Z0-9._-]{0,38}/.exec(rest);
      if (match) {
        const handle = match[0].replace(/\.+$/, '');
        if (handle.length > 1) {
          nodes.push({ type: 'mention', handle });
          i += handle.length;
          continue;
        }
      }
    }

    // Slack #channel pill.
    if (ch === '#' && mode === 'slack' && isWordBoundaryBefore(normalized, i)) {
      const rest = normalized.slice(i);
      const match = /^#[a-z0-9][a-z0-9_-]{0,79}/.exec(rest);
      if (match) {
        nodes.push({ type: 'channel', name: match[0] });
        i += match[0].length;
        continue;
      }
    }

    // LinkedIn #hashtag highlight.
    if (ch === '#' && mode === 'linkedin' && isWordBoundaryBefore(normalized, i)) {
      const rest = normalized.slice(i);
      const match = /^#[a-zA-Z][a-zA-Z0-9_]{0,60}/.exec(rest);
      if (match) {
        nodes.push({ type: 'hashtag', tag: match[0] });
        i += match[0].length;
        continue;
      }
    }

    pushText(nodes, ch);
    i += 1;
  }

  return nodes;
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;
const ATX_HEADING_RE = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#*)?\s*$/;
const HR_RE = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^[ \t]*>[ \t]?(.*)$/;
const UNORDERED_ITEM_RE = /^[ \t]*[-*+][ \t]+(.*)$/;
const ORDERED_ITEM_RE = /^[ \t]*(\d+)\.[ \t]+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\][ \t]+(.*)$/;
const TABLE_SEP_RE = /^\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;
const SINGLE_COL_TABLE_SEP_RE = /^\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/;
const HEADING_LEVELS: readonly HeadingLevel[] = [1, 2, 3, 4, 5, 6];

function toHeadingLevel(count: number): HeadingLevel {
  return HEADING_LEVELS[count - 1] ?? (count <= 1 ? 1 : 6);
}

function parseFenceOpen(line: string): { readonly ch: '`' | '~'; readonly len: number } | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const fence = match[1] ?? '';
  const info = match[2] ?? '';
  const ch = fence[0] === '~' ? '~' : '`';
  if (ch === '`' && info.includes('`')) return null;
  return { ch, len: fence.length };
}

function isFenceClose(line: string, ch: '`' | '~', minLen: number): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (!match) return false;
  const fence = match[1] ?? '';
  return fence[0] === ch && fence.length >= minLen;
}

function isTableSeparator(line: string): boolean {
  return TABLE_SEP_RE.test(line) || SINGLE_COL_TABLE_SEP_RE.test(line);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  let codeTickLen = 0;

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i] ?? '';
    if (ch === '\\' && stripped[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      let runEnd = i;
      while (stripped[runEnd] === '`') {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      if (codeTickLen === 0) {
        if (findClosingBacktickRun(stripped, runEnd, runLen) !== null) {
          codeTickLen = runLen;
        }
      } else if (codeTickLen === runLen) {
        codeTickLen = 0;
      }
      current += stripped.slice(i, runEnd);
      i = runEnd - 1;
      continue;
    }
    if (ch === '|' && codeTickLen === 0) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function matchQuoteContent(line: string, mode: ParseMode): string | null {
  // CommonMark quotes `>= 2 replicas`; a Slack draft means the comparison.
  if (mode === 'slack' && /^[ \t]*>=/.test(line)) return null;
  return BLOCKQUOTE_RE.exec(line)?.[1] ?? null;
}

function isBlockStart(lines: readonly string[], index: number, mode: ParseMode): boolean {
  const line = lines[index] ?? '';
  if (line.trim().length === 0) return true;
  if (parseFenceOpen(line) !== null) return true;
  if (ATX_HEADING_RE.test(line)) return true;
  if (HR_RE.test(line.trim())) return true;
  if (matchQuoteContent(line, mode) !== null) return true;
  if (UNORDERED_ITEM_RE.test(line) || ORDERED_ITEM_RE.test(line)) return true;
  const next = lines[index + 1];
  if (next !== undefined && line.includes('|') && isTableSeparator(next)) return true;
  return false;
}

function parseBlocks(source: string, mode: ParseMode, depth: number): readonly BlockNode[] {
  const normalized = source.replace(/\r\n?/g, '\n');
  if (normalized.trim().length === 0) {
    return [];
  }

  const lines = normalized.split('\n');
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // LinkedIn posts are plain-text paragraphs separated by blank lines.
    if (mode === 'linkedin') {
      const paraLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().length > 0) {
        paraLines.push(lines[i] ?? '');
        i += 1;
      }
      blocks.push({
        type: 'paragraph',
        inlines: parseInlines(paraLines.join('\n'), 'linkedin'),
      });
      continue;
    }

    // Fenced code block (3+ backticks or tildes).
    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i] ?? '', fenceOpen.ch, fenceOpen.len)) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({ type: 'code', value: codeLines.join('\n') });
      continue;
    }

    // ATX heading.
    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch) {
      const hashes = headingMatch[1] ?? '#';
      const content = headingMatch[2] ?? '';
      blocks.push({
        type: 'heading',
        level: toHeadingLevel(hashes.length),
        inlines: parseInlines(content, mode),
      });
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (HR_RE.test(line.trim())) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Blockquote (bounded recursion depth).
    if (matchQuoteContent(line, mode) !== null) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const content = matchQuoteContent(lines[i] ?? '', mode);
        if (content === null) break;
        quoteLines.push(content);
        i += 1;
      }
      const quoteContent = quoteLines.join('\n');
      blocks.push({
        type: 'blockquote',
        blocks:
          depth >= MAX_BLOCKQUOTE_DEPTH
            ? [{ type: 'paragraph', inlines: parseInlines(quoteContent, mode) }]
            : parseBlocks(quoteContent, mode, depth + 1),
      });
      continue;
    }

    // Pipe table.
    const nextLine = lines[i + 1];
    if (nextLine !== undefined && line.includes('|') && isTableSeparator(nextLine)) {
      const headerCells = splitTableRow(line).map(cell => parseInlines(cell, mode));
      i += 2;
      const rows: (readonly (readonly InlineNode[])[])[] = [];
      while (i < lines.length) {
        const rowLine = lines[i] ?? '';
        if (rowLine.trim().length === 0 || !rowLine.includes('|')) break;
        rows.push(splitTableRow(rowLine).map(cell => parseInlines(cell, mode)));
        i += 1;
      }
      blocks.push({ type: 'table', headers: headerCells, rows });
      continue;
    }

    // Unordered or ordered list.
    const orderedMatch = ORDERED_ITEM_RE.exec(line);
    if (orderedMatch || UNORDERED_ITEM_RE.test(line)) {
      const items: ListItemNode[] = [];
      const itemRe = orderedMatch ? ORDERED_ITEM_RE : UNORDERED_ITEM_RE;

      while (i < lines.length) {
        const m = itemRe.exec(lines[i] ?? '');
        if (!m) break;
        items.push(parseListItem(m[m.length - 1] ?? '', orderedMatch !== null, mode));
        i += 1;
      }
      blocks.push(
        orderedMatch
          ? { type: 'list', ordered: true, start: Number(orderedMatch[1]), items }
          : { type: 'list', ordered: false, items },
      );
      continue;
    }

    // Paragraph (gather consecutive non-block lines).
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i, mode)) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push({
      type: 'paragraph',
      inlines: parseInlines(paraLines.join('\n'), mode),
    });
  }

  return blocks;
}

function parseListItem(rawText: string, ordered: boolean, mode: ParseMode): ListItemNode {
  if (!ordered) {
    const taskMatch = TASK_PREFIX_RE.exec(rawText);
    if (taskMatch) {
      return {
        checked: (taskMatch[1] ?? ' ').toLowerCase() === 'x',
        inlines: parseInlines(taskMatch[2] ?? '', mode),
      };
    }
  }
  return { checked: null, inlines: parseInlines(rawText, mode) };
}

export function parseMarkdownAst(source: string, mode: ParseMode = 'markdown'): readonly BlockNode[] {
  return parseBlocks(source, mode, 0);
}
