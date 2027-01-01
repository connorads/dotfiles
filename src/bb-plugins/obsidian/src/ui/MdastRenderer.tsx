import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import {
  experimental_SourceCode as SourceCode,
  Markdown as BbMarkdown,
  UrlLink,
  useRpc,
} from '@get-bb/plugin-sdk/app';
import type { ResolvedLink, rpcContract } from '../../contracts.ts';
import {
  parseObsidianMarkdown,
  type AstNode,
  type CodeNode,
  type HeadingNode,
  type ImageNode,
  type InlineCodeNode,
  type LinkNode,
  type ListItemNode,
  type ListNode,
  type ObsidianCalloutNode,
  type ObsidianEmbedNode,
  type ObsidianHighlightNode,
  type ObsidianMathNode,
  type ObsidianTagNode,
  type ObsidianWikilinkNode,
  type ParentNode,
  type TableNode,
  type TextNode,
} from '../markdown/parse.ts';
import { encodePreviewAssetUrl, getCalloutVisual } from './colors.ts';

export interface HoverTriggerInfo {
  target: string;
  heading: string | null;
  resolved: ResolvedLink | null;
  rect: DOMRect;
}

export interface MdastRenderContext {
  vaultRoot: string;
  relPath: string;
  fileUrl: string;
  previewBaseUrl: string | null;
  resolutions: Record<string, ResolvedLink>;
  embedDepth: number;
  onOpenWikilink: (node: ObsidianWikilinkNode, resolved: ResolvedLink | null) => void;
  onOpenLocalLink: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
  onHoverWikilink: (info: HoverTriggerInfo | null) => void;
  onClickTag: (tag: string) => void;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif|bmp|ico)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|flac)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm)$/i;

function CalloutBlock({
  node,
  ctx,
  renderChildren,
}: {
  node: ObsidianCalloutNode;
  ctx: MdastRenderContext;
  renderChildren: (children: AstNode[], ctx: MdastRenderContext, keyPrefix: string) => ReactNode[];
}) {
  const [open, setOpen] = useState(node.foldable !== 'closed');
  const visual = getCalloutVisual(node.calloutType);

  return (
    <div
      className="obs-callout"
      data-callout={node.calloutType}
      style={{ '--obs-callout-accent': visual.accent } as React.CSSProperties}
    >
      {node.foldable ? (
        <button
          type="button"
          className="obs-callout-header obs-callout-toggle"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span className="obs-callout-chevron">{open ? '▾' : '▸'}</span>
          <span className="obs-callout-title">{node.title}</span>
        </button>
      ) : (
        <div className="obs-callout-header">
          <span className="obs-callout-dot" />
          <span className="obs-callout-title">{node.title}</span>
        </div>
      )}
      {open && node.children.length > 0 && (
        <div className="obs-callout-body">{renderChildren(node.children, ctx, 'co')}</div>
      )}
    </div>
  );
}

function NoteEmbedBlock({
  node,
  resolved,
  ctx,
}: {
  node: ObsidianEmbedNode;
  resolved: ResolvedLink;
  ctx: MdastRenderContext;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'ready'; title: string; absolutePath: string; markdown: string }
    | { kind: 'error' }
  >({ kind: 'loading' });

  useEffect(() => {
    let active = true;
    if (!resolved.resolvedPath) {
      setState({ kind: 'error' });
      return;
    }
    void rpc
      .call('hoverPreview', {
        vaultRoot: ctx.vaultRoot,
        relPath: resolved.resolvedPath,
        heading: node.heading,
        maxChars: 3500,
      })
      .then((res) => {
        if (!active) return;
        if (!res.found) setState({ kind: 'error' });
        else setState({ kind: 'ready', title: res.title, absolutePath: res.absolutePath, markdown: res.markdown });
      })
      .catch(() => {
        if (active) setState({ kind: 'error' });
      });
    return () => {
      active = false;
    };
  }, [rpc, ctx.vaultRoot, resolved.resolvedPath, node.heading]);

  return (
    <div className="obs-embed-note">
      <div className="obs-embed-note-header">
        <button
          type="button"
          className="obs-embed-note-link"
          onClick={() =>
            ctx.onOpenWikilink(
              {
                type: 'obsidianWikilink',
                rawTarget: node.rawTarget,
                target: node.target,
                heading: node.heading,
                alias: node.alias,
                displayText: node.alias ?? node.target,
              },
              resolved,
            )
          }
        >
          {state.kind === 'ready' ? state.title : node.target}
          {node.heading ? ` > ${node.heading}` : ''}
        </button>
        <span className="obs-embed-badge">Embedded note</span>
      </div>
      <div className="obs-embed-note-body" data-obs-source={state.kind === 'ready' ? state.absolutePath : undefined}>
        {state.kind === 'loading' && <div className="obs-muted">Loading embedded note…</div>}
        {state.kind === 'error' && <div className="obs-muted">Could not load embedded note.</div>}
        {state.kind === 'ready' && (
          <MdastRenderer
            root={parseObsidianMarkdown(state.markdown).root}
            ctx={{ ...ctx, embedDepth: ctx.embedDepth + 1 }}
          />
        )}
      </div>
    </div>
  );
}

function EmbedBlock({ node, ctx }: { node: ObsidianEmbedNode; ctx: MdastRenderContext }) {
  const resolved = ctx.resolutions[node.target] ?? null;

  if (resolved?.status === 'resolved' && resolved.kind === 'asset' && resolved.resolvedPath) {
    const assetUrl = ctx.previewBaseUrl
      ? encodePreviewAssetUrl(ctx.previewBaseUrl, resolved.resolvedPath)
      : new URL(resolved.resolvedPath, ctx.fileUrl).href;

    if (IMAGE_EXT_RE.test(resolved.resolvedPath)) {
      return (
        <figure className="obs-embed-figure">
          <img
            src={assetUrl}
            alt={node.alias ?? resolved.resolvedPath.split('/').at(-1) ?? ''}
            className="obs-embed-image"
            loading="lazy"
            style={{
              ...(node.width ? { maxWidth: `${node.width}px` } : {}),
              ...(node.height ? { maxHeight: `${node.height}px` } : {}),
            }}
          />
          {node.alias && <figcaption className="obs-embed-caption">{node.alias}</figcaption>}
        </figure>
      );
    }

    if (AUDIO_EXT_RE.test(resolved.resolvedPath)) {
      return (
        <div className="obs-embed-media">
          <audio controls src={assetUrl} className="obs-embed-audio" />
          <div className="obs-embed-caption">{resolved.resolvedPath.split('/').at(-1)}</div>
        </div>
      );
    }

    if (VIDEO_EXT_RE.test(resolved.resolvedPath)) {
      return (
        <div className="obs-embed-media">
          <video controls src={assetUrl} className="obs-embed-video" />
        </div>
      );
    }
  }

  if (resolved?.status === 'resolved' && resolved.kind === 'note' && ctx.embedDepth < 1) {
    return <NoteEmbedBlock node={node} resolved={resolved} ctx={ctx} />;
  }

  return (
    <span className="obs-embed-missing" title={`Unresolved embed: ${node.rawTarget}`}>
      ![[{node.rawTarget}]]
    </span>
  );
}

function renderNodes(children: AstNode[], ctx: MdastRenderContext, keyPrefix: string): ReactNode[] {
  return children.map((node, idx) => renderNode(node, ctx, `${keyPrefix}-${idx}`));
}

function renderNode(node: AstNode, ctx: MdastRenderContext, key: string): ReactNode {
  switch (node.type) {
    case 'root':
      return <>{renderNodes((node as ParentNode).children, ctx, key)}</>;

    case 'text':
      return (node as TextNode).value;

    case 'paragraph':
      return <p key={key}>{renderNodes((node as ParentNode).children, ctx, key)}</p>;

    case 'heading': {
      const h = node as HeadingNode;
      const Tag = `h${h.depth}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return (
        <Tag key={key} id={h.slug} className="obs-heading" data-obs-heading={h.slug}>
          {renderNodes(h.children, ctx, key)}
        </Tag>
      );
    }

    case 'strong':
      return <strong key={key}>{renderNodes((node as ParentNode).children, ctx, key)}</strong>;

    case 'emphasis':
      return <em key={key}>{renderNodes((node as ParentNode).children, ctx, key)}</em>;

    case 'delete':
      return <del key={key}>{renderNodes((node as ParentNode).children, ctx, key)}</del>;

    case 'break':
      return <br key={key} />;

    case 'thematicBreak':
      return <hr key={key} className="obs-hr" />;

    case 'inlineCode':
      return (
        <code key={key} className="obs-inline-code">
          {(node as InlineCodeNode).value}
        </code>
      );

    case 'code': {
      const c = node as CodeNode;
      const lang = (c.lang ?? '').trim().toLowerCase();
      if (lang === 'mermaid') {
        return (
          <div key={key} className="obs-mermaid-wrap">
            <BbMarkdown content={`\`\`\`mermaid\n${c.value}\n\`\`\``} />
          </div>
        );
      }
      const pseudoPath = lang ? `snippet.${lang}` : 'snippet.txt';
      return (
        <div key={key} className="obs-code-block">
          {lang && <div className="obs-code-lang">{lang}</div>}
          <SourceCode content={c.value} path={pseudoPath} overflow="scroll" />
        </div>
      );
    }

    case 'blockquote':
      return (
        <blockquote key={key} className="obs-blockquote">
          {renderNodes((node as ParentNode).children, ctx, key)}
        </blockquote>
      );

    case 'obsidianCallout':
      return (
        <CalloutBlock
          key={key}
          node={node as ObsidianCalloutNode}
          ctx={ctx}
          renderChildren={renderNodes}
        />
      );

    case 'list': {
      const list = node as ListNode;
      const Tag = list.ordered ? 'ol' : 'ul';
      const hasTask = list.children.some((c) => typeof (c as ListItemNode).checked === 'boolean');
      return (
        <Tag
          key={key}
          start={list.ordered && list.start && list.start !== 1 ? list.start : undefined}
          className={hasTask ? 'obs-list obs-task-list' : 'obs-list'}
        >
          {renderNodes(list.children, ctx, key)}
        </Tag>
      );
    }

    case 'listItem': {
      const item = node as ListItemNode;
      if (typeof item.checked === 'boolean') {
        return (
          <li key={key} className="obs-task-item">
            <input type="checkbox" checked={item.checked} readOnly tabIndex={-1} className="obs-task-box" />
            <div className="obs-task-content">{renderNodes(item.children, ctx, key)}</div>
          </li>
        );
      }
      return <li key={key}>{renderNodes(item.children, ctx, key)}</li>;
    }

    case 'table': {
      const table = node as TableNode;
      const rows = table.children as ParentNode[];
      const headerRow = rows[0];
      const bodyRows = rows.slice(1);
      const aligns = table.align ?? [];
      return (
        <div key={key} className="obs-table-wrap">
          <table className="obs-table" data-bb-md-table="">
            {headerRow && (
              <thead>
                <tr>
                  {headerRow.children.map((cell, ci) => (
                    <th key={`${key}-th-${ci}`} style={{ textAlign: aligns[ci] ?? undefined }}>
                      {renderNodes((cell as ParentNode).children, ctx, `${key}-th-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            {bodyRows.length > 0 && (
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={`${key}-tr-${ri}`}>
                    {row.children.map((cell, ci) => (
                      <td key={`${key}-td-${ri}-${ci}`} style={{ textAlign: aligns[ci] ?? undefined }}>
                        {renderNodes((cell as ParentNode).children, ctx, `${key}-td-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
    }

    case 'link': {
      const link = node as LinkNode;
      const isHttp = /^https?:\/\//i.test(link.url) || /^mailto:/i.test(link.url);
      if (isHttp) {
        return (
          <UrlLink key={key} href={link.url} title={link.title ?? undefined} className="obs-ext-link">
            {renderNodes(link.children, ctx, key)}
          </UrlLink>
        );
      }
      return (
        <a
          key={key}
          href={link.url}
          title={link.title ?? undefined}
          className="obs-md-link"
          onClick={(event) => ctx.onOpenLocalLink(link.url, event)}
        >
          {renderNodes(link.children, ctx, key)}
        </a>
      );
    }

    case 'image': {
      const img = node as ImageNode;
      let src = img.url;
      if (!/^https?:\/\//i.test(src) && !src.startsWith('data:')) {
        try {
          src = new URL(img.url, ctx.fileUrl).href;
        } catch {
          // keep raw src
        }
      }
      return (
        <img
          key={key}
          src={src}
          alt={img.alt ?? ''}
          title={img.title ?? undefined}
          className="obs-embed-image"
          loading="lazy"
        />
      );
    }

    case 'obsidianWikilink': {
      const wl = node as ObsidianWikilinkNode;
      const isLocalHeading = !wl.target && Boolean(wl.heading);
      const resolved = isLocalHeading ? null : (ctx.resolutions[wl.target] ?? null);
      const isMissing = !isLocalHeading && resolved?.status === 'missing';
      const isAmbiguous = !isLocalHeading && resolved?.status === 'ambiguous';

      return (
        <button
          key={key}
          type="button"
          className={
            isMissing
              ? 'obs-wikilink obs-wikilink-missing'
              : isAmbiguous
                ? 'obs-wikilink obs-wikilink-ambiguous'
                : 'obs-wikilink'
          }
          title={
            isLocalHeading
              ? `Jump to #${wl.heading}`
              : resolved?.status === 'resolved'
                ? `${resolved.resolvedPath}${wl.heading ? `#${wl.heading}` : ''}`
                : isAmbiguous
                  ? `${resolved.candidates.length} matching notes - click to choose`
                  : `Unresolved link: ${wl.rawTarget}`
          }
          onClick={() => ctx.onOpenWikilink(wl, resolved)}
          onMouseEnter={(event) => {
            if (isLocalHeading || resolved?.status !== 'resolved' || resolved.kind !== 'note') return;
            ctx.onHoverWikilink({
              target: wl.target,
              heading: wl.heading,
              resolved,
              rect: event.currentTarget.getBoundingClientRect(),
            });
          }}
          onMouseLeave={() => ctx.onHoverWikilink(null)}
        >
          {wl.displayText}
          {isAmbiguous && <span className="obs-wikilink-multi"> ({resolved.candidates.length})</span>}
        </button>
      );
    }

    case 'obsidianEmbed':
      return <EmbedBlock key={key} node={node as ObsidianEmbedNode} ctx={ctx} />;

    case 'obsidianHighlight':
      return (
        <mark key={key} className="obs-mark">
          {(node as ObsidianHighlightNode).value}
        </mark>
      );

    case 'obsidianTag': {
      const tag = (node as ObsidianTagNode).tag;
      return (
        <button
          key={key}
          type="button"
          className="obs-tag"
          onClick={() => ctx.onClickTag(tag)}
        >
          #{tag}
        </button>
      );
    }

    case 'obsidianMath': {
      const math = node as ObsidianMathNode;
      return (
        <span key={key} className={math.display ? 'obs-math-block' : 'obs-math-inline'}>
          <BbMarkdown content={math.raw} />
        </span>
      );
    }

    case 'html': {
      // Safe fallback: ignore raw HTML tags unless <br>
      const raw = ((node as TextNode).value ?? '').trim();
      if (/^<br\s*\/?>$/i.test(raw)) return <br key={key} />;
      return null;
    }

    default:
      if ('children' in node && Array.isArray((node as ParentNode).children)) {
        return <span key={key}>{renderNodes((node as ParentNode).children, ctx, key)}</span>;
      }
      return null;
  }
}

export function MdastRenderer({
  root,
  ctx,
}: {
  root: ParentNode;
  ctx: MdastRenderContext;
}) {
  return <div className="obs-prose">{renderNodes(root.children, ctx, 'r')}</div>;
}
