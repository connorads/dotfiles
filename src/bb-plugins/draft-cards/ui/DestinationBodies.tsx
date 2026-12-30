import { Fragment, type ReactNode } from 'react';
import { Markdown, UrlLink } from '@get-bb/plugin-sdk/app';
import {
  estimateWhatsAppDensity,
  extractInitials,
  parseWhatsAppBlocks,
  splitLinkedInFold,
  toWhatsAppText,
  type LinkedInFoldResult,
} from '../src/formats.ts';
import { parseMarkdownAst } from '../src/markdown-ast.ts';
import {
  assertNever,
  type BlockNode,
  type DraftDestination,
  type InlineNode,
} from '../src/types.ts';
import { TaskCheckIcon, UserGlyphIcon, WarningIcon } from './icons.tsx';

function renderInlineNodes(nodes: readonly InlineNode[], keyPrefix: string): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-i-${index}`;
    switch (node.type) {
      case 'text':
        return <Fragment key={key}>{node.value}</Fragment>;
      case 'strong':
        return <strong key={key}>{renderInlineNodes(node.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInlineNodes(node.children, key)}</em>;
      case 'strike':
        return <s key={key}>{renderInlineNodes(node.children, key)}</s>;
      case 'code':
        return (
          <code key={key} className="dc-inline-code">
            {node.value}
          </code>
        );
      case 'link':
        return (
          <UrlLink key={key} href={node.href} className="dc-link">
            {renderInlineNodes(node.label, key)}
          </UrlLink>
        );
      case 'mention':
        return (
          <span key={key} className="dc-mention">
            {node.handle}
          </span>
        );
      case 'channel':
        return (
          <span key={key} className="dc-channel">
            {node.name}
          </span>
        );
      case 'hashtag':
        return (
          <span key={key} className="dc-hashtag">
            {node.tag}
          </span>
        );
      case 'break':
        return <br key={key} />;
      default:
        return assertNever(node);
    }
  });
}

function renderBlockNodes(blocks: readonly BlockNode[], keyPrefix: string): ReactNode {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-b-${index}`;
    switch (block.type) {
      case 'heading': {
        const HeadingTag = `h${block.level}` as const;
        return <HeadingTag key={key}>{renderInlineNodes(block.inlines, key)}</HeadingTag>;
      }
      case 'paragraph':
        return (
          <p key={key} className="dc-p">
            {renderInlineNodes(block.inlines, key)}
          </p>
        );
      case 'blockquote':
        return (
          <blockquote key={key} className="dc-quote">
            {renderBlockNodes(block.blocks, key)}
          </blockquote>
        );
      case 'code':
        return (
          <pre key={key} className="dc-code-block">
            <code>{block.value}</code>
          </pre>
        );
      case 'list': {
        const ListTag = block.ordered ? 'ol' : 'ul';
        const isTaskList =
          !block.ordered &&
          block.items.length > 0 &&
          block.items.every(item => item.checked !== null);
        return (
          <ListTag
            key={key}
            className={isTaskList ? 'dc-list dc-task-list' : 'dc-list'}
            start={block.ordered ? block.start : undefined}
          >
            {block.items.map((item, itemIdx) => {
              const itemKey = `${key}-li-${itemIdx}`;
              return (
                <li
                  key={itemKey}
                  className={item.checked !== null ? 'dc-task-item' : undefined}
                >
                  {item.checked !== null ? (
                    <span
                      className={item.checked ? 'dc-task-box dc-task-checked' : 'dc-task-box'}
                      aria-hidden="true"
                    >
                      {item.checked ? <TaskCheckIcon /> : null}
                    </span>
                  ) : null}
                  <span>{renderInlineNodes(item.inlines, itemKey)}</span>
                </li>
              );
            })}
          </ListTag>
        );
      }
      case 'table':
        return (
          <div key={key} className="dc-table-wrap">
            <table className="dc-table">
              <thead>
                <tr>
                  {block.headers.map((cell, cellIdx) => (
                    <th key={`${key}-th-${cellIdx}`}>
                      {renderInlineNodes(cell, `${key}-th-${cellIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIdx) => (
                  <tr key={`${key}-tr-${rowIdx}`}>
                    {row.map((cell, cellIdx) => (
                      <td key={`${key}-td-${rowIdx}-${cellIdx}`}>
                        {renderInlineNodes(cell, `${key}-td-${rowIdx}-${cellIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'hr':
        return <hr key={key} className="dc-hr" />;
      default:
        return assertNever(block);
    }
  });
}

function SlackDraftBody({
  body,
  author,
}: {
  readonly body: string;
  readonly author?: string;
}) {
  const blocks = parseMarkdownAst(body, 'slack');
  const trimmedAuthor = author?.trim() ?? '';
  const initials = trimmedAuthor.length > 0 ? extractInitials(trimmedAuthor) : '';

  return (
    <div className="dc-body">
      <div className="dc-slack-layout">
        <div className="dc-slack-avatar" aria-hidden="true">
          {initials.length > 0 ? (
            <span className="dc-slack-initials">{initials}</span>
          ) : (
            <UserGlyphIcon />
          )}
        </div>
        <div className="dc-slack-content">
          {trimmedAuthor.length > 0 ? (
            <div className="dc-slack-author">{trimmedAuthor}</div>
          ) : null}
          <div className="dc-ast">{renderBlockNodes(blocks, 'slack')}</div>
        </div>
      </div>
    </div>
  );
}

function WhatsAppDraftBody({ body }: { readonly body: string }) {
  const normalized = toWhatsAppText(body);
  const blocks = parseWhatsAppBlocks(normalized);
  const density = estimateWhatsAppDensity(normalized);
  const lineUnit = density.estimatedLines === 1 ? 'mobile line' : 'mobile lines';

  return (
    <div className="dc-wa-wrap">
      {blocks.length > 0 ? (
        <div className="dc-wa-stage">
          <div className="dc-wa-bubble dc-ast">{renderBlockNodes(blocks, 'wa')}</div>
        </div>
      ) : null}
      {density.chars > 0 ? (
        <div className="dc-footer dc-wa-density">
          <span className={density.isDense ? 'dc-wa-density-warn' : 'dc-footer-meta'}>
            {density.isDense ? <WarningIcon size={12} /> : null}
            <span>
              ~{density.estimatedLines} {lineUnit}
              {density.isDense ? ' · consider splitting' : ''}
            </span>
          </span>
          <span>{density.chars.toLocaleString('en-US')} chars</span>
        </div>
      ) : null}
    </div>
  );
}

function LinkedInDraftBody({ fold }: { readonly fold: LinkedInFoldResult }) {
  const aboveBlocks = parseMarkdownAst(fold.aboveFold, 'linkedin');
  const belowBlocks =
    fold.hasFold && fold.belowFold !== null
      ? parseMarkdownAst(fold.belowFold, 'linkedin')
      : null;

  return (
    <div className="dc-li-wrap">
      <div className="dc-body dc-li-stage">
        <div className="dc-li-col">
          <div className="dc-ast">{renderBlockNodes(aboveBlocks, 'li-above')}</div>
          {fold.hasFold && belowBlocks !== null ? (
            <>
              <div
                className="dc-li-fold"
                role="separator"
                aria-label="LinkedIn feed fold at approximately 210 characters"
              >
                <span className="dc-li-fold-label">See more fold · ~210 chars</span>
              </div>
              <div className="dc-ast dc-li-below">{renderBlockNodes(belowBlocks, 'li-below')}</div>
            </>
          ) : null}
        </div>
      </div>
      <div className="dc-footer dc-li-footer">
        <span
          className={
            fold.status === 'ok'
              ? 'dc-footer-meta'
              : `dc-footer-meta dc-counter-${fold.status}`
          }
        >
          {fold.status !== 'ok' ? <WarningIcon size={12} /> : null}
          <span>
            {fold.status === 'over'
              ? 'Over character limit'
              : fold.status === 'warn'
                ? 'Approaching character limit'
                : 'Post length'}
          </span>
        </span>
        <span
          className={
            fold.status === 'ok'
              ? 'dc-li-counter'
              : `dc-li-counter dc-counter-${fold.status}`
          }
          data-counter-status={fold.status}
        >
          {fold.charCount.toLocaleString('en-US')} / {fold.maxChars.toLocaleString('en-US')}
        </span>
      </div>
    </div>
  );
}

export function DraftBody({
  destination,
  body,
  author,
  linkedinFold,
}: {
  readonly destination: DraftDestination;
  readonly body: string;
  readonly author?: string;
  readonly linkedinFold: LinkedInFoldResult | null;
}) {
  switch (destination) {
    case 'linear':
      return (
        <div className="dc-body dc-ast">
          {renderBlockNodes(parseMarkdownAst(body, 'markdown'), 'linear')}
        </div>
      );
    case 'pr':
    case 'email':
    case 'generic':
      return (
        <div className="dc-body dc-prose">
          <Markdown content={body} />
        </div>
      );
    case 'slack':
      return <SlackDraftBody body={body} author={author} />;
    case 'whatsapp':
      return <WhatsAppDraftBody body={body} />;
    case 'linkedin':
      return <LinkedInDraftBody fold={linkedinFold ?? splitLinkedInFold(body)} />;
    default:
      return assertNever(destination);
  }
}
