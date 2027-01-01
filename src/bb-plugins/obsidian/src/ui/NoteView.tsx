import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import {
  useBbNavigate,
  useRpc,
  useSettings,
  type ExperimentalLiveFileTarget,
} from '@get-bb/plugin-sdk/app';
import type { Backlink, GraphEdge, GraphNode, ResolvedLink, rpcContract } from '../../contracts.ts';
import {
  parseObsidianMarkdown,
  slugifyHeading,
  type ObsidianWikilinkNode,
} from '../markdown/parse.ts';
import { buildObsidianUri, getTypeStyle } from './colors.ts';
import { LocalGraph } from './LocalGraph.tsx';
import { MdastRenderer, type HoverTriggerInfo } from './MdastRenderer.tsx';
import { QuoteToolbar } from './QuoteToolbar.tsx';
import {
  consumePendingHeading,
  setActiveNote,
  setPendingHeading,
  updateVaultUi,
} from './store.ts';

export interface NoteViewProps {
  content: string;
  fileUrl: string;
  vaultRoot: string;
  vaultName: string;
  relPath: string;
  documentPath: string;
  hostId: string;
  workspaceRoot: string | null;
  environmentId: string | null;
  sourceKind: 'workspace' | 'host' | 'thread-storage';
}

interface HoverPopoverState {
  title: string;
  relPath: string;
  absolutePath: string;
  noteType: string | null;
  tags: string[];
  markdown: string;
  truncated: boolean;
  heading: string | null;
  x: number;
  top?: number;
  bottom?: number;
  loading: boolean;
}

function formatPropertyValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((v) => formatPropertyValue(v)).join(', ');
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return `${value}`;
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return '';
}

function stripDuplicateLeadingHeading(markdown: string, title: string): string {
  const m = /^\s*#\s+([^\n]+)\n+/.exec(markdown);
  if (!m) return markdown;
  const headingText = m[1]!.trim().toLowerCase();
  if (headingText === title.trim().toLowerCase()) {
    return markdown.slice(m[0].length);
  }
  return markdown;
}

function renderBacklinkSnippet(snippet: string, activeRelPath: string): ReactNode[] {
  const cleaned = snippet.replace(/^\s*[-*+]\s+/, '');
  const activeNoExt = activeRelPath.replace(/\.md$/i, '').toLowerCase();
  const activeStem = activeNoExt.split('/').at(-1) ?? activeNoExt;
  const parts: ReactNode[] = [];
  const re = /\[\[([^\]\n]+)\]\]/g;
  let cursor = 0;
  let idx = 0;
  for (const match of cleaned.matchAll(re)) {
    const start = match.index ?? 0;
    if (start > cursor) parts.push(cleaned.slice(cursor, start));
    const inner = match[1]!;
    const pipe = inner.indexOf('|');
    const targetRaw = (pipe !== -1 ? inner.slice(0, pipe) : inner).split('#', 1)[0]!.trim();
    const targetNorm = targetRaw.replace(/\.md$/i, '').toLowerCase();
    const targetStem = targetNorm.split('/').at(-1) ?? targetNorm;
    const isCurrentNote = targetNorm === activeNoExt || targetStem === activeStem;
    const display =
      pipe !== -1
        ? inner.slice(pipe + 1).trim()
        : targetRaw.split('/').at(-1) ?? inner;
    parts.push(
      <span
        key={`bl-wl-${idx}`}
        className={isCurrentNote ? 'obs-backlink-inline obs-backlink-inline-current' : 'obs-backlink-inline'}
      >
        {display}
      </span>,
    );
    idx += 1;
    cursor = start + match[0].length;
  }
  if (cursor < cleaned.length) parts.push(cleaned.slice(cursor));
  return parts;
}

export function NoteView({
  content,
  fileUrl,
  vaultRoot,
  vaultName,
  relPath,
  documentPath,
  hostId,
  workspaceRoot,
  environmentId,
  sourceKind,
}: NoteViewProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const settingsState = useSettings();
  const showPropsDefault = settingsState.values?.showPropertiesDefault === true;
  const showGraphDefault = settingsState.values?.showLocalGraphDefault === true;

  const parsed = useMemo(() => parseObsidianMarkdown(content), [content]);
  const allTargets = useMemo(
    () => [...new Set([...parsed.wikilinkTargets, ...parsed.embedTargets])],
    [parsed.wikilinkTargets, parsed.embedTargets],
  );

  const [hops, setHops] = useState<1 | 2>(1);
  const [resolutions, setResolutions] = useState<Record<string, ResolvedLink>>({});
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [localGraph, setLocalGraph] = useState<{ nodes: GraphNode[]; edges: GraphEdge[] }>({
    nodes: [],
    edges: [],
  });
  const [previewBaseUrl, setPreviewBaseUrl] = useState<string | null>(null);
  const [resolvedHostId, setResolvedHostId] = useState<string>(hostId);

  const [showProperties, setShowProperties] = useState<boolean>(false);
  const [showOutline, setShowOutline] = useState<boolean>(false);
  const [showGraph, setShowGraph] = useState<boolean>(showGraphDefault);
  const [showBacklinks, setShowBacklinks] = useState<boolean>(true);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [choices, setChoices] = useState<{
    heading: string | null;
    candidates: ResolvedLink['candidates'];
  } | null>(null);

  const [hoverPopover, setHoverPopover] = useState<HoverPopoverState | null>(null);
  const hoverCardRef = useRef<HTMLDivElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const graphButtonRef = useRef<HTMLButtonElement | null>(null);
  const backlinksRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  // Sync properties drawer default only when extra custom properties exist
  const extraProps = useMemo(() => {
    if (!parsed.frontmatter) return [];
    const skip = new Set(['title', 'type', 'tags', 'tag', 'date_added', 'date', 'created']);
    return parsed.frontmatter.properties.filter((p) => !skip.has(p.key));
  }, [parsed.frontmatter]);

  useEffect(() => {
    setShowProperties(showPropsDefault && extraProps.length > 0);
  }, [showPropsDefault, extraProps.length]);

  useEffect(() => {
    const fallbackTitle = relPath.split('/').at(-1)?.replace(/\.md$/i, '') ?? relPath;
    const resolvedTitle =
      parsed.frontmatter?.title ??
      parsed.headings.find((h) => h.depth === 1)?.text ??
      fallbackTitle;
    setActiveNote({
      vaultRoot,
      vaultName,
      hostId: resolvedHostId,
      relPath,
      absolutePath: documentPath,
      title: resolvedTitle,
    });
  }, [vaultRoot, vaultName, resolvedHostId, relPath, documentPath, parsed]);

  useEffect(() => {
    let cancelled = false;
    void rpc
      .call('inspectNote', {
        vaultRoot,
        relPath,
        targets: allTargets,
        localGraphHops: hops,
      })
      .then((result) => {
        if (cancelled) return;
        setResolutions(result.resolutions);
        setBacklinks(result.backlinks);
        setLocalGraph(result.localGraph);
        setPreviewBaseUrl(result.previewBaseUrl);
        setResolvedHostId(result.hostId);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [rpc, vaultRoot, relPath, allTargets, hops]);

  // Dismiss hover popover cleanly when the user scrolls the document or presses Escape
  useEffect(() => {
    if (!hoverPopover) return;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (hoverCardRef.current && target instanceof Node && hoverCardRef.current.contains(target)) {
        return;
      }
      setHoverPopover(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setHoverPopover(null);
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [hoverPopover]);

  const scrollToHeading = useCallback((headingQuery: string) => {
    const container = rootRef.current;
    if (!container) return false;
    const slug = slugifyHeading(headingQuery);
    const el = container.querySelector<HTMLElement>(`[data-obs-heading="${CSS.escape(slug)}"]`);
    if (!el) return false;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.remove('obs-heading-flash');
    el.getBoundingClientRect();
    el.classList.add('obs-heading-flash');
    return true;
  }, []);

  useEffect(() => {
    const pending = consumePendingHeading(documentPath);
    if (!pending) return;
    const id = window.requestAnimationFrame(() => {
      scrollToHeading(pending);
    });
    return () => window.cancelAnimationFrame(id);
  }, [documentPath, parsed, scrollToHeading]);

  useEffect(() => {
    if (choices) dialogRef.current?.showModal();
  }, [choices]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  const openNoteTarget = useCallback(
    (targetRelPath: string, targetAbsPath: string, heading: string | null) => {
      if (heading) setPendingHeading(targetAbsPath, heading);

      let target: ExperimentalLiveFileTarget;
      if (
        sourceKind === 'workspace' &&
        environmentId &&
        workspaceRoot &&
        targetAbsPath.startsWith(`${workspaceRoot}/`)
      ) {
        target = {
          kind: 'workspace',
          environmentId,
          path: targetAbsPath.slice(workspaceRoot.length + 1),
        };
      } else {
        target = {
          kind: 'host',
          hostId: resolvedHostId,
          path: targetAbsPath,
        };
      }

      const accepted = navigate.experimental_openFilePreview({ target, location: null });
      if (!accepted) {
        setStatusMessage(`Could not open ${targetRelPath} in this view.`);
      } else {
        setStatusMessage(null);
      }
    },
    [sourceKind, environmentId, workspaceRoot, resolvedHostId, navigate],
  );

  const handleOpenWikilink = useCallback(
    (node: ObsidianWikilinkNode, resolved: ResolvedLink | null) => {
      setHoverPopover(null);
      if (!node.target && node.heading) {
        if (!scrollToHeading(node.heading)) {
          setStatusMessage(`Heading "${node.heading}" not found in this note.`);
        }
        return;
      }

      if (!resolved || resolved.status === 'missing') {
        setStatusMessage(`Note not found in ${vaultName}: [[${node.rawTarget}]]`);
        return;
      }
      if (resolved.status === 'ambiguous') {
        setChoices({ heading: node.heading, candidates: resolved.candidates });
        return;
      }
      if (resolved.resolvedPath && resolved.absolutePath) {
        openNoteTarget(resolved.resolvedPath, resolved.absolutePath, node.heading);
      }
    },
    [scrollToHeading, vaultName, openNoteTarget],
  );

  const handleOpenLocalLink = useCallback(
    (href: string, event: MouseEvent<HTMLAnchorElement>) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (href.startsWith('#')) {
        event.preventDefault();
        scrollToHeading(decodeURIComponent(href.slice(1)));
        return;
      }

      const [rawPathPart, rawHash] = href.split('#', 2);
      const decodedPath = decodeURIComponent(rawPathPart ?? '');
      if (!decodedPath) return;

      event.preventDefault();
      const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
      const combined = decodedPath.startsWith('/')
        ? decodedPath.replace(/^\/+/, '')
        : dir
          ? `${dir}/${decodedPath}`
          : decodedPath;
      const segments: string[] = [];
      for (const seg of combined.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') segments.pop();
        else segments.push(seg);
      }
      const normalizedRel = segments.join('/');
      const absPath = `${vaultRoot}/${normalizedRel}`;
      openNoteTarget(normalizedRel, absPath, rawHash ? decodeURIComponent(rawHash) : null);
    },
    [relPath, vaultRoot, scrollToHeading, openNoteTarget],
  );

  const handleHoverWikilink = useCallback(
    (info: HoverTriggerInfo | null) => {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }

      if (!info) {
        closeTimerRef.current = setTimeout(() => {
          setHoverPopover(null);
        }, 160);
        return;
      }

      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }

      const resolvedPath = info.resolved?.resolvedPath;
      const absolutePath = info.resolved?.absolutePath;
      if (!resolvedPath || !absolutePath) return;

      const popoverWidth = 370;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const x = Math.max(12, Math.min(vw - popoverWidth - 12, info.rect.left));
      const spaceBelow = vh - info.rect.bottom;
      const placeBelow = spaceBelow >= 260 || spaceBelow >= info.rect.top;
      const pos = placeBelow
        ? { top: Math.round(info.rect.bottom + 8) }
        : { bottom: Math.max(12, Math.round(vh - info.rect.top + 8)) };

      const loadPreview = async () => {
        setHoverPopover({
          title: info.resolved?.candidates[0]?.title ?? info.target,
          relPath: resolvedPath,
          absolutePath,
          noteType: info.resolved?.candidates[0]?.noteType ?? null,
          tags: [],
          markdown: '',
          truncated: false,
          heading: info.heading,
          x,
          ...pos,
          loading: true,
        });

        try {
          const res = await rpc.call('hoverPreview', {
            vaultRoot,
            relPath: resolvedPath,
            heading: info.heading,
            maxChars: 1400,
          });
          setHoverPopover((prev) =>
            prev && prev.relPath === resolvedPath
              ? {
                  ...prev,
                  title: res.title,
                  noteType: res.noteType,
                  tags: res.tags,
                  markdown: stripDuplicateLeadingHeading(res.markdown, res.title),
                  truncated: res.truncated,
                  loading: false,
                }
              : prev,
          );
        } catch {
          setHoverPopover(null);
        }
      };

      hoverTimerRef.current = setTimeout(() => {
        void loadPreview();
      }, 220);
    },
    [rpc, vaultRoot],
  );

  const handleClickTag = useCallback(
    (tag: string) => {
      updateVaultUi({
        selectedVaultRoot: vaultRoot,
        selectedTag: tag,
        selectedType: null,
        mode: 'linked',
      });
      navigate.toPluginPanel('vault');
    },
    [vaultRoot, navigate],
  );

  const handleOpenFullGraph = useCallback(() => {
    updateVaultUi({
      selectedVaultRoot: vaultRoot,
      focusedNodeId: relPath,
    });
    navigate.toPluginPanel('vault');
  }, [vaultRoot, relPath, navigate]);

  const noteTypeStyle = parsed.frontmatter?.type ? getTypeStyle(parsed.frontmatter.type) : null;

  const groupedBacklinks = useMemo(() => {
    const map = new Map<
      string,
      { srcPath: string; srcAbsolutePath: string; srcTitle: string; srcType: string | null; items: Backlink[] }
    >();
    for (const bl of backlinks) {
      let group = map.get(bl.srcPath);
      if (!group) {
        group = {
          srcPath: bl.srcPath,
          srcAbsolutePath: bl.srcAbsolutePath,
          srcTitle: bl.srcTitle,
          srcType: bl.srcType,
          items: [],
        };
        map.set(bl.srcPath, group);
      }
      group.items.push(bl);
    }
    return [...map.values()];
  }, [backlinks]);

  const mdastCtx = useMemo(
    () => ({
      vaultRoot,
      relPath,
      fileUrl,
      previewBaseUrl,
      resolutions,
      embedDepth: 0,
      onOpenWikilink: handleOpenWikilink,
      onOpenLocalLink: handleOpenLocalLink,
      onHoverWikilink: handleHoverWikilink,
      onClickTag: handleClickTag,
    }),
    [
      vaultRoot,
      relPath,
      fileUrl,
      previewBaseUrl,
      resolutions,
      handleOpenWikilink,
      handleOpenLocalLink,
      handleHoverWikilink,
      handleClickTag,
    ],
  );

  return (
    <div ref={rootRef} className="obs-note-root">
      <div className="obs-note-inner">
        {/* Compact Vault Toolbar: borderless static metadata left, interactive buttons right */}
        <div className="obs-toolbar">
          <div className="obs-toolbar-left" aria-label="Note metadata">
            <span className="obs-vault-label" title={vaultRoot}>
              {vaultName}
            </span>
            {noteTypeStyle && (
              <>
                <span className="obs-meta-sep" aria-hidden="true">·</span>
                <span className="obs-meta-type" style={{ color: noteTypeStyle.color }}>
                  <span className="obs-type-dot" style={{ background: noteTypeStyle.color }} />
                  {noteTypeStyle.label}
                </span>
              </>
            )}
            {parsed.frontmatter?.dateAdded && (
              <>
                <span className="obs-meta-sep" aria-hidden="true">·</span>
                <span className="obs-meta-date">{parsed.frontmatter.dateAdded}</span>
              </>
            )}
          </div>

          <div className="obs-toolbar-actions">
            {extraProps.length > 0 && (
              <button
                type="button"
                className={showProperties ? 'obs-tool-btn obs-tool-btn-active' : 'obs-tool-btn'}
                aria-pressed={showProperties}
                onClick={() => setShowProperties((v) => !v)}
              >
                Properties ({extraProps.length})
              </button>
            )}
            {parsed.headings.length > 0 && (
              <button
                type="button"
                className={showOutline ? 'obs-tool-btn obs-tool-btn-active' : 'obs-tool-btn'}
                aria-pressed={showOutline}
                onClick={() => setShowOutline((v) => !v)}
              >
                Outline ({parsed.headings.length})
              </button>
            )}
            <button
              ref={graphButtonRef}
              type="button"
              className={showGraph ? 'obs-tool-btn obs-tool-btn-active' : 'obs-tool-btn'}
              aria-pressed={showGraph}
              onClick={() => setShowGraph((v) => !v)}
            >
              Graph
            </button>
            <button
              type="button"
              className="obs-tool-btn"
              onClick={() => {
                setShowBacklinks(true);
                backlinksRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            >
              Backlinks ({groupedBacklinks.length})
            </button>
            <a
              href={buildObsidianUri(documentPath)}
              className="obs-tool-btn"
              title="Open this note in the Obsidian app"
            >
              Obsidian ↗
            </a>
          </div>
        </div>

        {/* Lightweight inline tag strip */}
        {parsed.frontmatter && parsed.frontmatter.tags.length > 0 && (
          <div className="obs-inline-tags" aria-label="Note tags">
            {parsed.frontmatter.tags.map((tag) => (
              <button
                key={tag}
                type="button"
                className="obs-tag"
                onClick={() => handleClickTag(tag)}
              >
                #{tag}
              </button>
            ))}
          </div>
        )}

        {statusMessage && (
          <div className="obs-status-banner" role="status">
            <span>{statusMessage}</span>
            <button type="button" className="obs-mini-btn" onClick={() => setStatusMessage(null)}>
              Dismiss
            </button>
          </div>
        )}

        {/* Collapsible Extra YAML Properties Drawer */}
        {extraProps.length > 0 && showProperties && (
          <section className="obs-properties" aria-label="Note properties">
            <dl className="obs-prop-grid">
              {extraProps.map((prop) => (
                <div key={prop.key} className="obs-prop-row">
                  <dt className="obs-prop-key">{prop.key}</dt>
                  <dd className="obs-prop-val">{formatPropertyValue(prop.value)}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        {/* Collapsible Outline Drawer */}
        {showOutline && parsed.headings.length > 0 && (
          <nav className="obs-outline" aria-label="Note outline">
            <div className="obs-outline-title">Outline</div>
            <ul className="obs-outline-list">
              {parsed.headings.map((h) => (
                <li key={h.slug} style={{ paddingLeft: `${Math.max(0, h.depth - 1) * 0.75}rem` }}>
                  <button
                    type="button"
                    className="obs-outline-item"
                    onClick={() => scrollToHeading(h.slug)}
                  >
                    {h.text}
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}

        {/* Inline Interactive Local Graph */}
        {showGraph && (
          <LocalGraph
            nodes={localGraph.nodes}
            edges={localGraph.edges}
            hops={hops}
            onChangeHops={setHops}
            onOpenFullGraph={handleOpenFullGraph}
            onClose={() => {
              setShowGraph(false);
              graphButtonRef.current?.focus();
            }}
            onSelectNode={(node) => {
              if (node.relPath && node.absolutePath) {
                openNoteTarget(node.relPath, node.absolutePath, null);
              }
            }}
          />
        )}

        {/* Rendered Obsidian Markdown Body */}
        <article ref={articleRef} className="obs-article" data-obs-source={documentPath}>
          <MdastRenderer root={parsed.root} ctx={mdastCtx} />
        </article>

        {/* Inline Backlinks Footer */}
        <section ref={backlinksRef} className="obs-backlinks" aria-label="Linked mentions">
          <button
            type="button"
            className="obs-backlinks-header"
            aria-expanded={showBacklinks}
            onClick={() => setShowBacklinks((v) => !v)}
          >
            <span className="obs-callout-chevron">{showBacklinks ? '▾' : '▸'}</span>
            <span>Linked mentions</span>
            <span className="obs-count-pill">{groupedBacklinks.length}</span>
          </button>

          {showBacklinks && (
            <div className="obs-backlinks-body">
              {groupedBacklinks.length === 0 ? (
                <p className="obs-muted">No other notes in this vault link here yet.</p>
              ) : (
                <ul className="obs-backlinks-list">
                  {groupedBacklinks.map((group) => {
                    const st = group.srcType ? getTypeStyle(group.srcType) : null;
                    return (
                      <li key={group.srcPath} className="obs-backlink-card">
                        <button
                          type="button"
                          className="obs-backlink-title-btn"
                          onClick={() => openNoteTarget(group.srcPath, group.srcAbsolutePath, null)}
                        >
                          <span className="obs-backlink-head-left">
                            <span className="obs-backlink-title">{group.srcTitle}</span>
                            {st && (
                              <span
                                className="obs-type-pill obs-type-pill-sm"
                                style={{ color: st.color, background: st.softBg }}
                              >
                                {st.label}
                              </span>
                            )}
                          </span>
                          <span className="obs-backlink-path">{group.srcPath}</span>
                        </button>
                        {group.items.slice(0, 2).map((item, idx) => (
                          <div key={`${group.srcPath}-${item.lineNum}-${idx}`} className="obs-backlink-snippet">
                            {renderBacklinkSnippet(item.snippet, relPath)}
                          </div>
                        ))}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </section>
      </div>

      <QuoteToolbar rootRef={rootRef} articleRef={articleRef} workspaceRoot={workspaceRoot} />

      {/* Floating Hover Preview Card */}
      {hoverPopover && (
        <div
          ref={hoverCardRef}
          className="obs-hover-card"
          style={{
            left: `${hoverPopover.x}px`,
            ...(hoverPopover.top !== undefined ? { top: `${hoverPopover.top}px` } : {}),
            ...(hoverPopover.bottom !== undefined ? { bottom: `${hoverPopover.bottom}px` } : {}),
          }}
          onMouseEnter={() => {
            if (closeTimerRef.current) {
              clearTimeout(closeTimerRef.current);
              closeTimerRef.current = null;
            }
          }}
          onMouseLeave={() => setHoverPopover(null)}
        >
          <div className="obs-hover-header">
            <button
              type="button"
              className="obs-hover-title"
              onClick={() => {
                const { relPath: rp, absolutePath: ap, heading: hd } = hoverPopover;
                setHoverPopover(null);
                openNoteTarget(rp, ap, hd);
              }}
            >
              {hoverPopover.title}
              {hoverPopover.heading ? ` > ${hoverPopover.heading}` : ''}
            </button>
            {hoverPopover.noteType && (
              <span
                className="obs-type-pill obs-type-pill-sm"
                style={{
                  color: getTypeStyle(hoverPopover.noteType).color,
                  background: getTypeStyle(hoverPopover.noteType).softBg,
                }}
              >
                {getTypeStyle(hoverPopover.noteType).label}
              </span>
            )}
          </div>
          <div className="obs-hover-path">{hoverPopover.relPath}</div>
          <div className="obs-hover-body">
            {hoverPopover.loading ? (
              <div className="obs-muted">Loading preview…</div>
            ) : (
              <MdastRenderer
                root={parseObsidianMarkdown(hoverPopover.markdown).root}
                ctx={{ ...mdastCtx, embedDepth: 1 }}
              />
            )}
          </div>
          {!hoverPopover.loading && (
            <div className="obs-hover-footer">
              <button
                type="button"
                className="obs-hover-open-btn"
                onClick={() => {
                  const { relPath: rp, absolutePath: ap, heading: hd } = hoverPopover;
                  setHoverPopover(null);
                  openNoteTarget(rp, ap, hd);
                }}
              >
                Open full note →
              </button>
            </div>
          )}
        </div>
      )}

      {/* Ambiguous Wikilink Chooser */}
      {choices && (
        <dialog
          ref={dialogRef}
          className="obs-dialog"
          aria-label="Choose matching note"
          onCancel={(event) => {
            event.preventDefault();
            dialogRef.current?.close();
            setChoices(null);
          }}
        >
          <div className="obs-dialog-header">
            <strong>Choose matching note</strong>
            <button
              type="button"
              className="obs-mini-btn"
              onClick={() => {
                dialogRef.current?.close();
                setChoices(null);
              }}
            >
              Cancel
            </button>
          </div>
          <div className="obs-dialog-list">
            {choices.candidates.map((cand) => (
              <button
                key={cand.relPath}
                type="button"
                className="obs-dialog-item"
                onClick={() => {
                  const hd = choices.heading;
                  dialogRef.current?.close();
                  setChoices(null);
                  openNoteTarget(cand.relPath, cand.absolutePath, hd);
                }}
              >
                <span className="obs-dialog-item-title">{cand.title}</span>
                <span className="obs-dialog-item-path">{cand.relPath}</span>
              </button>
            ))}
          </div>
        </dialog>
      )}
    </div>
  );
}
