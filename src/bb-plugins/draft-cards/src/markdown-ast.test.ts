import { describe, expect, it } from 'vitest';
import { escapeHtml, parseInlines, parseMarkdownAst, sanitizeUrl } from './markdown-ast.ts';

describe('sanitizeUrl and escapeHtml', () => {
  it('allows only http, https, and mailto URLs', () => {
    expect(sanitizeUrl('https://example.com/path?a=1&b=2')).toBe('https://example.com/path?a=1&b=2');
    expect(sanitizeUrl('http://example.org')).toBe('http://example.org/');
    expect(sanitizeUrl('mailto:alex@example.com')).toBe('mailto:alex@example.com');

    expect(sanitizeUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeUrl('JAVASCRIPT:alert(1)')).toBeNull();
    expect(sanitizeUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeUrl('blob:https://example.com/123')).toBeNull();
    expect(sanitizeUrl('/relative/path')).toBeNull();
    expect(sanitizeUrl('https://example.com/\nnewline')).toBeNull();
  });

  it('escapes HTML metacharacters', () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
    );
  });
});

describe('parseMarkdownAst', () => {
  it('parses headings, paragraphs, blockquotes, lists, code blocks, tables, and hr', () => {
    const md = [
      '## Rollout Summary',
      '',
      'Updated **billing** and `retry_limit` for @alex.',
      '',
      '> Keep the window under 15 minutes.',
      '',
      '- [x] Verify staging',
      '- [ ] Notify support',
      '',
      '1. Deploy worker',
      '2. Watch latency',
      '',
      '```ts',
      'const retries = 3;',
      '```',
      '',
      '| Service | Status |',
      '| --- | --- |',
      '| API | Ready |',
      '',
      '---',
    ].join('\n');

    const blocks = parseMarkdownAst(md, 'markdown');
    expect(blocks.map(b => b.type)).toEqual([
      'heading',
      'paragraph',
      'blockquote',
      'list',
      'list',
      'code',
      'table',
      'hr',
    ]);

    const taskList = blocks[3];
    expect(taskList?.type).toBe('list');
    if (taskList?.type === 'list') {
      expect(taskList.ordered).toBe(false);
      expect(taskList.items.map(item => item.checked)).toEqual([true, false]);
    }

    const table = blocks[6];
    expect(table?.type).toBe('table');
    if (table?.type === 'table') {
      expect(table.headers).toHaveLength(2);
      expect(table.rows).toHaveLength(1);
    }
  });

  it('parses Slack dual-syntax (Markdown + Slack mrkdwn) and channel/mention pills', () => {
    const inlines = parseInlines(
      'Ping @samira in #platform-ops: *deploy* **ready**, _quiet_, ~old~ ~~legacy~~, <https://example.com/run|runbook> and [status](https://example.org/status)',
      'slack',
    );

    expect(inlines.some(n => n.type === 'mention' && n.handle === '@samira')).toBe(true);
    expect(inlines.some(n => n.type === 'channel' && n.name === '#platform-ops')).toBe(true);
    expect(inlines.filter(n => n.type === 'strong')).toHaveLength(2);
    expect(inlines.filter(n => n.type === 'em')).toHaveLength(1);
    expect(inlines.filter(n => n.type === 'strike')).toHaveLength(2);
    expect(inlines.filter(n => n.type === 'link')).toHaveLength(2);
  });

  it.each([
    ['***both***', [{ type: 'strong', children: [{ type: 'em', children: [{ type: 'text', value: 'both' }] }] }]],
    [
      '**bold *nested***',
      [
        {
          type: 'strong',
          children: [
            { type: 'text', value: 'bold ' },
            { type: 'em', children: [{ type: 'text', value: 'nested' }] },
          ],
        },
      ],
    ],
    [
      '*soft **nested***',
      [
        {
          type: 'em',
          children: [
            { type: 'text', value: 'soft ' },
            { type: 'strong', children: [{ type: 'text', value: 'nested' }] },
          ],
        },
      ],
    ],
    [
      '**one****two**',
      [
        { type: 'strong', children: [{ type: 'text', value: 'one' }] },
        { type: 'strong', children: [{ type: 'text', value: 'two' }] },
      ],
    ],
  ])('parses nested and adjacent emphasis in %s', (source, expected) => {
    expect(parseInlines(source, 'markdown')).toEqual(expected);
  });

  it('does not trigger @mention inside email addresses or italic inside snake_case', () => {
    const inlines = parseInlines('Email alex@example.com about max_retry_count.', 'markdown');
    expect(inlines.some(n => n.type === 'mention')).toBe(false);
    expect(inlines.some(n => n.type === 'em')).toBe(false);
    expect(inlines).toEqual([
      { type: 'text', value: 'Email alex@example.com about max_retry_count.' },
    ]);
  });

  it('parses LinkedIn hashtags, mentions, and bare URLs while leaving asterisks literal', () => {
    const inlines = parseInlines(
      'Big week with @jordan on #engineering and https://example.com/blog *literal*',
      'linkedin',
    );
    expect(inlines.some(n => n.type === 'mention' && n.handle === '@jordan')).toBe(true);
    expect(inlines.some(n => n.type === 'hashtag' && n.tag === '#engineering')).toBe(true);
    expect(inlines.some(n => n.type === 'link' && n.href === 'https://example.com/blog')).toBe(true);
    expect(inlines.some(n => n.type === 'em' || n.type === 'strong')).toBe(false);
  });

  it('degrades unsafe javascript: and data: links to inert plain text and keeps raw HTML literal', () => {
    const inlines = parseInlines(
      'Safe [docs](https://example.com) vs [click](javascript:alert(1)) vs [img](data:text/html,<b>x</b>) and <script>alert(1)</script>',
      'markdown',
    );

    const links = inlines.filter(n => n.type === 'link');
    expect(links).toHaveLength(1);
    expect(links[0]?.type === 'link' && links[0].href).toBe('https://example.com/');

    const textCombined = inlines
      .filter(n => n.type === 'text')
      .map(n => n.value)
      .join('');
    expect(textCombined).toContain('click');
    expect(textCombined).toContain('<script>alert(1)</script>');
    expect(textCombined).not.toContain('javascript:');
  });

  it('handles multi-backtick inline code, 4-backtick and tilde fences, and multi-backtick table cells', () => {
    const inlineMulti = parseInlines('Use ``use `foo` here`` and `` `**not bold**` ``', 'markdown');
    expect(inlineMulti.filter(n => n.type === 'code')).toEqual([
      { type: 'code', value: 'use `foo` here' },
      { type: 'code', value: '`**not bold**`' },
    ]);
    expect(inlineMulti.some(n => n.type === 'strong')).toBe(false);

    const fenced = [
      '````markdown',
      '```draft.email',
      'To: a@example.com',
      '```',
      '````',
      '',
      '~~~c# title="demo"',
      'var x = 1;',
      '~~~',
      '',
      '| Expr | Result |',
      '| --- | --- |',
      '| ``a | b`` | ok |',
    ].join('\n');

    const blocks = parseMarkdownAst(fenced, 'markdown');
    expect(blocks.map(b => b.type)).toEqual(['code', 'code', 'table']);
    if (blocks[0]?.type === 'code') {
      expect(blocks[0].value).toBe('```draft.email\nTo: a@example.com\n```');
    }
    if (blocks[1]?.type === 'code') {
      expect(blocks[1].value).toBe('var x = 1;');
    }
    if (blocks[2]?.type === 'table') {
      expect(blocks[2].rows[0]).toHaveLength(2);
      expect(blocks[2].rows[0]?.[0]).toEqual([{ type: 'code', value: 'a | b' }]);
    }
  });

  it('caps deeply nested blockquotes without overflowing the stack', () => {
    const deep = `${'> '.repeat(500)}leaf`;
    const blocks = parseMarkdownAst(deep, 'markdown');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('blockquote');
  });

  it('normalizes CRLF in parseInlines and trims trailing quotes/brackets on bare URLs', () => {
    const crlf = parseInlines("Line 1\r\n'https://example.com/a' [https://example.com/b] {https://example.com/c}", 'markdown');
    expect(crlf.some(n => n.type === 'break')).toBe(true);
    const hrefs = crlf.filter(n => n.type === 'link').map(n => n.href);
    expect(hrefs).toEqual([
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/c',
    ]);
  });
});
