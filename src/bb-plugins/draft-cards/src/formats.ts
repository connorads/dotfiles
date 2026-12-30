import {
  escapeHtml,
  findClosingBacktickRun,
  parseInlines,
  parseMarkdownAst,
  parseMarkdownLinkAt,
  sanitizeUrl,
} from './markdown-ast.ts';
import {
  assertNever,
  DRAFT_LANGUAGES,
  type BlockNode,
  type ClipboardPayload,
  type DraftDestination,
  type DraftLanguage,
  type HeaderMap,
  type InlineNode,
} from './types.ts';

interface DestinationMeta {
  readonly label: string;
  readonly copyLabel: string;
}

interface EmailEnvelopeRow {
  readonly key: 'to' | 'cc' | 'bcc' | 'subject';
  readonly label: string;
  readonly value: string;
}

type ReviewTone = 'approve' | 'changes' | 'comment';

interface WhatsAppDensity {
  readonly chars: number;
  readonly estimatedLines: number;
  readonly isDense: boolean;
}

export interface LinkedInFoldResult {
  readonly hasFold: boolean;
  readonly aboveFold: string;
  readonly belowFold: string | null;
  readonly charCount: number;
  readonly maxChars: number;
  readonly status: 'ok' | 'warn' | 'over';
}

export const DESTINATION_META: Record<DraftDestination, DestinationMeta> = {
  linear: { label: 'Linear', copyLabel: 'Copy Markdown' },
  pr: { label: 'PR', copyLabel: 'Copy Markdown' },
  slack: { label: 'Slack', copyLabel: 'Copy for Slack' },
  email: { label: 'Email', copyLabel: 'Copy rich text' },
  whatsapp: { label: 'WhatsApp', copyLabel: 'Copy text' },
  linkedin: { label: 'LinkedIn', copyLabel: 'Copy post' },
  generic: { label: 'Draft', copyLabel: 'Copy' },
};

const LANGUAGE_TO_DESTINATION: Record<DraftLanguage, DraftDestination> = {
  'draft.linear': 'linear',
  'draft.pr': 'pr',
  'draft.slack': 'slack',
  'draft.email': 'email',
  'draft.whatsapp': 'whatsapp',
  'draft.linkedin': 'linkedin',
  draft: 'generic',
};

const DESTINATION_BY_LANGUAGE = new Map<string, DraftDestination>(
  DRAFT_LANGUAGES.map(lang => [lang, LANGUAGE_TO_DESTINATION[lang]]),
);

export function resolveDestination(language: string): DraftDestination {
  return DESTINATION_BY_LANGUAGE.get(language.toLowerCase()) ?? 'generic';
}

export function extractEmailEnvelopeRows(headerMap: HeaderMap): readonly EmailEnvelopeRow[] {
  const order: readonly { readonly key: EmailEnvelopeRow['key']; readonly label: string }[] = [
    { key: 'to', label: 'To' },
    { key: 'cc', label: 'Cc' },
    { key: 'bcc', label: 'Bcc' },
    { key: 'subject', label: 'Subject' },
  ];
  const rows: EmailEnvelopeRow[] = [];
  for (const item of order) {
    const value = headerMap[item.key];
    if (value !== undefined && value.length > 0) {
      rows.push({ key: item.key, label: item.label, value });
    }
  }
  return rows;
}

export function formatPrBadge(headerMap: HeaderMap): string | null {
  const repo = headerMap.repo?.trim() ?? '';
  const pr = headerMap.pr?.trim() ?? '';
  const prPart = pr ? (pr.startsWith('#') ? pr : `#${pr}`) : '';
  return repo || prPart ? `${repo}${prPart}` : null;
}

export function classifyReviewVerdict(
  headerMap: HeaderMap,
): { readonly label: string; readonly tone: ReviewTone } | null {
  const raw = (headerMap.review ?? headerMap.verdict ?? headerMap.action ?? '').trim();
  if (raw.length === 0) return null;
  const lower = raw.toLowerCase();
  if (lower.includes('approve')) {
    return { label: raw, tone: 'approve' };
  }
  if (lower.includes('change') || lower.includes('block') || lower.includes('reject')) {
    return { label: raw, tone: 'changes' };
  }
  return { label: raw, tone: 'comment' };
}

export function isSlackThreadHeader(headerMap: HeaderMap): boolean {
  const raw = headerMap.thread?.trim().toLowerCase();
  if (!raw) return false;
  return raw !== 'false' && raw !== 'no' && raw !== '0';
}

export function extractInitials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(p => p.length > 0);
  if (parts.length === 0) return '';
  if (parts.length === 1) {
    return (parts[0] ?? '').slice(0, 2).toUpperCase();
  }
  const first = parts[0]?.[0] ?? '';
  const last = parts[parts.length - 1]?.[0] ?? '';
  return `${first}${last}`.toUpperCase();
}

// ---------- Inline & Block Serializers ----------

type SlackDeltaAttrs = Record<string, string | number | boolean>;

interface SlackDeltaOp {
  insert: string;
  attributes?: SlackDeltaAttrs;
}

function formatCodeSpan(value: string): string {
  let maxTicks = 0;
  for (const match of value.matchAll(/`+/g)) {
    maxTicks = Math.max(maxTicks, match[0].length);
  }
  const fence = '`'.repeat(maxTicks + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

function inlineNodesToText(nodes: readonly InlineNode[], markdown: boolean): string {
  let out = '';
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out += node.value;
        break;
      case 'code':
        out += markdown ? formatCodeSpan(node.value) : node.value;
        break;
      case 'strong': {
        const inner = inlineNodesToText(node.children, markdown);
        out += markdown ? `**${inner}**` : inner;
        break;
      }
      case 'em': {
        const inner = inlineNodesToText(node.children, markdown);
        out += markdown ? `*${inner}*` : inner;
        break;
      }
      case 'strike': {
        const inner = inlineNodesToText(node.children, markdown);
        out += markdown ? `~~${inner}~~` : inner;
        break;
      }
      case 'link': {
        const label = inlineNodesToText(node.label, false).trim();
        const hasDistinctLabel = label.length > 0 && label !== node.href;
        if (markdown) {
          out += hasDistinctLabel ? `[${label}](${node.href})` : node.href;
        } else {
          out += hasDistinctLabel ? `${label} (${node.href})` : node.href;
        }
        break;
      }
      case 'mention':
        out += node.handle;
        break;
      case 'channel':
        out += node.name;
        break;
      case 'hashtag':
        out += node.tag;
        break;
      case 'break':
        out += '\n';
        break;
      default:
        assertNever(node);
    }
  }
  return out;
}

function formatTableLines(
  headers: readonly (readonly InlineNode[])[],
  rows: readonly (readonly (readonly InlineNode[])[])[],
): readonly string[] {
  const allRows = [headers, ...rows].map(row =>
    row.map(cell => inlineNodesToText(cell, false).replace(/\s+/g, ' ').trim()),
  );
  const colCount = Math.max(0, ...allRows.map(r => r.length));
  const widths = Array.from({ length: colCount }, (_, col) =>
    Math.max(0, ...allRows.map(row => (row[col] ?? '').length)),
  );
  const rendered = allRows.map(row =>
    widths.map((w, col) => (row[col] ?? '').padEnd(w)).join('   ').trimEnd(),
  );
  const separator = widths.map(w => '─'.repeat(Math.max(1, w))).join('   ');
  const [head, ...body] = rendered;
  return head === undefined ? [] : [head, separator, ...body];
}

function inlineNodesToHtml(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out += escapeHtml(node.value);
        break;
      case 'strong':
        out += `<strong>${inlineNodesToHtml(node.children)}</strong>`;
        break;
      case 'em':
        out += `<em>${inlineNodesToHtml(node.children)}</em>`;
        break;
      case 'strike':
        out += `<s>${inlineNodesToHtml(node.children)}</s>`;
        break;
      case 'code':
        out += `<code>${escapeHtml(node.value)}</code>`;
        break;
      case 'link': {
        const labelHtml = inlineNodesToHtml(node.label);
        out += `<a href="${escapeHtml(node.href)}">${labelHtml}</a>`;
        break;
      }
      case 'mention':
        out += escapeHtml(node.handle);
        break;
      case 'channel':
        out += escapeHtml(node.name);
        break;
      case 'hashtag':
        out += escapeHtml(node.tag);
        break;
      case 'break':
        out += '<br>';
        break;
      default:
        assertNever(node);
    }
  }
  return out;
}

function blocksToText(blocks: readonly BlockNode[], mode: 'slack' | 'email'): string {
  const markdown = mode === 'slack';
  const parts: string[] = [];

  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const text = inlineNodesToText(block.inlines, markdown);
        parts.push(markdown ? `**${text}**` : text);
        break;
      }
      case 'paragraph':
        parts.push(inlineNodesToText(block.inlines, markdown));
        break;
      case 'blockquote': {
        const inner = blocksToText(block.blocks, mode);
        parts.push(
          inner
            .split('\n')
            .map(line => `> ${line}`)
            .join('\n'),
        );
        break;
      }
      case 'code':
        parts.push(
          markdown
            ? `\`\`\`\n${block.value}\n\`\`\``
            : block.value
                .split('\n')
                .map(line => `    ${line}`)
                .join('\n'),
        );
        break;
      case 'list': {
        const listLines = block.items.map((item, idx) => {
          const text = inlineNodesToText(item.inlines, markdown);
          if (item.checked === true) return markdown ? `☑ ${text}` : `- [x] ${text}`;
          if (item.checked === false) return markdown ? `☐ ${text}` : `- [ ] ${text}`;
          if (block.ordered) return `${block.start + idx}. ${text}`;
          return `- ${text}`;
        });
        parts.push(listLines.join('\n'));
        break;
      }
      case 'table': {
        if (markdown) {
          parts.push(`\`\`\`\n${formatTableLines(block.headers, block.rows).join('\n')}\n\`\`\``);
        } else {
          const headerLine = block.headers.map(cell => inlineNodesToText(cell, false)).join(' | ');
          const rowLines = block.rows.map(row =>
            row.map(cell => inlineNodesToText(cell, false)).join(' | '),
          );
          parts.push([headerLine, ...rowLines].join('\n'));
        }
        break;
      }
      case 'hr':
        parts.push('---');
        break;
      default:
        assertNever(block);
    }
  }

  return parts.join('\n\n');
}

function sameDeltaAttrs(a: SlackDeltaAttrs | undefined, b: SlackDeltaAttrs | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(key => a[key] === b[key]);
}

function pushDeltaOp(ops: SlackDeltaOp[], insert: string, attrs?: SlackDeltaAttrs): void {
  if (insert.length === 0) return;
  const cleanAttrs = attrs && Object.keys(attrs).length > 0 ? { ...attrs } : undefined;
  const last = ops[ops.length - 1];
  if (last && sameDeltaAttrs(last.attributes, cleanAttrs)) {
    last.insert += insert;
    return;
  }
  ops.push(cleanAttrs ? { insert, attributes: cleanAttrs } : { insert });
}

function pushSlackInlines(
  nodes: readonly InlineNode[],
  ops: SlackDeltaOp[],
  inlineAttrs: SlackDeltaAttrs,
  blockAttrs?: SlackDeltaAttrs,
): void {
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        pushDeltaOp(ops, node.value, inlineAttrs);
        break;
      case 'strong':
        pushSlackInlines(node.children, ops, { ...inlineAttrs, bold: true }, blockAttrs);
        break;
      case 'em':
        pushSlackInlines(node.children, ops, { ...inlineAttrs, italic: true }, blockAttrs);
        break;
      case 'strike':
        pushSlackInlines(node.children, ops, { ...inlineAttrs, strike: true }, blockAttrs);
        break;
      case 'code':
        pushDeltaOp(ops, node.value, { ...inlineAttrs, code: true });
        break;
      case 'link':
        pushSlackInlines(node.label, ops, { ...inlineAttrs, link: node.href }, blockAttrs);
        break;
      case 'mention':
        pushDeltaOp(ops, node.handle, inlineAttrs);
        break;
      case 'channel':
        pushDeltaOp(ops, node.name, inlineAttrs);
        break;
      case 'hashtag':
        pushDeltaOp(ops, node.tag, inlineAttrs);
        break;
      case 'break':
        pushDeltaOp(ops, '\n', blockAttrs);
        break;
      default:
        assertNever(node);
    }
  }
}

function pushSlackBlocks(
  blocks: readonly BlockNode[],
  ops: SlackDeltaOp[],
  outerBlockAttrs?: SlackDeltaAttrs,
): void {
  for (let i = 0; i < blocks.length; i += 1) {
    if (i > 0) {
      pushDeltaOp(ops, '\n', outerBlockAttrs);
    }
    const block = blocks[i];
    if (!block) continue;
    switch (block.type) {
      case 'heading':
        pushSlackInlines(block.inlines, ops, { bold: true }, outerBlockAttrs);
        pushDeltaOp(ops, '\n', outerBlockAttrs);
        break;
      case 'paragraph':
        pushSlackInlines(block.inlines, ops, {}, outerBlockAttrs);
        pushDeltaOp(ops, '\n', outerBlockAttrs);
        break;
      case 'blockquote':
        pushSlackBlocks(block.blocks, ops, { blockquote: true });
        break;
      case 'code':
        for (const line of block.value.split('\n')) {
          pushDeltaOp(ops, line);
          pushDeltaOp(ops, '\n', { 'code-block': true });
        }
        break;
      case 'list': {
        for (let idx = 0; idx < block.items.length; idx += 1) {
          const item = block.items[idx];
          if (!item) continue;
          if (item.checked !== null) {
            pushDeltaOp(ops, item.checked ? '☑ ' : '☐ ');
            pushSlackInlines(item.inlines, ops, {}, outerBlockAttrs);
            pushDeltaOp(ops, '\n', outerBlockAttrs);
          } else if (block.ordered && block.start !== 1) {
            // Slack Quill ordered lists always start at 1; keep explicit start numbers literal.
            pushDeltaOp(ops, `${block.start + idx}. `);
            pushSlackInlines(item.inlines, ops, {}, outerBlockAttrs);
            pushDeltaOp(ops, '\n', outerBlockAttrs);
          } else {
            const listAttrs: SlackDeltaAttrs = {
              ...outerBlockAttrs,
              list: block.ordered ? 'ordered' : 'bullet',
            };
            pushSlackInlines(item.inlines, ops, {}, listAttrs);
            pushDeltaOp(ops, '\n', listAttrs);
          }
        }
        break;
      }
      case 'table':
        for (const line of formatTableLines(block.headers, block.rows)) {
          pushDeltaOp(ops, line);
          pushDeltaOp(ops, '\n', { 'code-block': true });
        }
        break;
      case 'hr':
        pushDeltaOp(ops, '---');
        pushDeltaOp(ops, '\n', outerBlockAttrs);
        break;
      default:
        assertNever(block);
    }
  }
}

export function blocksToSlackQuillDelta(blocks: readonly BlockNode[]): string {
  const ops: SlackDeltaOp[] = [];
  pushSlackBlocks(blocks, ops);
  return JSON.stringify({ ops });
}

function blocksToHtml(blocks: readonly BlockNode[], mode: 'slack' | 'email'): string {
  const isSlack = mode === 'slack';
  const parts: string[] = [];

  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const inner = inlineNodesToHtml(block.inlines);
        parts.push(
          isSlack ? `<p><strong>${inner}</strong></p>` : `<h${block.level}>${inner}</h${block.level}>`,
        );
        break;
      }
      case 'paragraph':
        parts.push(`<p>${inlineNodesToHtml(block.inlines)}</p>`);
        break;
      case 'blockquote':
        parts.push(`<blockquote>${blocksToHtml(block.blocks, mode)}</blockquote>`);
        break;
      case 'code':
        parts.push(`<pre><code>${escapeHtml(block.value)}</code></pre>`);
        break;
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul';
        const start = block.ordered && block.start !== 1 ? ` start="${block.start}"` : '';
        const items = block.items
          .map(item => {
            const prefix =
              item.checked === true
                ? isSlack
                  ? '☑ '
                  : '[x] '
                : item.checked === false
                  ? isSlack
                    ? '☐ '
                    : '[ ] '
                  : '';
            return `<li>${prefix}${inlineNodesToHtml(item.inlines)}</li>`;
          })
          .join('');
        parts.push(`<${tag}${start}>${items}</${tag}>`);
        break;
      }
      case 'table':
        if (isSlack) {
          parts.push(
            [block.headers, ...block.rows]
              .map(row => `<p>${row.map(cell => inlineNodesToHtml(cell)).join(' | ')}</p>`)
              .join(''),
          );
        } else {
          const headCells = block.headers
            .map(cell => `<th>${inlineNodesToHtml(cell)}</th>`)
            .join('');
          const bodyRows = block.rows
            .map(row => `<tr>${row.map(cell => `<td>${inlineNodesToHtml(cell)}</td>`).join('')}</tr>`)
            .join('');
          parts.push(`<table><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`);
        }
        break;
      case 'hr':
        parts.push('<hr>');
        break;
      default:
        assertNever(block);
    }
  }

  return parts.join('');
}

// ---------- WhatsApp Normalizer, Parser & Density ----------

function replaceWhatsAppLinks(segment: string): string {
  let out = '';
  let i = 0;

  while (i < segment.length) {
    if (segment[i] === '[') {
      const parsed = parseMarkdownLinkAt(segment, i);
      if (parsed) {
        const safeUrl = sanitizeUrl(parsed.rawUrl);
        if (!safeUrl) {
          out += parsed.label;
        } else {
          const trimmedLabel = parsed.label.trim();
          out +=
            trimmedLabel.length === 0 || trimmedLabel === safeUrl || trimmedLabel === parsed.rawUrl
              ? safeUrl
              : `${trimmedLabel} (${safeUrl})`;
        }
        i = parsed.end;
        continue;
      }
    }
    out += segment[i] ?? '';
    i += 1;
  }

  return out;
}

function normalizeWhatsAppSegment(segment: string): string {
  // Convert Markdown links `[label](url)` -> `label (url)` (or `url` if identical, or `label` if unsafe).
  let out = replaceWhatsAppLinks(segment);

  // Convert Markdown `**bold**` -> WhatsApp `*bold*`.
  out = out.replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, '*$1*');

  // Convert Markdown `~~strike~~` -> WhatsApp `~strike~`.
  out = out.replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, '~$1~');

  return out;
}

export function toWhatsAppText(body: string): string {
  const normalized = body.replace(/\r\n?/g, '\n');
  let out = '';
  let i = 0;

  while (i < normalized.length) {
    if (normalized[i] === '`') {
      let openEnd = i;
      while (normalized[openEnd] === '`') {
        openEnd += 1;
      }
      const openLen = openEnd - i;
      const isFenceLike = openLen >= 3;
      const close = findClosingBacktickRun(normalized, openEnd, openLen, {
        allowNewlines: isFenceLike,
        allowLonger: isFenceLike,
      });
      if (close) {
        out += normalized.slice(i, close.end);
        i = close.end;
        continue;
      }
      if (isFenceLike) {
        out += normalized.slice(i);
        break;
      }
      out += normalized.slice(i, openEnd);
      i = openEnd;
      continue;
    }

    const nextTick = normalized.indexOf('`', i);
    if (nextTick === -1) {
      out += normalizeWhatsAppSegment(normalized.slice(i));
      break;
    }
    out += normalizeWhatsAppSegment(normalized.slice(i, nextTick));
    i = nextTick;
  }

  return out;
}

export function estimateWhatsAppDensity(normalizedText: string): WhatsAppDensity {
  const chars = normalizedText.length;
  if (chars === 0) {
    return { chars: 0, estimatedLines: 0, isDense: false };
  }
  const lines = normalizedText.split('\n');
  let estimatedLines = 0;
  for (const line of lines) {
    estimatedLines += line.length === 0 ? 1 : Math.ceil(line.length / 40);
  }
  return {
    chars,
    estimatedLines,
    isDense: estimatedLines > 12,
  };
}

interface WhatsAppFenceOpen {
  readonly openLen: number;
  readonly inlineCode: string | null;
  readonly restOfOpen: string;
}

function parseWhatsAppCodeBlockStart(line: string): WhatsAppFenceOpen | null {
  const trimmed = line.trimStart();
  const match = /^(`{3,})(.*)$/.exec(trimmed);
  if (!match) return null;
  const openLen = (match[1] ?? '').length;
  const restOfOpen = match[2] ?? '';
  const close = findClosingBacktickRun(restOfOpen, 0, openLen, { allowLonger: true });
  if (close) {
    // Only treat single-line fenced span as a code block when nothing follows the closing fence.
    if (restOfOpen.slice(close.end).trim().length > 0) {
      return null;
    }
    return { openLen, inlineCode: restOfOpen.slice(0, close.start), restOfOpen };
  }
  return { openLen, inlineCode: null, restOfOpen };
}

function isWhatsAppCodeBlockClose(line: string, openLen: number): boolean {
  const match = /^[ \t]*(`{3,})[ \t]*$/.exec(line);
  return match !== null && (match[1] ?? '').length >= openLen;
}

export function parseWhatsAppBlocks(normalized: string): readonly BlockNode[] {
  if (normalized.length === 0) return [];

  const blocks: BlockNode[] = [];
  const lines = normalized.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    const fenceOpen = parseWhatsAppCodeBlockStart(line);
    if (fenceOpen) {
      if (fenceOpen.inlineCode !== null) {
        blocks.push({ type: 'code', value: fenceOpen.inlineCode });
        i += 1;
        continue;
      }
      const codeLines: string[] = [];
      if (fenceOpen.restOfOpen.length > 0) {
        codeLines.push(fenceOpen.restOfOpen);
      }
      i += 1;
      while (i < lines.length && !isWhatsAppCodeBlockClose(lines[i] ?? '', fenceOpen.openLen)) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', value: codeLines.join('\n') });
      continue;
    }

    if (/^[ \t]*>[ \t]?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^[ \t]*>[ \t]?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^[ \t]*>[ \t]?/, ''));
        i += 1;
      }
      blocks.push({
        type: 'blockquote',
        blocks: [{ type: 'paragraph', inlines: parseInlines(quoteLines.join('\n'), 'whatsapp') }],
      });
      continue;
    }

    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim().length > 0 &&
      parseWhatsAppCodeBlockStart(lines[i] ?? '') === null &&
      !/^[ \t]*>[ \t]?/.test(lines[i] ?? '')
    ) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push({
      type: 'paragraph',
      inlines: parseInlines(paraLines.join('\n'), 'whatsapp'),
    });
  }

  return blocks;
}

// ---------- LinkedIn Fold & Counter ----------

const LINKEDIN_MAX_CHARS = 3000;
const LINKEDIN_WARN_CHARS = 2700;
const LINKEDIN_FOLD_CHARS = 210;
const LINKEDIN_FOLD_MIN_SPACE = 185;
const LINKEDIN_FOLD_LINES = 3;

export function splitLinkedInFold(body: string): LinkedInFoldResult {
  const normalized = body.replace(/\r\n?/g, '\n');
  const charCount = normalized.length;
  const status: LinkedInFoldResult['status'] =
    charCount > LINKEDIN_MAX_CHARS
      ? 'over'
      : charCount >= LINKEDIN_WARN_CHARS
        ? 'warn'
        : 'ok';

  const lines = normalized.split('\n');
  const shouldFold = charCount > LINKEDIN_FOLD_CHARS || lines.length > LINKEDIN_FOLD_LINES;

  if (shouldFold) {
    const lineCut =
      lines.length > LINKEDIN_FOLD_LINES
        ? lines.slice(0, LINKEDIN_FOLD_LINES).join('\n').length
        : Number.POSITIVE_INFINITY;

    let charCut = Number.POSITIVE_INFINITY;
    if (charCount > LINKEDIN_FOLD_CHARS) {
      let spaceIdx = -1;
      for (let idx = LINKEDIN_FOLD_CHARS; idx >= LINKEDIN_FOLD_MIN_SPACE; idx -= 1) {
        if (/\s/.test(normalized[idx] ?? '')) {
          spaceIdx = idx;
          break;
        }
      }
      charCut = spaceIdx !== -1 ? spaceIdx : LINKEDIN_FOLD_CHARS;
    }

    let cut = Math.min(lineCut, charCut);

    // Avoid slicing a bare URL in half at the fold boundary.
    const urlRe = /https?:\/\/[^\s<>"]+/g;
    let urlMatch: RegExpExecArray | null;
    while ((urlMatch = urlRe.exec(normalized)) !== null) {
      const urlStart = urlMatch.index;
      const urlEnd = urlStart + urlMatch[0].length;
      if (urlStart < cut && cut < urlEnd) {
        cut = urlStart > 0 ? urlStart : urlEnd;
        break;
      }
    }

    const aboveFold = normalized.slice(0, cut).trimEnd();
    const belowFold = normalized.slice(cut).replace(/^\n/, '').trimStart();

    if (belowFold.length > 0) {
      return {
        hasFold: true,
        aboveFold,
        belowFold,
        charCount,
        maxChars: LINKEDIN_MAX_CHARS,
        status,
      };
    }
  }

  return {
    hasFold: false,
    aboveFold: normalized,
    belowFold: null,
    charCount,
    maxChars: LINKEDIN_MAX_CHARS,
    status,
  };
}

// ---------- Clipboard Payload Builder ----------

/** `syntax` decides what `*text*` means in the source: bold in Slack, emphasis in Markdown. */
export function buildSlackPayload(source: string, syntax: 'slack' | 'markdown'): ClipboardPayload {
  const blocks = parseMarkdownAst(source, syntax);
  const text = blocksToText(blocks, 'slack');
  const html = blocksToHtml(blocks, 'slack');
  if (text.length === 0) {
    return { text, html };
  }
  return {
    text,
    html,
    custom: { 'slack/texty': blocksToSlackQuillDelta(blocks) },
  };
}

export function buildClipboardPayload(
  destination: DraftDestination,
  body: string,
): ClipboardPayload {
  const normalized = body.replace(/\r\n?/g, '\n');
  switch (destination) {
    case 'linear':
    case 'pr':
    case 'generic':
    case 'linkedin':
      return { text: normalized };
    case 'whatsapp':
      return { text: toWhatsAppText(normalized) };
    case 'slack':
      return buildSlackPayload(normalized, 'slack');
    case 'email': {
      const blocks = parseMarkdownAst(normalized, 'markdown');
      return {
        text: blocksToText(blocks, 'email'),
        html: blocksToHtml(blocks, 'email'),
      };
    }
    default:
      return assertNever(destination);
  }
}
