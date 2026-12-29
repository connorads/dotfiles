import type { DraftHeaderEntry, FenceStatus, HeaderMap, ParsedDraft } from './types.ts';

const MAX_HEADER_LINES = 8;
const DELIMITER_RE = /^---\s*$/;
const HEADER_LINE_RE = /^([a-zA-Z][a-zA-Z0-9_-]{0,20}):[ \t]+(\S.*)$/;
const PARTIAL_KEY_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9_-]{0,20})(:[ \t]*)?$/;

const STREAMING_HEADER_ALLOWLIST: ReadonlySet<string> = new Set([
  'to',
  'cc',
  'bcc',
  'subject',
  'from',
  'channel',
  'thread',
  'chat',
  'issue',
  'ticket',
  'pr',
  'repo',
  'review',
  'verdict',
  'action',
  'project',
  'recipient',
  'author',
  'title',
  'audience',
  'topic',
  'context',
]);

function buildHeaderMap(headers: readonly DraftHeaderEntry[]): HeaderMap {
  const map: Record<string, string> = {};
  for (const entry of headers) {
    if (!Object.hasOwn(map, entry.key)) {
      map[entry.key] = entry.value;
    }
  }
  return map;
}

function parseHeaderLine(line: string): DraftHeaderEntry | null {
  const match = HEADER_LINE_RE.exec(line);
  if (!match) return null;
  const rawKey = match[1];
  const rawValue = match[2];
  if (rawKey === undefined || rawValue === undefined) return null;
  const value = rawValue.trim();
  if (value.length === 0) return null;
  return {
    key: rawKey.toLowerCase(),
    rawKey,
    value,
  };
}

function isPrefixOfDelimiter(line: string): boolean {
  const trimmedEnd = line.trimEnd();
  return trimmedEnd === '-' || trimmedEnd === '--' || trimmedEnd === '---';
}

function isPrefixOfHeaderKey(line: string, allowAnyKey: boolean): boolean {
  const match = PARTIAL_KEY_PREFIX_RE.exec(line);
  if (!match) return false;
  if (allowAnyKey) return true;
  const keyPart = match[1];
  const hasColon = match[2] !== undefined;
  if (keyPart === undefined) return false;
  const lower = keyPart.toLowerCase();
  if (hasColon) {
    return STREAMING_HEADER_ALLOWLIST.has(lower);
  }
  for (const allowed of STREAMING_HEADER_ALLOWLIST) {
    if (allowed.startsWith(lower)) {
      return true;
    }
  }
  return false;
}

export function parseDraftFrontmatter(code: string, status: FenceStatus): ParsedDraft {
  const normalized = code.replace(/\r\n?/g, '\n');
  const asBody = (): ParsedDraft => ({
    phase: 'resolved',
    headers: [],
    headerMap: buildHeaderMap([]),
    body: normalized,
  });

  if (normalized.length === 0) {
    return status === 'streaming'
      ? { phase: 'header-streaming', headers: [], headerMap: buildHeaderMap([]), body: '' }
      : { phase: 'resolved', headers: [], headerMap: buildHeaderMap([]), body: '' };
  }

  const lines = normalized.split('\n');
  const hasOpeningDelimiter = DELIMITER_RE.test(lines[0] ?? '');
  const startIdx = hasOpeningDelimiter ? 1 : 0;

  // Scan for a closing `---` within MAX_HEADER_LINES valid header lines.
  const scanLimit = Math.min(lines.length, startIdx + MAX_HEADER_LINES + 1);
  const candidateHeaders: DraftHeaderEntry[] = [];
  let delimIdx = -1;

  for (let i = startIdx; i < scanLimit; i += 1) {
    const line = lines[i] ?? '';
    if (i > startIdx && DELIMITER_RE.test(line)) {
      delimIdx = i;
      break;
    }
    const parsed = parseHeaderLine(line);
    if (!parsed) {
      break;
    }
    candidateHeaders.push(parsed);
  }

  if (delimIdx !== -1) {
    const rawBody = lines.slice(delimIdx + 1).join('\n');
    const body = rawBody.startsWith('\n') ? rawBody.slice(1) : rawBody;
    return {
      phase: 'resolved',
      headers: candidateHeaders,
      headerMap: buildHeaderMap(candidateHeaders),
      body,
    };
  }

  // No closing delimiter found yet.
  if (status !== 'streaming') {
    return asBody();
  }

  // Streaming without closing `---`: check whether the prefix can still become valid headers.
  if (lines.length - startIdx > MAX_HEADER_LINES + 1) {
    return asBody();
  }

  const streamingHeaders: DraftHeaderEntry[] = [];
  const lastIdx = lines.length - 1;

  for (let i = startIdx; i <= lastIdx; i += 1) {
    const line = lines[i] ?? '';
    const isLast = i === lastIdx;

    if (isLast && (line.length === 0 || isPrefixOfDelimiter(line))) {
      continue;
    }
    if (i - startIdx >= MAX_HEADER_LINES) {
      return asBody();
    }

    const parsed = parseHeaderLine(line);
    if (parsed) {
      if (!hasOpeningDelimiter && !STREAMING_HEADER_ALLOWLIST.has(parsed.key)) {
        return asBody();
      }
      streamingHeaders.push(parsed);
      continue;
    }

    if (!isLast || !isPrefixOfHeaderKey(line, hasOpeningDelimiter)) {
      return asBody();
    }
  }

  return {
    phase: 'header-streaming',
    headers: streamingHeaders,
    headerMap: buildHeaderMap(streamingHeaders),
    body: '',
  };
}
