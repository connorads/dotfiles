import { describe, expect, it } from 'vitest';
import { buildSelectionPayload } from './selection.ts';

describe('buildSelectionPayload for rendered text', () => {
  it.each([
    ['a single quoted line', 'Hello', '> Hello', 'Hello'],
    ['quoted paragraphs', 'Alpha\n\nBravo', '> Alpha\n> \n> Bravo', 'Alpha\n\nBravo'],
    ['a bare marker between paragraphs', 'Alpha\n\nBravo', '> Alpha\n>\n> Bravo', 'Alpha\n\nBravo'],
    ['CRLF line endings', 'Alpha\n\nBravo', '> Alpha\r\n>\r\n> Bravo', 'Alpha\n\nBravo'],
    ['adjacent quotes', 'Alpha\n\nBravo', '> Alpha\n\n> Bravo', 'Alpha\n\nBravo'],
    ['only the outer quote', 'Original\nReply', '> > Original\n> \n> Reply', '> Original\n\nReply'],
    ['a quoted code block', '> output', '> ```sh\n> > output\n> ```', '```\n> output\n```'],
  ])('unwraps %s', (_name, text, markdown, expected) => {
    expect(buildSelectionPayload({ text, markdown }).text).toBe(expected);
  });

  it('keeps a quote inside a wider selection', () => {
    const payload = buildSelectionPayload({
      text: 'Introduction\nQuoted\nConclusion',
      markdown: 'Introduction\n\n> Quoted\n\nConclusion',
    });

    expect(payload.text).toBe('Introduction\n\n> Quoted\n\nConclusion');
  });

  it('reads Markdown emphasis, bold and both together', () => {
    expect(
      buildSelectionPayload({ text: 'soft loud both', markdown: '*soft* **loud** ***both***' }),
    ).toEqual({
      text: '_soft_ *loud* *_both_*',
      html: '<p><em>soft</em> <strong>loud</strong> <strong><em>both</em></strong></p>',
    });
  });

  it('keeps the URL of a link with escaped parentheses', () => {
    expect(
      buildSelectionPayload({
        text: 'notes',
        markdown: String.raw`[notes](https://example.com/abc_\(1\))`,
      }),
    ).toEqual({
      text: '<https://example.com/abc_(1)|notes>',
      html: '<p><a href="https://example.com/abc_(1)">notes</a></p>',
    });
  });

  it('keeps the numbering of a partly selected list', () => {
    expect(
      buildSelectionPayload({ text: 'Second\nThird', markdown: '2. Second\n3. Third' }),
    ).toEqual({
      text: '2. Second\n3. Third',
      html: '<ol start="2"><li>Second</li><li>Third</li></ol>',
    });
  });
});

describe('buildSelectionPayload for text selected inside a code block', () => {
  it.each([
    ['a greater-than comparison', '> 2 replicas', '> 2 replicas'],
    ['a greater-or-equal comparison', '>= 2 replicas', '>= 2 replicas'],
    ['a comparison after prose', 'Run\n>= 2 replicas', 'Run\n>= 2 replicas'],
    ['Slack and Markdown bold', '*one* **two**', '*one* *two*'],
    ['a quote the draft contains', '> Quoted\r\nReply', '> Quoted\n\nReply'],
  ])('keeps %s', (_name, source, expected) => {
    expect(buildSelectionPayload({ text: source, markdown: source }).text).toBe(expected);
  });

  it('does not turn a greater-or-equal comparison into an HTML quote', () => {
    const source = '>= 2 replicas';

    expect(buildSelectionPayload({ text: source, markdown: source }).html).toBe('<p>&gt;= 2 replicas</p>');
  });

  it('recognises literal text when the browser reports different whitespace', () => {
    expect(
      buildSelectionPayload({ text: '> Alpha\n> Bravo', markdown: '> Alpha\r\n> Bravo\n' }).text,
    ).toBe('> Alpha\n> Bravo');
  });
});
