import { useMemo, useState, type ReactNode } from 'react';
import type { ExperimentalCodeFenceRendererProps } from '@get-bb/plugin-sdk/app';
import {
  buildClipboardPayload,
  classifyReviewVerdict,
  DESTINATION_META,
  extractEmailEnvelopeRows,
  formatPrBadge,
  isSlackThreadHeader,
  resolveDestination,
  splitLinkedInFold,
} from '../src/formats.ts';
import { parseDraftFrontmatter } from '../src/frontmatter.ts';
import { assertNever, type DraftDestination, type HeaderMap } from '../src/types.ts';
import { CopyButton } from './CopyButton.tsx';
import { DraftBody } from './DestinationBodies.tsx';
import { DestinationIcon } from './icons.tsx';

type DraftViewMode = 'preview' | 'raw';

function renderHeaderMeta(destination: DraftDestination, headerMap: HeaderMap): ReactNode {
  switch (destination) {
    case 'linear': {
      const issue = headerMap.issue ?? headerMap.ticket;
      const context = headerMap.title ?? headerMap.context;
      if (!issue && !context) return null;
      return (
        <>
          {issue ? <span className="dc-badge dc-badge-linear">{issue}</span> : null}
          {context ? (
            <span className="dc-meta-muted" title={context}>
              {context}
            </span>
          ) : null}
        </>
      );
    }
    case 'pr': {
      const badge = formatPrBadge(headerMap);
      const verdict = classifyReviewVerdict(headerMap);
      if (!badge && !verdict) return null;
      return (
        <>
          {badge ? (
            <span className="dc-badge dc-badge-mono" title={badge}>
              {badge}
            </span>
          ) : null}
          {verdict ? (
            <span className={`dc-badge dc-tone-${verdict.tone}`}>{verdict.label}</span>
          ) : null}
        </>
      );
    }
    case 'slack': {
      const meta = [
        headerMap.channel ?? headerMap.to,
        isSlackThreadHeader(headerMap) && 'Thread',
      ]
        .filter(Boolean)
        .join(' · ');
      return meta ? (
        <span className="dc-meta-muted" title={meta}>
          {meta}
        </span>
      ) : null;
    }
    case 'whatsapp': {
      const chat = headerMap.chat ?? headerMap.to ?? headerMap.recipient;
      return chat ? (
        <span className="dc-meta-muted" title={chat}>
          {chat}
        </span>
      ) : null;
    }
    case 'linkedin': {
      const audience = headerMap.audience ?? headerMap.topic;
      return audience ? (
        <span className="dc-meta-muted" title={audience}>
          {audience}
        </span>
      ) : null;
    }
    case 'email':
    case 'generic':
      return null;
    default:
      return assertNever(destination);
  }
}

export function DraftCard({
  code,
  language,
  status,
  Original,
}: ExperimentalCodeFenceRendererProps) {
  const [mode, setMode] = useState<DraftViewMode>('preview');
  const [announcement, setAnnouncement] = useState('');

  const destination = resolveDestination(language);
  const meta = DESTINATION_META[destination];
  const parsed = useMemo(() => parseDraftFrontmatter(code, status), [code, status]);
  const isStreaming = status === 'streaming';

  const emailRows = destination === 'email' ? extractEmailEnvelopeRows(parsed.headerMap) : [];
  const linkedinFold = useMemo(
    () => (destination === 'linkedin' ? splitLinkedInFold(parsed.body) : null),
    [destination, parsed.body],
  );

  const hasBody = parsed.body.trim().length > 0;
  const slackAuthor =
    destination === 'slack' ? (parsed.headerMap.author ?? parsed.headerMap.from) : undefined;
  const headerMeta = renderHeaderMeta(destination, parsed.headerMap);

  return (
    <section
      className="dc-card"
      aria-label={`${meta.label} draft`}
      data-destination={destination}
    >
      <header className="dc-head">
        <div className="dc-head-left">
          <span className="dc-dest-icon">
            <DestinationIcon destination={destination} />
          </span>
          <span className="dc-dest-label">{meta.label}</span>

          {headerMeta}

          {isStreaming ? (
            <span className="dc-stream-status" aria-live="polite">
              <span className="dc-stream-dot" aria-hidden="true" />
              <span>Drafting…</span>
            </span>
          ) : null}
        </div>

        <div className="dc-head-right">
          <div className="dc-seg" role="group" aria-label="Draft view mode">
            <button
              type="button"
              aria-pressed={mode === 'preview'}
              onClick={() => setMode('preview')}
            >
              Preview
            </button>
            <button
              type="button"
              aria-pressed={mode === 'raw'}
              onClick={() => setMode('raw')}
            >
              Raw
            </button>
          </div>
          <CopyButton
            label={meta.copyLabel}
            getPayload={() => buildClipboardPayload(destination, parsed.body)}
            disabled={!hasBody}
            onAnnounce={setAnnouncement}
          />
        </div>
      </header>

      {mode === 'preview' && emailRows.length > 0 ? (
        <div className="dc-envelope" aria-label="Email headers">
          {emailRows.map(row => (
            <div key={row.key} className="dc-env-row">
              <span className="dc-env-label">{row.label}</span>
              <span
                className={
                  row.key === 'subject' ? 'dc-env-value dc-env-subject' : 'dc-env-value'
                }
              >
                {row.value}
              </span>
              <CopyButton
                label="Copy"
                variant="field"
                ariaLabel={`Copy ${row.label}`}
                getPayload={() => ({ text: row.value })}
                disabled={isStreaming}
                onAnnounce={setAnnouncement}
              />
            </div>
          ))}
        </div>
      ) : null}

      {mode === 'preview' && destination === 'generic' && parsed.headers.length > 0 ? (
        <dl className="dc-meta-strip">
          {parsed.headers.map((entry, idx) => (
            <div key={`${entry.key}-${idx}`} className="dc-meta-pair">
              <dt className="dc-meta-key">{entry.rawKey}</dt>
              <dd className="dc-meta-val">{entry.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {mode === 'preview' ? (
        <div aria-busy={isStreaming}>
          {isStreaming && !hasBody ? (
            <div className="dc-body dc-streaming-placeholder" aria-hidden="true">
              <span className="dc-skel-line dc-skel-line-lg" />
              <span className="dc-skel-line dc-skel-line-sm" />
            </div>
          ) : (
            <DraftBody
              destination={destination}
              body={parsed.body}
              author={slackAuthor}
              linkedinFold={linkedinFold}
            />
          )}
        </div>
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
