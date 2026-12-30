// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, waitFor } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { ExperimentalCodeFenceRendererProps } from '@get-bb/plugin-sdk/app';
import { DRAFT_LANGUAGES, PROSE_LANGUAGES } from '../src/types.ts';

const baseMessage: ExperimentalCodeFenceRendererProps['message'] = {
  id: 'msg_1',
  threadId: 'thr_1',
  turnId: 'trn_1',
  projectId: 'prj_1',
};

function OriginalStub() {
  return <pre data-testid="original-code">RAW_FALLBACK</pre>;
}

function makeProps(
  overrides: Partial<ExperimentalCodeFenceRendererProps>,
): ExperimentalCodeFenceRendererProps {
  return {
    code: '',
    language: 'draft',
    status: 'closed',
    index: 0,
    message: baseMessage,
    Original: OriginalStub,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe('draft-cards app registrations', () => {
  it('registers prose-markdown and draft-cards as two independent code-fence slots', async () => {
    const captured = await loadPluginApp(() => import('../app.tsx'));

    expect(captured.codeFenceRenderers).toHaveLength(2);
    const prose = captured.codeFenceRenderers.find(slot => slot.id === 'prose-markdown');
    const drafts = captured.codeFenceRenderers.find(slot => slot.id === 'draft-cards');

    expect(prose?.languages).toEqual([...PROSE_LANGUAGES]);
    expect(drafts?.languages).toEqual([...DRAFT_LANGUAGES]);
  });
});

describe('prose-markdown slot', () => {
  it('defaults to Preview, switches to Wrapped and Raw, and copies raw Markdown in every mode', async () => {
    const captured = await loadPluginApp(() => import('../app.tsx'));
    const proseSlot = captured.codeFenceRenderers.find(slot => slot.id === 'prose-markdown');
    if (!proseSlot) throw new Error('prose-markdown slot missing');

    const rawMarkdown = '# Rollout Notes\n\nAll checks **passed**.';
    const rendered = renderSlot(
      proseSlot,
      makeProps({ language: 'markdown', code: rawMarkdown }),
    );

    const previewBtn = rendered.getByRole('button', { name: 'Preview' });
    const wrappedBtn = rendered.getByRole('button', { name: 'Wrapped' });
    const rawBtn = rendered.getByRole('button', { name: 'Raw' });
    const copyBtn = rendered.getByRole('button', { name: 'Copy' });

    expect(previewBtn.getAttribute('aria-pressed')).toBe('true');
    expect(rendered.queryByTestId('original-code')).toBeNull();

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
    });
    expect(rendered.inspection.experimental_clipboardWrites[0]).toEqual({ text: rawMarkdown });

    fireEvent.click(wrappedBtn);
    expect(wrappedBtn.getAttribute('aria-pressed')).toBe('true');
    const wrappedPre = rendered.container.querySelector('pre.dc-wrapped');
    expect(wrappedPre?.textContent).toBe(rawMarkdown);

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(2);
    });
    expect(rendered.inspection.experimental_clipboardWrites[1]).toEqual({ text: rawMarkdown });

    fireEvent.click(rawBtn);
    expect(rawBtn.getAttribute('aria-pressed')).toBe('true');
    expect(rendered.getByTestId('original-code').textContent).toBe('RAW_FALLBACK');

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(3);
    });
    expect(rendered.inspection.experimental_clipboardWrites[2]).toEqual({ text: rawMarkdown });
  });
});

describe('prose-markdown Copy for Slack', () => {
  async function getProseSlot() {
    const captured = await loadPluginApp(() => import('../app.tsx'));
    const slot = captured.codeFenceRenderers.find(item => item.id === 'prose-markdown');
    if (!slot) throw new Error('prose-markdown slot missing');
    return slot;
  }

  it('copies the same Slack payload in every view mode', async () => {
    const slot = await getProseSlot();
    const rendered = renderSlot(
      slot,
      makeProps({ language: 'markdown', code: 'Deploy **done**, see [notes](https://example.com/rel).' }),
    );
    const slackBtn = rendered.getByRole('button', { name: 'Copy for Slack' });
    expect(rendered.getAllByRole('button')).toEqual(
      ['Preview', 'Wrapped', 'Raw', 'Copy for Slack', 'Copy'].map(name =>
        rendered.getByRole('button', { name }),
      ),
    );
    const expected = {
      text: 'Deploy **done**, see [notes](https://example.com/rel).',
      html: '<p>Deploy <strong>done</strong>, see <a href="https://example.com/rel">notes</a>.</p>',
    };

    for (const [idx, mode] of ['Preview', 'Wrapped', 'Raw'].entries()) {
      fireEvent.click(rendered.getByRole('button', { name: mode }));
      fireEvent.click(slackBtn);
      await waitFor(() => {
        expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(idx + 1);
      });
      expect(rendered.inspection.experimental_clipboardWrites[idx]).toEqual(expected);
    }
    await waitFor(() => {
      expect(rendered.getByRole('status').textContent).toBe('Copy for Slack: Copied');
    });
  });

  it('reads the fence as Markdown, matching Preview', async () => {
    const slot = await getProseSlot();
    const rendered = renderSlot(
      slot,
      makeProps({ language: 'markdown', code: '*soft* **loud** ***both***' }),
    );

    fireEvent.click(rendered.getByRole('button', { name: 'Copy for Slack' }));
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toEqual([
        {
          text: '*soft* **loud** ***both***',
          html: '<p><em>soft</em> <strong>loud</strong> <strong><em>both</em></strong></p>',
        },
      ]);
    });
  });

  it('keeps button names during feedback and announces a repeated copy again', async () => {
    const slot = await getProseSlot();
    const rendered = renderSlot(slot, makeProps({ language: 'markdown', code: 'Hello' }));
    const status = rendered.getByRole('status');
    const slackBtn = rendered.getByRole('button', { name: 'Copy for Slack' });
    const announced: string[] = [];
    const observer = new MutationObserver(() => announced.push(status.textContent ?? ''));
    observer.observe(status, { childList: true, characterData: true, subtree: true });

    fireEvent.click(slackBtn);
    await waitFor(() => expect(announced).toEqual(['Copy for Slack: Copied']));
    fireEvent.click(slackBtn);
    await waitFor(() =>
      expect(announced).toEqual(['Copy for Slack: Copied', '', 'Copy for Slack: Copied']),
    );
    observer.disconnect();

    fireEvent.click(rendered.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(status.textContent).toBe('Copy: Copied'));
    expect(slackBtn.getAttribute('data-copy-state')).toBe('copied');
    expect(rendered.getByRole('button', { name: 'Copy for Slack' })).toBe(slackBtn);
  });

  it('clears earlier feedback when the fence has nothing to copy', async () => {
    const slot = await getProseSlot();
    const ProseComponent = slot.component;
    const rendered = renderSlot(slot, makeProps({ language: 'markdown', code: 'Hello' }));

    fireEvent.click(rendered.getByRole('button', { name: 'Copy for Slack' }));
    await waitFor(() => {
      expect(rendered.getByRole('status').textContent).toBe('Copy for Slack: Copied');
    });
    rendered.lifecycle.rerender(<ProseComponent {...makeProps({ language: 'markdown', code: '[]()' })} />);
    fireEvent.click(rendered.getByRole('button', { name: 'Copy for Slack' }));

    expect(rendered.getByRole('status').textContent).toBe('');
    expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
  });

  it('announces Slack copy failure in the live region', async () => {
    const slot = await getProseSlot();
    const rendered = renderSlot(
      slot,
      makeProps({ language: 'md', code: '> Status: green' }),
      { experimental_copyToClipboard: async () => false },
    );

    fireEvent.click(rendered.getByRole('button', { name: 'Copy for Slack' }));
    await waitFor(() => {
      expect(rendered.getByRole('status').textContent).toBe('Copy for Slack: Copy failed');
    });
  });

  it('keeps quotes and header-like lines, because a prose fence has no draft syntax', async () => {
    const slot = await getProseSlot();
    const rendered = renderSlot(
      slot,
      makeProps({ language: 'md', code: '> Status: green' }),
    );

    fireEvent.click(rendered.getByRole('button', { name: 'Copy for Slack' }));
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
    });
    expect(rendered.inspection.experimental_clipboardWrites[0]?.text).toBe('> Status: green');
  });

  it('enables Slack copy only once the fence has settled with content', async () => {
    const slot = await getProseSlot();
    const ProseComponent = slot.component;
    const rendered = renderSlot(
      slot,
      makeProps({ language: 'markdown', status: 'streaming', code: '> Status: green' }),
    );
    const isDisabled = (name: string) =>
      rendered.getByRole('button', { name }).hasAttribute('disabled');

    expect(isDisabled('Copy for Slack')).toBe(true);
    expect(isDisabled('Copy')).toBe(false);
    fireEvent.click(rendered.getByRole('button', { name: 'Copy for Slack' }));
    fireEvent.click(rendered.getByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toEqual([{ text: '> Status: green' }]);
    });

    rendered.lifecycle.rerender(
      <ProseComponent {...makeProps({ language: 'markdown', code: '> Status: green' })} />,
    );
    expect(isDisabled('Copy for Slack')).toBe(false);

    rendered.lifecycle.rerender(
      <ProseComponent {...makeProps({ language: 'markdown', code: ' \n ' })} />,
    );
    expect(isDisabled('Copy for Slack')).toBe(true);
  });
});

describe('draft-cards destination previews and clipboard payloads', () => {
  async function getDraftSlot() {
    const captured = await loadPluginApp(() => import('../app.tsx'));
    const slot = captured.codeFenceRenderers.find(item => item.id === 'draft-cards');
    if (!slot) throw new Error('draft-cards slot missing');
    return slot;
  }

  it('renders draft.linear with badge, @mention pill, safe UrlLink, inert unsafe link, and copies Markdown', async () => {
    const slot = await getDraftSlot();
    const openedUrls: string[] = [];
    const code = [
      'issue: ENG-204',
      'title: Webhook retry backoff',
      '---',
      'Looping in @alex — see [spec](https://example.com/spec) and [bad](javascript:alert(1)).',
    ].join('\n');

    const rendered = renderSlot(slot, makeProps({ language: 'draft.linear', code }), {
      openUrl: url => {
        openedUrls.push(url);
        return true;
      },
    });

    expect(rendered.getByText('ENG-204')).toBeTruthy();
    expect(rendered.getByText('Webhook retry backoff')).toBeTruthy();
    expect(rendered.container.querySelector('.dc-mention')?.textContent).toBe('@alex');

    const safeLink = rendered.getByRole('link', { name: 'spec' });
    fireEvent.click(safeLink);
    expect(openedUrls).toEqual(['https://example.com/spec']);

    // Unsafe link degraded to plain text (no anchor created)
    expect(rendered.queryByRole('link', { name: 'bad' })).toBeNull();
    expect(rendered.container.textContent).toContain('bad');

    fireEvent.click(rendered.getByRole('button', { name: 'Copy Markdown' }));
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
    });
    expect(rendered.inspection.experimental_clipboardWrites[0]).toEqual({
      text: 'Looping in @alex — see [spec](https://example.com/spec) and [bad](javascript:alert(1)).',
    });
  });

  it('renders draft.pr with repo#pr and review verdict badge and copies Markdown', async () => {
    const slot = await getDraftSlot();
    const code = [
      'repo: acme/billing',
      'pr: 412',
      'review: Request changes',
      '---',
      'Please add a retry cap before merging.',
    ].join('\n');

    const rendered = renderSlot(slot, makeProps({ language: 'draft.pr', code }));

    expect(rendered.getByText('acme/billing#412')).toBeTruthy();
    expect(rendered.getByText('Request changes')).toBeTruthy();

    fireEvent.click(rendered.getByRole('button', { name: 'Copy Markdown' }));
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
    });
    expect(rendered.inspection.experimental_clipboardWrites[0]).toEqual({
      text: 'Please add a retry cap before merging.',
    });
  });

  it('renders draft.slack with channel, Thread, neutral avatar, pills, and copies mrkdwn + HTML in Preview and Raw', async () => {
    const slot = await getDraftSlot();
    const code = [
      'channel: #platform-ops',
      'thread: true',
      'author: Samira Patel',
      '---',
      'Deploy **complete** for @jordan in #releases — [notes](https://example.com/rel).',
    ].join('\n');

    const rendered = renderSlot(slot, makeProps({ language: 'draft.slack', code }));

    expect(rendered.getByText('#platform-ops · Thread')).toBeTruthy();
    expect(rendered.container.querySelector('.dc-slack-initials')?.textContent).toBe('SP');
    expect(rendered.container.querySelector('.dc-mention')?.textContent).toBe('@jordan');
    expect(rendered.container.querySelector('.dc-channel')?.textContent).toBe('#releases');

    const copyBtn = rendered.getByRole('button', { name: 'Copy for Slack' });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
    });

    const firstWrite = rendered.inspection.experimental_clipboardWrites[0];
    expect(firstWrite?.text).toBe(
      'Deploy **complete** for @jordan in #releases — [notes](https://example.com/rel).',
    );
    expect(firstWrite?.html).toContain('<strong>complete</strong>');
    expect(firstWrite?.html).toContain('<a href="https://example.com/rel">notes</a>');

    // Identical payload in Raw mode
    fireEvent.click(rendered.getByRole('button', { name: 'Raw' }));
    expect(rendered.getByTestId('original-code')).toBeTruthy();
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(2);
    });
    expect(rendered.inspection.experimental_clipboardWrites[1]).toEqual(firstWrite);
  });

  it('renders draft.slack without hardcoded names when author header is omitted', async () => {
    const slot = await getDraftSlot();
    const rendered = renderSlot(
      slot,
      makeProps({ language: 'draft.slack', code: 'channel: #general\n---\nQuick check-in.' }),
    );
    expect(rendered.container.querySelector('.dc-slack-author')).toBeNull();
    expect(rendered.container.querySelector('.dc-slack-initials')).toBeNull();
    expect(rendered.container.querySelector('.dc-slack-avatar svg')).not.toBeNull();
  });

  it('renders draft.email envelope rows with individual Copy buttons and copies rich text body', async () => {
    const slot = await getDraftSlot();
    const code = [
      'To: billing@example.com',
      'Cc: ops@example.org',
      'Subject: Invoice #4021',
      '---',
      'Hi team,\n\nPlease see **attached** summary.',
    ].join('\n');

    const rendered = renderSlot(slot, makeProps({ language: 'draft.email', code }));

    const labels = Array.from(rendered.container.querySelectorAll('.dc-env-label')).map(
      el => el.textContent,
    );
    expect(labels).toEqual(['To', 'Cc', 'Subject']);

    fireEvent.click(rendered.getByRole('button', { name: 'Copy To' }));
    fireEvent.click(rendered.getByRole('button', { name: 'Copy Subject' }));
    fireEvent.click(rendered.getByRole('button', { name: 'Copy rich text' }));

    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(3);
    });

    expect(rendered.inspection.experimental_clipboardWrites[0]).toEqual({
      text: 'billing@example.com',
    });
    expect(rendered.inspection.experimental_clipboardWrites[1]).toEqual({
      text: 'Invoice #4021',
    });
    expect(rendered.inspection.experimental_clipboardWrites[2]).toEqual({
      text: 'Hi team,\n\nPlease see attached summary.',
      html: '<p>Hi team,</p><p>Please see <strong>attached</strong> summary.</p>',
    });
  });

  it('renders draft.whatsapp bubble formatting, density indicator, and copies normalized text', async () => {
    const slot = await getDraftSlot();
    const denseLines = Array.from({ length: 13 }, (_, idx) => `Point ${idx + 1}`).join('\n');
    const code = `chat: Weekend Trip\n---\n*Booked* _train_ ~bus~ \`T42\`\n${denseLines}`;

    const rendered = renderSlot(slot, makeProps({ language: 'draft.whatsapp', code }));

    expect(rendered.getByText('Weekend Trip')).toBeTruthy();
    expect(rendered.container.querySelector('.dc-wa-bubble strong')?.textContent).toBe('Booked');
    expect(rendered.container.querySelector('.dc-wa-bubble em')?.textContent).toBe('train');
    expect(rendered.container.querySelector('.dc-wa-bubble s')?.textContent).toBe('bus');
    expect(rendered.container.querySelector('.dc-wa-density-warn')).not.toBeNull();

    fireEvent.click(rendered.getByRole('button', { name: 'Copy text' }));
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
    });
    expect(rendered.inspection.experimental_clipboardWrites[0]?.text).toContain(
      '*Booked* _train_ ~bus~ `T42`',
    );
  });

  it('renders draft.linkedin counter thresholds, fold separator, and copies plain post', async () => {
    const slot = await getDraftSlot();
    const longBody = `${'Shipped a cleaner retry queue today. '.repeat(8)}\n\n#engineering`;
    const code = `audience: Public\n---\n${longBody}`;

    const rendered = renderSlot(slot, makeProps({ language: 'draft.linkedin', code }));

    expect(rendered.getByText('Public')).toBeTruthy();
    expect(rendered.getByText(`${longBody.length.toLocaleString('en-US')} / 3,000`)).toBeTruthy();
    expect(rendered.getByRole('separator', { name: /LinkedIn feed fold/i })).toBeTruthy();
    expect(rendered.container.querySelector('.dc-li-fold-label')?.textContent).toContain(
      'See more fold',
    );
    expect(rendered.container.querySelector('.dc-li-below')).not.toBeNull();

    fireEvent.click(rendered.getByRole('button', { name: 'Copy post' }));
    await waitFor(() => {
      expect(rendered.inspection.experimental_clipboardWrites).toHaveLength(1);
    });
    expect(rendered.inspection.experimental_clipboardWrites[0]).toEqual({ text: longBody });
  });

  it('renders generic draft metadata strip only when headers exist and copies body', async () => {
    const slot = await getDraftSlot();
    const withHeaders = renderSlot(
      slot,
      makeProps({ language: 'draft', code: 'Topic: Release\n---\nDraft body.' }),
    );
    expect(withHeaders.container.querySelector('.dc-meta-strip')).not.toBeNull();
    fireEvent.click(withHeaders.getByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(withHeaders.inspection.experimental_clipboardWrites).toHaveLength(1);
    });
    expect(withHeaders.inspection.experimental_clipboardWrites[0]).toEqual({ text: 'Draft body.' });

    cleanup();

    const withoutHeaders = renderSlot(
      slot,
      makeProps({ language: 'draft', code: 'Plain body only.' }),
    );
    expect(withoutHeaders.container.querySelector('.dc-meta-strip')).toBeNull();
  });

  it('handles streaming -> closed and unclosed lifecycles without flicker or lost text', async () => {
    const slot = await getDraftSlot();
    const DraftComponent = slot.component;

    const rendered = renderSlot(
      slot,
      makeProps({
        language: 'draft.email',
        status: 'streaming',
        code: 'To: alex@example.com\nSubject: Hi',
      }),
    );

    expect(rendered.container.querySelector('.dc-stream-dot')).not.toBeNull();
    expect(rendered.getByText('alex@example.com')).toBeTruthy();
    // Primary and envelope field copy buttons disabled while streaming
    expect(rendered.getByRole('button', { name: 'Copy rich text' }).hasAttribute('disabled')).toBe(
      true,
    );
    expect(rendered.getByRole('button', { name: 'Copy To' }).hasAttribute('disabled')).toBe(true);
    expect(rendered.getByRole('button', { name: 'Copy Subject' }).hasAttribute('disabled')).toBe(
      true,
    );

    rendered.lifecycle.rerender(
      <DraftComponent
        {...makeProps({
          language: 'draft.email',
          status: 'streaming',
          code: 'To: alex@example.com\nSubject: Hi\n---\nHello Alex,',
        })}
      />,
    );
    expect(rendered.getByRole('button', { name: 'Copy rich text' }).hasAttribute('disabled')).toBe(
      false,
    );

    rendered.lifecycle.rerender(
      <DraftComponent
        {...makeProps({
          language: 'draft.email',
          status: 'closed',
          code: 'To: alex@example.com\nSubject: Hi\n---\nHello Alex,\n\nReady to review.',
        })}
      />,
    );
    expect(rendered.container.querySelector('.dc-stream-dot')).toBeNull();
    expect(rendered.getByRole('button', { name: 'Copy To' }).hasAttribute('disabled')).toBe(false);
    expect(rendered.getByRole('button', { name: 'Copy Subject' }).hasAttribute('disabled')).toBe(
      false,
    );

    cleanup();

    const unclosed = renderSlot(
      slot,
      makeProps({
        language: 'draft.email',
        status: 'unclosed',
        code: 'To: alex@example.com\nSubject: Cut off mid stream',
      }),
    );
    expect(unclosed.container.querySelector('.dc-stream-dot')).toBeNull();
    expect(unclosed.getByRole('button', { name: 'Copy rich text' }).hasAttribute('disabled')).toBe(
      false,
    );
  });

  it('announces copy failure gracefully and renders XSS payloads inert', async () => {
    const slot = await getDraftSlot();
    const xssCode =
      '<script>window.__xss=1</script><img src=x onerror="window.__xss=2"> [click](javascript:alert(1))';

    const rendered = renderSlot(
      slot,
      makeProps({ language: 'draft.linear', code: xssCode }),
      {
        experimental_copyToClipboard: async () => false,
      },
    );

    expect(rendered.container.querySelector('script')).toBeNull();
    expect(rendered.container.querySelector('img')).toBeNull();
    expect(rendered.container.querySelector('a[href^="javascript:"]')).toBeNull();

    const copyBtn = rendered.getByRole('button', { name: 'Copy Markdown' });
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(copyBtn.getAttribute('data-copy-state')).toBe('error');
    });
    expect(rendered.getByRole('status').textContent).toContain('Copy failed');
  });

  it('renders XSS payloads inert across Slack, WhatsApp, and LinkedIn renderers', async () => {
    const slot = await getDraftSlot();
    const cases: readonly { readonly language: string; readonly code: string }[] = [
      {
        language: 'draft.slack',
        code: '<javascript:alert(1)|trap> <img src=x onerror=alert(1)>',
      },
      {
        language: 'draft.whatsapp',
        code: '[trap](javascript:alert(1) "t") <script>alert(1)</script>',
      },
      {
        language: 'draft.linkedin',
        code: '<img src=x onerror=alert(1)> https://example.com/ok',
      },
    ];

    for (const item of cases) {
      const rendered = renderSlot(slot, makeProps(item));
      expect(rendered.container.querySelector('script')).toBeNull();
      expect(rendered.container.querySelector('img')).toBeNull();
      expect(rendered.container.querySelector('a[href^="javascript:"]')).toBeNull();
      cleanup();
    }
  });

  it('disables Copy on whitespace-only bodies, avoids empty bubbles, and preserves Raw across streaming -> closed', async () => {
    const slot = await getDraftSlot();
    const DraftComponent = slot.component;

    const whitespaceEmail = renderSlot(
      slot,
      makeProps({ language: 'draft.email', status: 'closed', code: 'To: a@example.com\n---\n   \n' }),
    );
    expect(
      whitespaceEmail.getByRole('button', { name: 'Copy rich text' }).hasAttribute('disabled'),
    ).toBe(true);
    cleanup();

    const streamingWa = renderSlot(
      slot,
      makeProps({ language: 'draft.whatsapp', status: 'streaming', code: 'chat: Ops\n---\n' }),
    );
    expect(streamingWa.container.querySelector('.dc-streaming-placeholder')).not.toBeNull();
    expect(streamingWa.container.querySelector('.dc-wa-bubble')).toBeNull();

    // Switch to Raw mid-stream and verify mode stays Raw when stream closes
    fireEvent.click(streamingWa.getByRole('button', { name: 'Raw' }));
    expect(streamingWa.getByTestId('original-code')).toBeTruthy();

    streamingWa.lifecycle.rerender(
      <DraftComponent
        {...makeProps({
          language: 'draft.whatsapp',
          status: 'closed',
          code: 'chat: Ops\n---\nAll clear.',
        })}
      />,
    );
    expect(streamingWa.getByRole('button', { name: 'Raw' }).getAttribute('aria-pressed')).toBe('true');
    expect(streamingWa.getByTestId('original-code')).toBeTruthy();
    cleanup();

    const emptyClosedWa = renderSlot(
      slot,
      makeProps({ language: 'draft.whatsapp', status: 'closed', code: 'chat: Ops\n---\n   ' }),
    );
    expect(emptyClosedWa.container.querySelector('.dc-wa-bubble')).toBeNull();
  });

  it('ignores async clipboard resolution after CopyButton unmounts', async () => {
    const slot = await getDraftSlot();
    let resolveCopy!: (value: boolean) => void;
    const pendingCopy = new Promise<boolean>(resolve => {
      resolveCopy = resolve;
    });

    const rendered = renderSlot(
      slot,
      makeProps({ language: 'draft.linear', code: 'Body text' }),
      {
        experimental_copyToClipboard: () => pendingCopy,
      },
    );

    fireEvent.click(rendered.getByRole('button', { name: 'Copy Markdown' }));
    rendered.unmount();
    resolveCopy(true);
    await pendingCopy;
  });
});
