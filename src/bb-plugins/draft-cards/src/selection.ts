import { buildSlackPayload } from './formats.ts';
import type { ClipboardPayload } from './types.ts';

const QUOTE_PREFIX = /^ {0,3}>(?:[ \t]|$)/;

function unwrapBlockquote(markdown: string): string {
  const lines = markdown.split(/\r\n?|\n/);
  const isFullyQuoted = lines.every(line => line.trim().length === 0 || QUOTE_PREFIX.test(line));
  if (!isFullyQuoted) return markdown;
  return lines.map(line => line.replace(QUOTE_PREFIX, '')).join('\n');
}

function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

/** Slack payload for a message selection, without the blockquote around a fully quoted draft. */
export function buildSelectionPayload(selection: {
  readonly text: string;
  readonly markdown: string;
}): ClipboardPayload {
  const { text, markdown } = selection;
  // BB passes text inside a code block through verbatim, so any `>` or `*` there belongs to the draft.
  const isVerbatim = withoutWhitespace(text) === withoutWhitespace(markdown);
  return isVerbatim
    ? buildSlackPayload(markdown, 'slack')
    : buildSlackPayload(unwrapBlockquote(markdown), 'markdown');
}
