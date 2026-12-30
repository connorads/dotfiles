import { useState } from 'react';
import {
  Markdown,
  type ExperimentalCodeFenceRendererProps,
} from '@get-bb/plugin-sdk/app';
import { buildSlackPayload, DESTINATION_META } from '../src/formats.ts';
import { CopyButton } from './CopyButton.tsx';
import { MarkdownIcon } from './icons.tsx';

type ProseViewMode = 'preview' | 'wrapped' | 'raw';

export function ProseMarkdownCard({
  code,
  status,
  Original,
}: ExperimentalCodeFenceRendererProps) {
  const [mode, setMode] = useState<ProseViewMode>('preview');
  const [announcement, setAnnouncement] = useState('');

  const isStreaming = status === 'streaming';

  return (
    <section className="dc-card" aria-label="Markdown preview">
      <header className="dc-head dc-head-prose">
        <div className="dc-head-left">
          <span className="dc-dest-icon">
            <MarkdownIcon />
          </span>
          <span className="dc-dest-label">Markdown</span>
          {isStreaming ? (
            <span className="dc-stream-status" aria-live="polite">
              <span className="dc-stream-dot" aria-hidden="true" />
              <span>Drafting…</span>
            </span>
          ) : null}
        </div>
        <div className="dc-head-right">
          <div className="dc-seg" role="group" aria-label="Markdown view mode">
            <button
              type="button"
              aria-pressed={mode === 'preview'}
              onClick={() => setMode('preview')}
            >
              Preview
            </button>
            <button
              type="button"
              aria-pressed={mode === 'wrapped'}
              onClick={() => setMode('wrapped')}
            >
              Wrapped
            </button>
            <button
              type="button"
              aria-pressed={mode === 'raw'}
              onClick={() => setMode('raw')}
            >
              Raw
            </button>
          </div>
          <div className="dc-copy-group">
            <CopyButton
              label={DESTINATION_META.slack.copyLabel}
              getPayload={() => buildSlackPayload(code, 'markdown')}
              disabled={isStreaming || code.trim().length === 0}
              onAnnounce={setAnnouncement}
            />
            <CopyButton
              label="Copy"
              getPayload={() => ({ text: code })}
              disabled={code.length === 0}
              onAnnounce={setAnnouncement}
            />
          </div>
        </div>
      </header>

      {mode === 'preview' ? (
        <div className="dc-body dc-prose" aria-busy={isStreaming}>
          <Markdown content={code} />
        </div>
      ) : mode === 'wrapped' ? (
        <pre className="dc-wrapped" aria-busy={isStreaming}>
          <code>{code}</code>
        </pre>
      ) : (
        <div className="dc-raw-slot" aria-busy={isStreaming}>
          <Original />
        </div>
      )}

      <span className="dc-sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
    </section>
  );
}
