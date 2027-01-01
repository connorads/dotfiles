import { describe, expect, it } from 'vitest';
import { deliverQuote, formatQuote, makeQuoteText, quoteSourcePath } from './quote.ts';

describe('makeQuoteText', () => {
  it('trims, unifies line ends and spaces, and keeps one blank line between paragraphs', () => {
    expect(makeQuoteText('  First 224\u00A0MB \r\n\n\n\nSecond  \n')).toEqual({
      text: 'First 224 MB\n\nSecond',
      truncated: false,
    });
  });

  it('cuts a very long selection and says so', () => {
    const { text, truncated } = makeQuoteText('word '.repeat(4000));
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(8000);
    expect(text.endsWith('…')).toBe(true);
  });
});

describe('formatQuote', () => {
  it('quotes every line under its source, and leaves room to type', () => {
    expect(formatQuote('One\n\nTwo', { kind: 'sourced', path: 'notes/alpha.md' })).toBe(
      'From `notes/alpha.md`:\n\n> One\n>\n> Two\n\n',
    );
  });

  it('gives only the quote when bare', () => {
    expect(formatQuote('One', { kind: 'bare' })).toBe('> One\n\n');
  });
});

describe('quoteSourcePath', () => {
  it('is relative inside the workspace and absolute outside it', () => {
    expect(quoteSourcePath('/work/vault/notes/a.md', '/work/vault')).toBe('notes/a.md');
    expect(quoteSourcePath('/work/vault-two/a.md', '/work/vault')).toBe('/work/vault-two/a.md');
    expect(quoteSourcePath('/work/vault/a.md', null)).toBe('/work/vault/a.md');
  });
});

describe('deliverQuote', () => {
  const clipboard = (accepts: boolean) => {
    const writes: string[] = [];
    return { writes, copy: async (text: string) => { writes.push(text); return accepts; } };
  };

  it('writes to the composer and leaves the clipboard alone', async () => {
    const inserted: string[] = [];
    const { writes, copy } = clipboard(true);
    await expect(deliverQuote('> One', { insert: text => { inserted.push(text); }, copy })).resolves.toBe('quoted');
    expect(inserted).toEqual(['> One']);
    expect(writes).toEqual([]);
  });

  it('copies when no composer is on screen or it closed', async () => {
    const { writes, copy } = clipboard(true);
    await expect(deliverQuote('> One', { insert: null, copy })).resolves.toBe('copied');
    const closed = () => { throw new Error('This composer is no longer available'); };
    await expect(deliverQuote('> Two', { insert: closed, copy })).resolves.toBe('copied');
    expect(writes).toEqual(['> One', '> Two']);
  });

  it('reports a clipboard that refuses the write', async () => {
    await expect(deliverQuote('> One', { insert: null, copy: clipboard(false).copy })).resolves.toBe('failed');
  });
});
