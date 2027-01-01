import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { experimental_Diff as Diff, useRpc } from '@get-bb/plugin-sdk/app';
import type { Change, DiffSource, rpcContract } from './contracts.ts';
import { splitPath } from './src/format.ts';
import { trimContext } from './src/trim-context.ts';
import { codeNames, LineCounts, message, Zoomed } from './ui.tsx';

/** A changed file, from the working tree or from one commit. */
export type FileRow = Pick<Change, 'path' | 'origPath' | 'code' | 'added' | 'removed'>;

export function ChangeRow({ file, source, threadId, open, onToggle, flash = null, action = null, inline = true }: {
  file: FileRow; source: DiffSource; threadId: string; open: boolean; onToggle: () => void;
  /** Show the diff under the row; the zoomed view shows it in the detail pane instead. */
  inline?: boolean;
  /** Set when the row is new or changed in this update; a new value replays the highlight. */
  flash?: string | null;
  /** A hold-to-confirm action shown over the row's right edge; `d` on the row presses it. */
  action?: ReactNode;
}) {
  const { dir, name } = splitPath(file.path);
  const directory = file.path.endsWith('/');
  const note = directory ? 'folder' : file.code === '?' ? 'new' : file.code === 'U' ? '' : 'binary';
  return <li className="gg-change" data-open={open || undefined}>
    {flash && <span className="gg-flash" key={flash} aria-hidden />}
    {/* A folder has no single diff, but stays focusable so its action is reachable by key. */}
    <button type="button" data-row data-file-path={file.path} data-file-area={source.kind === 'work-tree' ? source.area : undefined} className="gg-change-row" aria-expanded={directory ? undefined : open}
      aria-disabled={directory || undefined} onClick={directory ? undefined : onToggle}
      onFocus={inline || directory ? undefined : onToggle}
      title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}
      onKeyDown={event => {
        if (event.key === ' ' && source.kind === 'work-tree' && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault(); event.stopPropagation();
          event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.gg-index-action')?.click();
          return;
        }
        if (event.key !== 'd' || event.repeat || !action || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault(); event.stopPropagation();
        event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.gg-row-actions .gg-hold')?.click();
      }}>
      <span className="gg-code" data-code={file.code} title={codeNames[file.code]}>{file.code === '?' ? 'U' : file.code === 'U' ? '!' : file.code}</span>
      <span className="gg-path">
        <span className="gg-name">{name}</span>
        {(dir || file.origPath) && <span className="gg-dir"><bdi>{file.origPath ? `from ${file.origPath}` : dir}</bdi></span>}
      </span>
      {file.added !== null && file.removed !== null
        ? <LineCounts added={file.added} removed={file.removed} />
        : <span className="gg-stat gg-muted">{note}</span>}
    </button>
    {action && <span className="gg-row-actions">{action}</span>}
    {open && inline && <DiffPane file={file} source={source} threadId={threadId} />}
  </li>;
}

/** `fill`: grow to the pane it sits in, for the zoomed view's detail pane. */
export function DiffPane({ file, source, threadId, fill = false }: { file: FileRow; source: DiffSource; threadId: string; fill?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const zoomed = useContext(Zoomed);
  const [result, setResult] = useState<{ patch: string; truncated: boolean; images?: { before: string | null; after: string | null } } | { error: string } | null>(null);
  const sourceKey = JSON.stringify(source);
  useEffect(() => {
    let live = true;
    setResult(null);
    rpc.call('diff', { threadId, path: file.path, origPath: file.origPath, source: JSON.parse(sourceKey) as DiffSource })
      .then(value => { if (live) setResult(value); }, cause => { if (live) setResult({ error: message(cause) }); });
    return () => { live = false; };
  }, [rpc, threadId, file.path, file.origPath, file.added, file.removed, sourceKey]);
  const patch = result && 'patch' in result ? result.patch : '';
  // Under a row there is little height, so the diff opens on its first change.
  const shown = useMemo(() => fill ? patch : trimContext(patch), [patch, fill]);
  if (!result) return <div className="gg-diff gg-diff-loading" aria-busy><i /><i /><i /></div>;
  if ('error' in result) return <div className="gg-diff gg-note gg-danger">{result.error}</div>;
  if (result.images) return <div className="gg-diff gg-images" data-fill={fill || undefined}>
    {(['before', 'after'] as const).map(side => {
      const uri = result.images?.[side];
      return uri && <figure key={side}><figcaption>{side === 'before' ? 'Before' : 'After'}</figcaption>
        <img src={uri} alt={`${side === 'before' ? 'Before' : 'After'}: ${file.path}`}
          onError={event => { event.currentTarget.hidden = true; event.currentTarget.nextElementSibling?.removeAttribute('hidden'); }} />
        <p className="gg-note" hidden>Image could not be decoded.</p>
      </figure>;
    })}
    {!result.images.before && !result.images.after && <p className="gg-note">No image content available.</p>}
  </div>;
  if (!result.patch.trim()) return <div className="gg-diff gg-note">No textual changes.</div>;
  return <div className="gg-diff" data-fill={fill || undefined}>
    <Diff patch={shown} path={file.path} view={zoomed ? 'split' : 'unified'} overflow={zoomed ? 'scroll' : 'wrap'} className="gg-diff-view" />
    {result.truncated && <p className="gg-note">Diff truncated. Open lazygit for the rest.</p>}
  </div>;
}
