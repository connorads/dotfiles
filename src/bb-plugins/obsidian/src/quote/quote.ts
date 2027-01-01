import type { QuoteOutcome } from './machine.ts';

const MAX_QUOTE_CHARS = 8000;

export type QuoteStyle = { readonly kind: 'bare' } | { readonly kind: 'sourced'; readonly path: string };

/** Plain text for a quote, from what the browser reports as selected. */
export function makeQuoteText(selected: string): { text: string; truncated: boolean } {
  const text = selected
    .replace(/\u00A0/g, ' ')
    .split(/\r\n?|\n/)
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length <= MAX_QUOTE_CHARS) return { text, truncated: false };
  return { text: `${text.slice(0, MAX_QUOTE_CHARS - 1).trimEnd()}…`, truncated: true };
}

/** Ends with a blank line, so the next words typed are not part of the quote. */
export function formatQuote(text: string, style: QuoteStyle): string {
  const quoted = text
    .split('\n')
    .map(line => (line ? `> ${line}` : '>'))
    .join('\n');
  const source = style.kind === 'sourced' ? `From \`${style.path}\`:\n\n` : '';
  return `${source}${quoted}\n\n`;
}

/** The path an agent in this workspace would use to open the note. */
export function quoteSourcePath(documentPath: string, workspaceRoot: string | null): string {
  return workspaceRoot && documentPath.startsWith(`${workspaceRoot}/`)
    ? documentPath.slice(workspaceRoot.length + 1)
    : documentPath;
}

export interface QuoteDestinations {
  /** Writes to the composer on screen, or null when there is none. */
  insert: ((text: string) => void) | null;
  /** Resolves false when the clipboard refused the write. */
  copy: (text: string) => Promise<boolean>;
}

export async function deliverQuote(quote: string, { insert, copy }: QuoteDestinations): Promise<QuoteOutcome> {
  if (insert) {
    try {
      insert(quote);
      return 'quoted';
    } catch {
      // The composer closed since the toolbar opened. The clipboard still takes the quote.
    }
  }
  return (await copy(quote)) ? 'copied' : 'failed';
}
