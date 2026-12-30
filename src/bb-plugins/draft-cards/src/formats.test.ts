import { describe, expect, it } from 'vitest';
import {
  buildClipboardPayload,
  classifyReviewVerdict,
  estimateWhatsAppDensity,
  extractEmailEnvelopeRows,
  extractInitials,
  formatPrBadge,
  parseWhatsAppBlocks,
  splitLinkedInFold,
  toWhatsAppText,
} from './formats.ts';

describe('Slack serializer', () => {
  it('outputs slack/texty Quill Delta, clean semantic HTML, and standard Markdown fallback', () => {
    const body = [
      '## Release Note',
      '',
      'Shipped **v2.4** with _zero downtime_ and ~~legacy~~ [notes](https://example.com/v2?a=1&b=2).',
      '',
      '> Checked with @samira in #platform-ops',
      '',
      '- [x] Migrations done',
      '- [ ] Archive old job',
    ].join('\n');

    const payload = buildClipboardPayload('slack', body);

    expect(payload.text).toContain('**Release Note**');
    expect(payload.text).toContain('**v2.4**');
    expect(payload.text).toContain('*zero downtime*');
    expect(payload.text).toContain('~~legacy~~');
    expect(payload.text).toContain('[notes](https://example.com/v2?a=1&b=2)');
    expect(payload.text).toContain('> Checked with @samira in #platform-ops');
    expect(payload.text).toContain('☑ Migrations done');
    expect(payload.text).toContain('☐ Archive old job');

    expect(payload.html).toBeDefined();
    expect(payload.html).toContain('<p><strong>Release Note</strong></p>');
    expect(payload.html).toContain('<strong>v2.4</strong>');
    expect(payload.html).toContain('<em>zero downtime</em>');
    expect(payload.html).toContain('<s>legacy</s>');
    expect(payload.html).toContain('<a href="https://example.com/v2?a=1&amp;b=2">notes</a>');
    expect(payload.html).not.toContain('class=');
    expect(payload.html).not.toContain('style=');

    const texty = payload.custom?.['slack/texty'];
    expect(texty).toBeDefined();
    const delta = JSON.parse(texty ?? '{}') as { ops: Array<{ insert: string; attributes?: Record<string, unknown> }> };
    expect(delta.ops).toContainEqual({ insert: 'Release Note', attributes: { bold: true } });
    expect(delta.ops).toContainEqual({ insert: 'v2.4', attributes: { bold: true } });
    expect(delta.ops).toContainEqual({ insert: 'zero downtime', attributes: { italic: true } });
    expect(delta.ops).toContainEqual({ insert: 'legacy', attributes: { strike: true } });
    expect(delta.ops).toContainEqual({
      insert: 'notes',
      attributes: { link: 'https://example.com/v2?a=1&b=2' },
    });
    expect(delta.ops).toContainEqual({ insert: '\n', attributes: { blockquote: true } });
  });

  it('emits native Quill lists for start=1 and literal numbers when start > 1', () => {
    const payload = buildClipboardPayload('slack', '1. Drain\n   - Check queue\n2. Deploy\n\n3. Watch');

    expect(payload.text).toBe('1. Drain\n\n- Check queue\n\n2. Deploy\n\n3. Watch');
    expect(payload.html).toBe(
      '<ol><li>Drain</li></ol><ul><li>Check queue</li></ul><ol start="2"><li>Deploy</li></ol><ol start="3"><li>Watch</li></ol>',
    );
    const delta = JSON.parse(payload.custom?.['slack/texty'] ?? '{}') as {
      ops: Array<{ insert: string; attributes?: Record<string, unknown> }>;
    };
    expect(delta.ops).toContainEqual({ insert: '\n', attributes: { list: 'ordered' } });
    expect(delta.ops).toContainEqual({ insert: '\n', attributes: { list: 'bullet' } });
    expect(delta.ops).toContainEqual({ insert: '\n2. Deploy\n\n3. Watch\n' });
  });

  it('reads a single asterisk as Slack bold and keeps a leading comparison', () => {
    const payload = buildClipboardPayload('slack', '*Ready*\n>= 2 replicas\n> Quoted');
    expect(payload.text).toBe('**Ready**\n>= 2 replicas\n\n> Quoted');
    const delta = JSON.parse(payload.custom?.['slack/texty'] ?? '{}') as {
      ops: Array<{ insert: string; attributes?: Record<string, unknown> }>;
    };
    expect(delta.ops[0]).toEqual({ insert: 'Ready', attributes: { bold: true } });
  });

  it('flattens tables into aligned code blocks in Slack Quill Delta and Markdown', () => {
    const payload = buildClipboardPayload('slack', '| Col | Val |\n| --- | --- |\n| A | 100 |');
    const delta = JSON.parse(payload.custom?.['slack/texty'] ?? '{}') as {
      ops: Array<{ insert: string; attributes?: Record<string, unknown> }>;
    };
    expect(delta.ops.some(op => op.attributes?.['code-block'] === true)).toBe(true);
    expect(payload.text).toContain('```');
    expect(payload.text).toContain('Col   Val');
  });

  it('escapes XSS payloads in Slack HTML output and strips unsafe links', () => {
    const payload = buildClipboardPayload(
      'slack',
      '<img src=x onerror=alert(1)> [trap](javascript:alert(1)) [a > b & c | d](https://example.com/x)',
    );
    expect(payload.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(payload.html).not.toContain('<img');
    expect(payload.html).not.toContain('javascript:');
    expect(payload.text).toContain('[a > b & c | d](https://example.com/x)');
    expect(payload.custom?.['slack/texty']).not.toContain('javascript:');
  });
});

describe('Email serializer', () => {
  it('outputs clean plain text and semantic HTML without BB classes', () => {
    const body = [
      '## Monthly Update',
      '',
      'Please review **Q2 numbers** in [the report](https://example.com/q2).',
      '',
      '- Margin up 4%',
      '- Churn flat',
    ].join('\n');

    const payload = buildClipboardPayload('email', body);

    expect(payload.text).toContain('Monthly Update');
    expect(payload.text).toContain('Please review Q2 numbers in the report (https://example.com/q2).');
    expect(payload.text).not.toContain('**');
    expect(payload.text).toContain('- Margin up 4%');

    expect(payload.html).toBe(
      '<h2>Monthly Update</h2><p>Please review <strong>Q2 numbers</strong> in <a href="https://example.com/q2">the report</a>.</p><ul><li>Margin up 4%</li><li>Churn flat</li></ul>',
    );
  });

  it('extracts email envelope rows in fixed order and skips absent fields', () => {
    const rows = extractEmailEnvelopeRows({
      subject: 'Hello',
      to: 'alex@example.com',
      cc: 'ops@example.org',
    });
    expect(rows).toEqual([
      { key: 'to', label: 'To', value: 'alex@example.com' },
      { key: 'cc', label: 'Cc', value: 'ops@example.org' },
      { key: 'subject', label: 'Subject', value: 'Hello' },
    ]);
  });

  it('escapes XSS payloads in Email HTML headings, tables, code, and links', () => {
    const body = [
      '# <script>x()</script>',
      '',
      '[trap](javascript:alert(1))',
      '',
      '| Col | Val |',
      '| --- | --- |',
      '| <b>a</b> | `<img onerror=1>` |',
    ].join('\n');
    const payload = buildClipboardPayload('email', body);
    expect(payload.html).toContain('<h1>&lt;script&gt;x()&lt;/script&gt;</h1>');
    expect(payload.html).toContain('<td>&lt;b&gt;a&lt;/b&gt;</td>');
    expect(payload.html).toContain('<code>&lt;img onerror=1&gt;</code>');
    expect(payload.html).not.toContain('<script>');
    expect(payload.html).not.toContain('javascript:');
  });
});

describe('WhatsApp normalizer and density', () => {
  it('normalizes Markdown bleed while leaving code spans untouched', () => {
    const body =
      'Quick **heads up**: ~~old~~ [status](https://example.com/s) and `**keep_code**` plus ```\n~~raw~~\n```';
    const text = toWhatsAppText(body);

    expect(text).toBe(
      'Quick *heads up*: ~old~ status (https://example.com/s) and `**keep_code**` plus ```\n~~raw~~\n```',
    );
    expect(buildClipboardPayload('whatsapp', body)).toEqual({ text });
  });

  it('preserves balanced-paren URLs, degrades unsafe titled links, and keeps nested/4-tick code intact', () => {
    const body = [
      '[Wiki](https://en.wikipedia.org/wiki/Markdown_(markup))',
      '[click](javascript:alert(1) "title")',
      '``**not bold** `x` ``',
      '````\n```\n**still raw**\n```\n````',
    ].join('\n');

    const text = toWhatsAppText(body);
    expect(text).toContain('Wiki (https://en.wikipedia.org/wiki/Markdown_(markup))');
    expect(text).toContain('\nclick\n');
    expect(text).not.toContain('javascript:');
    expect(text).toContain('``**not bold** `x` ``');
    expect(text).toContain('**still raw**');
  });

  it('preserves trailing text after single-line triple-backtick spans in parseWhatsAppBlocks', () => {
    const normalized = toWhatsAppText('```code``` followed by **more** text');
    const blocks = parseWhatsAppBlocks(normalized);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('paragraph');
    if (blocks[0]?.type === 'paragraph') {
      expect(blocks[0].inlines[0]).toEqual({ type: 'code', value: 'code' });
      expect(blocks[0].inlines.some(n => n.type === 'strong')).toBe(true);
    }
  });

  it('computes mobile line density and flags > 12 lines', () => {
    const shortDensity = estimateWhatsAppDensity('On my way, 5 mins.');
    expect(shortDensity).toEqual({ chars: 18, estimatedLines: 1, isDense: false });

    const twelveLines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join('\n');
    expect(estimateWhatsAppDensity(twelveLines).isDense).toBe(false);

    const thirteenLines = Array.from({ length: 13 }, (_, i) => `Line ${i + 1}`).join('\n');
    const dense = estimateWhatsAppDensity(thirteenLines);
    expect(dense.estimatedLines).toBe(13);
    expect(dense.isDense).toBe(true);
  });
});

describe('LinkedIn fold and counter', () => {
  it('classifies character thresholds at 2699, 2700, 3000, and 3001', () => {
    expect(splitLinkedInFold('a'.repeat(2699)).status).toBe('ok');
    expect(splitLinkedInFold('a'.repeat(2700)).status).toBe('warn');
    expect(splitLinkedInFold('a'.repeat(3000)).status).toBe('warn');
    expect(splitLinkedInFold('a'.repeat(3001)).status).toBe('over');
  });

  it('does not fold posts at <= 210 chars and <= 3 lines', () => {
    const post = 'Line one\nLine two\nLine three';
    const fold = splitLinkedInFold(post);
    expect(fold.hasFold).toBe(false);
    expect(fold.aboveFold).toBe(post);
    expect(fold.belowFold).toBeNull();
  });

  it('folds at a word boundary in [185, 210] when exceeding 210 chars', () => {
    const prefix = 'a'.repeat(195);
    const post = `${prefix} second third fourth fifth`;
    const fold = splitLinkedInFold(post);
    expect(fold.hasFold).toBe(true);
    expect(fold.aboveFold).toBe(`${prefix} second third`);
    expect(fold.belowFold).toBe('fourth fifth');
  });

  it('hard cuts at 210 when no space exists in [185, 210]', () => {
    const post = 'x'.repeat(240);
    const fold = splitLinkedInFold(post);
    expect(fold.hasFold).toBe(true);
    expect(fold.aboveFold).toHaveLength(210);
    expect(fold.belowFold).toHaveLength(30);
  });

  it('folds at the 3rd newline when > 3 lines even if under 210 chars', () => {
    const post = 'Hook line\nSecond line\nThird line\nFourth line below fold';
    const fold = splitLinkedInFold(post);
    expect(fold.hasFold).toBe(true);
    expect(fold.aboveFold).toBe('Hook line\nSecond line\nThird line');
    expect(fold.belowFold).toBe('Fourth line below fold');
  });

  it('does not slice an unbroken URL spanning the 210-character boundary in half', () => {
    const url = 'https://example.com/posts/2026/reliability-and-webhook-retry-backoff-notes';
    const post = `${'a'.repeat(180)} ${url} trailing words`;
    const fold = splitLinkedInFold(post);
    expect(fold.hasFold).toBe(true);
    expect(fold.aboveFold).toBe('a'.repeat(180));
    expect(fold.belowFold).toBe(`${url} trailing words`);
  });
});

describe('Plain Markdown destinations and metadata helpers', () => {
  it('omits html and normalizes CRLF for linear, pr, generic, and linkedin payloads', () => {
    for (const dest of ['linear', 'pr', 'generic', 'linkedin'] as const) {
      const payload = buildClipboardPayload(dest, 'Body **text**\r\nLine 2');
      expect(payload).toEqual({ text: 'Body **text**\nLine 2' });
      expect('html' in payload).toBe(false);
    }
  });

  it('formats PR badges, review verdicts, and initials', () => {
    expect(formatPrBadge({ repo: 'acme/billing', pr: '412' })).toBe('acme/billing#412');
    expect(formatPrBadge({ repo: 'acme/billing', pr: '#412' })).toBe('acme/billing#412');
    expect(formatPrBadge({ pr: '412' })).toBe('#412');

    expect(classifyReviewVerdict({ review: 'Approve' })?.tone).toBe('approve');
    expect(classifyReviewVerdict({ verdict: 'Request changes' })?.tone).toBe('changes');
    expect(classifyReviewVerdict({ action: 'Comment' })?.tone).toBe('comment');

    expect(extractInitials('Alex Rivera')).toBe('AR');
    expect(extractInitials('Samira')).toBe('SA');
  });
});
