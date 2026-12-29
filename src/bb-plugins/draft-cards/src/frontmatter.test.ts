import { describe, expect, it } from 'vitest';
import { parseDraftFrontmatter } from './frontmatter.ts';

describe('parseDraftFrontmatter', () => {
  it('parses key: value headers above --- in a closed draft', () => {
    const code = 'To: billing@example.com\nCc: ops@example.org\nSubject: Invoice update\n---\n\nHello team,\n\nAttached is the updated invoice.';
    const result = parseDraftFrontmatter(code, 'closed');

    expect(result.phase).toBe('resolved');
    expect(result.headers).toEqual([
      { key: 'to', rawKey: 'To', value: 'billing@example.com' },
      { key: 'cc', rawKey: 'Cc', value: 'ops@example.org' },
      { key: 'subject', rawKey: 'Subject', value: 'Invoice update' },
    ]);
    expect(result.headerMap).toEqual({
      to: 'billing@example.com',
      cc: 'ops@example.org',
      subject: 'Invoice update',
    });
    expect(result.body).toBe('Hello team,\n\nAttached is the updated invoice.');
  });

  it('supports an optional opening --- delimiter', () => {
    const code = '---\nissue: ENG-204\ntitle: Retry webhook delivery\n---\nSummary text.';
    const result = parseDraftFrontmatter(code, 'closed');

    expect(result.phase).toBe('resolved');
    expect(result.headerMap).toEqual({
      issue: 'ENG-204',
      title: 'Retry webhook delivery',
    });
    expect(result.body).toBe('Summary text.');
  });

  it('preserves later --- horizontal rules inside the body', () => {
    const code = 'issue: ENG-204\n---\nFirst section\n\n---\n\nSecond section';
    const result = parseDraftFrontmatter(code, 'closed');

    expect(result.phase).toBe('resolved');
    expect(result.headerMap.issue).toBe('ENG-204');
    expect(result.body).toBe('First section\n\n---\n\nSecond section');
  });

  it('holds allowlisted streaming headers cleanly without echoing them into body', () => {
    const step1 = parseDraftFrontmatter('To: alex@example.com\nSub', 'streaming');
    expect(step1.phase).toBe('header-streaming');
    expect(step1.headerMap).toEqual({ to: 'alex@example.com' });
    expect(step1.body).toBe('');

    const step2 = parseDraftFrontmatter('To: alex@example.com\nSubject: Q2 rollout\n--', 'streaming');
    expect(step2.phase).toBe('header-streaming');
    expect(step2.headerMap).toEqual({
      to: 'alex@example.com',
      subject: 'Q2 rollout',
    });
    expect(step2.body).toBe('');

    const step3 = parseDraftFrontmatter('To: alex@example.com\nSubject: Q2 rollout\n---\nHi Alex,', 'streaming');
    expect(step3.phase).toBe('resolved');
    expect(step3.headerMap).toEqual({
      to: 'alex@example.com',
      subject: 'Q2 rollout',
    });
    expect(step3.body).toBe('Hi Alex,');
  });

  it('commits immediately to body on streaming prose colons and non-allowlisted keys', () => {
    const cases = [
      'Note: check this before merging',
      'TL;DR: shipping tomorrow',
      '10:30: standup with platform team',
      'https://example.com/status',
      'Plain opening sentence without headers.',
    ];

    for (const sample of cases) {
      const result = parseDraftFrontmatter(sample, 'streaming');
      expect(result.phase).toBe('resolved');
      expect(result.headers).toEqual([]);
      expect(result.body).toBe(sample);
    }
  });

  it('does not treat prose followed by a blank line and --- as frontmatter', () => {
    const code = 'Note: check this\n\nMore details\n---\nFooter';
    const result = parseDraftFrontmatter(code, 'closed');

    expect(result.phase).toBe('resolved');
    expect(result.headers).toEqual([]);
    expect(result.body).toBe(code);
  });

  it('commits as body when more than 8 header lines appear without ---', () => {
    const lines = [
      'to: a@example.com',
      'cc: b@example.com',
      'bcc: c@example.com',
      'subject: S',
      'from: d@example.com',
      'channel: #ops',
      'thread: true',
      'chat: Ops',
      'issue: ENG-1',
      'title: Extra',
    ].join('\n');

    const streaming = parseDraftFrontmatter(lines, 'streaming');
    expect(streaming.phase).toBe('resolved');
    expect(streaming.headers).toEqual([]);
    expect(streaming.body).toBe(lines);
  });

  it('falls back to full body without losing text when closed or unclosed without ---', () => {
    const partial = 'To: alex@example.com\nSubject: Interrupted stream';

    const closed = parseDraftFrontmatter(partial, 'closed');
    expect(closed.phase).toBe('resolved');
    expect(closed.headers).toEqual([]);
    expect(closed.body).toBe(partial);

    const unclosed = parseDraftFrontmatter(partial, 'unclosed');
    expect(unclosed.phase).toBe('resolved');
    expect(unclosed.headers).toEqual([]);
    expect(unclosed.body).toBe(partial);
  });

  it('handles empty drafts across all fence statuses', () => {
    expect(parseDraftFrontmatter('', 'streaming')).toEqual({
      phase: 'header-streaming',
      headers: [],
      headerMap: {},
      body: '',
    });
    expect(parseDraftFrontmatter('', 'closed')).toEqual({
      phase: 'resolved',
      headers: [],
      headerMap: {},
      body: '',
    });
    expect(parseDraftFrontmatter('', 'unclosed')).toEqual({
      phase: 'resolved',
      headers: [],
      headerMap: {},
      body: '',
    });
  });

  it('normalizes CRLF line endings and keeps first duplicate key in headerMap', () => {
    const code = 'To: first@example.com\r\nTo: second@example.com\r\n---\r\nLine 1\r\nLine 2';
    const result = parseDraftFrontmatter(code, 'closed');

    expect(result.headers).toHaveLength(2);
    expect(result.headerMap.to).toBe('first@example.com');
    expect(result.body).toBe('Line 1\nLine 2');
  });

  it('commits immediately to body on a 9th allowlisted streaming header without flicker', () => {
    const eightHeaders = [
      'to: a@example.com',
      'cc: b@example.com',
      'bcc: c@example.com',
      'subject: S',
      'from: d@example.com',
      'channel: #ops',
      'thread: true',
      'chat: Ops',
    ];

    const withDelimPrefix = parseDraftFrontmatter([...eightHeaders, '--'].join('\n'), 'streaming');
    expect(withDelimPrefix.phase).toBe('header-streaming');
    expect(withDelimPrefix.headers).toHaveLength(8);

    const nineHeaders = [...eightHeaders, 'issue: ENG-1'].join('\n');
    const streaming = parseDraftFrontmatter(nineHeaders, 'streaming');
    expect(streaming.phase).toBe('resolved');
    expect(streaming.headers).toEqual([]);
    expect(streaming.body).toBe(nineHeaders);
  });

  it('holds custom header keys during streaming when an explicit opening --- is present', () => {
    const step1 = parseDraftFrontmatter('---\nStatus: Ready\nOwn', 'streaming');
    expect(step1.phase).toBe('header-streaming');
    expect(step1.headers).toEqual([{ key: 'status', rawKey: 'Status', value: 'Ready' }]);
    expect(step1.body).toBe('');

    const step2 = parseDraftFrontmatter('---\nStatus: Ready\nOwner: Alex\n---\nBody text', 'streaming');
    expect(step2.phase).toBe('resolved');
    expect(step2.headerMap).toEqual({ status: 'Ready', owner: 'Alex' });
    expect(step2.body).toBe('Body text');
  });
});
