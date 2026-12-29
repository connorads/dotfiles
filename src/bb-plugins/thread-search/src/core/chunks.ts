import type { HighlightRange, SnippetResult, ThreadChunk, ThreadDocument, ThreadTurn } from './domain.ts';

const OPENING_USER_MAX_CHARS = 900;
const OPENING_ASSISTANT_MAX_CHARS = 400;
const FOLLOWUP_TURN_MAX_CHARS = 300;
const FOLLOWUP_TOTAL_MAX_CHARS = 1300;
const CONCLUSION_MAX_CHARS = 1200;
const DEFAULT_SNIPPET_MAX_CHARS = 180;
const MAX_HIGHLIGHT_RANGES = 8;
const ELLIPSIS = '…';
const COMBINING_MARK_RE = /\p{M}/u;

export interface SnippetDocInput {
  readonly title: string;
  readonly titleFallback?: string | null;
  readonly turns: readonly ThreadTurn[];
}

interface FoldedTextMap {
  readonly folded: string;
  readonly origStarts: number[];
  readonly origEnds: number[];
}

function normaliseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function safeSliceEnd(text: string, end: number): number {
  if (end <= 0) {
    return 0;
  }
  if (end >= text.length) {
    return text.length;
  }
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return end - 1;
  }
  return end;
}

function safeSliceStart(text: string, start: number): number {
  if (start <= 0) {
    return 0;
  }
  if (start >= text.length) {
    return text.length;
  }
  if (isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    return start + 1;
  }
  return start;
}

function truncateClean(text: string, maxChars: number): string {
  const normalised = normaliseWhitespace(text);
  if (normalised.length <= maxChars) {
    return normalised;
  }
  const safeEnd = safeSliceEnd(normalised, maxChars);
  return normalised.slice(0, safeEnd).trimEnd();
}

function formatGemmaChunk(title: string, body: string): string {
  const cleanTitle = normaliseWhitespace(title) || 'none';
  return `title: ${cleanTitle} | text: ${body}`;
}

function buildOpeningChunk(
  doc: ThreadDocument,
  userTurns: readonly ThreadTurn[],
  assistantTurns: readonly ThreadTurn[],
): ThreadChunk {
  const firstUser = userTurns[0];
  const firstAssistant = assistantTurns[0];
  const parts: string[] = [];

  const title = normaliseWhitespace(doc.title);
  if (title.length > 0) {
    parts.push(title);
  }
  const project = normaliseWhitespace(doc.projectName);
  if (project.length > 0) {
    parts.push(`Project: ${project}`);
  }
  if (firstUser !== undefined) {
    parts.push(truncateClean(firstUser.text, OPENING_USER_MAX_CHARS));
  }
  if (firstAssistant !== undefined) {
    parts.push(truncateClean(firstAssistant.text, OPENING_ASSISTANT_MAX_CHARS));
  }
  if (firstUser === undefined && firstAssistant === undefined) {
    const bodyFallback = truncateClean(doc.bodyText, OPENING_USER_MAX_CHARS);
    if (bodyFallback.length > 0) {
      parts.push(bodyFallback);
    }
  }

  return {
    kind: 'opening',
    text: formatGemmaChunk(doc.title, parts.join('\n')),
    messageSeq: firstUser?.messageSeq ?? firstAssistant?.messageSeq ?? null,
  };
}

function buildFollowupsChunk(title: string, userTurns: readonly ThreadTurn[]): ThreadChunk {
  const laterUsers = userTurns.slice(1);
  const parts: string[] = [];
  let remaining = FOLLOWUP_TOTAL_MAX_CHARS;

  for (const turn of laterUsers) {
    if (remaining <= 0) {
      break;
    }
    const separatorLen = parts.length > 0 ? 1 : 0;
    const budget = Math.min(FOLLOWUP_TURN_MAX_CHARS, remaining - separatorLen);
    if (budget <= 0) {
      break;
    }
    const piece = truncateClean(turn.text, budget);
    if (piece.length > 0) {
      parts.push(piece);
      remaining -= separatorLen + piece.length;
    }
  }

  return {
    kind: 'followups',
    text: formatGemmaChunk(title, parts.join('\n')),
    messageSeq: laterUsers[0]?.messageSeq ?? null,
  };
}

export function buildThreadChunks(doc: ThreadDocument): ThreadChunk[] {
  const userTurns = doc.turns.filter(
    (turn) => turn.role === 'user' && normaliseWhitespace(turn.text).length > 0,
  );
  const assistantTurns = doc.turns.filter(
    (turn) => turn.role === 'assistant' && normaliseWhitespace(turn.text).length > 0,
  );

  const chunks: ThreadChunk[] = [buildOpeningChunk(doc, userTurns, assistantTurns)];

  if (userTurns.length >= 3) {
    chunks.push(buildFollowupsChunk(doc.title, userTurns));
  }

  const latestAssistant = assistantTurns[assistantTurns.length - 1];
  if (assistantTurns.length >= 2 && latestAssistant !== undefined) {
    chunks.push({
      kind: 'conclusion',
      text: formatGemmaChunk(doc.title, truncateClean(latestAssistant.text, CONCLUSION_MAX_CHARS)),
      messageSeq: latestAssistant.messageSeq,
    });
  }

  return chunks;
}

function foldForMatching(input: string): string {
  return input.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

function buildFoldedTextMap(text: string): FoldedTextMap {
  // Group base code points with trailing combining marks so highlight ranges never
  // split a UTF-16 surrogate pair or leave a trailing combining accent unhighlighted.
  let folded = '';
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  let i = 0;
  while (i < text.length) {
    const unitStart = i;
    const cp = text.codePointAt(i);
    i += cp !== undefined && cp > 0xffff ? 2 : 1;

    while (i < text.length) {
      const nextCp = text.codePointAt(i);
      if (nextCp === undefined) {
        break;
      }
      const nextStr = String.fromCodePoint(nextCp);
      if (!COMBINING_MARK_RE.test(nextStr)) {
        break;
      }
      i += nextCp > 0xffff ? 2 : 1;
    }

    const foldedUnit = foldForMatching(text.slice(unitStart, i));
    for (let j = 0; j < foldedUnit.length; j += 1) {
      origStarts.push(unitStart);
      origEnds.push(i);
    }
    folded += foldedUnit;
  }

  return { folded, origStarts, origEnds };
}

function mergeAndCapRanges(rawRanges: HighlightRange[]): HighlightRange[] {
  if (rawRanges.length === 0) {
    return [];
  }

  rawRanges.sort((left, right) => left.start - right.start || left.end - right.end);

  const merged: HighlightRange[] = [];
  for (const range of rawRanges) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && range.start <= prev.end) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, range.end),
      };
    } else {
      merged.push(range);
    }
  }

  return merged.slice(0, MAX_HIGHLIGHT_RANGES);
}

export function findHighlightRanges(text: string, tokens: readonly string[]): HighlightRange[] {
  if (text.length === 0 || tokens.length === 0) {
    return [];
  }

  const foldedTokens = new Set<string>();
  for (const token of tokens) {
    const folded = foldForMatching(token);
    if (folded.length > 0) {
      foldedTokens.add(folded);
    }
  }

  if (foldedTokens.size === 0) {
    return [];
  }

  const { folded, origStarts, origEnds } = buildFoldedTextMap(text);
  if (folded.length === 0) {
    return [];
  }

  const rawRanges: HighlightRange[] = [];
  for (const needle of foldedTokens) {
    let searchFrom = 0;
    while (searchFrom <= folded.length - needle.length) {
      const idx = folded.indexOf(needle, searchFrom);
      if (idx === -1) {
        break;
      }
      const start = origStarts[idx];
      const end = origEnds[idx + needle.length - 1];
      if (start !== undefined && end !== undefined && start < end && end <= text.length) {
        rawRanges.push({ start, end });
      }
      searchFrom = idx + 1;
    }
  }

  return mergeAndCapRanges(rawRanges);
}

function countDistinctTokenOverlap(foldedText: string, foldedTokens: readonly string[]): number {
  let count = 0;
  for (const token of foldedTokens) {
    if (foldedText.includes(token)) {
      count += 1;
    }
  }
  return count;
}

function selectBestTurn(
  turns: readonly ThreadTurn[],
  foldedTokens: readonly string[],
): { text: string; messageSeq: number } | null {
  let best: { text: string; role: 'user' | 'assistant'; messageSeq: number; overlap: number } | null =
    null;

  for (const turn of turns) {
    const normalised = normaliseWhitespace(turn.text);
    if (normalised.length === 0) {
      continue;
    }
    const overlap =
      foldedTokens.length > 0
        ? countDistinctTokenOverlap(foldForMatching(normalised), foldedTokens)
        : 0;

    if (
      best === null ||
      overlap > best.overlap ||
      (overlap === best.overlap && turn.role === 'user' && best.role !== 'user')
    ) {
      best = {
        text: normalised,
        role: turn.role,
        messageSeq: turn.messageSeq,
        overlap,
      };
    }
  }

  return best === null ? null : { text: best.text, messageSeq: best.messageSeq };
}

function snapStartForward(text: string, rawStart: number, maxStart: number): number {
  if (rawStart <= 0) {
    return 0;
  }
  const spaceIdx = text.indexOf(' ', rawStart);
  if (spaceIdx !== -1 && spaceIdx + 1 <= maxStart) {
    return spaceIdx + 1;
  }
  return safeSliceStart(text, rawStart);
}

function snapEndBackward(text: string, start: number, rawEnd: number, minEnd: number): number {
  if (rawEnd >= text.length) {
    return text.length;
  }
  const safeEnd = safeSliceEnd(text, rawEnd);
  const spaceIdx = text.lastIndexOf(' ', safeEnd);
  if (spaceIdx > start && spaceIdx >= minEnd) {
    return spaceIdx;
  }
  return safeEnd;
}

function trimSnippetAroundMatch(
  text: string,
  firstMatch: HighlightRange | undefined,
  maxChars: number,
): string {
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 1) {
    return ELLIPSIS;
  }

  const nearStartThreshold = Math.floor(maxChars * 0.4);
  if (firstMatch === undefined || firstMatch.start < nearStartThreshold) {
    const budget = maxChars - 1;
    const minEnd = firstMatch !== undefined && firstMatch.end <= budget ? firstMatch.end : 0;
    const end = snapEndBackward(text, 0, budget, minEnd);
    return `${text.slice(0, end).trimEnd()}${ELLIPSIS}`;
  }

  const leadingContext = Math.floor(maxChars * 0.3);
  const rawStart = Math.max(0, firstMatch.start - leadingContext);
  const start = snapStartForward(text, rawStart, firstMatch.start);
  const prefix = start > 0 ? ELLIPSIS : '';
  const availableAfterPrefix = maxChars - prefix.length;

  if (text.length - start <= availableAfterPrefix) {
    return `${prefix}${text.slice(start)}`;
  }

  const bodyBudget = Math.max(1, availableAfterPrefix - 1);
  const rawEnd = Math.min(text.length, start + bodyBudget);
  const minEnd = firstMatch.end <= rawEnd ? firstMatch.end : Math.min(rawEnd, firstMatch.start + 1);
  const end = snapEndBackward(text, start, rawEnd, minEnd);
  return `${prefix}${text.slice(start, end).trimEnd()}${ELLIPSIS}`;
}

export function buildSearchSnippet(args: {
  doc: SnippetDocInput;
  tokens: readonly string[];
  maxChars?: number;
}): SnippetResult {
  const maxChars = Math.max(1, Math.floor(args.maxChars ?? DEFAULT_SNIPPET_MAX_CHARS));
  const foldedTokens = Array.from(
    new Set(args.tokens.map((token) => foldForMatching(token)).filter((token) => token.length > 0)),
  );

  const selected = selectBestTurn(args.doc.turns, foldedTokens);
  const rawText =
    selected?.text ??
    normaliseWhitespace(args.doc.title || args.doc.titleFallback || '');
  const messageSeq = selected?.messageSeq ?? null;

  if (rawText.length === 0) {
    return { snippet: '', highlightRanges: [], messageSeq };
  }

  const fullRanges = findHighlightRanges(rawText, args.tokens);
  const snippet = trimSnippetAroundMatch(rawText, fullRanges[0], maxChars);
  const highlightRanges = findHighlightRanges(snippet, args.tokens);

  return {
    snippet,
    highlightRanges,
    messageSeq,
  };
}
